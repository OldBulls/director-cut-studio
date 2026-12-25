/**
 * director-cut-studio: 跨平台纯 Node MP4 容器解析、防并发散列与 ffprobe/ffmpeg 安全执行库
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  EXIT_BAD_INPUT,
  EXIT_GATE_FAIL,
  EXIT_TOOL_MISSING,
  findSymlinkOrJunctionInside,
  inspectMagicImage,
  sha256File,
} from '../fs-safe.mjs';

const WIN_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const MAX_EXTRACTED_FRAMES_BYTES = 314572800; // 300 MiB

function makeErr(code, message, exitCode = EXIT_GATE_FAIL) {
  const err = new Error(message);
  err.code = code;
  err.exitCode = exitCode;
  return err;
}

/**
 * 跨平台危险媒体路径格式净化（拦截 NUL/控制符、Windows ADS、保留设备名与段尾空格/句点）。
 */
export function validateSafeMediaPath(filePath, { platform = process.platform } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw makeErr('UNSAFE_MEDIA_PATH_FORMAT', '媒体路径不能为空', EXIT_BAD_INPUT);
  }
  if (/[\x00-\x1f\x7f]/.test(filePath)) {
    throw makeErr('UNSAFE_MEDIA_PATH_FORMAT', `路径包含 NUL 或控制字符：${JSON.stringify(filePath)}`, EXIT_BAD_INPUT);
  }
  if (platform === 'win32') {
    const rest = /^[A-Za-z]:/.test(filePath) ? filePath.slice(2) : filePath;
    if (rest.includes(':')) {
      throw makeErr('UNSAFE_MEDIA_PATH_FORMAT', `Windows 路径禁止 NTFS 备用数据流（ADS）：${filePath}`, EXIT_BAD_INPUT);
    }
    const segs = rest.split(/[\\/]+/).filter(Boolean);
    for (const seg of segs) {
      if (seg === '.' || seg === '..') continue;
      if (WIN_RESERVED_BASENAME_RE.test(seg)) {
        throw makeErr('UNSAFE_MEDIA_PATH_FORMAT', `Windows 路径命中保留设备名：${seg}`, EXIT_BAD_INPUT);
      }
      if (/[ .]$/.test(seg)) {
        throw makeErr('UNSAFE_MEDIA_PATH_FORMAT', `Windows 路径段尾禁止空格或句点：${seg}`, EXIT_BAD_INPUT);
      }
    }
  }
  return filePath;
}

/**
 * 校验普通文件存在、非软链/Junction、非空且不超体积上限。
 */
export function assertSafeRegularFile(absPath, {
  projectDir = '',
  maxBytes = null,
  requireNonEmpty = true,
  platform = process.platform,
  fsMod = fs,
} = {}) {
  validateSafeMediaPath(absPath, { platform });
  if (!fsMod.existsSync(absPath)) {
    throw makeErr('FILE_NOT_FOUND', `文件不存在：${absPath}`, EXIT_GATE_FAIL);
  }
  const lst = fsMod.lstatSync(absPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw makeErr('QC_UNSAFE_SYMLINK_OR_FILE', `目标非普通文件或为符号链接：${absPath}`, EXIT_GATE_FAIL);
  }
  if (projectDir) {
    const sym = findSymlinkOrJunctionInside(absPath, projectDir, { platform, fsMod });
    if (!sym.ok && (sym.reason === 'symlink_or_junction' || sym.reason === 'path_traversal')) {
      throw makeErr('QC_UNSAFE_SYMLINK_OR_FILE', `路径经过项目内符号链接/Junction 或越界：${sym.offendingPath}`, EXIT_GATE_FAIL);
    }
  }
  if (requireNonEmpty && lst.size === 0) {
    throw makeErr('QC_EMPTY_FILE', `文件为空（0 字节）：${absPath}`, EXIT_GATE_FAIL);
  }
  if (maxBytes !== null && maxBytes !== undefined && lst.size > maxBytes) {
    throw makeErr('QC_FILE_TOO_LARGE', `文件大小 ${lst.size} 字节超过上限 ${maxBytes} 字节`, EXIT_GATE_FAIL);
  }
  return lst;
}

/**
 * 纯 Node 单句柄 ISOBMFF MP4 Box 解析（faststart 检测）+ 流式 SHA-256 + 句柄前后 fstat 防并发改写。
 */
