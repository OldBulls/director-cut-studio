/**
 * director-cut-studio: v0.7.0 纯 Node.js 零依赖双语字幕 IR、ASS/SRT/VTT 多格式解析与门禁规则库
 */
import fs from 'node:fs';
import path from 'node:path';
import { SHA256_RE, stripBom } from '../fs-safe.mjs';
import { canonicalJsonSha256FromPayload, parseJsonFileStrict } from './canonical.mjs';
import { extractMeaningfulCore } from './reason-guard.mjs';

export const BILINGUAL_CAPTIONS_KIND = 'director-cut-studio.bilingual-captions';

export const VALID_SUBTITLE_MODES = Object.freeze(['zh-single', 'en-single', 'bilingual']);
export const VALID_ASPECT_RATIOS = Object.freeze(['9:16', '16:9', '1:1', '4:5']);

const VALID_MODE_SET = new Set(VALID_SUBTITLE_MODES);
const VALID_ASPECT_SET = new Set(VALID_ASPECT_RATIOS);
const VALID_SPOKEN_LANGS = new Set(['zh', 'en', 'mixed']);
const VALID_SPOKEN_SOURCES = new Set(['asr_word_aligned', 'srt_estimated', 'manual_locked']);
const VALID_TRANS_LANGS = new Set(['en', 'zh']);
const VALID_TRANS_SOURCES = new Set(['none', 'external_translation', 'paired_srt_second_line']);
const VALID_TRACK_ORDERS = new Set(['zh_top_en_bottom', 'en_top_zh_bottom', 'single']);
const VALID_OVERFLOW_TRACKS = new Set(['spoken', 'translation']);

const TOP_KEYS = [
  'schemaVersion', 'kind', 'mode', 'aspect_ratio', 'canvas',
  'spoken_track', 'translation_track', 'layout', 'diagnostics',
];
const CANVAS_KEYS = ['width', 'height', 'fps_rational'];
const SPOKEN_TRACK_REQUIRED = [
  'language', 'source_mode', 'task', 'translate_to_en', 'baseline_cues_sha256', 'cues',
];
const SPOKEN_TRACK_ALLOWED = new Set([...SPOKEN_TRACK_REQUIRED, 'words']);
const SPOKEN_CUE_REQUIRED = ['id', 'start_s', 'end_s', 'text'];
const SPOKEN_CUE_ALLOWED = new Set([...SPOKEN_CUE_REQUIRED, 'parent_id', 'lang']);
const WORD_REQUIRED = ['w', 'start_s', 'end_s'];
const WORD_ALLOWED = new Set([...WORD_REQUIRED, 'probability']);
const TRANS_TRACK_KEYS = [
  'enabled', 'target_language', 'source_mode', 'affects_spoken_clock', 'cues',
];
const TRANS_CUE_REQUIRED = ['id', 'start_s', 'end_s', 'text'];
const TRANS_CUE_ALLOWED = new Set([...TRANS_CUE_REQUIRED, 'ref_cue_id', 'ref_cue_ids', 'lang']);
const LAYOUT_KEYS = [
  'track_order', 'wrap_style', 'scaled_border_and_shadow', 'drawn_progress_bar',
  'native_chapters_only', 'play_res_x', 'play_res_y', 'margin_l', 'margin_r',
  'spoken_margin_v', 'translation_margin_v', 'spoken_font_size', 'translation_font_size',
];
const DIAG_KEYS = [
  'rebalanced_orphan_count', 'stripped_trailing_punct_count', 'spoken_clock_drift_ms', 'overflow_cues',
];
const OVERFLOW_CUE_KEYS = ['cue_id', 'track', 'char_len', 'limit', 'text'];

const TRAILING_PUNCT_RE = /[。，、；：？！,.!?;:]+$/;
const CJK_CHAR_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;
const EN_CONTRACTION_FRAGMENT_RE = /^(?:['’](?:s|t|re|ve|ll|d|m)|n['’]t)$/i;

function isPlainObj(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function checkAllowedAndRequiredKeys(obj, requiredKeys, allowedSet) {
  if (!isPlainObj(obj)) return { ok: false, detail: '必须为对象' };
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (!allowedSet.has(k)) {
      return { ok: false, detail: `存在未声明多余字段 "${k}"` };
    }
  }
  for (const rk of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, rk)) {
      return { ok: false, detail: `缺少必填字段 "${rk}"` };
    }
  }
  return { ok: true };
}

function checkExactKeys(obj, expectedKeys) {
  return checkAllowedAndRequiredKeys(obj, expectedKeys, new Set(expectedKeys));
}

function isNonEmptyStr(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPosInt(v) {
  return Number.isInteger(v) && v >= 1;
}

function isNonNegInt(v) {
  return Number.isInteger(v) && v >= 0;
}

/**
 * 计算单行字幕视觉字元长度：CJK/全角计 1，ASCII 可见字符每 2 个计 1 向上取整。
 */
export function computeVisualLen(text) {
  let cjkUnits = 0;
  let asciiVisible = 0;
  for (const ch of String(text || '')) {
    if (/\s/.test(ch)) continue;
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) asciiVisible += 1;
    else cjkUnits += 1;
  }
  return cjkUnits + Math.ceil(asciiVisible / 2);
}

/**
 * 纯英文单行长度（无 CJK）：折叠连续空白为单空格后计字符数。
 */
export function computeEnglishLineLength(text) {
  const collapsed = String(text || '').trim().replace(/\s+/g, ' ');
  return Array.from(collapsed).length;
}

/**
 * 计算原声时间轴基准摘要：将 cues 归一化为 { id, start_s, end_s }（3 位小数秒），
 * 外包 { cues } 后调用 canonicalJsonSha256FromPayload({ cues })。
 */
export function computeSpokenClockDigest(cues) {
  const list = Array.isArray(cues) ? cues : [];
  const triples = list.map((c, i) => ({
    id: String(c?.id ?? `SUB${i + 1}`),
    start_s: Math.round(Number(c?.start_s) * 1000) / 1000,
    end_s: Math.round(Number(c?.end_s) * 1000) / 1000,
  }));
  return canonicalJsonSha256FromPayload({ cues: triples });
}

function parseSrtOrVttTime(ts) {
  const m = String(ts || '').trim().match(/^(?:(\d{1,2}):)?(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!m) return NaN;
  const hh = m[1] ? Number(m[1]) : 0;
  const mm = Number(m[2]);
  const ss = Number(m[3]);
  const ms = Number(m[4].padEnd(3, '0'));
  return hh * 3600 + mm * 60 + ss + ms / 1000;
}

function parseAssTime(ts) {
  const m = String(ts || '').trim().match(/^(\d{1,2}):(\d{2}):(\d{2})\.(\d{2,3})$/);
  if (!m) return NaN;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3]);
  const frac = m[4].length === 2 ? Number(m[4]) / 100 : Number(m[4]) / 1000;
  return hh * 3600 + mm * 60 + ss + frac;
}

/**
 * 解析 ASS 文件，提取 [Script Info]、[V4+ Styles]（按 Format 动态映射）与 [Events] Dialogue。
 */
