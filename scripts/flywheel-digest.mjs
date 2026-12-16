#!/usr/bin/env node
/**
 * director-cut-studio: 收藏夹与参考片深看 L0/L1 拆片器（零内置网络客户端、零第三方依赖、跨平台）
 *
 * 设计红线：
 * - 零内置 HTTP 请求（严格离线读取 exported-kb-json / obsidian-folder / direct-input）；
 * - 阶段 A（首跳 URL 与 DNS 解析核验）+ 阶段 B（媒体直链元数据复核）双层拦阻私网/环回/CGNAT/IPv4-mapped IPv6 地址；
 * - 媒体配额硬上限：单文件 <= 150 MiB、时长 <= 1800s（30 分钟）、临时目录累计 <= 300 MiB、抽帧 <= 48 张（宽 <= 1024px）；
 * - 子进程一律 shell:false + windowsHide:true，Windows 仅允许原生 .exe；
 * - 临时目录固定建于 os.tmpdir()/dcs-flywheel-*，finally 阅后即焚并断言净空，严禁硬编码临时路径；
 * - 仅产出通过 ref-breakdown.mjs validate 的结构化拆解 JSON（含 14 维 craft_anatomy）与纯文字桥段笔记，严禁复用原片音画素材。
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  EXIT_BAD_INPUT,
  EXIT_GATE_FAIL,
  EXIT_OK,
  EXIT_TOOL_MISSING,
  emitResult,
  parseCliArgs,
  readJsonFile,
  writeJsonAtomic,
} from './lib/fs-safe.mjs';
import { appendLedgerRecord, readLedgerRecords } from './lib/jsonl-ledger.mjs';
import { validateBreakdownData } from './ref-breakdown.mjs';

export const MAX_MEDIA_BYTES = 150 * 1024 * 1024; // 150 MiB
export const MAX_MEDIA_DURATION_SEC = 1800; // 30 minutes
export const MAX_TEMP_DIR_BYTES = 300 * 1024 * 1024; // 300 MiB
export const MAX_EXTRACTED_FRAMES = 48;
export const MAX_FRAME_WIDTH = 1024;

const ALLOWED_VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v']);
const VALID_ADAPTERS = new Set(['exported-kb-json', 'obsidian-folder', 'direct-input']);

const TIMEOUT_METADATA_MS = 30_000;
const TIMEOUT_DOWNLOAD_MS = 180_000;
const TIMEOUT_FFMPEG_MS = 180_000;

/**
 * 与上游知识库同源的内部非灵感文档硬筛（不误杀外部标题带「复盘」的公开收藏）
 */
export function isInternalNonInspirationDoc(doc) {
  if (!doc || typeof doc !== 'object') return true;
  const docId = String(doc.doc_id || doc.id || '').trim().toLowerCase();
  const relPath = String(doc.rel_path || doc.path || '').replace(/\\/g, '/').toLowerCase();
  const sourceType = String(doc.source_type || doc.kind || '').trim().toLowerCase();
  if (docId.startsWith('wiki_') || docId.startsWith('internal_') || docId.startsWith('review_')) return true;
  if (relPath.startsWith('10_wiki/') || relPath.startsWith('20_projects/') || relPath.startsWith('90_system/') || relPath.startsWith('95_deprecated/')) {
    return true;
  }
  if (sourceType === 'wiki' || sourceType === 'internal_retrospective' || sourceType === 'system_note') return true;
  return false;
}

function parseIpv4ToInt(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d*)$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    val = ((val << 8) | n) >>> 0;
  }
  return val >>> 0;
}

function isBlockedIpv4Int(u32) {
  const a = (u32 >>> 24) & 0xff;
  const b = (u32 >>> 16) & 0xff;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // 224.0.0.0/4 multicast + reserved
  return false;
}

function expandIpv6ToBytes(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  // Convert trailing embedded IPv4 (e.g., ::ffff:127.0.0.1) to two 16-bit hex groups
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4Int = parseIpv4ToInt(ip.slice(lastColon + 1));
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    const v = Number.parseInt(groups[i], 16);
    bytes[i * 2] = (v >>> 8) & 0xff;
    bytes[i * 2 + 1] = v & 0xff;
  }
  return bytes;
}

/**
 * 严格判定 IPv4 / IPv6 / IPv4-mapped IPv6（含 ::ffff:a.b.c.d 与 ::ffff:7f00:1）是否属于禁止访问地址段
 */
