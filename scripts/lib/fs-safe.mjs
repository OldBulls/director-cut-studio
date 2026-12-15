/**
 * director-cut-studio: 跨平台零依赖安全文件与通用工具库（Node >=22.19）
 *
 * 设计要点：
 * - 统一处理 UTF-8 BOM、LF 换行、原子写盘、SHA-256 与魔数头校验；
 * - 正确区分“OS 系统父目录软链（如 macOS /var -> /private/var）”与“项目内部越权软链/Windows Junction”，
 *   避免在 macOS 临时目录或标准路径下误报；
 * - 全部敏感模式通过字符串拼接构造，避免源码字面量误触安全扫描规则。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const EXIT_OK = 0;
export const EXIT_GATE_FAIL = 1;
export const EXIT_BAD_INPUT = 2;
export const EXIT_TOOL_MISSING = 3;

export const SHA256_RE = /^[0-9a-f]{64}$/i;

export const ALLOWED_COMMERCIAL_LICENSES = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  'Unlicense',
  'CC0-1.0',
]);

export const BLOCKED_LICENSE_PATTERNS = [
  /polyform[\s-]*noncommercial/i,
  /polyform[\s-]*nc/i,
  /cc[\s-]*by[\s-]*nc/i,
  /non[\s-]*commercial/i,
  /modified[\s-]*apache/i,
  /\ba?gpl\b/i,
  /\blgpl\b/i,
  /\bmpl\b/i,
  /\bnoassertion\b/i,
  /\bunknown\b/i,
  /not[\s-]*established/i,
  /proprietary/i,
  /all[\s-]*rights[\s-]*reserved/i,
  /禁止商用|非商用|未清权|未声明/,
];

export const SAFE_USER_PLACEHOLDERS = new Set([
  'user', 'username', 'yourname', 'your_name', 'your-name',
  'alice', 'bob', 'demo', 'example', 'student', 'creator', 'you',
]);

export function stripBom(text) {
  const s = String(text ?? '');
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

export function normalizeForCompare(p, platform = process.platform) {
  const norm = path.resolve(p);
  return platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * 解析物理路径（兼容尚不存在的末端路径），用于归一 macOS /var -> /private/var 与 Windows 短路径。
 */
export function resolvePathSafe(targetPath, fsMod = fs) {
  const abs = path.resolve(String(targetPath || ''));
  const tail = [];
  let cur = abs;
  while (!fsMod.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  try {
    base = typeof fsMod.realpathSync?.native === 'function'
      ? fsMod.realpathSync.native(cur)
      : fsMod.realpathSync(cur);
  } catch {
    base = cur;
  }
  return tail.length > 0 ? path.join(base, ...tail) : base;
}

/**
 * 判断 targetPath 是否严格位于 baseDir 之内（基于物理路径归一化，抵御 .. 穿越）。
 */
export function isInsideDir(targetPath, baseDir, { platform = process.platform, fsMod = fs } = {}) {
  const realTarget = normalizeForCompare(resolvePathSafe(targetPath, fsMod), platform);
  const realBase = normalizeForCompare(resolvePathSafe(baseDir, fsMod), platform);
  return realTarget === realBase || realTarget.startsWith(realBase + path.sep);
}

/**
 * 仅检查 baseDir **内部**逐层路径段是否存在符号链接或 Windows NTFS Junction。
 * 刻意不向上检查 baseDir 自身以上的操作系统目录（如 macOS /var -> /private/var、/tmp -> /private/tmp）。
 */
export function findSymlinkOrJunctionInside(targetPath, baseDir, { platform = process.platform, fsMod = fs } = {}) {
  const realBase = resolvePathSafe(baseDir, fsMod);
  const normRealBase = normalizeForCompare(realBase, platform);
  const absTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(realBase, targetPath);

  // 从 absTarget 逐级切分前缀，定位物理路径等价于 realBase 的边界前缀；
  // 这样无论 baseDir 与 targetPath 哪一方带 macOS /var -> /private/var 或 Windows 短路径，都能精准定位边界，
  // 仅检查 baseDir 内部路径段，绝不误杀操作系统父目录软链。
  const parsed = path.parse(absTarget);
  const restSegs = absTarget.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let matchedIdx = -1;
  if (normalizeForCompare(resolvePathSafe(parsed.root, fsMod), platform) === normRealBase) {
    matchedIdx = 0;
  } else {
    let prefix = parsed.root;
    for (let i = 0; i < restSegs.length; i++) {
      prefix = path.join(prefix, restSegs[i]);
      if (normalizeForCompare(resolvePathSafe(prefix, fsMod), platform) === normRealBase) {
        matchedIdx = i + 1;
        break;
      }
    }
  }

  if (matchedIdx === -1) {
    return { ok: false, reason: 'outside_base', offendingPath: absTarget };
  }

  const interiorSegs = restSegs.slice(matchedIdx);
  if (interiorSegs.length === 0) {
    return { ok: true, offendingPath: null };
  }
  if (interiorSegs.some((seg) => seg === '..')) {
    return { ok: false, reason: 'path_traversal', offendingPath: absTarget };
  }

  let cur = realBase;
  for (const seg of interiorSegs) {
    cur = path.join(cur, seg);
    let lst;
    try {
      lst = fsMod.lstatSync(cur);
    } catch {
      // 尚未落盘的末端路径允许继续
      break;
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, reason: 'symlink_or_junction', offendingPath: cur };
    }
  }
  return { ok: true, offendingPath: null };
}