export function parseAssContent(rawText) {
  const normalized = stripBom(String(rawText || '')).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  let section = '';
  const scriptInfo = {};
  let styleFormat = null;
  const styles = new Map();
  let eventFormat = null;
  const dialogues = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    const secMatch = line.match(/^\[(.+)\]$/);
    if (secMatch) {
      section = secMatch[1].trim().toLowerCase();
      continue;
    }

    if (section === 'script info') {
      const idx = line.indexOf(':');
      if (idx > 0) {
        const key = line.slice(0, idx).trim().toLowerCase();
        const val = line.slice(idx + 1).trim();
        scriptInfo[key] = val;
      }
      continue;
    }

    if (section === 'v4+ styles' || section === 'v4 styles') {
      if (line.toLowerCase().startsWith('format:')) {
        styleFormat = line.slice(7).split(',').map((s) => s.trim().toLowerCase());
      } else if (line.toLowerCase().startsWith('style:') && Array.isArray(styleFormat)) {
        const parts = line.slice(6).split(',').map((s) => s.trim());
        const obj = {};
        for (let i = 0; i < styleFormat.length; i++) {
          obj[styleFormat[i]] = parts[i] ?? '';
        }
        if (obj.name) {
          styles.set(obj.name, {
            name: obj.name,
            fontSize: Number(obj.fontsize),
            marginL: Number(obj.marginl),
            marginR: Number(obj.marginr),
            marginV: Number(obj.marginv),
            alignment: Number(obj.alignment),
          });
        }
      }
      continue;
    }

    if (section === 'events') {
      if (line.toLowerCase().startsWith('format:')) {
        eventFormat = line.slice(7).split(',').map((s) => s.trim().toLowerCase());
      } else if (line.toLowerCase().startsWith('dialogue:') && Array.isArray(eventFormat)) {
        const body = line.slice(9).trimStart();
        const cols = [];
        let cursor = 0;
        for (let i = 0; i < eventFormat.length - 1; i++) {
          const comma = body.indexOf(',', cursor);
          if (comma === -1) break;
          cols.push(body.slice(cursor, comma).trim());
          cursor = comma + 1;
        }
        cols.push(body.slice(cursor));
        const obj = {};
        for (let i = 0; i < eventFormat.length; i++) {
          obj[eventFormat[i]] = cols[i] ?? '';
        }
        const rawDlgText = String(obj.text ?? '');
        const hasAssLineBreak = /\\[Nn]/.test(rawDlgText) || /[\r\n]/.test(rawDlgText);
        const strippedText = rawDlgText.replace(/\{[^}]*\}/g, '');
        dialogues.push({
          style: String(obj.style || 'Default'),
          start_s: parseAssTime(obj.start),
          end_s: parseAssTime(obj.end),
          rawText: rawDlgText,
          text: strippedText,
          hasAssLineBreak,
          marginL: obj.marginl ? Number(obj.marginl) : 0,
          marginR: obj.marginr ? Number(obj.marginr) : 0,
          marginV: obj.marginv ? Number(obj.marginv) : 0,
        });
      }
    }
  }

  const wrapStyleRaw = scriptInfo.wrapstyle;
  const wrapStyle = wrapStyleRaw !== undefined && /^-?\d+$/.test(wrapStyleRaw) ? Number(wrapStyleRaw) : null;
  const playResX = scriptInfo.playresx !== undefined && /^\d+$/.test(scriptInfo.playresx) ? Number(scriptInfo.playresx) : null;
  const playResY = scriptInfo.playresy !== undefined && /^\d+$/.test(scriptInfo.playresy) ? Number(scriptInfo.playresy) : null;
  const scaledBorder = scriptInfo.scaledborderandshadow !== undefined
    ? ['yes', 'true', '1'].includes(String(scriptInfo.scaledborderandshadow).toLowerCase())
    : null;

  return {
    scriptInfo,
    wrapStyle,
    playResX,
    playResY,
    scaledBorder,
    styles,
    dialogues,
  };
}

/**
 * 解析字幕文件：支持 bilingual-captions-v1 JSON、兼容单轨 JSON、ASS、SRT/VTT。
 */
export function parseSubtitleDocument(absPath, { subtitleMode = 'auto', fsMod = fs } = {}) {
  const ext = path.extname(absPath).toLowerCase();
  if (ext === '.json') {
    const doc = parseJsonFileStrict(absPath, fsMod, 'subtitles');
    if (
      isPlainObj(doc) &&
      (doc.kind === BILINGUAL_CAPTIONS_KIND ||
        Object.prototype.hasOwnProperty.call(doc, 'spoken_track') ||
        Object.prototype.hasOwnProperty.call(doc, 'translation_track'))
    ) {
      return { format: 'bilingual-ir', doc, filePath: absPath };
    }
    if (Array.isArray(doc)) return { format: 'legacy-json', cues: doc, filePath: absPath };
    if (isPlainObj(doc) && Array.isArray(doc.cues)) return { format: 'legacy-json', cues: doc.cues, filePath: absPath };
    if (isPlainObj(doc) && Array.isArray(doc.captions)) return { format: 'legacy-json', cues: doc.captions, filePath: absPath };
    return { format: 'invalid', doc, filePath: absPath };
  }

  const raw = stripBom(fsMod.readFileSync(absPath, 'utf8'));
  if (ext === '.ass') {
    return { format: 'ass', parsed: parseAssContent(raw), filePath: absPath };
  }

  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocksRaw = normalized.split(/\n{2,}/);
  const blocks = [];
  for (const blk of blocksRaw) {
    const lines = blk.split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0);
    if (lines.length === 0) continue;
    if (lines[0].startsWith('WEBVTT') || lines[0].startsWith('NOTE')) continue;
    let timeIdx = 0;
    if (!lines[0].includes('-->') && lines.length >= 2 && lines[1].includes('-->')) {
      timeIdx = 1;
    }
    if (!lines[timeIdx] || !lines[timeIdx].includes('-->')) continue;
    const [rawStart, rawEndPart] = lines[timeIdx].split('-->');
    const rawEnd = String(rawEndPart || '').trim().split(/\s+/)[0];
    const startS = parseSrtOrVttTime(rawStart);
    const endS = parseSrtOrVttTime(rawEnd);
    const textLines = lines.slice(timeIdx + 1);
    blocks.push({
      id: `SUB${blocks.length + 1}`,
      start_s: startS,
      end_s: endS,
      lines: textLines,
      text: textLines.join('\n'),
    });
  }
  const baseLower = path.basename(absPath).toLowerCase();
  const isBilingualByName = baseLower.endsWith('.bilingual.srt') || baseLower.endsWith('.bilingual.vtt');
  return {
    format: ext === '.vtt' ? 'vtt' : 'srt',
    blocks,
    isBilingualByName,
    filePath: absPath,
  };
}

/**
 * 提取 --spoken-baseline 基准原声条目的三类形态：
 * 形态 A：bilingual-captions-v1 IR -> doc.spoken_track.cues
 * 形态 B：{ spoken_track: { cues } } / { cues } / { segments }
 * 形态 C：顶层非空数组 [...]
 */
export function extractBaselineCues(rawDoc) {
  let list = null;
  if (Array.isArray(rawDoc)) {
    list = rawDoc;
  } else if (isPlainObj(rawDoc)) {
    if (rawDoc.kind === BILINGUAL_CAPTIONS_KIND && Array.isArray(rawDoc.spoken_track?.cues)) {
      list = rawDoc.spoken_track.cues;
    } else if (Array.isArray(rawDoc.spoken_track?.cues)) {
      list = rawDoc.spoken_track.cues;
    } else if (Array.isArray(rawDoc.cues)) {
      list = rawDoc.cues;
    } else if (Array.isArray(rawDoc.segments)) {
      list = rawDoc.segments;
    }
  }
  if (!Array.isArray(list) || list.length === 0) {
    return {
      ok: false,
      code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID',
      message: 'spoken-baseline 必须包含非空的 cues / spoken_track.cues / segments 数组',
      cues: [],
    };
  }
  const normalized = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!isPlainObj(item)) {
      return {
        ok: false,
        code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID',
        message: `spoken-baseline 第 ${i + 1} 项必须为对象`,
        cues: [],
      };
    }
    const rawStart = item.start_s !== undefined ? item.start_s : item.start;
    const rawEnd = item.end_s !== undefined ? item.end_s : item.end;
    const startS = Number(rawStart);
    const endS = Number(rawEnd);
    if (!Number.isFinite(startS) || !Number.isFinite(endS) || startS < 0 || startS >= endS) {
      return {
        ok: false,
        code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID',
        message: `spoken-baseline 第 ${i + 1} 项时间字段非法 [${rawStart}, ${rawEnd}]`,
        cues: [],
      };
    }
    const hasExplicitId = typeof item.id === 'string' && item.id.trim().length > 0;
    normalized.push({
      id: hasExplicitId ? item.id : null,
      hasExplicitId,
      start_s: startS,
      end_s: endS,
    });
  }
  return { ok: true, cues: normalized };
}

