import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PROJECT_RECORD_FILE,
  advanceProjectStage,
  authorizeDirectRender,
  getProjectStatus,
  initProject,
  lockProjectStyle,
  verifyProjectBoundary,
} from '../scripts/project-ctl.mjs';
import { planKeyframes } from '../scripts/keyframe-manifest.mjs';
import { sha256File } from '../scripts/lib/fs-safe.mjs';
import { canonicalJsonSha256FromPayload } from '../scripts/lib/video-qc/canonical.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'project-ctl.mjs');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

function buildMinimalFaststartMp4Buffer() {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftypisom', 4, 'ascii');
  ftyp.writeUInt32BE(512, 12);
  ftyp.write('isommp41', 16, 'ascii');
  const moov = Buffer.alloc(16);
  moov.writeUInt32BE(16, 0);
  moov.write('moov', 4, 'ascii');
  const mdat = Buffer.alloc(16);
  mdat.writeUInt32BE(16, 0);
  mdat.write('mdat', 4, 'ascii');
  return Buffer.concat([ftyp, moov, mdat]);
}

function writeValidMp4AndQcReportFixture(projDir, manifestPath, opts = {}) {
  const videoName = opts.videoName || 'final.mp4';
  const reportName = opts.reportName || 'video-qc-report.json';
  const scope = opts.scope || 'full';
  const faststart = opts.faststart !== undefined ? opts.faststart : true;
  const videoPath = path.join(projDir, videoName);
  fs.writeFileSync(videoPath, buildMinimalFaststartMp4Buffer());
  const videoSha = sha256File(videoPath);
  const videoSize = fs.statSync(videoPath).size;
  const manifestSha = manifestPath ? sha256File(manifestPath) : null;
  const manifestRel = manifestPath ? path.relative(projDir, manifestPath).replace(/\\/g, '/') : null;

  const base = {
    schemaVersion: 1,
    kind: 'director-cut-studio.video-qc-report',
    generated_at: '2026-12-25T04:00:00.000Z',
    mode: 'full_ffmpeg',
    scope,
    audio_profile: 'studio',
    tool_versions: { node: process.version, ffprobe: 'ffprobe-test', ffmpeg: 'ffmpeg-test' },
    video: { path: videoName, size_bytes: videoSize, sha256: videoSha },
    container: {
      format: 'isobmff',
      top_boxes: faststart ? ['ftyp', 'moov', 'mdat'] : ['ftyp', 'mdat', 'moov'],
      faststart,
      moov_offset: faststart ? 24 : 40,
      mdat_offset: faststart ? 40 : 24,
    },
    bindings: {
      manifest_path: manifestRel,
      manifest_sha256: manifestSha,
      voice_track_path: null,
      voice_track_sha256: null,
      subtitles_path: null,
      subtitles_sha256: null,
      chapters_path: null,
      chapters_sha256: null,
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
      audio: { integrated_lufs: '-15.2', true_peak_dbtp: '-2.5', lra_lu: '2.0', voice_lufs: null, silence_segments: [] },
    },
    seams: {
      total_frames: 150,
      cut_count: 0,
      boundaries: [
        { frame: 0, reasons: ['head'], frames: [0, 1], sample_48k: 0 },
        { frame: 150, reasons: ['tail'], frames: [149], sample_48k: 240000 },
      ],
    },
    extracted_frames: [],
    subtitles: { checked: false, cue_count: 0 },
    chapters: { checked: false, chapter_count: 0, starts_at_zero: null },
    checks: {
      container: { passed: true, skipped: false },
      video: { passed: true, skipped: false },
      audio: { passed: true, skipped: false },
      av_sync: { passed: true, skipped: false },
      subtitles: { passed: true, skipped: true },
      chapters: { passed: true, skipped: true },
    },
    verdict: 'pass',
    technical_passed: true,
    human_approved: false,
    delivery_ready: false,
    auto_publish_allowed: false,
    unverified: ['creator_full_watch_and_listen'],
    errors: [],
    warnings: [],
    observations: [],
  };
  const report = { ...base, report_digest: canonicalJsonSha256FromPayload(base) };
  const reportPath = path.join(projDir, reportName);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  return { videoPath, reportPath, report };
}

