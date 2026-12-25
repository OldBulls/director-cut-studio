import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  INSPECT_ALLOWED_FLAGS,
  REPORT_KIND,
  computeSpokenClockDigest,
  evaluateSubtitleDocument,
  inspectVideo,
  parseSubtitleDocument,
  validateQcReportSchema,
  verifyQcReport,
} from '../scripts/video-qc.mjs';
import {
  canonicalJsonSha256FromPayload,
  parseJsonStrict,
} from '../scripts/lib/video-qc/canonical.mjs';
import {
  DEFAULT_IGNORABLE_RANGES,
  validateHumanApprovalInput,
  validateReasonText,
} from '../scripts/lib/video-qc/reason-guard.mjs';
import {
  deriveSeamBoundaries,
  evaluateAudioRules,
  evaluateChapters,
  evaluateSubtitles,
  evaluateTimelineAndAudioRules,
  verifyObservedSeamFrames,
} from '../scripts/lib/video-qc/timeline-audio-rules.mjs';
import {
  inspectAndHashMp4File,
  parseEbur128Summary,
  parseSilencedetectLog,
  resolveMediaBinary,
  validateSafeMediaPath,
} from '../scripts/lib/video-qc/ffprobe-runner.mjs';
import {
  PROJECT_RECORD_FILE,
  advanceProjectStage,
  authorizeDirectRender,
  getProjectStatus,
  initProject,
  lockProjectStyle,
} from '../scripts/project-ctl.mjs';
import { planKeyframes } from '../scripts/keyframe-manifest.mjs';
import { inspectMagicImage, sha256File } from '../scripts/lib/fs-safe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VQC_SCRIPT = path.join(ROOT, 'scripts', 'video-qc.mjs');
const CTL_SCRIPT = path.join(ROOT, 'scripts', 'project-ctl.mjs');

const ALL_69_ERROR_CODES = Object.freeze([
  'BAD_INPUT',
  'UNKNOWN_CLI_FLAG',
  'INVALID_JSON',
  'DUPLICATE_JSON_KEY',
  'UNPAIRED_SURROGATE',
  'NON_FINITE_JSON_VALUE',
  'UNSAFE_MEDIA_PATH_FORMAT',
  'FFPROBE_MISSING',
  'FFMPEG_MISSING',
  'FILE_NOT_FOUND',
  'QC_UNSAFE_SYMLINK_OR_FILE',
  'QC_EMPTY_FILE',
  'QC_FILE_TOO_LARGE',
  'QC_CONCURRENT_MODIFICATION',
  'QC_INVALID_MP4_CONTAINER',
  'QC_FASTSTART_MISSING',
  'MEDIA_PROBE_TIMEOUT',
  'FFPROBE_FAILED',
  'FFMPEG_ANALYZE_FAILED',
  'MEDIA_DURATION_INVALID',
  'VIDEO_STREAM_MISSING',
  'VIDEO_MULTIPLE_STREAMS_UNSUPPORTED',
  'VIDEO_DIMENSIONS_INVALID',
  'VIDEO_ASPECT_MISMATCH',
  'VIDEO_FPS_INVALID',
  'VIDEO_FPS_MISMATCH',
  'VIDEO_VFR_DETECTED',
  'VIDEO_BLACK_FRAMES_DETECTED',
  'SEAM_FRAME_OUT_OF_RANGE',
  'SEAM_FRAME_MISSING_OR_DUPLICATE',
  'AUDIO_PROFILE_INVALID',
  'AUDIO_SILENT_CONFLICT',
  'AUDIO_STREAM_MISSING',
  'AUDIO_DEFAULT_TRACK_AMBIGUOUS',
  'AUDIO_DEAD_SILENCE',
  'AUDIO_TRUE_PEAK_EXCEEDED',
  'AUDIO_VOICE_LOUDNESS_OUT_OF_RANGE',
  'AUDIO_MIX_LOUDNESS_OUT_OF_RANGE',
  'AUDIO_VOICE_TRACK_REQUIRED',
  'AUDIO_VOICE_SCORE_OUT_OF_RANGE',
  'AUDIO_ABNORMAL_SILENCE_GAP',
  'AV_DURATION_DRIFT_EXCEEDED',
  'MANIFEST_DURATION_MISMATCH',
  'SUBTITLE_MULTILINE_FORBIDDEN',
  'SUBTITLE_TRAILING_PUNCTUATION',
  'SUBTITLE_LINE_TOO_LONG',
  'SUBTITLE_ORPHAN_OR_SPLIT_WORD',
  'SUBTITLE_TIMELINE_OVERLAP',
  'SUBTITLE_SCHEMA_OR_MODE_INVALID',
  'SUBTITLE_CLOCK_ISOLATION_VIOLATION',
  'SUBTITLE_SPOKEN_CLOCK_DRIFT',
  'SUBTITLE_OUT_OF_SAFE_ZONE',
  'CHAPTERS_NOT_STARTING_AT_ZERO',
  'CHAPTERS_TIMELINE_INVALID',
  'QC_REPORT_REQUIRED',
  'QC_REPORT_DIGEST_MISMATCH',
  'QC_REPORT_FORGED_APPROVAL',
  'QC_REPORT_DEGRADED_UNVERIFIED',
  'QC_REPORT_NOT_PASSED',
  'QC_SCOPE_INSUFFICIENT',
  'QC_VIDEO_HASH_DRIFT',
  'QC_MANIFEST_BINDING_MISMATCH',
  'UPSTREAM_EVIDENCE_DRIFT',
  'HUMAN_REVIEWER_INVALID',
  'HUMAN_REASON_EMPTY',
  'HUMAN_REASON_TOO_SHORT',
  'HUMAN_REASON_FILLER',
  'TAMPERED_HUMAN_APPROVAL',
  'LEGACY_UNSIGNED_APPROVAL',
]);

const HIT_CODES = new Set();

function recordCode(code) {
  if (typeof code === 'string' && code) HIT_CODES.add(code);
}

function assertHasWarning(res, expectedCode) {
  const list = Array.isArray(res?.report?.warnings)
    ? res.report.warnings
    : (Array.isArray(res?.warnings) ? res.warnings : []);
  const codes = list.map((w) => w?.code).filter(Boolean);
  assert.ok(codes.includes(expectedCode), `期望顶层 warnings 包含 ${expectedCode}，实际=${JSON.stringify(codes)}`);
}

function assertHasCode(res, expectedCode, expectedExitCode) {
  if (expectedExitCode !== undefined) {
    assert.equal(res.exitCode, expectedExitCode, `期望退出码 ${expectedExitCode}，实际 ${res.exitCode}，结果=${JSON.stringify(res)}`);
  }
  const codes = new Set();
  if (res.code) codes.add(res.code);
  if (Array.isArray(res.errors)) {
    for (const e of res.errors) {
      if (e && e.code) codes.add(e.code);
    }
  }
  if (Array.isArray(res.integrity_errors)) {
    for (const e of res.integrity_errors) {
      if (e && e.code) codes.add(e.code);
    }
  }
  assert.ok(codes.has(expectedCode), `期望包含错误码 ${expectedCode}，实际=${JSON.stringify([...codes])} | ${JSON.stringify(res)}`);
  recordCode(expectedCode);
}

function buildMinimalMp4Buffer({ faststart = true, truncated = false } = {}) {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftypisom', 4, 'ascii');
  ftyp.writeUInt32BE(512, 12);
  ftyp.write('isommp41', 16, 'ascii');
  if (truncated) return ftyp;
  const moov = Buffer.alloc(16);
  moov.writeUInt32BE(16, 0);
  moov.write('moov', 4, 'ascii');
  const mdat = Buffer.alloc(32);
  mdat.writeUInt32BE(32, 0);
  mdat.write('mdat', 4, 'ascii');
  return faststart ? Buffer.concat([ftyp, moov, mdat]) : Buffer.concat([ftyp, mdat, moov]);
}

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

const REAL_FFMPEG = resolveMediaBinary('ffmpeg');
const REAL_FFPROBE = resolveMediaBinary('ffprobe');
const HAS_REAL_FFMPEG = REAL_FFMPEG.ok && REAL_FFPROBE.ok;

function generateRealMp4(outFile, {
  width = 720,
  height = 1280,
  fps = 30,
  duration = 2.0,
  faststart = true,
  color = '0x2a6f97',
  withAudio = true,
  silentAudio = false,
  tailBlackSec = 0,
} = {}) {
  const args = ['-y', '-nostdin'];
  if (tailBlackSec > 0) {
    const mainDur = Number((duration - tailBlackSec).toFixed(3));
    args.push(
      '-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}:r=${fps}:d=${mainDur}`,
      '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${fps}:d=${tailBlackSec}`,
    );
    if (withAudio) {
      const aSrc = silentAudio
        ? `anullsrc=channel_layout=stereo:sample_rate=48000`
        : `sine=frequency=1000:sample_rate=48000:duration=${duration}`;
      args.push('-f', 'lavfi', '-t', String(duration), '-i', aSrc);
      const aFilter = silentAudio ? '' : ',volume=1.95';
      args.push(
        '-filter_complex', `[0:v][1:v]concat=n=2:v=1:a=0[vout];[2:a]atrim=0:${duration}${aFilter}[aout]`,
        '-map', '[vout]', '-map', '[aout]',
      );
    } else {
      args.push(
        '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[vout]',
        '-map', '[vout]',
      );
    }
  } else {
    args.push('-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}:r=${fps}:d=${duration}`);
    if (withAudio) {
      const aSrc = silentAudio
        ? `anullsrc=channel_layout=stereo:sample_rate=48000`
        : `sine=frequency=1000:sample_rate=48000:duration=${duration}`;
      args.push('-f', 'lavfi', '-t', String(duration), '-i', aSrc);
      if (!silentAudio) args.push('-af', 'volume=1.95');
    }
  }
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', String(fps));
  if (withAudio) {
    args.push('-c:a', 'aac', '-b:a', '128k', '-shortest');
  } else {
    args.push('-an');
  }
  if (faststart) {
    args.push('-movflags', '+faststart');
  }
  args.push(outFile);
  execFileSync(REAL_FFMPEG.bin, args, { stdio: 'pipe', windowsHide: true, timeout: 60000 });
}

function makeFakeExecRunner(probePayload, {
  blackLog = '',
  ebuLog = 'Summary:\n  Integrated loudness:\n    I: -15.2 LUFS\n    LRA: 1.5 LU\n  True peak:\n    Peak: -2.0 dBFS\n',
  silenceLog = '',
  probeThrow = null,
  ffmpegThrow = null,
  probeRaw = null,
} = {}) {
  return (bin, args) => {
    if (args.includes('-version')) {
      return `${path.basename(bin)} version 7.0-mock\n`;
    }
    if (args.includes('-show_streams')) {
      if (probeThrow) throw probeThrow;
      if (probeRaw !== null) return probeRaw;
      return JSON.stringify(probePayload);
    }
    if (ffmpegThrow) throw ffmpegThrow;
    const joined = args.join(' ');
    if (joined.includes('blackdetect')) return blackLog;
    if (joined.includes('ebur128')) return ebuLog;
    if (joined.includes('silencedetect')) return silenceLog;
    return '';
  };
}

function buildValidReportJson(projDir, {
  videoName = 'final.mp4',
  reportName = 'video-qc-report.json',
  manifestPath = '',
  chaptersPath = '',
  scope = 'full',
  audioProfile = 'studio',
  faststart = true,
  mode = 'full_ffmpeg',
  verdict = 'pass',
  technicalPassed = true,
  humanApproved = false,
  deliveryReady = false,
  autoPublishAllowed = false,
  videoBuf = null,
} = {}) {
  const videoPath = path.join(projDir, videoName);
  if (videoBuf !== null) {
    fs.writeFileSync(videoPath, videoBuf);
  } else if (!fs.existsSync(videoPath)) {
    fs.writeFileSync(videoPath, buildMinimalMp4Buffer({ faststart }));
  }
  const videoSha = sha256File(videoPath);
  const videoSize = fs.statSync(videoPath).size;
  const manifestSha = manifestPath ? sha256File(manifestPath) : null;
  const manifestRel = manifestPath ? path.relative(projDir, manifestPath).replace(/\\/g, '/') : null;
  const chaptersSha = chaptersPath ? sha256File(chaptersPath) : null;
  const chaptersRel = chaptersPath ? path.relative(projDir, chaptersPath).replace(/\\/g, '/') : null;

  const base = {
    schemaVersion: 1,
    kind: REPORT_KIND,
    generated_at: '2026-12-25T04:00:00.000Z',
    mode,
    scope,
    audio_profile: audioProfile,
    tool_versions: { node: process.version, ffprobe: mode === 'full_ffmpeg' ? 'ffprobe-test' : null, ffmpeg: mode === 'full_ffmpeg' ? 'ffmpeg-test' : null },
    video: { path: videoName, size_bytes: videoSize, sha256: videoSha },
    container: {
      format: 'isobmff',
      top_boxes: faststart ? ['ftyp', 'moov', 'mdat'] : ['ftyp', 'mdat', 'moov'],
      faststart,
      moov_offset: faststart ? 24 : 56,
      mdat_offset: faststart ? 40 : 24,
    },
    bindings: {
      manifest_path: manifestRel,
      manifest_sha256: manifestSha,
      voice_track_path: null,
      voice_track_sha256: null,
      subtitles_path: null,
      subtitles_sha256: null,
      chapters_path: chaptersRel,
      chapters_sha256: chaptersSha,
    },
    streams: {
      video_count: 1,
      audio_count: 1,
      default_audio_stream_index: 1,
      video: { index: 0, codec_name: 'h264', width: 720, height: 1280, r_frame_rate: '30/1', avg_frame_rate: '30/1', duration_s: 5.0 },
      audio: { index: 1, codec_name: 'aac', sample_rate: 48000, channels: 2, duration_s: 5.0 },
    },
    metrics: {
      duration_s: 5.0,
      av_duration_drift_s: 0.0,
      manifest_duration_drift_s: 0.0,
      black_segments: [],
      audio: { integrated_lufs: '-15.2', true_peak_dbtp: '-2.5', lra_lu: '1.5', voice_lufs: null, silence_segments: [] },
    },
    seams: { total_frames: 150, cut_count: 0, boundaries: [{ frame: 0, reasons: ['head'], frames: [0, 1], sample_48k: 0 }, { frame: 150, reasons: ['tail'], frames: [149], sample_48k: 240000 }] },
    extracted_frames: [],
    subtitles: { checked: false, cue_count: 0 },
    chapters: { checked: Boolean(chaptersPath), chapter_count: chaptersPath ? 2 : 0, starts_at_zero: chaptersPath ? true : null },
    checks: {
      container: { passed: true, skipped: false },
      video: { passed: verdict === 'pass', skipped: false },
      audio: { passed: verdict === 'pass', skipped: false },
      av_sync: { passed: verdict === 'pass', skipped: false },
      subtitles: { passed: true, skipped: true },
      chapters: { passed: true, skipped: !chaptersPath },
    },
    verdict,
    technical_passed: technicalPassed,
    human_approved: humanApproved,
    delivery_ready: deliveryReady,
    auto_publish_allowed: autoPublishAllowed,
    unverified: ['creator_full_watch_and_listen'],
    errors: verdict === 'pass' ? [] : [{ code: 'VIDEO_BLACK_FRAMES_DETECTED', message: 'stub fail' }],
    warnings: [],
    observations: [],
  };
  const report = { ...base, report_digest: canonicalJsonSha256FromPayload(base) };
  const reportPath = path.join(projDir, reportName);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  return { videoPath, reportPath, report };
}

function setupProjectToKeyframesApproved(projDir, { tier = 'express', title = 'v0.6 集成项目' } = {}) {
  initProject({ dir: projDir, title, tier, engine: 'hyperframes' });
  const evBreakdown = path.join(projDir, 'breakdown.json');
  fs.writeFileSync(evBreakdown, '{"ok":true}\n', 'utf8');
  const kfImgDir = path.join(projDir, 'keyframes');
  fs.mkdirSync(kfImgDir, { recursive: true });
  const kfPng = path.join(kfImgDir, 'SEG01-mid.png');
  fs.writeFileSync(kfPng, TINY_PNG);
  const imgSha = sha256File(kfPng);
  const evPlan = path.join(projDir, 'storyboard.json');
  const evKf = path.join(projDir, 'kf.json');
  const manifest = {
    schemaVersion: 1,
    project_id: 'qc-proj',
    aspect_ratio: '9:16',
    fps: 30,
    audio_master: {
      duration_sec: 5,
      script_segments: [{ id: 'S01', start_s: 0, end_s: 5, text: '先看真实耗时对比，差距一目了然。' }],
    },
    segments: [
      {
        id: 'SEG01',
        script_segment_id: 'S01',
        start_s: 0,
        end_s: 5,
        visual_route: 'parametric-code',
        visible_action: '两列成本数字滚动落定并高亮差额倍率',
        selected_mechanism_id: 'metric-ledger-roll',
        candidates: [
          { id: 'metric-ledger-roll', name: '账单滚数差额卡', source: 'builtin-catalog', license: 'MIT', decision: 'selected', reason: '同步呈现两列耗时数字滚动落定与差额倍率' },
          { id: 'dual-state-compare', name: '双态并排对比板', source: 'builtin-catalog', license: 'MIT', decision: 'rejected', reason: '偏向定性对比，对单句数字滚动冲击较弱' },
          { id: 'verdict-pill-banner', name: '结论胶囊条', source: 'builtin-catalog', license: 'MIT', decision: 'rejected', reason: '只适合收口结论，无法展开账单差额过程' },
        ],
        keyframe: { path: 'keyframes/SEG01-mid.png', sha256: imgSha, human_reviewed: false },
      },
    ],
  };
  fs.writeFileSync(evPlan, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  assert.equal(planKeyframes({ manifestPath: evPlan, outPath: evKf, includeSeams: false }).ok, true);
  assert.equal(advanceProjectStage({ dir: projDir, to: 'breakdown', evidence: evBreakdown }).ok, true);
  assert.equal(lockProjectStyle({ dir: projDir, structureId: 'conflict-ledger-60s', skinId: 'warm-editorial' }).ok, true);
  assert.equal(advanceProjectStage({ dir: projDir, to: 'plan', evidence: evPlan }).ok, true);
  assert.equal(advanceProjectStage({ dir: projDir, to: 'keyframes', evidence: evKf }).ok, true);
  const kfApp = advanceProjectStage({
    dir: projDir,
    to: 'keyframes',
    humanApproved: true,
    reviewer: '创作者',
    note: '已逐张检查关键帧排版与裁切确认无误',
  });
  assert.equal(kfApp.ok, true);
  return { evPlan, evKf };
}

test('QC-A01: 缺 ffprobe / ffmpeg 默认返回退出码 3 且零写盘', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca01-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'sample.mp4');
  const out1 = path.join(tmp, 'r1.json');
  const out2 = path.join(tmp, 'r2.json');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());

  const rProbe = inspectVideo({
    videoPath: mp4,
    outPath: out1,
    ffprobeBin: path.join(tmp, 'no-such-ffprobe'),
    ffmpegBin: path.join(tmp, 'no-such-ffmpeg'),
  });
  assertHasCode(rProbe, 'FFPROBE_MISSING', 3);
  assert.ok(rProbe.installHint && rProbe.installHint.length > 0);
  assert.equal(fs.existsSync(out1), false);

  const mockOnlyProbe = (bin, args) => {
    if (String(bin).includes('good-ffprobe') && args.includes('-version')) return 'ffprobe version 7.0\n';
    const e = new Error('ENOENT');
    e.code = 'ENOENT';
    throw e;
  };
  const rFfmpeg = inspectVideo({
    videoPath: mp4,
    outPath: out2,
    ffprobeBin: '/mock/good-ffprobe',
    ffmpegBin: '/mock/missing-ffmpeg',
    execFileSyncFn: mockOnlyProbe,
  });
  assertHasCode(rFfmpeg, 'FFMPEG_MISSING', 3);
  assert.equal(fs.existsSync(out2), false);
});