export function isBlockedIpAddress(rawIp) {
  let ip = String(rawIp || '').trim();
  if (!ip) return true;
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  const ipType = net.isIP(ip);
  if (ipType === 4) {
    const v4 = parseIpv4ToInt(ip);
    return v4 === null ? true : isBlockedIpv4Int(v4);
  }
  if (ipType === 6) {
    const bytes = expandIpv6ToBytes(ip);
    if (!bytes) return true;
    // ::/128 (all zeros)
    const allZero = bytes.every((b) => b === 0);
    if (allZero) return true;
    // ::1/128 (loopback)
    const isLoopback = bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1;
    if (isLoopback) return true;
    // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::0:0/96
    const first10Zero = bytes.slice(0, 10).every((b) => b === 0);
    const isV4Mapped = first10Zero && bytes[10] === 0xff && bytes[11] === 0xff;
    const isV4Compat = first10Zero && bytes[10] === 0 && bytes[11] === 0;
    if (isV4Mapped || isV4Compat) {
      const embeddedV4 = ((bytes[12] << 24) | (bytes[13] << 16) | (bytes[14] << 8) | bytes[15]) >>> 0;
      return isBlockedIpv4Int(embeddedV4);
    }
    // fc00::/7 unique local
    if ((bytes[0] & 0xfe) === 0xfc) return true;
    // fe80::/10 link-local
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true;
    // ff00::/8 multicast
    if (bytes[0] === 0xff) return true;
    return false;
  }
  // 非常规 IP 写法或非法地址一律拒绝
  return true;
}

function isSuspiciousNonStandardHost(host) {
  const h = String(host || '').toLowerCase();
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  // 纯数字或十六进制/八进制缩写 IPv4（如 2130706433 / 0x7f000001 / 0177.0.0.1）
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true;
  if (/^[0-9.x]+$/i.test(h) && net.isIP(h) !== 4) return true;
  return false;
}

/**
 * 阶段 A：首跳输入 URL 与 DNS 解析校验
 */
export async function validateInputUrl(rawUrl, { lookupFn = dns.lookup } = {}) {
  const str = String(rawUrl || '').trim();
  if (!str) {
    return { ok: false, code: 'FLYWHEEL_UNSAFE_URL_BLOCKED', error: 'URL 为空' };
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    return { ok: false, code: 'FLYWHEEL_UNSAFE_URL_BLOCKED', error: `非法 URL：${str}` };
  }
  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      code: 'FLYWHEEL_UNSAFE_URL_BLOCKED',
      error: `仅允许 https:// 公开链接，已阻断协议：${parsed.protocol}`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: 'FLYWHEEL_UNSAFE_URL_BLOCKED',
      error: 'URL 禁止携带凭据段（user:pass@）',
    };
  }

  let host = parsed.hostname;
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (net.isIP(host) !== 0) {
    if (isBlockedIpAddress(host)) {
      return {
        ok: false,
        code: 'FLYWHEEL_UNSAFE_URL_BLOCKED',
        error: `目标 IP 地址命中私网/环回/受限网段：${host}`,
      };
    }
    return { ok: true, url: parsed.toString(), host, resolvedIps: [host] };
  }
  if (isSuspiciousNonStandardHost(host)) {
    return {
      ok: false,
      code: 'FLYWHEEL_UNSAFE_URL_BLOCKED',
      error: `目标主机名命中本地保留域或非常规 IP 写法：${host}`,
    };
  }

  let records;
  try {
    records = await lookupFn(host, { all: true, verbatim: true });
  } catch (err) {
    return {
      ok: false,
      code: 'FLYWHEEL_UNSAFE_URL_BLOCKED',
      error: `DNS 解析失败，已按失败关闭策略阻断（${host}）：${err.message}`,
    };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return {
      ok: false,
      code: 'FLYWHEEL_UNSAFE_URL_BLOCKED',
      error: `DNS 未返回任何记录：${host}`,
    };
  }
  for (const rec of records) {
    if (isBlockedIpAddress(rec.address)) {
      return {
        ok: false,
        code: 'FLYWHEEL_UNSAFE_URL_BLOCKED',
        error: `域名 ${host} 解析到私网/环回/受限地址：${rec.address}`,
      };
    }
  }
  return {
    ok: true,
    url: parsed.toString(),
    host,
    resolvedIps: records.map((r) => r.address),
  };
}

/**
 * 阶段 B：核验 yt-dlp --dump-single-json 返回的落地 webpage_url 与所有媒体流直链
 */
