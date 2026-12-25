/**
 * director-cut-studio: video-qc 严格 JSON 解析与双层 Canonical 摘要库（零依赖 ESM）
 *
 * 1. parseJsonStrict：词法级查重，拒绝字面重复键、Unicode NFC 归一化碰撞键、孤立 UTF-16 代理项与 NUL 字节；
 * 2. canonicalJsonSha256FromPayload：与 scripts/lib/official-assets.mjs 同构的 JSON 载荷摘要；
 * 3. domainDigest：8 字节长度前缀域隔离摘要（承接离线规则跨语言确定性向量）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { EXIT_BAD_INPUT, EXIT_GATE_FAIL, stripBom } from '../fs-safe.mjs';

function makeCodeError(code, message, exitCode = EXIT_BAD_INPUT) {
  const err = new Error(message);
  err.code = code;
  err.exitCode = exitCode;
  return err;
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function checkWellFormedString(str, label = '字符串') {
  if (typeof str !== 'string') return;
  if (typeof str.isWellFormed === 'function') {
    if (!str.isWellFormed()) {
      throw makeCodeError('UNPAIRED_SURROGATE', `${label}包含孤立 UTF-16 代理项`);
    }
    return;
  }
  for (let i = 0; i < str.length; i++) {
    const cu = str.charCodeAt(i);
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      } else {
        throw makeCodeError('UNPAIRED_SURROGATE', `${label}包含孤立高代理项`);
      }
    } else if (cu >= 0xdc00 && cu <= 0xdfff) {
      throw makeCodeError('UNPAIRED_SURROGATE', `${label}包含孤立低代理项`);
    }
  }
}

function scanStringToken(src, startIdx, label) {
  let i = startIdx + 1;
  let out = '';
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const cu = src.charCodeAt(i);
    if (ch === '"') {
      checkWellFormedString(out, `${label} 字符串`);
      return { value: out, nextIndex: i + 1 };
    }
    if (cu < 0x20) {
      throw makeCodeError('INVALID_JSON', `${label} 字符串含未转义控制字符`);
    }
    if (ch === '\\') {
      i++;
      if (i >= n) throw makeCodeError('INVALID_JSON', `${label} 字符串转义未闭合`);
      const esc = src[i];
      if (esc === '"' || esc === '\\' || esc === '/') { out += esc; i++; }
      else if (esc === 'b') { out += '\b'; i++; }
      else if (esc === 'f') { out += '\f'; i++; }
      else if (esc === 'n') { out += '\n'; i++; }
      else if (esc === 'r') { out += '\r'; i++; }
      else if (esc === 't') { out += '\t'; i++; }
      else if (esc === 'u') {
        const hex = src.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw makeCodeError('INVALID_JSON', `${label} 含非法 \\u 转义`);
        }
        out += String.fromCharCode(parseInt(hex, 16));
        i += 5;
      } else {
        throw makeCodeError('INVALID_JSON', `${label} 含非法转义字符 \\${esc}`);
      }
      continue;
    }
    out += ch;
    i++;
  }
  throw makeCodeError('INVALID_JSON', `${label} 字符串未闭合`);
}

function skipWs(src, idx) {
  let i = idx;
  const n = src.length;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
    else break;
  }
  return i;
}

/**
 * 词法扫描 JSON：检测每层对象中的字面重复键、Unicode NFC 撞键与孤立 UTF-16 代理项。
 */
