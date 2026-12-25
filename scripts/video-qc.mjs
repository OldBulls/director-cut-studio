#!/usr/bin/env node
/**
 * director-cut-studio: 轻量纯 Node.js 成片视听质检 CLI 与库（v0.7.0，Node >=22.19，零第三方依赖）
 *
 * 子命令：
 *   inspect         对真实成片执行容器/视频/音频/同步/单双语字幕/章节质检，写出不可变 video-qc-report.json
 *   verify          纯 Node 离线复核质检报告摘要、闭合 Schema 与磁盘成片/证据实时 SHA-256
 *   validate-reason 校验人工审片人与审片理由（Unicode 17.0 4,174 可忽略码位 + 敷衍词黑名单）
 *   check-rules     纯 Node 离线有理数切点与双档音频规则核验
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  EXIT_BAD_INPUT,
  EXIT_GATE_FAIL,
  EXIT_OK,
  EXIT_TOOL_MISSING,
  SHA256_RE,
  emitResult,
  inspectMagicImage,
  normalizeForCompare,
  parseCliArgs,
  resolvePathSafe,
  sha256File,
  writeJsonAtomic,
} from './lib/fs-safe.mjs';
import {
  canonicalJsonSha256FromPayload,
  parseJsonFileStrict,
} from './lib/video-qc/canonical.mjs';
import {
  validateHumanApprovalInput,
} from './lib/video-qc/reason-guard.mjs';
import {
  BILINGUAL_CAPTIONS_KIND,
  computeSpokenClockDigest,
  deriveSeamBoundaries,
  evaluateAudioRules,
  evaluateBlackSegments,
  evaluateChapters,
  evaluateSubtitleDocument,
  evaluateSubtitles,
  evaluateTimelineAndAudioRules,
  parseRationalFps,
  parseSubtitleDocument,
} from './lib/video-qc/timeline-audio-rules.mjs';
import {
  assertSafeRegularFile,
  extractFullResSeamFrames,
  inspectAndHashMp4File,
  parseBlackdetectLog,
  parseEbur128Summary,
  parseSilencedetectLog,
  probeMediaStreams,
  resolveMediaBinary,
  runFfmpegFilterLog,
  validateSafeMediaPath,
} from './lib/video-qc/ffprobe-runner.mjs';

export const REPORT_KIND = 'director-cut-studio.video-qc-report';

export const REPORT_TOP_KEYS = Object.freeze([
  'schemaVersion',
  'kind',
  'generated_at',
  'mode',
  'scope',
  'audio_profile',
  'tool_versions',
  'video',
  'container',
  'bindings',
  'streams',
  'metrics',
  'seams',
  'extracted_frames',
  'subtitles',
  'chapters',
  'checks',
  'verdict',
  'technical_passed',
  'human_approved',
  'delivery_ready',
  'auto_publish_allowed',
  'unverified',
  'errors',
  'warnings',
  'observations',
  'report_digest',
]);

export const INSPECT_ALLOWED_FLAGS = new Set([
  'video', 'out', 'scope', 'audio-profile', 'manifest', 'project-dir',
  'voice-track', 'bgm-present', 'silent', 'no-voice', 'subtitles', 'subtitle-mode',
  'spoken-baseline', 'chapters',
  'extract-frames-dir', 'max-frames', 'max-bytes', 'aspect-ratio', 'min-short-edge',
  'require-faststart', 'strict-cfr', 'black-min-sec', 'silence-noise-db',
  'silence-min-sec', 'max-silence-gap-sec', 'max-av-drift-sec', 'max-manifest-drift-sec',
  'timeout-ms', 'allow-degraded', 'ffprobe-bin', 'ffmpeg-bin', 'json', 'help', 'h',
]);

const INSPECT_BOOL_FLAGS = [
  'bgm-present', 'silent', 'no-voice', 'require-faststart', 'strict-cfr', 'allow-degraded', 'json', 'help', 'h',
];

const VERIFY_ALLOWED_FLAGS = new Set([
  'report', 'video', 'manifest', 'chapters', 'project-dir', 'require-scope',
  'expected-audio-profile', 'require-faststart', 'json', 'help', 'h',
]);

const VALIDATE_REASON_ALLOWED_FLAGS = new Set([
  'reviewer', 'reason', 'author', 'require-distinct-reviewer', 'json', 'help', 'h',
]);

const CHECK_RULES_ALLOWED_FLAGS = new Set(['input', 'json', 'help', 'h']);

const ASPECT_RATIO_MAP = {
  '9:16': 9 / 16,
  '16:9': 16 / 9,
  '1:1': 1,
  '4:5': 4 / 5,
};

function isPlainObj(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function hasExactKeys(obj, expectedKeys) {
  if (!isPlainObj(obj)) return false;
  const keys = Object.keys(obj);
  if (keys.length !== expectedKeys.length) return false;
  for (const k of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
  }
  return true;
}

function toRelOrSafePath(absPath, baseDir) {
  if (!absPath) return null;
  if (baseDir) {
    const rel = path.relative(path.resolve(baseDir), path.resolve(absPath));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/');
    }
  }
  return path.basename(absPath);
}

function parsePositiveIntOption(val, name, defaultVal, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (val === undefined || val === null || val === '') return defaultVal;
  const s = String(val).trim();
  if (!/^\d+$/.test(s)) {
    const err = new Error(`参数 --${name} 必须为正整数（实际 ${val}）`);
    err.code = 'BAD_INPUT';
    err.exitCode = EXIT_BAD_INPUT;
    throw err;
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    const err = new Error(`参数 --${name} 超出合法范围 [${min}, ${max}]（实际 ${val}）`);
    err.code = 'BAD_INPUT';
    err.exitCode = EXIT_BAD_INPUT;
    throw err;
  }
  return n;
}

function parseFiniteNumOption(val, name, defaultVal, { min = -Infinity, max = Infinity } = {}) {
  if (val === undefined || val === null || val === '') return defaultVal;
  const n = Number(val);
  if (!Number.isFinite(n) || n < min || n > max) {
    const err = new Error(`参数 --${name} 非法或越界（实际 ${val}）`);
    err.code = 'BAD_INPUT';
    err.exitCode = EXIT_BAD_INPUT;
    throw err;
  }
  return n;
}

/**
 * 解析 .srt / .vtt / .ass / .json（含 bilingual-captions-v1 IR 与旧单轨）字幕文件。
 */
export function parseSubtitlesFile(absPath, fsMod = fs, { subtitleMode = 'auto' } = {}) {
  const doc = parseSubtitleDocument(absPath, { subtitleMode, fsMod });
  if (doc.format === 'legacy-json') return doc.cues;
  if (doc.format === 'srt' || doc.format === 'vtt') {
    return doc.blocks.map((b) => ({ id: b.id, start_s: b.start_s, end_s: b.end_s, text: b.text }));
  }
  if (doc.format === 'bilingual-ir') return doc.doc;
  if (doc.format === 'ass') return doc.parsed;
  return null;
}

function parseSarRatio(rawSar) {
  if (!rawSar || rawSar === '0:1' || rawSar === 'N/A') return 1;
  const m = String(rawSar).match(/^(\d+):(\d+)$/);
  if (!m) return 1;
  const num = Number(m[1]);
  const den = Number(m[2]);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) return 1;
  return num / den;
}

/**
 * 校验 video-qc-report.json 闭合 Schema（27 个顶层必填键 + additionalProperties: false + 防伪造布尔锁）。
 */