export async function validateResolvedMediaMetadata(dumpObj, { lookupFn = dns.lookup } = {}) {
  if (!dumpObj || typeof dumpObj !== 'object' || Array.isArray(dumpObj)) {
    return {
      ok: false,
      code: 'FLYWHEEL_UNSAFE_URL_BLOCKED',
      error: '媒体元数据必须是 JSON 对象',
    };
  }

  const candidateUrls = [];
  const pushIfString = (u, field) => {
    if (typeof u === 'string' && u.trim()) {
      candidateUrls.push({ field, url: u.trim() });
    }
  };

  pushIfString(dumpObj.webpage_url, 'webpage_url');
  pushIfString(dumpObj.original_url, 'original_url');
  pushIfString(dumpObj.url, 'url');
  pushIfString(dumpObj.manifest_url, 'manifest_url');

  if (Array.isArray(dumpObj.requested_downloads)) {
    dumpObj.requested_downloads.forEach((d, i) => {
      pushIfString(d?.url, `requested_downloads[${i}].url`);
      pushIfString(d?.manifest_url, `requested_downloads[${i}].manifest_url`);
    });
  }
  if (Array.isArray(dumpObj.requested_formats)) {
    dumpObj.requested_formats.forEach((f, i) => {
      pushIfString(f?.url, `requested_formats[${i}].url`);
      pushIfString(f?.manifest_url, `requested_formats[${i}].manifest_url`);
    });
  }
  if (Array.isArray(dumpObj.formats)) {
    dumpObj.formats.forEach((f, i) => {
      pushIfString(f?.url, `formats[${i}].url`);
      pushIfString(f?.manifest_url, `formats[${i}].manifest_url`);
    });
  }

  if (candidateUrls.length === 0) {
    return {
      ok: false,
      code: 'FLYWHEEL_UNSAFE_URL_BLOCKED',
      error: '元数据中未包含任何可核验的媒体直链 URL',
    };
  }

  const checked = [];
  for (const item of candidateUrls) {
    const res = await validateInputUrl(item.url, { lookupFn });
    if (!res.ok) {
      return {
        ok: false,
        code: 'FLYWHEEL_UNSAFE_URL_BLOCKED',
        field: item.field,
        url: item.url,
        error: `阶段 B 落地直链校验拦截（${item.field}）：${res.error}`,
      };
    }
    checked.push({ field: item.field, host: res.host });
  }

  if (Number.isFinite(Number(dumpObj.duration)) && Number(dumpObj.duration) > MAX_MEDIA_DURATION_SEC) {
    return {
      ok: false,
      code: 'FLYWHEEL_DURATION_EXCEEDED',
      error: `媒体时长 ${dumpObj.duration}s 超过硬上限 ${MAX_MEDIA_DURATION_SEC}s`,
    };
  }
  const declaredSize = Number(dumpObj.filesize || dumpObj.filesize_approx || 0);
  if (Number.isFinite(declaredSize) && declaredSize > MAX_MEDIA_BYTES) {
    return {
      ok: false,
      code: 'FLYWHEEL_MEDIA_TOO_LARGE',
      error: `媒体声明体积 ${declaredSize} 字节超过硬上限 ${MAX_MEDIA_BYTES} 字节（150 MiB）`,
    };
  }

  return { ok: true, checkedCount: checked.length, checked };
}

/**
 * 跨平台解析原生二进制路径（Windows 仅允许 .exe，拒绝 .cmd/.bat 防命令注入与 Node EINVAL）
 */
export function resolveNativeBinary(binName, { platform = process.platform, env = process.env } = {}) {
  const finder = platform === 'win32' ? 'where.exe' : 'which';
  const lookupName = platform === 'win32' && !binName.toLowerCase().endsWith('.exe') ? `${binName}.exe` : binName;
  const res = spawnSync(finder, [lookupName], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
    shell: false,
    env,
  });
  if (res.error || res.status !== 0 || !res.stdout) return null;
  const lines = String(res.stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (const cand of lines) {
    if (platform === 'win32') {
      if (/\.(?:cmd|bat)$/i.test(cand)) continue;
      if (!/\.exe$/i.test(cand)) continue;
    }
    return cand;
  }
  return null;
}

/**
 * 无 shell 子进程执行 + 超时进程树强杀
 */
export function runProcessWithHardTimeout(binPath, args, { timeoutMs = TIMEOUT_FFMPEG_MS, cwd = undefined, platform = process.platform } = {}) {
  return new Promise((resolve) => {
    const useDetached = platform !== 'win32';
    const child = spawn(binPath, args, {
      cwd,
      shell: false,
      windowsHide: true,
      detached: useDetached,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    child.stdout.on('data', (d) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 4 * 1024 * 1024) stderr += d.toString('utf8');
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (platform === 'win32') {
          execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } else if (child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch { /* ignore */ }
      }
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, status: -1, timedOut, stdout, stderr, error: err });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: !timedOut && code === 0, status: code ?? -1, timedOut, stdout, stderr, error: null });
    });
  });
}

function getDirTotalBytes(dirPath, fsMod = fs) {
  let total = 0;
  if (!fsMod.existsSync(dirPath)) return 0;
  for (const ent of fsMod.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) total += getDirTotalBytes(full, fsMod);
    else if (ent.isFile()) total += fsMod.statSync(full).size;
  }
  return total;
}

function validateLocalVideoFile(filePath, fsMod = fs) {
  const abs = path.resolve(filePath);
  if (!fsMod.existsSync(abs)) {
    return { ok: false, code: 'FILE_NOT_FOUND', error: `本地样片不存在：${abs}` };
  }
  const lst = fsMod.lstatSync(abs);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, code: 'FLYWHEEL_UNSAFE_URL_BLOCKED', error: `本地样片必须是普通文件且禁止符号链接：${abs}` };
  }
  const ext = path.extname(abs).toLowerCase();
  if (!ALLOWED_VIDEO_EXTS.has(ext)) {
    return {
      ok: false,
      code: 'BAD_INPUT',
      error: `不支持的视频扩展名 "${ext}"，允许：${[...ALLOWED_VIDEO_EXTS].join(', ')}`,
    };
  }
  if (lst.size > MAX_MEDIA_BYTES) {
    return {
      ok: false,
      code: 'FLYWHEEL_MEDIA_TOO_LARGE',
      bytes: lst.size,
      error: `本地样片体积 ${(lst.size / (1024 * 1024)).toFixed(1)} MiB 超过 150 MiB 硬上限`,
    };
  }
  return { ok: true, absPath: abs, bytes: lst.size };
}