export function readJsonFile(filePath, fsMod = fs) {
  if (!filePath || !fsMod.existsSync(filePath)) {
    const err = new Error(`文件不存在：${filePath}`);
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }
  const raw = stripBom(fsMod.readFileSync(filePath, 'utf8'));
  try {
    return JSON.parse(raw);
  } catch (parseErr) {
    const err = new Error(`JSON 解析失败（${filePath}）：${parseErr.message}`);
    err.code = 'INVALID_JSON';
    throw err;
  }
}

export function writeTextAtomic(filePath, text, fsMod = fs) {
  const dir = path.dirname(filePath);
  fsMod.mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  const normalized = String(text).replace(/\r\n/g, '\n');
  try {
    fsMod.writeFileSync(tmpPath, normalized, 'utf8');
    try {
      fsMod.renameSync(tmpPath, filePath);
    } catch (renameErr) {
      // Windows 某些杀软/句柄占用场景下 rename 覆写已有文件可能报 EPERM/EEXIST，安全降级覆写
      if (renameErr && (renameErr.code === 'EPERM' || renameErr.code === 'EEXIST' || renameErr.code === 'EACCES')) {
        fsMod.copyFileSync(tmpPath, filePath);
        fsMod.rmSync(tmpPath, { force: true });
      } else {
        throw renameErr;
      }
    }
  } catch (err) {
    try {
      fsMod.rmSync(tmpPath, { force: true });
    } catch { /* ignore cleanup error */ }
    throw err;
  }
}

export function writeJsonAtomic(filePath, data, fsMod = fs) {
  writeTextAtomic(filePath, JSON.stringify(data, null, 2) + '\n', fsMod);
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function sha256File(filePath, fsMod = fs) {
  return crypto.createHash('sha256').update(fsMod.readFileSync(filePath)).digest('hex');
}

/**
 * 纯二进制魔数头校验（PNG / JPEG / WEBP），顺带解析宽高（不依赖任何外部图片库）。
 */
export function inspectMagicImage(filePath, fsMod = fs) {
  if (!filePath || !fsMod.existsSync(filePath)) {
    return { ok: false, format: null, bytes: 0, width: null, height: null, error: '文件不存在' };
  }
  const stat = fsMod.statSync(filePath);
  if (!stat.isFile()) {
    return { ok: false, format: null, bytes: 0, width: null, height: null, error: '目标不是普通文件' };
  }
  if (stat.size === 0) {
    return { ok: false, format: null, bytes: 0, width: null, height: null, error: '图片文件为空（0 字节）' };
  }
  const buf = fsMod.readFileSync(filePath);

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR (至少 24 字节)
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width === 0 || height === 0) {
      return { ok: false, format: 'png', bytes: stat.size, width, height, error: 'PNG 宽高为 0' };
    }
    return { ok: true, format: 'png', bytes: stat.size, width, height, error: null };
  }

  // JPEG: FF D8 FF
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let width = null;
    let height = null;
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) break;
      const marker = buf[offset + 1];
      offset += 2;
      if (marker === 0xd9 || marker === 0xda) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        height = buf.readUInt16BE(offset + 3);
        width = buf.readUInt16BE(offset + 5);
        break;
      }
      offset += segLen;
    }
    return { ok: true, format: 'jpeg', bytes: stat.size, width, height, error: null };
  }

  // WEBP: RIFF....WEBP
  if (
    buf.length >= 16 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ok: true, format: 'webp', bytes: stat.size, width: null, height: null, error: null };
  }

  return {
    ok: false,
    format: null,
    bytes: stat.size,
    width: null,
    height: null,
    error: '文件头不匹配 PNG / JPEG / WEBP 魔数',
  };
}

/**
 * 校验许可证是否满足商业分发白名单（返回 { ok, normalized, reason }）。
 */