export function validateQcReportSchema(doc) {
  if (!isPlainObj(doc)) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: '质检报告必须为 JSON 对象' };
  }
  if (doc.schemaVersion !== 1 || doc.kind !== REPORT_KIND) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: '质检报告 schemaVersion 或 kind 不匹配' };
  }
  // 优先拦截伪造批准布尔值（即便同时修改了其它字段）
  if (
    doc.human_approved !== false ||
    doc.delivery_ready !== false ||
    doc.auto_publish_allowed !== false
  ) {
    return {
      ok: false,
      code: 'QC_REPORT_FORGED_APPROVAL',
      message: '质检报告中 human_approved / delivery_ready / auto_publish_allowed 必须恒为 false',
    };
  }
  if (!hasExactKeys(doc, REPORT_TOP_KEYS)) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: '质检报告顶层字段与 27 键闭合 Schema 不符' };
  }
  if (typeof doc.generated_at !== 'string' || !doc.generated_at.trim()) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: '质检报告缺少 generated_at' };
  }
  if (doc.mode !== 'full_ffmpeg' && doc.mode !== 'degraded_no_ffmpeg') {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: `非法 mode：${doc.mode}` };
  }
  if (doc.scope !== 'full' && doc.scope !== 'video' && doc.scope !== 'audio') {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: `非法 scope：${doc.scope}` };
  }
  if (doc.audio_profile !== 'studio' && doc.audio_profile !== 'project') {
    return { ok: false, code: 'AUDIO_PROFILE_INVALID', message: `非法 audio_profile：${doc.audio_profile}` };
  }
  if (
    !hasExactKeys(doc.tool_versions, ['node', 'ffprobe', 'ffmpeg']) ||
    typeof doc.tool_versions.node !== 'string' || !doc.tool_versions.node ||
    (doc.tool_versions.ffprobe !== null && typeof doc.tool_versions.ffprobe !== 'string') ||
    (doc.tool_versions.ffmpeg !== null && typeof doc.tool_versions.ffmpeg !== 'string')
  ) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'tool_versions 结构不合法' };
  }
  if (
    !hasExactKeys(doc.video, ['path', 'size_bytes', 'sha256']) ||
    typeof doc.video.path !== 'string' || !doc.video.path ||
    !Number.isInteger(doc.video.size_bytes) || doc.video.size_bytes < 1 ||
    !SHA256_RE.test(String(doc.video.sha256 || ''))
  ) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'video 字段结构或摘要不合法' };
  }
  if (
    !hasExactKeys(doc.container, ['format', 'top_boxes', 'faststart', 'moov_offset', 'mdat_offset']) ||
    (doc.container.format !== 'isobmff' && doc.container.format !== 'other') ||
    !Array.isArray(doc.container.top_boxes) || !doc.container.top_boxes.every((b) => typeof b === 'string') ||
    typeof doc.container.faststart !== 'boolean' ||
    (doc.container.moov_offset !== null && !Number.isInteger(doc.container.moov_offset)) ||
    (doc.container.mdat_offset !== null && !Number.isInteger(doc.container.mdat_offset))
  ) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'container 字段结构不合法' };
  }
  const bindKeys = [
    'manifest_path', 'manifest_sha256', 'voice_track_path', 'voice_track_sha256',
    'subtitles_path', 'subtitles_sha256', 'chapters_path', 'chapters_sha256',
  ];
  if (!hasExactKeys(doc.bindings, bindKeys)) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'bindings 字段结构不合法' };
  }
  for (const pk of ['manifest_path', 'voice_track_path', 'subtitles_path', 'chapters_path']) {
    const v = doc.bindings[pk];
    if (v !== null && typeof v !== 'string') {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: `bindings.${pk} 类型不合法` };
    }
  }
  for (const sk of ['manifest_sha256', 'voice_track_sha256', 'subtitles_sha256', 'chapters_sha256']) {
    const v = doc.bindings[sk];
    if (v !== null && !SHA256_RE.test(String(v))) {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: `bindings.${sk} 非法 SHA-256` };
    }
  }
  if (
    !hasExactKeys(doc.streams, ['video_count', 'audio_count', 'default_audio_stream_index', 'video', 'audio']) ||
    !Number.isInteger(doc.streams.video_count) || doc.streams.video_count < 0 ||
    !Number.isInteger(doc.streams.audio_count) || doc.streams.audio_count < 0 ||
    (doc.streams.default_audio_stream_index !== null && !Number.isInteger(doc.streams.default_audio_stream_index))
  ) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'streams 顶层结构或类型不合法' };
  }
  if (doc.streams.video !== null) {
    const sv = doc.streams.video;
    if (
      !hasExactKeys(sv, ['index', 'codec_name', 'width', 'height', 'r_frame_rate', 'avg_frame_rate', 'duration_s']) ||
      !Number.isInteger(sv.index) || sv.index < 0 ||
      typeof sv.codec_name !== 'string' ||
      !Number.isInteger(sv.width) || sv.width < 0 ||
      !Number.isInteger(sv.height) || sv.height < 0 ||
      typeof sv.r_frame_rate !== 'string' ||
      typeof sv.avg_frame_rate !== 'string' ||
      (sv.duration_s !== null && (typeof sv.duration_s !== 'number' || !Number.isFinite(sv.duration_s)))
    ) {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'streams.video 子对象不符合闭合 Schema' };
    }
  }
  if (doc.streams.audio !== null) {
    const sa = doc.streams.audio;
    if (
      !hasExactKeys(sa, ['index', 'codec_name', 'sample_rate', 'channels', 'duration_s']) ||
      !Number.isInteger(sa.index) || sa.index < 0 ||
      typeof sa.codec_name !== 'string' ||
      !Number.isInteger(sa.sample_rate) || sa.sample_rate < 0 ||
      !Number.isInteger(sa.channels) || sa.channels < 0 ||
      (sa.duration_s !== null && (typeof sa.duration_s !== 'number' || !Number.isFinite(sa.duration_s)))
    ) {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'streams.audio 子对象不符合闭合 Schema' };
    }
  }
  if (
    !hasExactKeys(doc.metrics, ['duration_s', 'av_duration_drift_s', 'manifest_duration_drift_s', 'black_segments', 'audio']) ||
    (doc.metrics.duration_s !== null && (typeof doc.metrics.duration_s !== 'number' || !Number.isFinite(doc.metrics.duration_s))) ||
    (doc.metrics.av_duration_drift_s !== null && (typeof doc.metrics.av_duration_drift_s !== 'number' || !Number.isFinite(doc.metrics.av_duration_drift_s))) ||
    (doc.metrics.manifest_duration_drift_s !== null && (typeof doc.metrics.manifest_duration_drift_s !== 'number' || !Number.isFinite(doc.metrics.manifest_duration_drift_s))) ||
    !Array.isArray(doc.metrics.black_segments)
  ) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'metrics 顶层结构或类型不合法' };
  }
  for (const bs of doc.metrics.black_segments) {
    if (
      !hasExactKeys(bs, ['start_s', 'end_s', 'duration_s', 'exempted']) ||
      typeof bs.start_s !== 'number' || !Number.isFinite(bs.start_s) || bs.start_s < 0 ||
      typeof bs.end_s !== 'number' || !Number.isFinite(bs.end_s) || bs.end_s < 0 ||
      typeof bs.duration_s !== 'number' || !Number.isFinite(bs.duration_s) || bs.duration_s < 0 ||
      typeof bs.exempted !== 'boolean'
    ) {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'metrics.black_segments 元素不符合闭合 Schema' };
    }
  }
  if (doc.metrics.audio !== null) {
    const ma = doc.metrics.audio;
    if (
      !hasExactKeys(ma, ['integrated_lufs', 'true_peak_dbtp', 'lra_lu', 'voice_lufs', 'silence_segments']) ||
      (ma.integrated_lufs !== null && typeof ma.integrated_lufs !== 'string') ||
      (ma.true_peak_dbtp !== null && typeof ma.true_peak_dbtp !== 'string') ||
      (ma.lra_lu !== null && typeof ma.lra_lu !== 'string') ||
      (ma.voice_lufs !== null && typeof ma.voice_lufs !== 'string') ||
      !Array.isArray(ma.silence_segments)
    ) {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'metrics.audio 子对象不符合闭合 Schema' };
    }
    for (const ss of ma.silence_segments) {
      if (
        !hasExactKeys(ss, ['start_s', 'end_s', 'duration_s', 'closed_at_eof']) ||
        typeof ss.start_s !== 'number' || !Number.isFinite(ss.start_s) || ss.start_s < 0 ||
        typeof ss.end_s !== 'number' || !Number.isFinite(ss.end_s) || ss.end_s < 0 ||
        typeof ss.duration_s !== 'number' || !Number.isFinite(ss.duration_s) || ss.duration_s < 0 ||
        typeof ss.closed_at_eof !== 'boolean'
      ) {
        return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'metrics.audio.silence_segments 元素不符合闭合 Schema' };
      }
    }
  }
  if (
    !hasExactKeys(doc.seams, ['total_frames', 'cut_count', 'boundaries']) ||
    !Number.isInteger(doc.seams.total_frames) || doc.seams.total_frames < 0 ||
    !Number.isInteger(doc.seams.cut_count) || doc.seams.cut_count < 0 ||
    !Array.isArray(doc.seams.boundaries)
  ) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'seams 结构或类型不合法' };
  }
  for (const b of doc.seams.boundaries) {
    if (
      !hasExactKeys(b, ['frame', 'reasons', 'frames', 'sample_48k']) ||
      !Number.isInteger(b.frame) || b.frame < 0 ||
      !Array.isArray(b.reasons) || !b.reasons.every((r) => typeof r === 'string' && r.length > 0) ||
      !Array.isArray(b.frames) || !b.frames.every((f) => Number.isInteger(f) && f >= 0) ||
      !Number.isInteger(b.sample_48k) || b.sample_48k < 0
    ) {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'seams.boundaries 元素不符合闭合 Schema' };
    }
  }
  if (!Array.isArray(doc.extracted_frames)) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'extracted_frames 必须为数组' };
  }
  const VALID_FRAME_KINDS = new Set(['head', 'tail', 'mid', 'seam_before', 'seam_after']);
  for (const fr of doc.extracted_frames) {
    if (
      !hasExactKeys(fr, ['id', 'kind', 'frame', 'timestamp_s', 'path', 'width', 'height', 'bytes', 'sha256']) ||
      typeof fr.id !== 'string' || !fr.id ||
      !VALID_FRAME_KINDS.has(fr.kind) ||
      !Number.isInteger(fr.frame) || fr.frame < 0 ||
      typeof fr.timestamp_s !== 'number' || !Number.isFinite(fr.timestamp_s) || fr.timestamp_s < 0 ||
      typeof fr.path !== 'string' || !fr.path ||
      !Number.isInteger(fr.width) || fr.width < 1 ||
      !Number.isInteger(fr.height) || fr.height < 1 ||
      !Number.isInteger(fr.bytes) || fr.bytes < 1 ||
      !SHA256_RE.test(String(fr.sha256 || ''))
    ) {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'extracted_frames 元素不符合闭合 Schema' };
    }
  }
  const isSubtitlesV06 =
    hasExactKeys(doc.subtitles, ['checked', 'cue_count']) &&
    typeof doc.subtitles.checked === 'boolean' &&
    Number.isInteger(doc.subtitles.cue_count) && doc.subtitles.cue_count >= 0;
  const isSubtitlesV07 =
    hasExactKeys(doc.subtitles, [
      'checked', 'mode', 'cue_count', 'spoken_cue_count', 'translation_cue_count',
      'affects_spoken_clock', 'spoken_clock_drift_ms', 'overflow_cue_count',
    ]) &&
    typeof doc.subtitles.checked === 'boolean' &&
    (doc.subtitles.mode === null || ['zh-single', 'en-single', 'bilingual'].includes(doc.subtitles.mode)) &&
    Number.isInteger(doc.subtitles.cue_count) && doc.subtitles.cue_count >= 0 &&
    Number.isInteger(doc.subtitles.spoken_cue_count) && doc.subtitles.spoken_cue_count >= 0 &&
    Number.isInteger(doc.subtitles.translation_cue_count) && doc.subtitles.translation_cue_count >= 0 &&
    (doc.subtitles.affects_spoken_clock === null || typeof doc.subtitles.affects_spoken_clock === 'boolean') &&
    (doc.subtitles.spoken_clock_drift_ms === null || (Number.isInteger(doc.subtitles.spoken_clock_drift_ms) && doc.subtitles.spoken_clock_drift_ms >= 0)) &&
    Number.isInteger(doc.subtitles.overflow_cue_count) && doc.subtitles.overflow_cue_count >= 0;
  if (
    (!isSubtitlesV06 && !isSubtitlesV07) ||
    !hasExactKeys(doc.chapters, ['checked', 'chapter_count', 'starts_at_zero']) ||
    typeof doc.chapters.checked !== 'boolean' ||
    !Number.isInteger(doc.chapters.chapter_count) || doc.chapters.chapter_count < 0 ||
    (doc.chapters.starts_at_zero !== null && typeof doc.chapters.starts_at_zero !== 'boolean') ||
    !hasExactKeys(doc.checks, ['container', 'video', 'audio', 'av_sync', 'subtitles', 'chapters'])
  ) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'subtitles/chapters/checks 内部结构不符合闭合 Schema' };
  }
  for (const ck of Object.keys(doc.checks)) {
    const ci = doc.checks[ck];
    if (!hasExactKeys(ci, ['passed', 'skipped']) || typeof ci.passed !== 'boolean' || typeof ci.skipped !== 'boolean') {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: `checks.${ck} 结构不合法` };
    }
  }
  if (!['pass', 'fail', 'degraded'].includes(doc.verdict) || typeof doc.technical_passed !== 'boolean') {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'verdict 或 technical_passed 非法' };
  }
  if (doc.mode === 'degraded_no_ffmpeg' && doc.technical_passed !== false) {
    return { ok: false, code: 'QC_REPORT_DEGRADED_UNVERIFIED', message: '降级模式报告禁止 technical_passed=true' };
  }
  if (
    !Array.isArray(doc.unverified) || !doc.unverified.every((u) => typeof u === 'string') ||
    !Array.isArray(doc.errors) || !Array.isArray(doc.warnings) || !Array.isArray(doc.observations)
  ) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: '数组字段不合法' };
  }
  for (const item of [...doc.errors, ...doc.warnings]) {
    if (!hasExactKeys(item, ['code', 'message']) || typeof item.code !== 'string' || typeof item.message !== 'string') {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'errors/warnings 元素不符合闭合 Schema' };
    }
  }
  for (const obs of doc.observations) {
    if (!hasExactKeys(obs, ['kind', 'detail']) || typeof obs.kind !== 'string' || !isPlainObj(obs.detail)) {
      return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'observations 元素不符合闭合 Schema' };
    }
  }
  if (!SHA256_RE.test(String(doc.report_digest || ''))) {
    return { ok: false, code: 'QC_REPORT_REQUIRED', message: 'report_digest 格式非法' };
  }
  return { ok: true };
}

