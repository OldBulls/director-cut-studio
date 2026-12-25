import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  EXEMPT_CANDIDATE_ROUTES,
  VALID_VISUAL_ROUTES,
  runComponentGate,
  validateCatalogEntryCompliance,
} from '../scripts/component-gate.mjs';
import { sha256File } from '../scripts/lib/fs-safe.mjs';
import { makeFlowFixture } from './flow-fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'component-gate.mjs');
const BUILTIN_CATALOG = path.join(ROOT, 'assets', 'mechanisms', 'catalog.json');

// 最小合法 1x1 PNG 二进制（仅用于临时测试目录）
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

function makeCatalog() {
  return {
    version: 1,
    mechanisms: [
      {
        id: 'metric-ledger-roll',
        name: '账单滚数差额卡',
        group: 'data',
        mode: 'parametric-code',
        audio: false,
        inputs: { title: { type: 'string', required: true } },
        license: 'MIT',
        provenance: { origin: 'cleanroom-authored', containsThirdPartyMedia: false },
      },
      {
        id: 'step-checklist-tick',
        name: '步骤清单勾选',
        group: 'process',
        mode: 'parametric-code',
        audio: false,
        inputs: { steps: { type: 'array', required: true } },
        license: 'Apache-2.0',
        provenance: { origin: 'cleanroom-authored', containsThirdPartyMedia: false },
      },
      {
        id: 'dual-state-compare',
        name: '双态并排对比',
        group: 'compare',
        mode: 'parametric-code',
        audio: false,
        inputs: { left: { type: 'string' }, right: { type: 'string' } },
        license: 'MIT',
        provenance: { origin: 'cleanroom-authored', containsThirdPartyMedia: false },
      },
      {
        id: 'blocked-nc-widget',
        name: '非商用受限测试项',
        group: 'data',
        mode: 'parametric-code',
        audio: false,
        inputs: {},
        license: 'PolyForm-NC-1.0.0',
        provenance: { origin: 'external', containsThirdPartyMedia: false },
      },
    ],
  };
}

function makeSegment(id, scriptId, startS, endS, chosenId, kfRel = '', kfSha = '') {
  const pool = ['metric-ledger-roll', 'step-checklist-tick', 'dual-state-compare'];
  const others = pool.filter((x) => x !== chosenId);
  return {
    id,
    script_segment_id: scriptId,
    start_s: startS,
    end_s: endS,
    visual_route: 'parametric-code',
    visible_action: `围绕 ${scriptId} 展示结构化对象变化与关键数据落定`,
    selected_mechanism_id: chosenId,
    candidates: [
      {
        id: chosenId,
        name: chosenId,
        source: 'builtin-catalog',
        license: 'MIT',
        decision: 'selected',
        reason: '最贴合当前口播句的视觉焦点与节奏变化需求',
      },
      {
        id: others[0] || 'alt-a',
        name: '备选一',
        source: 'builtin-catalog',
        license: 'MIT',
        decision: 'rejected',
        reason: '该备选偏重静态陈列，难以表现本句先后因果对比',
      },
      {
        id: others[1] || 'alt-b',
        name: '备选二',
        source: 'builtin-catalog',
        license: 'MIT',
        decision: 'rejected',
        reason: '视觉信息密度过高，竖屏小窗下易导致阅读负担',
      },
    ],
    ...(kfRel ? { keyframe: { path: kfRel, sha256: kfSha, human_reviewed: false } } : {}),
  };
}

