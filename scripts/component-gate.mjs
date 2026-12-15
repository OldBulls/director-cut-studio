#!/usr/bin/env node
/**
 * director-cut-studio: 分镜组件选型、许可白名单、整期去重与关键帧门禁（零依赖、跨平台）
 *
 * 强制门禁：
 * 1) 口播段落 100% 覆盖（若声明 audio_master.script_segments）；
 * 2) 每段必须显式声明 6 类合法 visual_route 之一（留空或未定义值报错退出 1）；可见对象与动作明确，默认拦截无授权的「纯大字页/大字报」退化；
 * 3) visual_route 为 parametric-code 的段落必须提供 >=3 个不重复候选、恰好 1 个 selected 且每条给出具体理由；其余 5 类非参数化路由豁免候选数量；
 * 4) 许可证商用白名单硬闸门（阻断 PolyForm-NC / CC-BY-NC / GPL / Modified-Apache / UNKNOWN / not-established）；
 * 5) 兼容 assets/mechanisms/catalog.json（id / group / mode / audio / inputs / license / provenance）；
 * 6) 整期机制连用上限与占比上限防机械重复；
 * 7) --stage keyframes 阶段强制校验关键帧文件存在、无目录穿越、PNG/JPEG/WEBP 魔数头合法且 SHA-256 一致。
 *
 * 用法：
 *   node scripts/component-gate.mjs check --manifest <storyboard-manifest.json> [--stage plan|keyframes] [--catalog <catalog.json>] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT_BAD_INPUT,
  EXIT_GATE_FAIL,
  EXIT_OK,
  SHA256_RE,
  emitResult,
  evaluateLicense,
  findSymlinkOrJunctionInside,
  inspectMagicImage,
  isInsideDir,
  parseCliArgs,
  readJsonFile,
  sha256File,
} from './lib/fs-safe.mjs';

const VALID_STAGES = new Set(['plan', 'keyframes']);
export const VALID_VISUAL_ROUTES = new Set([
  'parametric-code',
  'real_capture',
  'official_evidence',
  'sourced_chart',
  'real_footage',
  'optional_gen_media',
]);
export const EXEMPT_CANDIDATE_ROUTES = new Set([
  'real_capture',
  'official_evidence',
  'sourced_chart',
  'real_footage',
  'optional_gen_media',
]);
const BARE_TEXT_FALLBACK_RE = /^(?:纯大字页|大字报|白底黑字|纯文字页|通用模板|大字卡)$/i;
const FILLER_REASON_RE = /^(?:好看|合适|默认|推荐|随便|不错|可以|不需要|不合适|略|无|ok|good|nice|default|n\/a)$/i;

function nonEmptyLen(s) {
  return String(s || '').replace(/\s+/g, '').length;
}

/**
 * 兼容多种 catalog.json 外层结构（数组 / mechanisms / items / components）
 */
export function loadMechanismCatalog(catalogPath, fsMod = fs) {
  const raw = readJsonFile(catalogPath, fsMod);
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (Array.isArray(raw?.mechanisms)) list = raw.mechanisms;
  else if (Array.isArray(raw?.items)) list = raw.items;
  else if (Array.isArray(raw?.components)) list = raw.components;
  else {
    const err = new Error(`机制目录格式无效（需为数组或含 mechanisms/items/components 数组）：${catalogPath}`);
    err.code = 'INVALID_CATALOG';
    throw err;
  }

  const byId = new Map();
  const catalogIssues = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object' || !String(item.id || '').trim()) {
      catalogIssues.push(`catalog[${i}] 缺少有效 id`);
      continue;
    }
    const id = String(item.id).trim();
    if (byId.has(id)) {
      catalogIssues.push(`catalog 存在重复机制 id：${id}`);
      continue;
    }
    byId.set(id, item);
  }
  return { byId, count: byId.size, catalogIssues };
}

function hasExplicitOriginalAuth(seg) {
  const auth = seg?.original_authorization;
  return Boolean(
    auth &&
    typeof auth === 'object' &&
    auth.allowed === true &&
    nonEmptyLen(auth.approved_by) >= 2 &&
    nonEmptyLen(auth.reason) >= 6 &&
    (!auth.segment_id || auth.segment_id === seg.id)
  );
}

