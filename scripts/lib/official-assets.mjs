/**
 * director-cut-studio: 跨技能官方资产定位、Canonical JSON SHA-256 白名单与 10 键 recommendProfile 契约
 *
 * 零第三方依赖，纯 Node.js >=22.19 内置模块。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripBom } from './fs-safe.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DCS_SKILL_ROOT = path.resolve(__dirname, '..', '..');
export const BUILTIN_CATALOG_PATH = path.join(DCS_SKILL_ROOT, 'assets', 'mechanisms', 'catalog.json');
export const OFFICIAL_HASHES_PATH = path.join(DCS_SKILL_ROOT, 'assets', 'official-catalog-hashes.json');

export const VALID_COMPONENT_ROLES = Object.freeze(['segment-scene', 'transition', 'sequence-grammar']);
export const VALID_ASSET_SLOTS = Object.freeze([
  'product_screenshot',
  'before_screenshot',
  'after_screenshot',
  'screen_recording',
  'quote_source_doc',
  'host_footage',
]);
export const VALID_PROFILE_ENGINES = Object.freeze(['hyperframes', 'remotion']);
export const VALID_NARRATIVE_BEATS = Object.freeze([
  'pain_hook',
  'status_quo_cost',
  'alternatives_fail',
  'capability_turn',
  'live_proof',
  'why_this_differentiator',
  'cta',
]);
export const VALID_ROLL_ROLES = Object.freeze([
  'a_roll_anchor',
  'a_roll_overlay',
  'b_roll_proof',
  'ab_bridge',
]);
export const VALID_HOST_MODES = Object.freeze([
  'human_on_camera',
  'voice_anchor_stage',
  'product_hands_on',
]);
export const VALID_HOST_PIP_POLICIES = Object.freeze(['allow_corner', 'force_hidden_dense']);
export const VALID_DEDUP_SCOPES = Object.freeze(['unique-structure', 'repeatable-carrier']);
export const VALID_PROOF_TYPES = Object.freeze([
  'real_capture',
  'before_after_screenshot',
  'official_spec',
  'benchmark_chart',
  'formula_estimate',
]);
export const VALID_PROOF_MEDIA_TYPES = Object.freeze(['image', 'video', 'document', 'chart', 'text']);
export const VALID_ASPECT_RATIOS = Object.freeze(['9:16', '16:9', '1:1', '4:5']);

const BRIEF_SHA256_RE = /^[0-9a-f]{64}$/i;

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function trimmedLen(v) {
  return typeof v === 'string' ? v.trim().length : 0;
}

function nonEmptyCharLen(v) {
  return typeof v === 'string' ? v.replace(/\s+/g, '').length : 0;
}

/**
 * 与 schemas/product-brief.schema.json 100% 对齐的零依赖共享校验器（供 component-gate 与 component-recommender 共用）
 * 返回 { ok, errors, claimIds, claimProofMap }
 */