test('QC-A02: 缺 ffmpeg 开启 --allow-degraded 输出降级诊断退 3，且 project-ctl 拒收', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca02-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'proj');
  const { evPlan } = setupProjectToKeyframesApproved(projDir);
  const mp4 = path.join(projDir, 'final.mp4');
  const outReport = path.join(projDir, 'degraded-qc.json');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());

  const mockOnlyProbe = (bin, args) => {
    if (String(bin).includes('good-ffprobe') && args.includes('-version')) return 'ffprobe version 7.0\n';
    const e = new Error('ENOENT');
    e.code = 'ENOENT';
    throw e;
  };
  const degRes = inspectVideo({
    videoPath: mp4,
    outPath: outReport,
    manifestPath: evPlan,
    projectDir: projDir,
    allowDegraded: true,
    ffprobeBin: '/mock/good-ffprobe',
    ffmpegBin: '/mock/missing-ffmpeg',
    execFileSyncFn: mockOnlyProbe,
  });
  assertHasCode(degRes, 'FFMPEG_MISSING', 3);
  assert.equal(fs.existsSync(outReport), true);
  assert.equal(degRes.report.mode, 'degraded_no_ffmpeg');
  assert.equal(degRes.report.verdict, 'degraded');
  assert.equal(degRes.report.technical_passed, false);

  const advRes = advanceProjectStage({ dir: projDir, to: 'render', evidence: outReport });
  assertHasCode(advRes, 'QC_REPORT_DEGRADED_UNVERIFIED', 1);
});

test('QC-A03: 真实合规 MP4 端到端全量质检 + 原分辨率切点抽帧 + verify 退 0', (t) => {
  if (!HAS_REAL_FFMPEG) {
    t.skip('本机缺少 ffmpeg/ffprobe');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca03-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'final.mp4');
  generateRealMp4(mp4, { width: 720, height: 1280, fps: 30, duration: 2.0, faststart: true });

  const manifestPath = path.join(tmp, 'storyboard-manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    aspect_ratio: '9:16',
    fps: 30,
    audio_master: { duration_sec: 2.0, script_segments: [{ id: 'S1', start_s: 0, end_s: 2.0, text: '这是一段超过二十字的完整口播原文，不能被误当成单行字幕拦截。' }] },
    segments: [
      { id: 'SEG01', start_s: 0, end_s: 1.0 },
      { id: 'SEG02', start_s: 1.0, end_s: 2.0 },
    ],
  }, null, 2));
  const chaptersPath = path.join(tmp, 'native-chapters.json');
  fs.writeFileSync(chaptersPath, JSON.stringify([
    { start_s: 0, title: '开场对比' },
    { start_s: 1, title: '结论收束' },
  ], null, 2));
  const srtPath = path.join(tmp, 'captions.srt');
  fs.writeFileSync(srtPath, '1\n00:00:00,000 --> 00:00:00,900\n真实成本一算便知\n\n2\n00:00:01,000 --> 00:00:01,900\n差距直接拉满\n', 'utf8');
  const outReport = path.join(tmp, 'video-qc-report.json');
  const framesDir = path.join(tmp, 'qc-frames');

  const ins = inspectVideo({
    videoPath: mp4,
    outPath: outReport,
    manifestPath,
    chaptersPath,
    subtitlesPath: srtPath,
    projectDir: tmp,
    requireFaststart: true,
    extractFramesDir: framesDir,
  });
  assert.equal(ins.ok, true, JSON.stringify(ins.errors));
  assert.equal(ins.exitCode, 0);
  assert.equal(ins.report.verdict, 'pass');
  assert.equal(ins.report.technical_passed, true);
  assert.equal(ins.report.human_approved, false);
  assert.equal(ins.report.delivery_ready, false);
  assert.equal(ins.report.auto_publish_allowed, false);
  assert.ok(ins.report.extracted_frames.length >= 4);
  for (const fr of ins.report.extracted_frames) {
    assert.equal(fr.width, 720);
    assert.equal(fr.height, 1280);
    const magic = inspectMagicImage(path.join(tmp, fr.path));
    assert.equal(magic.ok, true);
    assert.equal(magic.width, 720);
    assert.equal(magic.height, 1280);
  }

  const ver = verifyQcReport({
    reportPath: outReport,
    videoPath: mp4,
    manifestPath,
    chaptersPath,
    projectDir: tmp,
    requireFaststart: true,
  });
  assert.equal(ver.ok, true, JSON.stringify(ver.errors));
  assert.equal(ver.exitCode, 0);
});

test('QC-A04: MP4 缺失 faststart（moov 在 mdat 后）拦截 QC_FASTSTART_MISSING', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca04-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'no-faststart.mp4');
  if (HAS_REAL_FFMPEG) {
    generateRealMp4(mp4, { width: 720, height: 1280, fps: 30, duration: 1.5, faststart: false });
  } else {
    fs.writeFileSync(mp4, buildMinimalMp4Buffer({ faststart: false }));
  }
  const outReport = path.join(tmp, 'report.json');
  const probePayload = {
    format: { duration: '1.5' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, r_frame_rate: '30/1', avg_frame_rate: '30/1', duration: '1.5', nb_frames: '45', disposition: { attached_pic: 0 } },
      { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '1.5', disposition: { default: 1 } },
    ],
  };
  const ins = inspectVideo({
    videoPath: mp4,
    outPath: outReport,
    requireFaststart: true,
    ffprobeBin: '/mock/ffprobe',
    ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner(probePayload),
  });
  assert.equal(ins.report.container.faststart, false);
  assertHasCode(ins, 'QC_FASTSTART_MISSING', 1);
});

test('QC-A05: 损坏截断 MP4 与扫描途中并发改写（TOCTOU）拦截', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca05-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const badMp4 = path.join(tmp, 'broken.mp4');
  fs.writeFileSync(badMp4, buildMinimalMp4Buffer({ truncated: true }));
  const rBad = inspectVideo({ videoPath: badMp4, outPath: path.join(tmp, 'r1.json') });
  assertHasCode(rBad, 'QC_INVALID_MP4_CONTAINER', 1);

  const goodMp4 = path.join(tmp, 'good.mp4');
  fs.writeFileSync(goodMp4, buildMinimalMp4Buffer({ faststart: true }));
  let fstatCalls = 0;
  const fakeFs = new Proxy(fs, {
    get(target, prop) {
      if (prop === 'fstatSync') {
        return (fd) => {
          const st = target.fstatSync(fd);
          fstatCalls += 1;
          if (fstatCalls >= 2) {
            return { ...st, isFile: () => true, mtimeMs: st.mtimeMs + 5000, size: st.size, dev: st.dev, ino: st.ino };
          }
          return st;
        };
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  let caught = null;
  try {
    inspectAndHashMp4File(goodMp4, { fsMod: fakeFs });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught);
  assertHasCode({ code: caught.code, exitCode: caught.exitCode }, 'QC_CONCURRENT_MODIFICATION', 1);
});

test('QC-A06: 黑帧硬阻断、中段滥用 allow_black_fade 拦截与合法片尾淡出豁免', (t) => {
  if (!HAS_REAL_FFMPEG) {
    t.skip('本机缺少 ffmpeg/ffprobe');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca06-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'tail-black.mp4');
  generateRealMp4(mp4, { width: 720, height: 1280, fps: 30, duration: 3.0, faststart: true, tailBlackSec: 0.28 });

  // ① 未声明豁免 → 拦截
  const r1 = inspectVideo({ videoPath: mp4, outPath: path.join(tmp, 'r1.json') });
  assertHasCode(r1, 'VIDEO_BLACK_FRAMES_DETECTED', 1);

  // ② 中间段写 allow_black_fade: true 或超大窗口 > 1.0s → 拦截
  const mAbuse = path.join(tmp, 'm-abuse.json');
  fs.writeFileSync(mAbuse, JSON.stringify({
    schemaVersion: 1,
    aspect_ratio: '9:16',
    fps: 30,
    audio_master: { duration_sec: 3.0 },
    segments: [
      { id: 'SEG01', start_s: 0, end_s: 1.0 },
      { id: 'SEG02', start_s: 1.0, end_s: 2.0, allow_black_fade: true },
      { id: 'SEG03', start_s: 2.0, end_s: 3.0, black_fade_windows: [{ start_s: 1.5, end_s: 3.0, reason: '超大非法豁免窗口测试' }] },
    ],
  }));
  const r2 = inspectVideo({ videoPath: mp4, outPath: path.join(tmp, 'r2.json'), manifestPath: mAbuse });
  assertHasCode(r2, 'VIDEO_BLACK_FRAMES_DETECTED', 1);

  // ③ 末段合法 0.30s 片尾淡出窗口 → 通过（全片 10% 上限 = 0.30s）
  const mValid = path.join(tmp, 'm-valid.json');
  fs.writeFileSync(mValid, JSON.stringify({
    schemaVersion: 1,
    aspect_ratio: '9:16',
    fps: 30,
    audio_master: { duration_sec: 3.0 },
    segments: [
      { id: 'SEG01', start_s: 0, end_s: 2.0 },
      { id: 'SEG02', start_s: 2.0, end_s: 3.0, black_fade_windows: [{ start_s: 2.70, end_s: 3.00, reason: '片尾平滑淡出至黑场收尾' }] },
    ],
  }));
  const r3 = inspectVideo({ videoPath: mp4, outPath: path.join(tmp, 'r3.json'), manifestPath: mValid });
  assert.equal(r3.ok, true, JSON.stringify(r3.errors));
  assert.equal(r3.exitCode, 0);
});

test('QC-A07: 视频流缺失(含排除 attached_pic)、多视频流、短边不足与画幅失配', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca07-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'v.mp4');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());
  const audioStream = { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '2.0', disposition: { default: 1 } };

  const r1 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r1.json'),
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({
      format: { duration: '2.0' },
      streams: [
        { index: 0, codec_type: 'video', codec_name: 'mjpeg', width: 720, height: 1280, disposition: { attached_pic: 1 } },
        audioStream,
      ],
    }),
  });
  assertHasCode(r1, 'VIDEO_STREAM_MISSING', 1);

  const vBase = { codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, r_frame_rate: '30/1', avg_frame_rate: '30/1', duration: '2.0', nb_frames: '60', disposition: { attached_pic: 0 } };
  const r2 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r2.json'),
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({ format: { duration: '2.0' }, streams: [{ ...vBase, index: 0 }, { ...vBase, index: 2 }, audioStream] }),
  });
  assertHasCode(r2, 'VIDEO_MULTIPLE_STREAMS_UNSUPPORTED', 1);

  const r3 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r3.json'),
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({ format: { duration: '2.0' }, streams: [{ ...vBase, index: 0, width: 360, height: 640 }, audioStream] }),
  });
  assertHasCode(r3, 'VIDEO_DIMENSIONS_INVALID', 1);

  const r4 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r4.json'), aspectRatio: '9:16',
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({ format: { duration: '2.0' }, streams: [{ ...vBase, index: 0, width: 1280, height: 720 }, audioStream] }),
  });
  assertHasCode(r4, 'VIDEO_ASPECT_MISMATCH', 1);
});

