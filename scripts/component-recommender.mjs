#!/usr/bin/env node
/**
 * director-cut-studio: Phase 1 确定性只读组件推荐器（build-brief + recommend）
 *
 * - 零第三方依赖，纯 Node.js >=22.19 内置模块，零代码执行，零网络请求；
 * - 仅消费经 Canonical JSON SHA-256 白名单验真的官方组件目录（v0.8.0 / 55 条，兼容 v0.7.0 / 51 条、v0.6.0 / 46 条与 v0.5.0 / 42 条）+ 157 张镜头卡索引；
 * - build-brief：校验 product-brief + script-timeline，执行 7 拍 / 核心 4 拍单调 DP 与确定性 item_count/密度公式；
 * - recommend：执行 H0–H4 五道硬过滤 + 五维确定性打分 + 同角色近失池 Top-3 回填，原样保留官方 license 与 attribution。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT_BAD_INPUT,
  EXIT_GATE_FAIL,
  EXIT_OK,
  emitResult,
  evaluateLicense,
  parseCliArgs,
  readJsonFile,
  writeJsonAtomic,
} from './lib/fs-safe.mjs';
import {
  DCS_SKILL_ROOT,
  OFFICIAL_HASHES_PATH,
  VALID_ASSET_SLOTS,
  VALID_HOST_MODES,
  VALID_NARRATIVE_BEATS,
  VALID_PROFILE_ENGINES,
  assertValidRecommendProfile,
  resolveOfficialVideoAssetPaths,
  validateProductBriefSchema,
  verifyTrustedCatalog,
  verifyTrustedShotIndex,
} from './lib/official-assets.mjs';

const STRUCTURE_AB_ROLL_PATH = path.join(DCS_SKILL_ROOT, 'assets', 'structures', 'product-value-ab-roll.json');
const DEFAULT_WEIGHTS_PATH = path.join(DCS_SKILL_ROOT, 'assets', 'recommender-weights.v0.json');

const CORE_FOUR_BEATS = Object.freeze(['pain_hook', 'capability_turn', 'live_proof', 'cta']);
const CORE_FOUR_RATIOS = Object.freeze([0.18, 0.20, 0.44, 0.18]);

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

const DENSE_ITEM_COUNT = 4;

/**
 * §3.4 确定性 item_count 与 high_text_density 计算公式
 */
export function computeItemCountAndDensity(seg, durationS) {
  const bullets = Array.isArray(seg?.bullet_items)
    ? seg.bullet_items.map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  let itemCount;
  if (bullets.length > 0) {
    itemCount = bullets.length;
  } else {
    const text = String(seg?.text || '').trim();
    const numberedRe =
      /(?:^|[\s，。；：、])(?:(?:\d+|[①②③④⑤⑥⑦⑧⑨⑩])[\.、）\)]|[一二三四五六七八九十]+是|第[一二三四五六七八九十\d]+[步条项点])/g;
    const numberedMatches = text.match(numberedRe);
    const numberedCount = numberedMatches ? numberedMatches.length : 0;
    const rawClauses = text
      .split(/[；、]/)
      .map((c) => c.replace(/\s+/g, ''))
      .filter((c) => c.length >= 2);
    const clauseCount = rawClauses.length >= 2 ? rawClauses.length : 1;
    itemCount = Math.max(1, numberedCount, clauseCount);
  }
  const cleanCharLen = String(seg?.text || '').replace(/\s+/g, '').length;
  const highTextDensity = itemCount >= DENSE_ITEM_COUNT || (durationS > 0 && cleanCharLen / durationS > 7.5);
  return { item_count: itemCount, high_text_density: highTextDensity };
}

// 手写简报和分镜可能只有汇总值。显式高密和条目数只可收紧，不可覆盖实算结果。
export function resolveSegmentDensity(seg, durationS) {
  const measured = computeItemCountAndDensity(seg, durationS);
  const declared = Number(seg.item_count);
  const item_count = Number.isSafeInteger(declared) ? Math.max(declared, measured.item_count) : measured.item_count;
  return {
    item_count,
    high_text_density: seg.high_text_density === true || measured.high_text_density || item_count >= DENSE_ITEM_COUNT,
  };
}

