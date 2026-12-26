import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_CATALOG_PATH,
  assertValidRecommendProfile, canonicalJsonSha256FromObject, loadOfficialHashRegistry,
  verifyTrustedCatalog, verifyTrustedShotIndex,
  DCS_SKILL_ROOT,
  canonicalJsonSha256,
  resolveOfficialVideoAssetPaths,
} from '../scripts/lib/official-assets.mjs';
import { sha256File } from '../scripts/lib/fs-safe.mjs';
import { appendLedgerRecord, readLedgerRecords } from '../scripts/lib/jsonl-ledger.mjs';
import {
  buildStoryboardBrief,
  computeItemCountAndDensity,
  recommendComponents,
} from '../scripts/component-recommender.mjs';
import { runComponentGate, validateCatalogEntryCompliance } from '../scripts/component-gate.mjs';
import {
  PROJECT_RECORD_FILE,
  advanceProjectStage,
  initProject,
  lockProjectStyle,
} from '../scripts/project-ctl.mjs';
import { planKeyframes } from '../scripts/keyframe-manifest.mjs';
import {
  isBlockedIpAddress,
  resolveNativeBinary,
  runFlywheelDigest,
  validateInputUrl,
  validateResolvedMediaMetadata,
} from '../scripts/flywheel-digest.mjs';
import { validateBreakdownFile } from '../scripts/ref-breakdown.mjs';

const ROOT = DCS_SKILL_ROOT;
const GATE_SCRIPT = path.join(ROOT, 'scripts', 'component-gate.mjs');
const CALIBRATION_PATH = path.join(ROOT, 'tests', 'fixtures', 'calibration-set-v1.json');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

const ATTR_SHOTCRAFT = 'Copyright 2026 Wei Yihao';
const ATTR_CAPTURE_CAM =
  'Copyright 2026 Wei Yihao (Apache-2.0) + Copyright (c) 2026 牧之远见（JasperMZ-Zcy）(MIT)';