test('QC-A08: 视频帧率非法、与分镜 fps 失配及 --strict-cfr VFR 拦截', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca08-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'v.mp4');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());
  const manifestPath = path.join(tmp, 'm.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, fps: 30, audio_master: { duration_sec: 3.0 }, segments: [] }));
  const audioStream = { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '3.0', disposition: { default: 1 } };
  const vBase = { index: 0, codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, duration: '3.0', nb_frames: '90', disposition: { attached_pic: 0 } };

  const r1 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r1.json'),
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({ format: { duration: '3.0' }, streams: [{ ...vBase, r_frame_rate: '0/0', avg_frame_rate: '30/1' }, audioStream] }),
  });
  assertHasCode(r1, 'VIDEO_FPS_INVALID', 1);

  const r2 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r2.json'), manifestPath,
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({ format: { duration: '3.0' }, streams: [{ ...vBase, r_frame_rate: '24/1', avg_frame_rate: '24/1' }, audioStream] }),
  });
  assertHasCode(r2, 'VIDEO_FPS_MISMATCH', 1);

  const r3 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r3.json'), strictCfr: true,
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({ format: { duration: '3.0' }, streams: [{ ...vBase, r_frame_rate: '30/1', avg_frame_rate: '24/1' }, audioStream] }),
  });
  assertHasCode(r3, 'VIDEO_VFR_DETECTED', 1);
});

test('QC-A09: 媒体时长非法、音画轨时长漂移与分镜总长失配', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca09-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'v.mp4');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());
  const manifestPath = path.join(tmp, 'm.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, fps: 30, audio_master: { duration_sec: 5.0 }, segments: [] }));
  const vBase = { index: 0, codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, r_frame_rate: '30/1', avg_frame_rate: '30/1', nb_frames: '60', disposition: { attached_pic: 0 } };

  const r1 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r1.json'),
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({
      format: { duration: '0' },
      streams: [{ ...vBase, duration: '0' }, { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '0', disposition: { default: 1 } }],
    }),
  });
  assertHasCode(r1, 'MEDIA_DURATION_INVALID', 1);

  const r2 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r2.json'),
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({
      format: { duration: '2.0' },
      streams: [{ ...vBase, duration: '2.0' }, { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '2.4', disposition: { default: 1 } }],
    }),
  });
  assertHasCode(r2, 'AV_DURATION_DRIFT_EXCEEDED', 1);

  const r3 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r3.json'), manifestPath,
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({
      format: { duration: '2.0' },
      streams: [{ ...vBase, duration: '2.0' }, { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '2.0', disposition: { default: 1 } }],
    }),
  });
  assertHasCode(r3, 'MANIFEST_DURATION_MISMATCH', 1);
});

test('QC-A10: 子进程超时、ffprobe 失败与 ffmpeg 滤镜执行失败', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca10-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'v.mp4');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());
  const validProbe = {
    format: { duration: '2.0' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, r_frame_rate: '30/1', avg_frame_rate: '30/1', duration: '2.0', nb_frames: '60', disposition: { attached_pic: 0 } },
      { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '2.0', disposition: { default: 1 } },
    ],
  };

  const timeoutErr = new Error('ETIMEDOUT');
  timeoutErr.code = 'ETIMEDOUT';
  const r1 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r1.json'),
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner(validProbe, { probeThrow: timeoutErr }),
  });
  assertHasCode(r1, 'MEDIA_PROBE_TIMEOUT', 1);

  const r2 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r2.json'),
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner(validProbe, { probeRaw: '{not-valid-json' }),
  });
  assertHasCode(r2, 'FFPROBE_FAILED', 1);

  const r3 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r3.json'),
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner(validProbe, { ffmpegThrow: new Error('ffmpeg crashed') }),
  });
  assertHasCode(r3, 'FFMPEG_ANALYZE_FAILED', 1);
});

test('QC-A11: 文件不存在、0 字节空文件与 --max-bytes 配额正负对照', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca11-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const rMissing = inspectVideo({ videoPath: path.join(tmp, 'missing.mp4'), outPath: path.join(tmp, 'r1.json') });
  assertHasCode(rMissing, 'FILE_NOT_FOUND', 1);

  const emptyFile = path.join(tmp, 'empty.mp4');
  fs.writeFileSync(emptyFile, Buffer.alloc(0));
  const rEmpty = inspectVideo({ videoPath: emptyFile, outPath: path.join(tmp, 'r2.json') });
  assertHasCode(rEmpty, 'QC_EMPTY_FILE', 1);

  // 12 KB 合法 MP4：--max-bytes 20000 通过，--max-bytes 1024 拦截
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftypisom', 4, 'ascii');
  const moov = Buffer.alloc(16);
  moov.writeUInt32BE(16, 0);
  moov.write('moov', 4, 'ascii');
  const mdat = Buffer.alloc(12248);
  mdat.writeUInt32BE(12248, 0);
  mdat.write('mdat', 4, 'ascii');
  const mp412k = path.join(tmp, 'sized12k.mp4');
  fs.writeFileSync(mp412k, Buffer.concat([ftyp, moov, mdat]));

  const validProbe = {
    format: { duration: '2.0' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, r_frame_rate: '30/1', avg_frame_rate: '30/1', duration: '2.0', nb_frames: '60', disposition: { attached_pic: 0 } },
      { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '2.0', disposition: { default: 1 } },
    ],
  };
  const rOk = inspectVideo({
    videoPath: mp412k, outPath: path.join(tmp, 'r-ok.json'), maxBytes: 20000,
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner(validProbe),
  });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.exitCode, 0);

  const rLarge = inspectVideo({
    videoPath: mp412k, outPath: path.join(tmp, 'r-large.json'), maxBytes: 1024,
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner(validProbe),
  });
  assertHasCode(rLarge, 'QC_FILE_TOO_LARGE', 1);
});

test('QC-A12: 音频双档（studio vs project）十进制闭区间边界等号判定', () => {
  // studio 等号边界全部通过
  for (const [vl, tp] of [['-16.0', '-1.0'], ['-14.5', '-1.0']]) {
    const ok = evaluateAudioRules({
      audio_profile: 'studio', policy: 'studio', silent: false, voice: true, bgm_present: false,
      tracks: [{ index: 1, default: true, mix_lufs: vl, true_peak: tp, p_real: null }],
    });
    assert.equal(ok.errors.length, 0, JSON.stringify(ok.errors));
  }
  // 越界 0.01 精确拦截
  for (const vl of ['-16.01', '-14.49']) {
    const r = evaluateAudioRules({
      audio_profile: 'studio', policy: 'studio', silent: false, voice: true, bgm_present: false,
      tracks: [{ index: 1, default: true, mix_lufs: vl, true_peak: '-1.5', p_real: null }],
    });
    assertHasCode({ exitCode: 1, errors: r.errors }, 'AUDIO_VOICE_LOUDNESS_OUT_OF_RANGE', 1);
  }
  const rPeakStudio = evaluateAudioRules({
    audio_profile: 'studio', policy: 'studio', silent: false, voice: true, bgm_present: false,
    tracks: [{ index: 1, default: true, mix_lufs: '-15.0', true_peak: '-0.99', p_real: null }],
  });
  assertHasCode({ exitCode: 1, errors: rPeakStudio.errors }, 'AUDIO_TRUE_PEAK_EXCEEDED', 1);

  // project 档等号 -4.0 通过 & delta_lu 精确十进制 "-0.3" / "0.8"
  const pOk1 = evaluateAudioRules({
    audio_profile: 'project', policy: 'project', silent: false, voice: true, bgm_present: true, has_voice_track: true, voice_lufs: '-15.0',
    tracks: [{ index: 1, default: true, mix_lufs: '-14.9', true_peak: '-4.0', p_real: '0.95' }],
  });
  assert.equal(pOk1.errors.length, 0);
  assert.equal(pOk1.observations[0].detail.delta_lu, '-0.3');

  const pOk2 = evaluateAudioRules({
    audio_profile: 'project', policy: 'project', silent: false, voice: true, bgm_present: true, has_voice_track: true, voice_lufs: '-15.0',
    tracks: [{ index: 1, default: true, mix_lufs: '-13.8', true_peak: '-4.0', p_real: '1.00' }],
  });
  assert.equal(pOk2.errors.length, 0);
  assert.equal(pOk2.observations[0].detail.delta_lu, '0.8');

  const pPeakFail = evaluateAudioRules({
    audio_profile: 'project', policy: 'project', silent: false, voice: true, bgm_present: false,
    tracks: [{ index: 1, default: true, mix_lufs: '-15.0', true_peak: '-3.99', p_real: '0.95' }],
  });
  assertHasCode({ exitCode: 1, errors: pPeakFail.errors }, 'AUDIO_TRUE_PEAK_EXCEEDED', 1);
});

test('QC-A13: --audio-profile CLI 非法值退 2 (BAD_INPUT) 与策略档位冲突退 1 (AUDIO_PROFILE_INVALID)', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca13-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'v.mp4');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());

  // ① CLI 参数非法 → BAD_INPUT (exit 2)
  const cliBad = spawnSync(process.execPath, [VQC_SCRIPT, 'inspect', '--video', mp4, '--out', path.join(tmp, 'out.json'), '--audio-profile', 'invalid', '--json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(cliBad.status, 2);
  assertHasCode({ exitCode: cliBad.status, ...JSON.parse(cliBad.stdout) }, 'BAD_INPUT', 2);

  // ② check-rules 档位冲突 → AUDIO_PROFILE_INVALID (exit 1)
  const rRule = evaluateTimelineAndAudioRules({
    audio: { audio_profile: 'studio', policy: 'project', silent: false, voice: true, tracks: [{ index: 1, default: true, mix_lufs: '-15.0', true_peak: '-5.0' }] },
  });
  assertHasCode(rRule, 'AUDIO_PROFILE_INVALID', 1);

  // verify --expected-audio-profile 冲突 → AUDIO_PROFILE_INVALID (exit 1)
  const { reportPath } = buildValidReportJson(tmp, { audioProfile: 'studio' });
  const rVer = verifyQcReport({ reportPath, projectDir: tmp, expectedAudioProfile: 'project' });
  assertHasCode(rVer, 'AUDIO_PROFILE_INVALID', 1);
});

test('QC-A14: 带 BGM 混音响度越界、project 缺独立人声轨与 p_real 越界', () => {
  const rMix = evaluateAudioRules({
    audio_profile: 'studio', policy: 'studio', silent: false, voice: true, bgm_present: true, voice_lufs: '-15.0',
    tracks: [{ index: 1, default: true, mix_lufs: '-22.0', true_peak: '-2.0', p_real: null }],
  });
  assertHasCode({ exitCode: 1, errors: rMix.errors }, 'AUDIO_MIX_LOUDNESS_OUT_OF_RANGE', 1);

  const rNoVoiceTrack = evaluateAudioRules({
    audio_profile: 'project', policy: 'project', silent: false, voice: true, bgm_present: true, has_voice_track: false,
    tracks: [{ index: 1, default: true, mix_lufs: '-14.6', true_peak: '-5.0', p_real: '0.95' }],
  });
  assertHasCode({ exitCode: 1, errors: rNoVoiceTrack.errors }, 'AUDIO_VOICE_TRACK_REQUIRED', 1);

  for (const badCase of [
    { audio_profile: 'project', policy: 'project', silent: false, voice: true, bgm_present: false, tracks: [{ index: 1, default: true, mix_lufs: '-15.0', true_peak: '-5.0', p_real: '0.899' }] },
    { audio_profile: 'project', policy: 'project', silent: false, voice: true, bgm_present: false, tracks: [{ index: 1, default: true, mix_lufs: '-15.0', true_peak: '-5.0', p_real: '1.01' }] },
    { audio_profile: 'studio', policy: 'studio', silent: false, voice: true, bgm_present: false, tracks: [{ index: 1, default: true, mix_lufs: '-15.0', true_peak: '-2.0', p_real: '0.95' }] },
  ]) {
    const rScore = evaluateAudioRules(badCase);
    assertHasCode({ exitCode: 1, errors: rScore.errors }, 'AUDIO_VOICE_SCORE_OUT_OF_RANGE', 1);
  }
});

test('QC-A15: ebur128 逐帧首行 -70.0 LUFS 防误抓回归', () => {
  const log = [
    '[Parsed_ebur128_0 @ 0x1] t: 0.1  M: -70.0 S: -70.0     I: -70.0 LUFS       LRA:   0.0 LU  FTPK: -inf dBFS  TPK: -inf dBFS',
    '[Parsed_ebur128_0 @ 0x1] t: 0.2  M: -15.4 S: -15.2     I: -15.3 LUFS       LRA:   0.8 LU  FTPK: -1.8 dBFS  TPK: -1.6 dBFS',
    '  Summary:',
    '    Integrated loudness:',
    '      I:         -15.1 LUFS',
    '      Threshold: -25.2 LUFS',
    '    Loudness range:',
    '      LRA:         1.4 LU',
    '    True peak:',
    '      Peak:       -1.5 dBFS',
  ].join('\n');
  const parsed = parseEbur128Summary(log);
  assert.ok(parsed);
  assert.equal(parsed.integrated_lufs, '-15.1');
  assert.equal(parsed.true_peak_dbtp, '-1.5');
  assert.equal(parsed.lra_lu, '1.4');
});

test('QC-A16: 缺音轨、整轨死静音、silent 声明冲突与双默认轨拦截', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca16-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // ① 非 --silent 无音轨
  const rNoAud = evaluateAudioRules({ audio_profile: 'studio', policy: 'studio', silent: false, voice: true, tracks: [] });
  assertHasCode({ exitCode: 1, errors: rNoAud.errors }, 'AUDIO_STREAM_MISSING', 1);

  // ② 死静音（有真 ffmpeg 时用真实 anullsrc MP4 实测）
  if (HAS_REAL_FFMPEG) {
    const deadMp4 = path.join(tmp, 'dead-silence.mp4');
    generateRealMp4(deadMp4, { width: 720, height: 1280, fps: 30, duration: 1.5, withAudio: true, silentAudio: true });
    const rDead = inspectVideo({ videoPath: deadMp4, outPath: path.join(tmp, 'r-dead.json') });
    assertHasCode(rDead, 'AUDIO_DEAD_SILENCE', 1);
  } else {
    const rDead = evaluateAudioRules({
      audio_profile: 'studio', policy: 'studio', silent: false, voice: true,
      tracks: [{ index: 1, default: true, mix_lufs: '-70.0', true_peak: '-inf', p_real: null }],
    });
    assertHasCode({ exitCode: 1, errors: rDead.errors }, 'AUDIO_DEAD_SILENCE', 1);
  }

  // ③ --silent 绑含口播台词的 manifest → AUDIO_SILENT_CONFLICT
  const mp4 = path.join(tmp, 'v.mp4');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());
  const manifestPath = path.join(tmp, 'm.json');
  fs.writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    audio_master: { duration_sec: 2.0, script_segments: [{ id: 'S1', start_s: 0, end_s: 2.0, text: '有口播内容' }] },
    segments: [],
  }));
  const rConflict = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r-conf.json'), manifestPath, silent: true,
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg',
    execFileSyncFn: makeFakeExecRunner({
      format: { duration: '2.0' },
      streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, r_frame_rate: '30/1', avg_frame_rate: '30/1', duration: '2.0', nb_frames: '60', disposition: { attached_pic: 0 } }],
    }),
  });
  assertHasCode(rConflict, 'AUDIO_SILENT_CONFLICT', 1);

  // ④ 双默认轨与零默认轨 → AUDIO_DEFAULT_TRACK_AMBIGUOUS
  for (const defs of [[true, true], [false, false]]) {
    const rAmb = evaluateAudioRules({
      audio_profile: 'studio', policy: 'studio', silent: false, voice: true,
      tracks: [
        { index: 1, default: defs[0], mix_lufs: '-15.0', true_peak: '-2.0', p_real: null },
        { index: 2, default: defs[1], mix_lufs: '-15.0', true_peak: '-2.0', p_real: null },
      ],
    });
    assertHasCode({ exitCode: 1, errors: rAmb.errors }, 'AUDIO_DEFAULT_TRACK_AMBIGUOUS', 1);
  }
});