function deriveAvailableAssetsFromBrief(productBrief) {
  const assets = new Set();
  const proofs = [];
  if (productBrief?.pain_and_cost?.cost_evidence) {
    proofs.push(productBrief.pain_and_cost.cost_evidence);
  }
  if (Array.isArray(productBrief?.capability_and_proofs)) {
    for (const item of productBrief.capability_and_proofs) {
      if (item?.proof) proofs.push(item.proof);
    }
  }
  for (const pr of proofs) {
    const hasPairedBeforeAfter =
      typeof pr.before_asset_rel_path === 'string' &&
      pr.before_asset_rel_path.trim().length > 0 &&
      typeof pr.after_asset_rel_path === 'string' &&
      pr.after_asset_rel_path.trim().length > 0;
    const hasSingleAsset = typeof pr.asset_rel_path === 'string' && pr.asset_rel_path.trim().length > 0;

    if (pr.proof_type === 'before_after_screenshot' || hasPairedBeforeAfter) {
      assets.add('product_screenshot');
      assets.add('before_screenshot');
      assets.add('after_screenshot');
    } else if (pr.media_type === 'image' && hasSingleAsset) {
      assets.add('product_screenshot');
    }
    if (pr.media_type === 'video' && hasSingleAsset) {
      assets.add('screen_recording');
    }
    if (pr.proof_type === 'official_spec') {
      assets.add('quote_source_doc');
    }
  }
  if (productBrief?.production_prefs?.host_mode === 'human_on_camera') {
    assets.add('host_footage');
  }
  return [...assets].sort();
}

/**
 * 单调 DP：将 N 个时序口播段划分为 K 个非空连续区间，最小化每组时长占比与 targetRatios 的平方误差之和
 */
export function partitionMonotonicDP(durations, targetRatios) {
  const N = durations.length;
  const K = targetRatios.length;
  const total = durations.reduce((a, b) => a + b, 0) || 1;
  const prefix = [0];
  for (let i = 0; i < N; i += 1) prefix.push(prefix[i] + durations[i]);

  const dp = Array.from({ length: K + 1 }, () => Array(N + 1).fill(Infinity));
  const prev = Array.from({ length: K + 1 }, () => Array(N + 1).fill(-1));
  dp[0][0] = 0;

  for (let k = 1; k <= K; k += 1) {
    const ratio = targetRatios[k - 1];
    for (let j = k; j <= N - (K - k); j += 1) {
      for (let i = k - 1; i < j; i += 1) {
        if (!Number.isFinite(dp[k - 1][i])) continue;
        const groupShare = (prefix[j] - prefix[i]) / total;
        const cost = dp[k - 1][i] + (groupShare - ratio) ** 2;
        if (cost < dp[k][j] - 1e-12) {
          dp[k][j] = cost;
          prev[k][j] = i;
        }
      }
    }
  }

  const assigned = Array(N).fill(0);
  let cur = N;
  for (let k = K; k >= 1; k -= 1) {
    const start = prev[k][cur];
    for (let idx = start; idx < cur; idx += 1) {
      assigned[idx] = k - 1;
    }
    cur = start;
  }
  return assigned;
}

function pickTriggerWordFromText(text) {
  const clean = String(text || '').trim();
  const tokens = clean.match(/[\u4e00-\u9fa5A-Za-z0-9]{2,8}/g);
  if (tokens && tokens.length > 0) return tokens[0].slice(0, Math.min(4, tokens[0].length));
  return clean.slice(0, Math.min(4, clean.length));
}