function writeValidLegacyPlanAndKf(projDir) {
  const evPlan = path.join(projDir, 'storyboard.json');
  const evKf = path.join(projDir, 'kf.json');
  const kfImgDir = path.join(projDir, 'keyframes');
  fs.mkdirSync(kfImgDir, { recursive: true });
  const kfPng = path.join(kfImgDir, 'SEG01-mid.png');
  fs.writeFileSync(kfPng, TINY_PNG);
  const imgSha = sha256File(kfPng);

  const manifest = {
    schemaVersion: 1,
    project_id: 'legacy-proj',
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
          {
            id: 'metric-ledger-roll',
            name: '账单滚数差额卡',
            source: 'builtin-catalog',
            license: 'MIT',
            decision: 'selected',
            reason: '同步呈现两列耗时数字滚动落定与差额倍率',
          },
          {
            id: 'dual-state-compare',
            name: '双态并排对比板',
            source: 'builtin-catalog',
            license: 'MIT',
            decision: 'rejected',
            reason: '偏向定性对比，对单句数字滚动冲击较弱',
          },
          {
            id: 'verdict-pill-banner',
            name: '结论胶囊条',
            source: 'builtin-catalog',
            license: 'MIT',
            decision: 'rejected',
            reason: '只适合收口结论，无法展开账单差额过程',
          },
        ],
        keyframe: { path: 'keyframes/SEG01-mid.png', sha256: imgSha, human_reviewed: false },
      },
    ],
  };
  fs.writeFileSync(evPlan, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const planned = planKeyframes({ manifestPath: evPlan, outPath: evKf, includeSeams: false });
  assert.equal(planned.ok, true);
  return { evPlan, evKf };
}