export function inspectAndHashMp4File(absVideo, {
  projectDir = '',
  maxBytes = 2147483648,
  platform = process.platform,
  fsMod = fs,
} = {}) {
  assertSafeRegularFile(absVideo, { projectDir, maxBytes, requireNonEmpty: true, platform, fsMod });

  const fd = fsMod.openSync(absVideo, 'r');
  try {
    const st1 = fsMod.fstatSync(fd);
    if (!st1.isFile()) {
      throw makeErr('QC_UNSAFE_SYMLINK_OR_FILE', `句柄非普通文件：${absVideo}`, EXIT_GATE_FAIL);
    }
    if (st1.size === 0) {
      throw makeErr('QC_EMPTY_FILE', `受检视频为 0 字节：${absVideo}`, EXIT_GATE_FAIL);
    }
    if (maxBytes !== null && st1.size > maxBytes) {
      throw makeErr('QC_FILE_TOO_LARGE', `受检视频 ${st1.size} 字节超过 --max-bytes 上限 ${maxBytes}`, EXIT_GATE_FAIL);
    }

    // 1) 解析顶层 ISOBMFF Box
    const fileSize = st1.size;
    const topBoxes = [];
    let moovOffset = null;
    let mdatOffset = null;
    let offset = 0;
    const hdr = Buffer.alloc(16);
    let boxCount = 0;

    while (offset < fileSize && boxCount < 1024) {
      if (fileSize - offset < 8) {
        throw makeErr('QC_INVALID_MP4_CONTAINER', `MP4 尾部残余不完整 Box 头（offset=${offset}）`, EXIT_GATE_FAIL);
      }
      const nRead = fsMod.readSync(fd, hdr, 0, Math.min(16, fileSize - offset), offset);
      if (nRead < 8) {
        throw makeErr('QC_INVALID_MP4_CONTAINER', 'MP4 Box 头读取不足 8 字节', EXIT_GATE_FAIL);
      }
      const size32 = hdr.readUInt32BE(0);
      const boxType = hdr.subarray(4, 8).toString('latin1');
      if (!/^[\x20-\x7e]{4}$/.test(boxType)) {
        throw makeErr('QC_INVALID_MP4_CONTAINER', `MP4 包含非法 Box 类型字节（offset=${offset}）`, EXIT_GATE_FAIL);
      }
      let boxSize;
      if (size32 === 1) {
        if (nRead < 16) {
          throw makeErr('QC_INVALID_MP4_CONTAINER', `MP4 64 位 Box 长度头截断（type=${boxType}）`, EXIT_GATE_FAIL);
        }
        const bigSize = hdr.readBigUInt64BE(8);
        if (bigSize < 16n || bigSize > BigInt(fileSize - offset)) {
          throw makeErr('QC_INVALID_MP4_CONTAINER', `MP4 64 位 Box 长度越界（type=${boxType}）`, EXIT_GATE_FAIL);
        }
        boxSize = Number(bigSize);
      } else if (size32 === 0) {
        boxSize = fileSize - offset;
      } else {
        if (size32 < 8 || offset + size32 > fileSize) {
          throw makeErr('QC_INVALID_MP4_CONTAINER', `MP4 Box 长度越界（type=${boxType}, size=${size32}）`, EXIT_GATE_FAIL);
        }
        boxSize = size32;
      }
      topBoxes.push(boxType);
      if (boxType === 'moov' && moovOffset === null) moovOffset = offset;
      if (boxType === 'mdat' && mdatOffset === null) mdatOffset = offset;
      offset += boxSize;
      boxCount += 1;
    }

    if (
      topBoxes.length === 0 ||
      topBoxes[0] !== 'ftyp' ||
      moovOffset === null ||
      mdatOffset === null ||
      offset !== fileSize
    ) {
      throw makeErr(
        'QC_INVALID_MP4_CONTAINER',
        `非完整 ISOBMFF MP4 容器（top_boxes=${JSON.stringify(topBoxes)}，缺 ftyp/moov/mdat 或长度截断）`,
        EXIT_GATE_FAIL,
      );
    }

    // 2) 64 KiB 分块流式计算全文件 SHA-256
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.alloc(65536);
    let pos = 0;
    while (pos < fileSize) {
      const toRead = Math.min(chunk.length, fileSize - pos);
      const n = fsMod.readSync(fd, chunk, 0, toRead, pos);
      if (n <= 0) break;
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
      pos += n;
    }
    const sha256 = hash.digest('hex');

    // 3) 句柄后置 fstat 防并发修改（TOCTOU）
    const st2 = fsMod.fstatSync(fd);
    if (
      st2.size !== st1.size ||
      st2.mtimeMs !== st1.mtimeMs ||
      st2.dev !== st1.dev ||
      st2.ino !== st1.ino ||
      pos !== st1.size
    ) {
      throw makeErr('QC_CONCURRENT_MODIFICATION', '检测期间受检视频被并发改写，结果作废', EXIT_GATE_FAIL);
    }

    return {
      size_bytes: st1.size,
      sha256,
      container: {
        format: 'isobmff',
        top_boxes: topBoxes,
        faststart: moovOffset < mdatOffset,
        moov_offset: moovOffset,
        mdat_offset: mdatOffset,
      },
    };
  } finally {
    try { fsMod.closeSync(fd); } catch { /* ignore */ }
  }
}