/**
 * 按 R4 §2.2 4 行表比对实际原声轨与 baseline。
 */
function compareWithBaseline({ actualCues, baselineRaw, isBilingualIr }) {
  const errors = [];
  const extracted = extractBaselineCues(baselineRaw);
  if (!extracted.ok) {
    errors.push({ code: extracted.code, message: extracted.message });
    return { errors, driftMs: 0 };
  }
  const baseCues = extracted.cues;

  // 检查双方显式 id 重复 -> SUBTITLE_CLOCK_ISOLATION_VIOLATION
  const seenBaseIds = new Set();
  for (const b of baseCues) {
    if (b.hasExplicitId) {
      if (seenBaseIds.has(b.id)) {
        errors.push({
          code: 'SUBTITLE_CLOCK_ISOLATION_VIOLATION',
          message: `spoken-baseline 内部存在重复 id："${b.id}"`,
        });
      }
      seenBaseIds.add(b.id);
    }
  }
  const seenActualIds = new Set();
  for (const a of actualCues) {
    if (typeof a?.id === 'string' && a.id.trim().length > 0 && a._explicitId !== false) {
      if (seenActualIds.has(a.id)) {
        errors.push({
          code: 'SUBTITLE_CLOCK_ISOLATION_VIOLATION',
          message: `原声字幕内部存在重复 id："${a.id}"`,
        });
      }
      seenActualIds.add(a.id);
    }
  }
  if (errors.length > 0) {
    return { errors, driftMs: 0 };
  }

  if (isBilingualIr) {
    // 双轨 IR：禁止自动补 SUBn，baseline 每项必含显式非空 id
    for (let i = 0; i < baseCues.length; i++) {
      if (!baseCues[i].hasExplicitId) {
        errors.push({
          code: 'SUBTITLE_SPOKEN_CLOCK_DRIFT',
          message: `双轨 IR 比对禁止自动补位 ID：spoken-baseline 第 ${i + 1} 项缺少显式 id`,
        });
        return { errors, driftMs: 0 };
      }
    }
  }

  if (actualCues.length !== baseCues.length) {
    errors.push({
      code: 'SUBTITLE_SPOKEN_CLOCK_DRIFT',
      message: `原声字幕条数（${actualCues.length}）与 spoken-baseline 条数（${baseCues.length}）不一致（疑似传入未拆句段级文件或增删条目）`,
    });
    return { errors, driftMs: 0 };
  }

  let maxDriftMs = 0;
  for (let i = 0; i < actualCues.length; i++) {
    const a = actualCues[i];
    const b = baseCues[i];
    const actualId = (typeof a.id === 'string' && a.id.trim().length > 0) ? a.id : `SUB${i + 1}`;
    const baseId = isBilingualIr ? b.id : (b.hasExplicitId ? b.id : `SUB${i + 1}`);
    if (actualId !== baseId) {
      errors.push({
        code: 'SUBTITLE_SPOKEN_CLOCK_DRIFT',
        message: `第 ${i + 1} 条原声 id（"${actualId}"）与 spoken-baseline id（"${baseId}"）不匹配`,
      });
      continue;
    }
    const aStartMs = Math.round(Number(a.start_s) * 1000);
    const aEndMs = Math.round(Number(a.end_s) * 1000);
    const bStartMs = Math.round(Number(b.start_s) * 1000);
    const bEndMs = Math.round(Number(b.end_s) * 1000);
    const diff = Math.max(Math.abs(aStartMs - bStartMs), Math.abs(aEndMs - bEndMs));
    if (diff > maxDriftMs) maxDriftMs = diff;
    if (diff >= 1) {
      errors.push({
        code: 'SUBTITLE_SPOKEN_CLOCK_DRIFT',
        message: `原声条目 "${actualId}" 与 spoken-baseline 时间漂移 ${diff}ms（要求 0ms）`,
      });
    }
  }

  return { errors, driftMs: maxDriftMs };
}

/**
 * 校验单条轨道（spoken 或 translation）内所有条目的时序、单行、字数、孤字/劈词、尾标点。
 */
function evaluateSingleTrackCues({
  cues,
  trackLabel,
  mode,
  aspectRatio,
  durationS,
  voiceDeclared = false,
  allowEmpty = false,
}) {
  const errors = [];
  const warnings = [];
  let overflowCount = 0;

  if (!Array.isArray(cues)) {
    errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: `${trackLabel}字幕列表必须为数组` });
    return { errors, warnings, overflowCount };
  }
  if (cues.length === 0) {
    if (!allowEmpty && voiceDeclared) {
      errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: '有声口播项目显式声明了空字幕数组' });
    }
    return { errors, warnings, overflowCount };
  }

  const isPortrait = String(aspectRatio || '').trim() === '9:16' || String(aspectRatio || '').trim() === '4:5';
  const cjkBaseLimit = isPortrait ? 14 : 20;
  const cjkHardLimit = mode === 'bilingual' ? (isPortrait ? 15 : 22) : cjkBaseLimit;
  const enHardLimit = isPortrait ? 36 : 44;

  let prevEnd = -Infinity;
  let prevText = '';

  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (!isPlainObj(c) || typeof c.text !== 'string') {
      errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: `${trackLabel}第 ${i + 1} 条字幕格式非法` });
      continue;
    }
    const start = Number(c.start_s);
    const end = Number(c.end_s);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= end) {
      errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: `${trackLabel}第 ${i + 1} 条字幕时间范围非法 [${start}, ${end}]` });
    } else {
      if (start < prevEnd - 1e-6) {
        errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: `${trackLabel}第 ${i + 1} 条字幕与前一条逆序或重叠（${start} < ${prevEnd}）` });
      }
      if (Number.isFinite(durationS) && durationS > 0 && end > durationS + 0.1 + 1e-6) {
        errors.push({ code: 'SUBTITLE_TIMELINE_OVERLAP', message: `${trackLabel}第 ${i + 1} 条字幕结束时间 ${end}s 超出片长 ${durationS}s` });
      }
      prevEnd = end;
    }

    const rawText = c.text;
    if (/[\r\n]/.test(rawText) || c._hasAssLineBreak === true) {
      errors.push({ code: 'SUBTITLE_MULTILINE_FORBIDDEN', message: `${trackLabel}第 ${i + 1} 条字幕包含多行折行` });
    }
    const trimmed = rawText.trim();
    if (TRAILING_PUNCT_RE.test(trimmed)) {
      errors.push({ code: 'SUBTITLE_TRAILING_PUNCTUATION', message: `${trackLabel}第 ${i + 1} 条字幕末尾残留句读标点："${trimmed}"` });
    }

    const hasCjk = CJK_CHAR_RE.test(trimmed);
    if (hasCjk) {
      const visualLen = computeVisualLen(trimmed);
      if (visualLen > cjkHardLimit) {
        overflowCount += 1;
        errors.push({
          code: 'SUBTITLE_LINE_TOO_LONG',
          message: `${trackLabel}第 ${i + 1} 条字幕视觉长度 ${visualLen} 超过上限 ${cjkHardLimit}："${trimmed}"`,
        });
      } else if (mode === 'bilingual' && visualLen > cjkBaseLimit) {
        warnings.push({
          code: 'SUBTITLE_LINE_NEAR_LIMIT',
          message: `${trackLabel}第 ${i + 1} 条双语中文字幕长度 ${visualLen} 落入宽限档 (${cjkBaseLimit + 1}..${cjkHardLimit})："${trimmed}"`,
        });
      }

      const core = extractMeaningfulCore(trimmed);
      if (core.length === 1 && !/^\d$/.test(core.core)) {
        errors.push({ code: 'SUBTITLE_ORPHAN_OR_SPLIT_WORD', message: `${trackLabel}第 ${i + 1} 条字幕为单字孤行："${trimmed}"` });
      }
    } else {
      const enLen = computeEnglishLineLength(trimmed);
      if (enLen > enHardLimit) {
        overflowCount += 1;
        errors.push({
          code: 'SUBTITLE_LINE_TOO_LONG',
          message: `${trackLabel}第 ${i + 1} 条纯英文字幕长度 ${enLen} 超过上限 ${enHardLimit}："${trimmed}"`,
        });
      }
      if (
        EN_CONTRACTION_FRAGMENT_RE.test(trimmed) ||
        (/^[A-Za-z]$/.test(trimmed) && trimmed !== 'I' && trimmed !== 'A' && trimmed !== 'a')
      ) {
        errors.push({ code: 'SUBTITLE_ORPHAN_OR_SPLIT_WORD', message: `${trackLabel}第 ${i + 1} 条英文字幕为孤立残片："${trimmed}"` });
      }
    }

    if (/[A-Za-z]-$/.test(prevText) && /^[A-Za-z]/.test(trimmed)) {
      errors.push({
        code: 'SUBTITLE_ORPHAN_OR_SPLIT_WORD',
        message: `${trackLabel}第 ${i} 与第 ${i + 1} 条字幕存在英文单词跨条连字符劈裂："${prevText}" / "${trimmed}"`,
      });
    }
    prevText = trimmed;
  }

  return { errors, warnings, overflowCount };
}

