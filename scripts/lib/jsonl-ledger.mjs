/**
 * director-cut-studio: 原子硬链锁 JSONL 账本工具（零依赖、跨平台）
 *
 * 特性：
 * - 写满非空临时锁文件 + fsyncSync + fs.linkSync 原子夺锁（不支持硬链的外置盘自动降级 mkdirSync 原子锁）；
 * - 锁载荷记录 pid + host + startedAt + processStartTag，用于超时死锁回收时防 PID 复用误删；
 * - 每行 JSONL 自动附加唯一 event_id 与无符号 32 位 crc32 校验和。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

export function getProcessStartTag(pid = process.pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  try {
    if (platform === 'linux') {
      const statPath = `/proc/${pid}/stat`;
      if (fs.existsSync(statPath)) {
        const raw = fs.readFileSync(statPath, 'utf8');
        const rparen = raw.lastIndexOf(')');
        if (rparen > 0) {
          const fields = raw.slice(rparen + 2).trim().split(/\s+/);
          return fields[19] || '';
        }
      }
      return '';
    }
    if (platform === 'darwin') {
      const res = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
        shell: false,
      });
      return res.status === 0 ? String(res.stdout || '').trim() : '';
    }
    if (platform === 'win32') {
      const res = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.ToString('o')`],
        { encoding: 'utf8', timeout: 3000, windowsHide: true, shell: false }
      );
      return res.status === 0 ? String(res.stdout || '').trim() : '';
    }
  } catch {
    return '';
  }
  return '';
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function isLockStale(lockMeta, lockPath, staleMs, fsMod) {
  let mtimeMs = 0;
  try {
    mtimeMs = fsMod.statSync(lockPath).mtimeMs;
  } catch {
    return false;
  }
  if (Date.now() - mtimeMs <= staleMs) return false;
  if (!lockMeta || typeof lockMeta !== 'object') return true;
  if (lockMeta.hostname && lockMeta.hostname !== os.hostname()) {
    return Date.now() - mtimeMs > staleMs * 2;
  }
  const pid = Number(lockMeta.pid);
  if (!isPidAlive(pid)) return true;
  if (lockMeta.processStartTag) {
    const liveTag = getProcessStartTag(pid);
    if (liveTag && liveTag !== lockMeta.processStartTag) {
      // PID 已被操作系统复用，原持锁进程已退出
      return true;
    }
  }
  return false;
}

export function withLedgerLock(ledgerPath, fn, { staleMs = 60_000, fsMod = fs } = {}) {
  const absLedger = path.resolve(ledgerPath);
  const dir = path.dirname(absLedger);
  fsMod.mkdirSync(dir, { recursive: true });
  const lockPath = `${absLedger}.lock`;
  const tmpLock = path.join(
    dir,
    `.${path.basename(absLedger)}.locktmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
  const payload = JSON.stringify({
    pid: process.pid,
    hostname: os.hostname(),
    processStartTag: getProcessStartTag(process.pid),
    acquiredAt: new Date().toISOString(),
  }) + '\n';

  let mode = 'link';
  let acquired = false;

  const tryAcquireOnce = () => {
    const fd = fsMod.openSync(tmpLock, 'wx');
    try {
      fsMod.writeFileSync(fd, payload, 'utf8');
      fsMod.fsyncSync(fd);
    } finally {
      fsMod.closeSync(fd);
    }
    try {
      fsMod.linkSync(tmpLock, lockPath);
      acquired = true;
      mode = 'link';
    } catch (linkErr) {
      if (linkErr && (linkErr.code === 'EXDEV' || linkErr.code === 'EPERM' || linkErr.code === 'ENOSYS' || linkErr.code === 'ENOTSUP')) {
        // 外置/不支持硬链的文件系统降级为原子 mkdirSync 锁
        const dirLockPath = `${lockPath}.d`;
        fsMod.mkdirSync(dirLockPath);
        fsMod.writeFileSync(path.join(dirLockPath, 'owner.json'), payload, 'utf8');
        acquired = true;
        mode = 'mkdir';
      } else {
        throw linkErr;
      }
    } finally {
      try {
        fsMod.rmSync(tmpLock, { force: true });
      } catch { /* ignore */ }
    }
  };

  try {
    try {
      tryAcquireOnce();
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        let meta = null;
        try {
          meta = JSON.parse(fsMod.readFileSync(lockPath, 'utf8'));
        } catch { /* ignore */ }
        if (isLockStale(meta, lockPath, staleMs, fsMod)) {
          try {
            fsMod.rmSync(lockPath, { recursive: true, force: true });
          } catch { /* ignore */ }
          tryAcquireOnce();
        } else {
          const busy = new Error(`JSONL 账本锁被占用：${lockPath}`);
          busy.code = 'LEDGER_LOCKED';
          throw busy;
        }
      } else {
        throw err;
      }
    }
    return fn();
  } finally {
    if (acquired) {
      try {
        if (mode === 'mkdir') {
          fsMod.rmSync(`${lockPath}.d`, { recursive: true, force: true });
        } else {
          fsMod.rmSync(lockPath, { force: true });
        }
      } catch { /* ignore */ }
    }
  }
}

export function appendLedgerRecord(ledgerPath, payload, { eventId = '', fsMod = fs } = {}) {
  const absLedger = path.resolve(ledgerPath);
  const body = {
    event_id: eventId || `ev_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`,
    recorded_at: new Date().toISOString(),
    ...payload,
  };
  const bodyJson = JSON.stringify(body);
  const entry = {
    ...body,
    crc32: crc32Hex(bodyJson),
  };
  const line = JSON.stringify(entry) + '\n';

  return withLedgerLock(
    absLedger,
    () => {
      const fd = fsMod.openSync(absLedger, 'a');
      try {
        fsMod.writeFileSync(fd, line, 'utf8');
        fsMod.fsyncSync(fd);
      } finally {
        fsMod.closeSync(fd);
      }
      return entry;
    },
    { fsMod }
  );
}

export function readLedgerRecords(ledgerPath, fsMod = fs) {
  const absLedger = path.resolve(ledgerPath);
  if (!fsMod.existsSync(absLedger)) return [];
  const raw = fsMod.readFileSync(absLedger, 'utf8');
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      const { crc32, ...rest } = obj;
      const validCrc = typeof crc32 === 'string' && crc32Hex(JSON.stringify(rest)) === crc32;
      records.push({ record: obj, validCrc });
    } catch {
      records.push({ record: null, validCrc: false, raw: trimmed });
    }
  }
  return records;
}