function findOfficialVcDir() {
  const candidates = [
    process.env.HIVE_VC,
    process.env.DCS_VIDEO_COMPONENTS_DIR,
    resolveOfficialVideoAssetPaths().baseDir,
  ].filter(Boolean);
  for (const dir of candidates) {
    const abs = path.resolve(dir);
    if (
      fs.existsSync(path.join(abs, 'catalog.json')) &&
      fs.existsSync(path.join(abs, 'shot-cards-index.json'))
    ) {
      return abs;
    }
  }
  return '';
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

function buildDefuddleFixturesInDir(baseDir) {
  const proofsDir = path.join(baseDir, 'proofs');
  fs.mkdirSync(proofsDir, { recursive: true });
  const beforePng = path.join(proofsDir, 'before-raw.png');
  const afterPng = path.join(proofsDir, 'after-clean.png');
  const capturePng = path.join(proofsDir, 'cli-capture.png');
  fs.writeFileSync(beforePng, TINY_PNG);
  fs.writeFileSync(afterPng, TINY_PNG);
  fs.writeFileSync(capturePng, TINY_PNG);

  const beforeSha = sha256File(beforePng);
  const afterSha = sha256File(afterPng);
  const captureSha = sha256File(capturePng);

  const brief = {
    schemaVersion: 1,
    product: {
      id: 'defuddle-cli',
      name: 'Defuddle 离线正文抽取工具',
      category: '本地知识整理 CLI',
      one_line_value: '把杂乱网页离线抽取为结构干净的 Markdown 文档，零云端中转',
    },
    audience_and_scene: {
      primary_audience: '日常收集网页长文进入本地知识库的创作者与研发人员',
      trigger_scene: '复制网页长文时总夹杂侧边栏、广告卡片与断行乱码',
    },
    pain_and_cost: {
      pain_summary: '每次手动删广告栏、修标题层级耗费数分钟，整理批量资料极易中断思路',
      cost_claim_id: 'C-COST-01',
      cost_evidence: {
        metric_statement: '10 篇技术长文手工清理平均耗时 25 分钟，占资料整理总耗时 42%',
        methodology_or_source: '在 10 篇公开技术文档样本上用秒表实测手工复制清洗耗时统计',
        proof_type: 'formula_estimate',
        formula_note: '10 篇 × 2.5 分钟手工清洗 = 25 分钟，对照离线单命令批处理耗时',
        media_type: 'text',
      },
    },
    existing_alternatives: [
      {
        approach: '浏览器全选复制粘贴',
        structural_flaw: '导航栏与隐藏元素一并带入正文，二次清理成本高',
      },
      {
        approach: '云端剪藏网页服务',
        structural_flaw: '需上传正文至远端且无法直接接入离线批处理脚本',
      },
    ],
    capability_and_proofs: [
      {
        claim_id: 'C-PROOF-01',
        capability_statement: '一键对比抽取前后页面，导航杂讯全部剔除且保留代码块',
        proof: {
          proof_type: 'before_after_screenshot',
          before_asset_rel_path: 'proofs/before-raw.png',
          after_asset_rel_path: 'proofs/after-clean.png',
          before_sha256: beforeSha,
          after_sha256: afterSha,
          media_type: 'image',
          observable_outcome: '左图满屏侧边栏广告，右图只剩标准标题与代码块正文',
        },
      },
      {
        claim_id: 'C-PROOF-02',
        capability_statement: '终端实机局部推近可验证纯离线执行并返回干净 Markdown 文件',
        proof: {
          proof_type: 'real_capture',
          asset_rel_path: 'proofs/cli-capture.png',
          sha256: captureSha,
          media_type: 'image',
          observable_outcome: '单条命令一秒内完成解析并写入规范 Markdown 文件',
        },
      },
      {
        claim_id: 'C-PROOF-03',
        capability_statement: '开源 MIT 许可无厂商锁定，输出纯文本可任意迁移',
        proof: {
          proof_type: 'official_spec',
          source_ref: 'LICENSE-MIT-SPEC-v1',
          quote_excerpt: 'Permission is hereby granted, free of charge, to use and redistribute output locally.',
          media_type: 'document',
          observable_outcome: '开源条款确认零绑定且可商用复用',
        },
      },
    ],
    why_this_product: {
      core_differentiator: '纯本地确定性解析引擎，不烧大模型额度且零网络依赖',
      switching_or_fallback_guarantee: '输出标准纯文本 Markdown，随时可用任意编辑器打开并无缝回退',
    },
    cta: {
      single_action: '收藏这条本地命令卡片，下次整理长文直接离线试跑一篇',
      hold_min_sec: 1.5,
    },
    production_prefs: {
      host_mode: 'voice_anchor_stage',
      platform: 'douyin',
      aspect_ratio: '9:16',
      target_duration_sec: 60,
      render_engine_pref: 'remotion',
      preferred_skin_id: 'clean-product-glass',
    },
  };

  const timeline8 = {
    schemaVersion: 1,
    total_duration_sec: 60,
    script_segments: [
      {
        id: 'S01',
        start_s: 0,
        end_s: 6,
        text: '每次复制网页长文都带出一堆侧边栏。',
      },
      {
        id: 'S02',
        start_s: 6,
        end_s: 14,
        text: '实测整理十篇长文手工清理要花二十五分钟。',
        claim_ref: 'C-COST-01',
        trigger_word: '二十五分钟',
      },
      {
        id: 'S03',
        start_s: 14,
        end_s: 21,
        text: '常见旧方案总有三个绕不开的短板。',
        bullet_items: ['夹带侧边导航', '破坏代码块缩进', '依赖云端上传'],
      },
      {
        id: 'S04',
        start_s: 21,
        end_s: 28,
        text: '换成本地命令直接抽取干净正文就完全不同。',
      },
      {
        id: 'S05',
        start_s: 28,
        end_s: 36,
        text: '左右拉杆对比前后页面杂讯彻底清空。',
        claim_ref: 'C-PROOF-01',
        trigger_word: '对比前后',
      },
      {
        id: 'S06',
        start_s: 36,
        end_s: 45,
        text: '放大终端实机画面核对四项本地校验指标。',
        claim_ref: 'C-PROOF-02',
        trigger_word: '终端实机',
        bullet_items: ['零广告残留', '标题层级完整', '代码块原样保留', '退出码归零'],
      },
      {
        id: 'S07',
        start_s: 45,
        end_s: 54,
        text: '开源纯文本输出零锁定，换工具也能直接带走。',
      },
      {
        id: 'S08',
        start_s: 54,
        end_s: 60,
        text: '保存这条命令卡片，下篇长文直接离线试跑。',
      },
    ],
  };

  const timeline4 = {
    schemaVersion: 1,
    total_duration_sec: 36,
    script_segments: [
      { id: 'S01', start_s: 0, end_s: 7, text: '复制网页长文总是带出一堆广告侧边栏。' },
      { id: 'S02', start_s: 7, end_s: 15, text: '本地单条命令离线抽取干净正文。' },
      { id: 'S03', start_s: 15, end_s: 29, text: '看实机终端一秒输出完整标题与代码块。', claim_ref: 'C-PROOF-02', trigger_word: '实机终端' },
      { id: 'S04', start_s: 29, end_s: 36, text: '收藏命令卡片，下次直接本地跑一篇。' },
    ],
  };

  const defuddleManifest = {
    schemaVersion: 1,
    project_id: 'defuddle-cli',
    tier: 'express',
    engine: 'remotion',
    structure_id: 'product-value-ab-roll',
    skin_id: 'clean-product-glass',
    host_mode: 'voice_anchor_stage',
    platform: 'douyin',
    aspect_ratio: '9:16',
    fps: 30,
    audio_master: {
      source_path: 'audio/voice-master.wav',
      duration_sec: 48,
      script_segments: [
        { id: 'S01', start_s: 0, end_s: 7, text: '每次复制网页长文总夹带侧边栏和弹窗。' },
        { id: 'S02', start_s: 7, end_s: 15, text: '十篇长文手工清理耗时二十五分钟白白浪费。' },
        { id: 'S03', start_s: 15, end_s: 22, text: '直接复制和在线剪藏都绕不开二次清洗。' },
        { id: 'S04', start_s: 22, end_s: 28, text: '换成离线抽取命令，一步输出标准正文。' },
        { id: 'S05', start_s: 28, end_s: 35, text: '拉杆对比前后页面，侧边杂讯全部清除。' },
        { id: 'S06', start_s: 35, end_s: 42, text: '推近终端实机画面，确认离线输出零误差。' },
        { id: 'S07', start_s: 42, end_s: 48, text: '收藏这条命令卡片，下篇长文直接离线试跑。' },
      ],
    },
    constraints: {
      max_consecutive_same_mechanism: 2,
      max_mechanism_share: 0.45,
      allow_commercial_only: true,
    },
    segments: [
      {
        id: 'SEG01',
        script_segment_id: 'S01',
        start_s: 0,
        end_s: 7,
        narrative_beat: 'pain_hook',
        roll_role: 'a_roll_anchor',
        pip_state: 'hidden',
        visual_route: 'parametric-code',
        visible_action: '痛点疑问分层卡片展开呈现复制网页乱码困局',
        selected_mechanism_id: 'adapted-p0-1-layered-question-1080',
        candidates: [
          {
            id: 'adapted-p0-1-layered-question-1080',
            name: '竖屏三层视差问题拆解卡',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'selected',
            reason: '竖屏三层递进抛出痛点问句，开场前三秒迅速锁定目标场景',
          },
          {
            id: 'verdict-pill-banner',
            name: '结论胶囊条',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '单条结论胶囊信息层次较浅，适合收口而非开场设问',
          },
          {
            id: 'dual-state-compare',
            name: '双态并排对比板',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '开场尚未亮出新方案，直接双栏对比会提前泄底',
          },
        ],
      },
      {
        id: 'SEG02',
        script_segment_id: 'S02',
        start_s: 7,
        end_s: 15,
        narrative_beat: 'status_quo_cost',
        roll_role: 'b_roll_proof',
        pip_state: 'hidden',
        claim_ref: 'C-COST-01',
        trigger_word: '二十五分钟',
        proof_binding: brief.pain_and_cost.cost_evidence,
        visual_route: 'parametric-code',
        visible_action: '耗时账单数字滚动落定至二十五分钟并标注口径',
        selected_mechanism_id: 'metric-ledger-roll',
        candidates: [
          {
            id: 'metric-ledger-roll',
            name: '账单滚数差额卡',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'selected',
            reason: '数字滚动落定配合实测口径注记，直观兑现耗时代价',
          },
          {
            id: 'adapted-p0-5-metric-digit-hero',
            name: '皮肤化数字滚轮暴击卡',
            source: 'official-catalog-42',
            license: 'Apache-2.0',
            attribution: ATTR_SHOTCRAFT,
            decision: 'rejected',
            reason: '偏重单一超大数字冲击，不便于并列展示核算公式',
          },
          {
            id: 'evidence-quote-card',
            name: '证据引用卡片',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '适合条款摘录而非数字增长计算过程',
          },
        ],
      },
      {
        id: 'SEG03',
        script_segment_id: 'S03',
        start_s: 15,
        end_s: 22,
        narrative_beat: 'alternatives_fail',
        roll_role: 'a_roll_anchor',
        pip_state: 'hidden',
        visual_route: 'parametric-code',
        visible_action: '双栏对照两种旧做法的结构性短板与清洗成本',
        selected_mechanism_id: 'adapted-p0-1-condition-comparison-1080',
        candidates: [
          {
            id: 'adapted-p0-1-condition-comparison-1080',
            name: '竖屏双栏条件对照卡',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'selected',
            reason: '适配竖屏两栏结构并列展示手工复制与云端剪藏局限',
          },
          {
            id: 'dual-state-compare',
            name: '双态并排对比板',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '更偏向旧新对比而非并列剖析两种旧替代方案',
          },
          {
            id: 'verdict-pill-banner',
            name: '结论胶囊条',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '单句胶囊承载不下两条结构局限对照说明',
          },
        ],
      },
      {
        id: 'SEG04',
        script_segment_id: 'S04',
        start_s: 22,
        end_s: 28,
        narrative_beat: 'capability_turn',
        roll_role: 'ab_bridge',
        pip_state: 'hidden',
        visual_route: 'parametric-code',
        visible_action: '列表条目展开移交至离线抽取主画布预告实证',
        selected_mechanism_id: 'adapted-p0-2-list-to-canvas-flow',
        candidates: [
          {
            id: 'adapted-p0-2-list-to-canvas-flow',
            name: '皮肤化列表展开画布组件',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'selected',
            reason: '平滑将旧问题条目展开为新机制画布，完成能力转折桥接',
          },
          {
            id: 'adapted-p0-2-focus-handoff-stage',
            name: '皮肤化有序焦点交棒舞台',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '偏重多焦点顺序切换，转折桥接感弱于列表展开画布',
          },
          {
            id: 'terminal-command-trace',
            name: '终端指令实机回显',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '留给后续实机证据段展示终端输出，此处保持机制概览',
          },
        ],
      },
      {
        id: 'SEG05',
        script_segment_id: 'S05',
        start_s: 28,
        end_s: 35,
        narrative_beat: 'live_proof',
        roll_role: 'b_roll_proof',
        pip_state: 'hidden',
        claim_ref: 'C-PROOF-01',
        trigger_word: '对比前后',
        proof_binding: brief.capability_and_proofs[0].proof,
        visual_route: 'parametric-code',
        visible_action: '双图滑动拉杆横向扫过展示网页去噪前后真实截图',
        selected_mechanism_id: 'shotcard:before-after-slider-scrub',
        candidates: [
          {
            id: 'shotcard:before-after-slider-scrub',
            name: 'before-after-slider-scrub',
            source: 'official-shot-index-157',
            license: 'Apache-2.0',
            attribution: ATTR_SHOTCRAFT,
            decision: 'selected',
            reason: '专为双实拍前后截图对比设计，拉杆扫过直观呈现去噪效果',
          },
          {
            id: 'shotcard:theme-switch-moves',
            name: 'theme-switch-moves',
            source: 'official-shot-index-157',
            license: 'Apache-2.0',
            attribution: ATTR_SHOTCRAFT,
            decision: 'rejected',
            reason: '更偏向明暗主题切换，不如拉杆细扫适合长文结构对照',
          },
          {
            id: 'dual-state-compare',
            name: '双态并排对比板',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '并排小图不如全幅拉杆清晰展示细节文字与代码块',
          },
        ],
      },
      {
        id: 'SEG06',
        script_segment_id: 'S06',
        start_s: 35,
        end_s: 42,
        narrative_beat: 'live_proof',
        roll_role: 'b_roll_proof',
        pip_state: 'hidden',
        claim_ref: 'C-PROOF-02',
        trigger_word: '终端实机',
        proof_binding: brief.capability_and_proofs[1].proof,
        visual_route: 'parametric-code',
        visible_action: '高清实机画面局部推近两倍聚焦终端退出码与输出正文',
        selected_mechanism_id: 'adapted-p0-4-product-capture-cam',
        candidates: [
          {
            id: 'adapted-p0-4-product-capture-cam',
            name: '高清实机推近与凭证安全裁切通用件',
            source: 'official-catalog-42',
            license: 'Apache-2.0',
            attribution: ATTR_CAPTURE_CAM,
            decision: 'selected',
            reason: '支持高清局部推近并保证等效字高可读，专为实机证据设计',
          },
          {
            id: 'interface-spotlight-focus',
            name: '真实界面聚光推近',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '缺少内置凭证安全区间裁切契约，优先采用已适配成品组件',
          },
          {
            id: 'terminal-command-trace',
            name: '终端指令实机回显',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '本段直接展示真实磁盘截图而非模拟终端文本重绘',
          },
        ],
      },
      {
        id: 'SEG07',
        script_segment_id: 'S07',
        start_s: 42,
        end_s: 48,
        narrative_beat: 'cta',
        roll_role: 'a_roll_anchor',
        pip_state: 'hidden',
        visual_route: 'parametric-code',
        visible_action: '步骤清单逐项勾选并定格命令卡片便于截图保存',
        selected_mechanism_id: 'step-checklist-tick',
        candidates: [
          {
            id: 'step-checklist-tick',
            name: '步骤清单逐条勾选',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'selected',
            reason: '以可截图留存的命令与勾选确认稳定收口，停留超过一点五秒',
          },
          {
            id: 'verdict-pill-banner',
            name: '结论胶囊条',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '胶囊信息密度较低，不便展示完整试跑命令要点',
          },
          {
            id: 'evidence-quote-card',
            name: '证据引用卡片',
            source: 'official-catalog-42',
            license: 'MIT',
            decision: 'rejected',
            reason: '引用样式适合举证而非结尾低门槛行动指令',
          },
        ],
      },
    ],
  };

  // 在任何手选或修改分镜前固定原始七段口播，供两阶段独立对账。
  writeJson(path.join(baseDir, 'script-timeline.json'), defuddleManifest.audio_master);
  return { brief, timeline8, timeline4, defuddleManifest };
}

export function emitAllPhase1Fixtures(outDir) {
  const dir = path.resolve(outDir);
  fs.mkdirSync(dir, { recursive: true });

  // 1) V-02 media fixtures
  const ffmpegBin = resolveNativeBinary('ffmpeg');
  const sampleMp4 = path.join(dir, 'sample-12s.mp4');
  if (ffmpegBin) {
    const gen = spawnSync(
      ffmpegBin,
      [
        '-nostdin',
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=12:size=640x360:rate=15',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-shortest',
        sampleMp4,
      ],
      { encoding: 'utf8', shell: false, windowsHide: true, timeout: 30000 }
    );
    if (gen.status !== 0) {
      throw new Error(`Failed to synthesize sample-12s.mp4: ${gen.stderr}`);
    }
  }
  const oversizeMp4 = path.join(dir, 'oversize-151m.mp4');
  const fdOver = fs.openSync(oversizeMp4, 'w');
  try {
    fs.ftruncateSync(fdOver, 151 * 1024 * 1024);
  } finally {
    fs.closeSync(fdOver);
  }
  writeJson(path.join(dir, 'redirect-to-private-dump.json'), {
    id: 'demo-redirect-ssrf',
    title: 'redirect-probe',
    webpage_url: 'https://93.184.216.34/watch?v=demo',
    duration: 24,
    requested_downloads: [
      { url: 'https://127.0.0.1/internal-stream.mp4', ext: 'mp4' },
    ],
  });

  // 2) V-03 & V-04 defuddle fixtures
  const { brief, timeline8, timeline4, defuddleManifest } = buildDefuddleFixturesInDir(dir);
  writeJson(path.join(dir, 'defuddle-brief.json'), brief);
  writeJson(path.join(dir, 'defuddle-timeline-8seg.json'), timeline8);
  writeJson(path.join(dir, 'defuddle-timeline-4seg.json'), timeline4);
  writeJson(path.join(dir, 'defuddle-manifest.json'), defuddleManifest);

  // 3) V-05 legacy-12 & legacy-42
  const legacy12 = {
    schemaVersion: 1,
    project_id: 'legacy-knowledge-12',
    audio_master: {
      duration_sec: 10,
      script_segments: [
        { id: 'S01', start_s: 0, end_s: 5, text: '先看真实耗时对比账单。' },
        { id: 'S02', start_s: 5, end_s: 10, text: '再看三步可执行核查清单。' },
      ],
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
          { id: 'metric-ledger-roll', name: '账单滚数差额卡', source: 'builtin-catalog', license: 'MIT', decision: 'selected', reason: '直接承接数字反差与倍率落定节奏' },
          { id: 'dual-state-compare', name: '双态并排对比板', source: 'builtin-catalog', license: 'MIT', decision: 'rejected', reason: '偏向方案定性对比，数字滚动冲击较弱' },
          { id: 'verdict-pill-banner', name: '结论胶囊条', source: 'builtin-catalog', license: 'MIT', decision: 'rejected', reason: '仅适合收束金句，无法展示前后两笔账单' },
        ],
      },
      {
        id: 'SEG02',
        script_segment_id: 'S02',
        start_s: 5,
        end_s: 10,
        visual_route: 'parametric-code',
        visible_action: '三步清单逐条展开并勾选完成确认态',
        selected_mechanism_id: 'step-checklist-tick',
        candidates: [
          { id: 'step-checklist-tick', name: '步骤清单逐条勾选', source: 'builtin-catalog', license: 'MIT', decision: 'selected', reason: '按序展开三步清单便于观众截屏留存' },
          { id: 'list-to-canvas-flow', name: '列表展开为画布', source: 'builtin-catalog', license: 'MIT', decision: 'rejected', reason: '更适合深度长讲解展开子画布，短口播略重' },
          { id: 'evidence-quote-card', name: '证据引用卡片', source: 'builtin-catalog', license: 'MIT', decision: 'rejected', reason: '单条引文形态难以同时表现三步顺序关系' },
        ],
      },
    ],
  };
  writeJson(path.join(dir, 'legacy-12.json'), legacy12);

  const legacy42 = structuredClone(legacy12);
  legacy42.project_id = 'legacy-knowledge-42';
  legacy42.segments[0].selected_mechanism_id = 'adapted-p0-1-layered-question-1080';
  legacy42.segments[0].candidates[0] = {
    id: 'adapted-p0-1-layered-question-1080',
    name: '竖屏三层视差问题拆解卡',
    source: 'official-catalog-42',
    license: 'MIT',
    decision: 'selected',
    reason: '竖屏三层视差递进展开核心问题，适合纯知识开场',
  };
  writeJson(path.join(dir, 'legacy-42.json'), legacy42);

  // 4) V-07 fake catalog & fake shot-index
  writeJson(path.join(dir, 'fake-catalog.json'), {
    version: '0.0.1-untrusted',
    mechanisms: [{ id: 'metric-ledger-roll', license: 'MIT' }],
  });
  writeJson(path.join(dir, 'fake-shot-index.json'), {
    schemaVersion: 1,
    indexId: 'fake-index',
    itemCount: 0,
    items: [],
  });

  // 5) V-08 bare-manifest
  writeJson(path.join(dir, 'bare-manifest.json'), structuredClone(defuddleManifest));

  // 6) V-09 bad-no-scripts, bad-no-seg-bind, bad-trigger-word
  const badNoScripts = structuredClone(defuddleManifest);
  badNoScripts.audio_master.script_segments = [];
  writeJson(path.join(dir, 'bad-no-scripts.json'), badNoScripts);

  const badNoSegBind = structuredClone(defuddleManifest);
  delete badNoSegBind.segments[0].script_segment_id;
  writeJson(path.join(dir, 'bad-no-seg-bind.json'), badNoSegBind);

  const badTriggerWord = structuredClone(defuddleManifest);
  badTriggerWord.segments[4].trigger_word = '完全不存在的触发词';
  writeJson(path.join(dir, 'bad-trigger-word.json'), badTriggerWord);

  // 7) V-10 bad-decorative-broll, bad-empty-spec, bad-proof-hash, bad-3layer-dup
  const badDecBroll = structuredClone(defuddleManifest);
  delete badDecBroll.segments[4].claim_ref;
  delete badDecBroll.segments[4].proof_binding;
  writeJson(path.join(dir, 'bad-decorative-broll.json'), badDecBroll);

  const badEmptySpec = structuredClone(defuddleManifest);
  badEmptySpec.segments[5].claim_ref = 'C-PROOF-03';
  badEmptySpec.segments[5].proof_binding = {
    proof_type: 'official_spec',
    source_ref: '',
    quote_excerpt: '',
    media_type: 'document',
    observable_outcome: '空条款',
  };
  writeJson(path.join(dir, 'bad-empty-spec.json'), badEmptySpec);

  const badProofHash = structuredClone(defuddleManifest);
  badProofHash.segments[5].proof_binding = {
    ...badProofHash.segments[5].proof_binding,
    sha256: 'f'.repeat(64),
  };
  writeJson(path.join(dir, 'bad-proof-hash.json'), badProofHash);

  const bad3Layer = structuredClone(defuddleManifest);
  bad3Layer.segments[0].headline = '每次复制网页长文总夹带侧边栏和弹窗';
  bad3Layer.segments[0].foreground_text = '每次复制网页长文总夹带侧边栏和弹窗';
  bad3Layer.segments[0].subtitle_text = '每次复制网页长文总夹带侧边栏和弹窗';
  writeJson(path.join(dir, 'bad-3layer-dup.json'), bad3Layer);

  // 8) V-11 legacy-custom-authored
  const legacyCustom = structuredClone(legacy12);
  legacyCustom.segments[0].candidates[0].source = 'custom-authored';
  writeJson(path.join(dir, 'legacy-custom-authored.json'), legacyCustom);

  // 9) V-14 four project dirs: proj-prod, proj-legacy-old, proj-disguised-old, proj-prod-bad-broll
  // 9a) proj-prod
  const projProd = path.join(dir, 'proj-prod');
  initProject({
    dir: projProd,
    title: 'Defuddle 产品宣传片',
    tier: 'express',
    engine: 'remotion',
    contentKind: 'product',
    productBrief: 'product-brief.json',
  });
  const prodBundle = buildDefuddleFixturesInDir(projProd);
  writeJson(path.join(projProd, 'product-brief.json'), prodBundle.brief);
  writeJson(path.join(projProd, 'breakdown.json'), { ok: true });
  advanceProjectStage({ dir: projProd, to: 'breakdown', evidence: path.join(projProd, 'breakdown.json') });
  lockProjectStyle({ dir: projProd, structureId: 'product-value-ab-roll', skinId: 'clean-product-glass' });
  const prodManifestPath = path.join(projProd, 'storyboard-manifest.json');
  writeJson(prodManifestPath, prodBundle.defuddleManifest);
  // Pre-create all planned keyframe & seam PNGs so keyframes-unfilled hits MISSING_SHA256 and keyframes-filled passes!
  const kfFilledPath = path.join(projProd, 'keyframes-filled.json');
  planKeyframes({ manifestPath: prodManifestPath, outPath: kfFilledPath, includeSeams: true });
  const kfFilledDoc = JSON.parse(fs.readFileSync(kfFilledPath, 'utf8'));
  for (const fr of kfFilledDoc.frames) {
    const absImg = path.join(projProd, fr.path);
    fs.mkdirSync(path.dirname(absImg), { recursive: true });
    fs.writeFileSync(absImg, TINY_PNG);
    fr.sha256 = sha256File(absImg);
  }
  writeJson(kfFilledPath, kfFilledDoc);

  // 9b) proj-legacy-old (missing content_kind, zero product artifacts)
  const projLegacyOld = path.join(dir, 'proj-legacy-old');
  initProject({ dir: projLegacyOld, title: '历史纯知识项目', tier: 'express', engine: 'hyperframes' });
  writeJson(path.join(projLegacyOld, 'breakdown.json'), { ok: true });
  advanceProjectStage({ dir: projLegacyOld, to: 'breakdown', evidence: path.join(projLegacyOld, 'breakdown.json') });
  lockProjectStyle({ dir: projLegacyOld, structureId: 'conflict-ledger-60s', skinId: 'warm-editorial' });
  const oldRecPath = path.join(projLegacyOld, PROJECT_RECORD_FILE);
  const oldRec = JSON.parse(fs.readFileSync(oldRecPath, 'utf8'));
  delete oldRec.content_kind;
  writeJson(oldRecPath, oldRec);
  writeJson(path.join(projLegacyOld, 'storyboard.json'), legacy12);

  // 9c) proj-disguised-old (missing content_kind, but has product-brief.json)
  const projDisguised = path.join(dir, 'proj-disguised-old');
  initProject({ dir: projDisguised, title: '伪装旧知识项目', tier: 'express', engine: 'hyperframes' });
  writeJson(path.join(projDisguised, 'breakdown.json'), { ok: true });
  advanceProjectStage({ dir: projDisguised, to: 'breakdown', evidence: path.join(projDisguised, 'breakdown.json') });
  lockProjectStyle({ dir: projDisguised, structureId: 'conflict-ledger-60s', skinId: 'warm-editorial' });
  const disgRecPath = path.join(projDisguised, PROJECT_RECORD_FILE);
  const disgRec = JSON.parse(fs.readFileSync(disgRecPath, 'utf8'));
  delete disgRec.content_kind;
  writeJson(disgRecPath, disgRec);
  writeJson(path.join(projDisguised, 'product-brief.json'), brief);
  writeJson(path.join(projDisguised, 'storyboard.json'), legacy12);

  // 9d) proj-prod-bad-broll (content_kind=product, manifest has decorative B-roll)
  const projBadBroll = path.join(dir, 'proj-prod-bad-broll');
  initProject({
    dir: projBadBroll,
    title: '缺证据 B-roll 产品项目',
    tier: 'express',
    engine: 'remotion',
    contentKind: 'product',
    productBrief: 'product-brief.json',
  });
  const badBrollBundle = buildDefuddleFixturesInDir(projBadBroll);
  writeJson(path.join(projBadBroll, 'product-brief.json'), badBrollBundle.brief);
  writeJson(path.join(projBadBroll, 'breakdown.json'), { ok: true });
  advanceProjectStage({ dir: projBadBroll, to: 'breakdown', evidence: path.join(projBadBroll, 'breakdown.json') });
  lockProjectStyle({ dir: projBadBroll, structureId: 'product-value-ab-roll', skinId: 'clean-product-glass' });
  const badProdManifest = structuredClone(badBrollBundle.defuddleManifest);
  delete badProdManifest.segments[4].claim_ref;
  delete badProdManifest.segments[4].proof_binding;
  writeJson(path.join(projBadBroll, 'storyboard-manifest.json'), badProdManifest);

  // 10) V-15 missing-idx-dir & tampered-cat-dir
  const vcDir = findOfficialVcDir();
  const missingIdxDir = path.join(dir, 'missing-idx-dir');
  const tamperedCatDir = path.join(dir, 'tampered-cat-dir');
  fs.mkdirSync(missingIdxDir, { recursive: true });
  fs.mkdirSync(tamperedCatDir, { recursive: true });
  if (vcDir) {
    fs.copyFileSync(path.join(vcDir, 'catalog.json'), path.join(missingIdxDir, 'catalog.json'));
    fs.copyFileSync(path.join(vcDir, 'shot-cards-index.json'), path.join(tamperedCatDir, 'shot-cards-index.json'));
    const tamCat = JSON.parse(fs.readFileSync(path.join(vcDir, 'catalog.json'), 'utf8'));
    tamCat.components[0].description = `${tamCat.components[0].description || ''}X`;
    writeJson(path.join(tamperedCatDir, 'catalog.json'), tamCat);
  } else {
    writeJson(path.join(missingIdxDir, 'catalog.json'), { version: 'stub', components: [] });
    writeJson(path.join(tamperedCatDir, 'catalog.json'), { version: 'tampered', components: [] });
    writeJson(path.join(tamperedCatDir, 'shot-cards-index.json'), { schemaVersion: 1, items: [] });
  }

  // 11) V-16 license & attribution tampering
  const bad42Lic = structuredClone(defuddleManifest);
  bad42Lic.segments[5].candidates[0].license = 'MIT';
  writeJson(path.join(dir, 'bad-42-apache-as-mit.json'), bad42Lic);

  const bad157Lic = structuredClone(defuddleManifest);
  bad157Lic.segments[4].candidates[0].license = 'MIT';
  writeJson(path.join(dir, 'bad-157-apache-as-mit.json'), bad157Lic);

  const bad42Attr = structuredClone(defuddleManifest);
  bad42Attr.segments[5].candidates[0].attribution = 'Copyright Someone Else';
  writeJson(path.join(dir, 'bad-42-attr-tampered.json'), bad42Attr);

  const bad157Attr = structuredClone(defuddleManifest);
  bad157Attr.segments[4].candidates[0].attribution = '';
  writeJson(path.join(dir, 'bad-157-attr-empty.json'), bad157Attr);

  // 12) P1 empty-shell product-brief fixture & project (W432 repro)
  const malformedBrief = {
    schemaVersion: 1,
    product: {},
    audience_and_scene: {},
    pain_and_cost: { pain_summary: 'x' },
    existing_alternatives: [],
    capability_and_proofs: [],
    why_this_product: {},
    cta: { hold_min_sec: 1.2 },
    production_prefs: structuredClone(brief.production_prefs),
  };
  writeJson(path.join(dir, 'malformed-brief.json'), malformedBrief);

  const projMalformed = path.join(dir, 'proj-prod-malformed-brief');
  initProject({
    dir: projMalformed,
    title: '空壳简报产品项目',
    tier: 'express',
    engine: 'remotion',
    contentKind: 'product',
    productBrief: 'product-brief.json',
  });
  const malBundle = buildDefuddleFixturesInDir(projMalformed);
  writeJson(path.join(projMalformed, 'product-brief.json'), malformedBrief);
  writeJson(path.join(projMalformed, 'breakdown.json'), { ok: true });
  advanceProjectStage({ dir: projMalformed, to: 'breakdown', evidence: path.join(projMalformed, 'breakdown.json') });
  lockProjectStyle({ dir: projMalformed, structureId: 'product-value-ab-roll', skinId: 'clean-product-glass' });
  writeJson(path.join(projMalformed, 'storyboard-manifest.json'), malBundle.defuddleManifest);

  return { dir, vcDir };
}