function scanJsonStrictLex(src, label) {
  const n = src.length;
  const stack = [];
  let i = skipWs(src, 0);
  if (i >= n) throw makeCodeError('INVALID_JSON', `${label} 为空`);

  while (i < n) {
    i = skipWs(src, i);
    if (i >= n) break;
    const ch = src[i];
    const top = stack[stack.length - 1];

    if (ch === '{') {
      if (top && top.type === 'obj' && top.state === 'key') {
        throw makeCodeError('INVALID_JSON', `${label} 对象键位置非法出现 '{'`);
      }
      stack.push({ type: 'obj', state: 'key_or_end', seen: new Set() });
      i++;
      continue;
    }
    if (ch === '}') {
      if (!top || top.type !== 'obj' || top.state === 'colon' || top.state === 'val' || top.state === 'key') {
        throw makeCodeError('INVALID_JSON', `${label} 非法 '}'`);
      }
      stack.pop();
      const parent = stack[stack.length - 1];
      if (parent && parent.type === 'obj') parent.state = 'comma_or_end';
      else if (parent && parent.type === 'arr') parent.state = 'comma_or_end';
      i++;
      continue;
    }
    if (ch === '[') {
      if (top && top.type === 'obj' && (top.state === 'key' || top.state === 'key_or_end')) {
        throw makeCodeError('INVALID_JSON', `${label} 对象键位置非法出现 '['`);
      }
      stack.push({ type: 'arr', state: 'val_or_end' });
      i++;
      continue;
    }
    if (ch === ']') {
      if (!top || top.type !== 'arr' || top.state === 'val') {
        throw makeCodeError('INVALID_JSON', `${label} 非法 ']'`);
      }
      stack.pop();
      const parent = stack[stack.length - 1];
      if (parent && parent.type === 'obj') parent.state = 'comma_or_end';
      else if (parent && parent.type === 'arr') parent.state = 'comma_or_end';
      i++;
      continue;
    }
    if (ch === ':') {
      if (!top || top.type !== 'obj' || top.state !== 'colon') {
        throw makeCodeError('INVALID_JSON', `${label} 非法 ':'`);
      }
      top.state = 'val';
      i++;
      continue;
    }
    if (ch === ',') {
      if (!top || top.state !== 'comma_or_end') {
        throw makeCodeError('INVALID_JSON', `${label} 非法 ','`);
      }
      top.state = top.type === 'obj' ? 'key' : 'val';
      i++;
      continue;
    }
    if (ch === '"') {
      const tok = scanStringToken(src, i, label);
      i = tok.nextIndex;
      if (top && top.type === 'obj' && (top.state === 'key' || top.state === 'key_or_end')) {
        const nfcKey = tok.value.normalize('NFC');
        if (top.seen.has(nfcKey)) {
          throw makeCodeError('DUPLICATE_JSON_KEY', `${label} 存在重复键或 NFC 碰撞键："${nfcKey}"`);
        }
        top.seen.add(nfcKey);
        top.state = 'colon';
      } else {
        if (top && top.type === 'obj') top.state = 'comma_or_end';
        else if (top && top.type === 'arr') top.state = 'comma_or_end';
      }
      continue;
    }
    // primitive token: number / true / false / null
    let j = i;
    while (j < n && !/[\s{}\[\]:,"]/.test(src[j])) j++;
    const rawAtom = src.slice(i, j);
    if (!rawAtom) throw makeCodeError('INVALID_JSON', `${label} 含非法字符`);
    if (rawAtom === 'NaN' || rawAtom === 'Infinity' || rawAtom === '-Infinity') {
      throw makeCodeError('NON_FINITE_JSON_VALUE', `${label} 含非有限数值字面量：${rawAtom}`);
    }
    if (top && top.type === 'obj' && (top.state === 'key' || top.state === 'key_or_end')) {
      throw makeCodeError('INVALID_JSON', `${label} 对象键必须为字符串`);
    }
    if (top && top.type === 'obj') top.state = 'comma_or_end';
    else if (top && top.type === 'arr') top.state = 'comma_or_end';
    i = j;
  }
}

function checkRecursiveStrings(v, label) {
  if (typeof v === 'string') {
    checkWellFormedString(v, label);
    return;
  }
  if (Array.isArray(v)) {
    for (const item of v) checkRecursiveStrings(item, label);
    return;
  }
  if (v && typeof v === 'object') {
    for (const [k, val] of Object.entries(v)) {
      checkWellFormedString(k, label);
      checkRecursiveStrings(val, label);
    }
  }
}

export function parseJsonStrict(rawText, label = 'json') {
  if (typeof rawText !== 'string') {
    throw makeCodeError('INVALID_JSON', `${label} 输入必须为字符串`);
  }
  const clean = stripBom(rawText);
  if (clean.includes('\u0000')) {
    throw makeCodeError('INVALID_JSON', `${label} 包含未转义 NUL 字节`);
  }
  if (!clean.trim()) {
    throw makeCodeError('INVALID_JSON', `${label} 内容为空`);
  }
  scanJsonStrictLex(clean, label);
  let parsed;
  try {
    parsed = JSON.parse(clean);
  } catch (err) {
    throw makeCodeError('INVALID_JSON', `${label} JSON 语法错误：${err.message}`);
  }
  checkRecursiveStrings(parsed, label);
  return parsed;
}

export function parseJsonFileStrict(filePath, fsMod = fs, label = null) {
  if (!filePath || !fsMod.existsSync(filePath)) {
    throw makeCodeError('FILE_NOT_FOUND', `文件不存在：${filePath}`, EXIT_GATE_FAIL);
  }
  const raw = fsMod.readFileSync(filePath, 'utf8');
  return parseJsonStrict(raw, label || filePath);
}

export function canonicalizePayloadValue(value) {
  if (value === null) return null;
  const t = typeof value;
  if (t === 'boolean') return value;
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw makeCodeError('NON_FINITE_JSON_VALUE', `Canonical 载荷包含非有限数字：${value}`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (t === 'string') {
    checkWellFormedString(value, 'Canonical 字符串');
    return value;
  }
  if (t === 'bigint' || t === 'function' || t === 'symbol') {
    throw makeCodeError('NON_FINITE_JSON_VALUE', `Canonical 载荷包含不支持的类型：${t}`);
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizePayloadValue(item)));
  }
  if (!isPlainObject(value)) {
    throw makeCodeError('NON_FINITE_JSON_VALUE', 'Canonical 载荷包含非普通对象');
  }
  const normMap = new Map();
  for (const [rawKey, val] of Object.entries(value)) {
    if (val === undefined) continue;
    checkWellFormedString(rawKey, 'Canonical 对象键');
    const nfcKey = rawKey.normalize('NFC');
    if (normMap.has(nfcKey)) {
      throw makeCodeError('DUPLICATE_JSON_KEY', `Canonical 对象存在 NFC 键碰撞："${nfcKey}"`);
    }
    normMap.set(nfcKey, val);
  }
  const out = {};
  for (const k of [...normMap.keys()].sort()) {
    out[k] = canonicalizePayloadValue(normMap.get(k));
  }
  return out;
}

export function canonicalJsonSha256FromPayload(obj, excludedTopKeys = []) {
  if (!isPlainObject(obj)) {
    throw makeCodeError('NON_FINITE_JSON_VALUE', 'canonicalJsonSha256FromPayload 顶层必须为普通对象');
  }
  const excl = new Set(excludedTopKeys.map((k) => String(k).normalize('NFC')));
  const filtered = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    checkWellFormedString(k, 'Canonical 顶层键');
    const nfcKey = k.normalize('NFC');
    if (excl.has(nfcKey)) continue;
    if (Object.prototype.hasOwnProperty.call(filtered, nfcKey)) {
      throw makeCodeError('DUPLICATE_JSON_KEY', `Canonical 顶层存在 NFC 键碰撞："${nfcKey}"`);
    }
    filtered[nfcKey] = v;
  }
  const canon = canonicalizePayloadValue(filtered);
  return crypto.createHash('sha256').update(JSON.stringify(canon), 'utf8').digest('hex');
}

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function numberToReducedFraction(num) {
  if (!Number.isFinite(num)) {
    throw makeCodeError('NON_FINITE_JSON_VALUE', `domainDigest 不接受非有限数字：${num}`);
  }
  if (Object.is(num, -0) || num === 0) return { num: 0n, den: 1n };
  const s = num.toString().toLowerCase();
  const [mantissa, expStr] = s.split('e');
  const exp = expStr ? parseInt(expStr, 10) : 0;
  const neg = mantissa.startsWith('-');
  const unsigned = neg ? mantissa.slice(1) : mantissa;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const digits = BigInt((intPart || '0') + fracPart);
  const scale = exp - fracPart.length;
  let numerator = neg ? -digits : digits;
  let denominator = 1n;
  if (scale >= 0) {
    numerator *= 10n ** BigInt(scale);
  } else {
    denominator = 10n ** BigInt(-scale);
  }
  const g = gcdBigInt(numerator, denominator);
  return { num: numerator / g, den: denominator / g };
}