export function runComponentGate({
  manifestPath,
  stage = 'plan',
  catalogPath = '',
  fsMod = fs,
  platform = process.platform,
} = {}) {
  if (!manifestPath) {
    const err = new Error('check 需要提供 --manifest <storyboard-manifest.json>');
    err.code = 'BAD_INPUT';
    throw err;
  }
  if (!VALID_STAGES.has(stage)) {
    const err = new Error(`无效 --stage "${stage}"，仅允许：plan / keyframes`);
    err.code = 'BAD_INPUT';
    throw err;
  }

  const absManifest = path.resolve(manifestPath);
  const manifestDir = path.dirname(absManifest);
  const manifest = readJsonFile(absManifest, fsMod);

  let catalog = null;
  if (catalogPath) {
    catalog = loadMechanismCatalog(path.resolve(catalogPath), fsMod);
  }

  const errors = [];
  const warnings = [];
  if (catalog && catalog.catalogIssues.length > 0) {
    for (const msg of catalog.catalogIssues) {
      errors.push({ code: 'CATALOG_INVALID', segmentId: null, message: msg });
    }
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      stage,
      errors: [{ code: 'INVALID_MANIFEST', segmentId: null, message: '分镜清单顶层必须是 JSON 对象' }],
      warnings: [],
    };
  }

  const constraints = manifest.constraints && typeof manifest.constraints === 'object' ? manifest.constraints : {};
  const allowCommercialOnly = constraints.allow_commercial_only !== false;
  const maxConsecutive = Number.isInteger(constraints.max_consecutive_same_mechanism) && constraints.max_consecutive_same_mechanism >= 1
    ? constraints.max_consecutive_same_mechanism
    : 2;
  const maxShare = typeof constraints.max_mechanism_share === 'number' && constraints.max_mechanism_share > 0 && constraints.max_mechanism_share <= 1
    ? constraints.max_mechanism_share
    : 0.45;

  const segments = Array.isArray(manifest.segments) ? manifest.segments : [];
  if (segments.length === 0) {
    errors.push({ code: 'EMPTY_SEGMENTS', segmentId: null, message: 'segments 不能为空，至少包含 1 个分镜段落' });
  }

  // 1. 口播段落 100% 覆盖校验
  const scriptSegments = Array.isArray(manifest.audio_master?.script_segments)
    ? manifest.audio_master.script_segments
    : [];
  const coveredScriptIds = new Set();
  for (const seg of segments) {
    if (seg && typeof seg === 'object') {
      if (typeof seg.script_segment_id === 'string' && seg.script_segment_id.trim()) {
        coveredScriptIds.add(seg.script_segment_id.trim());
      }
      if (Array.isArray(seg.script_segment_ids)) {
        for (const sid of seg.script_segment_ids) {
          if (String(sid || '').trim()) coveredScriptIds.add(String(sid).trim());
        }
      }
    }
  }
  const uncoveredScriptIds = [];
  for (const sc of scriptSegments) {
    const sid = String(sc?.id || '').trim();
    if (sid && !coveredScriptIds.has(sid)) {
      uncoveredScriptIds.push(sid);
    }
  }
  if (uncoveredScriptIds.length > 0) {
    errors.push({
      code: 'SCRIPT_COVERAGE_INCOMPLETE',
      segmentId: null,
      message: `口播段落未达到 100% 覆盖，以下段落缺少对应画面安排：${uncoveredScriptIds.join('、')}`,
    });
  }

  // 2. 逐段校验
  const seenSegIds = new Set();
  const mechanismSequence = [];
  const mechanismCounts = new Map();
  let keyframesVerifiedCount = 0;
  let keyframesHumanReviewedCount = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const sid = String(seg?.id || `segments[${i}]`).trim();

    if (!seg || typeof seg !== 'object') {
      errors.push({ code: 'INVALID_SEGMENT', segmentId: sid, message: `${sid} 必须是对象` });
      continue;
    }
    if (!String(seg.id || '').trim()) {
      errors.push({ code: 'MISSING_SEGMENT_ID', segmentId: sid, message: `segments[${i}] 缺少 id` });
    } else if (seenSegIds.has(sid)) {
      errors.push({ code: 'DUPLICATE_SEGMENT_ID', segmentId: sid, message: `分镜 id 重复：${sid}` });
    } else {
      seenSegIds.add(sid);
    }

    const startS = Number(seg.start_s);
    const endS = Number(seg.end_s);
    if (!Number.isFinite(startS) || !Number.isFinite(endS) || startS < 0 || endS <= startS) {
      errors.push({
        code: 'INVALID_SEGMENT_TIMING',
        segmentId: sid,
        message: `${sid} 时间区间非法（需满足 0 <= start_s < end_s，当前 ${seg.start_s} -> ${seg.end_s}）`,
      });
    }

    const visibleAction = String(seg.visible_action || '').trim();
    if (BARE_TEXT_FALLBACK_RE.test(visibleAction) && !hasExplicitOriginalAuth(seg)) {
      errors.push({
        code: 'BARE_TEXT_FALLBACK_FORBIDDEN',
        segmentId: sid,
        message: `${sid} 禁止在未经当次显式授权下退化成「${visibleAction}」，请从机制目录重新选型或补充 original_authorization`,
      });
    } else if (nonEmptyLen(visibleAction) < 6) {
      errors.push({
        code: 'WEAK_VISIBLE_ACTION',
        segmentId: sid,
        message: `${sid} 缺少具体的可见对象与动作描述 visible_action（至少 6 个有效字符）`,
      });
    }

    const rawRoute = typeof seg.visual_route === 'string' ? seg.visual_route.trim() : '';
    const routeValid = Boolean(rawRoute) && VALID_VISUAL_ROUTES.has(rawRoute);
    if (!routeValid) {
      errors.push({
        code: 'INVALID_VISUAL_ROUTE',
        segmentId: sid,
        message: `${sid} 的 visual_route 缺失或不在 6 类合法枚举内（当前：${JSON.stringify(seg.visual_route ?? null)}），仅允许：${Array.from(VALID_VISUAL_ROUTES).join('、')}`,
      });
    }
    const isExempt = routeValid && EXEMPT_CANDIDATE_ROUTES.has(rawRoute);

    if (routeValid && !isExempt) {
      const candidates = Array.isArray(seg.candidates) ? seg.candidates : [];
      const uniqueCandIds = new Set();
      const selectedCands = [];

      if (candidates.length < 3) {
        errors.push({
          code: 'CANDIDATES_LT_3',
          segmentId: sid,
          message: `${sid} 候选数量不足 3 个（当前 ${candidates.length} 个），必须先列出并比较 Top-3 候选再定型`,
        });
      }

      for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
        const cand = candidates[cIdx];
        const cid = String(cand?.id || '').trim();
        if (!cid) {
          errors.push({ code: 'CANDIDATE_MISSING_ID', segmentId: sid, message: `${sid} 第 ${cIdx + 1} 个候选缺少 id` });
          continue;
        }
        if (uniqueCandIds.has(cid)) {
          errors.push({ code: 'CANDIDATE_DUPLICATE', segmentId: sid, message: `${sid} 存在重复候选 id：${cid}` });
        } else {
          uniqueCandIds.add(cid);
        }

        const decision = String(cand.decision || '').trim();
        if (decision !== 'selected' && decision !== 'rejected') {
          errors.push({
            code: 'CANDIDATE_BAD_DECISION',
            segmentId: sid,
            message: `${sid} 候选 ${cid} 的 decision 必须为 selected 或 rejected（当前：${cand.decision}）`,
          });
        } else if (decision === 'selected') {
          selectedCands.push(cand);
        }

        const reason = String(cand.reason || '').trim();
        if (nonEmptyLen(reason) < 6 || FILLER_REASON_RE.test(reason)) {
          errors.push({
            code: 'CANDIDATE_WEAK_REASON',
            segmentId: sid,
            message: `${sid} 候选 ${cid} 缺少具体取舍理由（当前："${reason}"，须至少 6 字且不得为敷衍空词）`,
          });
        }
      }

      if (selectedCands.length !== 1) {
        errors.push({
          code: 'SELECTED_CANDIDATE_COUNT_INVALID',
          segmentId: sid,
          message: `${sid} 必须恰好选中 1 个候选（当前选中 ${selectedCands.length} 个）`,
        });
      } else {
        const chosen = selectedCands[0];
        const declaredId = String(seg.selected_mechanism_id || '').trim();
        if (!declaredId || declaredId !== chosen.id) {
          errors.push({
            code: 'SELECTED_ID_MISMATCH',
            segmentId: sid,
            message: `${sid} 的 selected_mechanism_id（${declaredId || '空'}）与 candidates 中 selected 项（${chosen.id}）不一致`,
          });
        }

        // 许可证硬闸门
        const licRes = evaluateLicense(chosen.license, { allowCommercialOnly });
        if (!licRes.ok) {
          errors.push({
            code: 'LICENSE_BLOCKED',
            segmentId: sid,
            message: `${sid} 选中候选 ${chosen.id} 未通过许可证检查：${licRes.reason}`,
          });
        }

        // 目录核验（如提供 --catalog）
        if (catalog) {
          const catItem = catalog.byId.get(chosen.id);
          const isCustomAuthored = String(chosen.source || '').trim() === 'custom-authored';
          if (!catItem) {
            if (!isCustomAuthored) {
              errors.push({
                code: 'MECHANISM_NOT_IN_CATALOG',
                segmentId: sid,
                message: `${sid} 选中的机制 ${chosen.id} 未在目录中登记（若为本期自研请将 source 标为 custom-authored 并声明合法许可）`,
              });
            }
          } else {
            const catLic = evaluateLicense(catItem.license, { allowCommercialOnly });
            if (!catLic.ok) {
              errors.push({
                code: 'CATALOG_LICENSE_BLOCKED',
                segmentId: sid,
                message: `${sid} 对应目录项 ${chosen.id} 许可证不合规：${catLic.reason}`,
              });
            }
            if (catItem.provenance?.containsThirdPartyMedia === true) {
              errors.push({
                code: 'CATALOG_THIRD_PARTY_MEDIA_BLOCKED',
                segmentId: sid,
                message: `${sid} 对应目录项 ${chosen.id} 标记含第三方媒体（containsThirdPartyMedia=true），禁止直接商用复用`,
              });
            }
            if (catItem.audio === true) {
              warnings.push(`${sid} 目录项 ${chosen.id} 标记含自带音频（audio=true），请确认不与口播主音轨冲突`);
            }
            if (!catItem.group || !catItem.mode || !catItem.inputs) {
              warnings.push(`${sid} 目录项 ${chosen.id} 缺少完整元数据字段（group/mode/inputs）`);
            }
          }
        }

        mechanismSequence.push({ sid, id: chosen.id });
        mechanismCounts.set(chosen.id, (mechanismCounts.get(chosen.id) || 0) + 1);
      }
    }

    // keyframes 阶段强验真：文件存在、安全边界、魔数头、SHA-256 一致
    if (stage === 'keyframes') {
      const kf = seg.keyframe;
      if (!kf || typeof kf !== 'object' || !String(kf.path || '').trim()) {
        errors.push({ code: 'KEYFRAME_MISSING_FIELD', segmentId: sid, message: `${sid} 在 keyframes 阶段缺少 keyframe.path` });
      } else {
        const kfAbs = path.isAbsolute(kf.path) ? path.resolve(kf.path) : path.resolve(manifestDir, kf.path);
        const symCheck = findSymlinkOrJunctionInside(kfAbs, manifestDir, { platform, fsMod });
        if (!isInsideDir(kfAbs, manifestDir, { platform, fsMod }) || !symCheck.ok) {
          errors.push({
            code: 'KEYFRAME_UNSAFE_PATH',
            segmentId: sid,
            message: `${sid} 关键帧路径越界或经过目录内符号链接：${kf.path}`,
          });
        } else {
          const img = inspectMagicImage(kfAbs, fsMod);
          if (!img.ok) {
            errors.push({
              code: 'KEYFRAME_INVALID_IMAGE',
              segmentId: sid,
              message: `${sid} 关键帧文件校验失败（${kf.path}）：${img.error}`,
            });
          } else {
            const declaredSha = String(kf.sha256 || '').trim();
            const actualSha = sha256File(kfAbs, fsMod);
            if (!SHA256_RE.test(declaredSha)) {
              errors.push({
                code: 'KEYFRAME_MISSING_SHA256',
                segmentId: sid,
                message: `${sid} 关键帧缺少合法 64 位 sha256（当前实算：${actualSha}）`,
              });
            } else if (declaredSha.toLowerCase() !== actualSha.toLowerCase()) {
              errors.push({
                code: 'KEYFRAME_SHA256_MISMATCH',
                segmentId: sid,
                message: `${sid} 关键帧哈希不匹配（声明 ${declaredSha.slice(0, 12)}…，实盘 ${actualSha.slice(0, 12)}…）`,
              });
            } else {
              keyframesVerifiedCount++;
              if (kf.human_reviewed === true) keyframesHumanReviewedCount++;
            }
          }
        }
      }
    }
  }

  // 3. 整期连用与单一机制占比阈值校验
  let runLen = 0;
  let prevId = null;
  for (const item of mechanismSequence) {
    if (item.id === prevId) {
      runLen++;
    } else {
      prevId = item.id;
      runLen = 1;
    }
    if (runLen > maxConsecutive) {
      errors.push({
        code: 'MECHANISM_CONSECUTIVE_REPEAT',
        segmentId: item.sid,
        message: `机制 ${item.id} 在 ${item.sid} 处连续复用 ${runLen} 次，超过上限 ${maxConsecutive}，请调整画面节奏`,
      });
    }
  }

  if (mechanismSequence.length >= 5) {
    for (const [mid, count] of mechanismCounts.entries()) {
      const share = count / mechanismSequence.length;
      if (share > maxShare + 1e-9) {
        errors.push({
          code: 'MECHANISM_DOMINANCE_EXCEEDED',
          segmentId: null,
          message: `机制 ${mid} 全片占比 ${(share * 100).toFixed(1)}%（${count}/${mechanismSequence.length}），超过上限 ${(maxShare * 100).toFixed(0)}%，请丰富整期表达`,
        });
      }
    }
  }

  const technicalPassed = errors.length === 0;
  const humanReviewedAll = stage === 'keyframes' && segments.length > 0 && keyframesHumanReviewedCount === segments.length;

  return {
    ok: technicalPassed,
    exitCode: technicalPassed ? EXIT_OK : EXIT_GATE_FAIL,
    action: 'check',
    stage,
    manifest: absManifest,
    catalogLoaded: Boolean(catalog),
    catalogCount: catalog ? catalog.count : 0,
    technical_passed: technicalPassed,
    human_reviewed_all: humanReviewedAll,
    summary: {
      totalSegments: segments.length,
      scriptSegmentsTotal: scriptSegments.length,
      scriptCoverageRatio: scriptSegments.length > 0
        ? Math.round(((scriptSegments.length - uncoveredScriptIds.length) / scriptSegments.length) * 1000) / 1000
        : 1,
      uniqueMechanismsUsed: mechanismCounts.size,
      ...(stage === 'keyframes'
        ? { keyframesVerified: keyframesVerifiedCount, keyframesHumanReviewed: keyframesHumanReviewedCount }
        : {}),
    },
    errors,
    warnings,
  };
}

function printHelp() {
  console.log(
    [
      '用法：node scripts/component-gate.mjs check --manifest <storyboard-manifest.json> [--stage plan|keyframes] [--catalog <catalog.json>] [--json]',
      '',
      '说明：强制校验口播 100% 覆盖、每段 Top-3 候选及具体理由、商用许可白名单、整期去重阈值与 keyframes 阶段文件哈希/魔数头。',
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
    if (cmd !== 'check') {
      const err = new Error(`未知子命令：${cmd}（仅支持 check）`);
      err.code = 'BAD_INPUT';
      throw err;
    }
    const res = runComponentGate({
      manifestPath: flags.manifest,
      stage: flags.stage || 'plan',
      catalogPath: flags.catalog || '',
    });
    emitResult(res, { asJson: Boolean(flags.json) });
    process.exit(res.exitCode);
  } catch (err) {
    emitResult({ ok: false, code: err.code || 'BAD_INPUT', error: err.message }, { asJson: process.argv.includes('--json') });
    process.exit(EXIT_BAD_INPUT);
  }
}