// CLI mode: --emit-fixtures <dir> (used verbatim by §6.3 acceptance commands V-02..V-17)
const emitFlagIdx = process.argv.indexOf('--emit-fixtures');
if (emitFlagIdx !== -1) {
  const targetDir = process.argv[emitFlagIdx + 1];
  if (!targetDir) {
    console.error('Usage: node tests/phase1-gate-and-recommender.test.mjs --emit-fixtures <dir>');
    process.exit(2);
  }
  const emitted = emitAllPhase1Fixtures(targetDir);
  console.log(JSON.stringify({ ok: true, emittedDir: emitted.dir, officialVcResolved: Boolean(emitted.vcDir) }));
  process.exit(0);
}

test('phase1: item_count 与 high_text_density 校准集覆盖 1/3/4 边界与四并列子句', () => {
  const cal = JSON.parse(fs.readFileSync(CALIBRATION_PATH, 'utf8'));
  for (const c of cal.itemCountCases) {
    const res = computeItemCountAndDensity(c, c.duration_s);
    assert.equal(res.item_count, c.expected_item_count, `${c.id} item_count mismatch`);
    assert.equal(res.high_text_density, c.expected_high_text_density, `${c.id} high_text_density mismatch`);
  }
});

test('phase1: build-brief 支持 8 段 7 拍、4 段核心 4 拍，少于 4 段退 2 报 TOO_FEW_SEGMENTS_FOR_AB_ROLL', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-p1-brief-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { brief, timeline8, timeline4 } = buildDefuddleFixturesInDir(tmp);
  const pbPath = path.join(tmp, 'brief.json');
  const t8Path = path.join(tmp, 't8.json');
  const t4Path = path.join(tmp, 't4.json');
  const t3Path = path.join(tmp, 't3.json');
  writeJson(pbPath, brief);
  writeJson(t8Path, timeline8);
  writeJson(t4Path, timeline4);
  writeJson(t3Path, { schemaVersion: 1, script_segments: timeline4.script_segments.slice(0, 3) });

  const r8 = buildStoryboardBrief({ productBriefPath: pbPath, scriptTimelinePath: t8Path, outPath: path.join(tmp, 'sb8.json') });
  assert.equal(r8.ok, true);
  assert.deepEqual(
    [...new Set(r8.beatsAssigned)],
    ['pain_hook', 'status_quo_cost', 'alternatives_fail', 'capability_turn', 'live_proof', 'why_this_differentiator', 'cta']
  );
  assert.equal(r8.brief.segments[0].item_count, 1);
  assert.equal(r8.brief.segments[2].item_count, 3);
  assert.equal(r8.brief.segments[5].item_count, 4);
  assert.equal(r8.brief.segments[5].high_text_density, true);

  const r4 = buildStoryboardBrief({ productBriefPath: pbPath, scriptTimelinePath: t4Path, outPath: path.join(tmp, 'sb4.json') });
  assert.equal(r4.ok, true);
  assert.deepEqual(r4.beatsAssigned, ['pain_hook', 'capability_turn', 'live_proof', 'cta']);

  const r3 = buildStoryboardBrief({ productBriefPath: pbPath, scriptTimelinePath: t3Path });
  assert.equal(r3.ok, false);
  assert.equal(r3.exitCode, 2);
  assert.equal(r3.code, 'TOO_FEW_SEGMENTS_FOR_AB_ROLL');
});