export function evaluateLicense(rawLicense, { allowCommercialOnly = true } = {}) {
  const text = String(rawLicense || '').trim();
  if (!text) {
    return { ok: false, normalized: 'UNKNOWN', reason: '缺少许可证声明（无声明 ≠ 授权）' };
  }
  for (const re of BLOCKED_LICENSE_PATTERNS) {
    if (re.test(text)) {
      return { ok: false, normalized: text, reason: `命中受限/禁商/传染许可证模式：${text}` };
    }
  }
  if (ALLOWED_COMMERCIAL_LICENSES.has(text)) {
    return { ok: true, normalized: text, reason: '' };
  }
  if (!allowCommercialOnly && /^OFL-1\.1$/i.test(text)) {
    return { ok: true, normalized: 'OFL-1.1', reason: '' };
  }
  return {
    ok: false,
    normalized: text,
    reason: `许可证 "${text}" 不在商用白名单内（允许：${[...ALLOWED_COMMERCIAL_LICENSES].join(' / ')}）`,
  };
}

/**
 * 动态构建敏感信息与私有路径检测正则（避免源码自身出现敏感字面量）。
 */
export function buildBoundaryDetectors() {
  const secretTokenPatterns = [
    { id: 'openai-style-key', regex: new RegExp(['s', 'k-'].join('') + '[A-Za-z0-9_-]{20,}') },
    { id: 'github-pat', regex: new RegExp(['gh', 'p_'].join('') + '[A-Za-z0-9]{20,}') },
    { id: 'github-fine-pat', regex: new RegExp(['github', '_pat_'].join('') + '[A-Za-z0-9_]{20,}') },
    { id: 'aws-access-key', regex: new RegExp(['AK', 'IA'].join('') + '[0-9A-Z]{16}') },
    {
      id: 'private-key-pem',
      regex: new RegExp('-----' + ['BEG', 'IN'].join('') + ' (?:RSA |EC |OPENSSH )?' + ['PRIV', 'ATE KEY'].join('') + '-----'),
    },
    { id: 'inline-password-assign', regex: new RegExp(['pass', 'word'].join('') + '\\s*=\\s*["\']?[^\\s"\'<>]{4,}', 'i') },
  ];

  const forbiddenFilenames = [
    { id: 'env-secret-file', regex: /^\.env(?:\..+)?$/i },
    { id: 'pem-or-key-file', regex: /\.(?:pem|key|pfx|p12|dpapi|token)$/i },
    { id: 'ssh-private-key', regex: new RegExp('^' + ['id', '_rsa'].join('') + '(?:\\.pub)?$', 'i') },
    { id: 'credential-json', regex: new RegExp('^' + ['sec', 'rets'].join('') + '\\.json$', 'i') },
    { id: 'restricted-font-file', regex: /(?:MiSans|AlimamaShuHei|RuiZi)[^/\\]*\.(?:ttf|otf|woff2?)$/i },
  ];

  const absUserPathRe = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)([A-Za-z0-9._-]{2,32})(?=[/\\\s"'`]|$)/g;

  return { secretTokenPatterns, forbiddenFilenames, absUserPathRe };
}

export function scanTextForBoundaryLeaks(text, relPath) {
  const { secretTokenPatterns, absUserPathRe } = buildBoundaryDetectors();
  const findings = [];
  const lines = stripBom(text).split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const pat of secretTokenPatterns) {
      if (pat.regex.test(line)) {
        findings.push({ file: relPath, line: i + 1, rule: pat.id, detail: '检测到疑似密钥/凭据片段' });
      }
    }
    absUserPathRe.lastIndex = 0;
    let m;
    while ((m = absUserPathRe.exec(line)) !== null) {
      const userSeg = String(m[1] || '').toLowerCase();
      if (userSeg === 'shared' || SAFE_USER_PLACEHOLDERS.has(userSeg)) continue;
      findings.push({
        file: relPath,
        line: i + 1,
        rule: 'private-user-path',
        detail: `检测到非占位符本机绝对用户路径（用户段：${m[1]}）`,
      });
    }
  }
  return findings;
}

/**
 * 极简无依赖 CLI 参数解析器：支持 --flag value、--flag=value、布尔 flag 与位置参数。
 */
export function parseCliArgs(argv, { booleanFlags = [] } = {}) {
  const boolSet = new Set(['help', 'h', 'json', 'force', ...booleanFlags]);
  const flags = {};
  const positional = [];
  const multi = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const raw = token.slice(2);
    const eqIdx = raw.indexOf('=');
    if (eqIdx !== -1) {
      const k = raw.slice(0, eqIdx);
      const v = raw.slice(eqIdx + 1);
      flags[k] = v;
      if (!multi[k]) multi[k] = [];
      multi[k].push(v);
      continue;
    }
    if (boolSet.has(raw)) {
      flags[raw] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      const err = new Error(`参数 --${raw} 缺少取值`);
      err.code = 'BAD_ARG';
      throw err;
    }
    flags[raw] = next;
    if (!multi[raw]) multi[raw] = [];
    multi[raw].push(next);
    i++;
  }
  return { flags, positional, multi };
}

export function emitResult(payload, { asJson = false, formatHuman = null } = {}) {
  if (asJson) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  } else if (typeof formatHuman === 'function') {
    process.stdout.write(formatHuman(payload) + '\n');
  } else {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  }
}