export function buildInstallHint(platform = process.platform) {
  if (platform === 'darwin') return 'macOS: brew install ffmpeg';
  if (platform === 'win32') return 'Windows: winget install Gyan.FFmpeg';
  return 'Linux: sudo apt-get install -y ffmpeg（或对应发行版包管理器）';
}

function isAcceptableBinForPlatform(binPath, platform) {
  if (!binPath) return false;
  if (platform === 'win32') {
    if (/\.(?:cmd|bat|ps1)$/i.test(binPath)) return false;
    return /\.exe$/i.test(binPath);
  }
  return true;
}

/**
 * 跨平台安全定位原生 ffprobe / ffmpeg 二进制（Windows 仅认 .exe，跳过 .cmd/.bat/.ps1）。
 */
export function resolveMediaBinary(name, {
  explicitPath = '',
  env = process.env,
  platform = process.platform,
  execFileSyncFn = execFileSync,
  fsMod = fs,
} = {}) {
  const missingCode = name === 'ffprobe' ? 'FFPROBE_MISSING' : 'FFMPEG_MISSING';
  const envKey = name === 'ffprobe' ? 'DCS_FFPROBE_BIN' : 'DCS_FFMPEG_BIN';
  const candidates = [];

  if (explicitPath) {
    candidates.push(String(explicitPath).trim());
  } else if (env && env[envKey]) {
    candidates.push(String(env[envKey]).trim());
  } else {
    const finder = platform === 'win32' ? 'where.exe' : 'which';
    const targetName = platform === 'win32' ? `${name}.exe` : name;
    try {
      const out = execFileSyncFn(finder, [targetName], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 5000,
      });
      for (const line of String(out || '').split(/\r?\n/)) {
        const p = line.trim();
        if (p) candidates.push(p);
      }
    } catch { /* fallback below */ }
    if (platform !== 'win32') {
      for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
        const p = path.join(dir, name);
        if (fsMod.existsSync(p)) candidates.push(p);
      }
    }
  }

  const seen = new Set();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    if (!isAcceptableBinForPlatform(cand, platform)) continue;
    try {
      const out = execFileSyncFn(cand, ['-version'], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 5000,
      });
      const firstLine = String(out || '').split(/\r?\n/)[0]?.trim() || name;
      return { ok: true, bin: cand, version: firstLine };
    } catch { /* try next */ }
  }

  return {
    ok: false,
    exitCode: EXIT_TOOL_MISSING,
    code: missingCode,
    error: `未找到可用的原生 ${name}（${buildInstallHint(platform)}）`,
    installHint: buildInstallHint(platform),
  };
}

function isTimeoutError(err) {
  if (!err) return false;
  return err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM' || err.signal === 'SIGKILL';
}