/**
 * 校验安全区边距、WrapStyle: 2、禁画内进度条与双语字号比（统一复用 SUBTITLE_OUT_OF_SAFE_ZONE）。
 */
function evaluateLayoutSafeZone({ layout, aspectRatio, isBilingual }) {
  const errors = [];
  const isPortrait = String(aspectRatio || '').trim() === '9:16' || String(aspectRatio || '').trim() === '4:5';
  const minMarginLR = isPortrait ? 80 : 64;

  if (layout.wrap_style !== 2) {
    errors.push({
      code: 'SUBTITLE_OUT_OF_SAFE_ZONE',
      message: `字幕 WrapStyle 必须为 2（禁止软折行，实际 ${layout.wrap_style}）`,
    });
  }
  if (layout.drawn_progress_bar === true) {
    errors.push({
      code: 'SUBTITLE_OUT_OF_SAFE_ZONE',
      message: '严禁在画内自绘播放进度条（drawn_progress_bar 必须为 false）',
    });
  }
  if (Number(layout.margin_l) < minMarginLR || Number(layout.margin_r) < minMarginLR) {
    errors.push({
      code: 'SUBTITLE_OUT_OF_SAFE_ZONE',
      message: `左右安全边距 MarginL=${layout.margin_l}, MarginR=${layout.margin_r} 低于 ${aspectRatio} 下限 ${minMarginLR}`,
    });
  }

  if (isBilingual) {
    const sV = Number(layout.spoken_margin_v);
    const tV = Number(layout.translation_margin_v);
    const bottomV = Math.min(sV, tV);
    const topV = Math.max(sV, tV);
    const minBottom = isPortrait ? 220 : 44;
    const minGap = isPortrait ? 48 : 42;
    const maxTop = isPortrait ? 460 : 220;

    if (!Number.isFinite(bottomV) || !Number.isFinite(topV) || bottomV < minBottom || topV < bottomV + minGap || topV > maxTop) {
      errors.push({
        code: 'SUBTITLE_OUT_OF_SAFE_ZONE',
        message: `双语垂直安全区不合规：下轨 MarginV=${bottomV}（需 >=${minBottom}），上轨 MarginV=${topV}（需 >=${bottomV + minGap} 且 <=${maxTop}）`,
      });
    }
    const sFont = Number(layout.spoken_font_size);
    const tFont = Number(layout.translation_font_size);
    if (Number.isFinite(sFont) && Number.isFinite(tFont) && tFont > 0) {
      const ratio = sFont / tFont;
      if (ratio < 1.25 - 1e-9 || ratio > 2.20 + 1e-9) {
        errors.push({
          code: 'SUBTITLE_OUT_OF_SAFE_ZONE',
          message: `双语主次字号比 ${ratio.toFixed(3)}（${sFont}/${tFont}）超出 [1.25, 2.20] 安全范围`,
        });
      }
    }
  } else {
    const sV = Number(layout.spoken_margin_v);
    const minV = isPortrait ? 220 : 48;
    const maxV = isPortrait ? 420 : 180;
    if (!Number.isFinite(sV) || sV < minV || sV > maxV) {
      errors.push({
        code: 'SUBTITLE_OUT_OF_SAFE_ZONE',
        message: `单轨垂直安全边距 MarginV=${sV} 超出 ${aspectRatio} 合法区间 [${minV}, ${maxV}]`,
      });
    }
  }

  return errors;
}

/**
 * 全量校验 bilingual-captions-v1 IR 文档。
 */