test('phase1: P1 产品简报完整 Schema 校验（空壳/缺必填子字段/空数组）与 build-brief 共享校验器', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-p1-schema-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { brief, timeline8 } = buildDefuddleFixturesInDir(tmp);
  const t8Path = path.join(tmp, 't8.json');
  writeJson(t8Path, timeline8);

  // 1) W432 空壳简报必须失败并列出多项子字段错误
  const malformed = {
    schemaVersion: 1,
    product: {},
    audience_and_scene: {},
    pain_and_cost: { pain_summary: 'x' },
    existing_alternatives: [],
    capability_and_proofs: [],
    why_this_product: {},
    cta: { hold_min_sec: 1.2 },
    production_prefs: structuredClone(brief.production_prefs),
  };
  const malPath = path.join(tmp, 'malformed.json');
  writeJson(malPath, malformed);
  const malRes = buildStoryboardBrief({ productBriefPath: malPath, scriptTimelinePath: t8Path });
  assert.equal(malRes.ok, false);
  assert.equal(malRes.exitCode, 1);
  assert.equal(malRes.code, 'PRODUCT_BRIEF_INVALID');
  assert.ok(malRes.errors.length >= 10, `Expected >=10 schema errors, got ${malRes.errors.length}`);
  assert.ok(malRes.errors.some((e) => e.message.includes('product.id')));
  assert.ok(malRes.errors.some((e) => e.message.includes('cost_claim_id')));
  assert.ok(malRes.errors.some((e) => e.message.includes('existing_alternatives')));
  assert.ok(malRes.errors.some((e) => e.message.includes('capability_and_proofs')));

  // 2) 缺 product.id
  const noPid = structuredClone(brief);
  delete noPid.product.id;
  const noPidPath = path.join(tmp, 'no-pid.json');
  writeJson(noPidPath, noPid);
  const rNoPid = buildStoryboardBrief({ productBriefPath: noPidPath, scriptTimelinePath: t8Path });
  assert.equal(rNoPid.ok, false);
  assert.equal(rNoPid.code, 'PRODUCT_BRIEF_INVALID');
  assert.ok(rNoPid.errors.some((e) => e.message.includes('product.id')));

  // 3) 缺 cost_claim_id 与 methodology_or_source
  const noCost = structuredClone(brief);
  delete noCost.pain_and_cost.cost_claim_id;
  delete noCost.pain_and_cost.cost_evidence.methodology_or_source;
  const noCostPath = path.join(tmp, 'no-cost.json');
  writeJson(noCostPath, noCost);
  const rNoCost = buildStoryboardBrief({ productBriefPath: noCostPath, scriptTimelinePath: t8Path });
  assert.equal(rNoCost.ok, false);
  assert.ok(rNoCost.errors.some((e) => e.message.includes('cost_claim_id')));
  assert.ok(rNoCost.errors.some((e) => e.message.includes('methodology_or_source')));

  // 4) 空 existing_alternatives
  const noAlt = structuredClone(brief);
  noAlt.existing_alternatives = [];
  const noAltPath = path.join(tmp, 'no-alt.json');
  writeJson(noAltPath, noAlt);
  const rNoAlt = buildStoryboardBrief({ productBriefPath: noAltPath, scriptTimelinePath: t8Path });
  assert.equal(rNoAlt.ok, false);
  assert.ok(rNoAlt.errors.some((e) => e.message.includes('existing_alternatives')));

  // 5) capability_and_proofs 缺 proof.observable_outcome
  const noOut = structuredClone(brief);
  delete noOut.capability_and_proofs[0].proof.observable_outcome;
  const noOutPath = path.join(tmp, 'no-out.json');
  writeJson(noOutPath, noOut);
  const rNoOut = buildStoryboardBrief({ productBriefPath: noOutPath, scriptTimelinePath: t8Path });
  assert.equal(rNoOut.ok, false);
  assert.ok(rNoOut.errors.some((e) => e.message.includes('observable_outcome')));
});

test('phase1: P2-4 两张独立 real_capture 图片不得被误判为 before_screenshot/after_screenshot', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-p24-assets-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { brief, timeline8 } = buildDefuddleFixturesInDir(tmp);
  const t8Path = path.join(tmp, 't8.json');
  writeJson(t8Path, timeline8);

  const twoIndependentImgs = structuredClone(brief);
  twoIndependentImgs.capability_and_proofs = [
    {
      claim_id: 'C-IMG-01',
      capability_statement: '终端单命令离线抽取网页并输出标准标题',
      proof: {
        proof_type: 'real_capture',
        asset_rel_path: 'proofs/cli-capture.png',
        media_type: 'image',
        observable_outcome: '单条命令返回退出码零并输出标准文档',
      },
    },
    {
      claim_id: 'C-IMG-02',
      capability_statement: '导出文档可在本地编辑器完整渲染代码块',
      proof: {
        proof_type: 'real_capture',
        asset_rel_path: 'proofs/after-clean.png',
        media_type: 'image',
        observable_outcome: '代码块高亮与缩进原样保留无错乱',
      },
    },
  ];
  const indPath = path.join(tmp, 'two-ind-imgs.json');
  writeJson(indPath, twoIndependentImgs);
  const rInd = buildStoryboardBrief({ productBriefPath: indPath, scriptTimelinePath: t8Path });
  assert.equal(rInd.ok, true, JSON.stringify(rInd));
  for (const seg of rInd.brief.segments) {
    assert.ok(seg.available_assets.includes('product_screenshot'));
    assert.equal(seg.available_assets.includes('before_screenshot'), false);
    assert.equal(seg.available_assets.includes('after_screenshot'), false);
  }

  // 对照：含 before_after_screenshot 成对路径的简报应正常推导 before/after 槽位
  const pairedPath = path.join(tmp, 'paired-brief.json');
  writeJson(pairedPath, brief);
  const rPaired = buildStoryboardBrief({ productBriefPath: pairedPath, scriptTimelinePath: t8Path });
  assert.equal(rPaired.ok, true);
  assert.ok(rPaired.brief.segments[0].available_assets.includes('before_screenshot'));
  assert.ok(rPaired.brief.segments[0].available_assets.includes('after_screenshot'));
});

test('phase1: P2-1 纯知识分镜携带 host_mode 不被误判为产品特征（legacy-knowledge 与 project-ctl 均放行）', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-p21-hostmode-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  emitAllPhase1Fixtures(tmp);

  const legacyWithHost = JSON.parse(fs.readFileSync(path.join(tmp, 'legacy-12.json'), 'utf8'));
  legacyWithHost.host_mode = 'voice_anchor_stage';
  const manifestPath = path.join(tmp, 'legacy-with-host-mode.json');
  writeJson(manifestPath, legacyWithHost);

  const gateRes = runComponentGate({
    manifestPath,
    mode: 'legacy-knowledge',
    catalogPath: BUILTIN_CATALOG_PATH,
  });
  assert.equal(gateRes.ok, true, JSON.stringify(gateRes.errors));
  assert.equal(gateRes.exitCode, 0);

  const projDir = path.join(tmp, 'proj-legacy-hostmode');
  initProject({ dir: projDir, title: '纯知识带 host_mode 项目', tier: 'express', engine: 'hyperframes' });
  writeJson(path.join(projDir, 'breakdown.json'), { ok: true });
  advanceProjectStage({ dir: projDir, to: 'breakdown', evidence: path.join(projDir, 'breakdown.json') });
  lockProjectStyle({ dir: projDir, structureId: 'conflict-ledger-60s', skinId: 'warm-editorial' });
  const recPath = path.join(projDir, PROJECT_RECORD_FILE);
  const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
  delete rec.content_kind;
  writeJson(recPath, rec);
  const evPath = path.join(projDir, 'storyboard.json');
  writeJson(evPath, legacyWithHost);

  const advRes = advanceProjectStage({ dir: projDir, to: 'plan', evidence: evPath });
  assert.equal(advRes.ok, true, JSON.stringify(advRes));
  assert.equal(advRes.stage, 'plan');
});