test('component-gate: plan 与 keyframes 两阶段配合机制目录全绿，且如实区分人工审看状态', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-gate-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const kfDir = path.join(tmp, 'keyframes');
  fs.mkdirSync(kfDir, { recursive: true });
  const kf1 = path.join(kfDir, 'SEG01.png');
  const kf2 = path.join(kfDir, 'SEG02.png');
  fs.writeFileSync(kf1, TINY_PNG);
  fs.writeFileSync(kf2, TINY_PNG);

  const manifest = {
    schemaVersion: 1,
    project_id: 'p1',
    audio_master: {
      duration_sec: 10,
      script_segments: [
        { id: 'S01', start_s: 0, end_s: 5, text: '第一句' },
        { id: 'S02', start_s: 5, end_s: 10, text: '第二句' },
      ],
    },
    segments: [
      makeSegment('SEG01', 'S01', 0, 5, 'metric-ledger-roll', 'keyframes/SEG01.png', sha256File(kf1)),
      makeSegment('SEG02', 'S02', 5, 10, 'step-checklist-tick', 'keyframes/SEG02.png', sha256File(kf2)),
    ],
  };
  const mPath = path.join(tmp, 'storyboard-manifest.json');
  fs.writeFileSync(mPath, JSON.stringify(manifest, null, 2), 'utf8');

  const planRes = runComponentGate({
    manifestPath: mPath,
    stage: 'plan',
    mode: 'legacy-knowledge',
    catalogPath: BUILTIN_CATALOG,
  });
  assert.equal(planRes.ok, true, JSON.stringify(planRes.errors));
  assert.equal(planRes.summary.scriptCoverageRatio, 1);

  const kfRes = runComponentGate({
    manifestPath: mPath,
    stage: 'keyframes',
    mode: 'legacy-knowledge',
    catalogPath: BUILTIN_CATALOG,
  });
  assert.equal(kfRes.ok, true, JSON.stringify(kfRes.errors));
  assert.equal(kfRes.technical_passed, true);
  assert.equal(kfRes.human_reviewed_all, false);
  assert.equal(kfRes.summary.keyframesVerified, 2);
});

test('component-gate: 硬拦截缺口播覆盖、不足 3 候选、敷衍理由、纯大字页、禁商/GPL 许可、连用超限与篡改关键帧', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-gate-bad-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dirtyItem = makeCatalog().mechanisms.find((m) => m.id === 'blocked-nc-widget');
  const pureRes = validateCatalogEntryCompliance(dirtyItem, 'SEG01', { allowCommercialOnly: true });
  assert.equal(pureRes.ok, false);
  assert.ok(pureRes.errors.some((e) => e.code === 'CATALOG_LICENSE_BLOCKED'));

  const kfDir = path.join(tmp, 'keyframes');
  fs.mkdirSync(kfDir, { recursive: true });
  const badImg = path.join(kfDir, 'fake.png');
  fs.writeFileSync(badImg, 'NOT_A_PNG_AT_ALL', 'utf8');
  const okImg = path.join(kfDir, 'ok.png');
  fs.writeFileSync(okImg, TINY_PNG);

  const manifest = {
    schemaVersion: 1,
    project_id: 'p-bad',
    constraints: { max_consecutive_same_mechanism: 2, max_mechanism_share: 0.45 },
    audio_master: {
      duration_sec: 15,
      script_segments: [
        { id: 'S01', start_s: 0, end_s: 5, text: '一' },
        { id: 'S02', start_s: 5, end_s: 10, text: '二' },
        { id: 'S03', start_s: 10, end_s: 15, text: '三（未覆盖）' },
      ],
    },
    segments: [
      {
        id: 'SEG01',
        script_segment_id: 'S01',
        start_s: 0,
        end_s: 5,
        visual_route: 'parametric-code',
        visible_action: '纯大字页',
        selected_mechanism_id: 'blocked-nc-widget',
        candidates: [
          { id: 'blocked-nc-widget', license: 'PolyForm-NC-1.0.0', decision: 'selected', reason: '好看' },
        ],
        keyframe: { path: 'keyframes/fake.png', sha256: 'a'.repeat(64) },
      },
      makeSegment('SEG02', 'S02', 5, 8, 'metric-ledger-roll', 'keyframes/ok.png', 'b'.repeat(64)),
      makeSegment('SEG03', 'S02', 8, 11, 'metric-ledger-roll', 'keyframes/ok.png', sha256File(okImg)),
      makeSegment('SEG04', 'S02', 11, 14, 'metric-ledger-roll', 'keyframes/ok.png', sha256File(okImg)),
    ],
  };

  const mPath = path.join(tmp, 'bad.json');
  fs.writeFileSync(mPath, JSON.stringify(manifest, null, 2), 'utf8');

  const res = runComponentGate({
    manifestPath: mPath,
    stage: 'keyframes',
    mode: 'legacy-knowledge',
    catalogPath: BUILTIN_CATALOG,
  });
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 1);
  const codes = new Set(res.errors.map((e) => e.code));
  assert.ok(codes.has('SCRIPT_COVERAGE_INCOMPLETE'));
  assert.ok(codes.has('BARE_TEXT_FALLBACK_FORBIDDEN'));
  assert.ok(codes.has('CANDIDATES_LT_3'));
  assert.ok(codes.has('CANDIDATE_WEAK_REASON'));
  assert.ok(codes.has('LICENSE_BLOCKED'));
  assert.ok(codes.has('MECHANISM_NOT_IN_CATALOG'));
  assert.ok(codes.has('MECHANISM_CONSECUTIVE_REPEAT'));
  assert.ok(codes.has('KEYFRAME_INVALID_IMAGE'));
  assert.ok(codes.has('KEYFRAME_SHA256_MISMATCH'));
});