export function validateProductBriefSchema(brief) {
  const errors = [];
  const claimIds = new Set();
  const claimProofMap = new Map();

  const pushInvalid = (message) => {
    errors.push({ code: 'PRODUCT_BRIEF_INVALID', segmentId: null, message });
  };

  const checkStr = (val, label, minLen = 1) => {
    if (typeof val !== 'string' || trimmedLen(val) < minLen) {
      pushInvalid(`${label} 必须为非空字符串（至少 ${minLen} 字符）`);
      return false;
    }
    return true;
  };

  if (!isPlainObject(brief)) {
    pushInvalid('product-brief 顶层必须是 JSON 对象');
    return { ok: false, errors, claimIds, claimProofMap };
  }

  if (brief.schemaVersion !== 1) {
    pushInvalid(`product-brief.schemaVersion 必须为 1（当前：${JSON.stringify(brief.schemaVersion ?? null)}）`);
  }

  // 1. product
  if (!isPlainObject(brief.product)) {
    pushInvalid('product-brief 缺少必填对象块：product');
  } else {
    checkStr(brief.product.id, 'product.id', 2);
    checkStr(brief.product.name, 'product.name', 1);
    checkStr(brief.product.category, 'product.category', 2);
    checkStr(brief.product.one_line_value, 'product.one_line_value', 6);
  }

  // 2. audience_and_scene
  if (!isPlainObject(brief.audience_and_scene)) {
    pushInvalid('product-brief 缺少必填对象块：audience_and_scene');
  } else {
    checkStr(brief.audience_and_scene.primary_audience, 'audience_and_scene.primary_audience', 2);
    checkStr(brief.audience_and_scene.trigger_scene, 'audience_and_scene.trigger_scene', 4);
  }

  // 3. pain_and_cost
  if (!isPlainObject(brief.pain_and_cost)) {
    pushInvalid('product-brief 缺少必填对象块：pain_and_cost');
  } else {
    const pc = brief.pain_and_cost;
    checkStr(pc.pain_summary, 'pain_and_cost.pain_summary', 6);
    const costClaimOk = checkStr(pc.cost_claim_id, 'pain_and_cost.cost_claim_id', 2);
    if (!isPlainObject(pc.cost_evidence)) {
      pushInvalid('pain_and_cost.cost_evidence 必须为非空对象');
    } else {
      const ce = pc.cost_evidence;
      const metricOk = checkStr(ce.metric_statement, 'pain_and_cost.cost_evidence.metric_statement', 4);
      const methodOk = checkStr(ce.methodology_or_source, 'pain_and_cost.cost_evidence.methodology_or_source', 6);
      const ptOk = VALID_PROOF_TYPES.includes(ce.proof_type);
      if (!ptOk) {
        pushInvalid(`pain_and_cost.cost_evidence.proof_type 非法（当前：${JSON.stringify(ce.proof_type ?? null)}）`);
      }
      if (ce.media_type !== undefined && !VALID_PROOF_MEDIA_TYPES.includes(ce.media_type)) {
        pushInvalid(`pain_and_cost.cost_evidence.media_type 非法：${JSON.stringify(ce.media_type)}`);
      }
      if (ce.sha256 !== undefined && (typeof ce.sha256 !== 'string' || !BRIEF_SHA256_RE.test(ce.sha256.trim()))) {
        pushInvalid('pain_and_cost.cost_evidence.sha256 必须为 64 位十六进制哈希');
      }
      for (const optStr of ['asset_rel_path', 'source_ref', 'quote_excerpt', 'formula_note']) {
        if (ce[optStr] !== undefined && typeof ce[optStr] !== 'string') {
          pushInvalid(`pain_and_cost.cost_evidence.${optStr} 必须为字符串`);
        }
      }
      const hasDigit = typeof ce.metric_statement === 'string' && /\d/.test(ce.metric_statement);
      const hasMethodology =
        nonEmptyCharLen(ce.methodology_or_source) >= 6 ||
        nonEmptyCharLen(ce.formula_note) >= 6 ||
        nonEmptyCharLen(ce.source_ref) >= 4;
      if (hasDigit && !hasMethodology) {
        errors.push({
          code: 'UNVERIFIED_NUMERIC_CLAIM',
          segmentId: null,
          message: 'product-brief.pain_and_cost.cost_evidence 包含量化数字但缺少核验口径（methodology_or_source / formula_note / source_ref）',
        });
      }
      if (costClaimOk && metricOk && methodOk && ptOk) {
        const cid = pc.cost_claim_id.trim();
        claimIds.add(cid);
        claimProofMap.set(cid, ce);
      }
    }
  }

  // 4. existing_alternatives (minItems: 1, maxItems: 3)
  if (!Array.isArray(brief.existing_alternatives)) {
    pushInvalid('product-brief.existing_alternatives 必须为数组');
  } else if (brief.existing_alternatives.length < 1 || brief.existing_alternatives.length > 3) {
    pushInvalid(`product-brief.existing_alternatives 须包含 1–3 项（当前 ${brief.existing_alternatives.length} 项）`);
  } else {
    brief.existing_alternatives.forEach((alt, i) => {
      if (!isPlainObject(alt)) {
        pushInvalid(`existing_alternatives[${i}] 必须为对象`);
        return;
      }
      checkStr(alt.approach, `existing_alternatives[${i}].approach`, 2);
      checkStr(alt.structural_flaw, `existing_alternatives[${i}].structural_flaw`, 6);
    });
  }

  // 5. capability_and_proofs (minItems: 1, maxItems: 3)
  if (!Array.isArray(brief.capability_and_proofs)) {
    pushInvalid('product-brief.capability_and_proofs 必须为数组');
  } else if (brief.capability_and_proofs.length < 1 || brief.capability_and_proofs.length > 3) {
    pushInvalid(`product-brief.capability_and_proofs 须包含 1–3 项（当前 ${brief.capability_and_proofs.length} 项）`);
  } else {
    brief.capability_and_proofs.forEach((item, i) => {
      if (!isPlainObject(item)) {
        pushInvalid(`capability_and_proofs[${i}] 必须为对象`);
        return;
      }
      const cidOk = checkStr(item.claim_id, `capability_and_proofs[${i}].claim_id`, 2);
      checkStr(item.capability_statement, `capability_and_proofs[${i}].capability_statement`, 6);
      if (!isPlainObject(item.proof)) {
        pushInvalid(`capability_and_proofs[${i}].proof 必须为非空对象`);
        if (typeof item.capability_statement === 'string' && /\d/.test(item.capability_statement)) {
          errors.push({
            code: 'UNVERIFIED_NUMERIC_CLAIM',
            segmentId: null,
            message: `capability_and_proofs[${i}] 包含量化数字但缺少有效 proof`,
          });
        }
        return;
      }
      const pr = item.proof;
      const ptOk = VALID_PROOF_TYPES.includes(pr.proof_type);
      if (!ptOk) {
        pushInvalid(`capability_and_proofs[${i}].proof.proof_type 非法（当前：${JSON.stringify(pr.proof_type ?? null)}）`);
        if (typeof item.capability_statement === 'string' && /\d/.test(item.capability_statement)) {
          errors.push({
            code: 'UNVERIFIED_NUMERIC_CLAIM',
            segmentId: null,
            message: `capability_and_proofs[${item.claim_id || i}] 包含量化数字但缺少有效 proof_type`,
          });
        }
      }
      const mtOk = VALID_PROOF_MEDIA_TYPES.includes(pr.media_type);
      if (!mtOk) {
        pushInvalid(`capability_and_proofs[${i}].proof.media_type 非法（当前：${JSON.stringify(pr.media_type ?? null)}）`);
      }
      const outOk = checkStr(pr.observable_outcome, `capability_and_proofs[${i}].proof.observable_outcome`, 4);
      for (const hashKey of ['sha256', 'before_sha256', 'after_sha256']) {
        if (pr[hashKey] !== undefined && (typeof pr[hashKey] !== 'string' || !BRIEF_SHA256_RE.test(pr[hashKey].trim()))) {
          pushInvalid(`capability_and_proofs[${i}].proof.${hashKey} 必须为 64 位十六进制哈希`);
        }
      }
      for (const optStr of ['asset_rel_path', 'before_asset_rel_path', 'after_asset_rel_path', 'source_ref', 'quote_excerpt', 'formula_note']) {
        if (pr[optStr] !== undefined && typeof pr[optStr] !== 'string') {
          pushInvalid(`capability_and_proofs[${i}].proof.${optStr} 必须为字符串`);
        }
      }
      if (pr.safe_range_sec !== undefined) {
        if (
          !Array.isArray(pr.safe_range_sec) ||
          pr.safe_range_sec.length !== 2 ||
          !Number.isFinite(pr.safe_range_sec[0]) ||
          !Number.isFinite(pr.safe_range_sec[1]) ||
          pr.safe_range_sec[0] < 0 ||
          pr.safe_range_sec[1] <= pr.safe_range_sec[0]
        ) {
          pushInvalid(`capability_and_proofs[${i}].proof.safe_range_sec 必须为 [start, end] 合法时间区间`);
        }
      }
      if (cidOk && ptOk && mtOk && outOk) {
        const cid = item.claim_id.trim();
        claimIds.add(cid);
        claimProofMap.set(cid, pr);
      }
    });
  }

  // 6. why_this_product
  if (!isPlainObject(brief.why_this_product)) {
    pushInvalid('product-brief 缺少必填对象块：why_this_product');
  } else {
    checkStr(brief.why_this_product.core_differentiator, 'why_this_product.core_differentiator', 6);
    checkStr(brief.why_this_product.switching_or_fallback_guarantee, 'why_this_product.switching_or_fallback_guarantee', 6);
  }

  // 7. cta
  if (!isPlainObject(brief.cta)) {
    pushInvalid('product-brief 缺少必填对象块：cta');
  } else {
    checkStr(brief.cta.single_action, 'cta.single_action', 4);
    if (typeof brief.cta.hold_min_sec !== 'number' || !Number.isFinite(brief.cta.hold_min_sec) || brief.cta.hold_min_sec < 1.2) {
      pushInvalid(`product-brief.cta.hold_min_sec 必须为 >= 1.2 的数字（当前：${JSON.stringify(brief.cta.hold_min_sec ?? null)}）`);
    }
  }

  // 8. production_prefs
  if (!isPlainObject(brief.production_prefs)) {
    pushInvalid('product-brief 缺少必填对象块：production_prefs');
  } else {
    const pp = brief.production_prefs;
    if (!VALID_HOST_MODES.includes(pp.host_mode)) {
      pushInvalid(`production_prefs.host_mode 非法（当前：${JSON.stringify(pp.host_mode ?? null)}）`);
    }
    checkStr(pp.platform, 'production_prefs.platform', 2);
    if (!VALID_ASPECT_RATIOS.includes(pp.aspect_ratio)) {
      pushInvalid(`production_prefs.aspect_ratio 非法（当前：${JSON.stringify(pp.aspect_ratio ?? null)}）`);
    }
    if (
      typeof pp.target_duration_sec !== 'number' ||
      !Number.isFinite(pp.target_duration_sec) ||
      pp.target_duration_sec < 15 ||
      pp.target_duration_sec > 600
    ) {
      pushInvalid(`production_prefs.target_duration_sec 必须为 15–600 的数字（当前：${JSON.stringify(pp.target_duration_sec ?? null)}）`);
    }
    if (!VALID_PROFILE_ENGINES.includes(pp.render_engine_pref)) {
      pushInvalid(`production_prefs.render_engine_pref 非法（当前：${JSON.stringify(pp.render_engine_pref ?? null)}）`);
    }
    checkStr(pp.preferred_skin_id, 'production_prefs.preferred_skin_id', 2);
  }

  return {
    ok: errors.length === 0,
    errors,
    claimIds,
    claimProofMap,
  };
}