test('phase1: flywheel-digest 地址守卫、阶段 B 落地直链核验、体积超限与 JSONL 原子账本', async (t) => {
  const cal = JSON.parse(fs.readFileSync(CALIBRATION_PATH, 'utf8'));
  for (const url of cal.ssrfBlockedSamples) {
    const res = await validateInputUrl(url, {
      lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    assert.equal(res.ok, false, `Expected blocked URL: ${url}`);
    assert.equal(res.code, 'FLYWHEEL_UNSAFE_URL_BLOCKED');
  }
  assert.equal(isBlockedIpAddress('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedIpAddress('::ffff:7f00:1'), true);
  assert.equal(isBlockedIpAddress('100.64.10.2'), true);
  assert.equal(isBlockedIpAddress('93.184.216.34'), false);

  const stageBBlocked = await validateResolvedMediaMetadata(
    {
      webpage_url: 'https://example.com/v',
      requested_downloads: [{ url: 'https://[::ffff:127.0.0.1]/secret.mp4' }],
    },
    { lookupFn: async () => [{ address: '93.184.216.34', family: 4 }] }
  );
  assert.equal(stageBBlocked.ok, false);
  assert.equal(stageBBlocked.code, 'FLYWHEEL_UNSAFE_URL_BLOCKED');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-p1-fw-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const ledgerFile = path.join(tmp, 'pattern-inbox.jsonl');
  const rec = appendLedgerRecord(ledgerFile, { kind: 'note', text: '测试条目' });
  assert.ok(rec.event_id && /^[0-9a-f]{8}$/.test(rec.crc32));
  const rows = readLedgerRecords(ledgerFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].validCrc, true);

  // Oversize sparse file -> FLYWHEEL_MEDIA_TOO_LARGE
  const oversize = path.join(tmp, 'oversize.mp4');
  const fd = fs.openSync(oversize, 'w');
  fs.ftruncateSync(fd, 151 * 1024 * 1024);
  fs.closeSync(fd);
  const overRes = await runFlywheelDigest({
    sourceAdapter: 'direct-input',
    file: oversize,
    outDir: path.join(tmp, 'fw-out'),
  });
  assert.equal(overRes.ok, false);
  assert.equal(overRes.exitCode, 1);
  assert.equal(overRes.code, 'FLYWHEEL_MEDIA_TOO_LARGE');

  // If ffmpeg is present, run full L0 local file test + validate 14-dim breakdown + assert zero dcs-flywheel-* leftovers
  const ffmpegBin = resolveNativeBinary('ffmpeg');
  if (ffmpegBin) {
    const sampleMp4 = path.join(tmp, 'sample.mp4');
    const gen = spawnSync(
      ffmpegBin,
      [
        '-nostdin', '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=10',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
        sampleMp4,
      ],
      { encoding: 'utf8', shell: false, windowsHide: true, timeout: 30000 }
    );
    if (gen.status === 0) {
      const beforeLeftovers = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('dcs-flywheel-'));
      const digRes = await runFlywheelDigest({
        sourceAdapter: 'direct-input',
        file: sampleMp4,
        outDir: path.join(tmp, 'fw-ok'),
      });
      assert.equal(digRes.ok, true, JSON.stringify(digRes));
      assert.equal(digRes.rights.media_reused, false);
      const val = validateBreakdownFile({ file: digRes.breakdownPath });
      assert.equal(val.ok, true, JSON.stringify(val.errors));
      assert.equal(val.stats.craftAnatomyValidated, true);
      const afterLeftovers = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('dcs-flywheel-'));
      assert.equal(afterLeftovers.length, beforeLeftovers.length, 'os.tmpdir() 不得残留 dcs-flywheel-*');
    }
  }
});

test('phase1: component-gate 强制 --catalog、Canonical JSON 哈希白名单、CRLF 容错、未知参数退 2 与零 Symbol 后门', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-p1-gate-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  emitAllPhase1Fixtures(tmp);

  // V-06: JS direct call & CLI both require --catalog
  const jsNoCat = runComponentGate({
    manifestPath: path.join(tmp, 'legacy-12.json'),
    mode: 'legacy-knowledge',
  });
  assert.equal(jsNoCat.ok, false);
  assert.equal(jsNoCat.exitCode, 1);
  assert.ok(jsNoCat.errors.some((e) => e.code === 'CATALOG_REQUIRED'));

  // Reject --extra-catalog with exit code 2
  const extraProc = spawnSync(
    process.execPath,
    [GATE_SCRIPT, 'check', '--manifest', path.join(tmp, 'legacy-12.json'), '--catalog', BUILTIN_CATALOG_PATH, '--extra-catalog', path.join(tmp, 'fake-catalog.json'), '--json'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(extraProc.status, 2);

  // V-05 ③: omitting --mode with builtin 12 catalog yields CATALOG_ROLE_MISMATCH_FOR_PRODUCT_MODE THEN PRODUCT_BRIEF_REQUIRED_FOR_AB_ROLL
  const v05Third = runComponentGate({
    manifestPath: path.join(tmp, 'legacy-12.json'),
    catalogPath: BUILTIN_CATALOG_PATH,
  });
  assert.equal(v05Third.ok, false);
  const codes = v05Third.errors.map((e) => e.code);
  const idxRole = codes.indexOf('CATALOG_ROLE_MISMATCH_FOR_PRODUCT_MODE');
  const idxBrief = codes.indexOf('PRODUCT_BRIEF_REQUIRED_FOR_AB_ROLL');
  assert.ok(idxRole >= 0 && idxBrief > idxRole, `Expected role mismatch before missing brief, got ${JSON.stringify(codes)}`);

  // V-07 ①: untrusted catalog digest
  const fakeCatRes = runComponentGate({
    manifestPath: path.join(tmp, 'legacy-12.json'),
    mode: 'legacy-knowledge',
    catalogPath: path.join(tmp, 'fake-catalog.json'),
  });
  assert.equal(fakeCatRes.ok, false);
  assert.ok(fakeCatRes.errors.some((e) => e.code === 'UNTRUSTED_CATALOG_DIGEST'));

  // V-11 ②: custom-authored disabled in Phase 1
  const customRes = runComponentGate({
    manifestPath: path.join(tmp, 'legacy-custom-authored.json'),
    mode: 'legacy-knowledge',
    catalogPath: BUILTIN_CATALOG_PATH,
  });
  assert.equal(customRes.ok, false);
  assert.ok(customRes.errors.some((e) => e.code === 'CUSTOM_AUTHORED_DISABLED_PHASE1'));

  // CRLF + 4-space copy of builtin 12 catalog produces identical canonical SHA-256 and passes
  const raw12 = JSON.parse(fs.readFileSync(BUILTIN_CATALOG_PATH, 'utf8'));
  const crlf12Path = path.join(tmp, 'crlf-12.json');
  fs.writeFileSync(crlf12Path, JSON.stringify(raw12, null, 4).replace(/\n/g, '\r\n'), 'utf8');
  assert.equal(canonicalJsonSha256(crlf12Path).sha256, canonicalJsonSha256(BUILTIN_CATALOG_PATH).sha256);
  const crlfOk = runComponentGate({
    manifestPath: path.join(tmp, 'legacy-12.json'),
    mode: 'legacy-knowledge',
    catalogPath: crlf12Path,
  });
  assert.equal(crlfOk.ok, true, JSON.stringify(crlfOk.errors));

  // Pure validateCatalogEntryCompliance rejects containsThirdPartyMedia=true
  const thirdPartyRes = validateCatalogEntryCompliance(
    { id: 'bad-media', license: 'MIT', provenance: { containsThirdPartyMedia: true } },
    'SEG01'
  );
  assert.equal(thirdPartyRes.ok, false);
  assert.ok(thirdPartyRes.errors.some((e) => e.code === 'CATALOG_THIRD_PARTY_MEDIA_BLOCKED'));
});

test('phase1: 官方组件与 157 索引端到端推荐、门禁、project-ctl 防伪装、新 4 组件与 Apache 署名校验（检测到官方资产时执行）', (t) => {
  const vcDir = findOfficialVcDir();
  if (!vcDir) {
    t.skip('Standalone run without dsbot-hive templates/video-components; full cross-skill checks run via V-01..V-17');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-p1-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  emitAllPhase1Fixtures(tmp);

  const cat42 = path.join(vcDir, 'catalog.json');
  const idx157 = path.join(vcDir, 'shot-cards-index.json');
  const pb = path.join(tmp, 'defuddle-brief.json');

  // Builtin-12 catalog rejected by recommender with RECOMMEND_REQUIRES_FULL_CATALOG (+ legacyCode alias)
  const sbPath = path.join(tmp, 'sb8.json');
  buildStoryboardBrief({
    productBriefPath: pb,
    scriptTimelinePath: path.join(tmp, 'defuddle-timeline-8seg.json'),
    outPath: sbPath,
  });
  const bad12Rec = recommendComponents({
    briefPath: sbPath,
    catalogPath: BUILTIN_CATALOG_PATH,
    shotIndexPath: idx157,
  });
  assert.equal(bad12Rec.ok, false);
  assert.equal(bad12Rec.code, 'RECOMMEND_REQUIRES_FULL_CATALOG');
  assert.equal(bad12Rec.legacyCode, 'RECOMMEND_REQUIRES_FULL_42_CATALOG');
  const d1 = path.join(tmp, 'draft1.json');
  const d2 = path.join(tmp, 'draft2.json');
  const r1 = recommendComponents({ briefPath: sbPath, catalogPath: cat42, shotIndexPath: idx157, emitManifestDraftPath: d1 });
  const r2 = recommendComponents({ briefPath: sbPath, catalogPath: cat42, shotIndexPath: idx157, emitManifestDraftPath: d2 });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r2.ok, true);
  assert.equal(fs.readFileSync(d1, 'utf8'), fs.readFileSync(d2, 'utf8'), '重跑两次推荐草稿必须完全一致');
  const denseDraft = JSON.parse(fs.readFileSync(d1, 'utf8')).segments[5];
  assert.equal(denseDraft.item_count, 4);
  assert.equal(denseDraft.high_text_density, true);
  assert.equal(denseDraft.bullet_items.length, 4);
  const denseRec = r1.recommendations[5];
  assert.equal(denseRec.high_text_density, true);
  assert.equal(denseRec.pip_state, 'hidden');
  assert.ok(denseRec.top3.every((c) => c.requires3dPerspective === false), '高密文本段必须过滤全部 3D 透视组件');

  // V-04: required_attributions includes both adapted-p0-4-product-capture-cam & shotcard:before-after-slider-scrub
  const v04 = runComponentGate({
    manifestPath: path.join(tmp, 'defuddle-manifest.json'),
    productBriefPath: pb,
    catalogPath: cat42,
    shotIndexPath: idx157,
  });
  assert.equal(v04.ok, true, JSON.stringify(v04.errors));
  const attrMap = new Map(v04.required_attributions.map((a) => [a.id, a.attribution]));
  assert.equal(attrMap.get('adapted-p0-4-product-capture-cam'), ATTR_CAPTURE_CAM);
  assert.equal(attrMap.get('shotcard:before-after-slider-scrub'), ATTR_SHOTCRAFT);

  // V-14 ④: disguised legacy project containing product-brief.json fails closed with ZERO write
  const disgDir = path.join(tmp, 'proj-disguised-old');
  const beforeRec = fs.readFileSync(path.join(disgDir, PROJECT_RECORD_FILE), 'utf8');
  const disgRes = advanceProjectStage({ dir: disgDir, to: 'plan', evidence: path.join(disgDir, 'storyboard.json') });
  assert.equal(disgRes.ok, false);
  assert.equal(disgRes.code, 'LEGACY_PROJECT_CONTAINS_PRODUCT_ARTIFACTS');
  assert.equal(fs.readFileSync(path.join(disgDir, PROJECT_RECORD_FILE), 'utf8'), beforeRec);

  // V-16: license & attribution tampering
  for (const [fname, expectedCode] of [
    ['bad-42-apache-as-mit.json', 'LICENSE_LABEL_MISMATCH'],
    ['bad-157-apache-as-mit.json', 'LICENSE_LABEL_MISMATCH'],
    ['bad-42-attr-tampered.json', 'APACHE_ATTRIBUTION_TAMPERED'],
    ['bad-157-attr-empty.json', 'APACHE_ATTRIBUTION_TAMPERED'],
  ]) {
    const r = runComponentGate({
      manifestPath: path.join(tmp, fname),
      productBriefPath: pb,
      catalogPath: cat42,
      shotIndexPath: idx157,
    });
    assert.equal(r.ok, false, `${fname} should fail`);
    assert.ok(r.errors.some((e) => e.code === expectedCode), `${fname} expected ${expectedCode}, got ${JSON.stringify(r.errors)}`);
  }

  // P1 端到端回归：空壳简报 + 缺子字段简报 + 越权 claim_ref 均在 component-gate 与 project-ctl 被拦且零写盘
  const malGate = runComponentGate({
    manifestPath: path.join(tmp, 'defuddle-manifest.json'),
    productBriefPath: path.join(tmp, 'malformed-brief.json'),
    catalogPath: cat42,
    shotIndexPath: idx157,
  });
  assert.equal(malGate.ok, false);
  assert.equal(malGate.exitCode, 1);
  assert.ok(malGate.errors.some((e) => e.code === 'PRODUCT_BRIEF_INVALID'));
  const claimNotFoundSegs = malGate.errors.filter((e) => e.code === 'CLAIM_REF_NOT_FOUND_IN_BRIEF').map((e) => e.segmentId);
  assert.deepEqual(claimNotFoundSegs, ['SEG02', 'SEG05', 'SEG06']);

  // 正常简报但 manifest 引用不存在的 claim_ref -> CLAIM_REF_NOT_FOUND_IN_BRIEF
  const badClaimManifest = JSON.parse(fs.readFileSync(path.join(tmp, 'defuddle-manifest.json'), 'utf8'));
  badClaimManifest.segments[4].claim_ref = 'C-UNKNOWN-999';
  const badClaimPath = path.join(tmp, 'bad-claim-ref-manifest.json');
  writeJson(badClaimPath, badClaimManifest);
  const badClaimGate = runComponentGate({
    manifestPath: badClaimPath,
    productBriefPath: pb,
    catalogPath: cat42,
    shotIndexPath: idx157,
  });
  assert.equal(badClaimGate.ok, false);
  assert.ok(badClaimGate.errors.some((e) => e.code === 'CLAIM_REF_NOT_FOUND_IN_BRIEF' && e.segmentId === 'SEG05'));

  // 简报内某条 proof 缺 observable_outcome -> 既报 PRODUCT_BRIEF_INVALID，也不得算作有效 claim
  const partialBrief = JSON.parse(fs.readFileSync(pb, 'utf8'));
  delete partialBrief.capability_and_proofs[0].proof.observable_outcome;
  const partialBriefPath = path.join(tmp, 'partial-proof-brief.json');
  writeJson(partialBriefPath, partialBrief);
  const partialGate = runComponentGate({
    manifestPath: path.join(tmp, 'defuddle-manifest.json'),
    productBriefPath: partialBriefPath,
    catalogPath: cat42,
    shotIndexPath: idx157,
  });
  assert.equal(partialGate.ok, false);
  assert.ok(partialGate.errors.some((e) => e.code === 'PRODUCT_BRIEF_INVALID' && e.message.includes('observable_outcome')));
  assert.ok(partialGate.errors.some((e) => e.code === 'CLAIM_REF_NOT_FOUND_IN_BRIEF' && e.segmentId === 'SEG05'));

  // project-ctl advance --to plan 面对空壳 product-brief.json 必须退 1、不推进阶段且零写盘
  const malProjDir = path.join(tmp, 'proj-prod-malformed-brief');
  const beforeMalRec = fs.readFileSync(path.join(malProjDir, PROJECT_RECORD_FILE), 'utf8');
  const malAdv = advanceProjectStage({
    dir: malProjDir,
    to: 'plan',
    evidence: path.join(malProjDir, 'storyboard-manifest.json'),
    catalogPath: cat42,
    shotIndexPath: idx157,
  });
  assert.equal(malAdv.ok, false);
  assert.equal(malAdv.exitCode, 1);
  assert.equal(malAdv.code, 'COMPONENT_GATE_FAILED');
  assert.ok(malAdv.errors.some((e) => e.code === 'PRODUCT_BRIEF_INVALID'));
  assert.ok(malAdv.errors.some((e) => e.code === 'CLAIM_REF_NOT_FOUND_IN_BRIEF'));
  assert.equal(fs.readFileSync(path.join(malProjDir, PROJECT_RECORD_FILE), 'utf8'), beforeMalRec);
  assert.equal(JSON.parse(beforeMalRec).stage, 'breakdown');

  // W448 / W2195: 兼容官方 46、51、55 目录，验证既有 4 个自编 MIT 组件通过门禁与 3D 高密过滤
  const catDoc = JSON.parse(fs.readFileSync(cat42, 'utf8'));
  const expectedCatalogCount = catDoc.components.length;
  assert.ok([42, 46, 51, 55].includes(expectedCatalogCount));
  if (expectedCatalogCount !== 42) {
    const expectedCatalogId = `dsbot-hive-video-components-${expectedCatalogCount}`;
    assert.equal(v04.catalogId, expectedCatalogId);
    assert.equal(v04.catalogCount, expectedCatalogCount);
    const w448Manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'defuddle-manifest.json'), 'utf8'));
    w448Manifest.segments[0].selected_mechanism_id = 'original-p1-card-wall-backdrop';
    w448Manifest.segments[0].candidates[0] = {
      id: 'original-p1-card-wall-backdrop',
      name: '透视慢滚多卡背景墙（CardWallBackdrop）',
      source: `official-catalog-${expectedCatalogCount}`,
      license: 'MIT',
      decision: 'selected',
      reason: '透视慢漂背景墙配合径向磨砂护眼，开场三秒建立产品多模块视觉空间',
    };
    w448Manifest.segments[1].selected_mechanism_id = 'original-p1-big-number-highlight';
    w448Manifest.segments[1].candidates[0] = {
      id: 'original-p1-big-number-highlight',
      name: '色块大数字高亮卡（BigNumberHighlight）',
      source: `official-catalog-${expectedCatalogCount}`,
      license: 'MIT',
      decision: 'selected',
      reason: '高对比色块大数字与底部诚实口径注记直观兑现手工清洗耗时代价',
    };
    w448Manifest.segments[3].selected_mechanism_id = 'original-p1-node-converge-flow';
    w448Manifest.segments[3].candidates[0] = {
      id: 'original-p1-node-converge-flow',
      name: '多源节点汇流拓扑图（NodeConvergeFlow）',
      source: `official-catalog-${expectedCatalogCount}`,
      license: 'MIT',
      decision: 'selected',
      reason: '多源节点经贝塞尔曲线汇入离线中枢，清晰表达结构汇聚转折',
    };
    w448Manifest.segments[6].selected_mechanism_id = 'original-p1-step-pill-progress';
    w448Manifest.segments[6].candidates[0] = {
      id: 'original-p1-step-pill-progress',
      name: '安全区步骤胶囊指示器（StepPillProgress）',
      source: `official-catalog-${expectedCatalogCount}`,
      license: 'MIT',
      decision: 'selected',
      reason: '离散安全区步骤胶囊收束三步离线核验路径，结尾清晰定格便于保存',
    };
    const w448Path = path.join(tmp, 'w448-four-new-manifest.json');
    writeJson(w448Path, w448Manifest);
    const w448Gate = runComponentGate({
      manifestPath: w448Path,
      productBriefPath: pb,
      catalogPath: cat42,
      shotIndexPath: idx157,
    });
    assert.equal(w448Gate.ok, true, JSON.stringify(w448Gate.errors));
    assert.equal(w448Gate.catalogId, expectedCatalogId);
    assert.equal(w448Gate.catalogCount, expectedCatalogCount);
    assert.ok(
      denseRec.top3.every((c) => c.id !== 'original-p1-card-wall-backdrop'),
      '高密文本段不得推荐带 3D 透视的 original-p1-card-wall-backdrop'
    );
  }
});