export function buildStoryboardBrief({
  productBriefPath,
  scriptTimelinePath,
  outPath = '',
  fsMod = fs,
} = {}) {
  if (!productBriefPath || !scriptTimelinePath) {
    const err = new Error('build-brief 需要同时提供 --product-brief 与 --script-timeline');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const productBrief = readJsonFile(path.resolve(productBriefPath), fsMod);
  const timeline = readJsonFile(path.resolve(scriptTimelinePath), fsMod);
  const structure = readJsonFile(STRUCTURE_AB_ROLL_PATH, fsMod);

  const pbVal = validateProductBriefSchema(productBrief);
  if (!pbVal.ok) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'PRODUCT_BRIEF_INVALID',
      errors: pbVal.errors,
      error: `product-brief 未通过 Schema 校验（共 ${pbVal.errors.length} 项错误）`,
    };
  }
  const prefs = productBrief.production_prefs;

  const rawSegs = Array.isArray(timeline?.script_segments) ? timeline.script_segments : [];
  if (rawSegs.length < 4) {
    return {
      ok: false,
      exitCode: EXIT_BAD_INPUT,
      code: 'TOO_FEW_SEGMENTS_FOR_AB_ROLL',
      error: `script_segments 至少需要 4 段（当前 ${rawSegs.length} 段），无法构成产品口播核心四拍/七拍结构`,
    };
  }

  let prevEnd = 0;
  const durations = [];
  for (let i = 0; i < rawSegs.length; i += 1) {
    const s = rawSegs[i];
    const startS = Number(s?.start_s);
    const endS = Number(s?.end_s);
    if (!String(s?.id || '').trim() || !String(s?.text || '').trim()) {
      const err = new Error(`script_segments[${i}] 缺少 id 或 text`);
      err.code = 'BAD_INPUT';
      throw err;
    }
    if (!Number.isFinite(startS) || !Number.isFinite(endS) || startS < 0 || endS <= startS) {
      const err = new Error(`script_segments[${i}] 时间非法（${s?.start_s} -> ${s?.end_s}）`);
      err.code = 'BAD_INPUT';
      throw err;
    }
    if (i > 0 && startS < prevEnd - 1e-6) {
      const err = new Error(`script_segments[${i}] 时间重叠或非单调递增（start_s=${startS} < prevEnd=${prevEnd}）`);
      err.code = 'BAD_INPUT';
      throw err;
    }
    if (s.beat_hint !== undefined && !VALID_NARRATIVE_BEATS.includes(s.beat_hint)) {
      const err = new Error(`script_segments[${i}] beat_hint 非法：${s.beat_hint}`);
      err.code = 'BAD_INPUT';
      throw err;
    }
    if (s.requested_role !== undefined && s.requested_role !== 'segment-scene' && s.requested_role !== 'transition') {
      const err = new Error(`script_segments[${i}] requested_role 非法：${s.requested_role}`);
      err.code = 'BAD_INPUT';
      throw err;
    }
    prevEnd = endS;
    durations.push(round3(endS - startS));
  }

  const totalDur = Number.isFinite(Number(timeline.total_duration_sec)) && Number(timeline.total_duration_sec) > 0
    ? Number(timeline.total_duration_sec)
    : round3(prevEnd);

  const availableAssets = Array.isArray(timeline.available_assets)
    ? timeline.available_assets.filter((a) => VALID_ASSET_SLOTS.includes(a))
    : deriveAvailableAssetsFromBrief(productBrief);

  const beatMetaById = new Map(structure.beats.map((b) => [b.beatId, b]));
  const useSeven = rawSegs.length >= 7;
  const targetBeatIds = useSeven ? structure.beats.map((b) => b.beatId) : [...CORE_FOUR_BEATS];
  const targetRatios = useSeven ? structure.beats.map((b) => b.shareRatio) : [...CORE_FOUR_RATIOS];
  const dpGroupIdx = partitionMonotonicDP(durations, targetRatios);

  // Build claim lookup from productBrief
  const claimMap = new Map();
  if (productBrief.pain_and_cost?.cost_claim_id && productBrief.pain_and_cost?.cost_evidence) {
    claimMap.set(productBrief.pain_and_cost.cost_claim_id, {
      claim_id: productBrief.pain_and_cost.cost_claim_id,
      proof: productBrief.pain_and_cost.cost_evidence,
    });
  }
  const capProofs = Array.isArray(productBrief.capability_and_proofs) ? productBrief.capability_and_proofs : [];
  for (const cp of capProofs) {
    if (cp?.claim_id && cp?.proof) {
      claimMap.set(cp.claim_id, { claim_id: cp.claim_id, proof: cp.proof });
    }
  }

  let proofCursor = 0;
  const segments = rawSegs.map((s, idx) => {
    const durationS = durations[idx];
    const beatId = s.beat_hint || targetBeatIds[dpGroupIdx[idx]];
    const beatMeta = beatMetaById.get(beatId);
    const rollRole = beatMeta?.defaultRollRole || 'b_roll_proof';
    const requestedRole = s.requested_role || 'segment-scene';
    const { item_count, high_text_density } = computeItemCountAndDensity(s, durationS);

    const segOut = {
      id: `SEG${String(idx + 1).padStart(2, '0')}`,
      script_segment_id: String(s.id).trim(),
      start_s: Number(s.start_s),
      end_s: Number(s.end_s),
      duration_s: durationS,
      text: String(s.text).trim(),
      ...(Array.isArray(s.bullet_items) ? { bullet_items: s.bullet_items } : {}),
      narrative_beat: beatId,
      roll_role: rollRole,
      requestedRole,
      available_assets: [...availableAssets],
      item_count,
      high_text_density,
    };

    if (rollRole === 'b_roll_proof') {
      let chosenClaim = null;
      if (s.claim_ref && claimMap.has(s.claim_ref)) {
        chosenClaim = claimMap.get(s.claim_ref);
      } else if (beatId === 'status_quo_cost' && productBrief.pain_and_cost?.cost_claim_id) {
        chosenClaim = claimMap.get(productBrief.pain_and_cost.cost_claim_id);
      } else if (capProofs.length > 0) {
        const picked = capProofs[proofCursor % capProofs.length];
        proofCursor += 1;
        chosenClaim = claimMap.get(picked.claim_id);
      } else if (claimMap.size > 0) {
        chosenClaim = claimMap.values().next().value;
      }
      if (chosenClaim) {
        segOut.claim_ref = chosenClaim.claim_id;
        segOut.proof_binding = structuredClone(chosenClaim.proof);
      }
      segOut.trigger_word = String(s.trigger_word || '').trim() || pickTriggerWordFromText(s.text);
    }

    return segOut;
  });

  const sbBrief = {
    schemaVersion: 1,
    product_id: String(productBrief.product.id).trim(),
    structure_id: 'product-value-ab-roll',
    host_mode: prefs.host_mode,
    platform: String(prefs.platform).trim(),
    aspect_ratio: String(prefs.aspect_ratio).trim(),
    render_engine: prefs.render_engine_pref,
    preferred_skin_id: String(prefs.preferred_skin_id).trim(),
    audio_master: {
      source_path: String(timeline.audio_source_path || 'audio/voice-master.wav').trim(),
      duration_sec: totalDur,
      script_segments: rawSegs.map((s) => ({
        id: String(s.id).trim(),
        start_s: Number(s.start_s),
        end_s: Number(s.end_s),
        text: String(s.text).trim(),
      })),
    },
    segments,
  };

  if (outPath) {
    writeJsonAtomic(path.resolve(outPath), sbBrief, fsMod);
  }

  return {
    ok: true,
    exitCode: EXIT_OK,
    action: 'build-brief',
    outFile: outPath ? path.resolve(outPath) : null,
    segmentCount: segments.length,
    beatsAssigned: segments.map((s) => s.narrative_beat),
    brief: sbBrief,
  };
}

