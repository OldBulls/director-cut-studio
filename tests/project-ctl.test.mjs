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
  getProjectStatus,
  initProject,
  lockProjectStyle,
  verifyProjectBoundary,
} from '../scripts/project-ctl.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'project-ctl.mjs');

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
  const evPlan = path.join(projDir, 'storyboard.json');
  const evKf = path.join(projDir, 'kf.json');
  const evRender = path.join(projDir, 'preview.txt');
  const evAudio = path.join(projDir, 'audio-qa.json');
  const evDraft = path.join(projDir, 'draft-manifest.json');
  for (const f of [evBreakdown, evPlan, evKf, evRender, evAudio, evDraft]) {
    fs.writeFileSync(f, '{"ok":true}\n', 'utf8');
  }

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