test('phase1-v071: 白名单 51 目录（v0.7.0）5 个新增 MIT 双栈原语在 remotion/hyperframes 双引擎下 Top-3 命中与 plan/keyframes 门禁全通', (t) => {
  // 1. 核验正式官方白名单 assets/official-catalog-hashes.json 含 dsbot-hive-video-components-51 且保留历史 12/42/46
  const hashesPathProd = path.join(ROOT, 'assets', 'official-catalog-hashes.json');
  const hashesDoc = JSON.parse(fs.readFileSync(hashesPathProd, 'utf8'));
  assert.equal(hashesDoc.version, '0.5.0');
  const cat51Entry = hashesDoc.trustedCatalogs.find((e) => e.id === 'dsbot-hive-video-components-51');
  assert.ok(cat51Entry, 'official-catalog-hashes.json 必须登记 dsbot-hive-video-components-51');
  assert.equal(cat51Entry.kind, 'official-51');
  assert.equal(cat51Entry.version, '0.7.0');
  assert.equal(cat51Entry.itemCount, 51);
  assert.match(cat51Entry.canonicalSha256, /^[0-9a-f]{64}$/);
  assert.ok(hashesDoc.trustedCatalogs.some((e) => e.id === 'dcs-builtin-mechanisms-12'));
  assert.ok(hashesDoc.trustedCatalogs.some((e) => e.id === 'dsbot-hive-video-components-42'));
  assert.ok(hashesDoc.trustedCatalogs.some((e) => e.id === 'dsbot-hive-video-components-46'));

  // 2. 构造自包含 51 组件目录 + 镜头索引验证双引擎 Top-3 命中与 actionScore 17..20 及 plan/keyframes 退出 0
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-v071-51-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  emitAllPhase1Fixtures(tmp);

  const fiveNewEntries = [
    {
      id: 'blind-slot-reveal-matrix',
      name: '盲盒空槽·挂词模糊揭晓矩阵（BlindSlotRevealMatrix）',
      group: '清单对比与逐项揭晓',
      mode: 'parametric-code',
      audio: false,
      license: 'MIT',
      provenance: { origin: 'cleanroom-authored', license: 'MIT', attribution: 'Copyright (c) 2026 OldBulls', containsThirdPartyMedia: false },
      recommendProfile: {
        componentRole: 'segment-scene',
        durationSec: { min: 3.6, typical: 5.8, max: 11.0 },
        requiredAssets: [],
        engineRequirements: { engines: ['remotion', 'hyperframes'], requires3dPerspective: false },
        supportedBeats: ['capability_turn', 'why_this_differentiator', 'cta'],
        rollCompatibility: ['a_roll_anchor', 'b_roll_proof', 'ab_bridge'],
        relationalAction: 'blind_slot_checklist_reveal',
        hostPipPolicy: 'force_hidden_dense',
        dedupScope: 'unique-structure',
        readabilityAndAudioContract: { minBodyFontPx: 26, maxHeadlineChars: 14, maxItems: 5, safeZone20x9: true, forbidThreeLayerDup: true, emitsBgmMuteRanges: false },
      },
    },
    {
      id: 'strike-to-rulebook-ledger',
      name: '误区划线剔除·规范表实时入库台（StrikeToRulebookLedger）',
      group: '双态反差对比',
      mode: 'parametric-code',
      audio: false,
      license: 'MIT',
      provenance: { origin: 'cleanroom-authored', license: 'MIT', attribution: 'Copyright (c) 2026 OldBulls', containsThirdPartyMedia: false },
      recommendProfile: {
        componentRole: 'segment-scene',
        durationSec: { min: 3.5, typical: 5.5, max: 10.5 },
        requiredAssets: [],
        engineRequirements: { engines: ['remotion', 'hyperframes'], requires3dPerspective: false },
        supportedBeats: ['alternatives_fail', 'capability_turn', 'cta'],
        rollCompatibility: ['a_roll_anchor', 'ab_bridge', 'b_roll_proof'],
        relationalAction: 'strike_to_rulebook_checklist',
        hostPipPolicy: 'force_hidden_dense',
        dedupScope: 'unique-structure',
        readabilityAndAudioContract: { minBodyFontPx: 26, maxHeadlineChars: 16, maxItems: 4, safeZone20x9: true, forbidThreeLayerDup: true, emitsBgmMuteRanges: false },
      },
    },
    {
      id: 'wallclock-milestone-sprint',
      name: '真实壁钟跳字·多节点冲刺时间轴（WallclockMilestoneSprint）',
      group: '时间轴与阶梯演进',
      mode: 'parametric-code',
      audio: false,
      license: 'MIT',
      provenance: { origin: 'cleanroom-authored', license: 'MIT', attribution: 'Copyright (c) 2026 OldBulls', containsThirdPartyMedia: false },
      recommendProfile: {
        componentRole: 'segment-scene',
        durationSec: { min: 3.8, typical: 6.0, max: 12.0 },
        requiredAssets: [],
        engineRequirements: { engines: ['remotion', 'hyperframes'], requires3dPerspective: false },
        supportedBeats: ['status_quo_cost', 'live_proof', 'why_this_differentiator'],
        rollCompatibility: ['b_roll_proof', 'ab_bridge'],
        relationalAction: 'wallclock_sprint_metric_timeline',
        hostPipPolicy: 'force_hidden_dense',
        dedupScope: 'unique-structure',
        readabilityAndAudioContract: { minBodyFontPx: 24, maxHeadlineChars: 14, maxItems: 6, safeZone20x9: true, forbidThreeLayerDup: true, emitsBgmMuteRanges: false },
      },
    },
    {
      id: 'detour-vs-direct-path-stage',
      name: '绕路旧范式压暗·直达最短路径矢量台（DetourVsDirectPathStage）',
      group: '双态反差对比',
      mode: 'parametric-code',
      audio: false,
      license: 'MIT',
      provenance: { origin: 'cleanroom-authored', license: 'MIT', attribution: 'Copyright (c) 2026 OldBulls', containsThirdPartyMedia: false },
      recommendProfile: {
        componentRole: 'segment-scene',
        durationSec: { min: 3.0, typical: 4.8, max: 9.0 },
        requiredAssets: [],
        engineRequirements: { engines: ['remotion', 'hyperframes'], requires3dPerspective: false },
        supportedBeats: ['alternatives_fail', 'capability_turn', 'why_this_differentiator', 'cta'],
        rollCompatibility: ['ab_bridge', 'a_roll_anchor', 'b_roll_proof'],
        relationalAction: 'detour_vs_direct_verdict_vector',
        hostPipPolicy: 'force_hidden_dense',
        dedupScope: 'unique-structure',
        readabilityAndAudioContract: { minBodyFontPx: 24, maxHeadlineChars: 14, maxItems: 4, safeZone20x9: true, forbidThreeLayerDup: true, emitsBgmMuteRanges: false },
      },
    },
    {
      id: 'synced-excerpt-metric-plaque',
      name: '原文逐句高亮·联动指标滚数双联台（SyncedExcerptMetricPlaque）',
      group: '证据出处引用卡',
      mode: 'parametric-code',
      audio: false,
      license: 'MIT',
      provenance: { origin: 'cleanroom-authored', license: 'MIT', attribution: 'Copyright (c) 2026 OldBulls', containsThirdPartyMedia: false },
      recommendProfile: {
        componentRole: 'segment-scene',
        durationSec: { min: 3.2, typical: 5.2, max: 10.5 },
        requiredAssets: ['quote_source_doc'],
        engineRequirements: { engines: ['remotion', 'hyperframes'], requires3dPerspective: false },
        supportedBeats: ['status_quo_cost', 'live_proof', 'why_this_differentiator'],
        rollCompatibility: ['b_roll_proof'],
        relationalAction: 'synced_excerpt_metric_plaque',
        hostPipPolicy: 'force_hidden_dense',
        dedupScope: 'unique-structure',
        readabilityAndAudioContract: { minBodyFontPx: 24, maxHeadlineChars: 22, maxItems: 5, safeZone20x9: true, forbidThreeLayerDup: true, emitsBgmMuteRanges: false },
      },
    },
  ];

  // 用官方内置目录作为基础，补足至 51 条构造自包含官方 51 夹具（同时在检测到真实 51 目录时也直接对真实正式白名单复跑）
  const builtinCat = JSON.parse(fs.readFileSync(BUILTIN_CATALOG_PATH, 'utf8'));
  const padEntries = [];
  for (let i = 0; i < 46; i += 1) {
    const base = builtinCat.mechanisms[i % builtinCat.mechanisms.length];
    padEntries.push({
      id: i < 12 ? base.id : `filler-mit-comp-${String(i).padStart(2, '0')}`,
      name: `${base.name}#${i}`,
      group: base.group,
      mode: 'parametric-code',
      audio: false,
      license: 'MIT',
      provenance: { origin: 'cleanroom-authored', license: 'MIT', attribution: 'Copyright (c) 2026 OldBulls', containsThirdPartyMedia: false },
      recommendProfile: {
        componentRole: i === 10 ? 'transition' : 'segment-scene',
        durationSec: { min: 1.5, typical: 3.0, max: 6.0 },
        requiredAssets: [],
        engineRequirements: { engines: ['remotion'], requires3dPerspective: false },
        supportedBeats: ['pain_hook'],
        rollCompatibility: ['a_roll_anchor'],
        relationalAction: 'generic_anchor_card',
        hostPipPolicy: 'allow_corner',
        dedupScope: 'repeatable-carrier',
        readabilityAndAudioContract: { minBodyFontPx: 24, maxHeadlineChars: 14, maxItems: 3, safeZone20x9: true, forbidThreeLayerDup: true, emitsBgmMuteRanges: false },
      },
    });
  }
  const synthCat51Path = path.join(tmp, 'catalog-51-synth.json');
  writeJson(synthCat51Path, { schemaVersion: 1, version: '0.7.0', components: [...padEntries, ...fiveNewEntries] });
  const synthIdxPath = path.join(tmp, 'shot-index-synth.json');
  writeJson(synthIdxPath, { schemaVersion: 1, version: '1.0.0', items: [] });
  const synthHashesPath = path.join(tmp, 'hashes-synth.json');
  writeJson(synthHashesPath, {
    schemaVersion: 1,
    version: '0.4.0',
    trustedCatalogs: [
      {
        id: 'dsbot-hive-video-components-51',
        kind: 'official-51',
        version: '0.7.0',
        itemCount: 51,
        canonicalSha256: canonicalJsonSha256(synthCat51Path).sha256,
        allowedModes: ['product-ab-roll', 'legacy-knowledge'],
      },
    ],
    trustedShotIndexes: [
      {
        id: 'dsbot-hive-shot-cards-157',
        kind: 'official-157',
        version: '1.0.0',
        itemCount: 0,
        canonicalSha256: canonicalJsonSha256(synthIdxPath).sha256,
        allowedModes: ['product-ab-roll', 'legacy-knowledge'],
      },
    ],
  });

  // 双引擎（remotion & hyperframes）推荐验证：5 个新组件全部进入对应节拍 Top-3 且 actionScore 达 17..20
  for (const engine of ['remotion', 'hyperframes']) {
    const sbPath = path.join(tmp, `sb-51-${engine}.json`);
    writeJson(sbPath, {
      schemaVersion: 1,
      render_engine: engine,
      host_mode: 'voice_anchor_stage',
      aspect_ratio: '16:9',
      platform: 'bilibili',
      skin_id: 'obsidian-terminal',
      structure_id: 'product-value-ab-roll',
      segments: [
        {
          id: 'S01',
          narrative_beat: 'status_quo_cost',
          roll_role: 'b_roll_proof',
          duration_s: 6.0,
          item_count: 5,
          chars_per_sec: 5.5,
          high_text_density: true,
          pip_state: 'hidden',
          available_assets: [],
          claim_ref: 'C-COST',
          proof_binding: { proof_type: 'formula_estimate', media_type: 'text', trigger_word: '耗时' },
        },
        {
          id: 'S02',
          narrative_beat: 'live_proof',
          roll_role: 'b_roll_proof',
          duration_s: 5.2,
          item_count: 4,
          chars_per_sec: 5.2,
          high_text_density: true,
          pip_state: 'hidden',
          available_assets: ['quote_source_doc'],
          claim_ref: 'C-DOC',
          proof_binding: { proof_type: 'official_spec', media_type: 'document', trigger_word: '实测' },
        },
        {
          id: 'S03',
          narrative_beat: 'cta',
          roll_role: 'a_roll_anchor',
          duration_s: 5.2,
          item_count: 4,
          chars_per_sec: 4.8,
          high_text_density: true,
          pip_state: 'hidden',
          available_assets: [],
          claim_ref: null,
          proof_binding: null,
        },
      ],
    });
    const rec = recommendComponents({
      briefPath: sbPath,
      catalogPath: synthCat51Path,
      shotIndexPath: synthIdxPath,
      hashesPath: synthHashesPath,
    });
    assert.equal(rec.ok, true, JSON.stringify(rec));

    // S01 (status_quo_cost, 无 quote_source_doc)：wallclock 进 Top-3 且 synced 被 H2 拦截
    const s01Ids = rec.recommendations[0].top3.map((c) => c.id);
    assert.ok(s01Ids.includes('wallclock-milestone-sprint'), `${engine} S01 应命中 wallclock: ${s01Ids}`);
    assert.ok(!s01Ids.includes('synced-excerpt-metric-plaque'), `${engine} S01 无文献证据不得推荐 synced`);

    // S02 (live_proof + official_spec / quote_source_doc)：synced 进 Top-3
    const s02Ids = rec.recommendations[1].top3.map((c) => c.id);
    assert.ok(s02Ids.includes('synced-excerpt-metric-plaque'), `${engine} S02 应命中 synced: ${s02Ids}`);

    // S03 (cta)：blind / strike / detour 全部进入 Top-3
    const s03Ids = rec.recommendations[2].top3.map((c) => c.id);
    for (const expectedId of ['blind-slot-reveal-matrix', 'strike-to-rulebook-ledger', 'detour-vs-direct-path-stage']) {
      assert.ok(s03Ids.includes(expectedId), `${engine} S03(cta) 应命中 ${expectedId}: ${s03Ids}`);
    }
  }

  // 3. component-gate plan & keyframes（含真实 PNG 关键帧 + SHA-256）全通
  const kfDir = path.join(tmp, 'kf51');
  fs.mkdirSync(kfDir, { recursive: true });
  const makeKf = (name) => {
    const p = path.join(kfDir, name);
    fs.writeFileSync(p, TINY_PNG);
    return { path: p, sha256: sha256File(p) };
  };

  const makeGateManifest = (catalogPath, shotIndexPath, hashesPath, label, useSynthCandidates = false) => {
    const baseManifest = JSON.parse(fs.readFileSync(path.join(tmp, 'defuddle-manifest.json'), 'utf8'));
    const picks = [
      [0, 'blind-slot-reveal-matrix', '盲盒空槽·挂词模糊揭晓矩阵（BlindSlotRevealMatrix）', '四列带问号暗色盲盒槽随口播依次 10 帧去模糊显影标本与定论胶囊'],
      [1, 'wallclock-milestone-sprint', '真实壁钟跳字·多节点冲刺时间轴（WallclockMilestoneSprint）', '顶部大号等宽壁钟跨午夜跳字推进并依次点亮五个自动化工序节点与底部耗时方括号'],
      [2, 'strike-to-rulebook-ledger', '误区划线剔除·规范表实时入库台（StrikeToRulebookLedger）', '三条编号误区逐条被删除线横穿并平滑收缩退位，同屏展开门禁手册追加条款并跳增计数'],
      [3, 'detour-vs-direct-path-stage', '绕路旧范式压暗·直达最短路径矢量台（DetourVsDirectPathStage）', '三次贝塞尔绕行曲线压暗至 25% 留作对照，新轨 12 帧射出主色矢量直达箭线并亮徽章'],
      [5, 'synced-excerpt-metric-plaque', '原文逐句高亮·联动指标滚数双联台（SyncedExcerptMetricPlaque）', '带明确出处角注的文献窗跨行荧光擦亮关键句，同帧驱动等宽读数铭牌减速滚降'],
    ];
    for (const [idx, id, name, reason] of picks) {
      baseManifest.segments[idx].selected_mechanism_id = id;
      baseManifest.segments[idx].candidates[0] = { id, name, source: 'official-catalog-51', license: 'MIT', decision: 'selected', reason };
    }
    if (useSynthCandidates) {
      const synthRej = [
        { id: 'dual-state-compare', name: '双态并排对比板', source: 'official-catalog-51', license: 'MIT', decision: 'rejected', reason: '单层左右对比板无法承载本段动态轨迹与多阶段演进节奏' },
        { id: 'step-checklist-tick', name: '步骤清单逐条勾选', source: 'official-catalog-51', license: 'MIT', decision: 'rejected', reason: '普通打勾列表缺少本段需要的空间对照与焦点切换机制' },
      ];
      baseManifest.segments.forEach((seg, idx) => {
        if (idx === 4) {
          seg.selected_mechanism_id = 'evidence-quote-card';
          seg.candidates = [
            { id: 'evidence-quote-card', name: '证据引用卡片', source: 'official-catalog-51', license: 'MIT', decision: 'selected', reason: '真实文档条款与前后对照证据可清晰验证解析收益' },
            ...synthRej,
          ];
        } else if (idx === 6) {
          seg.selected_mechanism_id = 'verdict-pill-banner';
          seg.candidates = [
            { id: 'verdict-pill-banner', name: '结论胶囊条', source: 'official-catalog-51', license: 'MIT', decision: 'selected', reason: '单行动号召定格卡便于结尾 1.2 秒以上稳定阅读与保存' },
            ...synthRej,
          ];
        } else {
          seg.candidates = [seg.candidates[0], ...synthRej];
        }
      });
    }
    baseManifest.segments.forEach((seg, idx) => {
      const kf = makeKf(`${label}-seg${idx}.png`);
      seg.keyframe = {
        path: kf.path,
        sha256: kf.sha256,
        human_reviewed: true,
      };
    });
    const mPath = path.join(tmp, `${label}-manifest.json`);
    writeJson(mPath, baseManifest);
    const pbPath = path.join(tmp, 'defuddle-brief.json');
    const planRes = runComponentGate({
      manifestPath: mPath,
      productBriefPath: pbPath,
      catalogPath,
      shotIndexPath,
      hashesPath,
      stage: 'plan',
    });
    assert.equal(planRes.ok, true, `${label} plan 失败: ${JSON.stringify(planRes.errors)}`);
    assert.equal(planRes.catalogId, 'dsbot-hive-video-components-51');
    assert.equal(planRes.catalogCount, 51);

    const kfRes = runComponentGate({
      manifestPath: mPath,
      productBriefPath: pbPath,
      catalogPath,
      shotIndexPath,
      hashesPath,
      stage: 'keyframes',
    });
    assert.equal(kfRes.ok, true, `${label} keyframes 失败: ${JSON.stringify(kfRes.errors)}`);
  };

  makeGateManifest(synthCat51Path, synthIdxPath, synthHashesPath, 'synth51', true);

  // 4. 若提供真实 51 目录（如阶段 1 draft 或 2.19.0 正式目录），直接对正式生产白名单 assets/official-catalog-hashes.json 验真
  const realCat51 = process.env.DCS_CATALOG_51_PATH || '';
  const vcDir = findOfficialVcDir();
  if (realCat51 && fs.existsSync(realCat51) && vcDir) {
    makeGateManifest(realCat51, path.join(vcDir, 'shot-cards-index.json'), hashesPathProd, 'real51', false);
  }
});