function loadUnifiedOfficialPool({ catalogPath, shotIndexPath, env = process.env, dcsSkillRoot = DCS_SKILL_ROOT, homeDir = os.homedir(), hashesPath = OFFICIAL_HASHES_PATH, fsMod = fs }) {
  const paths = resolveOfficialVideoAssetPaths({ catalogPath, shotIndexPath, env, dcsSkillRoot, homeDir, fsMod });

  if (!fsMod.existsSync(paths.catalogPath)) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'OFFICIAL_CATALOG_MISSING',
      error: `未找到官方组件目录：${paths.catalogPath}（来源：${paths.source}）`,
    };
  }
  if (!fsMod.existsSync(paths.shotIndexPath)) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'OFFICIAL_SHOT_INDEX_MISSING',
      error: `未找到官方 157 张镜头卡索引：${paths.shotIndexPath}（来源：${paths.source}）`,
    };
  }

  const catVerify = verifyTrustedCatalog(paths.catalogPath, { hashesPath, fsMod });
  if (!catVerify.ok) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'OFFICIAL_ASSET_HASH_MISMATCH',
      detailCode: catVerify.code,
      error: `官方组件目录校验失败：${catVerify.error}`,
    };
  }
  if (catVerify.entry.kind === 'builtin-12') {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'RECOMMEND_REQUIRES_FULL_CATALOG',
      // 保留历史错误码别名便于旧调用方兼容判断
      legacyCode: 'RECOMMEND_REQUIRES_FULL_42_CATALOG',
      error: 'component-recommender recommend 必须使用官方完整组件目录（v0.8.0 / 55 条，兼容历史 v0.7.0 / 51 条、v0.6.0 / 46 条与 v0.5.0 / 42 条），禁止传入内置 12 条知识机制目录',
    };
  }

  const idxVerify = verifyTrustedShotIndex(paths.shotIndexPath, { hashesPath, fsMod });
  if (!idxVerify.ok) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'OFFICIAL_ASSET_HASH_MISMATCH',
      detailCode: idxVerify.code,
      error: `官方镜头卡索引校验失败：${idxVerify.error}`,
    };
  }

  const pool = [];
  const rawComponents = Array.isArray(catVerify.data?.components) ? catVerify.data.components : [];
  for (const c of rawComponents) {
    assertValidRecommendProfile(c.recommendProfile, c.id);
    pool.push({
      id: c.id,
      name: c.name,
      source: `official-catalog-${rawComponents.length}`,
      license: c.license,
      attribution: c.provenance?.attribution || '',
      supersededBy: c.supersededBy || null,
      recommendProfile: c.recommendProfile,
    });
  }

  const rawShots = Array.isArray(idxVerify.data?.items) ? idxVerify.data.items : [];
  for (const s of rawShots) {
    assertValidRecommendProfile(s.recommendProfile, s.canonicalId);
    pool.push({
      id: s.canonicalId,
      name: s.name || s.slug,
      source: 'official-shot-index-157',
      license: s.license,
      attribution: s.attribution || '',
      supersededBy: null,
      recommendProfile: s.recommendProfile,
    });
  }

  pool.sort((a, b) => a.id.localeCompare(b.id));
  return {
    ok: true,
    pool,
    catalogPath: paths.catalogPath,
    shotIndexPath: paths.shotIndexPath,
    catalogSha256: catVerify.sha256,
    shotIndexSha256: idxVerify.sha256,
  };
}