test('QC-A17: 异常长静音断音与文件尾未闭合 silence_start 自动补齐', () => {
  const segs1 = parseSilencedetectLog('[silencedetect] silence_start: 1.0\n[silencedetect] silence_end: 4.0 | silence_duration: 3.0\n', 8.0);
  assert.equal(segs1.length, 1);
  assert.equal(segs1[0].closed_at_eof, false);
  const r1 = evaluateAudioRules({
    audio_profile: 'studio', policy: 'studio', silent: false, voice: true, duration_s: 8.0,
    silence_segments: segs1,
    tracks: [{ index: 1, default: true, mix_lufs: '-15.0', true_peak: '-2.0', p_real: null }],
  });
  assertHasCode({ exitCode: 1, errors: r1.errors }, 'AUDIO_ABNORMAL_SILENCE_GAP', 1);

  const segsEof = parseSilencedetectLog('[silencedetect] silence_start: 1.0\n', 4.2);
  assert.equal(segsEof.length, 1);
  assert.equal(segsEof[0].closed_at_eof, true);
  assert.equal(segsEof[0].duration_s, 3.2);
  const r2 = evaluateAudioRules({
    audio_profile: 'studio', policy: 'studio', silent: false, voice: true, duration_s: 4.2,
    silence_segments: segsEof,
    tracks: [{ index: 1, default: true, mix_lufs: '-15.0', true_peak: '-2.0', p_real: null }],
  });
  assertHasCode({ exitCode: 1, errors: r2.errors }, 'AUDIO_ABNORMAL_SILENCE_GAP', 1);
});

test('QC-A18: 有理数帧时钟(30000/1001)、首尾哨兵正例与切点越界/缺帧负例', () => {
  // ① 正例：head(0)、合并同帧内部切点(30)、tail(60)
  const okRes = deriveSeamBoundaries(60, [30000, 1001], [['seg', 30], ['audio_cue', 30]]);
  assert.equal(okRes.errors.length, 0);
  assert.equal(okRes.boundaries.length, 3);
  assert.deepEqual(okRes.boundaries[0].frames, [0, 1]);
  assert.deepEqual(okRes.boundaries[1].reasons, ['seg', 'audio_cue']);
  assert.deepEqual(okRes.boundaries[1].frames, [29, 30, 31]);
  assert.equal(okRes.boundaries[2].frame, 60);
  assert.deepEqual(okRes.boundaries[2].frames, [59]);
  assert.equal(verifyObservedSeamFrames(60, okRes.boundaries, [0, 1, 29, 30, 31, 59]).length, 0);

  // ② 内部切点越界 & 观测帧越界 → SEAM_FRAME_OUT_OF_RANGE
  const badCut = deriveSeamBoundaries(60, [30000, 1001], [['seg', 60]]);
  assertHasCode({ exitCode: 1, errors: badCut.errors }, 'SEAM_FRAME_OUT_OF_RANGE', 1);
  const badObsRange = verifyObservedSeamFrames(60, okRes.boundaries, [0, 1, 29, 30, 31, 59, 60]);
  assertHasCode({ exitCode: 1, errors: badObsRange }, 'SEAM_FRAME_OUT_OF_RANGE', 1);

  // ③ 漏观测帧与重复帧 → SEAM_FRAME_MISSING_OR_DUPLICATE
  const missObs = verifyObservedSeamFrames(60, okRes.boundaries, [0, 1, 30, 31, 59]);
  assertHasCode({ exitCode: 1, errors: missObs }, 'SEAM_FRAME_MISSING_OR_DUPLICATE', 1);
  const dupObs = verifyObservedSeamFrames(60, okRes.boundaries, [0, 1, 29, 30, 30, 31, 59]);
  assertHasCode({ exitCode: 1, errors: dupObs }, 'SEAM_FRAME_MISSING_OR_DUPLICATE', 1);
});

test('QC-A19: 单行字幕 5 类门禁（--subtitles 与 manifest.captions[]）且不误伤 script_segments', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca19-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'v.mp4');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());
  const validProbe = {
    format: { duration: '4.0' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, r_frame_rate: '30/1', avg_frame_rate: '30/1', duration: '4.0', nb_frames: '120', disposition: { attached_pic: 0 } },
      { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '4.0', disposition: { default: 1 } },
    ],
  };

  // ① 仅含 30 字 script_segments.text（未声明 captions）→ 不误伤
  const mOnlyScript = path.join(tmp, 'm-script.json');
  fs.writeFileSync(mOnlyScript, JSON.stringify({
    schemaVersion: 1, aspect_ratio: '9:16', fps: 30,
    audio_master: { duration_sec: 4.0, script_segments: [{ id: 'S1', start_s: 0, end_s: 4.0, text: '这是一整段超过三十个字的口播逐字稿原文，绝对不能被当作单行字幕报错。' }] },
    segments: [],
  }));
  const rOk = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r-ok.json'), manifestPath: mOnlyScript,
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg', execFileSyncFn: makeFakeExecRunner(validProbe),
  });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.report.checks.subtitles.skipped, true);

  // ② 5 类违规精确拦截
  assertHasCode({ exitCode: 1, errors: evaluateSubtitles({ cues: [{ start_s: 0, end_s: 1, text: '第一行\n第二行' }], aspectRatio: '9:16', durationS: 4 }) }, 'SUBTITLE_MULTILINE_FORBIDDEN', 1);
  assertHasCode({ exitCode: 1, errors: evaluateSubtitles({ cues: [{ start_s: 0, end_s: 1, text: '句尾不该留句号。' }], aspectRatio: '9:16', durationS: 4 }) }, 'SUBTITLE_TRAILING_PUNCTUATION', 1);
  assertHasCode({ exitCode: 1, errors: evaluateSubtitles({ cues: [{ start_s: 0, end_s: 1, text: '一二三四五六七八九十一二三四五六' }], aspectRatio: '9:16', durationS: 4 }) }, 'SUBTITLE_LINE_TOO_LONG', 1);
  assertHasCode({ exitCode: 1, errors: evaluateSubtitles({ cues: [{ start_s: 0, end_s: 1, text: 'auto-' }, { start_s: 1, end_s: 2, text: 'mation' }], aspectRatio: '9:16', durationS: 4 }) }, 'SUBTITLE_ORPHAN_OR_SPLIT_WORD', 1);
  assertHasCode({ exitCode: 1, errors: evaluateSubtitles({ cues: [{ start_s: 0, end_s: 2, text: '第一条正常字幕' }, { start_s: 1.5, end_s: 3, text: '时间重叠字幕' }], aspectRatio: '9:16', durationS: 4 }) }, 'SUBTITLE_TIMELINE_OVERLAP', 1);
  assertHasCode({ exitCode: 1, errors: evaluateSubtitles({ cues: [], aspectRatio: '9:16', durationS: 4, voiceDeclared: true }) }, 'SUBTITLE_TIMELINE_OVERLAP', 1);
});

test('QC-A20: native-chapters.json 0 秒起算与单调递增校验', () => {
  assertHasCode({ exitCode: 1, errors: evaluateChapters({ chapters: [{ start_s: 3, title: '开场白' }, { start_s: 10, title: '核心对比' }], durationS: 60 }) }, 'CHAPTERS_NOT_STARTING_AT_ZERO', 1);
  assertHasCode({ exitCode: 1, errors: evaluateChapters({ chapters: [{ start_s: 0, title: '单章不足' }], durationS: 60 }) }, 'CHAPTERS_NOT_STARTING_AT_ZERO', 1);
  assertHasCode({ exitCode: 1, errors: evaluateChapters({ chapters: [{ start_s: 0, title: '00:10 开场' }, { start_s: 10, title: '收尾' }], durationS: 60 }) }, 'CHAPTERS_TIMELINE_INVALID', 1);
  assertHasCode({ exitCode: 1, errors: evaluateChapters({ chapters: [{ start_s: 0, title: '开场' }, { start_s: 20, title: '中段' }, { start_s: 15, title: '逆序' }], durationS: 60 }) }, 'CHAPTERS_TIMELINE_INVALID', 1);
  assert.equal(evaluateChapters({ chapters: [{ start_s: 0, title: '开场痛点' }, { start_s: 15, title: '实测拆解' }, { start_s: 40, title: '结论建议' }], durationS: 60 }).length, 0);
});

test('QC-A21: CLI 参数错误、未知 Flag、损坏 JSON、重复键/NFC 撞键、孤立代理项与非有限数全部退 2', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca21-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const r1 = spawnSync(process.execPath, [VQC_SCRIPT, 'unknown-sub', '--json'], { encoding: 'utf8', windowsHide: true });
  assertHasCode({ exitCode: r1.status, ...JSON.parse(r1.stdout) }, 'BAD_INPUT', 2);

  const r2 = spawnSync(process.execPath, [VQC_SCRIPT, 'verify', '--report', 'x.json', '--unknown-flag', '--json'], { encoding: 'utf8', windowsHide: true });
  assertHasCode({ exitCode: r2.status, ...JSON.parse(r2.stdout) }, 'UNKNOWN_CLI_FLAG', 2);

  const badJsonPath = path.join(tmp, 'bad.json');
  fs.writeFileSync(badJsonPath, '{broken json', 'utf8');
  const r3 = spawnSync(process.execPath, [VQC_SCRIPT, 'check-rules', '--input', badJsonPath, '--json'], { encoding: 'utf8', windowsHide: true });
  assertHasCode({ exitCode: r3.status, ...JSON.parse(r3.stdout) }, 'INVALID_JSON', 2);

  // 同名键与 NFC 碰撞键
  for (const raw of ['{"a":1,"a":2}', '{"e\\u0301":1,"\\u00e9":2}']) {
    let err = null;
    try { parseJsonStrict(raw); } catch (e) { err = e; }
    assert.ok(err);
    assertHasCode({ code: err.code, exitCode: err.exitCode }, 'DUPLICATE_JSON_KEY', 2);
  }

  // 孤立代理项
  let surrErr = null;
  try { parseJsonStrict('{"k":"\\uD800"}'); } catch (e) { surrErr = e; }
  assert.ok(surrErr);
  assertHasCode({ code: surrErr.code, exitCode: surrErr.exitCode }, 'UNPAIRED_SURROGATE', 2);

  // 非有限数
  for (const badVal of [NaN, Infinity]) {
    let nfErr = null;
    try { canonicalJsonSha256FromPayload({ x: badVal }); } catch (e) { nfErr = e; }
    assert.ok(nfErr);
    assertHasCode({ code: nfErr.code, exitCode: nfErr.exitCode }, 'NON_FINITE_JSON_VALUE', 2);
  }
});

test('QC-A22: Unicode 17.0 全量 4,174 个默认可忽略码位与四填充符判空 + 原文保留', () => {
  let count = 0;
  for (const [lo, hi] of DEFAULT_IGNORABLE_RANGES) {
    for (let cp = lo; cp <= hi; cp++) {
      count += 1;
      const ch = String.fromCodePoint(cp);
      const rEmpty = validateReasonText(ch);
      assert.equal(rEmpty.ok, false);
      assert.equal(rEmpty.code, 'HUMAN_REASON_EMPTY');
      const rFiller = validateReasonText(`同${ch}意。`);
      assert.equal(rFiller.ok, false);
      assert.equal(rFiller.code, 'HUMAN_REASON_FILLER');
    }
  }
  assert.equal(count, 4174);
  recordCode('HUMAN_REASON_EMPTY');
  recordCode('HUMAN_REASON_FILLER');

  // 含组合音标/ZWJ/汉字变体的实质理由必须通过并保留原文
  const rawReason = '已核对 cafe\u0301 专名发音与画面\u200d衔接无误！';
  const okText = validateReasonText(rawReason);
  assert.equal(okText.ok, true);
  const okApproval = validateHumanApprovalInput({ reviewer: '创作者', reason: rawReason });
  assert.equal(okApproval.ok, true);
  assert.equal(okApproval.reason, rawReason);
});

test('QC-A23: 审片理由过短、敷衍词黑名单与机器审片人/同人复核拦截', () => {
  const rShort = validateHumanApprovalInput({ reviewer: '创作者', reason: '已看3' });
  assertHasCode(rShort, 'HUMAN_REASON_TOO_SHORT', 1);

  for (const filler of ['LGTM!', '没问题。', '通过']) {
    const rFill = validateHumanApprovalInput({ reviewer: '创作者', reason: filler });
    assertHasCode(rFill, 'HUMAN_REASON_FILLER', 1);
  }

  for (const badRev of ['dsbot', 'agent', 'AI']) {
    const rRev = validateHumanApprovalInput({ reviewer: badRev, reason: '已完整核对全片音画与字幕无误' });
    assertHasCode(rRev, 'HUMAN_REVIEWER_INVALID', 1);
  }

  const rSame = validateHumanApprovalInput({
    reviewer: '张编辑',
    author: '张编辑',
    requireDistinctReviewer: true,
    reason: '已完整核对全片音画与字幕无误',
  });
  assertHasCode(rSame, 'HUMAN_REVIEWER_INVALID', 1);
});

test('QC-A24: Windows 路径兼容与危险路径(ADS/保留设备名/尾点空格) + 跳过 ffmpeg.cmd', () => {
  // ① 正常 Windows 中文/空格路径通过
  assert.equal(validateSafeMediaPath('C:\\Users\\demo\\视频 项目\\final.mp4', { platform: 'win32' }), 'C:\\Users\\demo\\视频 项目\\final.mp4');

  // ②③④ ADS、保留设备名、尾点空格 → UNSAFE_MEDIA_PATH_FORMAT (exit 2)
  for (const badWin of ['C:\\work\\final.mp4:zone', 'C:\\work\\NUL.mp4', 'C:\\work\\COM1.json', 'C:\\work\\final.mp4.', 'C:\\work\\dir \\a.mp4']) {
    let err = null;
    try { validateSafeMediaPath(badWin, { platform: 'win32' }); } catch (e) { err = e; }
    assert.ok(err, `应拦截非法 Windows 路径：${badWin}`);
    assertHasCode({ code: err.code, exitCode: err.exitCode }, 'UNSAFE_MEDIA_PATH_FORMAT', 2);
  }

  // ⑤ win32 下跳过 ffmpeg.cmd，不执行
  let executedCmd = false;
  const resWin = resolveMediaBinary('ffmpeg', {
    explicitPath: 'C:\\tools\\ffmpeg.cmd',
    platform: 'win32',
    execFileSyncFn: () => { executedCmd = true; return 'ffmpeg version 7.0'; },
  });
  assert.equal(executedCmd, false);
  assertHasCode(resWin, 'FFMPEG_MISSING', 3);
});

test('QC-A25: 项目内软链与 draft-manifest 越界路径拦截（兼容 macOS /var）', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca25-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'proj');
  const { evPlan } = setupProjectToKeyframesApproved(projDir);
  const { reportPath, report } = buildValidReportJson(projDir, { manifestPath: evPlan });

  // ① 普通文件通过
  assert.equal(verifyQcReport({ reportPath, projectDir: projDir, manifestPath: evPlan }).ok, true);

  // ② final.mp4 为指向外部文件的软链 → QC_UNSAFE_SYMLINK_OR_FILE
  if (process.platform !== 'win32') {
    const outside = path.join(tmp, 'outside.mp4');
    fs.writeFileSync(outside, buildMinimalMp4Buffer());
    const symMp4 = path.join(projDir, 'sym.mp4');
    fs.symlinkSync(outside, symMp4);
    const rSym = inspectVideo({ videoPath: symMp4, outPath: path.join(projDir, 'r-sym.json'), projectDir: projDir });
    assertHasCode(rSym, 'QC_UNSAFE_SYMLINK_OR_FILE', 1);
  }

  // ③ draft-manifest.json 含 ../outside.json 与绝对路径 → QC_UNSAFE_SYMLINK_OR_FILE
  assert.equal(advanceProjectStage({ dir: projDir, to: 'render', evidence: reportPath }).ok, true);
  assert.equal(advanceProjectStage({ dir: projDir, to: 'audio_qa', evidence: reportPath }).ok, true);
  const projRec = JSON.parse(fs.readFileSync(path.join(projDir, PROJECT_RECORD_FILE), 'utf8'));
  const badDraft1 = path.join(projDir, 'draft-bad1.json');
  fs.writeFileSync(badDraft1, JSON.stringify({
    schemaVersion: 1,
    kind: 'director-cut-studio.draft-manifest',
    project_id: projRec.projectId,
    qc_report_path: '../outside.json',
    qc_report_sha256: sha256File(reportPath),
    qc_report_digest: report.report_digest,
    video_path: 'final.mp4',
    video_sha256: report.video.sha256,
    chapters_path: null,
    chapters_sha256: null,
    cover_path: null,
    cover_sha256: null,
  }, null, 2));
  const rDraftBad = advanceProjectStage({ dir: projDir, to: 'draft_ready', evidence: badDraft1 });
  assertHasCode(rDraftBad, 'QC_UNSAFE_SYMLINK_OR_FILE', 1);
});

