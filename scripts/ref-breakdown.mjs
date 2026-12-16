#!/usr/bin/env node
/**
 * director-cut-studio: 参考视频拆解记录与合规校验器（零依赖、跨平台）
 *
 * 定位：只记录参考视频的节奏、镜头语法与本期原创改编方案，严禁未经授权复用原片音画素材。
 *
 * 用法：
 *   node scripts/ref-breakdown.mjs init --out <file.json> --title <标题> --source <链接或路径> [--origin-type url|local_file] [--duration <秒>] [--tier express|flagship] [--force] [--json]
 *   node scripts/ref-breakdown.mjs validate --file <breakdown.json> [--json]
 *   node scripts/ref-breakdown.mjs export-md --file <breakdown.json> [--out <breakdown.md>] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT_BAD_INPUT,
  EXIT_GATE_FAIL,
  EXIT_OK,
  buildBoundaryDetectors,
  emitResult,
  parseCliArgs,
  readJsonFile,
  scanTextForBoundaryLeaks,
  writeJsonAtomic,
  writeTextAtomic,
} from './lib/fs-safe.mjs';

const VALID_ORIGIN_TYPES = new Set(['url', 'local_file']);
export const CRAFT_ANATOMY_DIMENSIONS = Object.freeze([
  'D01_hook_mechanism',
  'D02_narrative_arc',
  'D03_ab_roll_ratio',
  'D04_cut_cadence',
  'D05_focal_hierarchy',
  'D06_camera_and_zoom_language',
  'D07_spatial_handoff',
  'D08_text_layering_and_readability',
  'D09_safe_zone_discipline',
  'D10_color_and_contrast_system',
  'D11_audio_loudness_and_pauses',
  'D12_sfx_and_bgm_restraint',
  'D13_proof_credibility_pattern',
  'D14_adaptation_transfer_notes',
]);
const PLACEHOLDER_ANCHOR_RE = /^(?:待填|待填写|待补|待补充|无|空|todo|tbd|n\/a|none)$/i;
const COPYCAT_PATTERNS = [
  /原样复刻|直接照抄|照搬原片|完全照搬|无改造|不做改动|直接复用原片|一模一样/,
  /copy\s+as[\s-]is|no\s+change|exact\s+clone\s+without\s+adaptation/i,
];

function nonEmptyLen(s) {
  return String(s || '').replace(/\s+/g, '').length;
}

export function initBreakdown({
  out,
  title = '参考视频样本（待补充标题）',
  source = 'https://example.com/reference-video',
  originType = 'url',
  duration = 60,
  tier = 'express',
  force = false,
  fsMod = fs,
} = {}) {
  if (!out || !String(out).trim()) {
    const err = new Error('init 需要提供 --out <输出 JSON 路径>');
    err.code = 'BAD_INPUT';
    throw err;
  }
  if (!VALID_ORIGIN_TYPES.has(originType)) {
    const err = new Error(`无效 --origin-type "${originType}"，仅允许：url / local_file`);
    err.code = 'BAD_INPUT';
    throw err;
  }
  const durationNum = Number(duration);
  if (!Number.isFinite(durationNum) || durationNum <= 0) {
    const err = new Error(`--duration 必须为正数，实际：${duration}`);
    err.code = 'BAD_INPUT';
    throw err;
  }
  const absOut = path.resolve(out);
  if (fsMod.existsSync(absOut) && !force) {
    const err = new Error(`拆解文件已存在（${absOut}），如需覆盖请显式加 --force`);
    err.code = 'ALREADY_EXISTS';
    throw err;
  }

  const doc = {
    schemaVersion: 1,
    source: {
      title: String(title).trim(),
      origin_type: originType,
      reference_locator: String(source).trim(),
      duration_sec: durationNum,
      captured_at: new Date().toISOString(),
    },
    rights: {
      media_reused: false,
      authorization_ref: '',
      note: '仅分析镜头节奏、信息结构与叙事转折，不复用任何原片画面、音频或受限素材',
    },
    pacing: {
      target_tier: tier === 'flagship' ? 'flagship' : 'express',
      estimated_cuts_per_min: 20,
      hook_sec: Math.min(3.0, durationNum),
    },
    segments: [
      {
        id: 'B01',
        start_s: 0.0,
        end_s: Math.min(4.5, durationNum),
        anchor_word: '反差数字（请按实片词锚点替换）',
        shot_type: 'hook-metric',
        visual_route: 'parametric-code',
        why_it_works: '前几秒通过明确数字反差迅速建立观众预期',
        adapt_plan: '替换为本期真实业务数据，使用自有视觉皮肤与全新文案重构',
      },
    ],
  };

  writeJsonAtomic(absOut, doc, fsMod);
  return { ok: true, exitCode: EXIT_OK, action: 'init', file: absOut, segmentsCount: doc.segments.length };
}

export function validateBreakdownData(doc) {
  const errors = [];
  const warnings = [];

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      errors: [{ code: 'INVALID_ROOT', message: '拆解文件顶层必须是 JSON 对象' }],
      warnings: [],
      stats: { segmentCount: 0, coveredDurationSec: 0 },
    };
  }

  // 1. 来源校验
  const src = doc.source;
  if (!src || typeof src !== 'object') {
    errors.push({ code: 'MISSING_SOURCE', message: '缺少 source 来源描述对象' });
  } else {
    if (nonEmptyLen(src.title) < 2) {
      errors.push({ code: 'MISSING_SOURCE_TITLE', message: 'source.title 不能为空（至少 2 个有效字符）' });
    }
    if (nonEmptyLen(src.reference_locator) < 3) {
      errors.push({ code: 'MISSING_SOURCE_LOCATOR', message: 'source.reference_locator 必须记录参考视频链接或来源标识' });
    }
    if (src.origin_type && !VALID_ORIGIN_TYPES.has(src.origin_type)) {
      errors.push({ code: 'INVALID_ORIGIN_TYPE', message: `source.origin_type 非法：${src.origin_type}（允许 url / local_file）` });
    }
    if (src.duration_sec !== undefined && (!Number.isFinite(Number(src.duration_sec)) || Number(src.duration_sec) <= 0)) {
      errors.push({ code: 'INVALID_DURATION', message: `source.duration_sec 必须为正数：${src.duration_sec}` });
    }
  }

  // 2. 版权与原片复用红线校验
  const rights = doc.rights;
  if (!rights || typeof rights !== 'object') {
    errors.push({ code: 'MISSING_RIGHTS', message: '缺少 rights 合规声明（须显式声明 media_reused: false 或给出授权凭据）' });
  } else if (rights.media_reused === true) {
    if (nonEmptyLen(rights.authorization_ref) < 8) {
      errors.push({
        code: 'REF_MEDIA_REUSE_UNAUTHORIZED',
        message: 'rights.media_reused 为 true 时，必须在 rights.authorization_ref 填写明确的书面授权或开源许可凭据（至少 8 字符），严禁无授权复用参考视频原素材',
      });
    }
  } else if (rights.media_reused !== false) {
    errors.push({ code: 'INVALID_MEDIA_REUSED_FLAG', message: 'rights.media_reused 必须为布尔值（默认应为 false）' });
  }

  // 3. 分段校验
  const segments = Array.isArray(doc.segments) ? doc.segments : [];
  if (segments.length === 0) {
    errors.push({ code: 'EMPTY_SEGMENTS', message: 'segments 不能为空，至少需要 1 条镜头拆解记录' });
  }

  const seenIds = new Set();
  const maxDuration = Number.isFinite(Number(src?.duration_sec)) && Number(src?.duration_sec) > 0
    ? Number(src.duration_sec)
    : null;
  let prevEnd = -Infinity;
  let coveredDuration = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const tag = seg?.id ? `分段 ${seg.id}` : `segments[${i}]`;
    if (!seg || typeof seg !== 'object') {
      errors.push({ code: 'INVALID_SEGMENT', message: `${tag} 必须是对象` });
      continue;
    }
    const segId = String(seg.id || '').trim();
    if (!segId) {
      errors.push({ code: 'MISSING_SEGMENT_ID', message: `segments[${i}] 缺少 id` });
    } else if (seenIds.has(segId)) {
      errors.push({ code: 'DUPLICATE_SEGMENT_ID', message: `分段 id 重复：${segId}` });
    } else {
      seenIds.add(segId);
    }

    const startS = Number(seg.start_s);
    const endS = Number(seg.end_s);
    if (!Number.isFinite(startS) || startS < 0) {
      errors.push({ code: 'INVALID_START_TIME', message: `${tag} 的 start_s 必须为 >= 0 的数字（当前：${seg.start_s}）` });
    }
    if (!Number.isFinite(endS) || endS <= 0) {
      errors.push({ code: 'INVALID_END_TIME', message: `${tag} 的 end_s 必须为 > 0 的数字（当前：${seg.end_s}）` });
    }
    if (Number.isFinite(startS) && Number.isFinite(endS)) {
      if (endS <= startS) {
        errors.push({ code: 'TIME_ORDER_INVALID', message: `${tag} 满足不了 end_s > start_s（${startS}s -> ${endS}s）` });
      } else {
        coveredDuration += endS - startS;
      }
      if (maxDuration !== null && endS > maxDuration + 0.05) {
        errors.push({
          code: 'EXCEEDS_SOURCE_DURATION',
          message: `${tag} 的 end_s（${endS}s）超过参考视频总时长（${maxDuration}s）`,
        });
      }
      if (startS < prevEnd - 0.001) {
        warnings.push(`${tag} 的起点（${startS}s）早于上一段终点（${prevEnd}s），请确认是否为画中画叠层`);
      }
      prevEnd = Math.max(prevEnd, endS);
    }

    const anchorText = String(seg.anchor_word || '').trim();
    if (nonEmptyLen(anchorText) < 1 || PLACEHOLDER_ANCHOR_RE.test(anchorText)) {
      errors.push({
        code: 'MISSING_ANCHOR_WORD',
        message: `${tag} 缺少有效的词级锚点 anchor_word（禁止为空或填写“待填/TODO/无”等占位词）`,
      });
    }

    if (nonEmptyLen(seg.why_it_works) < 6) {
      errors.push({ code: 'WEAK_WHY_IT_WORKS', message: `${tag} 的 why_it_works 过于空泛（至少 6 个有效字符），须说清节奏/信息结构为何成立` });
    }

    const adaptText = String(seg.adapt_plan || '').trim();
    if (nonEmptyLen(adaptText) < 8) {
      errors.push({ code: 'MISSING_ADAPT_PLAN', message: `${tag} 缺少具体的原创改编方案 adapt_plan（至少 8 个有效字符）` });
    } else if (COPYCAT_PATTERNS.some((re) => re.test(adaptText))) {
      errors.push({
        code: 'COPYCAT_ADAPT_FORBIDDEN',
        message: `${tag} 的 adapt_plan 命中“照搬/无改造”禁用表述（"${adaptText}"），必须给出面向本期自有内容的原创改造方案`,
      });
    }
  }

  // 3.5 可选 14 维编排审美解剖（CraftAnatomy v1）校验
  let craftAnatomyValidated = false;
  if (doc.craft_anatomy !== undefined) {
    const ca = doc.craft_anatomy;
    if (!ca || typeof ca !== 'object' || Array.isArray(ca)) {
      errors.push({ code: 'INVALID_CRAFT_ANATOMY', message: 'craft_anatomy 必须是 JSON 对象' });
    } else {
      if (String(ca.version || '') !== '1.0') {
        errors.push({ code: 'INVALID_CRAFT_ANATOMY_VERSION', message: `craft_anatomy.version 必须为 "1.0"（当前：${ca.version}）` });
      }
      for (const dim of CRAFT_ANATOMY_DIMENSIONS) {
        const minLen = dim === 'D14_adaptation_transfer_notes' ? 6 : 4;
        if (nonEmptyLen(ca[dim]) < minLen) {
          errors.push({
            code: 'CRAFT_ANATOMY_MISSING_DIMENSION',
            message: `craft_anatomy 缺少或过短维度 ${dim}（至少 ${minLen} 个有效字符）`,
          });
        }
      }
      craftAnatomyValidated = true;
    }
  }

  // 4. 隐私与凭据边界扫描（拦截私人绝对路径或泄露的密钥）
  const boundaryFindings = scanTextForBoundaryLeaks(JSON.stringify(doc), 'breakdown.json', buildBoundaryDetectors());
  for (const hit of boundaryFindings) {
    errors.push({
      code: 'BOUNDARY_LEAK_DETECTED',
      message: `拆解文件命中隐私/安全边界规则（${hit.rule}）：${hit.detail || hit.description || ''}`,
    });
  }

  return {
    ok: errors.length === 0,
    exitCode: errors.length === 0 ? EXIT_OK : EXIT_GATE_FAIL,
    errors,
    warnings,
    stats: {
      segmentCount: segments.length,
      coveredDurationSec: Math.round(coveredDuration * 1000) / 1000,
      mediaReused: Boolean(rights?.media_reused),
      craftAnatomyValidated,
    },
  };
}

export function validateBreakdownFile({ file, fsMod = fs } = {}) {
  if (!file) {
    const err = new Error('validate 需要提供 --file <breakdown.json>');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const abs = path.resolve(file);
  const doc = readJsonFile(abs, fsMod);
  const res = validateBreakdownData(doc);
  return { action: 'validate', file: abs, ...res };
}

export function exportBreakdownMarkdown({ file, out = '', fsMod = fs } = {}) {
  if (!file) {
    const err = new Error('export-md 需要提供 --file <breakdown.json>');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const abs = path.resolve(file);
  const doc = readJsonFile(abs, fsMod);
  const check = validateBreakdownData(doc);
  if (!check.ok) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      action: 'export-md',
      file: abs,
      errors: check.errors,
      warnings: check.warnings,
      error: '拆解文件未通过合规校验，已阻止导出 Markdown',
    };
  }

  const lines = [
    `# 参考视频拆解与原创改编表：${doc.source.title}`,
    '',
    `- **来源类型**：${doc.source.origin_type || 'url'}`,
    `- **来源标识**：${doc.source.reference_locator}`,
    `- **参考时长**：${doc.source.duration_sec ?? '未声明'} 秒`,
    `- **原片素材复用**：${doc.rights.media_reused ? `是（授权凭据：${doc.rights.authorization_ref}）` : '否（仅借鉴节奏与结构，全部画面原创制作）'}`,
    `- **合规备注**：${doc.rights.note || '无'}`,
    '',
    '## 分段拆解明细',
    '',
    '| 段号 | 起止时间(秒) | 卡词锚点 | 镜头类型 | 视觉路线 | 为何有效 | 本期原创改编方案 |',
    '|---|---|---|---|---|---|---|',
  ];

  const esc = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  for (const seg of doc.segments) {
    lines.push(
      `| ${esc(seg.id)} | ${seg.start_s}s–${seg.end_s}s | ${esc(seg.anchor_word || '—')} | ${esc(seg.shot_type || '—')} | ${esc(seg.visual_route || '—')} | ${esc(seg.why_it_works)} | ${esc(seg.adapt_plan)} |`
    );
  }
  const md = lines.join('\n') + '\n';

  let outPath = null;
  if (out) {
    outPath = path.resolve(out);
    writeTextAtomic(outPath, md, fsMod);
  }
  return {
    ok: true,
    exitCode: EXIT_OK,
    action: 'export-md',
    file: abs,
    outFile: outPath,
    markdown: outPath ? undefined : md,
    stats: check.stats,
    warnings: check.warnings,
  };
}

function printHelp() {
  console.log(
    [
      '用法：node scripts/ref-breakdown.mjs <子命令> [参数]',
      '',
      '子命令：',
      '  init       生成参考视频拆解 JSON 模板（--out <json> --title <标题> --source <链接>）',
      '  validate   校验时间码、原创改编计划与参考媒体授权红线（--file <json>）',
      '  export-md  先校验再导出人类可读的 Markdown 拆解表（--file <json> [--out <md>]）',
    ].join('\n')
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { flags, positional } = parseCliArgs(process.argv.slice(2));
    const cmd = positional[0];
    if (flags.help || !cmd) {
      printHelp();
      process.exit(flags.help ? EXIT_OK : EXIT_BAD_INPUT);
    }
    let res;
    if (cmd === 'init') {
      res = initBreakdown({
        out: flags.out,
        title: flags.title || '参考视频样本',
        source: flags.source || 'https://example.com/reference-video',
        originType: flags['origin-type'] || 'url',
        duration: flags.duration || 60,
        tier: flags.tier || 'express',
        force: Boolean(flags.force),
      });
    } else if (cmd === 'validate') {
      res = validateBreakdownFile({ file: flags.file });
    } else if (cmd === 'export-md') {
      res = exportBreakdownMarkdown({ file: flags.file, out: flags.out || '' });
    } else {
      const err = new Error(`未知子命令：${cmd}`);
      err.code = 'BAD_INPUT';
      throw err;
    }

    if (!flags.json && cmd === 'export-md' && res.ok && res.markdown) {
      process.stdout.write(res.markdown);
    } else {
      emitResult(res, { asJson: Boolean(flags.json) });
    }
    process.exit(res.exitCode ?? (res.ok ? EXIT_OK : EXIT_GATE_FAIL));
  } catch (err) {
    emitResult({ ok: false, code: err.code || 'BAD_INPUT', error: err.message }, { asJson: process.argv.includes('--json') });
    process.exit(EXIT_BAD_INPUT);
  }
}