test('component-gate: CLI 正确返回退出码 0 / 1 / 2', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-gate-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const mPath = path.join(tmp, 'ok.json');
  fs.writeFileSync(
    mPath,
    JSON.stringify({
      schemaVersion: 1,
      segments: [makeSegment('SEG01', 'S01', 0, 4, 'metric-ledger-roll')],
    }),
    'utf8'
  );

  const okProc = spawnSync(
    process.execPath,
    [SCRIPT, 'check', '--mode', 'legacy-knowledge', '--catalog', BUILTIN_CATALOG, '--manifest', mPath, '--stage', 'plan', '--json'],
    {
      encoding: 'utf8',
      windowsHide: true,
    }
  );
  assert.equal(okProc.status, 0, okProc.stdout);

  const badStage = spawnSync(
    process.execPath,
    [SCRIPT, 'check', '--mode', 'legacy-knowledge', '--catalog', BUILTIN_CATALOG, '--manifest', mPath, '--stage', 'invalid', '--json'],
    {
      encoding: 'utf8',
      windowsHide: true,
    }
  );
  assert.equal(badStage.status, 2);
});

test('component-gate: 严格对齐 6 类标准 visual_route 枚举、非参数化路由豁免、非法/空路由退出码 1 及 5 套结构模板契约', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-gate-routes-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1) 6 个合法枚举值全部通过校验，其中 real_capture / real_footage 等 5 个非参数化路由无 candidates 按豁免通过
  const allSixSegments = [
    makeSegment('SEG01', 'S01', 0, 4, 'metric-ledger-roll'),
    {
      id: 'SEG02',
      script_segment_id: 'S02',
      start_s: 4,
      end_s: 8,
      visual_route: 'real_capture',
      visible_action: '实机录屏局部推近至 2.0 倍展示独立目录开关切换',
    },
    {
      id: 'SEG03',
      script_segment_id: 'S03',
      start_s: 8,
      end_s: 12,
      visual_route: 'official_evidence',
      visible_action: '展示公开许可证条款原文截图并标注第 1(b) 节出处',
    },
    {
      id: 'SEG04',
      script_segment_id: 'S04',
      start_s: 12,
      end_s: 16,
      visual_route: 'sourced_chart',
      visible_action: '按实测流量数据绘制三档人数成本阶梯折线图并附口径',
    },
    {
      id: 'SEG05',
      script_segment_id: 'S05',
      start_s: 16,
      end_s: 20,
      visual_route: 'real_footage',
      visible_action: '创作者真人出镜直视镜头总结核心止损原则',
    },
    {
      id: 'SEG06',
      script_segment_id: 'S06',
      start_s: 20,
      end_s: 24,
      visual_route: 'optional_gen_media',
      visible_action: '无文字暗场桌面氛围空镜过渡（已获预算授权）',
    },
  ];
  // optional_gen_media 现在必须过 Google Flow 13 条真校验 → 给 SEG06 补一份合法 Flow 夹具
  const sixDir = path.join(tmp, 'six');
  const sixFx = makeFlowFixture({ dir: sixDir });
  const sixFlowSeg = sixFx.manifest.segments[0];
  allSixSegments[5] = {
    ...allSixSegments[5],
    beat_id: sixFlowSeg.beat_id,
    source_file: sixFlowSeg.source_file,
    audio: 'muted',
    flow: sixFlowSeg.flow,
  };
  const okSixPath = sixFx.manifestPath;
  fs.writeFileSync(okSixPath, JSON.stringify({ schemaVersion: 1, structure_id: 'myth-vs-truth-split', segments: allSixSegments }, null, 2), 'utf8');
  const okSixRes = runComponentGate({
    manifestPath: okSixPath,
    stage: 'plan',
    mode: 'legacy-knowledge',
    catalogPath: BUILTIN_CATALOG,
  });
  assert.equal(okSixRes.ok, true, JSON.stringify(okSixRes.errors));
  assert.equal(okSixRes.exitCode, 0);
  assert.equal(EXEMPT_CANDIDATE_ROUTES.size, 5);
  assert.equal(VALID_VISUAL_ROUTES.size, 6);

  // 2) parametric-code 无候选必须失败
  const noCandParamPath = path.join(tmp, 'param-no-cand.json');
  fs.writeFileSync(
    noCandParamPath,
    JSON.stringify({
      schemaVersion: 1,
      segments: [
        {
          id: 'SEG01',
          start_s: 0,
          end_s: 5,
          visual_route: 'parametric-code',
          visible_action: '两列成本数字滚动落定并高亮差额',
        },
      ],
    }),
    'utf8'
  );
  const noCandRes = runComponentGate({
    manifestPath: noCandParamPath,
    stage: 'plan',
    mode: 'legacy-knowledge',
    catalogPath: BUILTIN_CATALOG,
  });
  assert.equal(noCandRes.ok, false);
  assert.equal(noCandRes.exitCode, 1);
  assert.ok(noCandRes.errors.some((e) => e.code === 'CANDIDATES_LT_3'));

  // 3) 历史废弃路由名及空/未定义路由必须明确报 INVALID_VISUAL_ROUTE 且 CLI 退出码为 1
  const badRoutes = ['native_' + 'mg', 'talk_only_' + 'placeholder', '', undefined];
  for (const [idx, badRoute] of badRoutes.entries()) {
    const seg = {
      id: `BAD_${idx}`,
      start_s: 0,
      end_s: 5,
      visible_action: '展示三步清单逐条勾选完成态',
      ...(badRoute !== undefined ? { visual_route: badRoute } : {}),
    };
    const badPath = path.join(tmp, `bad-route-${idx}.json`);
    fs.writeFileSync(badPath, JSON.stringify({ schemaVersion: 1, segments: [seg] }, null, 2), 'utf8');
    const proc = spawnSync(
      process.execPath,
      [SCRIPT, 'check', '--mode', 'legacy-knowledge', '--catalog', BUILTIN_CATALOG, '--manifest', badPath, '--stage', 'plan', '--json'],
      {
        encoding: 'utf8',
        windowsHide: true,
      }
    );
    assert.equal(proc.status, 1, `路由 ${String(badRoute)} 应以退出码 1 阻断，实际 status=${proc.status}`);
    const parsed = JSON.parse(proc.stdout);
    assert.equal(parsed.ok, false);
    assert.ok(
      parsed.errors.some((e) => e.code === 'INVALID_VISUAL_ROUTE'),
      `路由 ${String(badRoute)} 缺少 INVALID_VISUAL_ROUTE 错误：${proc.stdout}`
    );
  }

  // 4) 加载 assets/structures/*.json 全部 5 套结构模板，断言可解析且 allowedRoutes 100% 属于 6 类合法枚举
  const structDir = path.join(ROOT, 'assets', 'structures');
  const structFiles = fs.readdirSync(structDir).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(structFiles, [
    'conflict-ledger-60s.json',
    'live-proof-walkthrough-3m.json',
    'myth-vs-truth-split.json',
    'product-value-ab-roll.json',
    'tier-benchmark-rank.json',
  ]);
  for (const fname of structFiles) {
    const doc = JSON.parse(fs.readFileSync(path.join(structDir, fname), 'utf8'));
    assert.ok(Array.isArray(doc.beats) && doc.beats.length >= 3, `${fname} beats 无效`);
    for (const beat of doc.beats) {
      assert.ok(Array.isArray(beat.allowedRoutes) && beat.allowedRoutes.length >= 1, `${fname}/${beat.beatId} 缺少 allowedRoutes`);
      for (const r of beat.allowedRoutes) {
        assert.ok(
          VALID_VISUAL_ROUTES.has(r),
          `${fname}/${beat.beatId} 存在非法 allowedRoutes 值 "${r}"（不在 6 类标准枚举中）`
        );
      }
    }
  }
});