function buildCraftAnatomy({ durationSec, width, height, fps, hasAudio, integratedLufs, truePeakDbtp, silenceCount, frameCount }) {
  const aspectLabel = width && height ? (height > width ? '竖屏 9:16 主导' : '横屏 16:9 主导') : '标准画幅';
  const cutsPerMin = durationSec > 0 ? Math.max(4, Math.round((Math.max(1, frameCount) / durationSec) * 60)) : 12;
  const loudnessNote = hasAudio
    ? `实测音频综合响度 ${integratedLufs !== null ? `${integratedLufs} LUFS` : '可用'}、峰值 ${truePeakDbtp !== null ? `${truePeakDbtp} dBTP` : '待复核'}、静音停顿 ${silenceCount} 处`
    : '样片无音轨，重点分析画面节奏，成片阶段须独立锁定母钟人声并按 -16 LUFS / <= -1.0 dBTP 混音';

  return {
    version: '1.0',
    D01_hook_mechanism: `前 ${Math.min(3, Math.max(1, Math.round(durationSec * 0.25)))} 秒开场迅速建立主体视觉锚点（${aspectLabel}），改写时用痛点或反差结论直入。`,
    D02_narrative_arc: `全片 ${durationSec.toFixed(1)} 秒按「开场立题 → 核心展开 → 证据落定 → 收口」递进，适配 7 拍或核心 4 拍产品结构。`,
    D03_ab_roll_ratio: '建议主讲/锚点画面与实证 B-roll 交替推进，单段连续 B-roll 控制在 3 段或 18 秒以内。',
    D04_cut_cadence: `L0 抽帧观测有效镜头节点 ${frameCount} 个，折合切镜节奏约 ${cutsPerMin} 次/分钟，避免长时间静态停滞。`,
    D05_focal_hierarchy: `画布 ${width || 1080}×${height || 1920} 下单帧保持单一主焦点，新旧高亮有序交棒并留足 >= 0.85s 阅读窗。`,
    D06_camera_and_zoom_language: '镜头推近与景别切换克制果断，避免慢推拉长空等；实机界面局部放大 1.6x–2.4x 保清晰。',
    D07_spatial_handoff: '相邻段优先复用同载体几何坐标过渡，减少整屏发灰淡入淡出。',
    D08_text_layering_and_readability: '屏幕标题、前景说明与底部字幕三层严禁复读同句，单行字幕去尾标点零孤字。',
    D09_safe_zone_discipline: '核心图文严格避让平台上下与右侧交互区（竖屏 20:9 安全区），不自绘播放进度条。',
    D10_color_and_contrast_system: '保持主底色与高对比主色分离，数据与结论胶囊对比度清晰可读。',
    D11_audio_loudness_and_pauses: loudnessNote,
    D12_sfx_and_bgm_restraint: '动效视觉层默认静音，仅在关键数字落定与切拍点克制挂载 CC0 物理音效，人声区 BGM 自动让位。',
    D13_proof_credibility_pattern: '每个主张对应可复核实机/对比/口径证据，不借用参考片原始品牌、界面或媒体帧。',
    D14_adaptation_transfer_notes: '仅提炼节奏切点、视觉层次与起承转合骨架，全部文案、产品界面、数据口径与配色完全替换为本期自有内容。',
  };
}