test('QC-A26: project-ctl 后三阶段拦截非报告 JSON、未通过报告、scope 不足与分镜串单', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca26-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'proj');
  const { evPlan } = setupProjectToKeyframesApproved(projDir);

  // ① 非报告 JSON → QC_REPORT_REQUIRED
  const fakeEv = path.join(projDir, 'fake.json');
  fs.writeFileSync(fakeEv, '{"ok":true}\n', 'utf8');
  assertHasCode(advanceProjectStage({ dir: projDir, to: 'render', evidence: fakeEv }), 'QC_REPORT_REQUIRED', 1);

  // ② verdict: fail 报告 → QC_REPORT_NOT_PASSED
  const failRep = buildValidReportJson(projDir, { reportName: 'fail-qc.json', manifestPath: evPlan, verdict: 'fail', technicalPassed: false });
  assertHasCode(advanceProjectStage({ dir: projDir, to: 'render', evidence: failRep.reportPath }), 'QC_REPORT_NOT_PASSED', 1);

  // ③ scope: video 进 render 通过，但进 audio_qa 报 QC_SCOPE_INSUFFICIENT
  const vidOnlyRep = buildValidReportJson(projDir, { reportName: 'vid-qc.json', manifestPath: evPlan, scope: 'video' });
  assert.equal(advanceProjectStage({ dir: projDir, to: 'render', evidence: vidOnlyRep.reportPath }).ok, true);
  assertHasCode(advanceProjectStage({ dir: projDir, to: 'audio_qa', evidence: vidOnlyRep.reportPath }), 'QC_SCOPE_INSUFFICIENT', 1);

  // ④ 分镜串单（绑定另一份 manifest）→ QC_MANIFEST_BINDING_MISMATCH
  const otherManifest = path.join(projDir, 'other-storyboard.json');
  fs.writeFileSync(otherManifest, '{"schemaVersion":1,"other":true}\n', 'utf8');
  const mismatchRep = buildValidReportJson(projDir, { reportName: 'other-qc.json', manifestPath: otherManifest, scope: 'full' });
  assertHasCode(advanceProjectStage({ dir: projDir, to: 'audio_qa', evidence: mismatchRep.reportPath }), 'QC_MANIFEST_BINDING_MISMATCH', 1);
});

test('QC-A27: 成片换字节、报告篡改、伪造报告布尔值、draft-manifest 正例与上游证据漂移', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca27-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'proj');
  const { evPlan } = setupProjectToKeyframesApproved(projDir);
  const chaptersPath = path.join(projDir, 'native-chapters.json');
  fs.writeFileSync(chaptersPath, JSON.stringify([{ start_s: 0, title: '开场对比' }, { start_s: 2, title: '收束总结' }]), 'utf8');

  const { videoPath, reportPath, report } = buildValidReportJson(projDir, { manifestPath: evPlan, chaptersPath });
  assert.equal(advanceProjectStage({ dir: projDir, to: 'render', evidence: reportPath }).ok, true);
  assert.equal(advanceProjectStage({ dir: projDir, to: 'audio_qa', evidence: reportPath }).ok, true);

  // 合法 draft-manifest.json 正例
  const projRec = JSON.parse(fs.readFileSync(path.join(projDir, PROJECT_RECORD_FILE), 'utf8'));
  const draftManifestPath = path.join(projDir, 'draft-manifest.json');
  fs.writeFileSync(draftManifestPath, JSON.stringify({
    schemaVersion: 1,
    kind: 'director-cut-studio.draft-manifest',
    project_id: projRec.projectId,
    qc_report_path: 'video-qc-report.json',
    qc_report_sha256: sha256File(reportPath),
    qc_report_digest: report.report_digest,
    video_path: 'final.mp4',
    video_sha256: report.video.sha256,
    chapters_path: 'native-chapters.json',
    chapters_sha256: sha256File(chaptersPath),
    cover_path: null,
    cover_sha256: null,
  }, null, 2));
  const draftOk = advanceProjectStage({
    dir: projDir,
    to: 'draft_ready',
    evidence: draftManifestPath,
    humanApproved: true,
    reviewer: '创作者',
    note: '已完整审看成片、章节与听感确认无误',
  });
  assert.equal(draftOk.ok, true, JSON.stringify(draftOk));
  assert.equal(draftOk.delivery_ready, true);

  // ① 等长改写 final.mp4 1 字节并恢复 mtime → status 检出 QC_VIDEO_HASH_DRIFT & delivery_ready=false
  const origMp4 = fs.readFileSync(videoPath);
  const origStat = fs.statSync(videoPath);
  const mutMp4 = Buffer.from(origMp4);
  mutMp4[mutMp4.length - 1] ^= 0xff;
  fs.writeFileSync(videoPath, mutMp4);
  fs.utimesSync(videoPath, origStat.atime, origStat.mtime);
  const stDrift = getProjectStatus({ dir: projDir });
  assert.equal(stDrift.delivery_ready, false);
  assertHasCode({ exitCode: 1, integrity_errors: stDrift.integrity_errors }, 'QC_VIDEO_HASH_DRIFT', 1);
  fs.writeFileSync(videoPath, origMp4);

  // ② 手改报告 metrics 1 字符 → QC_REPORT_DIGEST_MISMATCH
  const tamperedRepPath = path.join(projDir, 'tampered-metrics.json');
  const repCopy = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  repCopy.metrics.duration_s = 5.01;
  fs.writeFileSync(tamperedRepPath, JSON.stringify(repCopy, null, 2));
  assertHasCode(verifyQcReport({ reportPath: tamperedRepPath, projectDir: projDir }), 'QC_REPORT_DIGEST_MISMATCH', 1);

  // ③ 手改报告 human_approved: true 并重算 digest → QC_REPORT_FORGED_APPROVAL
  const forgedRepPath = path.join(projDir, 'forged-approval.json');
  const repForge = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  repForge.human_approved = true;
  repForge.report_digest = canonicalJsonSha256FromPayload(repForge, ['report_digest']);
  fs.writeFileSync(forgedRepPath, JSON.stringify(repForge, null, 2));
  assertHasCode(verifyQcReport({ reportPath: forgedRepPath, projectDir: projDir }), 'QC_REPORT_FORGED_APPROVAL', 1);

  // ④ 篡改章节文件 1 字节 → status 检出 UPSTREAM_EVIDENCE_DRIFT
  const origCh = fs.readFileSync(chaptersPath, 'utf8');
  fs.writeFileSync(chaptersPath, origCh.replace('开场对比', '开场篡改'), 'utf8');
  const stUp = getProjectStatus({ dir: projDir });
  assert.equal(stUp.delivery_ready, false);
  assertHasCode({ exitCode: 1, integrity_errors: stUp.integrity_errors }, 'UPSTREAM_EVIDENCE_DRIFT', 1);
});

test('QC-A28: 上游重提证据或改风格触发 generation 递增与精准级联清零', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca28-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'proj');
  const { evPlan } = setupProjectToKeyframesApproved(projDir);
  const { reportPath } = buildValidReportJson(projDir, { manifestPath: evPlan });
  assert.equal(advanceProjectStage({ dir: projDir, to: 'render', evidence: reportPath }).ok, true);
  assert.equal(advanceProjectStage({ dir: projDir, to: 'audio_qa', evidence: reportPath }).ok, true);
  const dr = advanceProjectStage({
    dir: projDir, to: 'draft_ready', evidence: reportPath,
    humanApproved: true, reviewer: '创作者', note: '已完整审看初版成片与听感无误',
  });
  assert.equal(dr.ok, true);
  assert.equal(dr.delivery_ready, true);
  assert.equal(dr.generation, 1);

  // ① 重提 render 证据 → generation 1->2，audio_qa/draft_ready 清零，未变动上游 keyframes 保留有效
  const rep2 = buildValidReportJson(projDir, { videoName: 'final-v2.mp4', reportName: 'qc-v2.json', manifestPath: evPlan });
  const rReRender = advanceProjectStage({ dir: projDir, to: 'render', evidence: rep2.reportPath });
  assert.equal(rReRender.ok, true);
  assert.equal(rReRender.generation, 2);
  assert.equal(rReRender.stage, 'render');
  assert.equal(rReRender.delivery_ready, false);
  assert.equal(rReRender.keyframes_human_approved, true);
  assert.equal(rReRender.stages.audio_qa.technical_passed, false);
  assert.equal(rReRender.stages.draft_ready.technical_passed, false);
  assert.equal(rReRender.stages.draft_ready.human_approved, false);

  // ② plan 后换皮肤 → generation 2->3，plan..draft_ready 全清零并回退至 breakdown
  const rLock = lockProjectStyle({ dir: projDir, skinId: 'obsidian-terminal', reason: '切换暗色皮肤重新出片' });
  assert.equal(rLock.ok, true);
  assert.equal(rLock.generation, 3);
  assert.equal(rLock.stage, 'breakdown');
  assert.equal(rLock.stages.plan.technical_passed, false);
  assert.equal(rLock.stages.keyframes.human_approved, false);
  assert.equal(rLock.stages.render.technical_passed, false);
});

test('QC-A29: 11 项 approval_binding 防伪造拦截（4 种篡改与串单变体）', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca29-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projA = path.join(tmp, 'projA');
  const { evPlan: planA } = setupProjectToKeyframesApproved(projA, { title: '项目A' });
  const repA = buildValidReportJson(projA, { manifestPath: planA });
  assert.equal(advanceProjectStage({ dir: projA, to: 'render', evidence: repA.reportPath }).ok, true);
  assert.equal(advanceProjectStage({ dir: projA, to: 'audio_qa', evidence: repA.reportPath }).ok, true);
  assert.equal(advanceProjectStage({ dir: projA, to: 'draft_ready', evidence: repA.reportPath }).ok, true);

  const recPathA = path.join(projA, PROJECT_RECORD_FILE);
  const origRecA = JSON.parse(fs.readFileSync(recPathA, 'utf8'));

  // 变体 ①：手改 human_approved: true（无 binding）
  const v1 = structuredClone(origRecA);
  v1.stages.draft_ready.human_approved = true;
  v1.stages.draft_ready.approval_binding = null;
  fs.writeFileSync(recPathA, JSON.stringify(v1, null, 2));
  const st1 = getProjectStatus({ dir: projA });
  assert.equal(st1.delivery_ready, false);
  assertHasCode({ exitCode: 1, integrity_errors: st1.integrity_errors }, 'TAMPERED_HUMAN_APPROVAL', 1);

  // 变体 ②：拷贝另一项目 projB 的合法 draft_ready binding
  const projB = path.join(tmp, 'projB');
  const { evPlan: planB } = setupProjectToKeyframesApproved(projB, { title: '项目B' });
  const repB = buildValidReportJson(projB, { manifestPath: planB });
  assert.equal(advanceProjectStage({ dir: projB, to: 'render', evidence: repB.reportPath }).ok, true);
  assert.equal(advanceProjectStage({ dir: projB, to: 'audio_qa', evidence: repB.reportPath }).ok, true);
  assert.equal(advanceProjectStage({ dir: projB, to: 'draft_ready', evidence: repB.reportPath, humanApproved: true, reviewer: '创作者', note: '已完整审看项目B成片无误' }).ok, true);
  const recB = JSON.parse(fs.readFileSync(path.join(projB, PROJECT_RECORD_FILE), 'utf8'));

  const v2 = structuredClone(origRecA);
  v2.stages.draft_ready.human_approved = true;
  v2.stages.draft_ready.reviewer = recB.stages.draft_ready.reviewer;
  v2.stages.draft_ready.note = recB.stages.draft_ready.note;
  v2.stages.draft_ready.approval_binding = recB.stages.draft_ready.approval_binding;
  fs.writeFileSync(recPathA, JSON.stringify(v2, null, 2));
  const st2 = getProjectStatus({ dir: projA });
  assert.equal(st2.delivery_ready, false);
  assertHasCode({ exitCode: 1, integrity_errors: st2.integrity_errors }, 'TAMPERED_HUMAN_APPROVAL', 1);

  // 变体 ③：将本项目 keyframes 的合法 binding 复制到 draft_ready
  const v3 = structuredClone(origRecA);
  v3.stages.draft_ready.human_approved = true;
  v3.stages.draft_ready.reviewer = v3.stages.keyframes.reviewer;
  v3.stages.draft_ready.note = v3.stages.keyframes.note;
  v3.stages.draft_ready.approval_binding = v3.stages.keyframes.approval_binding;
  fs.writeFileSync(recPathA, JSON.stringify(v3, null, 2));
  const st3 = getProjectStatus({ dir: projA });
  assert.equal(st3.delivery_ready, false);
  assertHasCode({ exitCode: 1, integrity_errors: st3.integrity_errors }, 'TAMPERED_HUMAN_APPROVAL', 1);

  // 变体 ④：先正规批准，再手改 stages.draft_ready.reviewer 与 binding 不符
  fs.writeFileSync(recPathA, JSON.stringify(origRecA, null, 2));
  assert.equal(advanceProjectStage({ dir: projA, to: 'draft_ready', humanApproved: true, reviewer: '创作者', note: '已完整审看项目A成片无误' }).ok, true);
  const v4 = JSON.parse(fs.readFileSync(recPathA, 'utf8'));
  v4.stages.draft_ready.reviewer = '冒充审片人';
  fs.writeFileSync(recPathA, JSON.stringify(v4, null, 2));
  const st4 = getProjectStatus({ dir: projA });
  assert.equal(st4.delivery_ready, false);
  assertHasCode({ exitCode: 1, integrity_errors: st4.integrity_errors }, 'TAMPERED_HUMAN_APPROVAL', 1);
});