const cases55 = [
  ['bento-map-hub-navigator', 'capability_turn', 'ab_bridge', 5, 'product_screenshot'],
  ['persistent-stepper-workspace', 'live_proof', 'b_roll_proof', 9, 'screen_recording'],
  ['hook-wall-claim-proof-opener', 'pain_hook', 'b_roll_proof', 6, 'product_screenshot'],
  ['human-auto-workload-ledger', 'status_quo_cost', 'b_roll_proof', 5, 'quote_source_doc'],
];

test('phase1-v072: 55 项登记与历史五条目录、镜头索引逐项兼容', () => {
  const {trustedCatalogs, trustedShotIndexes} = loadOfficialHashRegistry();
  const old = trustedCatalogs.slice(0, 5);
  assert.deepEqual(old.map(x => x.itemCount), [12, 46, 42, 46, 51]);
  assert.equal(canonicalJsonSha256FromObject({trustedCatalogs: old, trustedShotIndexes}),
    '8d7cdfa8cf40e0b4cb6aa53946c6c8e05387498aaed62fe0fe25af6536f16e68');
  assert.deepEqual(trustedCatalogs.slice(5), [{
    id: 'dsbot-hive-video-components-55', kind: 'official-55', version: '0.8.0', itemCount: 55,
    canonicalSha256: 'd5f427b3f5d4f76f64909b6cde1d7a93c302203369e57d9d574e172906a45703',
    allowedModes: ['product-ab-roll','legacy-knowledge'],
  }]);
});