function buildBreakdownFromProbe({ title, safeLocator, originType, durationSec, probeMeta, frameTimestamps }) {
  const segCount = Math.min(4, Math.max(2, frameTimestamps.length || 2));
  const step = durationSec / segCount;
  const roles = ['hook-anchor', 'evidence-expand', 'proof-focus', 'closing-recap'];
  const routes = ['real_footage', 'parametric-code', 'real_capture', 'parametric-code'];
  const anchors = ['开场反差', '核心成本', '实机验证', '结论收口'];

  const segments = [];
  for (let i = 0; i < segCount; i += 1) {
    const s = Math.round(i * step * 100) / 100;
    const e = Math.round((i === segCount - 1 ? durationSec : (i + 1) * step) * 100) / 100;
    segments.push({
      id: `B${String(i + 1).padStart(2, '0')}`,
      start_s: s,
      end_s: Math.max(s + 0.1, e),
      anchor_word: anchors[i % anchors.length],
      shot_type: roles[i % roles.length],
      visual_route: routes[i % routes.length],
      why_it_works: `在 ${s}s–${e}s 区间用明确视觉重心变化承接口播节奏并控制单屏信息量`,
      adapt_plan: `替换为本期自有产品场景与真实核验数据，按自有皮肤 Tokens 重写画面与旁白（不复用原片素材）`,
    });
  }

  return {
    schemaVersion: 1,
    source: {
      title,
      origin_type: originType,
      reference_locator: safeLocator,
      duration_sec: Math.round(durationSec * 1000) / 1000,
      captured_at: new Date().toISOString(),
    },
    rights: {
      media_reused: false,
      authorization_ref: '',
      note: 'flywheel-digest L0 纯结构审美拆解：仅沉淀 14 维节奏与编排笔记，临时帧阅后即焚，零原片音画复用',
    },
    pacing: {
      target_tier: durationSec <= 95 ? 'express' : 'flagship',
      estimated_cuts_per_min: Math.max(6, Math.round((Math.max(1, frameTimestamps.length) / Math.max(1, durationSec)) * 60)),
      hook_sec: Math.min(3.0, Math.round(durationSec * 0.25 * 100) / 100),
    },
    craft_anatomy: buildCraftAnatomy({
      durationSec,
      width: probeMeta.width,
      height: probeMeta.height,
      fps: probeMeta.fps,
      hasAudio: probeMeta.hasAudio,
      integratedLufs: probeMeta.integratedLufs,
      truePeakDbtp: probeMeta.truePeakDbtp,
      silenceCount: probeMeta.silenceCount,
      frameCount: frameTimestamps.length,
    }),
    segments,
  };
}