test('QC-A30: 存量 v0.5 记录向后兼容回归（未签字平滑升级 / 已签字报 LEGACY_UNSIGNED_APPROVAL 不诬陷篡改）', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca30-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // ① 纯 v0.5 未签字旧记录 → status 退 0 (integrity_ok=true) & 首次 advance 平滑升为 qc_policy_version: 2
  const p1 = path.join(tmp, 'legacy-clean');
  fs.mkdirSync(p1, { recursive: true });
  const evBreakdown = path.join(p1, 'breakdown.json');
  fs.writeFileSync(evBreakdown, '{"ok":true}\n', 'utf8');
  const legacyCleanRec = {
    schemaVersion: 1,
    projectId: 'legacy-clean-01',
    title: 'v0.5 旧项目',
    tier: 'express',
    engine: 'hyperframes',
    aspectRatio: '9:16',
    stage: 'brief',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    style: { structureId: '', skinId: '', lockedAt: null, history: [] },
    express_direct_auth: { authorized: false, script_locked: false, authorized_by: '', user_instruction: '', script_evidence: null, authorized_at: null },
    stages: {
      brief: { technical_passed: true, human_approved: false, evidence: null, updatedAt: '2026-12-20T00:00:00.000Z', reviewer: '', note: '' },
      breakdown: { technical_passed: false, human_approved: false, evidence: null, updatedAt: null, reviewer: '', note: '' },
      plan: { technical_passed: false, human_approved: false, evidence: null, updatedAt: null, reviewer: '', note: '' },
      keyframes: { technical_passed: false, human_approved: false, evidence: null, updatedAt: null, reviewer: '', note: '' },
      render: { technical_passed: false, human_approved: false, evidence: null, updatedAt: null, reviewer: '', note: '' },
      audio_qa: { technical_passed: false, human_approved: false, evidence: null, updatedAt: null, reviewer: '', note: '' },
      draft_ready: { technical_passed: false, human_approved: false, evidence: null, updatedAt: null, reviewer: '', note: '' },
    },
  };
  const rec1Path = path.join(p1, PROJECT_RECORD_FILE);
  fs.writeFileSync(rec1Path, JSON.stringify(legacyCleanRec, null, 2));
  const st1 = getProjectStatus({ dir: p1 });
  assert.equal(st1.ok, true);
  assert.equal(st1.legacy_unsigned, false);
  assert.equal(st1.integrity_ok, true);
  const adv1 = advanceProjectStage({ dir: p1, to: 'breakdown', evidence: evBreakdown });
  assert.equal(adv1.ok, true);
  const upgradedRec = JSON.parse(fs.readFileSync(rec1Path, 'utf8'));
  assert.equal(upgradedRec.qc_policy_version, 2);
  assert.equal(upgradedRec.generation, 1);

  // ② 纯 v0.5 已签字无 binding 的旧记录 → status 报 LEGACY_UNSIGNED_APPROVAL（绝不误报 TAMPERED_HUMAN_APPROVAL，不改原盘）
  const p2 = path.join(tmp, 'legacy-signed');
  const { evPlan, evKf } = setupProjectToKeyframesApproved(p2, { title: 'v0.5 已签字旧项目' });
  const rec2Path = path.join(p2, PROJECT_RECORD_FILE);
  const rec2Raw = JSON.parse(fs.readFileSync(rec2Path, 'utf8'));
  delete rec2Raw.qc_policy_version;
  delete rec2Raw.generation;
  for (const s of Object.values(rec2Raw.stages)) {
    delete s.evidence_generation;
    delete s.approval_binding;
  }
  const beforeStr = JSON.stringify(rec2Raw, null, 2);
  fs.writeFileSync(rec2Path, beforeStr, 'utf8');

  const cliSt = spawnSync(process.execPath, [CTL_SCRIPT, 'status', '--dir', p2, '--json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(cliSt.status, 0);
  const st2 = JSON.parse(cliSt.stdout);
  assert.equal(st2.legacy_unsigned, true);
  assert.equal(st2.integrity_ok, false);
  assert.equal(st2.delivery_ready, false);
  assertHasCode({ exitCode: 1, integrity_errors: st2.integrity_errors }, 'LEGACY_UNSIGNED_APPROVAL', 1);
  assert.ok(!st2.integrity_errors.some((e) => e.code === 'TAMPERED_HUMAN_APPROVAL'), '绝不能将 v0.5 存量已签字误判为 TAMPERED_HUMAN_APPROVAL');
  assert.equal(fs.readFileSync(rec2Path, 'utf8'), beforeStr, 'status 只读查询不得改写原文件');

  // 未补签直接 advance --to render 报 LEGACY_UNSIGNED_APPROVAL (exit 1)
  const { reportPath } = buildValidReportJson(p2, { manifestPath: evPlan });
  const blkRender = advanceProjectStage({ dir: p2, to: 'render', evidence: reportPath });
  assertHasCode(blkRender, 'LEGACY_UNSIGNED_APPROVAL', 1);

  // 原地补签一次 keyframes 后升级为 qc_policy_version: 2 并正常推进 render
  const resign = advanceProjectStage({
    dir: p2, to: 'keyframes', humanApproved: true, reviewer: '创作者', note: '补签升级至 v0.6 关键帧指纹锁确认无误',
  });
  assert.equal(resign.ok, true);
  assert.equal(resign.qc_policy_version, 2);
  const renderAfterResign = advanceProjectStage({ dir: p2, to: 'render', evidence: reportPath });
  assert.equal(renderAfterResign.ok, true);
  assert.equal(renderAfterResign.stage, 'render');
  assert.ok(evKf);
});

test('QC-R2-P1-1: 存量 v0.5 已签字记录执行无变更 lock-style 与 authorize-direct 均不得误升 v0.6 或报 TAMPERED_HUMAN_APPROVAL', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qcr2-p1-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const makeLegacySignedProject = (subName) => {
    const dir = path.join(tmp, subName);
    setupProjectToKeyframesApproved(dir, { title: `v0.5 历史项目 ${subName}`, tier: 'express' });
    const recPath = path.join(dir, PROJECT_RECORD_FILE);
    const raw = JSON.parse(fs.readFileSync(recPath, 'utf8'));
    delete raw.qc_policy_version;
    delete raw.generation;
    for (const s of Object.values(raw.stages)) {
      delete s.evidence_generation;
      delete s.approval_binding;
    }
    const snapshot = JSON.stringify(raw, null, 2);
    fs.writeFileSync(recPath, snapshot, 'utf8');
    return { dir, recPath, snapshot };
  };

  // ① 无变更 lock-style（engine 未变）→ 拒升返 LEGACY_UNSIGNED_APPROVAL（零写盘），随后 status 绝不报 TAMPERED_HUMAN_APPROVAL
  const pLock = makeLegacySignedProject('lock-noop');
  const lockRes = lockProjectStyle({ dir: pLock.dir, engine: 'hyperframes', reason: '无实质变更' });
  assertHasCode(lockRes, 'LEGACY_UNSIGNED_APPROVAL', 1);
  assert.equal(fs.readFileSync(pLock.recPath, 'utf8'), pLock.snapshot, '无变更 lock-style 不得把 v0.5 存量已签字记录写成 v0.6');
  const stLock = getProjectStatus({ dir: pLock.dir });
  assert.equal(stLock.legacy_unsigned, true);
  assert.equal(stLock.delivery_ready, false);
  assertHasCode({ exitCode: 1, integrity_errors: stLock.integrity_errors }, 'LEGACY_UNSIGNED_APPROVAL', 1);
  assert.ok(!stLock.integrity_errors.some((e) => e.code === 'TAMPERED_HUMAN_APPROVAL'));

  // ② authorize-direct → 拒升返 LEGACY_UNSIGNED_APPROVAL（零写盘），随后 status 绝不报 TAMPERED_HUMAN_APPROVAL
  const pAuth = makeLegacySignedProject('auth-direct');
  const authRes = authorizeDirectRender({
    dir: pAuth.dir,
    scriptLocked: true,
    directNote: '文稿已锁，用户明确要求直接出片',
    authorizedBy: '创作者',
  });
  assertHasCode(authRes, 'LEGACY_UNSIGNED_APPROVAL', 1);
  assert.equal(fs.readFileSync(pAuth.recPath, 'utf8'), pAuth.snapshot, 'authorize-direct 不得把 v0.5 存量已签字记录写成 v0.6');
  const stAuth = getProjectStatus({ dir: pAuth.dir });
  assert.equal(stAuth.legacy_unsigned, true);
  assert.equal(stAuth.delivery_ready, false);
  assertHasCode({ exitCode: 1, integrity_errors: stAuth.integrity_errors }, 'LEGACY_UNSIGNED_APPROVAL', 1);
  assert.ok(!stAuth.integrity_errors.some((e) => e.code === 'TAMPERED_HUMAN_APPROVAL'));

  // ③ 实质换肤 lock-style（curIdx>=2 && changed）会级联清零 plan..draft_ready（含旧 keyframes 签字），可安全升至 v0.6 且零篡改告警
  const pSwap = makeLegacySignedProject('lock-swap');
  const swapRes = lockProjectStyle({ dir: pSwap.dir, skinId: 'obsidian-terminal', reason: '更换皮肤重跑分镜' });
  assert.equal(swapRes.ok, true);
  assert.equal(swapRes.qc_policy_version, 2);
  assert.equal(swapRes.stage, 'breakdown');
  assert.equal(swapRes.integrity_ok, true);
  assert.equal(swapRes.legacy_unsigned, false);
  assert.deepEqual(swapRes.integrity_errors, []);
});

test('QC-R2-P2-1: validateQcReportSchema 全层级 additionalProperties:false 与类型严格校验', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qcr2-p21-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { report } = buildValidReportJson(tmp);
  assert.equal(validateQcReportSchema(report).ok, true);

  const mutators = [
    ['streams.video 多余子键', (r) => { r.streams.video.evilExtra = { x: 1 }; }],
    ['streams.audio 缺必填子键', (r) => { delete r.streams.audio.sample_rate; }],
    ['streams.video_count 非整数', (r) => { r.streams.video_count = 'notnum'; }],
    ['metrics.audio 多余子键', (r) => { r.metrics.audio.extra = 1; }],
    ['metrics.black_segments 缺字段', (r) => { r.metrics.black_segments.push({ start_s: 0 }); }],
    ['seams.boundaries 多余子键', (r) => { r.seams.boundaries[0].extra = true; }],
    ['extracted_frames 缺必填子键', (r) => { r.extracted_frames.push({ id: 'only-id' }); }],
    ['warnings 元素多余子键', (r) => { r.warnings.push({ code: 'W', message: 'm', extra: 1 }); }],
    ['observations 元素多余子键', (r) => { r.observations.push({ kind: 'k', detail: {}, extra: 1 }); }],
  ];
  for (const [label, fn] of mutators) {
    const mutated = structuredClone(report);
    fn(mutated);
    mutated.report_digest = canonicalJsonSha256FromPayload(mutated, ['report_digest']);
    const vRes = validateQcReportSchema(mutated);
    assert.equal(vRes.ok, false, `应当拒绝：${label}`);
    assert.equal(vRes.code, 'QC_REPORT_REQUIRED', `${label} 应返回 QC_REPORT_REQUIRED，实际 ${vRes.code}`);
  }
});

test('QC-R2-P2-2: evaluateChapters 按剥离不可见字符后的净长度校验 2–24 字', () => {
  for (const badTitle of ['开\u200b', '开\u200b\u200c\u200d', '\u200b\u3164', '开！', '一'.repeat(25)]) {
    const errs = evaluateChapters({
      chapters: [{ start_s: 0, title: badTitle }, { start_s: 10, title: '结尾总结' }],
      durationS: 60,
    });
    assertHasCode({ exitCode: 1, errors: errs }, 'CHAPTERS_TIMELINE_INVALID', 1);
  }
  const okErrs = evaluateChapters({
    chapters: [{ start_s: 0, title: '开\u200b场' }, { start_s: 10, title: '实测对比结论' }],
    durationS: 60,
  });
  assert.deepEqual(okErrs, []);
});

function buildOfficialBilingualIrExample() {
  return {
    schemaVersion: 1,
    kind: 'director-cut-studio.bilingual-captions',
    mode: 'bilingual',
    aspect_ratio: '9:16',
    canvas: { width: 1080, height: 1920, fps_rational: [30, 1] },
    spoken_track: {
      language: 'zh',
      source_mode: 'asr_word_aligned',
      task: 'transcribe',
      translate_to_en: false,
      baseline_cues_sha256: 'c1725fc1d1b7ce9b84bba686b13f6ad92460156f45fbca48fd1cf998276d8212',
      cues: [
        {
          id: 'sc_001_a',
          parent_id: 'sc_001',
          start_s: 0.12,
          end_s: 1.86,
          text: '先核对预览关键帧无误',
          lang: 'zh',
        },
        {
          id: 'sc_001_b',
          parent_id: 'sc_001',
          start_s: 1.86,
          end_s: 3.42,
          text: '再点击 Export 导出成片',
          lang: 'mixed',
        },
      ],
      words: [
        { w: '先', start_s: 0.12, end_s: 0.28, probability: 0.98 },
        { w: 'Export', start_s: 2.34, end_s: 2.78, probability: 0.99 },
      ],
    },
    translation_track: {
      enabled: true,
      target_language: 'en',
      source_mode: 'external_translation',
      affects_spoken_clock: false,
      cues: [
        {
          id: 'tc_001',
          ref_cue_ids: ['sc_001_a', 'sc_001_b'],
          start_s: 0.12,
          end_s: 3.42,
          text: 'Verify keyframes, then click Export',
          lang: 'en',
        },
      ],
    },
    layout: {
      track_order: 'zh_top_en_bottom',
      wrap_style: 2,
      scaled_border_and_shadow: true,
      drawn_progress_bar: false,
      native_chapters_only: true,
      play_res_x: 1080,
      play_res_y: 1920,
      margin_l: 80,
      margin_r: 80,
      spoken_margin_v: 296,
      translation_margin_v: 236,
      spoken_font_size: 54,
      translation_font_size: 30,
    },
    diagnostics: {
      rebalanced_orphan_count: 0,
      stripped_trailing_punct_count: 2,
      spoken_clock_drift_ms: 0,
      overflow_cues: [],
    },
  };
}

function makePortrait4sProbe() {
  return {
    format: { duration: '4.0' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920, r_frame_rate: '30/1', avg_frame_rate: '30/1', duration: '4.0', nb_frames: '120', disposition: { attached_pic: 0 } },
      { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '4.0', disposition: { default: 1 } },
    ],
  };
}