export function probeMediaStreams(ffprobeBin, absVideo, {
  timeoutMs = 120000,
  execFileSyncFn = execFileSync,
} = {}) {
  let raw;
  try {
    raw = execFileSyncFn(
      ffprobeBin,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', absVideo],
      {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
  } catch (err) {
    if (isTimeoutError(err)) {
      throw makeErr('MEDIA_PROBE_TIMEOUT', `ffprobe 探测超时（>${timeoutMs}ms）`, EXIT_GATE_FAIL);
    }
    throw makeErr('FFPROBE_FAILED', `ffprobe 执行失败：${err.message || err}`, EXIT_GATE_FAIL);
  }
  try {
    const parsed = JSON.parse(String(raw || ''));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.streams)) {
      throw new Error('缺少 streams 数组');
    }
    return parsed;
  } catch (err) {
    throw makeErr('FFPROBE_FAILED', `ffprobe 输出非合法 JSON：${err.message}`, EXIT_GATE_FAIL);
  }
}

/**
 * 通过临时文件句柄捕获 ffmpeg Exit-0 的 stderr 滤镜日志，避免 shell 注入与管道截断。
 */
export function runFfmpegFilterLog(ffmpegBin, args, {
  timeoutMs = 120000,
  execFileSyncFn = execFileSync,
  fsMod = fs,
} = {}) {
  const tmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), 'dcs-vqc-'));
  const errPath = path.join(tmpDir, 'ffmpeg-stderr.log');
  let errFd = null;
  try {
    errFd = fsMod.openSync(errPath, 'wx');
    let ret;
    try {
      ret = execFileSyncFn(
        ffmpegBin,
        ['-nostdin', '-protocol_whitelist', 'file,pipe', ...args],
        {
          stdio: ['ignore', 'pipe', errFd],
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
    } catch (err) {
      if (isTimeoutError(err)) {
        throw makeErr('MEDIA_PROBE_TIMEOUT', `ffmpeg 分析超时（>${timeoutMs}ms）`, EXIT_GATE_FAIL);
      }
      try { fsMod.closeSync(errFd); errFd = null; } catch { /* ignore */ }
      let tail = '';
      try { tail = fsMod.readFileSync(errPath, 'utf8').slice(-400); } catch { /* ignore */ }
      throw makeErr('FFMPEG_ANALYZE_FAILED', `ffmpeg 执行失败：${err.message}${tail ? ' | ' + tail : ''}`, EXIT_GATE_FAIL);
    }
    fsMod.closeSync(errFd);
    errFd = null;
    const logText = fsMod.readFileSync(errPath, 'utf8');
    if (logText.length > 0) return logText;
    return typeof ret === 'string' ? ret : '';
  } finally {
    if (errFd !== null) {
      try { fsMod.closeSync(errFd); } catch { /* ignore */ }
    }
    try { fsMod.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export function parseBlackdetectLog(errLog) {
  const out = [];
  const re = /black_start:\s*([0-9.]+)\s+black_end:\s*([0-9.]+)\s+black_duration:\s*([0-9.]+)/g;
  let m;
  while ((m = re.exec(String(errLog || ''))) !== null) {
    out.push({
      start_s: Number(m[1]),
      end_s: Number(m[2]),
      duration_s: Number(m[3]),
    });
  }
  return out;
}

export function parseSilencedetectLog(errLog, durationS = null) {
  const out = [];
  let openStart = null;
  for (const line of String(errLog || '').split(/\r?\n/)) {
    const ms = line.match(/silence_start:\s*([0-9.]+)/);
    if (ms) {
      openStart = Number(ms[1]);
      continue;
    }
    const me = line.match(/silence_end:\s*([0-9.]+)(?:\s*\|\s*silence_duration:\s*([0-9.]+))?/);
    if (me) {
      const end = Number(me[1]);
      const dur = me[2] !== undefined ? Number(me[2]) : (openStart !== null ? Math.max(0, end - openStart) : 0);
      const start = openStart !== null ? openStart : Math.max(0, end - dur);
      out.push({ start_s: start, end_s: end, duration_s: Number(dur.toFixed(4)), closed_at_eof: false });
      openStart = null;
    }
  }
  if (openStart !== null && Number.isFinite(durationS) && durationS >= openStart) {
    const dur = Math.max(0, durationS - openStart);
    out.push({ start_s: openStart, end_s: durationS, duration_s: Number(dur.toFixed(4)), closed_at_eof: true });
  }
  return out;
}

/**
 * 精确解析 ebur128 末尾 Summary 段，绝不误抓首行逐帧 -70.0 LUFS。
 */
export function parseEbur128Summary(errLog) {
  const txt = String(errLog || '');
  const idx = txt.lastIndexOf('Summary:');
  if (idx === -1) return null;
  const tail = txt.slice(idx);
  const iM = tail.match(/\bI:\s*([+-]?\d+(?:\.\d+)?|-inf)\s*LUFS/i);
  const lraM = tail.match(/\bLRA:\s*([+-]?\d+(?:\.\d+)?)\s*LU\b/i);
  const pM = tail.match(/\bPeak:\s*([+-]?\d+(?:\.\d+)?|-inf)\s*dB(?:FS|TP)/i);
  if (!iM) return null;
  return {
    integrated_lufs: iM[1].toLowerCase(),
    lra_lu: lraM ? lraM[1] : null,
    true_peak_dbtp: pM ? pM[1].toLowerCase() : null,
  };
}

/**
 * 原分辨率（不缩放）抽取首帧、尾帧、分镜中点帧与切点接缝对帧，逐张核对 PNG 魔数、原尺寸与 SHA-256。
 */
export function extractFullResSeamFrames({
  ffmpegBin,
  absVideo,
  outDir,
  projectDir = '',
  width,
  height,
  totalFrames,
  fps,
  boundaries = [],
  manifest = null,
  maxFrames = 64,
  timeoutMs = 120000,
  execFileSyncFn = execFileSync,
  fsMod = fs,
}) {
  fsMod.mkdirSync(outDir, { recursive: true });
  const plan = [];
  const seenFrame = new Set();
  const addPlan = (kind, frame) => {
    const f = Math.max(0, Math.min(totalFrames - 1, Math.round(frame)));
    if (seenFrame.has(f) || plan.length >= maxFrames) return;
    seenFrame.add(f);
    plan.push({
      id: `${kind}_f${f}`,
      kind,
      frame: f,
      timestamp_s: Number(((f * fps[1]) / fps[0]).toFixed(4)),
    });
  };

  addPlan('head', 0);
  if (totalFrames > 1) addPlan('tail', totalFrames - 1);
  for (const b of boundaries) {
    if (b.frame > 0 && b.frame < totalFrames) {
      addPlan('seam_before', b.frame - 1);
      addPlan('seam_after', b.frame);
    }
  }
  const segs = Array.isArray(manifest?.segments) ? manifest.segments : [];
  for (const seg of segs) {
    const s = Number(seg.start_s);
    const e = Number(seg.end_s);
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
      const midF = Math.floor((((s + e) / 2) * fps[0]) / fps[1]);
      addPlan('mid', midF);
    }
  }

  const extracted = [];
  let totalBytes = 0;

  for (const item of plan) {
    const fileName = `${item.id}.png`;
    const absOut = path.join(outDir, fileName);
    runFfmpegFilterLog(
      ffmpegBin,
      [
        '-y',
        '-i', absVideo,
        '-vf', `select=eq(n\\,${item.frame})`,
        '-fps_mode', 'passthrough',
        '-frames:v', '1',
        absOut,
      ],
      { timeoutMs, execFileSyncFn, fsMod },
    );
    const magic = inspectMagicImage(absOut, fsMod);
    if (!magic.ok || magic.format !== 'png' || magic.width !== width || magic.height !== height) {
      throw makeErr(
        'SEAM_FRAME_MISSING_OR_DUPLICATE',
        `切点抽帧 ${fileName} 校验失败（期望 PNG ${width}x${height}，实际 ${magic.format} ${magic.width}x${magic.height}）`,
        EXIT_GATE_FAIL,
      );
    }
    totalBytes += magic.bytes;
    if (totalBytes > MAX_EXTRACTED_FRAMES_BYTES) {
      throw makeErr('QC_FILE_TOO_LARGE', `抽帧累计大小 ${totalBytes} 字节超过 300 MiB 上限`, EXIT_GATE_FAIL);
    }
    const sha256 = sha256File(absOut, fsMod);
    const relPath = projectDir
      ? path.relative(projectDir, absOut).split(path.sep).join('/')
      : fileName;
    extracted.push({
      id: item.id,
      kind: item.kind,
      frame: item.frame,
      timestamp_s: item.timestamp_s,
      path: relPath,
      width: magic.width,
      height: magic.height,
      bytes: magic.bytes,
      sha256,
    });
  }

  return extracted;
}
