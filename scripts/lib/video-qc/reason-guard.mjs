/**
 * director-cut-studio: 人工审片人与审片理由防空/防敷衍门禁（零依赖 ESM）
 *
 * - 内置 Unicode 17.0 17 段 4,174 个 Default_Ignorable_Code_Point 闭区间常量表 + 属性正则双重剥离；
 * - 判空与敷衍词匹配仅作用于剥离后的核心文本 core，落盘与摘要始终保留原始文本。
 */
import { EXIT_BAD_INPUT, EXIT_GATE_FAIL, EXIT_OK, scanTextForBoundaryLeaks, sha256Text } from '../fs-safe.mjs';

export const DEFAULT_IGNORABLE_RANGES = Object.freeze([
  [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160],
  [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f], [0x202a, 0x202e],
  [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff],
  [0xffa0, 0xffa0], [0xfff0, 0xfff8], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a],
  [0xe0000, 0xe0fff],
]);

export const FILLER_REASON_CORES = new Set([
  '同意', '已同意', '通过', '已通过', '审批通过', '审核通过', '可以', '可以了',
  '没问题', '没有问题', '好的', '好', '行', '确认', '已确认', '批准', '已批准',
  '已阅', '已看', '已审', '已审看', '不错', '合适', '默认', '推荐', '随便',
  '正常', '合格', '略', '无',
  'ok', 'okay', 'pass', 'passed', 'yes', 'yep', 'good', 'nice', 'fine', 'great',
  'lgtm', 'looksgood', 'approve', 'approved', 'confirm', 'confirmed', 'done',
  'default', 'na', 'none', 'nil',
]);

export const MACHINE_REVIEWER_CORES = new Set([
  'bot', 'dsbot', 'agent', 'ai', 'auto', 'automated', 'system', 'script',
  'cli', 'daemon', 'service', 'claude', 'codex', 'gemini', 'deepseek', 'gpt',
  'assistant',
]);

const RE_DEFAULT_IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;
const RE_WHITE_SPACE = /^\p{White_Space}$/u;
const RE_CTRL_OR_UNASSIGNED = /^(?:\p{Cc}|\p{Cf}|\p{Cs}|\p{Cn})$/u;
const RE_PUNCT_OR_SYM = /^(?:\p{P}|\p{S})$/u;

export function isDefaultIgnorableCodePoint(cp) {
  for (let i = 0; i < DEFAULT_IGNORABLE_RANGES.length; i++) {
    const [lo, hi] = DEFAULT_IGNORABLE_RANGES[i];
    if (cp < lo) return false;
    if (cp <= hi) return true;
  }
  return false;
}

function isWellFormedStr(s) {
  if (typeof s !== 'string') return true;
  if (typeof s.isWellFormed === 'function') return s.isWellFormed();
  for (let i = 0; i < s.length; i++) {
    const cu = s.charCodeAt(i);
    if (cu >= 0xd800 && cu <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return false;
    } else if (cu >= 0xdc00 && cu <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * 仅剥离不可见、可忽略、控制与格式字符（保留正常标点与空格，用于章节标题净字数核验）。
 */
export function stripInvisibleChars(text) {
  const kept = [];
  for (const ch of String(text || '')) {
    const cp = ch.codePointAt(0);
    if (isDefaultIgnorableCodePoint(cp) || RE_DEFAULT_IGNORABLE.test(ch)) continue;
    if (RE_CTRL_OR_UNASSIGNED.test(ch)) continue;
    if (cp === 0x0085 || (cp >= 0x001c && cp <= 0x001f)) continue;
    kept.push(ch);
  }
  return kept.join('').normalize('NFC').trim();
}

/**
 * 仅用于判空与敷衍词对比：剥离全部默认可忽略码位（4,174）、空白、控制/格式/代理/未分配字符、标点与符号。
 */
export function extractMeaningfulCore(text) {
  const kept = [];
  for (const ch of String(text || '')) {
    const cp = ch.codePointAt(0);
    if (isDefaultIgnorableCodePoint(cp) || RE_DEFAULT_IGNORABLE.test(ch)) continue;
    if (RE_WHITE_SPACE.test(ch) || cp === 0x0085 || (cp >= 0x001c && cp <= 0x001f)) continue;
    if (RE_CTRL_OR_UNASSIGNED.test(ch)) continue;
    if (RE_PUNCT_OR_SYM.test(ch)) continue;
    kept.push(ch);
  }
  const core = kept.join('').normalize('NFC').toLowerCase();
  return { core, length: Array.from(core).length };
}

/**
 * 校验单条审片理由是否实质有效（供 black_fade_windows.reason 与人工批准共享）。
 */
export function validateReasonText(reason) {
  if (typeof reason === 'string' && !isWellFormedStr(reason)) {
    return {
      ok: false,
      exitCode: EXIT_BAD_INPUT,
      code: 'UNPAIRED_SURROGATE',
      error: '审片理由包含孤立 UTF-16 代理项',
    };
  }
  if (typeof reason !== 'string' || reason.includes('\u0000')) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'HUMAN_REASON_EMPTY',
      error: '缺少有效的审片理由（--note / --reason 不可为空或含 NUL）',
    };
  }
  const leaks = scanTextForBoundaryLeaks(reason, 'approval.note');
  if (leaks.length > 0) {
    return {
      ok: false,
      exitCode: EXIT_BAD_INPUT,
      code: 'BAD_INPUT',
      error: `审片理由命中隐私或密钥边界规则：${leaks[0].detail}`,
    };
  }
  const { core, length } = extractMeaningfulCore(reason);
  if (length === 0) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'HUMAN_REASON_EMPTY',
      error: '审片理由剥离空白、标点与不可见字符后为空，必须填写具体核验说明',
    };
  }
  if (FILLER_REASON_CORES.has(core)) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'HUMAN_REASON_FILLER',
      error: `审片理由 "${reason}" 命中敷衍词黑名单，请说明具体核验内容（至少 4 个实质字符）`,
    };
  }
  if (length < 4) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'HUMAN_REASON_TOO_SHORT',
      error: `审片理由有效实质字符仅 ${length} 个（要求 >= 4 个实质字符）`,
    };
  }
  return {
    ok: true,
    exitCode: EXIT_OK,
    normalizedCore: core,
    normalizedCoreLength: length,
    rawReasonSha256: sha256Text(reason),
  };
}