function evaluateBilingualIrDocument({ doc, subtitleMode = 'auto', aspectRatio = '', durationS = null, spokenBaseline = null }) {
  const errors = [];
  const warnings = [];
  let affectsSpokenClock = false;
  let spokenClockDriftMs = 0;
  let overflowCueCount = 0;

  // 1) 顶层全字段白名单与基础枚举校验
  const topChk = checkExactKeys(doc, TOP_KEYS);
  if (!topChk.ok) {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `双轨字幕 IR 顶层${topChk.detail}` });
    return {
      errors,
      warnings,
      summary: {
        checked: true,
        mode: VALID_MODE_SET.has(doc?.mode) ? doc.mode : null,
        cue_count: 0,
        spoken_cue_count: 0,
        translation_cue_count: 0,
        affects_spoken_clock: null,
        spoken_clock_drift_ms: null,
        overflow_cue_count: 0,
      },
    };
  }

  if (doc.schemaVersion !== 1 || doc.kind !== BILINGUAL_CAPTIONS_KIND) {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'IR schemaVersion 必须为 1 且 kind 必须为 director-cut-studio.bilingual-captions' });
  }
  if (!VALID_MODE_SET.has(doc.mode)) {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `非法 mode 枚举：${doc.mode}` });
  }
  if (!VALID_ASPECT_SET.has(doc.aspect_ratio)) {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `非法 aspect_ratio 枚举：${doc.aspect_ratio}` });
  }
  if (subtitleMode && subtitleMode !== 'auto' && doc.mode !== subtitleMode) {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `IR mode=${doc.mode} 与 --subtitle-mode=${subtitleMode} 不一致` });
  }

  // 2) canvas 闭合 3 键
  const canvasChk = checkExactKeys(doc.canvas, CANVAS_KEYS);
  if (!canvasChk.ok) {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `canvas ${canvasChk.detail}` });
  } else {
    const { width, height, fps_rational: fpsRat } = doc.canvas;
    const fpsValid = Array.isArray(fpsRat) && fpsRat.length === 2 &&
      isPosInt(fpsRat[0]) && isPosInt(fpsRat[1]) && (fpsRat[0] / fpsRat[1]) <= 240;
    if (!isPosInt(width) || !isPosInt(height) || !fpsValid) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'canvas width/height/fps_rational 不合法' });
    }
  }

  // 3) spoken_track 闭合键、锁、cues[] 与 words[]
  const st = doc.spoken_track;
  const stChk = checkAllowedAndRequiredKeys(st, SPOKEN_TRACK_REQUIRED, SPOKEN_TRACK_ALLOWED);
  if (!stChk.ok) {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track ${stChk.detail}` });
  }
  const spokenCues = Array.isArray(st?.cues) ? st.cues : [];
  if (stChk.ok) {
    if (!VALID_SPOKEN_LANGS.has(st.language)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `非法 spoken_track.language：${st.language}` });
    }
    if (!VALID_SPOKEN_SOURCES.has(st.source_mode)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `非法 spoken_track.source_mode：${st.source_mode}` });
    }
    if (st.task !== 'transcribe' || st.translate_to_en !== false) {
      errors.push({
        code: 'SUBTITLE_CLOCK_ISOLATION_VIOLATION',
        message: `原声轨禁止 ASR 翻译锁违例（task=${st.task}, translate_to_en=${st.translate_to_en}）`,
      });
    }
    if (!SHA256_RE.test(String(st.baseline_cues_sha256 || ''))) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'spoken_track.baseline_cues_sha256 非法 64 位十六进制摘要' });
    }
    if (!Array.isArray(st.cues) || st.cues.length === 0) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'spoken_track.cues 必须为非空数组' });
    }
  }

  const spokenIndexById = new Map();
  for (let i = 0; i < spokenCues.length; i++) {
    const c = spokenCues[i];
    const cChk = checkAllowedAndRequiredKeys(c, SPOKEN_CUE_REQUIRED, SPOKEN_CUE_ALLOWED);
    if (!cChk.ok) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.cues[${i}] ${cChk.detail}` });
      continue;
    }
    if (!isNonEmptyStr(c.id)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.cues[${i}].id 必须为非空字符串` });
    } else if (spokenIndexById.has(c.id)) {
      errors.push({ code: 'SUBTITLE_CLOCK_ISOLATION_VIOLATION', message: `spoken_track.cues 存在重复 id："${c.id}"` });
    } else {
      spokenIndexById.set(c.id, i);
    }
    if (c.parent_id !== undefined && !isNonEmptyStr(c.parent_id)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.cues[${i}].parent_id 必须为非空字符串` });
    }
    if (c.lang !== undefined && !VALID_SPOKEN_LANGS.has(c.lang)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.cues[${i}].lang 非法：${c.lang}` });
    }
    if (!isNonEmptyStr(c.text)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.cues[${i}].text 必须为非空字符串` });
    }
  }

  // spoken_track.words[] 可选词级时间戳校验
  if (st && st.words !== undefined) {
    if (!Array.isArray(st.words)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'spoken_track.words 必须为数组' });
    } else {
      let prevWordStart = -Infinity;
      let wordInvalid = false;
      for (let k = 0; k < st.words.length; k++) {
        const w = st.words[k];
        const wChk = checkAllowedAndRequiredKeys(w, WORD_REQUIRED, WORD_ALLOWED);
        if (!wChk.ok) {
          errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.words[${k}] ${wChk.detail}` });
          wordInvalid = true;
          continue;
        }
        const ws = Number(w.start_s);
        const we = Number(w.end_s);
        if (!isNonEmptyStr(w.w) || !Number.isFinite(ws) || !Number.isFinite(we) || ws < 0 || we < ws) {
          errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.words[${k}] 字段或时间区间非法` });
          wordInvalid = true;
          continue;
        }
        if (w.probability !== undefined && (typeof w.probability !== 'number' || !Number.isFinite(w.probability) || w.probability < 0 || w.probability > 1)) {
          errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.words[${k}].probability 越界` });
          wordInvalid = true;
          continue;
        }
        if (k > 0 && ws < prevWordStart - 1e-3 - 1e-9) {
          errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.words[${k}] 时间逆序（${ws} < ${prevWordStart}）` });
          wordInvalid = true;
        }
        prevWordStart = ws;
      }
      if (!wordInvalid && st.words.length > 0 && spokenCues.length > 0) {
        const firstCueStart = Number(spokenCues[0]?.start_s);
        const lastCueEnd = Number(spokenCues[spokenCues.length - 1]?.end_s);
        const boundEnd = (Number.isFinite(durationS) && durationS > 0) ? durationS : lastCueEnd;
        const firstWordStart = Number(st.words[0].start_s);
        const lastWordEnd = Number(st.words[st.words.length - 1].end_s);
        if (Number.isFinite(firstCueStart) && firstWordStart < firstCueStart - 0.05 - 1e-9) {
          errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.words 首词时间 ${firstWordStart}s 早于原声首句下界` });
        }
        if (Number.isFinite(boundEnd) && lastWordEnd > boundEnd + 0.1 + 1e-9) {
          errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `spoken_track.words 末词时间 ${lastWordEnd}s 超出原声/片长上界 ${boundEnd}s` });
        }
      }
    }
  }

  // 4) translation_track 闭合键、affects_spoken_clock、oneOf 互斥与参考窗校验
  const tt = doc.translation_track;
  const ttChk = checkExactKeys(tt, TRANS_TRACK_KEYS);
  if (!ttChk.ok) {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `translation_track ${ttChk.detail}` });
  }
  const transCues = Array.isArray(tt?.cues) ? tt.cues : [];
  if (ttChk.ok) {
    if (typeof tt.enabled !== 'boolean') {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'translation_track.enabled 必须为布尔值' });
    }
    if (tt.target_language !== null && !VALID_TRANS_LANGS.has(tt.target_language)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `非法 translation_track.target_language：${tt.target_language}` });
    }
    if (!VALID_TRANS_SOURCES.has(tt.source_mode)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `非法 translation_track.source_mode：${tt.source_mode}` });
    }
    if (tt.affects_spoken_clock !== false) {
      affectsSpokenClock = true;
      errors.push({
        code: 'SUBTITLE_CLOCK_ISOLATION_VIOLATION',
        message: 'translation_track.affects_spoken_clock 必须恒为 false（严禁翻译影响原声时钟）',
      });
    }
    if (!Array.isArray(tt.cues)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'translation_track.cues 必须为数组' });
    }
  }

  const seenTransIds = new Set();
  for (let i = 0; i < transCues.length; i++) {
    const tc = transCues[i];
    const tcChk = checkAllowedAndRequiredKeys(tc, TRANS_CUE_REQUIRED, TRANS_CUE_ALLOWED);
    if (!tcChk.ok) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `translation_track.cues[${i}] ${tcChk.detail}` });
      continue;
    }
    if (!isNonEmptyStr(tc.id)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `translation_track.cues[${i}].id 必须为非空字符串` });
    } else if (seenTransIds.has(tc.id)) {
      errors.push({ code: 'SUBTITLE_CLOCK_ISOLATION_VIOLATION', message: `translation_track.cues 存在重复 id："${tc.id}"` });
    } else {
      seenTransIds.add(tc.id);
    }
    if (tc.lang !== undefined && !VALID_TRANS_LANGS.has(tc.lang)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `translation_track.cues[${i}].lang 非法：${tc.lang}` });
    }
    if (!isNonEmptyStr(tc.text)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `translation_track.cues[${i}].text 必须为非空字符串` });
    }

    // oneOf 互斥：ref_cue_id xor ref_cue_ids
    const hasSingle = Object.prototype.hasOwnProperty.call(tc, 'ref_cue_id');
    const hasMulti = Object.prototype.hasOwnProperty.call(tc, 'ref_cue_ids');
    if (hasSingle === hasMulti) {
      errors.push({
        code: 'SUBTITLE_CLOCK_ISOLATION_VIOLATION',
        message: `translation_track.cues[${i}] 必须且只能二选一填写 ref_cue_id 或 ref_cue_ids`,
      });
      continue;
    }

    let refStart = null;
    let refEnd = null;
    if (hasSingle) {
      if (!isNonEmptyStr(tc.ref_cue_id) || !spokenIndexById.has(tc.ref_cue_id)) {
        errors.push({
          code: 'SUBTITLE_CLOCK_ISOLATION_VIOLATION',
          message: `translation_track.cues[${i}].ref_cue_id "${tc.ref_cue_id}" 未命中任何 spoken_track.cues`,
        });
        continue;
      }
      const refCue = spokenCues[spokenIndexById.get(tc.ref_cue_id)];
      refStart = Number(refCue.start_s);
      refEnd = Number(refCue.end_s);
    } else {
      if (!Array.isArray(tc.ref_cue_ids) || tc.ref_cue_ids.length < 2) {
        errors.push({
          code: 'SUBTITLE_CLOCK_ISOLATION_VIOLATION',
          message: `translation_track.cues[${i}].ref_cue_ids 必须为长度 >= 2 的数组`,
        });
        continue;
      }
      const refIdSet = new Set();
      let indicesOk = true;
      let prevIdx = -1;
      for (const rid of tc.ref_cue_ids) {
        if (!isNonEmptyStr(rid) || refIdSet.has(rid) || !spokenIndexById.has(rid)) {
          indicesOk = false;
          break;
        }
        refIdSet.add(rid);
        const curIdx = spokenIndexById.get(rid);
        if (prevIdx !== -1 && curIdx !== prevIdx + 1) {
          indicesOk = false;
          break;
        }
        prevIdx = curIdx;
      }
      if (!indicesOk) {
        errors.push({
          code: 'SUBTITLE_CLOCK_ISOLATION_VIOLATION',
          message: `translation_track.cues[${i}].ref_cue_ids 必须无重复且严格引用 spoken_track.cues 中连续递增的相邻子句`,
        });
        continue;
      }
      const firstRef = spokenCues[spokenIndexById.get(tc.ref_cue_ids[0])];
      const lastRef = spokenCues[spokenIndexById.get(tc.ref_cue_ids[tc.ref_cue_ids.length - 1])];
      refStart = Number(firstRef.start_s);
      refEnd = Number(lastRef.end_s);
    }

    // 检查译文时间窗不越出所挂靠原声参考窗 > 1ms
    const tStart = Number(tc.start_s);
    const tEnd = Number(tc.end_s);
    if (Number.isFinite(tStart) && Number.isFinite(tEnd) && Number.isFinite(refStart) && Number.isFinite(refEnd)) {
      const startUnder = refStart - tStart;
      const endOver = tEnd - refEnd;
      if (startUnder > 0.001 + 1e-9 || endOver > 0.001 + 1e-9) {
        const excessMs = Math.max(
          Math.round(Math.max(0, startUnder) * 1000),
          Math.round(Math.max(0, endOver) * 1000),
        );
        if (excessMs > spokenClockDriftMs) spokenClockDriftMs = excessMs;
        errors.push({
          code: 'SUBTITLE_SPOKEN_CLOCK_DRIFT',
          message: `translation_track.cues[${i}] 时间 [${tStart}, ${tEnd}] 超出所挂靠原声参考窗 [${refStart}, ${refEnd}]`,
        });
      }
    }
  }

  // 5) layout 闭合 13 键 & 模式联锁
  const lay = doc.layout;
  const layChk = checkExactKeys(lay, LAYOUT_KEYS);
  if (!layChk.ok) {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `layout ${layChk.detail}` });
  } else {
    if (!VALID_TRACK_ORDERS.has(lay.track_order)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `非法 layout.track_order：${lay.track_order}` });
    }
    if (!Number.isInteger(lay.wrap_style)) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'layout.wrap_style 必须为整数' });
    }
    if (typeof lay.scaled_border_and_shadow !== 'boolean') {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'layout.scaled_border_and_shadow 必须为布尔值' });
    }
    if (typeof lay.drawn_progress_bar !== 'boolean') {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'layout.drawn_progress_bar 必须为布尔值' });
    }
    if (lay.native_chapters_only !== true) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'layout.native_chapters_only 必须为 true' });
    }
    if (
      !isPosInt(lay.play_res_x) || !isPosInt(lay.play_res_y) ||
      !isNonNegInt(lay.margin_l) || !isNonNegInt(lay.margin_r) ||
      !isNonNegInt(lay.spoken_margin_v) || !isPosInt(lay.spoken_font_size)
    ) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'layout 像素尺寸或边距类型非法' });
    }
  }

  // 模式与译轨/layout 联锁校验
  const isBilingual = doc.mode === 'bilingual';
  if (ttChk.ok && layChk.ok) {
    if (isBilingual) {
      if (
        tt.enabled !== true ||
        !VALID_TRANS_LANGS.has(tt.target_language) ||
        transCues.length < 1 ||
        !isPosInt(lay.translation_margin_v) ||
        !isPosInt(lay.translation_font_size) ||
        lay.track_order === 'single'
      ) {
        errors.push({
          code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID',
          message: 'bilingual 模式下 translation_track 与 layout 译轨配置缺失或不匹配',
        });
      }
    } else if (VALID_MODE_SET.has(doc.mode)) {
      if (
        tt.enabled !== false ||
        tt.target_language !== null ||
        transCues.length !== 0 ||
        lay.translation_margin_v !== null ||
        lay.translation_font_size !== null ||
        lay.track_order !== 'single'
      ) {
        errors.push({
          code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID',
          message: `单轨模式 ${doc.mode} 禁止启用 translation_track 或非空译轨字段`,
        });
      }
    }
  }

  // 6) diagnostics 闭合 4 键与 overflow_cues 必须为空数组
  const diag = doc.diagnostics;
  const diagChk = checkExactKeys(diag, DIAG_KEYS);
  if (!diagChk.ok) {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `diagnostics ${diagChk.detail}` });
  } else {
    if (
      !isNonNegInt(diag.rebalanced_orphan_count) ||
      !isNonNegInt(diag.stripped_trailing_punct_count) ||
      !isNonNegInt(diag.spoken_clock_drift_ms) ||
      !Array.isArray(diag.overflow_cues)
    ) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'diagnostics 数值或 overflow_cues 类型非法' });
    } else {
      for (let i = 0; i < diag.overflow_cues.length; i++) {
        const oc = diag.overflow_cues[i];
        const ocChk = checkExactKeys(oc, OVERFLOW_CUE_KEYS);
        if (
          !ocChk.ok || !isNonEmptyStr(oc.cue_id) || !VALID_OVERFLOW_TRACKS.has(oc.track) ||
          !isNonNegInt(oc.char_len) || !isPosInt(oc.limit) || typeof oc.text !== 'string'
        ) {
          errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `diagnostics.overflow_cues[${i}] 结构非法` });
        }
      }
      if (diag.overflow_cues.length > 0) {
        overflowCueCount += diag.overflow_cues.length;
        errors.push({
          code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID',
          message: `diagnostics.overflow_cues 非空（${diag.overflow_cues.length} 条超长未收口草稿不得通过质检）`,
        });
      }
    }
  }

  // 7) 复算 baseline_cues_sha256
  if (stChk.ok && SHA256_RE.test(String(st.baseline_cues_sha256 || '')) && spokenCues.length > 0) {
    const computedDigest = computeSpokenClockDigest(spokenCues);
    if (computedDigest !== st.baseline_cues_sha256) {
      errors.push({
        code: 'SUBTITLE_SPOKEN_CLOCK_DRIFT',
        message: `spoken_track.baseline_cues_sha256 不一致（声明 ${st.baseline_cues_sha256.slice(0, 12)}，复算 ${computedDigest.slice(0, 12)}）`,
      });
    }
  }

  // 8) 如传入 --spoken-baseline，执行同构双射 0ms 比对
  if (spokenBaseline !== null && spokenBaseline !== undefined && spokenCues.length > 0) {
    const baseRes = compareWithBaseline({ actualCues: spokenCues, baselineRaw: spokenBaseline, isBilingualIr: true });
    errors.push(...baseRes.errors);
    if (baseRes.driftMs > spokenClockDriftMs) spokenClockDriftMs = baseRes.driftMs;
  }

  // 9) 安全区、WrapStyle: 2、禁进度条与字号比校验
  const effAspect = VALID_ASPECT_SET.has(aspectRatio) ? aspectRatio : (VALID_ASPECT_SET.has(doc.aspect_ratio) ? doc.aspect_ratio : '16:9');
  if (layChk.ok && Number.isInteger(lay.wrap_style) && typeof lay.drawn_progress_bar === 'boolean') {
    errors.push(...evaluateLayoutSafeZone({ layout: lay, aspectRatio: effAspect, isBilingual }));
  }

  // 10) 各轨内部单行、字数、孤字/劈词、尾标点与时序单调校验
  const effMode = VALID_MODE_SET.has(doc.mode) ? doc.mode : 'zh-single';
  const spEval = evaluateSingleTrackCues({
    cues: spokenCues,
    trackLabel: '原声轨',
    mode: effMode,
    aspectRatio: effAspect,
    durationS,
    voiceDeclared: true,
    allowEmpty: false,
  });
  errors.push(...spEval.errors);
  warnings.push(...spEval.warnings);
  overflowCueCount += spEval.overflowCount;

  if (isBilingual && transCues.length > 0) {
    const trEval = evaluateSingleTrackCues({
      cues: transCues,
      trackLabel: '译文轨',
      mode: effMode,
      aspectRatio: effAspect,
      durationS,
      voiceDeclared: false,
      allowEmpty: true,
    });
    errors.push(...trEval.errors);
    warnings.push(...trEval.warnings);
    overflowCueCount += trEval.overflowCount;
  }

  return {
    errors,
    warnings,
    summary: {
      checked: true,
      mode: VALID_MODE_SET.has(doc.mode) ? doc.mode : null,
      cue_count: spokenCues.length + transCues.length,
      spoken_cue_count: spokenCues.length,
      translation_cue_count: transCues.length,
      affects_spoken_clock: affectsSpokenClock,
      spoken_clock_drift_ms: spokenClockDriftMs,
      overflow_cue_count: overflowCueCount,
    },
  };
}

/**
 * 统一字幕文档门禁入口（支持 bilingual-captions-v1 IR、ASS、SRT/VTT 与旧单轨 JSON）。
 * 返回 { errors, warnings, summary }，其中 summary 为闭合 8 键对象。
 */
export function evaluateSubtitleDocument({
  parsedDoc,
  subtitleMode = 'auto',
  aspectRatio = '16:9',
  durationS = null,
  voiceDeclared = false,
  spokenBaseline = null,
} = {}) {
  if (subtitleMode && subtitleMode !== 'auto' && !VALID_MODE_SET.has(subtitleMode)) {
    return {
      errors: [{ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `非法 --subtitle-mode：${subtitleMode}` }],
      warnings: [],
      summary: {
        checked: true,
        mode: null,
        cue_count: 0,
        spoken_cue_count: 0,
        translation_cue_count: 0,
        affects_spoken_clock: null,
        spoken_clock_drift_ms: null,
        overflow_cue_count: 0,
      },
    };
  }

  // 直接传入 bilingual-captions-v1 原始对象也兼容
  const norm = (parsedDoc && parsedDoc.format)
    ? parsedDoc
    : (isPlainObj(parsedDoc) && parsedDoc.kind === BILINGUAL_CAPTIONS_KIND
      ? { format: 'bilingual-ir', doc: parsedDoc }
      : (Array.isArray(parsedDoc)
        ? { format: 'legacy-json', cues: parsedDoc }
        : { format: 'invalid', doc: parsedDoc }));

  if (norm.format === 'bilingual-ir') {
    return evaluateBilingualIrDocument({
      doc: norm.doc,
      subtitleMode,
      aspectRatio,
      durationS,
      spokenBaseline,
    });
  }

  if (norm.format === 'invalid') {
    return {
      errors: [{ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: '无法识别的字幕文档格式' }],
      warnings: [],
      summary: {
        checked: true,
        mode: null,
        cue_count: 0,
        spoken_cue_count: 0,
        translation_cue_count: 0,
        affects_spoken_clock: null,
        spoken_clock_drift_ms: null,
        overflow_cue_count: 0,
      },
    };
  }

  const effAspect = VALID_ASPECT_SET.has(aspectRatio) ? aspectRatio : '16:9';
  const errors = [];
  const warnings = [];
  let spokenClockDriftMs = 0;
  let overflowCueCount = 0;

  if (norm.format === 'ass') {
    const parsed = norm.parsed;
    const styleOrder = [];
    const byStyle = new Map();
    for (const d of parsed.dialogues) {
      if (!byStyle.has(d.style)) {
        byStyle.set(d.style, []);
        styleOrder.push(d.style);
      }
      byStyle.get(d.style).push(d);
    }

    const isBilingual = subtitleMode === 'bilingual' || (subtitleMode === 'auto' && styleOrder.length >= 2);
    if (styleOrder.length > 2) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `ASS 含 ${styleOrder.length} 个对话样式轨，暂仅支持 1 轨或 2 轨` });
    }
    if (subtitleMode === 'bilingual' && styleOrder.length < 2) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: 'bilingual 模式下 ASS 至少需要 2 个独立对话样式轨' });
    }
    if ((subtitleMode === 'zh-single' || subtitleMode === 'en-single') && styleOrder.length > 1) {
      errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: `单轨模式 ${subtitleMode} 下 ASS 不允许多个并行对话样式轨` });
    }

    // 按字号或 MarginV 区分主轨（大字号）与译轨（小字号）
    let spokenStyleName = styleOrder[0] || null;
    let transStyleName = styleOrder.length >= 2 ? styleOrder[1] : null;
    if (spokenStyleName && transStyleName) {
      const s1 = parsed.styles.get(spokenStyleName);
      const s2 = parsed.styles.get(transStyleName);
      if (s1 && s2 && Number.isFinite(s1.fontSize) && Number.isFinite(s2.fontSize) && s2.fontSize > s1.fontSize) {
        [spokenStyleName, transStyleName] = [transStyleName, spokenStyleName];
      }
    }

    const spokenDlgs = (spokenStyleName ? byStyle.get(spokenStyleName) : []) || [];
    const transDlgs = (transStyleName ? byStyle.get(transStyleName) : []) || [];
    const spokenCues = spokenDlgs.map((d, i) => ({
      id: `SUB${i + 1}`,
      _explicitId: false,
      start_s: d.start_s,
      end_s: d.end_s,
      text: d.text,
      _hasAssLineBreak: d.hasAssLineBreak,
    }));
    const transCues = transDlgs.map((d, i) => ({
      id: `TSUB${i + 1}`,
      _explicitId: false,
      start_s: d.start_s,
      end_s: d.end_s,
      text: d.text,
      _hasAssLineBreak: d.hasAssLineBreak,
    }));

    const inferredSingleMode = spokenCues.some((c) => CJK_CHAR_RE.test(c.text)) ? 'zh-single' : 'en-single';
    const effMode = isBilingual ? 'bilingual' : (subtitleMode === 'auto' ? inferredSingleMode : subtitleMode);

    // 构造 ASS layout 用于安全区检查
    const stPrimary = spokenStyleName ? parsed.styles.get(spokenStyleName) : null;
    const stSecond = transStyleName ? parsed.styles.get(transStyleName) : null;
    const marginL = stPrimary && stSecond
      ? Math.min(stPrimary.marginL, stSecond.marginL)
      : (stPrimary ? stPrimary.marginL : 0);
    const marginR = stPrimary && stSecond
      ? Math.min(stPrimary.marginR, stSecond.marginR)
      : (stPrimary ? stPrimary.marginR : 0);

    const assLayout = {
      wrap_style: parsed.wrapStyle,
      drawn_progress_bar: false,
      margin_l: marginL,
      margin_r: marginR,
      spoken_margin_v: stPrimary ? stPrimary.marginV : NaN,
      translation_margin_v: stSecond ? stSecond.marginV : null,
      spoken_font_size: stPrimary ? stPrimary.fontSize : NaN,
      translation_font_size: stSecond ? stSecond.fontSize : null,
    };
    errors.push(...evaluateLayoutSafeZone({ layout: assLayout, aspectRatio: effAspect, isBilingual }));

    const spEval = evaluateSingleTrackCues({
      cues: spokenCues,
      trackLabel: 'ASS主轨',
      mode: effMode,
      aspectRatio: effAspect,
      durationS,
      voiceDeclared,
      allowEmpty: false,
    });
    errors.push(...spEval.errors);
    warnings.push(...spEval.warnings);
    overflowCueCount += spEval.overflowCount;

    if (transCues.length > 0) {
      const trEval = evaluateSingleTrackCues({
        cues: transCues,
        trackLabel: 'ASS译轨',
        mode: effMode,
        aspectRatio: effAspect,
        durationS,
        voiceDeclared: false,
        allowEmpty: true,
      });
      errors.push(...trEval.errors);
      warnings.push(...trEval.warnings);
      overflowCueCount += trEval.overflowCount;
    }

    if (spokenBaseline !== null && spokenBaseline !== undefined && spokenCues.length > 0) {
      const baseRes = compareWithBaseline({ actualCues: spokenCues, baselineRaw: spokenBaseline, isBilingualIr: false });
      errors.push(...baseRes.errors);
      spokenClockDriftMs = baseRes.driftMs;
    }

    return {
      errors,
      warnings,
      summary: {
        checked: true,
        mode: effMode,
        cue_count: spokenCues.length + transCues.length,
        spoken_cue_count: spokenCues.length,
        translation_cue_count: transCues.length,
        affects_spoken_clock: false,
        spoken_clock_drift_ms: spokenClockDriftMs,
        overflow_cue_count: overflowCueCount,
      },
    };
  }

  if (norm.format === 'srt' || norm.format === 'vtt') {
    const blocks = Array.isArray(norm.blocks) ? norm.blocks : [];
    const isBilingual = subtitleMode === 'bilingual' || (subtitleMode === 'auto' && norm.isBilingualByName);
    const spokenCues = [];
    const transCues = [];

    if (isBilingual) {
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (b.lines.length >= 3) {
          errors.push({
            code: 'SUBTITLE_MULTILINE_FORBIDDEN',
            message: `双语 SRT/VTT 第 ${i + 1} 块包含 ${b.lines.length} 行（最多 2 行）`,
          });
          spokenCues.push({ id: b.id, _explicitId: false, start_s: b.start_s, end_s: b.end_s, text: b.lines[0] || '' });
          continue;
        }
        if (b.lines.length === 2) {
          const cjk0 = CJK_CHAR_RE.test(b.lines[0]);
          const cjk1 = CJK_CHAR_RE.test(b.lines[1]);
          if (cjk0 === cjk1) {
            errors.push({
              code: 'SUBTITLE_MULTILINE_FORBIDDEN',
              message: `双语 SRT/VTT 第 ${i + 1} 块两行属同语种折行，禁止单语折行："${b.lines.join(' / ')}"`,
            });
          }
          spokenCues.push({ id: b.id, _explicitId: false, start_s: b.start_s, end_s: b.end_s, text: b.lines[0] });
          transCues.push({ id: `TSUB${i + 1}`, _explicitId: false, start_s: b.start_s, end_s: b.end_s, text: b.lines[1] });
        } else {
          spokenCues.push({ id: b.id, _explicitId: false, start_s: b.start_s, end_s: b.end_s, text: b.lines[0] || '' });
        }
      }
      const spEval = evaluateSingleTrackCues({
        cues: spokenCues,
        trackLabel: '原声轨',
        mode: 'bilingual',
        aspectRatio: effAspect,
        durationS,
        voiceDeclared,
        allowEmpty: false,
      });
      errors.push(...spEval.errors);
      warnings.push(...spEval.warnings);
      overflowCueCount += spEval.overflowCount;

      if (transCues.length > 0) {
        const trEval = evaluateSingleTrackCues({
          cues: transCues,
          trackLabel: '译文轨',
          mode: 'bilingual',
          aspectRatio: effAspect,
          durationS,
          voiceDeclared: false,
          allowEmpty: true,
        });
        errors.push(...trEval.errors);
        warnings.push(...trEval.warnings);
        overflowCueCount += trEval.overflowCount;
      }

      if (spokenBaseline !== null && spokenBaseline !== undefined && spokenCues.length > 0) {
        const baseRes = compareWithBaseline({ actualCues: spokenCues, baselineRaw: spokenBaseline, isBilingualIr: false });
        errors.push(...baseRes.errors);
        spokenClockDriftMs = baseRes.driftMs;
      }

      return {
        errors,
        warnings,
        summary: {
          checked: true,
          mode: 'bilingual',
          cue_count: spokenCues.length + transCues.length,
          spoken_cue_count: spokenCues.length,
          translation_cue_count: transCues.length,
          affects_spoken_clock: false,
          spoken_clock_drift_ms: spokenClockDriftMs,
          overflow_cue_count: overflowCueCount,
        },
      };
    }

    // 单轨 SRT / VTT（保持 v0.6.0 行为：块内 >=2 行一律 SUBTITLE_MULTILINE_FORBIDDEN）
    const singleCues = blocks.map((b) => ({
      id: b.id,
      _explicitId: false,
      start_s: b.start_s,
      end_s: b.end_s,
      text: b.text,
    }));
    const inferredSingleMode = singleCues.some((c) => CJK_CHAR_RE.test(c.text)) ? 'zh-single' : 'en-single';
    const effMode = subtitleMode === 'auto' ? inferredSingleMode : subtitleMode;
    const spEval = evaluateSingleTrackCues({
      cues: singleCues,
      trackLabel: '字幕',
      mode: effMode,
      aspectRatio: effAspect,
      durationS,
      voiceDeclared,
      allowEmpty: false,
    });
    errors.push(...spEval.errors);
    warnings.push(...spEval.warnings);
    overflowCueCount += spEval.overflowCount;

    if (spokenBaseline !== null && spokenBaseline !== undefined && singleCues.length > 0) {
      const baseRes = compareWithBaseline({ actualCues: singleCues, baselineRaw: spokenBaseline, isBilingualIr: false });
      errors.push(...baseRes.errors);
      spokenClockDriftMs = baseRes.driftMs;
    }

    return {
      errors,
      warnings,
      summary: {
        checked: true,
        mode: effMode,
        cue_count: singleCues.length,
        spoken_cue_count: singleCues.length,
        translation_cue_count: 0,
        affects_spoken_clock: false,
        spoken_clock_drift_ms: spokenClockDriftMs,
        overflow_cue_count: overflowCueCount,
      },
    };
  }

  // legacy-json（数组或 { cues } / { captions }）
  const cues = Array.isArray(norm.cues) ? norm.cues : [];
  if (subtitleMode === 'bilingual') {
    errors.push({ code: 'SUBTITLE_SCHEMA_OR_MODE_INVALID', message: '单轨 JSON 数组不支持 --subtitle-mode bilingual（请使用 bilingual-captions-v1 IR）' });
  }
  const hasCjkAny = cues.some((c) => typeof c?.text === 'string' && CJK_CHAR_RE.test(c.text));
  const effMode = subtitleMode === 'en-single' ? 'en-single' : (subtitleMode === 'zh-single' ? 'zh-single' : (hasCjkAny || cues.length === 0 ? 'zh-single' : 'en-single'));
  const spEval = evaluateSingleTrackCues({
    cues,
    trackLabel: '字幕',
    mode: effMode,
    aspectRatio: effAspect,
    durationS,
    voiceDeclared,
    allowEmpty: false,
  });
  errors.push(...spEval.errors);
  warnings.push(...spEval.warnings);
  overflowCueCount += spEval.overflowCount;

  if (spokenBaseline !== null && spokenBaseline !== undefined && cues.length > 0) {
    const normLegacy = cues.map((c, i) => ({
      id: typeof c?.id === 'string' && c.id.trim().length > 0 ? c.id : `SUB${i + 1}`,
      _explicitId: typeof c?.id === 'string' && c.id.trim().length > 0,
      start_s: c?.start_s,
      end_s: c?.end_s,
    }));
    const baseRes = compareWithBaseline({ actualCues: normLegacy, baselineRaw: spokenBaseline, isBilingualIr: false });
    errors.push(...baseRes.errors);
    spokenClockDriftMs = baseRes.driftMs;
  }

  return {
    errors,
    warnings,
    summary: {
      checked: true,
      mode: effMode,
      cue_count: cues.length,
      spoken_cue_count: cues.length,
      translation_cue_count: 0,
      affects_spoken_clock: false,
      spoken_clock_drift_ms: spokenClockDriftMs,
      overflow_cue_count: overflowCueCount,
    },
  };
}