export function canonicalizeJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeJsonValue(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJsonString(obj) {
  return JSON.stringify(canonicalizeJsonValue(obj));
}

export function canonicalJsonSha256FromObject(obj) {
  return crypto.createHash('sha256').update(canonicalJsonString(obj), 'utf8').digest('hex');
}

/**
 * 计算 JSON 文件的 Canonical JSON SHA-256（去 BOM、拒绝末端软链、递归按键排序、无空白序列化）
 */
export function canonicalJsonSha256(filePath, fsMod = fs) {
  if (!filePath) {
    const err = new Error('缺少 JSON 文件路径');
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }
  const abs = path.resolve(filePath);
  if (!fsMod.existsSync(abs)) {
    const err = new Error(`文件不存在：${abs}`);
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }
  const lst = fsMod.lstatSync(abs);
  if (lst.isSymbolicLink()) {
    const err = new Error(`拒绝读取符号链接资产文件：${abs}`);
    err.code = 'UNSAFE_ASSET_SYMLINK';
    throw err;
  }
  if (!lst.isFile()) {
    const err = new Error(`资产路径不是普通文件：${abs}`);
    err.code = 'INVALID_ASSET_FILE';
    throw err;
  }
  const raw = stripBom(fsMod.readFileSync(abs, 'utf8'));
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (parseErr) {
    const err = new Error(`JSON 解析失败（${abs}）：${parseErr.message}`);
    err.code = 'INVALID_JSON';
    throw err;
  }
  return {
    absPath: abs,
    data: parsed,
    sha256: canonicalJsonSha256FromObject(parsed),
  };
}

/**
 * 10 键 recommendProfile 严格校验器
 */
export function assertValidRecommendProfile(profile, label = 'profile') {
  const fail = (msg) => {
    const err = new Error(`INVALID_RECOMMEND_PROFILE (${label}): ${msg}`);
    err.code = 'INVALID_RECOMMEND_PROFILE';
    throw err;
  };
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
    fail('must be a plain object');
  }
  const requiredKeys = [
    'componentRole',
    'durationSec',
    'requiredAssets',
    'engineRequirements',
    'supportedBeats',
    'rollCompatibility',
    'relationalAction',
    'hostPipPolicy',
    'dedupScope',
    'readabilityAndAudioContract',
  ];
  for (const k of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(profile, k)) {
      fail(`missing required key "${k}"`);
    }
  }
  for (const key of Object.keys(profile)) {
    if (!requiredKeys.includes(key)) fail(`unknown key ${key}`);
  }
  if (!VALID_COMPONENT_ROLES.includes(profile.componentRole)) {
    fail(`invalid componentRole "${profile.componentRole}"`);
  }
  const d = profile.durationSec;
  if (
    !d ||
    typeof d !== 'object' ||
    !Number.isFinite(d.min) ||
    !Number.isFinite(d.typical) ||
    !Number.isFinite(d.max) ||
    d.min < 0.5 ||
    d.min > d.typical ||
    d.typical > d.max ||
    d.max > 30.0
  ) {
    fail(`invalid durationSec ${JSON.stringify(d)}`);
  }
  if (
    !Array.isArray(profile.requiredAssets) ||
    !profile.requiredAssets.every((a) => VALID_ASSET_SLOTS.includes(a))
  ) {
    fail(`invalid requiredAssets ${JSON.stringify(profile.requiredAssets)}`);
  }
  const er = profile.engineRequirements;
  if (
    !er ||
    typeof er !== 'object' ||
    !Array.isArray(er.engines) ||
    er.engines.length < 1 ||
    !er.engines.every((e) => VALID_PROFILE_ENGINES.includes(e)) ||
    typeof er.requires3dPerspective !== 'boolean'
  ) {
    fail(`invalid engineRequirements ${JSON.stringify(er)}`);
  }
  if (er.requires3dPerspective) {
    if (!(er.engines.length === 1 && er.engines[0] === 'remotion')) {
      fail(`requires3dPerspective=true requires engines === ["remotion"]`);
    }
    if (profile.hostPipPolicy !== 'force_hidden_dense') {
      fail(`requires3dPerspective=true requires hostPipPolicy === "force_hidden_dense"`);
    }
  }
  if (
    !Array.isArray(profile.supportedBeats) ||
    profile.supportedBeats.length < 1 ||
    !profile.supportedBeats.every((b) => VALID_NARRATIVE_BEATS.includes(b))
  ) {
    fail(`invalid supportedBeats ${JSON.stringify(profile.supportedBeats)}`);
  }
  if (
    !Array.isArray(profile.rollCompatibility) ||
    profile.rollCompatibility.length < 1 ||
    !profile.rollCompatibility.every((r) => VALID_ROLL_ROLES.includes(r))
  ) {
    fail(`invalid rollCompatibility ${JSON.stringify(profile.rollCompatibility)}`);
  }
  if (typeof profile.relationalAction !== 'string' || !/^[a-z0-9_]+$/.test(profile.relationalAction)) {
    fail(`invalid relationalAction ${JSON.stringify(profile.relationalAction)}`);
  }
  if (!VALID_HOST_PIP_POLICIES.includes(profile.hostPipPolicy)) {
    fail(`invalid hostPipPolicy ${JSON.stringify(profile.hostPipPolicy)}`);
  }
  if (!VALID_DEDUP_SCOPES.includes(profile.dedupScope)) {
    fail(`invalid dedupScope ${JSON.stringify(profile.dedupScope)}`);
  }
  const rc = profile.readabilityAndAudioContract;
  if (
    !rc ||
    typeof rc !== 'object' ||
    !Number.isFinite(rc.minBodyFontPx) ||
    rc.minBodyFontPx < 12 ||
    !Number.isInteger(rc.maxHeadlineChars) ||
    rc.maxHeadlineChars < 4 ||
    !Number.isInteger(rc.maxItems) ||
    rc.maxItems < 1 ||
    typeof rc.safeZone20x9 !== 'boolean' ||
    typeof rc.forbidThreeLayerDup !== 'boolean' ||
    typeof rc.emitsBgmMuteRanges !== 'boolean'
  ) {
    fail(`invalid readabilityAndAudioContract ${JSON.stringify(rc)}`);
  }
  return true;
}