function scoreCandidate(item, seg, weights, usageCounts, prevSelectedId, adoptionMap) {
  const pr = item.recommendProfile;
  // 1. Beat & roll match (0..30)
  const beatMatch = pr.supportedBeats.includes(seg.narrative_beat) ? 18 : 4;
  const rollMatch = pr.rollCompatibility.includes(seg.roll_role) ? 12 : 2;
  const sBeatRoll = ((beatMatch + rollMatch) / 30) * weights.beatAndRollMatch;

  // 2. Relational action & asset specificity fit (0..22)
  let actionScore = 10;
  const pt = seg.proof_binding?.proof_type || '';
  if (pt === 'before_after_screenshot' && pr.relationalAction.includes('before_after')) actionScore = 22;
  else if (pt === 'real_capture' && (pr.relationalAction.includes('capture') || pr.relationalAction.includes('spotlight'))) actionScore = 21;
  else if (seg.narrative_beat === 'status_quo_cost' && (pr.relationalAction.includes('metric') || pr.relationalAction.includes('digit'))) actionScore = 20;
  else if (seg.narrative_beat === 'cta' && (pr.relationalAction.includes('checklist') || pr.relationalAction.includes('verdict') || pr.relationalAction.includes('closing'))) actionScore = 19;
  else if (pr.requiredAssets.length > 0 && pr.requiredAssets.every((a) => seg.available_assets.includes(a))) actionScore = 17;
  const sAction = (actionScore / 22) * weights.relationalActionFit;

  // 3. Duration fit (0..18)
  const d = pr.durationSec;
  let durScore = 18;
  if (seg.duration_s < d.min) {
    durScore = Math.max(0, 8 - (d.min - seg.duration_s) * 3);
  } else if (seg.duration_s > d.max) {
    durScore = Math.max(4, 14 - (seg.duration_s - d.max) * 1.5);
  } else {
    const dist = Math.abs(seg.duration_s - d.typical);
    durScore = Math.max(8, 18 - dist * 2.2);
  }
  const sDuration = (durScore / 18) * weights.durationFit;

  // 4. Diversity & freshness (0..20)
  const used = usageCounts.get(item.id) || 0;
  let divScore = 20;
  if (item.id === prevSelectedId) divScore -= 12;
  if (used > 0) {
    divScore -= pr.dedupScope === 'unique-structure' ? 16 : used * 6;
  }
  divScore = Math.max(0, divScore);
  const sDiv = (divScore / 20) * weights.diversityAndFreshness;

  // 5. Historical adoption (0..10)
  const histRaw = adoptionMap.has(item.id) ? Number(adoptionMap.get(item.id)) : 5.0;
  const histClamped = Math.min(10, Math.max(0, Number.isFinite(histRaw) ? histRaw : 5.0));
  const sHist = (histClamped / 10) * weights.historicalAdoption;

  return round3(sBeatRoll + sAction + sDuration + sDiv + sHist);
}