test('project-ctl: 诚实状态机完整推进链 + technical_passed/human_approved 分离 + 禁止 published', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-proj-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'ep01');

  const initRes = initProject({
    dir: projDir,
    title: '60秒知识口播试点',
    tier: 'express',
    engine: 'hyperframes',
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.stage, 'brief');
  assert.equal(initRes.delivery_ready, false);
  assert.equal(initRes.auto_publish_allowed, false);
  assert.ok(fs.existsSync(path.join(projDir, PROJECT_RECORD_FILE)));

  // 禁止跳级（brief -> plan 必须被拒）
  const skipRes = advanceProjectStage({ dir: projDir, to: 'plan' });
  assert.equal(skipRes.ok, false);
  assert.equal(skipRes.exitCode, 1);
  assert.equal(skipRes.code, 'STAGE_ORDER_VIOLATION');

  // 严禁自动推进 published
  const pubRes = advanceProjectStage({ dir: projDir, to: 'published' });
  assert.equal(pubRes.ok, false);
  assert.equal(pubRes.exitCode, 1);
  assert.equal(pubRes.code, 'AUTO_PUBLISH_FORBIDDEN');

  // 创建各阶段证据文件并依序推进
  const evBreakdown = path.join(projDir, 'breakdown.json');
  fs.writeFileSync(evBreakdown, '{"ok":true}\n', 'utf8');
  const { evPlan, evKf } = writeValidLegacyPlanAndKf(projDir);
  const { reportPath: evQcReport } = writeValidMp4AndQcReportFixture(projDir, evPlan);
  const evRender = evQcReport;
  const evAudio = evQcReport;
  const evDraft = evQcReport;

  assert.equal(advanceProjectStage({ dir: projDir, to: 'breakdown', evidence: evBreakdown }).ok, true);

  // 未显式 lock-style 前直接进 plan 必须被硬拦
  const planNoStyle = advanceProjectStage({ dir: projDir, to: 'plan', evidence: evPlan });
  assert.equal(planNoStyle.ok, false);
  assert.equal(planNoStyle.code, 'STYLE_LOCK_REQUIRED');

  // 显式风格锁定与修订历史
  const lock1 = lockProjectStyle({ dir: projDir, structureId: 'conflict-ledger-60s', skinId: 'warm-editorial' });
  assert.equal(lock1.style.structureId, 'conflict-ledger-60s');
  const lock2 = lockProjectStyle({ dir: projDir, skinId: 'obsidian-terminal', reason: '切换暗色终端风格' });
  assert.equal(lock2.style.skinId, 'obsidian-terminal');
  assert.equal(lock2.style.history.length, 1);

  // plan 缺 evidence 应被拒
  const planNoEv = advanceProjectStage({ dir: projDir, to: 'plan' });
  assert.equal(planNoEv.ok, false);
  assert.equal(planNoEv.code, 'EVIDENCE_REQUIRED');

  assert.equal(advanceProjectStage({ dir: projDir, to: 'plan', evidence: evPlan }).ok, true);

  // keyframes 仅技术通过、未人工批准
  const kfTech = advanceProjectStage({ dir: projDir, to: 'keyframes', evidence: evKf });
  assert.equal(kfTech.ok, true);
  assert.equal(kfTech.technical_passed, true);
  assert.equal(kfTech.human_approved, false);

  // 未经关键帧人工确认直接进 render 应被硬拦
  const renderBlocked = advanceProjectStage({ dir: projDir, to: 'render', evidence: evRender });
  assert.equal(renderBlocked.ok, false);
  assert.equal(renderBlocked.code, 'KEYFRAMES_HUMAN_APPROVAL_REQUIRED');

  // 补充关键帧人工确认后再推进
  const kfApproved = advanceProjectStage({
    dir: projDir,
    to: 'keyframes',
    humanApproved: true,
    reviewer: '创作者',
    note: '已逐张审图无裁切',
  });
  assert.equal(kfApproved.ok, true);
  assert.equal(kfApproved.keyframes_human_approved, true);

  assert.equal(advanceProjectStage({ dir: projDir, to: 'render', evidence: evRender }).ok, true);
  assert.equal(advanceProjectStage({ dir: projDir, to: 'audio_qa', evidence: evAudio }).ok, true);

  // draft_ready 仅技术通过时 delivery_ready 仍为 false
  const draftTech = advanceProjectStage({ dir: projDir, to: 'draft_ready', evidence: evDraft });
  assert.equal(draftTech.ok, true);
  assert.equal(draftTech.technical_passed, true);
  assert.equal(draftTech.human_approved, false);
  assert.equal(draftTech.delivery_ready, false);

  // 人工最终确认后 delivery_ready 才为 true，且仍禁止自动发布
  const draftApproved = advanceProjectStage({
    dir: projDir,
    to: 'draft_ready',
    humanApproved: true,
    reviewer: '创作者',
    note: '已完整审看成片画面与音频确认无误',
  });
  assert.equal(draftApproved.ok, true);
  assert.equal(draftApproved.delivery_ready, true);
  assert.equal(draftApproved.auto_publish_allowed, false);

  const st = getProjectStatus({ dir: projDir });
  assert.equal(st.stage, 'draft_ready');
  assert.equal(st.delivery_ready, true);
});