// 无外部资产时只跑单仓契约。发行构建显式要求新旧目录，禁止跳过真实回放。
const release55 = process.env.DCS_REQUIRE_55 === '1';
const vc55 = findOfficialVcDir();
const supplied55 = process.env.DCS_CATALOG_55_PATH;
const installed55 = vc55 && JSON.parse(fs.readFileSync(path.join(vc55, 'catalog.json'), 'utf8')).version === '0.8.0';
if (release55 || supplied55 || installed55) {
  const catalogPath = supplied55 || path.join(vc55, 'catalog.json');
  const shotIndexPath = path.join(vc55, 'shot-cards-index.json');
  const official = {catalogPath, shotIndexPath};
  const makeTemp = t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-v072-'));
    t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
    return dir;
  };

  test('phase1-v072: 正式 55+157 验真、十键、引擎约束及换行兼容', t => {
    if (release55) {
      assert.ok(supplied55 && process.env.DCS_CATALOG_51_PATH && process.env.HIVE_VC);
      assert.equal(path.resolve(vc55), path.resolve(process.env.HIVE_VC));
      assert.equal(verifyTrustedCatalog(process.env.DCS_CATALOG_51_PATH).entry?.kind, 'official-51');
      assert.equal(verifyTrustedCatalog(path.join(vc55, 'catalog.json')).entry?.kind, 'official-55');
    }
    const result = verifyTrustedCatalog(catalogPath);
    assert.equal(result.entry?.kind, 'official-55', result.error);
    assert.equal(verifyTrustedShotIndex(shotIndexPath).entry?.itemCount, 157);
    const rows = result.data.components;
    assert.equal(new Set(rows.map(x => x.id)).size, 55);
    assert.deepEqual(rows.slice(51).map(x => x.id), cases55.map(x => x[0]));
    assert.equal(rows.filter(x => x.license === 'MIT').length, 42);
    assert.equal(rows.filter(x => x.license === 'Apache-2.0').length, 13);
    for (const x of rows) assertValidRecommendProfile(x.recommendProfile, x.id);
    for (const x of rows.slice(51)) {
      assert.equal(x.audio, false);
      assert.equal(x.license, 'MIT');
      assert.equal(x.provenance.containsThirdPartyMedia, false);
      const p = x.recommendProfile;
      const perspective = x.id === 'hook-wall-claim-proof-opener';
      assert.deepEqual(p.engineRequirements, {
        engines: perspective ? ['remotion'] : ['hyperframes','remotion'],
        requires3dPerspective: perspective,
      });
      assert.throws(() => assertValidRecommendProfile({...p, extra:true}), /unknown key/);
      for (const key of Object.keys(p)) {
        const copy = {...p};
        delete copy[key];
        assert.throws(() => assertValidRecommendProfile(copy), /missing required key/);
      }
    }
    const crlf = path.join(makeTemp(t), 'windows.json');
    fs.writeFileSync(crlf, JSON.stringify(result.data, null, 2).replace(/\n/g,'\r\n'));
    const windows = verifyTrustedCatalog(crlf);
    assert.equal(windows.ok, true);
    assert.equal(windows.sha256, result.sha256);
  });

  for (const [id, beat, role, seconds, asset] of cases55) {
    for (const engine of ['remotion','hyperframes']) {
      test(`phase1-v072: ${id} / ${engine} 真实目录选型与过滤`, t => {
        const briefPath = path.join(makeTemp(t), 'sb.json');
        function select(overrides = {}) {
          writeJson(briefPath, {
            schemaVersion:1, render_engine:engine, host_mode:'voice_anchor_stage',
            aspect_ratio:'16:9', platform:'bilibili', skin_id:'obsidian-terminal',
            structure_id:'product-value-ab-roll',
            segments:[{id:'S01', narrative_beat:beat, roll_role:role, duration_s:seconds,
              item_count:2, chars_per_sec:4, high_text_density:false, pip_state:'hidden',
              available_assets:[asset], claim_ref:'C1',
              proof_binding:{proof_type:asset === 'screen_recording' ? 'real_capture' : 'official_spec'},
              ...overrides}],
          });
          const r = recommendComponents({...official, briefPath});
          assert.equal(r.ok, true, JSON.stringify(r));
          return r.recommendations[0].top3.find(x => x.id === id);
        }
        const match = select();
        if (id === 'hook-wall-claim-proof-opener') {
          assert.equal(select({high_text_density:true}), undefined);
          assert.equal(select({high_text_density:false, bullet_items:['一','二','三','四']}), undefined);
          if (engine === 'hyperframes') return assert.equal(match, undefined);
        }
        assert.ok(match);
        assert.equal(match.source, 'official-catalog-55');
        assert.equal(match.nearMiss, false);
        assert.equal(match.license, 'MIT');
        for (const change of [{available_assets:[]}, {duration_s:0.25}]) {
          const fallback = select(change);
          if (fallback) assert.equal(fallback.nearMiss, true);
        }
      });
    }
  }

  function selectPerspective(seg, row) {
    const id = row.canonicalId || row.id;
    seg.selected_mechanism_id = id;
    seg.candidates[0] = {id, name:row.name, license:row.license, decision:'selected',
      source:row.canonicalId ? 'official-shot-index-157' : 'official-catalog-55',
      reason:'开场用透视翻牌展示证据与对比结果'};
  }

  test('phase1-v072: 手选透视项在计划和关键帧按真实条目与字速复算，低密和未选备选放行', t => {
    const dir = makeTemp(t);
    const {brief, defuddleManifest: manifest} = buildDefuddleFixturesInDir(dir);
    const productBriefPath = path.join(dir, 'product-brief.json');
    const manifestPath = path.join(dir, 'manifest.json');
    writeJson(productBriefPath, brief);
    for (const seg of manifest.segments) {
      const file = path.join(dir, seg.id + '.png');
      fs.writeFileSync(file, TINY_PNG);
      seg.keyframe = {path:file, sha256:sha256File(file), human_reviewed:true};
    }
    const rows = verifyTrustedCatalog(catalogPath).data.components;
    const wall = rows.find(x => x.id === 'hook-wall-claim-proof-opener');
    const old = rows.find(x => x.id === 'original-p1-card-wall-backdrop');
    const shot = verifyTrustedShotIndex(shotIndexPath).data.items.find(x => x.recommendProfile.engineRequirements.requires3dPerspective);
    const four = ['一','二','三','四'];
    function check(fields, blocked, row = wall, reserve = false) {
      const doc = structuredClone(manifest);
      const seg = Object.assign(doc.segments[0], fields);
      const original = seg.candidates[0];
      selectPerspective(seg, row);
      if (reserve) {
        seg.candidates[1] = {...seg.candidates[0], decision:'rejected'};
        seg.candidates[0] = original;
        seg.selected_mechanism_id = original.id;
      }
      writeJson(manifestPath, doc);
      for (const stage of ['plan','keyframes']) {
        const r = runComponentGate({...official, productBriefPath, manifestPath, stage});
        assert.equal(r.ok, !blocked, JSON.stringify({stage, fields, errors:r.errors}));
        assert.deepEqual(r.errors.map(e => [e.code,e.segmentId]), blocked ? [['PERSPECTIVE_SELECTION_INVALID',seg.id]] : []);
      }
    }
    check({high_text_density:false, bullet_items:['一']}, false);
    check({high_text_density:false, item_count:1, bullet_items:four}, true);
    check({bullet_items:four}, true);
    check({high_text_density:true, bullet_items:['一']}, true);
    check({high_text_density:false, text:'甲项、乙项、丙项、丁项'}, true);
    check({high_text_density:false, text:'字'.repeat(52)}, false);
    check({high_text_density:false, text:'字'.repeat(53)}, true);
    check({high_text_density:false, item_count:4}, true);
    check({bullet_items:four}, true, old);
    check({bullet_items:four}, true, shot);
    check({bullet_items:four}, false, wall, true);
    // 使用门禁实际读取的时间字段，连同母钟一起改也不能把高密口播摊薄。
    function timing(edit, expected, opts = {}) {
      const doc = structuredClone(manifest);
      const seg = doc.segments[0];
      selectPerspective(seg, wall);
      Object.assign(seg, {high_text_density:false, text:'字'.repeat(53)});
      edit(seg, doc.audio_master.script_segments, doc.segments);
      writeJson(manifestPath, doc);
      for (const stage of ['plan','keyframes']) {
        const r = runComponentGate({...official, productBriefPath, manifestPath, stage, ...opts});
        assert.equal(r.ok, expected.length === 0, JSON.stringify({stage, expected, errors:r.errors}));
        for (const code of expected) {
          assert.ok(r.errors.some(e => e.segmentId === seg.id && e.code === code), JSON.stringify(r.errors));
        }
      }
    }
    const mismatch = 'SEGMENT_TIMING_MISMATCH';
    const dense = 'PERSPECTIVE_SELECTION_INVALID';
    for (const [end_s, count] of [[15,53],[30,53],[20,100]]) {
      timing(seg => Object.assign(seg, {end_s, text:'字'.repeat(count)}), [mismatch,dense]);
    }
    timing((seg, audio) => { seg.end_s = audio[0].end_s = 30; }, [mismatch]);
    timing((seg, audio, scenes) => { scenes[1].start_s = 6; seg.text = '低密'; }, [mismatch]);
    timing(seg => { seg.start_s = 1; seg.text = '低密'; }, [mismatch]);
    timing((seg, audio) => { delete audio[0].end_s; }, [mismatch]);
    timing((seg, audio) => { seg.text = '短句'; audio[0].text = '字'.repeat(53); }, [mismatch,dense]);
    const upstream = path.join(dir,'script-timeline.json');
    // 两个不相交的绑定片段中间留白一秒，真实口播时长只有六秒。
    for (const n of [45,46]) {
      timing((seg, audio) => {
        audio[0].end_s = 3;
        audio.splice(1,0,{id:'S01b', start_s:4, end_s:7, text:'继续讲解'});
        writeJson(upstream, {script_segments:audio});
        seg.script_segment_ids = ['S01','S01b'];
        seg.text = '字'.repeat(n);
      }, n === 45 ? [] : [dense]);
    }
    timing(() => {}, [mismatch], {scriptTimelinePath:path.join(dir,'missing.json')});
    manifest.audio_master.script_segments[0].text = '字'.repeat(53);
    writeJson(upstream, manifest.audio_master);
    check({high_text_density:false, text:'短句'}, true);
    manifest.audio_master.script_segments[0].text = '短句';
    writeJson(upstream, manifest.audio_master);
    timing(seg => { seg.text = '字'.repeat(52); }, []);
    // 同步挪动后一段消除重叠，仍须对账磁盘原时间线。
    timing((seg, audio, scenes) => {
      seg.end_s = audio[0].end_s = 8;
      scenes[1].start_s = audio[1].start_s = 8;
    }, [mismatch,dense]);
    const separate = path.join(dir,'timeline-copy.json');
    fs.renameSync(upstream, separate);
    timing(seg => { seg.text = '低密'; }, [mismatch]);
    timing(seg => { seg.text = '低密'; }, [], {scriptTimelinePath:separate});
    const cli = spawnSync(process.execPath, [GATE_SCRIPT, 'check', '--manifest',manifestPath,
      '--product-brief',productBriefPath, '--catalog',catalogPath, '--shot-index',shotIndexPath,
      '--script-timeline',separate, '--json'], {encoding:'utf8'});
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    assert.equal(JSON.parse(cli.stdout).ok, true);
    writeJson(upstream, {script_segments:[]});
    timing(seg => { seg.text = '低密'; }, [mismatch]);
  });

  test('phase1-v072: 真实推荐草案保留复算依据，手选透视项无法用低密声明覆盖四条要点', t => {
    const dir = makeTemp(t);
    const {brief, timeline8} = buildDefuddleFixturesInDir(dir);
    const productBriefPath = path.join(dir, 'product-brief.json');
    const scriptTimelinePath = path.join(dir, 'script-timeline.json');
    const briefPath = path.join(dir, 'brief.json');
    const manifestPath = path.join(dir, 'draft.json');
    timeline8.script_segments[0].bullet_items = ['一','二','三','四'];
    writeJson(productBriefPath, brief);
    writeJson(scriptTimelinePath, timeline8);
    const built = buildStoryboardBrief({productBriefPath, scriptTimelinePath, outPath:briefPath});
    assert.equal(built.ok, true);
    const rec = recommendComponents({...official, briefPath, emitManifestDraftPath:manifestPath});
    assert.equal(rec.ok, true);
    const doc = JSON.parse(fs.readFileSync(manifestPath,'utf8'));
    const seg = doc.segments[0];
    assert.equal(seg.item_count, 4);
    assert.equal(seg.high_text_density, true);
    assert.deepEqual(seg.bullet_items, timeline8.script_segments[0].bullet_items);
    assert.equal(seg.text, timeline8.script_segments[0].text);
    assert.ok(rec.recommendations[0].top3.every(c => !c.requires3dPerspective));
    const gate = stage => runComponentGate({...official, productBriefPath, manifestPath, stage});
    const baseline = gate();
    assert.equal(baseline.ok, true, JSON.stringify(baseline.errors));
    selectPerspective(seg, verifyTrustedCatalog(catalogPath).data.components.find(x => x.id === 'hook-wall-claim-proof-opener'));
    seg.high_text_density = false;
    seg.item_count = 1;
    for (const scene of doc.segments) {
      const file = path.join(dir, scene.id + '.png');
      fs.writeFileSync(file, TINY_PNG);
      scene.keyframe = {path:file, sha256:sha256File(file), human_reviewed:true};
    }
    for (const stage of ['plan','keyframes']) {
      writeJson(manifestPath, doc);
      const r = gate(stage);
      assert.equal(r.ok, false);
      assert.deepEqual(r.errors.map(e => [e.code,e.segmentId]), [['PERSPECTIVE_SELECTION_INVALID',seg.id]]);
    }
  });

  test('phase1-v072: 四项真实目录通过计划与关键帧，拒绝目录、索引、来源和署名异常', t => {
    const dir = makeTemp(t);
    const {brief, defuddleManifest: manifest} = buildDefuddleFixturesInDir(dir);
    const productBriefPath = path.join(dir, 'product-brief.json');
    const manifestPath = path.join(dir, 'storyboard-manifest.json');
    writeJson(productBriefPath, brief);
    const rows = verifyTrustedCatalog(catalogPath).data.components;
    const picks = new Map([[3,0], [5,1], [0,2], [1,3]]);
    for (const [i, seg] of manifest.segments.entries()) {
      const file = path.join(dir, `seg-${i}.png`);
      fs.writeFileSync(file, TINY_PNG);
      seg.keyframe = {path:file, sha256:sha256File(file), human_reviewed:true};
      if (!picks.has(i)) continue;
      const index = picks.get(i);
      const row = rows.find(x => x.id === cases55[index][0]);
      seg.selected_mechanism_id = row.id;
      seg.candidates[0] = {id:row.id, name:row.name, license:row.license, source:'official-catalog-55',
        decision:'selected', reason:row.visibleActionExample};
    }
    function run(stage, doc = manifest, opts = {}) {
      writeJson(manifestPath, doc);
      return runComponentGate({...official, productBriefPath, manifestPath, stage, ...opts});
    }
    for (const stage of ['plan','keyframes']) {
      const r = run(stage);
      assert.equal(r.ok, true, JSON.stringify(r.errors));
      assert.equal(r.catalogCount, 55);
      assert.equal(r.catalogId, 'dsbot-hive-video-components-55');
    }
    function reject(r, code) {
      assert.equal(r.ok, false);
      assert.ok(r.errors.some(e => e.code === code), JSON.stringify(r.errors));
    }
    const bad = path.join(dir, 'bad.json');
    const tampered = structuredClone(verifyTrustedCatalog(catalogPath).data);
    tampered.components.at(-1).audio = true;
    writeJson(bad, tampered);
    reject(run('plan', manifest, {catalogPath:bad}), 'UNTRUSTED_CATALOG_DIGEST');
    writeJson(bad, {items:[]});
    reject(run('plan', manifest, {shotIndexPath:bad}), 'UNTRUSTED_SHOT_INDEX_DIGEST');
    const dense = structuredClone(manifest);
    dense.segments[0].high_text_density = true;
    reject(run('plan', dense), 'PERSPECTIVE_SELECTION_INVALID');
    reject(run('keyframes', {...manifest, engine:'hyperframes'}), 'PERSPECTIVE_SELECTION_INVALID');
    const forged = structuredClone(manifest);
    forged.segments[0].candidates[0].source = 'custom-authored';
    reject(run('plan', forged), 'CUSTOM_AUTHORED_DISABLED_PHASE1');
    const stripped = structuredClone(manifest);
    stripped.segments[4].candidates[0].attribution = '';
    reject(run('plan', stripped), 'APACHE_ATTRIBUTION_TAMPERED');
  });
}