export function loadOfficialHashRegistry(hashesPath = OFFICIAL_HASHES_PATH, fsMod = fs) {
  const { data } = canonicalJsonSha256(hashesPath, fsMod);
  const trustedCatalogs = Array.isArray(data?.trustedCatalogs) ? data.trustedCatalogs : [];
  const trustedShotIndexes = Array.isArray(data?.trustedShotIndexes) ? data.trustedShotIndexes : [];
  return {
    raw: data,
    trustedCatalogs,
    trustedShotIndexes,
    catalogByHash: new Map(trustedCatalogs.map((e) => [String(e.canonicalSha256 || '').toLowerCase(), e])),
    shotIndexByHash: new Map(trustedShotIndexes.map((e) => [String(e.canonicalSha256 || '').toLowerCase(), e])),
  };
}

export function verifyTrustedCatalog(catalogPath, { hashesPath = OFFICIAL_HASHES_PATH, fsMod = fs } = {}) {
  const registry = loadOfficialHashRegistry(hashesPath, fsMod);
  let info;
  try {
    info = canonicalJsonSha256(catalogPath, fsMod);
  } catch (err) {
    return { ok: false, code: err.code === 'FILE_NOT_FOUND' ? 'OFFICIAL_CATALOG_MISSING' : 'UNTRUSTED_CATALOG_DIGEST', error: err.message };
  }
  const matched = registry.catalogByHash.get(info.sha256.toLowerCase());
  if (!matched) {
    return {
      ok: false,
      code: 'UNTRUSTED_CATALOG_DIGEST',
      sha256: info.sha256,
      absPath: info.absPath,
      error: `目录文件 Canonical JSON SHA-256（${info.sha256}）不在官方白名单内：${info.absPath}`,
    };
  }
  return {
    ok: true,
    entry: matched,
    sha256: info.sha256,
    absPath: info.absPath,
    data: info.data,
  };
}