test('project-ctl: verify-boundary 兼容 macOS /var 临时目录且准确拦截内部软链、私有路径、密钥与受限字体', (t) => {
  // 故意使用 os.tmpdir()（macOS 上通常位于 /var/folders/... -> /private/var/folders/...）以防历史 symlink 误报 bug
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-bound-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'clean-proj');
  initProject({ dir: projDir, title: '边界校验测试' });
  fs.writeFileSync(path.join(projDir, 'notes.md'), '占位路径 /Users/demo/project 允许放行\n', 'utf8');

  const clean = verifyProjectBoundary({ dir: projDir });
  assert.equal(clean.ok, true, JSON.stringify(clean.findings));
  assert.equal(clean.hitCount, 0);

  // 注入违规内容：动态拼装的真实用户绝对路径 + API Key + 受限字体文件名
  const fakeKey = ['s', 'k-'].join('') + 'AbCdEfGhIjKlMnOpQrStUvWxYz1234';
  const fakeUserPath = ['/Us', 'ers/', 'realperson99/secret'].join('');
  fs.writeFileSync(
    path.join(projDir, 'leak.txt'),
    `path=${fakeUserPath}\ntoken=${fakeKey}\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(projDir, 'MiSans-Regular.otf'), 'stub', 'utf8');

  const outsideFile = path.join(tmp, 'outside.txt');
  fs.writeFileSync(outsideFile, 'outside', 'utf8');
  if (process.platform !== 'win32') {
    fs.symlinkSync(outsideFile, path.join(projDir, 'sneaky-link.txt'));
  }

  const bad = verifyProjectBoundary({ dir: projDir });
  assert.equal(bad.ok, false);
  assert.equal(bad.exitCode, 1);
  const rules = new Set(bad.findings.map((f) => f.rule));
  assert.ok(rules.has('private-user-path'));
  assert.ok(rules.has('openai-style-key'));
  assert.ok(rules.has('restricted-font-file'));
  if (process.platform !== 'win32') {
    assert.ok(rules.has('symlink_or_junction_disallowed'));
  }
});

test('project-ctl: CLI 子命令与退出码 0/1/2 一致', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-proj-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const rInit = spawnSync(
    process.execPath,
    [SCRIPT, 'init', '--dir', tmp, '--title', 'CLI 实测', '--json'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(rInit.status, 0, rInit.stderr);

  const rPub = spawnSync(
    process.execPath,
    [SCRIPT, 'advance', '--dir', tmp, '--to', 'published', '--json'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(rPub.status, 1);
  assert.equal(JSON.parse(rPub.stdout).code, 'AUTO_PUBLISH_FORBIDDEN');

  const rBad = spawnSync(process.execPath, [SCRIPT, 'unknown-cmd', '--json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(rBad.status, 2);
});

test('project-ctl: Express 显式直出授权可推进技术门禁，绝不伪造 human_approved/delivery_ready，且不绕过证据与隐私门禁', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-express-direct-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'exp-direct-01');

  const initRes = initProject({
    dir: projDir,
    title: 'Express 直出授权试点校验',
    tier: 'express',
    engine: 'hyperframes',
  });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.express_direct_authorized, false);
  assert.equal(initRes.delivery_ready, false);

  const scriptDoc = path.join(projDir, 'locked-script.md');
  const evBreakdown = path.join(projDir, 'breakdown.json');
  for (const f of [scriptDoc, evBreakdown]) {
    fs.writeFileSync(f, '{"ok":true}\n', 'utf8');
  }
  const { evPlan, evKf } = writeValidLegacyPlanAndKf(projDir);
  const { reportPath: evQcReport } = writeValidMp4AndQcReportFixture(projDir, evPlan);
  const evRender = evQcReport;
  const evAudio = evQcReport;
  const evDraft = evQcReport;

  assert.equal(advanceProjectStage({ dir: projDir, to: 'breakdown', evidence: evBreakdown }).ok, true);
  lockProjectStyle({ dir: projDir, structureId: 'conflict-ledger-60s', skinId: 'alert-ledger' });
  assert.equal(advanceProjectStage({ dir: projDir, to: 'plan', evidence: evPlan }).ok, true);
  const kfRes = advanceProjectStage({ dir: projDir, to: 'keyframes', evidence: evKf });
  assert.equal(kfRes.ok, true);
  assert.equal(kfRes.technical_passed, true);
  assert.equal(kfRes.human_approved, false);

  // 1) Express 默认无授权时推进 render 仍必须被硬拦
  const blockedNoAuth = advanceProjectStage({ dir: projDir, to: 'render', evidence: evRender });
  assert.equal(blockedNoAuth.ok, false);
  assert.equal(blockedNoAuth.exitCode, 1);
  assert.equal(blockedNoAuth.code, 'KEYFRAMES_HUMAN_APPROVAL_REQUIRED');

  // 2) 授权参数不完整（缺 --script-locked、缺可审计 --direct-note、或在 advance 漏传 --express-direct）一律拦截
  const noLock = authorizeDirectRender({ dir: projDir, scriptLocked: false, directNote: '用户要求直接出片' });
  assert.equal(noLock.ok, false);
  assert.equal(noLock.exitCode, 1);
  assert.equal(noLock.code, 'DIRECT_RENDER_SCRIPT_LOCK_REQUIRED');

  const noNote = authorizeDirectRender({ dir: projDir, scriptLocked: true, directNote: '好' });
  assert.equal(noNote.ok, false);
  assert.equal(noNote.exitCode, 1);
  assert.equal(noNote.code, 'DIRECT_RENDER_NOTE_REQUIRED');

  const missingExpressFlag = advanceProjectStage({
    dir: projDir,
    to: 'render',
    evidence: evRender,
    scriptLocked: true,
    directNote: '用户明确要求直接出片',
  });
  assert.equal(missingExpressFlag.ok, false);
  assert.equal(missingExpressFlag.exitCode, 1);
  assert.equal(missingExpressFlag.code, 'EXPRESS_DIRECT_FLAG_REQUIRED');

  // 3) 授权字段若夹带敏感密钥或私有路径必须被拦截
  const leakedKey = ['s', 'k-'].join('') + 'AbCdEfGhIjKlMnOpQrStUvWxYz9876';
  const badAuthLeak = authorizeDirectRender({
    dir: projDir,
    scriptLocked: true,
    directNote: `直接出片 ${leakedKey}`,
  });
  assert.equal(badAuthLeak.ok, false);
  assert.equal(badAuthLeak.code, 'BOUNDARY_CHECK_FAILED');

  // 4) 合法显式登记「文稿已锁 + 用户明确要求直接出片」可审计授权
  const authOk = authorizeDirectRender({
    dir: projDir,
    scriptLocked: true,
    directNote: '文稿已终稿锁定，用户明确指令直接出片至待审草稿',
    authorizedBy: 'creator',
    scriptEvidence: scriptDoc,
  });
  assert.equal(authOk.ok, true);
  assert.equal(authOk.express_direct_authorized, true);
  assert.equal(authOk.express_direct_auth.script_locked, true);
  assert.equal(authOk.express_direct_auth.script_evidence.path, 'locked-script.md');
  assert.equal(authOk.keyframes_human_approved, false, '登记直出授权绝不得伪造 keyframes.human_approved');
  assert.equal(authOk.delivery_ready, false);

  // 5) 即使已有直出授权，缺证据或跳级仍必须被硬拦（不削弱任何技术门禁）
  const renderNoEv = advanceProjectStage({ dir: projDir, to: 'render' });
  assert.equal(renderNoEv.ok, false);
  assert.equal(renderNoEv.code, 'EVIDENCE_REQUIRED');

  const skipAudio = advanceProjectStage({ dir: projDir, to: 'audio_qa', evidence: evAudio });
  assert.equal(skipAudio.ok, false);
  assert.equal(skipAudio.code, 'STAGE_ORDER_VIOLATION');

  // 6) 依序推进 render -> audio_qa，各阶段 human_approved 均保持真实 false
  const renderOk = advanceProjectStage({ dir: projDir, to: 'render', evidence: evRender });
  assert.equal(renderOk.ok, true);
  assert.equal(renderOk.technical_passed, true);
  assert.equal(renderOk.human_approved, false);
  assert.equal(renderOk.keyframes_human_approved, false);

  const audioOk = advanceProjectStage({ dir: projDir, to: 'audio_qa', evidence: evAudio });
  assert.equal(audioOk.ok, true);
  assert.equal(audioOk.technical_passed, true);
  assert.equal(audioOk.human_approved, false);

  // 7) 推进至 draft_ready 时不得绕过隐私/密钥/受限字体边界门禁
  const tempLeakFile = path.join(projDir, 'accidental-secret.txt');
  fs.writeFileSync(tempLeakFile, `token=${leakedKey}\n`, 'utf8');
  const draftBlockedByLeak = advanceProjectStage({ dir: projDir, to: 'draft_ready', evidence: evDraft });
  assert.equal(draftBlockedByLeak.ok, false);
  assert.equal(draftBlockedByLeak.exitCode, 1);
  assert.equal(draftBlockedByLeak.code, 'BOUNDARY_CHECK_FAILED');
  fs.rmSync(tempLeakFile, { force: true });

  // 8) 清理违规文件后完成 draft_ready 技术校验：此时未获真实人工确认，human_approved 与 delivery_ready 必须为 false
  const draftTechOk = advanceProjectStage({ dir: projDir, to: 'draft_ready', evidence: evDraft });
  assert.equal(draftTechOk.ok, true);
  assert.equal(draftTechOk.stage, 'draft_ready');
  assert.equal(draftTechOk.technical_passed, true);
  assert.equal(draftTechOk.human_approved, false);
  assert.equal(draftTechOk.keyframes_human_approved, false);
  assert.equal(draftTechOk.delivery_ready, false, '未获真实人工终审前 delivery_ready 严禁为 true');
  assert.equal(draftTechOk.auto_publish_allowed, false);

  for (const stName of ['brief', 'breakdown', 'plan', 'keyframes', 'render', 'audio_qa', 'draft_ready']) {
    assert.equal(draftTechOk.stages[stName].human_approved, false, `阶段 ${stName} 不得被伪造 human_approved`);
  }

  // 9) 创作者对最终成片完成真实人工确认后，delivery_ready 方为 true，且仍如实保留 keyframes.human_approved=false
  const finalHumanOk = advanceProjectStage({
    dir: projDir,
    to: 'draft_ready',
    humanApproved: true,
    reviewer: 'creator',
    note: '已人工完整审看成片与字幕听感确认无误',
  });
  assert.equal(finalHumanOk.ok, true);
  assert.equal(finalHumanOk.human_approved, true);
  assert.equal(finalHumanOk.keyframes_human_approved, false, '终审通过后仍不得回填伪造 keyframes.human_approved');
  assert.equal(finalHumanOk.delivery_ready, true);
  assert.equal(finalHumanOk.auto_publish_allowed, false);
});

test('project-ctl: Flagship 精品档一律拦截直出授权（含 CLI 子命令与防 JSON 篡改校验）', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-flagship-lock-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const flagDir = path.join(tmp, 'flagship-01');

  initProject({ dir: flagDir, title: 'Flagship 深度演示片', tier: 'flagship', engine: 'remotion' });
  for (const name of ['breakdown.json', 'render.json']) {
    fs.writeFileSync(path.join(flagDir, name), '{"ok":true}\n', 'utf8');
  }
  writeValidLegacyPlanAndKf(flagDir);
  advanceProjectStage({ dir: flagDir, to: 'breakdown', evidence: path.join(flagDir, 'breakdown.json') });
  lockProjectStyle({ dir: flagDir, structureId: 'live-proof-walkthrough-3m', skinId: 'obsidian-terminal' });
  assert.equal(advanceProjectStage({ dir: flagDir, to: 'plan', evidence: path.join(flagDir, 'storyboard.json') }).ok, true);
  assert.equal(advanceProjectStage({ dir: flagDir, to: 'keyframes', evidence: path.join(flagDir, 'kf.json') }).ok, true);

  // 1) Flagship 调用 authorizeDirectRender 必须被拒
  const flagAuth = authorizeDirectRender({
    dir: flagDir,
    scriptLocked: true,
    directNote: '尝试在精品档跳过关键帧审片',
  });
  assert.equal(flagAuth.ok, false);
  assert.equal(flagAuth.exitCode, 1);
  assert.equal(flagAuth.code, 'DIRECT_RENDER_TIER_FORBIDDEN');

  // 2) Flagship 调用 CLI advance --express-direct 必须被拒且返回退出码 1
  const cliFlagAdvance = spawnSync(
    process.execPath,
    [
      SCRIPT, 'advance',
      '--dir', flagDir,
      '--to', 'render',
      '--evidence', path.join(flagDir, 'render.json'),
      '--express-direct',
      '--script-locked',
      '--direct-note', '尝试 CLI 直出跳过',
      '--json',
    ],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(cliFlagAdvance.status, 1);
  assert.equal(JSON.parse(cliFlagAdvance.stdout).code, 'DIRECT_RENDER_TIER_FORBIDDEN');

  // 3) 即使手工篡改 director-project.json 注入 express_direct_auth，Flagship 推进 render 仍必须被硬拦
  const recPath = path.join(flagDir, PROJECT_RECORD_FILE);
  const tampered = JSON.parse(fs.readFileSync(recPath, 'utf8'));
  tampered.express_direct_auth = {
    authorized: true,
    script_locked: true,
    authorized_by: 'tamper',
    user_instruction: '手工篡改直出字段企图绕过',
    script_evidence: null,
    authorized_at: new Date().toISOString(),
  };
  fs.writeFileSync(recPath, JSON.stringify(tampered, null, 2) + '\n', 'utf8');

  const afterTamper = advanceProjectStage({
    dir: flagDir,
    to: 'render',
    evidence: path.join(flagDir, 'render.json'),
  });
  assert.equal(afterTamper.ok, false);
  assert.equal(afterTamper.exitCode, 1);
  assert.equal(afterTamper.code, 'KEYFRAMES_HUMAN_APPROVAL_REQUIRED');

  // 4) CLI Express --script-locked=false 显式传假值也必须被拒，传合法参数返回 0
  const expCliDir = path.join(tmp, 'exp-cli-01');
  initProject({ dir: expCliDir, title: 'Express CLI 授权校验', tier: 'express' });
  const cliFalseLock = spawnSync(
    process.execPath,
    [
      SCRIPT, 'authorize-direct',
      '--dir', expCliDir,
      '--script-locked=false',
      '--direct-note', '文稿尚未锁定但尝试传参',
      '--json',
    ],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(cliFalseLock.status, 1);
  assert.equal(JSON.parse(cliFalseLock.stdout).code, 'DIRECT_RENDER_SCRIPT_LOCK_REQUIRED');

  const cliValidAuth = spawnSync(
    process.execPath,
    [
      SCRIPT, 'authorize-direct',
      '--dir', expCliDir,
      '--script-locked',
      '--direct-note', '文稿已锁定，用户明确要求直接出片',
      '--authorized-by', 'creator',
      '--json',
    ],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(cliValidAuth.status, 0, cliValidAuth.stderr);
  const parsedCliAuth = JSON.parse(cliValidAuth.stdout);
  assert.equal(parsedCliAuth.express_direct_authorized, true);
  assert.equal(parsedCliAuth.human_approved, false);
  assert.equal(parsedCliAuth.delivery_ready, false);

  // 5) Express 通过 advance --express-direct 内联授权推进 render（且缺 evidence 失败时零落盘污染）
  const expInlineDir = path.join(tmp, 'exp-inline-01');
  initProject({ dir: expInlineDir, title: 'Express 内联直出校验', tier: 'express' });
  fs.writeFileSync(path.join(expInlineDir, 'breakdown.json'), '{"ok":true}\n', 'utf8');
  const { evPlan: expInlinePlan, evKf: expInlineKf } = writeValidLegacyPlanAndKf(expInlineDir);
  const { reportPath: expInlineQc } = writeValidMp4AndQcReportFixture(expInlineDir, expInlinePlan);
  advanceProjectStage({ dir: expInlineDir, to: 'breakdown', evidence: path.join(expInlineDir, 'breakdown.json') });
  lockProjectStyle({ dir: expInlineDir, structureId: 'conflict-ledger-60s', skinId: 'warm-editorial' });
  assert.equal(advanceProjectStage({ dir: expInlineDir, to: 'plan', evidence: expInlinePlan }).ok, true);
  assert.equal(advanceProjectStage({ dir: expInlineDir, to: 'keyframes', evidence: expInlineKf }).ok, true);

  const inlineMissingEv = advanceProjectStage({
    dir: expInlineDir,
    to: 'render',
    expressDirect: true,
    scriptLocked: true,
    directNote: '文稿已锁，用户明确要求直接出片',
  });
  assert.equal(inlineMissingEv.ok, false);
  assert.equal(inlineMissingEv.code, 'EVIDENCE_REQUIRED');
  assert.equal(getProjectStatus({ dir: expInlineDir }).express_direct_authorized, false, '失败的 advance 不得写盘残留授权状态');

  const inlineOk = advanceProjectStage({
    dir: expInlineDir,
    to: 'render',
    evidence: expInlineQc,
    expressDirect: true,
    scriptLocked: true,
    directNote: '文稿已锁，用户明确要求直接出片',
  });
  assert.equal(inlineOk.ok, true);
  assert.equal(inlineOk.stage, 'render');
  assert.equal(inlineOk.express_direct_authorized, true);
  assert.equal(inlineOk.keyframes_human_approved, false);
  assert.equal(inlineOk.human_approved, false);
  assert.equal(inlineOk.delivery_ready, false);
});