export function recommendComponents({
  briefPath,
  catalogPath = '',
  shotIndexPath = '',
  adoptionStatsPath = '',
  emitManifestDraftPath = '',
  env = process.env,
  dcsSkillRoot = DCS_SKILL_ROOT,
  homeDir = os.homedir(),
  hashesPath = OFFICIAL_HASHES_PATH,
  fsMod = fs,
} = {}) {
  if (!briefPath) {
    const err = new Error('recommend 需要提供 --brief <storyboard-brief.json>');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const brief = readJsonFile(path.resolve(briefPath), fsMod);
  const weightsDoc = readJsonFile(DEFAULT_WEIGHTS_PATH, fsMod);
  const weights = weightsDoc.weights;
  const nearMissPenalty = Number(weightsDoc.defaults?.nearMissPenalty ?? 15);

  const adoptionMap = new Map();
  if (adoptionStatsPath) {
    const rawStats = readJsonFile(path.resolve(adoptionStatsPath), fsMod);
    if (rawStats && typeof rawStats === 'object') {
      for (const [k, v] of Object.entries(rawStats.scores || rawStats)) {
        if (Number.isFinite(Number(v))) adoptionMap.set(k, Number(v));
      }
    }
  }

  const loaded = loadUnifiedOfficialPool({
    catalogPath,
    shotIndexPath,
    env,
    dcsSkillRoot,
    homeDir,
    hashesPath,
    fsMod,
  });
  if (!loaded.ok) return loaded;

  const segments = Array.isArray(brief.segments) ? brief.segments : [];
  if (segments.length === 0) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'EMPTY_SEGMENTS',
      error: 'storyboard-brief.segments 不能为空',
    };
  }

  const usageCounts = new Map();
  let prevSelectedId = '';
  const recommendations = [];

  for (const seg of segments) {
    // H0: B-roll without claim_ref is blocked
    if (seg.roll_role === 'b_roll_proof' && !String(seg.claim_ref || '').trim()) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'DECORATIVE_BROLL_BLOCKED',
        segmentId: seg.id,
        error: `${seg.id} 为 b_roll_proof 但缺少 claim_ref，禁止无证据装饰性 B-roll`,
      };
    }

    const reqRole = seg.requestedRole || 'segment-scene';
    const availAssets = Array.isArray(seg.available_assets) ? seg.available_assets : [];

    const span = Number(seg.end_s) - Number(seg.start_s);
    const density = resolveSegmentDensity(seg, span > 0 ? span : Number(seg.duration_s));

    // Strict pass H1 + H2 + H3 + H4
    const strictCandidates = [];
    const nearMissCandidates = [];

    for (const item of loaded.pool) {
      // H1: Commercial license whitelist
      if (!evaluateLicense(item.license, { allowCommercialOnly: true }).ok) continue;
      // H2: Superseded folded + exclude sequence-grammar + exact componentRole match
      if (item.supersededBy) continue;
      const pr = item.recommendProfile;
      if (pr.componentRole === 'sequence-grammar') continue;
      if (pr.componentRole !== reqRole) continue;
      // H3: Engine match + high_text_density blocks 3D perspective
      if (!pr.engineRequirements.engines.includes(brief.render_engine)) continue;
      if (density.high_text_density && pr.engineRequirements.requires3dPerspective === true) continue;

      // H4: Duration min & required assets
      const durOk = Number(seg.duration_s) >= pr.durationSec.min;
      const assetsOk = pr.requiredAssets.every((a) => availAssets.includes(a));
      const baseScore = scoreCandidate(item, seg, weights, usageCounts, prevSelectedId, adoptionMap);

      if (durOk && assetsOk) {
        strictCandidates.push({ item, score: baseScore, nearMiss: false });
      } else {
        nearMissCandidates.push({
          item,
          score: round3(Math.max(0, baseScore - nearMissPenalty)),
          nearMiss: true,
          nearMissReason: !durOk ? '时长略短于组件最小建议时长' : '缺少部分推荐素材槽位',
        });
      }
    }

    const cmp = (a, b) => (b.score !== a.score ? b.score - a.score : a.item.id.localeCompare(b.item.id));
    strictCandidates.sort(cmp);
    nearMissCandidates.sort(cmp);

    const combined = [...strictCandidates];
    if (combined.length < 3) {
      for (const nm of nearMissCandidates) {
        if (combined.length >= 3) break;
        combined.push(nm);
      }
    }

    const top3 = combined.slice(0, 3);
    if (top3.length < 3) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'INSUFFICIENT_CANDIDATES',
        segmentId: seg.id,
        error: `${seg.id} 经硬过滤与同角色近失回填后仍不足 3 个候选（当前 ${top3.length}）`,
      };
    }

    const winner = top3[0].item;
    usageCounts.set(winner.id, (usageCounts.get(winner.id) || 0) + 1);
    prevSelectedId = winner.id;

    const pipState =
      density.high_text_density || winner.recommendProfile.hostPipPolicy === 'force_hidden_dense'
        ? 'hidden'
        : brief.host_mode === 'human_on_camera'
          ? 'corner'
          : 'hidden';

    recommendations.push({
      segment_id: seg.id,
      script_segment_id: seg.script_segment_id,
      narrative_beat: seg.narrative_beat,
      roll_role: seg.roll_role,
      requestedRole: reqRole,
      ...density,
      pip_state: pipState,
      selected_id: winner.id,
      top3: top3.map((c, idx) => ({
        id: c.item.id,
        name: c.item.name,
        source: c.item.source,
        license: c.item.license,
        ...(c.item.attribution ? { attribution: c.item.attribution } : {}),
        requires3dPerspective: c.item.recommendProfile.engineRequirements.requires3dPerspective,
        score: c.score,
        nearMiss: c.nearMiss,
        decision: idx === 0 ? 'selected' : 'rejected',
        reason:
          idx === 0
            ? `贴合 ${seg.narrative_beat} 节拍与 ${seg.roll_role} 角色（动作 ${c.item.recommendProfile.relationalAction}，综合分 ${c.score}）`
            : `作为同角色备选（动作 ${c.item.recommendProfile.relationalAction}，综合分 ${c.score}），节奏与证据契合度略低于首选 ${winner.id}`,
      })),
    });
  }

  let draftFile = null;
  if (emitManifestDraftPath) {
    const manifestDraft = {
      schemaVersion: 1,
      project_id: brief.product_id,
      tier: 'express',
      engine: brief.render_engine,
      structure_id: brief.structure_id,
      skin_id: brief.preferred_skin_id,
      host_mode: brief.host_mode,
      platform: brief.platform,
      aspect_ratio: brief.aspect_ratio,
      fps: 30,
      audio_master: brief.audio_master,
      constraints: {
        max_consecutive_same_mechanism: 2,
        max_mechanism_share: 0.45,
        allow_commercial_only: true,
      },
      segments: segments.map((seg, i) => {
        const rec = recommendations[i];
        return {
          id: seg.id,
          script_segment_id: seg.script_segment_id,
          start_s: seg.start_s,
          end_s: seg.end_s,
          narrative_beat: seg.narrative_beat,
          roll_role: seg.roll_role,
          text: seg.text,
          ...(Array.isArray(seg.bullet_items) ? { bullet_items: seg.bullet_items } : {}),
          item_count: rec.item_count,
          high_text_density: rec.high_text_density,
          pip_state: rec.pip_state,
          visual_route: 'parametric-code',
          visible_action: `围绕 ${seg.narrative_beat} 呈现 ${rec.top3[0].name} 核心证据变化与焦点落定`,
          selected_mechanism_id: rec.selected_id,
          ...(seg.claim_ref ? { claim_ref: seg.claim_ref } : {}),
          ...(seg.proof_binding ? { proof_binding: seg.proof_binding } : {}),
          ...(seg.trigger_word ? { trigger_word: seg.trigger_word } : {}),
          candidates: rec.top3.map((c) => ({
            id: c.id,
            name: c.name,
            source: c.source,
            license: c.license,
            ...(c.attribution ? { attribution: c.attribution } : {}),
            decision: c.decision,
            reason: c.reason,
          })),
        };
      }),
    };
    draftFile = path.resolve(emitManifestDraftPath);
    writeJsonAtomic(draftFile, manifestDraft, fsMod);
  }

  return {
    ok: true,
    exitCode: EXIT_OK,
    action: 'recommend',
    catalogPath: loaded.catalogPath,
    shotIndexPath: loaded.shotIndexPath,
    catalogSha256: loaded.catalogSha256,
    shotIndexSha256: loaded.shotIndexSha256,
    manifestDraftPath: draftFile,
    segmentCount: recommendations.length,
    recommendations,
  };
}