function makeLandscape4sProbe() {
  return {
    format: { duration: '4.0' },
    streams: [
      { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', avg_frame_rate: '30/1', duration: '4.0', nb_frames: '120', disposition: { attached_pic: 0 } },
      { index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '4.0', disposition: { default: 1 } },
    ],
  };
}

test('QC-A31: §2.1 官方双轨 IR（含 parent_id 与 ref_cue_ids）、1对1 ref_cue_id、双 Style ASS、双行 .bilingual.srt 正例 vs 折行与重叠负例', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca31-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'v.mp4');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());
  const runner = makeFakeExecRunner(makePortrait4sProbe());

  // ① 直接加载 §2.1 官方示例 IR -> 退 0
  const officialPath = path.join(tmp, 'official.ir.json');
  fs.writeFileSync(officialPath, JSON.stringify(buildOfficialBilingualIrExample(), null, 2));
  const r1 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r1.json'),
    subtitlesPath: officialPath, subtitleMode: 'bilingual', aspectRatio: '9:16',
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg', execFileSyncFn: runner,
  });
  assert.equal(r1.ok, true, `官方示例 IR 应通过：${JSON.stringify(r1.errors)}`);
  assert.equal(r1.exitCode, 0);
  assert.equal(r1.report.subtitles.mode, 'bilingual');
  assert.equal(r1.report.subtitles.spoken_clock_drift_ms, 0);
  assert.equal(r1.report.subtitles.spoken_cue_count, 2);
  assert.equal(r1.report.subtitles.translation_cue_count, 1);
  assert.equal(Object.keys(r1.report.subtitles).length, 8);

  // ② 1 对 1 ref_cue_id（无 parent_id）正例
  const singleRefIr = buildOfficialBilingualIrExample();
  singleRefIr.spoken_track.cues = [{ id: 'sc_001', start_s: 0.12, end_s: 1.86, text: '先核对预览关键帧无误', lang: 'zh' }];
  singleRefIr.spoken_track.words = [{ w: '先', start_s: 0.12, end_s: 0.28, probability: 0.98 }];
  singleRefIr.spoken_track.baseline_cues_sha256 = computeSpokenClockDigest(singleRefIr.spoken_track.cues);
  singleRefIr.translation_track.cues = [{ id: 'tc_001', ref_cue_id: 'sc_001', start_s: 0.12, end_s: 1.86, text: 'Verify preview keyframes first', lang: 'en' }];
  const singleRefPath = path.join(tmp, 'single-ref.ir.json');
  fs.writeFileSync(singleRefPath, JSON.stringify(singleRefIr, null, 2));
  const r2 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r2.json'),
    subtitlesPath: singleRefPath, aspectRatio: '9:16',
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg', execFileSyncFn: runner,
  });
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));

  // ③ 双 Style .ass 正例
  const assPath = path.join(tmp, 'bi.ass');
  fs.writeFileSync(assPath, [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1080',
    'PlayResY: 1920',
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: ZH_BI,Hiragino Sans GB,54,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,2,80,80,296,1',
    'Style: EN_BI,Helvetica Neue,30,&H00E0E0E0,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,2,80,80,236,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:00.12,0:00:01.86,ZH_BI,,0,0,0,,先核对预览关键帧无误',
    'Dialogue: 0,0:00:00.12,0:00:01.86,EN_BI,,0,0,0,,Verify preview keyframes first',
  ].join('\n'));
  const r3 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r3.json'),
    subtitlesPath: assPath, aspectRatio: '9:16',
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg', execFileSyncFn: runner,
  });
  assert.equal(r3.ok, true, JSON.stringify(r3.errors));
  assert.equal(r3.report.subtitles.mode, 'bilingual');

  // ④ 双行 .bilingual.srt 正例
  const biSrtPath = path.join(tmp, 'demo.bilingual.srt');
  fs.writeFileSync(biSrtPath, [
    '1',
    '00:00:00,120 --> 00:00:01,860',
    '先核对预览关键帧无误',
    'Verify preview keyframes first',
    '',
  ].join('\n'));
  const r4 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r4.json'),
    subtitlesPath: biSrtPath, aspectRatio: '9:16',
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg', execFileSyncFn: runner,
  });
  assert.equal(r4.ok, true, JSON.stringify(r4.errors));
  assert.equal(r4.report.subtitles.mode, 'bilingual');

  // ⑤ 折行负例：单轨 \n、ASS \N、单语双行 SRT、双语 3 行 SRT、双语同语种两行 SRT
  const irNewline = buildOfficialBilingualIrExample();
  irNewline.spoken_track.cues[0].text = '先核对预览\n关键帧无误';
  const eIrNl = evaluateSubtitleDocument({ parsedDoc: irNewline, aspectRatio: '9:16', durationS: 4.0 });
  assertHasCode({ exitCode: 1, errors: eIrNl.errors }, 'SUBTITLE_MULTILINE_FORBIDDEN', 1);

  const assSlashN = path.join(tmp, 'bad-slashn.ass');
  fs.writeFileSync(assSlashN, fs.readFileSync(assPath, 'utf8').replace('先核对预览关键帧无误', '先核对\\N关键帧无误'));
  const eAssNl = evaluateSubtitleDocument({ parsedDoc: parseSubtitleDocument(assSlashN), aspectRatio: '9:16', durationS: 4.0 });
  assertHasCode({ exitCode: 1, errors: eAssNl.errors }, 'SUBTITLE_MULTILINE_FORBIDDEN', 1);

  const singleTwoLineSrt = path.join(tmp, 'single-two.srt');
  fs.writeFileSync(singleTwoLineSrt, '1\n00:00:00,100 --> 00:00:01,500\n第一行字幕\n第二行字幕\n');
  const eSingle2 = evaluateSubtitleDocument({ parsedDoc: parseSubtitleDocument(singleTwoLineSrt), subtitleMode: 'zh-single', aspectRatio: '9:16', durationS: 4.0 });
  assertHasCode({ exitCode: 1, errors: eSingle2.errors }, 'SUBTITLE_MULTILINE_FORBIDDEN', 1);

  const biThreeLineSrt = path.join(tmp, 'bad3.bilingual.srt');
  fs.writeFileSync(biThreeLineSrt, '1\n00:00:00,100 --> 00:00:01,500\n第一行中文\nSecond English\nThird extra line\n');
  const eBi3 = evaluateSubtitleDocument({ parsedDoc: parseSubtitleDocument(biThreeLineSrt), aspectRatio: '9:16', durationS: 4.0 });
  assertHasCode({ exitCode: 1, errors: eBi3.errors }, 'SUBTITLE_MULTILINE_FORBIDDEN', 1);

  const biSameLangSrt = path.join(tmp, 'samelang.bilingual.srt');
  fs.writeFileSync(biSameLangSrt, '1\n00:00:00,100 --> 00:00:01,500\n中文第一行\n中文第二行\n');
  const eBiSame = evaluateSubtitleDocument({ parsedDoc: parseSubtitleDocument(biSameLangSrt), aspectRatio: '9:16', durationS: 4.0 });
  assertHasCode({ exitCode: 1, errors: eBiSame.errors }, 'SUBTITLE_MULTILINE_FORBIDDEN', 1);

  // ⑥ 同轨重叠负例 -> SUBTITLE_TIMELINE_OVERLAP
  const irOverlap = buildOfficialBilingualIrExample();
  irOverlap.spoken_track.cues[1].start_s = 1.5;
  irOverlap.spoken_track.baseline_cues_sha256 = computeSpokenClockDigest(irOverlap.spoken_track.cues);
  const eOv = evaluateSubtitleDocument({ parsedDoc: irOverlap, aspectRatio: '9:16', durationS: 4.0 });
  assertHasCode({ exitCode: 1, errors: eOv.errors }, 'SUBTITLE_TIMELINE_OVERLAP', 1);
});

test('QC-A32: 单轨 v0.6.0 硬限（14/20 零宽限）vs 双语（15/22 顶层 warnings 宽限）vs 英文（36/44）精确边界', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca32-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'v.mp4');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());
  const portRunner = makeFakeExecRunner(makePortrait4sProbe());
  const landRunner = makeFakeExecRunner(makeLandscape4sProbe());

  // ① 单轨 zh-single / evaluateSubtitles：9:16 14 过 / 15 拒；16:9 20 过 / 21 拒
  assert.equal(evaluateSubtitles({ cues: [{ start_s: 0, end_s: 1, text: '一'.repeat(14) }], aspectRatio: '9:16', durationS: 4 }).length, 0);
  assertHasCode({ exitCode: 1, errors: evaluateSubtitles({ cues: [{ start_s: 0, end_s: 1, text: '一'.repeat(15) }], aspectRatio: '9:16', durationS: 4 }) }, 'SUBTITLE_LINE_TOO_LONG', 1);
  assert.equal(evaluateSubtitles({ cues: [{ start_s: 0, end_s: 1, text: '一'.repeat(20) }], aspectRatio: '16:9', durationS: 4 }).length, 0);
  assertHasCode({ exitCode: 1, errors: evaluateSubtitles({ cues: [{ start_s: 0, end_s: 1, text: '一'.repeat(21) }], aspectRatio: '16:9', durationS: 4 }) }, 'SUBTITLE_LINE_TOO_LONG', 1);

  const single15Path = path.join(tmp, 'single-15.srt');
  fs.writeFileSync(single15Path, `1\n00:00:00,100 --> 00:00:01,500\n${'一'.repeat(15)}\n`);
  const rS15 = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r-s15.json'),
    subtitlesPath: single15Path, subtitleMode: 'zh-single', aspectRatio: '9:16',
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg', execFileSyncFn: portRunner,
  });
  assertHasCode(rS15, 'SUBTITLE_LINE_TOO_LONG', 1);
  assert.equal(rS15.report.warnings.length, 0);

  // ② 双语模式：9:16 14 过无告警 / 15 过带顶层 SUBTITLE_LINE_NEAR_LIMIT / 16 拒
  const makeBiIr = (aspect, zhText, enText) => {
    const ir = buildOfficialBilingualIrExample();
    ir.aspect_ratio = aspect;
    if (aspect === '16:9') {
      ir.canvas = { width: 1920, height: 1080, fps_rational: [30, 1] };
      ir.layout.play_res_x = 1920;
      ir.layout.play_res_y = 1080;
      ir.layout.margin_l = 64;
      ir.layout.margin_r = 64;
      ir.layout.spoken_margin_v = 102;
      ir.layout.translation_margin_v = 50;
    }
    ir.spoken_track.cues = [{ id: 'sc_001', start_s: 0.12, end_s: 2.0, text: zhText, lang: 'zh' }];
    delete ir.spoken_track.words;
    ir.spoken_track.baseline_cues_sha256 = computeSpokenClockDigest(ir.spoken_track.cues);
    ir.translation_track.cues = [{ id: 'tc_001', ref_cue_id: 'sc_001', start_s: 0.12, end_s: 2.0, text: enText, lang: 'en' }];
    return ir;
  };

  for (const [len, expectOk, expectWarn] of [[14, true, false], [15, true, true], [16, false, false]]) {
    const p = path.join(tmp, `bi-916-${len}.json`);
    fs.writeFileSync(p, JSON.stringify(makeBiIr('9:16', '一'.repeat(len), 'Short English line')));
    const r = inspectVideo({
      videoPath: mp4, outPath: path.join(tmp, `r-916-${len}.json`),
      subtitlesPath: p, aspectRatio: '9:16',
      ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg', execFileSyncFn: portRunner,
    });
    assert.equal(r.ok, expectOk);
    assert.equal(Object.keys(r.report.subtitles).length, 8);
    if (expectWarn) {
      assertHasWarning(r, 'SUBTITLE_LINE_NEAR_LIMIT');
    } else if (expectOk) {
      assert.deepEqual(r.report.warnings, []);
    } else {
      assertHasCode(r, 'SUBTITLE_LINE_TOO_LONG', 1);
    }
  }

  for (const [len, expectOk, expectWarn] of [[20, true, false], [22, true, true], [23, false, false]]) {
    const p = path.join(tmp, `bi-169-${len}.json`);
    fs.writeFileSync(p, JSON.stringify(makeBiIr('16:9', '一'.repeat(len), 'Short English line')));
    const r = inspectVideo({
      videoPath: mp4, outPath: path.join(tmp, `r-169-${len}.json`),
      subtitlesPath: p, aspectRatio: '16:9',
      ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg', execFileSyncFn: landRunner,
    });
    assert.equal(r.ok, expectOk);
    if (expectWarn) {
      assertHasWarning(r, 'SUBTITLE_LINE_NEAR_LIMIT');
    } else if (expectOk) {
      assert.deepEqual(r.report.warnings, []);
    } else {
      assertHasCode(r, 'SUBTITLE_LINE_TOO_LONG', 1);
    }
  }

  // ③ 纯英文上限：9:16 36 vs 37；16:9 44 vs 45
  const en36 = 'Verify every frame before you export';
  assert.equal(en36.length, 36);
  const en37 = en36 + 's';
  assert.equal(evaluateSubtitleDocument({ parsedDoc: makeBiIr('9:16', '短中文测试', en36), aspectRatio: '9:16', durationS: 4 }).errors.length, 0);
  assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: makeBiIr('9:16', '短中文测试', en37), aspectRatio: '9:16', durationS: 4 }).errors }, 'SUBTITLE_LINE_TOO_LONG', 1);

  const en44 = 'Verify every single keyframe before shipping';
  assert.equal(en44.length, 44);
  const en45 = en44 + 's';
  assert.equal(evaluateSubtitleDocument({ parsedDoc: makeBiIr('16:9', '短中文测试', en44), aspectRatio: '16:9', durationS: 4 }).errors.length, 0);
  assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: makeBiIr('16:9', '短中文测试', en45), aspectRatio: '16:9', durationS: 4 }).errors }, 'SUBTITLE_LINE_TOO_LONG', 1);
});

test('QC-A33: 中英孤字、英文跨条劈词与双轨尾标点拦截', () => {
  // ① 中文 1 字孤行 "了"
  const irOrphanZh = buildOfficialBilingualIrExample();
  irOrphanZh.spoken_track.cues[0].text = '了';
  assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: irOrphanZh, aspectRatio: '9:16', durationS: 4 }).errors }, 'SUBTITLE_ORPHAN_OR_SPLIT_WORD', 1);

  // ② 英文孤立残片 "b" / "'s"
  for (const frag of ['b', "'s"]) {
    const irFrag = buildOfficialBilingualIrExample();
    irFrag.translation_track.cues[0].text = frag;
    assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: irFrag, aspectRatio: '9:16', durationS: 4 }).errors }, 'SUBTITLE_ORPHAN_OR_SPLIT_WORD', 1);
  }

  // ③ 英文跨条连字符劈词 "Ex-" + "port"
  const irSplit = buildOfficialBilingualIrExample();
  irSplit.translation_track.cues = [
    { id: 'tc_001', ref_cue_id: 'sc_001_a', start_s: 0.12, end_s: 1.86, text: 'Click Ex-', lang: 'en' },
    { id: 'tc_002', ref_cue_id: 'sc_001_b', start_s: 1.86, end_s: 3.42, text: 'port now', lang: 'en' },
  ];
  assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: irSplit, aspectRatio: '9:16', durationS: 4 }).errors }, 'SUBTITLE_ORPHAN_OR_SPLIT_WORD', 1);

  // ④ 主轨无标点但译轨末尾残留句点 "click Export."
  const irPunct = buildOfficialBilingualIrExample();
  irPunct.translation_track.cues[0].text = 'Verify keyframes, then click Export.';
  assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: irPunct, aspectRatio: '9:16', durationS: 4 }).errors }, 'SUBTITLE_TRAILING_PUNCTUATION', 1);
});