/**
 * 核心质检函数 inspectVideo：产出不可变 video-qc-report.json 并返回结构化结果。
 */
export function inspectVideo({
  videoPath,
  outPath,
  scope = 'full',
  audioProfile = 'studio',
  manifestPath = '',
  projectDir = '',
  voiceTrackPath = '',
  bgmPresent = false,
  silent = false,
  noVoice = false,
  subtitlesPath = '',
  subtitleMode = 'auto',
  spokenBaselinePath = '',
  chaptersPath = '',
  extractFramesDir = '',
  maxFrames = 64,
  maxBytes = 2147483648,
  aspectRatio = '',
  minShortEdge = 720,
  requireFaststart = false,
  strictCfr = false,
  blackMinSec = 0.08,
  silenceNoiseDb = -38,
  silenceMinSec = 0.35,
  maxSilenceGapSec = 2.50,
  maxAvDriftSec = 0.15,
  maxManifestDriftSec = 0.25,
  timeoutMs = 120000,
  allowDegraded = false,
  ffprobeBin = '',
  ffmpegBin = '',
  fsMod = fs,
  platform = process.platform,
  env = process.env,
  execFileSyncFn = execFileSync,
} = {}) {
  try {
    if (!videoPath || !outPath) {
      return { ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', error: 'inspect 必须同时提供 --video 与 --out' };
    }
    if (!['full', 'video', 'audio'].includes(scope)) {
      return { ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', error: `非法 --scope：${scope}（仅支持 full|video|audio）` };
    }
    if (audioProfile !== 'studio' && audioProfile !== 'project') {
      return { ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', error: `非法 --audio-profile：${audioProfile}（仅支持 studio|project）` };
    }
    if (aspectRatio && !Object.prototype.hasOwnProperty.call(ASPECT_RATIO_MAP, aspectRatio)) {
      return { ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', error: `非法 --aspect-ratio：${aspectRatio}` };
    }
    if (subtitleMode && !['auto', 'zh-single', 'en-single', 'bilingual'].includes(subtitleMode)) {
      return { ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', error: `非法 --subtitle-mode：${subtitleMode}（仅支持 auto|zh-single|en-single|bilingual）` };
    }

    const normMaxBytes = parsePositiveIntOption(maxBytes, 'max-bytes', 2147483648);
    const normMaxFrames = parsePositiveIntOption(maxFrames, 'max-frames', 64, { min: 1, max: 512 });
    const normMinShortEdge = parsePositiveIntOption(minShortEdge, 'min-short-edge', 720, { min: 1, max: 8192 });
    const normTimeoutMs = parsePositiveIntOption(timeoutMs, 'timeout-ms', 120000, { min: 1, max: 600000 });
    const normBlackMinSec = parseFiniteNumOption(blackMinSec, 'black-min-sec', 0.08, { min: 0.01, max: 30 });
    const normSilenceNoiseDb = parseFiniteNumOption(silenceNoiseDb, 'silence-noise-db', -38, { min: -90, max: 0 });
    const normSilenceMinSec = parseFiniteNumOption(silenceMinSec, 'silence-min-sec', 0.35, { min: 0.05, max: 30 });
    const normMaxSilenceGap = parseFiniteNumOption(maxSilenceGapSec, 'max-silence-gap-sec', 2.50, { min: 0.1, max: 120 });
    const normMaxAvDrift = parseFiniteNumOption(maxAvDriftSec, 'max-av-drift-sec', 0.15, { min: 0.01, max: 10 });
    const normMaxManifestDrift = parseFiniteNumOption(maxManifestDriftSec, 'max-manifest-drift-sec', 0.25, { min: 0.01, max: 10 });

    validateSafeMediaPath(videoPath, { platform });
    validateSafeMediaPath(outPath, { platform });

    const absVideo = path.resolve(videoPath);
    const absOut = path.resolve(outPath);
    const baseDir = projectDir ? path.resolve(projectDir) : path.dirname(absOut);
    if (normalizeForCompare(resolvePathSafe(absVideo, fsMod), platform) === normalizeForCompare(resolvePathSafe(absOut, fsMod), platform)) {
      return { ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', error: '--out 不能与 --video 指向同一文件' };
    }

    // 1) 预加载并核对可选外部绑定文件
    const bindings = {
      manifest_path: null,
      manifest_sha256: null,
      voice_track_path: null,
      voice_track_sha256: null,
      subtitles_path: null,
      subtitles_sha256: null,
      chapters_path: null,
      chapters_sha256: null,
    };

    let manifestObj = null;
    if (manifestPath) {
      const absM = path.resolve(manifestPath);
      assertSafeRegularFile(absM, { projectDir: projectDir ? baseDir : '', platform, fsMod });
      manifestObj = parseJsonFileStrict(absM, fsMod, 'manifest');
      bindings.manifest_path = toRelOrSafePath(absM, baseDir);
      bindings.manifest_sha256 = sha256File(absM, fsMod);
    }

    let absVoiceTrack = '';
    if (voiceTrackPath) {
      absVoiceTrack = path.resolve(voiceTrackPath);
      assertSafeRegularFile(absVoiceTrack, { projectDir: projectDir ? baseDir : '', platform, fsMod });
      bindings.voice_track_path = toRelOrSafePath(absVoiceTrack, baseDir);
      bindings.voice_track_sha256 = sha256File(absVoiceTrack, fsMod);
    }

    let parsedSubtitleDoc = null;
    let subtitleChecked = false;
    if (subtitlesPath) {
      const absS = path.resolve(subtitlesPath);
      assertSafeRegularFile(absS, { projectDir: projectDir ? baseDir : '', platform, fsMod });
      parsedSubtitleDoc = parseSubtitleDocument(absS, { subtitleMode, fsMod });
      subtitleChecked = true;
      bindings.subtitles_path = toRelOrSafePath(absS, baseDir);
      bindings.subtitles_sha256 = sha256File(absS, fsMod);
    } else if (manifestObj && manifestObj.captions !== undefined) {
      parsedSubtitleDoc = { format: 'legacy-json', cues: manifestObj.captions };
      subtitleChecked = true;
    }

    let spokenBaselineObj = null;
    if (spokenBaselinePath) {
      const absB = path.resolve(spokenBaselinePath);
      assertSafeRegularFile(absB, { projectDir: projectDir ? baseDir : '', platform, fsMod });
      spokenBaselineObj = parseJsonFileStrict(absB, fsMod, 'spoken-baseline');
    }

    let chaptersObj = null;
    if (chaptersPath) {
      const absC = path.resolve(chaptersPath);
      assertSafeRegularFile(absC, { projectDir: projectDir ? baseDir : '', platform, fsMod });
      chaptersObj = parseJsonFileStrict(absC, fsMod, 'chapters');
      bindings.chapters_path = toRelOrSafePath(absC, baseDir);
      bindings.chapters_sha256 = sha256File(absC, fsMod);
    }

    // 2) 纯 Node MP4 容器解析 + 句柄级防并发散列
    const mp4Info = inspectAndHashMp4File(absVideo, {
      projectDir: projectDir ? baseDir : '',
      maxBytes: normMaxBytes,
      platform,
      fsMod,
    });

    // 3) 探测原生 ffprobe 与 ffmpeg
    const probeBinRes = resolveMediaBinary('ffprobe', { explicitPath: ffprobeBin, env, platform, execFileSyncFn, fsMod });
    const ffmpegBinRes = resolveMediaBinary('ffmpeg', { explicitPath: ffmpegBin, env, platform, execFileSyncFn, fsMod });

    const errors = [];
    const warnings = [];
    const observations = [];
    const unverified = ['creator_full_watch_and_listen'];
    const checks = {
      container: { passed: true, skipped: false },
      video: { passed: true, skipped: scope === 'audio' },
      audio: { passed: true, skipped: scope === 'video' },
      av_sync: { passed: true, skipped: scope !== 'full' },
      subtitles: { passed: true, skipped: !subtitleChecked },
      chapters: { passed: true, skipped: !chaptersObj },
    };

    if (requireFaststart && !mp4Info.container.faststart) {
      errors.push({ code: 'QC_FASTSTART_MISSING', message: 'MP4 缺少 faststart（moov 位于 mdat 之后）' });
      checks.container.passed = false;
    }

    // 读取项目文件（如有）用于推断目标画幅
    let projectAspect = '';
    if (projectDir) {
      const projRecordPath = path.join(baseDir, 'director-project.json');
      if (fsMod.existsSync(projRecordPath)) {
        try {
          const rec = parseJsonFileStrict(projRecordPath, fsMod, 'director-project.json');
          if (typeof rec.aspectRatio === 'string') projectAspect = rec.aspectRatio;
        } catch { /* ignore */ }
      }
    }
    const targetAspect = aspectRatio || manifestObj?.aspect_ratio || projectAspect || '';

    const manifestHasVoice = Boolean(
      manifestObj && manifestObj.audio_master && (
        (Array.isArray(manifestObj.audio_master.script_segments) && manifestObj.audio_master.script_segments.length > 0) ||
        Boolean(manifestObj.audio_master.source_path)
      ),
    );
    const voiceDeclared = !silent && !noVoice;

    // 缺失 ffprobe 或 ffmpeg 处理
    if (!probeBinRes.ok || !ffmpegBinRes.ok) {
      const missingRes = !probeBinRes.ok ? probeBinRes : ffmpegBinRes;
      if (!allowDegraded) {
        return {
          ok: false,
          exitCode: EXIT_TOOL_MISSING,
          code: missingRes.code,
          error: missingRes.error,
          installHint: missingRes.installHint,
        };
      }
      // 静态降级诊断：先跑字幕与章节静态校验，写出 degraded 报告，但退出码恒为 3
      let degradedSubSummary = {
        checked: false,
        mode: null,
        cue_count: 0,
        spoken_cue_count: 0,
        translation_cue_count: 0,
        affects_spoken_clock: null,
        spoken_clock_drift_ms: null,
        overflow_cue_count: 0,
      };
      if (subtitleChecked) {
        const subRes = evaluateSubtitleDocument({
          parsedDoc: parsedSubtitleDoc,
          subtitleMode,
          aspectRatio: targetAspect || (parsedSubtitleDoc?.format === 'bilingual-ir' ? parsedSubtitleDoc.doc?.aspect_ratio : '') || '16:9',
          durationS: Number(manifestObj?.audio_master?.duration_sec) || null,
          voiceDeclared,
          spokenBaseline: spokenBaselineObj,
        });
        degradedSubSummary = subRes.summary;
        errors.push(...subRes.errors);
        warnings.push(...subRes.warnings);
        if (subRes.errors.length > 0) checks.subtitles.passed = false;
      }
      if (chaptersObj) {
        const chErrs = evaluateChapters({
          chapters: chaptersObj,
          durationS: Number(manifestObj?.audio_master?.duration_sec) || null,
        });
        errors.push(...chErrs);
        if (chErrs.length > 0) checks.chapters.passed = false;
      }
      checks.video = { passed: false, skipped: true };
      checks.audio = { passed: false, skipped: true };
      checks.av_sync = { passed: false, skipped: true };
      unverified.push('ffprobe_stream_inspection', 'ffmpeg_blackdetect', 'ffmpeg_ebur128', 'ffmpeg_silencedetect');

      const report = {
        schemaVersion: 1,
        kind: REPORT_KIND,
        generated_at: new Date().toISOString(),
        mode: 'degraded_no_ffmpeg',
        scope,
        audio_profile: audioProfile,
        tool_versions: {
          node: process.version,
          ffprobe: probeBinRes.ok ? probeBinRes.version : null,
          ffmpeg: ffmpegBinRes.ok ? ffmpegBinRes.version : null,
        },
        video: {
          path: toRelOrSafePath(absVideo, baseDir),
          size_bytes: mp4Info.size_bytes,
          sha256: mp4Info.sha256,
        },
        container: mp4Info.container,
        bindings,
        streams: { video_count: 0, audio_count: 0, default_audio_stream_index: null, video: null, audio: null },
        metrics: { duration_s: null, av_duration_drift_s: null, manifest_duration_drift_s: null, black_segments: [], audio: null },
        seams: { total_frames: 0, cut_count: 0, boundaries: [] },
        extracted_frames: [],
        subtitles: degradedSubSummary,
        chapters: {
          checked: Boolean(chaptersObj),
          chapter_count: Array.isArray(chaptersObj) ? chaptersObj.length : (Array.isArray(chaptersObj?.chapters) ? chaptersObj.chapters.length : 0),
          starts_at_zero: chaptersObj ? Number((Array.isArray(chaptersObj) ? chaptersObj[0] : chaptersObj?.chapters?.[0])?.start_s) === 0 : null,
        },
        checks,
        verdict: 'degraded',
        technical_passed: false,
        human_approved: false,
        delivery_ready: false,
        auto_publish_allowed: false,
        unverified,
        errors,
        warnings,
        observations,
        report_digest: '',
      };
      report.report_digest = canonicalJsonSha256FromPayload(report, ['report_digest']);
      writeJsonAtomic(absOut, report, fsMod);
      return {
        ok: false,
        exitCode: EXIT_TOOL_MISSING,
        code: missingRes.code,
        error: missingRes.error,
        installHint: missingRes.installHint,
        report,
        reportPath: absOut,
      };
    }

    // 4) 全量 ffprobe 流探测
    const probeData = probeMediaStreams(probeBinRes.bin, absVideo, { timeoutMs: normTimeoutMs, execFileSyncFn });
    const allStreams = Array.isArray(probeData.streams) ? probeData.streams : [];
    const videoStreams = allStreams.filter((s) => s && s.codec_type === 'video' && Number(s.disposition?.attached_pic || 0) !== 1);
    const audioStreams = allStreams.filter((s) => s && s.codec_type === 'audio');

    const formatDuration = Number(probeData.format?.duration);
    const primaryVideo = videoStreams[0] || null;
    const defaultAudioCandidates = audioStreams.filter((s) => Number(s.disposition?.default || 0) === 1);
    const primaryAudio = defaultAudioCandidates[0] || audioStreams[0] || null;

    const videoDur = Number(primaryVideo?.duration);
    const audioDur = Number(primaryAudio?.duration);
    const effectiveDur = Number.isFinite(videoDur) && videoDur > 0
      ? videoDur
      : (Number.isFinite(formatDuration) && formatDuration > 0
        ? formatDuration
        : (Number.isFinite(audioDur) && audioDur > 0 ? audioDur : NaN));

    if (!Number.isFinite(effectiveDur) || effectiveDur <= 0) {
      errors.push({ code: 'MEDIA_DURATION_INVALID', message: '容器或主视频流时长非法（<= 0 或非有限数）' });
      checks.video.passed = false;
    }

    // 5) 视频流规则 + 黑帧 + 切点推导与抽帧
    let parsedFps = null;
    let totalFrames = 0;
    let seamBoundaries = [];
    let blackSegmentsAnnotated = [];
    let extractedFrames = [];
    let videoStreamSummary = null;

    if (scope !== 'audio') {
      if (videoStreams.length === 0) {
        errors.push({ code: 'VIDEO_STREAM_MISSING', message: '容器内缺失主视频流（已排除 attached_pic 封面流）' });
        checks.video.passed = false;
      } else if (videoStreams.length > 1) {
        errors.push({ code: 'VIDEO_MULTIPLE_STREAMS_UNSUPPORTED', message: `检测到 ${videoStreams.length} 条主视频流，暂不支持多视频轨` });
        checks.video.passed = false;
      }

      if (primaryVideo) {
        const w = Number(primaryVideo.width);
        const h = Number(primaryVideo.height);
        const sarRatio = parseSarRatio(primaryVideo.sample_aspect_ratio);
        const rFps = parseRationalFps(primaryVideo.r_frame_rate);
        const avgFps = parseRationalFps(primaryVideo.avg_frame_rate);
        parsedFps = avgFps || rFps;

        videoStreamSummary = {
          index: Number(primaryVideo.index ?? 0),
          codec_name: String(primaryVideo.codec_name || ''),
          width: Number.isFinite(w) ? w : 0,
          height: Number.isFinite(h) ? h : 0,
          r_frame_rate: String(primaryVideo.r_frame_rate || ''),
          avg_frame_rate: String(primaryVideo.avg_frame_rate || ''),
          duration_s: Number.isFinite(videoDur) ? videoDur : (Number.isFinite(effectiveDur) ? effectiveDur : null),
        };

        if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0 || Math.min(w, h) < normMinShortEdge) {
          errors.push({
            code: 'VIDEO_DIMENSIONS_INVALID',
            message: `视频分辨率 ${w}x${h} 不合法或短边低于 ${normMinShortEdge}px`,
          });
          checks.video.passed = false;
        }

        if (targetAspect && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
          const actualRatio = (w * sarRatio) / h;
          const wantRatio = ASPECT_RATIO_MAP[targetAspect];
          if (wantRatio && Math.abs(actualRatio - wantRatio) / wantRatio > 0.02) {
            errors.push({
              code: 'VIDEO_ASPECT_MISMATCH',
              message: `视频显示宽高比 ${actualRatio.toFixed(4)} 与目标画幅 ${targetAspect} (${wantRatio.toFixed(4)}) 偏差超过 2%`,
            });
            checks.video.passed = false;
          }
        }

        if (!rFps || !avgFps) {
          errors.push({
            code: 'VIDEO_FPS_INVALID',
            message: `视频帧率非法（r_frame_rate=${primaryVideo.r_frame_rate}, avg_frame_rate=${primaryVideo.avg_frame_rate}）`,
          });
          checks.video.passed = false;
        } else {
          const rVal = rFps[0] / rFps[1];
          const avgVal = avgFps[0] / avgFps[1];
          if (manifestObj && Number.isFinite(Number(manifestObj.fps))) {
            const wantFps = Number(manifestObj.fps);
            if (Math.abs(avgVal - wantFps) > 0.5) {
              errors.push({
                code: 'VIDEO_FPS_MISMATCH',
                message: `实测帧率 ${avgVal.toFixed(2)}fps 与分镜声明 ${wantFps}fps 偏差超过 0.5fps`,
              });
              checks.video.passed = false;
            }
          }
          if (strictCfr && Number.isFinite(effectiveDur) && effectiveDur >= 2.0) {
            if (Math.abs(rVal - avgVal) / Math.max(rVal, avgVal) > 0.03) {
              errors.push({
                code: 'VIDEO_VFR_DETECTED',
                message: `--strict-cfr 下检测到变帧率（r_frame_rate=${rVal.toFixed(2)}, avg_frame_rate=${avgVal.toFixed(2)}）`,
              });
              checks.video.passed = false;
            }
          }
        }

        const nbFrames = Number(primaryVideo.nb_frames);
        if (Number.isInteger(nbFrames) && nbFrames > 0) {
          totalFrames = nbFrames;
        } else if (parsedFps && Number.isFinite(effectiveDur) && effectiveDur > 0) {
          totalFrames = Math.max(1, Math.round((effectiveDur * parsedFps[0]) / parsedFps[1]));
        }

        // 切点边界推导（仅取 i >= 1 的内部切点，首尾哨兵由 deriveSeamBoundaries 自动注入）
        if (totalFrames > 0 && parsedFps) {
          const cutEvents = [];
          const segs = Array.isArray(manifestObj?.segments) ? manifestObj.segments : [];
          for (let i = 1; i < segs.length; i++) {
            const st = Number(segs[i]?.start_s);
            if (Number.isFinite(st) && st > 0) {
              const fPos = Math.round((st * parsedFps[0]) / parsedFps[1]);
              if (fPos > 0 && fPos < totalFrames) {
                cutEvents.push([`segment:${segs[i].id || i}`, fPos]);
              }
            }
          }
          const seamRes = deriveSeamBoundaries(totalFrames, parsedFps, cutEvents);
          if (seamRes.errors.length > 0) {
            errors.push(...seamRes.errors);
            checks.video.passed = false;
          }
          seamBoundaries = seamRes.boundaries;
        }

        // 黑帧检测（ffmpeg blackdetect）
        if (Number.isFinite(effectiveDur) && effectiveDur > 0) {
          const blackLog = runFfmpegFilterLog(
            ffmpegBinRes.bin,
            ['-i', absVideo, '-vf', `blackdetect=d=${normBlackMinSec}:pix_th=0.10:pic_th=0.98`, '-an', '-f', 'null', '-'],
            { timeoutMs: normTimeoutMs, execFileSyncFn, fsMod },
          );
          const rawBlacks = parseBlackdetectLog(blackLog);
          const blkEval = evaluateBlackSegments({
            blackSegments: rawBlacks,
            manifest: manifestObj,
            videoDurationS: effectiveDur,
            fps: parsedFps || [30, 1],
          });
          warnings.push(...blkEval.warnings);
          blackSegmentsAnnotated = blkEval.annotated;
          if (blkEval.errors.length > 0) {
            errors.push(...blkEval.errors);
            checks.video.passed = false;
          }
        }

        // 可选全分辨率原尺寸切点抽帧
        if (extractFramesDir && totalFrames > 0 && parsedFps && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
          const absFramesDir = path.resolve(extractFramesDir);
          extractedFrames = extractFullResSeamFrames({
            ffmpegBin: ffmpegBinRes.bin,
            absVideo,
            outDir: absFramesDir,
            projectDir: projectDir ? baseDir : path.dirname(absOut),
            width: w,
            height: h,
            totalFrames,
            fps: parsedFps,
            boundaries: seamBoundaries,
            manifest: manifestObj,
            maxFrames: normMaxFrames,
            timeoutMs: normTimeoutMs,
            execFileSyncFn,
            fsMod,
          });
        }
      }
    }

    // 6) 音频轨与响度/真峰值/静音空洞检测
    let audioStreamSummary = null;
    let audioMetricsSummary = null;

    if (scope !== 'video') {
      if (silent && (absVoiceTrack || (!noVoice && manifestHasVoice))) {
        errors.push({
          code: 'AUDIO_SILENT_CONFLICT',
          message: '声明 --silent 但同时传入 --voice-track 或绑定的分镜含口播音频声明',
        });
        checks.audio.passed = false;
      }

      if (primaryAudio) {
        audioStreamSummary = {
          index: Number(primaryAudio.index ?? 0),
          codec_name: String(primaryAudio.codec_name || ''),
          sample_rate: Number(primaryAudio.sample_rate || 0),
          channels: Number(primaryAudio.channels || 0),
          duration_s: Number.isFinite(audioDur) ? audioDur : (Number.isFinite(effectiveDur) ? effectiveDur : null),
        };
      }

      const analyzedTracks = [];
      let defaultSilenceSegments = [];
      for (let idx = 0; idx < audioStreams.length; idx++) {
        const st = audioStreams[idx];
        const isDef = Number(st.disposition?.default || 0) === 1;
        const streamIndex = Number(st.index ?? idx);
        const ebuLog = runFfmpegFilterLog(
          ffmpegBinRes.bin,
          ['-i', absVideo, '-map', `0:${streamIndex}`, '-af', 'ebur128=peak=true:framelog=quiet', '-vn', '-f', 'null', '-'],
          { timeoutMs: normTimeoutMs, execFileSyncFn, fsMod },
        );
        const ebu = parseEbur128Summary(ebuLog);
        analyzedTracks.push({
          index: streamIndex,
          default: isDef,
          true_peak: ebu ? ebu.true_peak_dbtp : null,
          mix_lufs: ebu ? ebu.integrated_lufs : null,
          lra_lu: ebu ? ebu.lra_lu : null,
          p_real: null,
        });
        if ((isDef || (defaultAudioCandidates.length === 0 && idx === 0)) && !silent) {
          const silLog = runFfmpegFilterLog(
            ffmpegBinRes.bin,
            ['-i', absVideo, '-map', `0:${streamIndex}`, '-af', `silencedetect=noise=${normSilenceNoiseDb}dB:d=${normSilenceMinSec}`, '-vn', '-f', 'null', '-'],
            { timeoutMs: normTimeoutMs, execFileSyncFn, fsMod },
          );
          defaultSilenceSegments = parseSilencedetectLog(silLog, Number.isFinite(effectiveDur) ? effectiveDur : null);
        }
      }

      let voiceLufs = null;
      if (absVoiceTrack && !silent) {
        const vLog = runFfmpegFilterLog(
          ffmpegBinRes.bin,
          ['-i', absVoiceTrack, '-af', 'ebur128=peak=true:framelog=quiet', '-vn', '-f', 'null', '-'],
          { timeoutMs: normTimeoutMs, execFileSyncFn, fsMod },
        );
        const vEbu = parseEbur128Summary(vLog);
        voiceLufs = vEbu ? vEbu.integrated_lufs : null;
      }

      const audioRuleRes = evaluateAudioRules({
        audio_profile: audioProfile,
        policy: audioProfile,
        silent,
        voice: voiceDeclared,
        bgm_present: bgmPresent,
        has_voice_track: Boolean(absVoiceTrack),
        voice_lufs: voiceLufs,
        tracks: analyzedTracks,
        silence_segments: defaultSilenceSegments,
        duration_s: Number.isFinite(effectiveDur) ? effectiveDur : null,
        max_silence_gap_sec: normMaxSilenceGap,
      });

      observations.push(...audioRuleRes.observations);
      if (audioRuleRes.errors.length > 0) {
        // 去重相同错误码避免 silent 冲突重复报错
        for (const e of audioRuleRes.errors) {
          if (!errors.some((x) => x.code === e.code && x.message === e.message)) errors.push(e);
        }
        checks.audio.passed = false;
      }

      const defAnal = analyzedTracks.find((t) => t.default) || analyzedTracks[0] || null;
      audioMetricsSummary = {
        integrated_lufs: defAnal ? defAnal.mix_lufs : null,
        true_peak_dbtp: defAnal ? defAnal.true_peak : null,
        lra_lu: defAnal ? defAnal.lra_lu : null,
        voice_lufs: voiceLufs,
        silence_segments: defaultSilenceSegments,
      };
    }

    // 7) 音画同步与分镜总时长核对
    let avDrift = null;
    if (scope === 'full' && !silent && primaryVideo && primaryAudio && Number.isFinite(videoDur) && Number.isFinite(audioDur)) {
      avDrift = Number(Math.abs(videoDur - audioDur).toFixed(4));
      if (avDrift > normMaxAvDrift) {
        errors.push({
          code: 'AV_DURATION_DRIFT_EXCEEDED',
          message: `视频时长 ${videoDur.toFixed(3)}s 与默认音轨时长 ${audioDur.toFixed(3)}s 偏差 ${avDrift}s 超过上限 ${normMaxAvDrift}s`,
        });
        checks.av_sync.passed = false;
      }
    }

    let manifestDrift = null;
    if (manifestObj && Number.isFinite(Number(manifestObj.audio_master?.duration_sec)) && Number.isFinite(effectiveDur)) {
      const mDur = Number(manifestObj.audio_master.duration_sec);
      manifestDrift = Number(Math.abs(effectiveDur - mDur).toFixed(4));
      if (manifestDrift > normMaxManifestDrift) {
        errors.push({
          code: 'MANIFEST_DURATION_MISMATCH',
          message: `成片时长 ${effectiveDur.toFixed(3)}s 与分镜总时长 ${mDur.toFixed(3)}s 偏差 ${manifestDrift}s 超过上限 ${normMaxManifestDrift}s`,
        });
        checks.av_sync.passed = false;
      }
    }

    // 8) 单/双语字幕与原生章节校验
    let subtitlesSummary = {
      checked: false,
      mode: null,
      cue_count: 0,
      spoken_cue_count: 0,
      translation_cue_count: 0,
      affects_spoken_clock: null,
      spoken_clock_drift_ms: null,
      overflow_cue_count: 0,
    };
    if (subtitleChecked) {
      const subRes = evaluateSubtitleDocument({
        parsedDoc: parsedSubtitleDoc,
        subtitleMode,
        aspectRatio: targetAspect || (parsedSubtitleDoc?.format === 'bilingual-ir' ? parsedSubtitleDoc.doc?.aspect_ratio : '') || '16:9',
        durationS: Number.isFinite(effectiveDur) ? effectiveDur : null,
        voiceDeclared,
        spokenBaseline: spokenBaselineObj,
      });
      subtitlesSummary = subRes.summary;
      warnings.push(...subRes.warnings);
      if (subRes.errors.length > 0) {
        errors.push(...subRes.errors);
        checks.subtitles.passed = false;
      }
    }

    let chaptersStartsAtZero = null;
    let chapterCount = 0;
    if (chaptersObj) {
      const list = Array.isArray(chaptersObj) ? chaptersObj : (Array.isArray(chaptersObj?.chapters) ? chaptersObj.chapters : []);
      chapterCount = list.length;
      chaptersStartsAtZero = list.length > 0 ? Number(list[0]?.start_s) === 0 : false;
      const chErrs = evaluateChapters({
        chapters: chaptersObj,
        durationS: Number.isFinite(effectiveDur) ? effectiveDur : null,
      });
      if (chErrs.length > 0) {
        errors.push(...chErrs);
        checks.chapters.passed = false;
      }
    }

    const passed = errors.length === 0;
    const report = {
      schemaVersion: 1,
      kind: REPORT_KIND,
      generated_at: new Date().toISOString(),
      mode: 'full_ffmpeg',
      scope,
      audio_profile: audioProfile,
      tool_versions: {
        node: process.version,
        ffprobe: probeBinRes.version,
        ffmpeg: ffmpegBinRes.version,
      },
      video: {
        path: toRelOrSafePath(absVideo, baseDir),
        size_bytes: mp4Info.size_bytes,
        sha256: mp4Info.sha256,
      },
      container: mp4Info.container,
      bindings,
      streams: {
        video_count: videoStreams.length,
        audio_count: audioStreams.length,
        default_audio_stream_index: defaultAudioCandidates.length === 1 ? Number(defaultAudioCandidates[0].index ?? 0) : null,
        video: videoStreamSummary,
        audio: audioStreamSummary,
      },
      metrics: {
        duration_s: Number.isFinite(effectiveDur) ? Number(effectiveDur.toFixed(4)) : null,
        av_duration_drift_s: avDrift,
        manifest_duration_drift_s: manifestDrift,
        black_segments: blackSegmentsAnnotated,
        audio: audioMetricsSummary,
      },
      seams: {
        total_frames: totalFrames,
        cut_count: seamBoundaries.filter((b) => b.frame > 0 && b.frame < totalFrames).length,
        boundaries: seamBoundaries,
      },
      extracted_frames: extractedFrames,
      subtitles: subtitlesSummary,
      chapters: {
        checked: Boolean(chaptersObj),
        chapter_count: chapterCount,
        starts_at_zero: chaptersStartsAtZero,
      },
      checks,
      verdict: passed ? 'pass' : 'fail',
      technical_passed: passed,
      human_approved: false,
      delivery_ready: false,
      auto_publish_allowed: false,
      unverified,
      errors,
      warnings,
      observations,
      report_digest: '',
    };
    report.report_digest = canonicalJsonSha256FromPayload(report, ['report_digest']);
    writeJsonAtomic(absOut, report, fsMod);

    return {
      ok: passed,
      exitCode: passed ? EXIT_OK : EXIT_GATE_FAIL,
      code: passed ? undefined : errors[0].code,
      errors,
      warnings,
      observations,
      report,
      reportPath: absOut,
    };
  } catch (err) {
    const code = err?.code || 'BAD_INPUT';
    const exitCode = Number.isInteger(err?.exitCode) ? err.exitCode : (
      ['BAD_INPUT', 'UNKNOWN_CLI_FLAG', 'INVALID_JSON', 'DUPLICATE_JSON_KEY', 'UNPAIRED_SURROGATE', 'NON_FINITE_JSON_VALUE', 'UNSAFE_MEDIA_PATH_FORMAT'].includes(code)
        ? EXIT_BAD_INPUT
        : EXIT_GATE_FAIL
    );
    return {
      ok: false,
      exitCode,
      code,
      errors: [{ code, message: err.message || String(err) }],
      error: err.message || String(err),
    };
  }
}

function resolveRelativeToBase(relOrPath, baseDir, reportDir) {
  if (path.isAbsolute(relOrPath)) return path.resolve(relOrPath);
  if (baseDir) {
    const p1 = path.resolve(baseDir, relOrPath);
    if (fs.existsSync(p1)) return p1;
  }
  return path.resolve(reportDir, relOrPath);
}

/**
 * 纯 Node 离线复核质检报告（零 ffmpeg 依赖）：按 §2.2 全部 7 步执行。
 */
export function verifyQcReport({
  reportPath,
  videoPath = '',
  manifestPath = '',
  chaptersPath = '',
  projectDir = '',
  requireScope = '',
  expectedAudioProfile = '',
  requireFaststart = false,
  fsMod = fs,
  platform = process.platform,
} = {}) {
  try {
    if (!reportPath) {
      return { ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', errors: [{ code: 'BAD_INPUT', message: 'verify 必须提供 --report' }] };
    }
    if (requireScope && !['full', 'video', 'audio'].includes(requireScope)) {
      return { ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', errors: [{ code: 'BAD_INPUT', message: `非法 --require-scope：${requireScope}` }] };
    }
    if (expectedAudioProfile && expectedAudioProfile !== 'studio' && expectedAudioProfile !== 'project') {
      return { ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', errors: [{ code: 'BAD_INPUT', message: `非法 --expected-audio-profile：${expectedAudioProfile}` }] };
    }

    const absReport = path.resolve(reportPath);
    validateSafeMediaPath(absReport, { platform });
    assertSafeRegularFile(absReport, { projectDir: projectDir ? path.resolve(projectDir) : '', platform, fsMod });

    // 1) 严格 JSON 解析（拦截重复键与 NFC 撞键）
    const report = parseJsonFileStrict(absReport, fsMod, 'video-qc-report');

    // 2) 闭合 Schema 与防伪造布尔锁
    const schemaRes = validateQcReportSchema(report);
    if (!schemaRes.ok) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: schemaRes.code,
        errors: [{ code: schemaRes.code, message: schemaRes.message }],
        report,
      };
    }

    // 3) 复算 report_digest
    const expectedDigest = canonicalJsonSha256FromPayload(report, ['report_digest']);
    if (expectedDigest !== report.report_digest) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'QC_REPORT_DIGEST_MISMATCH',
        errors: [{ code: 'QC_REPORT_DIGEST_MISMATCH', message: '质检报告 report_digest 校验失败，内容已被修改' }],
        report,
      };
    }

    // 4) 期望音频档位校验
    if (expectedAudioProfile && report.audio_profile !== expectedAudioProfile) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'AUDIO_PROFILE_INVALID',
        errors: [{ code: 'AUDIO_PROFILE_INVALID', message: `报告音频档位为 ${report.audio_profile}，不符合策略要求 ${expectedAudioProfile}` }],
        report,
      };
    }

    // 5) 模式、结果、scope 与 faststart 检查
    if (report.mode === 'degraded_no_ffmpeg') {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'QC_REPORT_DEGRADED_UNVERIFIED',
        errors: [{ code: 'QC_REPORT_DEGRADED_UNVERIFIED', message: '降级诊断报告（degraded_no_ffmpeg）不可作为正式通过证据' }],
        report,
      };
    }
    if (report.verdict !== 'pass' || report.technical_passed !== true) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'QC_REPORT_NOT_PASSED',
        errors: [{ code: 'QC_REPORT_NOT_PASSED', message: `质检报告未通过（verdict=${report.verdict}, technical_passed=${report.technical_passed}）` }],
        report,
      };
    }
    if (requireScope) {
      const scopeOk =
        requireScope === 'full' ? report.scope === 'full'
          : requireScope === 'video' ? (report.scope === 'full' || report.scope === 'video')
            : (report.scope === 'full' || report.scope === 'audio');
      if (!scopeOk) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'QC_SCOPE_INSUFFICIENT',
          errors: [{ code: 'QC_SCOPE_INSUFFICIENT', message: `报告 scope=${report.scope} 不满足阶段要求 ${requireScope}` }],
          report,
        };
      }
    }
    if (requireFaststart && report.container.faststart !== true) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'QC_FASTSTART_MISSING',
        errors: [{ code: 'QC_FASTSTART_MISSING', message: '报告记录 MP4 缺少 faststart（moov 未前置）' }],
        report,
      };
    }

    // 6) 定位并实时核验成片 MP4（路径安全、非软链、ISOBMFF faststart、全文件 SHA-256 与字节数）
    const reportDir = path.dirname(absReport);
    const baseDir = projectDir ? path.resolve(projectDir) : reportDir;
    const resolvedVideo = videoPath
      ? path.resolve(videoPath)
      : (fsMod.existsSync(path.resolve(baseDir, report.video.path))
        ? path.resolve(baseDir, report.video.path)
        : path.resolve(reportDir, report.video.path));

    if (!fsMod.existsSync(resolvedVideo)) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'QC_VIDEO_HASH_DRIFT',
        errors: [{ code: 'QC_VIDEO_HASH_DRIFT', message: `报告绑定的成片视频不存在：${resolvedVideo}` }],
        report,
      };
    }
    const liveMp4 = inspectAndHashMp4File(resolvedVideo, {
      projectDir: projectDir ? baseDir : '',
      maxBytes: null,
      platform,
      fsMod,
    });
    if (liveMp4.sha256 !== report.video.sha256 || liveMp4.size_bytes !== report.video.size_bytes) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'QC_VIDEO_HASH_DRIFT',
        errors: [{
          code: 'QC_VIDEO_HASH_DRIFT',
          message: `成片视频实时指纹漂移（期望 ${report.video.sha256.slice(0, 12)}/${report.video.size_bytes}B，实测 ${liveMp4.sha256.slice(0, 12)}/${liveMp4.size_bytes}B）`,
        }],
        report,
      };
    }
    if (requireFaststart && !liveMp4.container.faststart) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'QC_FASTSTART_MISSING',
        errors: [{ code: 'QC_FASTSTART_MISSING', message: '成片磁盘复核缺少 faststart' }],
        report,
      };
    }

    // 7) 复核绑定文件（manifest / chapters / subtitles / voice_track / extracted_frames）
    if (manifestPath || report.bindings.manifest_sha256) {
      const mAbs = manifestPath
        ? path.resolve(manifestPath)
        : (report.bindings.manifest_path ? resolveRelativeToBase(report.bindings.manifest_path, baseDir, reportDir) : '');
      if (!report.bindings.manifest_sha256 || !mAbs || !fsMod.existsSync(mAbs)) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'QC_MANIFEST_BINDING_MISMATCH',
          errors: [{ code: 'QC_MANIFEST_BINDING_MISMATCH', message: '质检报告未绑定分镜清单或分镜文件缺失' }],
          report,
        };
      }
      assertSafeRegularFile(mAbs, { projectDir: projectDir ? baseDir : '', platform, fsMod });
      const liveMSha = sha256File(mAbs, fsMod);
      if (liveMSha !== report.bindings.manifest_sha256) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'QC_MANIFEST_BINDING_MISMATCH',
          errors: [{ code: 'QC_MANIFEST_BINDING_MISMATCH', message: '分镜清单实时 SHA-256 与质检报告绑定值不符' }],
          report,
        };
      }
    }

    if (chaptersPath || report.bindings.chapters_sha256) {
      const cAbs = chaptersPath
        ? path.resolve(chaptersPath)
        : (report.bindings.chapters_path ? resolveRelativeToBase(report.bindings.chapters_path, baseDir, reportDir) : '');
      if (!report.bindings.chapters_sha256 || !cAbs || !fsMod.existsSync(cAbs)) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'UPSTREAM_EVIDENCE_DRIFT',
          errors: [{ code: 'UPSTREAM_EVIDENCE_DRIFT', message: '质检报告未绑定原生章节或章节文件缺失' }],
          report,
        };
      }
      assertSafeRegularFile(cAbs, { projectDir: projectDir ? baseDir : '', platform, fsMod });
      if (sha256File(cAbs, fsMod) !== report.bindings.chapters_sha256) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'UPSTREAM_EVIDENCE_DRIFT',
          errors: [{ code: 'UPSTREAM_EVIDENCE_DRIFT', message: '原生章节文件实时 SHA-256 与质检报告绑定值不符' }],
          report,
        };
      }
    }

    for (const [pathKey, shaKey, label] of [
      ['subtitles_path', 'subtitles_sha256', '字幕'],
      ['voice_track_path', 'voice_track_sha256', '独立人声轨'],
    ]) {
      if (report.bindings[shaKey]) {
        const bAbs = report.bindings[pathKey] ? resolveRelativeToBase(report.bindings[pathKey], baseDir, reportDir) : '';
        if (!bAbs || !fsMod.existsSync(bAbs)) {
          return {
            ok: false,
            exitCode: EXIT_GATE_FAIL,
            code: 'UPSTREAM_EVIDENCE_DRIFT',
            errors: [{ code: 'UPSTREAM_EVIDENCE_DRIFT', message: `质检报告绑定的${label}文件缺失` }],
            report,
          };
        }
        assertSafeRegularFile(bAbs, { projectDir: projectDir ? baseDir : '', platform, fsMod });
        if (sha256File(bAbs, fsMod) !== report.bindings[shaKey]) {
          return {
            ok: false,
            exitCode: EXIT_GATE_FAIL,
            code: 'UPSTREAM_EVIDENCE_DRIFT',
            errors: [{ code: 'UPSTREAM_EVIDENCE_DRIFT', message: `${label}文件实时 SHA-256 与质检报告绑定值不符` }],
            report,
          };
        }
      }
    }

    // 复核抽出帧
    for (const fr of report.extracted_frames) {
      const fAbs = resolveRelativeToBase(fr.path, baseDir, reportDir);
      if (!fsMod.existsSync(fAbs)) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'SEAM_FRAME_MISSING_OR_DUPLICATE',
          errors: [{ code: 'SEAM_FRAME_MISSING_OR_DUPLICATE', message: `切点抽帧文件缺失：${fr.path}` }],
          report,
        };
      }
      const m = inspectMagicImage(fAbs, fsMod);
      if (!m.ok || m.format !== 'png' || m.width !== fr.width || m.height !== fr.height || sha256File(fAbs, fsMod) !== fr.sha256) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'SEAM_FRAME_MISSING_OR_DUPLICATE',
          errors: [{ code: 'SEAM_FRAME_MISSING_OR_DUPLICATE', message: `切点抽帧 ${fr.id} 魔数、尺寸或 SHA-256 核验失败` }],
          report,
        };
      }
    }

    return {
      ok: true,
      exitCode: EXIT_OK,
      errors: [],
      report,
      resolvedVideoPath: resolvedVideo,
    };
  } catch (err) {
    const code = err?.code || 'BAD_INPUT';
    const exitCode = Number.isInteger(err?.exitCode) ? err.exitCode : EXIT_GATE_FAIL;
    return {
      ok: false,
      exitCode,
      code,
      errors: [{ code, message: err.message || String(err) }],
      error: err.message || String(err),
    };
  }
}