function printHelp() {
  console.log(
    [
      '用法：',
      '  node scripts/component-recommender.mjs build-brief --product-brief <pb.json> --script-timeline <t.json> --out <sb-brief.json> [--json]',
      '  node scripts/component-recommender.mjs recommend --brief <sb-brief.json> [--catalog <55-catalog.json>] [--shot-index <157-index.json>] [--adoption-stats <stats.json>] [--emit-manifest-draft <draft.json>] [--json]',
      '  说明：--catalog 默认指向官方 55 条组件目录（v0.8.0），同时向后兼容历史 51 条（v0.7.0）、46 条（v0.6.0）与 42 条（v0.5.0）目录；禁止传入内置 12 条知识机制目录。',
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
    if (cmd === 'build-brief') {
      res = buildStoryboardBrief({
        productBriefPath: flags['product-brief'] || '',
        scriptTimelinePath: flags['script-timeline'] || '',
        outPath: flags.out || '',
      });
    } else if (cmd === 'recommend') {
      res = recommendComponents({
        briefPath: flags.brief || '',
        catalogPath: flags.catalog || '',
        shotIndexPath: flags['shot-index'] || '',
        adoptionStatsPath: flags['adoption-stats'] || '',
        emitManifestDraftPath: flags['emit-manifest-draft'] || '',
      });
    } else {
      const err = new Error(`未知子命令：${cmd}（仅支持 build-brief / recommend）`);
      err.code = 'BAD_INPUT';
      throw err;
    }
    emitResult(res, { asJson: Boolean(flags.json) });
    process.exit(res.exitCode ?? (res.ok ? EXIT_OK : EXIT_GATE_FAIL));
  } catch (err) {
    emitResult({ ok: false, code: err.code || 'BAD_INPUT', error: err.message }, { asJson: process.argv.includes('--json') });
    process.exit(EXIT_BAD_INPUT);
  }
}