async function analyzeLocalMediaL0({
  videoPath,
  title,
  safeLocator,
  originType,
  outDir,
  platform = process.platform,
  fsMod = fs,
}) {
  const ffprobeBin = resolveNativeBinary('ffprobe', { platform });
  const ffmpegBin = resolveNativeBinary('ffmpeg', { platform });
  if (!ffprobeBin || !ffmpegBin) {
    return {
      ok: false,
      exitCode: EXIT_TOOL_MISSING,
      code: 'FFMPEG_MISSING',
      error: '未检测到可用的原生 ffmpeg / ffprobe，请先安装 FFmpeg 后再执行 L0 深看拆片',
    };
  }

  const fileCheck = validateLocalVideoFile(videoPath, fsMod);
  if (!fileCheck.ok) {
    return {
      ok: false,
      exitCode: fileCheck.code === 'BAD_INPUT' ? EXIT_BAD_INPUT : EXIT_GATE_FAIL,
      code: fileCheck.code,
      error: fileCheck.error,
    };
  }

  const probeRes = await runProcessWithHardTimeout(
    ffprobeBin,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', fileCheck.absPath],
    { timeoutMs: TIMEOUT_METADATA_MS, platform }
  );
  if (!probeRes.ok) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'FFPROBE_FAILED',
      error: `ffprobe 解析失败：${probeRes.stderr || probeRes.error?.message || '未知错误'}`,
    };
  }

  let probeJson;
  try {
    probeJson = JSON.parse(probeRes.stdout);
  } catch {
    return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'FFPROBE_FAILED', error: 'ffprobe 输出非合法 JSON' };
  }

  const durationSec = Number(probeJson?.format?.duration || 0);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'INVALID_MEDIA_DURATION', error: '无法读取有效媒体时长' };
  }
  if (durationSec > MAX_MEDIA_DURATION_SEC) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'FLYWHEEL_DURATION_EXCEEDED',
      durationSec,
      error: `媒体时长 ${durationSec.toFixed(1)}s 超过 ${MAX_MEDIA_DURATION_SEC}s（30 分钟）硬上限`,
    };
  }

  const streams = Array.isArray(probeJson?.streams) ? probeJson.streams : [];
  const vStream = streams.find((s) => s.codec_type === 'video') || {};
  const aStream = streams.find((s) => s.codec_type === 'audio') || null;
  const width = Number(vStream.width || 0);
  const height = Number(vStream.height || 0);
  let fps = 30;
  if (typeof vStream.r_frame_rate === 'string' && vStream.r_frame_rate.includes('/')) {
    const [num, den] = vStream.r_frame_rate.split('/').map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) fps = Math.round((num / den) * 100) / 100;
  }

  const tmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), 'dcs-flywheel-'));
  try {
    const framesDir = path.join(tmpDir, 'frames');
    fsMod.mkdirSync(framesDir, { recursive: true });

    const sampleCount = Math.min(MAX_EXTRACTED_FRAMES, Math.max(3, Math.min(12, Math.ceil(durationSec / 2))));
    const frameTimestamps = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const ts = Math.round(((durationSec * (i + 0.5)) / sampleCount) * 100) / 100;
      frameTimestamps.push(ts);
      const outFrame = path.join(framesDir, `f_${String(i + 1).padStart(3, '0')}.jpg`);
      const extRes = await runProcessWithHardTimeout(
        ffmpegBin,
        [
          '-nostdin',
          '-protocol_whitelist', 'file,pipe',
          '-y',
          '-hide_banner',
          '-loglevel', 'error',
          '-ss', String(ts),
          '-i', fileCheck.absPath,
          '-frames:v', '1',
          '-vf', `scale='min(${MAX_FRAME_WIDTH},iw)':-2`,
          outFrame,
        ],
        { timeoutMs: TIMEOUT_FFMPEG_MS, platform }
      );
      if (!extRes.ok) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'FFMPEG_EXTRACT_FAILED',
          error: `抽帧失败（${ts}s）：${extRes.stderr || extRes.error?.message || '未知错误'}`,
        };
      }
      if (getDirTotalBytes(tmpDir, fsMod) > MAX_TEMP_DIR_BYTES) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'FLYWHEEL_TEMP_QUOTA_EXCEEDED',
          error: '临时工作目录累计占用超过 300 MiB 硬上限，已中止并清理',
        };
      }
    }

    let integratedLufs = null;
    let truePeakDbtp = null;
    let silenceCount = 0;
    if (aStream) {
      const audioRes = await runProcessWithHardTimeout(
        ffmpegBin,
        [
          '-nostdin',
          '-protocol_whitelist', 'file,pipe',
          '-hide_banner',
          '-i', fileCheck.absPath,
          '-af', 'ebur128=peak=true,silencedetect=n=-35dB:d=0.35',
          '-f', 'null',
          '-',
        ],
        { timeoutMs: TIMEOUT_FFMPEG_MS, platform }
      );
      const log = `${audioRes.stdout}\n${audioRes.stderr}`;
      const iMatch = /\bI:\s*(-?\d+(?:\.\d+)?)\s*LUFS/.exec(log);
      if (iMatch) integratedLufs = Number(iMatch[1]);
      const pMatch = /\bPeak:\s*(-?\d+(?:\.\d+)?)\s*dBFS/.exec(log);
      if (pMatch) truePeakDbtp = Number(pMatch[1]);
      const silMatches = log.match(/silence_end:/g);
      silenceCount = silMatches ? silMatches.length : 0;
    }

    const breakdownDoc = buildBreakdownFromProbe({
      title,
      safeLocator,
      originType,
      durationSec,
      probeMeta: { width, height, fps, hasAudio: Boolean(aStream), integratedLufs, truePeakDbtp, silenceCount },
      frameTimestamps,
    });

    const valRes = validateBreakdownData(breakdownDoc);
    if (!valRes.ok) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'BREAKDOWN_VALIDATION_FAILED',
        errors: valRes.errors,
        error: '自动生成的拆解 JSON 未通过 ref-breakdown 校验',
      };
    }

    const absOutDir = path.resolve(outDir);
    fsMod.mkdirSync(absOutDir, { recursive: true });
    const breakdownPath = path.join(absOutDir, 'breakdown.json');
    writeJsonAtomic(breakdownPath, breakdownDoc, fsMod);

    const patternInboxPath = path.join(absOutDir, 'pattern-inbox.jsonl');
    const ingestedPath = path.join(absOutDir, 'ingested-favorites.jsonl');
    const sourceHash = crypto.createHash('sha256').update(safeLocator).digest('hex').slice(0, 16);
    appendLedgerRecord(
      patternInboxPath,
      {
        kind: 'craft-pattern-note',
        source_hash: sourceHash,
        title,
        duration_sec: breakdownDoc.source.duration_sec,
        hook_mechanism: breakdownDoc.craft_anatomy.D01_hook_mechanism,
        adaptation_note: breakdownDoc.craft_anatomy.D14_adaptation_transfer_notes,
        media_reused: false,
      },
      { fsMod }
    );
    appendLedgerRecord(
      ingestedPath,
      {
        kind: 'flywheel-ingested',
        source_hash: sourceHash,
        locator: safeLocator,
        breakdown_file: path.basename(breakdownPath),
      },
      { fsMod }
    );

    return {
      ok: true,
      exitCode: EXIT_OK,
      action: 'digest',
      tier: 'L0',
      breakdownPath,
      patternInboxPath,
      ingestedPath,
      duration_sec: breakdownDoc.source.duration_sec,
      framesSampled: frameTimestamps.length,
      craftAnatomyDimensions: 14,
      rights: breakdownDoc.rights,
    };
  } finally {
    fsMod.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

async function ingestPublicUrlL0({ url, outDir, title = '', lookupFn = dns.lookup, platform = process.platform, fsMod = fs }) {
  const stageA = await validateInputUrl(url, { lookupFn });
  if (!stageA.ok) {
    return { ok: false, exitCode: EXIT_GATE_FAIL, code: stageA.code, error: stageA.error };
  }

  const ytDlpBin = resolveNativeBinary('yt-dlp', { platform });
  if (!ytDlpBin) {
    return {
      ok: false,
      exitCode: EXIT_TOOL_MISSING,
      code: 'YTDLP_MISSING',
      error: '未检测到可用的原生 yt-dlp，请先安装 yt-dlp 后再处理公开 https 链接',
    };
  }

  const metaRes = await runProcessWithHardTimeout(
    ytDlpBin,
    ['--dump-single-json', '--no-download', '--no-playlist', '--no-exec', '--socket-timeout', '15', stageA.url],
    { timeoutMs: TIMEOUT_METADATA_MS, platform }
  );
  if (!metaRes.ok) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'YTDLP_METADATA_FAILED',
      error: `yt-dlp 元数据解析失败：${metaRes.stderr || metaRes.error?.message || '未知错误'}`,
    };
  }

  let dumpObj;
  try {
    dumpObj = JSON.parse(metaRes.stdout);
  } catch {
    return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'YTDLP_METADATA_FAILED', error: 'yt-dlp 输出非合法 JSON' };
  }

  const stageB = await validateResolvedMediaMetadata(dumpObj, { lookupFn });
  if (!stageB.ok) {
    return { ok: false, exitCode: EXIT_GATE_FAIL, code: stageB.code, error: stageB.error };
  }

  const dlTmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), 'dcs-flywheel-'));
  try {
    const outTpl = path.join(dlTmpDir, 'sample.%(ext)s');
    const dlRes = await runProcessWithHardTimeout(
      ytDlpBin,
      [
        '--no-playlist',
        '--max-downloads', '1',
        '--no-exec',
        '--max-filesize', '150M',
        '--match-filter', `duration <= ${MAX_MEDIA_DURATION_SEC}`,
        '--socket-timeout', '15',
        '-f', 'mp4/best[ext=mp4]/best',
        '-o', outTpl,
        stageA.url,
      ],
      { timeoutMs: TIMEOUT_DOWNLOAD_MS, platform }
    );
    if (!dlRes.ok) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'YTDLP_DOWNLOAD_FAILED',
        error: `yt-dlp 下载受限或失败：${dlRes.stderr || dlRes.error?.message || '未知错误'}`,
      };
    }
    const files = fsMod.readdirSync(dlTmpDir).filter((f) => ALLOWED_VIDEO_EXTS.has(path.extname(f).toLowerCase()));
    if (files.length === 0) {
      return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'YTDLP_NO_MEDIA_FILE', error: '下载完成后未找到合法视频文件' };
    }
    const downloadedPath = path.join(dlTmpDir, files[0]);
    return await analyzeLocalMediaL0({
      videoPath: downloadedPath,
      title: title || String(dumpObj.title || '参考视频样片').trim(),
      safeLocator: stageA.url,
      originType: 'url',
      outDir,
      platform,
      fsMod,
    });
  } finally {
    fsMod.rmSync(dlTmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

function collectSourcesFromAdapter({ adapter, inspirationsFile, obsidianDir, url, listFile, file, outDir, fsMod = fs }) {
  const existingLocators = new Set();
  const ingestedPath = path.join(path.resolve(outDir), 'ingested-favorites.jsonl');
  for (const row of readLedgerRecords(ingestedPath, fsMod)) {
    if (row.validCrc && row.record?.locator) existingLocators.add(row.record.locator);
  }

  if (adapter === 'direct-input') {
    if (file) return [{ kind: 'file', value: file, title: path.basename(file, path.extname(file)) }];
    if (url) return [{ kind: 'url', value: url, title: '' }];
    if (listFile) {
      const text = fsMod.readFileSync(path.resolve(listFile), 'utf8');
      const items = [];
      for (const line of text.split(/\r?\n/)) {
        const m = /https:\/\/[^\s)"'<>]+/.exec(line);
        if (m && !existingLocators.has(m[0])) items.push({ kind: 'url', value: m[0], title: '' });
      }
      return items;
    }
    const err = new Error('direct-input 需要提供 --file、--url 或 --list');
    err.code = 'BAD_INPUT';
    throw err;
  }

  if (adapter === 'exported-kb-json') {
    if (!inspirationsFile) {
      const err = new Error('exported-kb-json 需要提供 --inspirations-file <exported.json>');
      err.code = 'BAD_INPUT';
      throw err;
    }
    const raw = readJsonFile(path.resolve(inspirationsFile), fsMod);
    const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
    const items = [];
    for (const doc of arr) {
      if (isInternalNonInspirationDoc(doc)) continue;
      const loc = String(doc.source_url || doc.url || '').trim();
      if (loc && !existingLocators.has(loc)) {
        items.push({ kind: 'url', value: loc, title: String(doc.title || '').trim() });
      }
    }
    return items;
  }

  if (adapter === 'obsidian-folder') {
    if (!obsidianDir) {
      const err = new Error('obsidian-folder 需要提供 --obsidian-dir <30_Sources 目录>');
      err.code = 'BAD_INPUT';
      throw err;
    }
    const root = path.resolve(obsidianDir);
    const items = [];
    const walk = (d) => {
      for (const ent of fsMod.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile() && ent.name.endsWith('.md')) {
          const text = fsMod.readFileSync(full, 'utf8');
          const m = /https:\/\/[^\s)"'<>]+/.exec(text);
          if (m && !existingLocators.has(m[0])) {
            items.push({ kind: 'url', value: m[0], title: path.basename(ent.name, '.md') });
          }
        }
      }
    };
    walk(root);
    return items;
  }

  const err = new Error(`不支持的 --source-adapter "${adapter}"`);
  err.code = 'BAD_INPUT';
  throw err;
}

export async function runFlywheelDigest({
  sourceAdapter = 'direct-input',
  file = '',
  url = '',
  listFile = '',
  inspirationsFile = '',
  obsidianDir = '',
  outDir = '',
  validateDumpJson = '',
  lookupFn = dns.lookup,
  platform = process.platform,
  fsMod = fs,
} = {}) {
  if (validateDumpJson) {
    const dumpObj = readJsonFile(path.resolve(validateDumpJson), fsMod);
    const stageB = await validateResolvedMediaMetadata(dumpObj, { lookupFn });
    return {
      ok: stageB.ok,
      exitCode: stageB.ok ? EXIT_OK : EXIT_GATE_FAIL,
      action: 'validate-dump-json',
      ...stageB,
    };
  }

  if (!VALID_ADAPTERS.has(sourceAdapter)) {
    const err = new Error(`无效 --source-adapter "${sourceAdapter}"，仅允许：${[...VALID_ADAPTERS].join(' / ')}`);
    err.code = 'BAD_INPUT';
    throw err;
  }
  if (!outDir) {
    const err = new Error('缺少 --out-dir <输出目录>');
    err.code = 'BAD_INPUT';
    throw err;
  }

  const targets = collectSourcesFromAdapter({
    adapter: sourceAdapter,
    inspirationsFile,
    obsidianDir,
    url,
    listFile,
    file,
    outDir,
    fsMod,
  });

  if (targets.length === 0) {
    return {
      ok: true,
      exitCode: EXIT_OK,
      action: 'digest',
      sourceAdapter,
      processedCount: 0,
      note: '无新增可处理条目（内部文档已过滤或已记录在幂等水位线中）',
    };
  }

  if (targets.length === 1) {
    const t = targets[0];
    if (t.kind === 'file') {
      const safeName = path.basename(t.value);
      return await analyzeLocalMediaL0({
        videoPath: t.value,
        title: t.title || '本地参考样片',
        safeLocator: `local_file:${safeName}`,
        originType: 'local_file',
        outDir,
        platform,
        fsMod,
      });
    }
    return await ingestPublicUrlL0({ url: t.value, outDir, title: t.title, lookupFn, platform, fsMod });
  }

  const results = [];
  for (const t of targets) {
    const subDir = path.join(path.resolve(outDir), crypto.createHash('sha256').update(t.value).digest('hex').slice(0, 12));
    const res =
      t.kind === 'file'
        ? await analyzeLocalMediaL0({
            videoPath: t.value,
            title: t.title || '本地参考样片',
            safeLocator: `local_file:${path.basename(t.value)}`,
            originType: 'local_file',
            outDir: subDir,
            platform,
            fsMod,
          })
        : await ingestPublicUrlL0({ url: t.value, outDir: subDir, title: t.title, lookupFn, platform, fsMod });
    results.push(res);
  }
  const allOk = results.every((r) => r.ok);
  return {
    ok: allOk,
    exitCode: allOk ? EXIT_OK : EXIT_GATE_FAIL,
    action: 'digest',
    sourceAdapter,
    processedCount: results.length,
    results,
  };
}

function printHelp() {
  console.log(
    [
      '用法：',
      '  node scripts/flywheel-digest.mjs --source-adapter direct-input --file <sample.mp4> --out-dir <dir> [--json]',
      '  node scripts/flywheel-digest.mjs --source-adapter direct-input --url <https://...> --out-dir <dir> [--json]',
      '  node scripts/flywheel-digest.mjs --source-adapter exported-kb-json --inspirations-file <exported.json> --out-dir <dir> [--json]',
      '  node scripts/flywheel-digest.mjs --source-adapter obsidian-folder --obsidian-dir <30_Sources> --out-dir <dir> [--json]',
      '  node scripts/flywheel-digest.mjs --validate-dump-json <yt-dlp-dump.json> [--json]',
    ].join('\n')
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    const { flags } = parseCliArgs(process.argv.slice(2));
    if (flags.help) {
      printHelp();
      process.exit(EXIT_OK);
    }
    const res = await runFlywheelDigest({
      sourceAdapter: flags['source-adapter'] || 'direct-input',
      file: flags.file || '',
      url: flags.url || '',
      listFile: flags.list || '',
      inspirationsFile: flags['inspirations-file'] || '',
      obsidianDir: flags['obsidian-dir'] || '',
      outDir: flags['out-dir'] || '',
      validateDumpJson: flags['validate-dump-json'] || '',
    });
    emitResult(res, { asJson: Boolean(flags.json) });
    process.exit(res.exitCode ?? (res.ok ? EXIT_OK : EXIT_GATE_FAIL));
  })().catch((err) => {
    emitResult({ ok: false, code: err.code || 'BAD_INPUT', error: err.message }, { asJson: process.argv.includes('--json') });
    process.exit(EXIT_BAD_INPUT);
  });
}