export function verifyTrustedShotIndex(shotIndexPath, { hashesPath = OFFICIAL_HASHES_PATH, fsMod = fs } = {}) {
  const registry = loadOfficialHashRegistry(hashesPath, fsMod);
  let info;
  try {
    info = canonicalJsonSha256(shotIndexPath, fsMod);
  } catch (err) {
    return { ok: false, code: err.code === 'FILE_NOT_FOUND' ? 'OFFICIAL_SHOT_INDEX_MISSING' : 'UNTRUSTED_SHOT_INDEX_DIGEST', error: err.message };
  }
  const matched = registry.shotIndexByHash.get(info.sha256.toLowerCase());
  if (!matched) {
    return {
      ok: false,
      code: 'UNTRUSTED_SHOT_INDEX_DIGEST',
      sha256: info.sha256,
      absPath: info.absPath,
      error: `镜头卡索引文件 Canonical JSON SHA-256（${info.sha256}）不在官方白名单内：${info.absPath}`,
    };
  }
  return {
    ok: true,
    entry: matched,
    sha256: info.sha256,
    absPath: info.absPath,
    data: info.data,
  };
}

/**
 * 三级路径解析器：
 * 1) 显式 --catalog / --shot-index
 * 2) process.env.DCS_VIDEO_COMPONENTS_DIR（已设则严禁回退）
 * 3) 同级 ../dsbot-hive/templates/video-components → ~/.agents/skills/dsbot-hive/templates/video-components
 */
