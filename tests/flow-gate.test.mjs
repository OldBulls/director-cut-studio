import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runComponentGate, validateOptionalGenMediaSegment } from '../scripts/component-gate.mjs';
import { advanceProjectStage, initProject, lockProjectStyle } from '../scripts/project-ctl.mjs';
import { makeFlowFixture } from './flow-fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'component-gate.mjs');
const CATALOG = path.join(ROOT, 'assets', 'mechanisms', 'catalog.json');

function mkTmp(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-flow-gate-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

function gate(fx, stage = 'plan') {
  return runComponentGate({ manifestPath: fx.manifestPath, stage, mode: 'legacy-knowledge', catalogPath: CATALOG });
}

test('A22 structure：myth-vs-truth-split.common-trap-expose 含 optional_gen_media，其余 3 个 beat 不含', () => {
  const st = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'structures', 'myth-vs-truth-split.json'), 'utf8'));
  const beats = new Map(st.beats.map((b) => [b.beatId, b.allowedRoutes]));
  assert.ok(beats.get('common-trap-expose').includes('optional_gen_media'));
  for (const b of ['why-it-fails', 'clean-replacement-demo', 'one-line-rule-card']) {
    assert.equal(beats.get(b).includes('optional_gen_media'), false, b);
  }
});

test('A22 正例：含 1 条 Flow 段的 manifest → plan / keyframes 均 exit 0（默认 flowHome 推导生效）', (t) => {
  const tmp = mkTmp(t);
  const fx = makeFlowFixture({ dir: path.join(tmp, '2026-12-24-demo') });
  const plan = gate(fx, 'plan');
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.exitCode, 0);
  assert.equal(plan.errors.some((e) => ['INVALID_VISUAL_ROUTE', 'WEAK_VISIBLE_ACTION'].includes(e.code)), false);
  const kf = gate(fx, 'keyframes');
  assert.equal(kf.ok, true, JSON.stringify(kf.errors));
  assert.equal(kf.exitCode, 0);
});

test('A22 正例：CLI 显式 --flow-home / --flow-sources 与缺省两种走法都 exit 0', (t) => {
  const tmp = mkTmp(t);
  const fx = makeFlowFixture({ dir: path.join(tmp, '2026-12-24-demo') });
  const base = ['check', '--manifest', fx.manifestPath, '--catalog', CATALOG, '--mode', 'legacy-knowledge', '--stage', 'plan', '--json'];
  const r1 = spawnSync(process.execPath, [SCRIPT, ...base], { encoding: 'utf8' });
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = spawnSync(process.execPath, [SCRIPT, ...base, '--flow-home', fx.flowHome, '--flow-sources', fx.flowSourcesPath], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
});

function expectCode(t, mutate, code, stage = 'plan') {
  const tmp = mkTmp(t);
  const fx = makeFlowFixture({ dir: path.join(tmp, '2026-12-24-demo') });
  mutate(fx);
  fx.write();
  const res = gate(fx, stage);
  assert.equal(res.ok, false, `应失败：${code}`);
  assert.equal(res.exitCode, 1);
  assert.ok(res.errors.some((e) => e.code === code), `期望 ${code}，实际 ${JSON.stringify(res.errors.map((e) => e.code))}`);
  return res;
}

test('A27 负例：无 flow 块 → FLOW_FIELDS_MISSING', (t) => {
  expectCode(t, (fx) => { delete fx.manifest.segments[0].flow; }, 'FLOW_FIELDS_MISSING');
});

test('A27 负例：approval 文件不存在 → FLOW_APPROVAL_MISSING', (t) => {
  expectCode(t, (fx) => { fx.manifest.segments[0].flow.approvalId = 'fa_does_not_exist'; }, 'FLOW_APPROVAL_MISSING');
});

test('A27 负例：state void → FLOW_APPROVAL_VOID', (t) => {
  expectCode(t, (fx) => { fx.approval.state = 'void'; }, 'FLOW_APPROVAL_VOID');
});

test('A27 负例：usable:false → FLOW_ASSET_NOT_USABLE', (t) => {
  expectCode(t, (fx) => { fx.sources.assets[0].usable = false; }, 'FLOW_ASSET_NOT_USABLE');
});

test('A27 负例：muted:false → FLOW_AUDIO_NOT_MUTED', (t) => {
  expectCode(t, (fx) => { fx.manifest.segments[0].flow.muted = false; }, 'FLOW_AUDIO_NOT_MUTED');
  expectCode(t, (fx) => { fx.manifest.segments[0].audio = 'original'; }, 'FLOW_AUDIO_NOT_MUTED');
  expectCode(t, (fx) => { fx.sources.assets[0].audio = 'present'; }, 'FLOW_AUDIO_NOT_MUTED');
});

test('A27 负例：project 不符 → FLOW_APPROVAL_PROJECT_MISMATCH', (t) => {
  expectCode(t, (fx) => { fx.approval.project = 'other-project'; }, 'FLOW_APPROVAL_PROJECT_MISMATCH');
});

test('A27 负例：source_file 与 asset.file 不一致 → FLOW_SOURCE_FILE_MISMATCH', (t) => {
  expectCode(t, (fx) => { fx.manifest.segments[0].source_file = 'flow/other.mp4'; }, 'FLOW_SOURCE_FILE_MISMATCH');
});

test('A27 负例：sha 不符 → FLOW_SOURCE_SHA_MISMATCH', (t) => {
  expectCode(t, (fx) => { fx.sources.assets[0].sha256 = '0'.repeat(64); }, 'FLOW_SOURCE_SHA_MISMATCH');
});

test('A27 负例：beat_id 缺 → FLOW_BEAT_MISSING', (t) => {
  expectCode(t, (fx) => { delete fx.manifest.segments[0].beat_id; }, 'FLOW_BEAT_MISSING');
});

test('A27 负例：beat 未知 → BEAT_UNKNOWN', (t) => {
  expectCode(t, (fx) => { fx.manifest.segments[0].beat_id = 'no-such-beat'; }, 'BEAT_UNKNOWN');
});

test('A27 负例：beat 不允许 → ROUTE_NOT_ALLOWED_FOR_BEAT', (t) => {
  expectCode(t, (fx) => { fx.manifest.segments[0].beat_id = 'why-it-fails'; }, 'ROUTE_NOT_ALLOWED_FOR_BEAT');
});

test('A27 负例：structure 缺 → STRUCTURE_NOT_FOUND', (t) => {
  expectCode(t, (fx) => { fx.manifest.structure_id = 'no-such-structure'; }, 'STRUCTURE_NOT_FOUND');
});

test('A27 负例：approval.jobIds 不含 jobId → FLOW_APPROVAL_JOB_MISMATCH', (t) => {
  expectCode(t, (fx) => { fx.approval.jobIds = ['other']; }, 'FLOW_APPROVAL_JOB_MISMATCH');
});

test('A27 负例：asset 四元组不一致 → FLOW_ASSET_MISMATCH；asset 不存在 → FLOW_ASSET_MISSING', (t) => {
  expectCode(t, (fx) => { fx.sources.assets[0].attempt = 2; }, 'FLOW_ASSET_MISMATCH');
  expectCode(t, (fx) => { fx.manifest.segments[0].flow.assetId = 'nope'; }, 'FLOW_ASSET_MISSING');
});

test('安全守卫：approvalId / structure_id 路径穿越被拒绝', (t) => {
  expectCode(t, (fx) => { fx.manifest.segments[0].flow.approvalId = '../../evil'; }, 'FLOW_APPROVAL_MISSING');
  expectCode(t, (fx) => { fx.manifest.structure_id = '../skins/warm-editorial.tokens'; }, 'STRUCTURE_NOT_FOUND');
});

test('通用 beat 门禁：非 optional_gen_media 段带 beat_id 时同样校验 allowedRoutes', (t) => {
  const tmp = mkTmp(t);
  const fx = makeFlowFixture({ dir: path.join(tmp, '2026-12-24-demo') });
  fx.manifest.segments[0] = {
    id: 'SEG03',
    script_segment_id: 'S03',
    start_s: 0,
    end_s: 8,
    visual_route: 'real_footage',
    beat_id: 'one-line-rule-card',
    visible_action: '真人对着镜头手持笔记卡讲解规则结论',
    keyframe: fx.manifest.segments[0].keyframe,
  };
  fx.write();
  const res = gate(fx, 'plan');
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.code === 'ROUTE_NOT_ALLOWED_FOR_BEAT'));
});