export {
  BILINGUAL_CAPTIONS_KIND,
  computeSpokenClockDigest,
  evaluateSubtitleDocument,
  evaluateTimelineAndAudioRules,
  parseSubtitleDocument,
  validateHumanApprovalInput,
};

function checkAllowedFlags(flags, allowedSet) {
  for (const k of Object.keys(flags)) {
    if (!allowedSet.has(k)) {
      return {
        ok: false,
        exitCode: EXIT_BAD_INPUT,
        code: 'UNKNOWN_CLI_FLAG',
        error: `未知参数 --${k}`,
      };
    }
  }
  return null;
}

function usageText() {
  return [
    '用法：',
    '  node scripts/video-qc.mjs inspect --video <final.mp4> --out <video-qc-report.json> [options]',
    '  node scripts/video-qc.mjs verify --report <video-qc-report.json> [--video <final.mp4>] [--manifest <m.json>] [--json]',
    '  node scripts/video-qc.mjs validate-reason --reviewer <姓名> --reason <理由> [--author <提交人>] [--require-distinct-reviewer] [--json]',
    '  node scripts/video-qc.mjs check-rules --input <rules.json> [--json]',
    '',
    '退出码：0=通过，1=门禁拒绝，2=参数或输入非法，3=缺原生 ffprobe/ffmpeg',
  ].join('\n');
}