/**
 * 校验人工批准输入（--reviewer + --reason/--note + 可选 --author / --require-distinct-reviewer）。
 */
export function validateHumanApprovalInput({
  reviewer,
  reason,
  author = '',
  requireDistinctReviewer = false,
} = {}) {
  if (typeof reviewer === 'string' && !isWellFormedStr(reviewer)) {
    return {
      ok: false,
      exitCode: EXIT_BAD_INPUT,
      code: 'UNPAIRED_SURROGATE',
      error: '审片人包含孤立 UTF-16 代理项',
    };
  }
  if (typeof reason === 'string' && !isWellFormedStr(reason)) {
    return {
      ok: false,
      exitCode: EXIT_BAD_INPUT,
      code: 'UNPAIRED_SURROGATE',
      error: '审片理由包含孤立 UTF-16 代理项',
    };
  }
  if (typeof author === 'string' && !isWellFormedStr(author)) {
    return {
      ok: false,
      exitCode: EXIT_BAD_INPUT,
      code: 'UNPAIRED_SURROGATE',
      error: '提交人包含孤立 UTF-16 代理项',
    };
  }

  if (typeof reviewer !== 'string' || reviewer.includes('\u0000')) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'HUMAN_REVIEWER_INVALID',
      error: '缺少合法审片人（--reviewer 不能为空）',
    };
  }
  const revLeaks = scanTextForBoundaryLeaks(reviewer, 'approval.reviewer');
  if (revLeaks.length > 0) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'HUMAN_REVIEWER_INVALID',
      error: `审片人字段命中隐私/密钥边界规则：${revLeaks[0].detail}`,
    };
  }
  const revCore = extractMeaningfulCore(reviewer);
  if (revCore.length < 2 || MACHINE_REVIEWER_CORES.has(revCore.core)) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'HUMAN_REVIEWER_INVALID',
      error: `审片人 "${reviewer}" 非法（有效字符须 >= 2 且严禁机器/AI 主体代签）`,
    };
  }
  if (requireDistinctReviewer && String(author || '').trim()) {
    if (reviewer.trim().normalize('NFC') === String(author).trim().normalize('NFC')) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'HUMAN_REVIEWER_INVALID',
        error: '已启用独立复核（--require-distinct-reviewer），审片人不能与提交人相同',
      };
    }
  }

  const reasonRes = validateReasonText(reason);
  if (!reasonRes.ok) return reasonRes;

  return {
    ok: true,
    exitCode: EXIT_OK,
    reviewer,
    reason,
    normalizedCoreLength: reasonRes.normalizedCoreLength,
    rawReasonSha256: reasonRes.rawReasonSha256,
  };
}