test('跨平台路径比对：win32 下同路径大小写差异视为同一文件', (t) => {
  const tmp = mkTmp(t);
  const fx = makeFlowFixture({ dir: path.join(tmp, '2026-12-24-demo') });
  const seg = { ...fx.manifest.segments[0], source_file: `flow/${fx.file.toUpperCase()}` };
  const fakeFs = {
    existsSync: (p) => fs.existsSync(p.toLowerCase().endsWith(fx.file) ? fx.assetPath : p),
    readFileSync: (p, enc) => fs.readFileSync(p.toLowerCase().endsWith(fx.file) ? fx.assetPath : p, enc),
  };
  const errs = validateOptionalGenMediaSegment({
    seg,
    sid: 'SEG03',
    manifest: fx.manifest,
    manifestDir: fx.dir,
    flowHome: fx.flowHome,
    flowSources: fx.flowSourcesPath,
    fsMod: fakeFs,
    platform: 'win32',
  });
  assert.deepEqual(errs, []);
});

test('A22 project-ctl advance --to plan / keyframes（不传 flow flag 也生效，缺省推导）', (t) => {
  const tmp = mkTmp(t);
  const projDir = path.join(tmp, '2026-12-24-demo');
  const fx = makeFlowFixture({ dir: projDir });
  const evBreakdown = path.join(projDir, 'breakdown.json');
  fs.writeFileSync(evBreakdown, '{"ok":true}\n', 'utf8');

  assert.equal(initProject({ dir: projDir, title: 'Flow 门禁测试', tier: 'express', engine: 'hyperframes' }).ok, true);
  assert.equal(advanceProjectStage({ dir: projDir, to: 'breakdown', evidence: evBreakdown }).ok, true);
  assert.equal(lockProjectStyle({ dir: projDir, structureId: 'myth-vs-truth-split', skinId: 'warm-editorial' }).ok, true);
  const planRes = advanceProjectStage({ dir: projDir, to: 'plan', evidence: fx.manifestPath });
  assert.equal(planRes.ok, true, JSON.stringify(planRes.errors || planRes));
  const kfRes = advanceProjectStage({ dir: projDir, to: 'keyframes', evidence: fx.manifestPath });
  assert.equal(kfRes.ok, true, JSON.stringify(kfRes.errors || kfRes));
});