function blockEncode(buf) {
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64BE(BigInt(buf.byteLength), 0);
  return Buffer.concat([lenBuf, buf]);
}

function encodeDomainValue(v) {
  if (v === null) return blockEncode(Buffer.from('n', 'ascii'));
  const t = typeof v;
  if (t === 'boolean') return blockEncode(Buffer.from(v ? 't' : 'f', 'ascii'));
  if (t === 'bigint') return blockEncode(Buffer.from('i' + v.toString(10), 'ascii'));
  if (t === 'number') {
    if (!Number.isFinite(v)) {
      throw makeCodeError('NON_FINITE_JSON_VALUE', `domainDigest 不接受非有限数字：${v}`);
    }
    if (Number.isInteger(v) && Number.isSafeInteger(v)) {
      const iv = Object.is(v, -0) ? 0 : v;
      return blockEncode(Buffer.from('i' + String(iv), 'ascii'));
    }
    const q = numberToReducedFraction(v);
    return blockEncode(Buffer.concat([Buffer.from('r', 'ascii'), encodeDomainValue(q.num), encodeDomainValue(q.den)]));
  }
  if (t === 'string') {
    checkWellFormedString(v, 'domainDigest 字符串');
    return blockEncode(Buffer.from('s' + v.normalize('NFC'), 'utf8'));
  }
  if (Array.isArray(v)) {
    const parts = [Buffer.from('a', 'ascii'), encodeDomainValue(v.length)];
    for (const item of v) parts.push(encodeDomainValue(item));
    return blockEncode(Buffer.concat(parts));
  }
  if (isPlainObject(v)) {
    if (v.__rational === true && typeof v.num === 'bigint' && typeof v.den === 'bigint' && v.den > 0n) {
      const g = gcdBigInt(v.num, v.den);
      return blockEncode(Buffer.concat([Buffer.from('r', 'ascii'), encodeDomainValue(v.num / g), encodeDomainValue(v.den / g)]));
    }
    const normMap = new Map();
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) continue;
      checkWellFormedString(k, 'domainDigest 对象键');
      const nk = k.normalize('NFC');
      if (normMap.has(nk)) {
        throw makeCodeError('DUPLICATE_JSON_KEY', `domainDigest 对象存在 NFC 键碰撞："${nk}"`);
      }
      normMap.set(nk, val);
    }
    const sortedKeys = [...normMap.keys()].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    const parts = [Buffer.from('o', 'ascii'), encodeDomainValue(sortedKeys.length)];
    for (const k of sortedKeys) {
      parts.push(encodeDomainValue(k));
      parts.push(encodeDomainValue(normMap.get(k)));
    }
    return blockEncode(Buffer.concat(parts));
  }
  throw makeCodeError('NON_FINITE_JSON_VALUE', `domainDigest 不支持的类型：${t}`);
}

export function domainDigest(domain, version, value) {
  const payload = Buffer.concat([
    encodeDomainValue(String(domain)),
    encodeDomainValue(version),
    encodeDomainValue(value),
  ]);
  return crypto.createHash('sha256').update(payload).digest('hex');
}