test('QC-A34: { cues } 固定摘要向量、ref_cue_id/ref_cue_ids 互斥冲突与 --spoken-baseline 同构比对/错传段级拦截', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca34-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mp4 = path.join(tmp, 'v.mp4');
  fs.writeFileSync(mp4, buildMinimalMp4Buffer());
  const runner = makeFakeExecRunner(makePortrait4sProbe());

  // ① 验证 §2.1 官方示例固定 SHA-256 向量 + 同构单轨 spoken.ir.json 作 --spoken-baseline 退 0
  const official = buildOfficialBilingualIrExample();
  assert.equal(
    computeSpokenClockDigest(official.spoken_track.cues),
    'c1725fc1d1b7ce9b84bba686b13f6ad92460156f45fbca48fd1cf998276d8212',
  );
  const spokenBaselineIr = structuredClone(official);
  spokenBaselineIr.mode = 'zh-single';
  spokenBaselineIr.translation_track = { enabled: false, target_language: null, source_mode: 'none', affects_spoken_clock: false, cues: [] };
  spokenBaselineIr.layout.track_order = 'single';
  spokenBaselineIr.layout.translation_margin_v = null;
  spokenBaselineIr.layout.translation_font_size = null;

  const biPath = path.join(tmp, 'bilingual.ir.json');
  const basePath = path.join(tmp, 'spoken.ir.json');
  fs.writeFileSync(biPath, JSON.stringify(official, null, 2));
  fs.writeFileSync(basePath, JSON.stringify(spokenBaselineIr, null, 2));
  const rOk = inspectVideo({
    videoPath: mp4, outPath: path.join(tmp, 'r-ok.json'),
    subtitlesPath: biPath, subtitleMode: 'bilingual', spokenBaselinePath: basePath, aspectRatio: '9:16',
    ffprobeBin: '/mock/ffprobe', ffmpegBin: '/mock/ffmpeg', execFileSyncFn: runner,
  });
  assert.equal(rOk.ok, true, JSON.stringify(rOk.errors));
  assert.equal(rOk.report.subtitles.spoken_clock_drift_ms, 0);

  // ② 时钟隔离违例 -> SUBTITLE_CLOCK_ISOLATION_VIOLATION
  const isoCases = [
    ['同时写 ref_cue_id 与 ref_cue_ids', (d) => { d.translation_track.cues[0].ref_cue_id = 'sc_001_a'; }],
    ['两字段均缺', (d) => { delete d.translation_track.cues[0].ref_cue_ids; }],
    ['ref_cue_ids 仅 1 项', (d) => { d.translation_track.cues[0].ref_cue_ids = ['sc_001_a']; }],
    ['affects_spoken_clock: true', (d) => { d.translation_track.affects_spoken_clock = true; }],
    ['task: translate', (d) => { d.spoken_track.task = 'translate'; }],
    ['原声重复 id', (d) => { d.spoken_track.cues[1].id = 'sc_001_a'; d.spoken_track.baseline_cues_sha256 = computeSpokenClockDigest(d.spoken_track.cues); d.translation_track.cues[0] = { id: 'tc_001', ref_cue_id: 'sc_001_a', start_s: 0.12, end_s: 1.86, text: 'Verify first', lang: 'en' }; }],
  ];
  for (const [label, mutate] of isoCases) {
    const doc = buildOfficialBilingualIrExample();
    mutate(doc);
    const res = evaluateSubtitleDocument({ parsedDoc: doc, aspectRatio: '9:16', durationS: 4.0 });
    assertHasCode({ exitCode: 1, errors: res.errors }, 'SUBTITLE_CLOCK_ISOLATION_VIOLATION', 1);
    assert.ok(label);
  }

  // ③ 漂移与同构失配 -> SUBTITLE_SPOKEN_CLOCK_DRIFT
  // 3a. 误传未拆句单段 asr.json（1 条 seg_0001 对 2 条 sc_001_a/_b）
  const unsplitAsr = { segments: [{ id: 'seg_0001', start: 0.12, end: 3.42, text: '原句整段' }] };
  assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: official, aspectRatio: '9:16', durationS: 4.0, spokenBaseline: unsplitAsr }).errors }, 'SUBTITLE_SPOKEN_CLOCK_DRIFT', 1);

  // 3b. baseline 缺显式 id
  const noIdBase = [{ start_s: 0.12, end_s: 1.86 }, { start_s: 1.86, end_s: 3.42 }];
  assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: official, aspectRatio: '9:16', durationS: 4.0, spokenBaseline: noIdBase }).errors }, 'SUBTITLE_SPOKEN_CLOCK_DRIFT', 1);

  // 3c. +1ms 与 +20ms 偏移
  for (const delta of [0.001, 0.020]) {
    const driftedBase = structuredClone(spokenBaselineIr);
    driftedBase.spoken_track.cues[1].end_s = Number((3.42 + delta).toFixed(3));
    assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: official, aspectRatio: '9:16', durationS: 4.0, spokenBaseline: driftedBase }).errors }, 'SUBTITLE_SPOKEN_CLOCK_DRIFT', 1);
  }

  // 3d. baseline_cues_sha256 篡改
  const tamperedDigest = buildOfficialBilingualIrExample();
  tamperedDigest.spoken_track.baseline_cues_sha256 = '0'.repeat(64);
  assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: tamperedDigest, aspectRatio: '9:16', durationS: 4.0 }).errors }, 'SUBTITLE_SPOKEN_CLOCK_DRIFT', 1);

  // 3e. 译文越出参考窗 +50ms
  const transOverflowWin = buildOfficialBilingualIrExample();
  transOverflowWin.translation_track.cues[0].end_s = 3.47;
  assertHasCode({ exitCode: 1, errors: evaluateSubtitleDocument({ parsedDoc: transOverflowWin, aspectRatio: '9:16', durationS: 4.0 }).errors }, 'SUBTITLE_SPOKEN_CLOCK_DRIFT', 1);

  // ④ 传统无 ID 字幕（.srt）配无 id baseline：自动补 SUB1..SUBN 0ms 通过 / +1ms 拒 / 重复显式 id 报隔离违例
  const tradSrt = path.join(tmp, 'trad.srt');
  fs.writeFileSync(tradSrt, '1\n00:00:00,120 --> 00:00:01,860\n先核对预览关键帧无误\n');
  const rTradOk = evaluateSubtitleDocument({
    parsedDoc: parseSubtitleDocument(tradSrt),
    aspectRatio: '9:16',
    durationS: 4.0,
    spokenBaseline: [{ start_s: 0.12, end_s: 1.86 }],
  });
  assert.deepEqual(rTradOk.errors, []);
  assert.equal(rTradOk.summary.spoken_clock_drift_ms, 0);
  const rTradDrift = evaluateSubtitleDocument({
    parsedDoc: parseSubtitleDocument(tradSrt),
    aspectRatio: '9:16',
    durationS: 4.0,
    spokenBaseline: [{ start_s: 0.12, end_s: 1.861 }],
  });
  assertHasCode({ exitCode: 1, errors: rTradDrift.errors }, 'SUBTITLE_SPOKEN_CLOCK_DRIFT', 1);
  const rTradDup = evaluateSubtitleDocument({
    parsedDoc: parseSubtitleDocument(tradSrt),
    aspectRatio: '9:16',
    durationS: 4.0,
    spokenBaseline: [{ id: 'DUP', start_s: 0.12, end_s: 1.0 }, { id: 'DUP', start_s: 1.0, end_s: 1.86 }],
  });
  assertHasCode({ exitCode: 1, errors: rTradDup.errors }, 'SUBTITLE_CLOCK_ISOLATION_VIOLATION', 1);
});

test('QC-A35: 安全区边距/WrapStyle:2（复用 SUBTITLE_OUT_OF_SAFE_ZONE 单码不双报）+ 全层级多余键/枚举/words[] 门禁', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca35-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // ① 安全区违例：逐条验证唯一精确报 SUBTITLE_OUT_OF_SAFE_ZONE（errors.length === 1）
  const badAss = path.join(tmp, 'wrap0.ass');
  fs.writeFileSync(badAss, [
    '[Script Info]', 'WrapStyle: 0', 'PlayResX: 1080', 'PlayResY: 1920',
    '[V4+ Styles]', 'Format: Name, Fontname, Fontsize, MarginL, MarginR, MarginV',
    'Style: ZH,Hiragino Sans GB,54,80,80,296',
    '[Events]', 'Format: Start, End, Style, Text',
    'Dialogue: 0:00:00.12,0:00:01.86,ZH,先核对预览关键帧无误',
  ].join('\n'));
  const rAssWrap = evaluateSubtitleDocument({ parsedDoc: parseSubtitleDocument(badAss), aspectRatio: '9:16', durationS: 4.0 });
  assert.equal(rAssWrap.errors.length, 1);
  assertHasCode({ exitCode: 1, errors: rAssWrap.errors }, 'SUBTITLE_OUT_OF_SAFE_ZONE', 1);

  const safeZoneMutators = [
    ['9:16 MarginL 40 < 80', '9:16', (d) => { d.layout.margin_l = 40; }],
    ['9:16 双语轨距 20 < 48', '9:16', (d) => { d.layout.spoken_margin_v = 256; d.layout.translation_margin_v = 236; }],
    ['16:9 MarginV 20 < 44', '16:9', (d) => {
      d.aspect_ratio = '16:9';
      d.canvas = { width: 1920, height: 1080, fps_rational: [30, 1] };
      d.layout.play_res_x = 1920; d.layout.play_res_y = 1080;
      d.layout.margin_l = 64; d.layout.margin_r = 64;
      d.layout.spoken_margin_v = 102; d.layout.translation_margin_v = 20;
    }],
    ['drawn_progress_bar: true', '9:16', (d) => { d.layout.drawn_progress_bar = true; }],
    ['双语字号比 1.08 < 1.25', '9:16', (d) => { d.layout.spoken_font_size = 40; d.layout.translation_font_size = 37; }],
  ];
  for (const [label, ar, fn] of safeZoneMutators) {
    const doc = buildOfficialBilingualIrExample();
    fn(doc);
    const res = evaluateSubtitleDocument({ parsedDoc: doc, aspectRatio: ar, durationS: 4.0 });
    assert.equal(res.errors.length, 1, `${label} 应仅报 1 条 SUBTITLE_OUT_OF_SAFE_ZONE，实际=${JSON.stringify(res.errors)}`);
    assertHasCode({ exitCode: 1, errors: res.errors }, 'SUBTITLE_OUT_OF_SAFE_ZONE', 1);
  }

  // ② 全层级多余键、非法枚举、words[] 负值/逆序/越界、模式失配与 overflow_cues 非空 -> SUBTITLE_SCHEMA_OR_MODE_INVALID
  const schemaMutators = [
    ['子对象多余键 layout.evil', (d) => { d.layout.evil = 1; }],
    ['spoken_track.cues[0] 多余键', (d) => { d.spoken_track.cues[0].extra = 'x'; }],
    ['非法 mode 枚举', (d) => { d.mode = 'trilingual'; }],
    ['非法 language 枚举', (d) => { d.spoken_track.language = 'jp'; }],
    ['words[] 负时间戳', (d) => { d.spoken_track.words = [{ w: '先', start_s: -0.1, end_s: 0.2 }]; }],
    ['words[] end_s < start_s', (d) => { d.spoken_track.words = [{ w: '先', start_s: 0.5, end_s: 0.4 }]; }],
    ['words[] 相邻逆序', (d) => { d.spoken_track.words = [{ w: '先', start_s: 1.0, end_s: 1.2 }, { w: '后', start_s: 0.8, end_s: 1.1 }]; }],
    ['words[] 越出片长', (d) => { d.spoken_track.words = [{ w: '先', start_s: 0.12, end_s: 4.5 }]; }],
    ['bilingual 关译轨', (d) => { d.translation_track.enabled = false; }],
    ['diagnostics.overflow_cues 非空', (d) => { d.diagnostics.overflow_cues = [{ cue_id: 'tc_001', track: 'translation', char_len: 52, limit: 36, text: 'too long' }]; }],
  ];
  for (const [label, fn] of schemaMutators) {
    const doc = buildOfficialBilingualIrExample();
    fn(doc);
    const res = evaluateSubtitleDocument({ parsedDoc: doc, aspectRatio: '9:16', durationS: 4.0 });
    assertHasCode({ exitCode: 1, errors: res.errors }, 'SUBTITLE_SCHEMA_OR_MODE_INVALID', 1);
    assert.ok(label);
  }
});

test('QC-A36: v0.6.0 存量 2 键与 v0.7.0 8 键 report.subtitles 兼容复核 + 导出 INSPECT_ALLOWED_FLAGS.size===34 核验', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-qca36-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // ① v0.6.0 2 键报告 -> verifyQcReport + project-ctl 全部通过
  const pV06 = path.join(tmp, 'proj-v06');
  const { evPlan: plan06 } = setupProjectToKeyframesApproved(pV06, { title: 'v0.6.0 存量报告项目' });
  const { reportPath: rep06Path, report: rep06 } = buildValidReportJson(pV06, { manifestPath: plan06 });
  assert.equal(Object.keys(rep06.subtitles).length, 2);
  assert.equal(verifyQcReport({ reportPath: rep06Path, manifestPath: plan06, projectDir: pV06 }).ok, true);
  assert.equal(advanceProjectStage({ dir: pV06, to: 'render', evidence: rep06Path }).ok, true);
  assert.equal(getProjectStatus({ dir: pV06 }).integrity_ok, true);

  // ② v0.7.0 8 键报告 -> verifyQcReport + project-ctl 全部通过
  const pV07 = path.join(tmp, 'proj-v07');
  const { evPlan: plan07 } = setupProjectToKeyframesApproved(pV07, { title: 'v0.7.0 双语报告项目' });
  const { reportPath: rep07Path, report: rep07 } = buildValidReportJson(pV07, { manifestPath: plan07 });
  rep07.subtitles = {
    checked: true,
    mode: 'bilingual',
    cue_count: 3,
    spoken_cue_count: 2,
    translation_cue_count: 1,
    affects_spoken_clock: false,
    spoken_clock_drift_ms: 0,
    overflow_cue_count: 0,
  };
  rep07.report_digest = canonicalJsonSha256FromPayload(rep07, ['report_digest']);
  fs.writeFileSync(rep07Path, JSON.stringify(rep07, null, 2));
  assert.equal(Object.keys(rep07.subtitles).length, 8);
  assert.equal(verifyQcReport({ reportPath: rep07Path, manifestPath: plan07, projectDir: pV07 }).ok, true);
  assert.equal(advanceProjectStage({ dir: pV07, to: 'render', evidence: rep07Path }).ok, true);
  assert.equal(getProjectStatus({ dir: pV07 }).integrity_ok, true);

  // ③ 导出的 INSPECT_ALLOWED_FLAGS.size === 34 且 CLI 全量接受 32 旧 flag + 2 新 flag、拒绝未知 flag
  assert.equal(INSPECT_ALLOWED_FLAGS.size, 34);
  assert.ok(INSPECT_ALLOWED_FLAGS.has('subtitle-mode'));
  assert.ok(INSPECT_ALLOWED_FLAGS.has('spoken-baseline'));

  const boolSet = new Set(['bgm-present', 'silent', 'no-voice', 'require-faststart', 'strict-cfr', 'allow-degraded', 'json', 'help', 'h']);
  const allFlagArgs = [];
  for (const f of INSPECT_ALLOWED_FLAGS) {
    if (f === 'help' || f === 'h') continue;
    if (boolSet.has(f)) {
      allFlagArgs.push(`--${f}`);
    } else if (f === 'subtitle-mode') {
      allFlagArgs.push('--subtitle-mode', 'bilingual');
    } else if (f === 'scope') {
      allFlagArgs.push('--scope', 'full');
    } else if (f === 'audio-profile') {
      allFlagArgs.push('--audio-profile', 'studio');
    } else if (f === 'aspect-ratio') {
      allFlagArgs.push('--aspect-ratio', '9:16');
    } else if (['max-frames', 'max-bytes', 'min-short-edge', 'timeout-ms'].includes(f)) {
      allFlagArgs.push(`--${f}`, '100');
    } else if (['black-min-sec', 'silence-min-sec', 'max-silence-gap-sec', 'max-av-drift-sec', 'max-manifest-drift-sec'].includes(f)) {
      allFlagArgs.push(`--${f}`, '0.5');
    } else if (f === 'silence-noise-db') {
      allFlagArgs.push('--silence-noise-db', '-38');
    } else {
      allFlagArgs.push(`--${f}`, path.join(tmp, `nonexistent-${f}.tmp`));
    }
  }
  const cliAll34 = spawnSync(process.execPath, [VQC_SCRIPT, 'inspect', ...allFlagArgs], { encoding: 'utf8', windowsHide: true });
  const parsedAll34 = JSON.parse(cliAll34.stdout);
  assert.notEqual(parsedAll34.code, 'UNKNOWN_CLI_FLAG', `34 个白名单 flag 不得被判 UNKNOWN_CLI_FLAG：${cliAll34.stdout}`);

  const cliUnknown = spawnSync(process.execPath, [VQC_SCRIPT, 'inspect', '--video', 'a.mp4', '--out', 'o.json', '--subtitle-mode', 'bilingual', '--spoken-baseline', 'b.json', '--bogus-flag', '--json'], { encoding: 'utf8', windowsHide: true });
  assertHasCode({ exitCode: cliUnknown.status, ...JSON.parse(cliUnknown.stdout) }, 'UNKNOWN_CLI_FLAG', 2);

  const cliBadMode = spawnSync(process.execPath, [VQC_SCRIPT, 'inspect', '--video', 'a.mp4', '--out', 'o.json', '--subtitle-mode', 'invalid-mode', '--json'], { encoding: 'utf8', windowsHide: true });
  assertHasCode({ exitCode: cliBadMode.status, ...JSON.parse(cliBadMode.stdout) }, 'BAD_INPUT', 2);
});

test('QC-META: §3.5 + v0.7.0 全部 69 个错误码 100% 逐码实测断言覆盖核验', () => {
  const missing = ALL_69_ERROR_CODES.filter((c) => !HIT_CODES.has(c));
  assert.equal(ALL_69_ERROR_CODES.length, 69);
  assert.ok(!ALL_69_ERROR_CODES.includes('SUBTITLE_LINE_NEAR_LIMIT'), '非阻断告警 SUBTITLE_LINE_NEAR_LIMIT 不得进入 ALL_69_ERROR_CODES');
  assert.ok(!HIT_CODES.has('SUBTITLE_LINE_NEAR_LIMIT'), '非阻断告警 SUBTITLE_LINE_NEAR_LIMIT 不得进入 HIT_CODES');
  assert.deepEqual(missing, [], `以下错误码未被显式断言覆盖：${missing.join(', ')}`);
});