export function resolveOfficialVideoAssetPaths({
  catalogPath = '',
  shotIndexPath = '',
  env = process.env,
  dcsSkillRoot = DCS_SKILL_ROOT,
  homeDir = os.homedir(),
  fsMod = fs,
} = {}) {
  const envDir = String(env?.DCS_VIDEO_COMPONENTS_DIR || '').trim();
  let baseDir = '';
  let source = '';

  if (envDir) {
    baseDir = path.resolve(envDir);
    source = 'env:DCS_VIDEO_COMPONENTS_DIR';
  } else {
    const siblingDir = path.resolve(dcsSkillRoot, '..', 'dsbot-hive', 'templates', 'video-components');
    const homeDirCandidate = path.join(homeDir, '.agents', 'skills', 'dsbot-hive', 'templates', 'video-components');
    if (fsMod.existsSync(siblingDir)) {
      baseDir = siblingDir;
      source = 'sibling:dsbot-hive';
    } else {
      baseDir = homeDirCandidate;
      source = 'home:.agents/skills/dsbot-hive';
    }
  }

  const resolvedCatalog = catalogPath
    ? path.resolve(catalogPath)
    : path.join(baseDir, 'catalog.json');
  const resolvedShotIndex = shotIndexPath
    ? path.resolve(shotIndexPath)
    : path.join(baseDir, 'shot-cards-index.json');

  return {
    catalogPath: resolvedCatalog,
    shotIndexPath: resolvedShotIndex,
    baseDir,
    source,
    envPinned: Boolean(envDir),
  };
}