function scanUnknownCliFlags(restArgv, allowedSet) {
  for (const tok of restArgv) {
    if (tok === '--') break;
    if (tok.startsWith('--') && tok.length > 2) {
      const eq = tok.indexOf('=');
      const name = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
      if (!allowedSet.has(name)) {
        return {
          ok: false,
          exitCode: EXIT_BAD_INPUT,
          code: 'UNKNOWN_CLI_FLAG',
          error: `未知参数 --${name}`,
        };
      }
    }
  }
  return null;
}

function main(argv = process.argv.slice(2)) {
  const sub = argv[0];
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(usageText() + '\n');
    process.exit(EXIT_OK);
  }

  const allowedMap = {
    inspect: INSPECT_ALLOWED_FLAGS,
    verify: VERIFY_ALLOWED_FLAGS,
    'validate-reason': VALIDATE_REASON_ALLOWED_FLAGS,
    'check-rules': CHECK_RULES_ALLOWED_FLAGS,
  };
  const restArgv = argv.slice(1);
  const asJsonPre = restArgv.includes('--json');
  if (Object.prototype.hasOwnProperty.call(allowedMap, sub)) {
    const preUnknown = scanUnknownCliFlags(restArgv, allowedMap[sub]);
    if (preUnknown) {
      emitResult(preUnknown, { asJson: asJsonPre });
      process.exit(EXIT_BAD_INPUT);
    }
  }

  const boolFlags =
    sub === 'inspect' ? INSPECT_BOOL_FLAGS
      : sub === 'verify' ? ['require-faststart', 'json', 'help', 'h']
        : sub === 'validate-reason' ? ['require-distinct-reviewer', 'json', 'help', 'h']
          : ['json', 'help', 'h'];

  let parsed;
  try {
    parsed = parseCliArgs(restArgv, { booleanFlags: boolFlags });
  } catch (err) {
    emitResult({ ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', error: err.message }, { asJson: asJsonPre });
    process.exit(EXIT_BAD_INPUT);
  }

  const { flags } = parsed;
  const asJson = Boolean(flags.json);
  if (flags.help || flags.h) {
    process.stdout.write(usageText() + '\n');
    process.exit(EXIT_OK);
  }

  if (sub === 'inspect') {
    const unknown = checkAllowedFlags(flags, INSPECT_ALLOWED_FLAGS);
    if (unknown) { emitResult(unknown, { asJson }); process.exit(EXIT_BAD_INPUT); }
    const res = inspectVideo({
      videoPath: flags.video || '',
      outPath: flags.out || '',
      scope: flags.scope || 'full',
      audioProfile: flags['audio-profile'] || 'studio',
      manifestPath: flags.manifest || '',
      projectDir: flags['project-dir'] || '',
      voiceTrackPath: flags['voice-track'] || '',
      bgmPresent: Boolean(flags['bgm-present']),
      silent: Boolean(flags.silent),
      noVoice: Boolean(flags['no-voice']),
      subtitlesPath: flags.subtitles || '',
      subtitleMode: flags['subtitle-mode'] || 'auto',
      spokenBaselinePath: flags['spoken-baseline'] || '',
      chaptersPath: flags.chapters || '',
      extractFramesDir: flags['extract-frames-dir'] || '',
      maxFrames: flags['max-frames'],
      maxBytes: flags['max-bytes'],
      aspectRatio: flags['aspect-ratio'] || '',
      minShortEdge: flags['min-short-edge'],
      requireFaststart: Boolean(flags['require-faststart']),
      strictCfr: Boolean(flags['strict-cfr']),
      blackMinSec: flags['black-min-sec'],
      silenceNoiseDb: flags['silence-noise-db'],
      silenceMinSec: flags['silence-min-sec'],
      maxSilenceGapSec: flags['max-silence-gap-sec'],
      maxAvDriftSec: flags['max-av-drift-sec'],
      maxManifestDriftSec: flags['max-manifest-drift-sec'],
      timeoutMs: flags['timeout-ms'],
      allowDegraded: Boolean(flags['allow-degraded']),
      ffprobeBin: flags['ffprobe-bin'] || '',
      ffmpegBin: flags['ffmpeg-bin'] || '',
    });
    emitResult(res, { asJson });
    process.exit(res.exitCode);
  }

  if (sub === 'verify') {
    const unknown = checkAllowedFlags(flags, VERIFY_ALLOWED_FLAGS);
    if (unknown) { emitResult(unknown, { asJson }); process.exit(EXIT_BAD_INPUT); }
    const res = verifyQcReport({
      reportPath: flags.report || '',
      videoPath: flags.video || '',
      manifestPath: flags.manifest || '',
      chaptersPath: flags.chapters || '',
      projectDir: flags['project-dir'] || '',
      requireScope: flags['require-scope'] || '',
      expectedAudioProfile: flags['expected-audio-profile'] || '',
      requireFaststart: Boolean(flags['require-faststart']),
    });
    emitResult(res, { asJson });
    process.exit(res.exitCode);
  }

  if (sub === 'validate-reason') {
    const unknown = checkAllowedFlags(flags, VALIDATE_REASON_ALLOWED_FLAGS);
    if (unknown) { emitResult(unknown, { asJson }); process.exit(EXIT_BAD_INPUT); }
    const res = validateHumanApprovalInput({
      reviewer: flags.reviewer,
      reason: flags.reason,
      author: flags.author || '',
      requireDistinctReviewer: Boolean(flags['require-distinct-reviewer']),
    });
    emitResult(res, { asJson });
    process.exit(res.exitCode);
  }

  if (sub === 'check-rules') {
    const unknown = checkAllowedFlags(flags, CHECK_RULES_ALLOWED_FLAGS);
    if (unknown) { emitResult(unknown, { asJson }); process.exit(EXIT_BAD_INPUT); }
    if (!flags.input) {
      emitResult({ ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', error: 'check-rules 必须提供 --input' }, { asJson });
      process.exit(EXIT_BAD_INPUT);
    }
    try {
      const obj = parseJsonFileStrict(path.resolve(flags.input), fs, 'check-rules input');
      const res = evaluateTimelineAndAudioRules(obj);
      emitResult(res, { asJson });
      process.exit(res.exitCode);
    } catch (err) {
      const code = err?.code || 'INVALID_JSON';
      const exitCode = Number.isInteger(err?.exitCode) ? err.exitCode : EXIT_BAD_INPUT;
      emitResult({ ok: false, exitCode, code, error: err.message }, { asJson });
      process.exit(exitCode);
    }
  }

  emitResult({ ok: false, exitCode: EXIT_BAD_INPUT, code: 'BAD_INPUT', error: `未知子命令：${sub}` }, { asJson });
  process.exit(EXIT_BAD_INPUT);
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  main();
}
