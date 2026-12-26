#!/usr/bin/env node
/**
 * director-cut-studio: 分镜组件选型、许可白名单、官方哈希验真、A/B-Roll 证据对账与关键帧门禁（零依赖、跨平台）
 *
 * 用法：
 *   node scripts/component-gate.mjs check \
 *     --manifest <storyboard-manifest.json> \
 *     --catalog <official-catalog.json> \
 *     [--shot-index <official-shot-cards-index.json>] \
 *     [--mode product-ab-roll|legacy-knowledge] \
 *     [--product-brief <product-brief.json>] [--script-timeline <script-timeline.json>] \
 *     [--project-dir <director-project-dir>] \
 *     [--stage plan|keyframes] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSegmentDensity } from './component-recommender.mjs';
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
import {
  OFFICIAL_HASHES_PATH,
  VALID_HOST_MODES,
  VALID_NARRATIVE_BEATS,
  VALID_ROLL_ROLES,
  validateProductBriefSchema,
  verifyTrustedCatalog,
  verifyTrustedShotIndex,
} from './lib/official-assets.mjs';

const VALID_STAGES = new Set(['plan', 'keyframes']);
export const VALID_MODES = new Set(['product-ab-roll', 'legacy-knowledge']);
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
const VALID_PROOF_TYPES = new Set([
  'real_capture',
  'before_after_screenshot',
  'official_spec',
  'benchmark_chart',
  'formula_estimate',
]);
const ALLOWED_CLI_FLAGS = new Set([
  'manifest',
  'catalog',
  'shot-index',
  'mode',
  'product-brief',
  'script-timeline',
  'project-dir',
  'stage',
  'json',
  'help',
  'h',
  'flow-home',
  'flow-sources',
]);

const BARE_TEXT_FALLBACK_RE = /^(?:纯大字页|大字报|白底黑字|纯文字页|通用模板|大字卡)$/i;
const FILLER_REASON_RE = /^(?:好看|合适|默认|推荐|随便|不错|可以|不需要|不合适|略|无|ok|good|nice|default|n\/a)$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp)$/i;

function nonEmptyLen(s) {
  return String(s || '').replace(/\s+/g, '').length;
}

function normalizeWs(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function normalizeCompareText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function isNearDuplicateText(a, b) {
  const na = normalizeCompareText(a);
  const nb = normalizeCompareText(b);
  if (na.length < 4 || nb.length < 4) return false;
  if (na === nb) return true;
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  if (longer.includes(shorter) && shorter.length / longer.length >= 0.8) return true;
  return false;
}

/**
 * 判断分镜对象是否包含任意产品/A-B-Roll 专属特征字段（供 component-gate 与 project-ctl 共用）
 * 注意：仅检查产品专属信号（product-value-ab-roll / product_brief_path / roll_role / narrative_beat / claim_ref / proof_binding / trigger_word / pip_state），
 * 不把通用视频属性 host_mode 单独当作产品特征，避免误伤未来携带 host_mode 的纯知识分镜。
 */
export function hasProductManifestFeatures(manifest) {
  if (!manifest || typeof manifest !== 'object') return false;
  if (String(manifest.structure_id || '').trim() === 'product-value-ab-roll') return true;
  if (manifest.product_brief_path !== undefined && String(manifest.product_brief_path || '').trim() !== '') return true;
  const segs = Array.isArray(manifest.segments) ? manifest.segments : [];
  for (const s of segs) {
    if (!s || typeof s !== 'object') continue;
    if (
      s.roll_role !== undefined ||
      s.narrative_beat !== undefined ||
      s.claim_ref !== undefined ||
      s.proof_binding !== undefined ||
      s.trigger_word !== undefined ||
      s.pip_state !== undefined
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 纯函数：独立校验单条目录项自身商业许可与第三方媒体边界（零 Symbol 后门）
 */
export function validateCatalogEntryCompliance(catItem, segmentId = null, { allowCommercialOnly = true } = {}) {
  const errors = [];
  const cid = String(catItem?.id || catItem?.canonicalId || 'unknown').trim();
  const catLic = evaluateLicense(catItem?.license, { allowCommercialOnly });
  if (!catLic.ok) {
    errors.push({
      code: 'CATALOG_LICENSE_BLOCKED',
      segmentId,
      message: `${segmentId ? `${segmentId} ` : ''}目录项 ${cid} 许可证不合规：${catLic.reason}`,
    });
  }
  if (catItem?.provenance?.containsThirdPartyMedia === true) {
    errors.push({
      code: 'CATALOG_THIRD_PARTY_MEDIA_BLOCKED',
      segmentId,
      message: `${segmentId ? `${segmentId} ` : ''}目录项 ${cid} 标记含第三方媒体（containsThirdPartyMedia=true），禁止直接商用复用`,
    });
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 兼容多种 catalog.json 外层结构（数组 / mechanisms / items / components）
 */
export function loadMechanismCatalogFromData(raw, label = 'catalog.json') {
  let list = [];
  if (Array.isArray(raw)) list = raw;
  else if (Array.isArray(raw?.mechanisms)) list = raw.mechanisms;
  else if (Array.isArray(raw?.items)) list = raw.items;
  else if (Array.isArray(raw?.components)) list = raw.components;
  else {
    const err = new Error(`机制目录格式无效（需为数组或含 mechanisms/items/components 数组）：${label}`);
    err.code = 'INVALID_CATALOG';
    throw err;
  }

  const byId = new Map();
  const catalogIssues = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const id = String(item?.id || '').trim();
    if (!item || typeof item !== 'object' || !id) {
      catalogIssues.push(`catalog[${i}] 缺少有效 id`);
      continue;
    }
    if (byId.has(id)) {
      catalogIssues.push(`catalog 存在重复机制 id：${id}`);
      continue;
    }
    byId.set(id, item);
  }
  return { byId, count: byId.size, catalogIssues };
}

export function loadMechanismCatalog(catalogPath, fsMod = fs) {
  const raw = readJsonFile(catalogPath, fsMod);
  return loadMechanismCatalogFromData(raw, catalogPath);
}

function loadShotIndexFromData(raw, label = 'shot-cards-index.json') {
  const list = Array.isArray(raw?.items) ? raw.items : [];
  const byId = new Map();
  const issues = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const cid = String(item?.canonicalId || '').trim();
    if (!item || typeof item !== 'object' || !cid) {
      issues.push(`${label}[${i}] 缺少有效 canonicalId`);
      continue;
    }
    if (byId.has(cid)) {
      issues.push(`${label} 存在重复 canonicalId：${cid}`);
      continue;
    }
    byId.set(cid, item);
  }
  return { byId, count: byId.size, issues };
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

function verifyDiskAssetFile(relPath, declaredSha, baseDir, { requireImageMagic = false, fsMod = fs, platform = process.platform } = {}) {
  const cleanRel = String(relPath || '').trim();
  const cleanSha = String(declaredSha || '').trim();
  if (!cleanRel || !SHA256_RE.test(cleanSha)) {
    return { ok: false, code: 'PROOF_BINDING_INCOMPLETE', detail: `缺少有效素材路径或 64 位 sha256（path="${cleanRel}"）` };
  }
  const abs = path.isAbsolute(cleanRel) ? path.resolve(cleanRel) : path.resolve(baseDir, cleanRel);
  const symCheck = findSymlinkOrJunctionInside(abs, baseDir, { platform, fsMod });
  if (!isInsideDir(abs, baseDir, { platform, fsMod }) || !symCheck.ok) {
    return { ok: false, code: 'PROOF_BINDING_INCOMPLETE', detail: `证据路径越界或经过目录内符号链接：${cleanRel}` };
  }
  if (!fsMod.existsSync(abs) || !fsMod.statSync(abs).isFile()) {
    return { ok: false, code: 'PROOF_BINDING_INCOMPLETE', detail: `证据素材文件不存在：${cleanRel}` };
  }
  if (requireImageMagic || IMAGE_EXT_RE.test(abs)) {
    const img = inspectMagicImage(abs, fsMod);
    if (!img.ok) {
      return { ok: false, code: 'PROOF_BINDING_INCOMPLETE', detail: `证据图片魔数非法（${cleanRel}）：${img.error}` };
    }
  }
  const actualSha = sha256File(abs, fsMod);
  if (actualSha.toLowerCase() !== cleanSha.toLowerCase()) {
    return {
      ok: false,
      code: 'PROOF_ASSET_HASH_MISMATCH',
      detail: `证据文件哈希不匹配（${cleanRel}：声明 ${cleanSha.slice(0, 12)}…，实盘 ${actualSha.slice(0, 12)}…）`,
    };
  }
  return { ok: true, absPath: abs, sha256: actualSha };
}

function validateProofBindingOnDisk(proof, sid, baseDir, { fsMod = fs, platform = process.platform } = {}) {
  const errs = [];
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) {
    errs.push({ code: 'PROOF_BINDING_INCOMPLETE', segmentId: sid, message: `${sid} 缺少 proof_binding 对象` });
    return errs;
  }
  const ptype = String(proof.proof_type || '').trim();
  if (!VALID_PROOF_TYPES.has(ptype)) {
    errs.push({
      code: 'PROOF_BINDING_INCOMPLETE',
      segmentId: sid,
      message: `${sid} proof_binding.proof_type 非法（${JSON.stringify(proof.proof_type ?? null)}）`,
    });
    return errs;
  }

  if (ptype === 'before_after_screenshot') {
    const hasPair = Boolean(proof.before_asset_rel_path || proof.after_asset_rel_path || proof.before_sha256 || proof.after_sha256);
    if (hasPair) {
      const bRes = verifyDiskAssetFile(proof.before_asset_rel_path, proof.before_sha256, baseDir, { requireImageMagic: true, fsMod, platform });
      if (!bRes.ok) errs.push({ code: bRes.code, segmentId: sid, message: `${sid} before 图校验失败：${bRes.detail}` });
      const aRes = verifyDiskAssetFile(proof.after_asset_rel_path, proof.after_sha256, baseDir, { requireImageMagic: true, fsMod, platform });
      if (!aRes.ok) errs.push({ code: aRes.code, segmentId: sid, message: `${sid} after 图校验失败：${aRes.detail}` });
    } else {
      const sRes = verifyDiskAssetFile(proof.asset_rel_path, proof.sha256, baseDir, { requireImageMagic: true, fsMod, platform });
      if (!sRes.ok) errs.push({ code: sRes.code, segmentId: sid, message: `${sid} 对比截图校验失败：${sRes.detail}` });
    }
    return errs;
  }

  if (ptype === 'real_capture' || ptype === 'benchmark_chart') {
    const reqImg = proof.media_type === 'image' || IMAGE_EXT_RE.test(String(proof.asset_rel_path || ''));
    const res = verifyDiskAssetFile(proof.asset_rel_path, proof.sha256, baseDir, { requireImageMagic: reqImg, fsMod, platform });
    if (!res.ok) errs.push({ code: res.code, segmentId: sid, message: `${sid} ${ptype} 证据校验失败：${res.detail}` });
    return errs;
  }

  if (ptype === 'official_spec') {
    if (nonEmptyLen(proof.source_ref) < 4 || nonEmptyLen(proof.quote_excerpt) < 6) {
      errs.push({
        code: 'PROOF_BINDING_INCOMPLETE',
        segmentId: sid,
        message: `${sid} official_spec 证据必须填写非空 source_ref（>=4字）与 quote_excerpt（>=6字）`,
      });
    }
    if (proof.asset_rel_path) {
      const res = verifyDiskAssetFile(proof.asset_rel_path, proof.sha256, baseDir, { requireImageMagic: false, fsMod, platform });
      if (!res.ok) errs.push({ code: res.code, segmentId: sid, message: `${sid} official_spec 附件校验失败：${res.detail}` });
    }
    return errs;
  }

  if (ptype === 'formula_estimate') {
    const hasFormula = nonEmptyLen(proof.formula_note) >= 6;
    const hasSource = nonEmptyLen(proof.methodology_or_source) >= 6 || nonEmptyLen(proof.source_ref) >= 4 || nonEmptyLen(proof.observable_outcome) >= 4;
    if (!hasFormula || !hasSource) {
      errs.push({
        code: 'PROOF_BINDING_INCOMPLETE',
        segmentId: sid,
        message: `${sid} formula_estimate 证据必须填写非空 formula_note 与口径说明`,
      });
    }
    return errs;
  }

  return errs;
}

function validateProductBrief(brief, errors) {
  const res = validateProductBriefSchema(brief);
  errors.push(...res.errors);
  return { claimIds: res.claimIds, claimProofMap: res.claimProofMap };
}

const SAFE_STRUCTURE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const SAFE_APPROVAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function validateBeatRoute({ sid, beatId, rawRoute, manifest, fsMod = fs }) {
  const errs = [];
  const structureId = String(manifest.structure_id || '').trim();
  const structuresDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets/structures');
  if (!structureId || !SAFE_STRUCTURE_ID_RE.test(structureId)) {
    errs.push({ code: 'STRUCTURE_NOT_FOUND', segmentId: sid, message: `${sid} 引用的 structure_id 非法或缺失：${structureId || '(空)'}` });
    return errs;
  }
  const structPath = path.resolve(structuresDir, `${structureId}.json`);
  let struct = null;
  try {
    if (fsMod.existsSync(structPath)) struct = JSON.parse(fsMod.readFileSync(structPath, 'utf8'));
  } catch { struct = null; }
  if (!struct) {
    errs.push({ code: 'STRUCTURE_NOT_FOUND', segmentId: sid, message: `${sid} 引用的 structure 文件不存在：${structPath}` });
    return errs;
  }
  const beats = Array.isArray(struct.beats) ? struct.beats : [];
  const beat = beats.find((b) => b && b.beatId === beatId);
  if (!beat) {
    errs.push({ code: 'BEAT_UNKNOWN', segmentId: sid, message: `${sid} 的 beat_id=${beatId} 不在结构 ${structureId} 的 beats 里` });
  } else if (!Array.isArray(beat.allowedRoutes) || !beat.allowedRoutes.includes(rawRoute)) {
    errs.push({ code: 'ROUTE_NOT_ALLOWED_FOR_BEAT', segmentId: sid, message: `${sid} 的 beat ${beatId} 的 allowedRoutes 不含 ${rawRoute}` });
  }
  return errs;
}

/**
 * optional_gen_media（Google Flow 段）13 条真校验（A22 / A27）。
 * 返回 errors[]（与既有 gate 同路：任一不过 → exit 1）。
 */
export function validateOptionalGenMediaSegment({
  seg, sid, manifest, manifestDir, flowHome, flowSources, fsMod = fs, platform = process.platform,
}) {
  const errs = [];
  const push = (code, message) => errs.push({ code, segmentId: sid, message });
  const readJsonSafe = (p) => {
    try {
      if (!fsMod.existsSync(p)) return null;
      return JSON.parse(fsMod.readFileSync(p, 'utf8'));
    } catch { return null; }
  };

  const f = seg.flow;
  const hasFlow = f && typeof f === 'object';
  const apId = hasFlow ? String(f.approvalId || '').trim() : '';
  const assetId = hasFlow ? String(f.assetId || '').trim() : '';
  const jobId = hasFlow ? String(f.jobId || '').trim() : '';
  const flowFieldsOk = hasFlow
    && apId
    && assetId
    && jobId
    && f.attempt !== undefined && f.attempt !== null
    && f.outputIndex !== undefined && f.outputIndex !== null;
  if (!flowFieldsOk) {
    push('FLOW_FIELDS_MISSING', `${sid} 的 optional_gen_media 段缺少 flow.{approvalId,assetId,jobId,attempt,outputIndex}（或 flow 块不存在）`);
  }

  // 2) 静音硬约束
  if (!hasFlow || f.muted !== true || seg.audio !== 'muted') {
    push('FLOW_AUDIO_NOT_MUTED', `${sid} 的 Flow 段必须 flow.muted===true 且 audio==='muted'`);
  }

  // 3–5, 10) approval
  if (apId) {
    if (!SAFE_APPROVAL_ID_RE.test(apId)) {
      push('FLOW_APPROVAL_MISSING', `${sid} 的 approvalId 含非法路径字符：${apId}`);
    } else {
      const apPath = path.join(flowHome, 'approvals', `${apId}.json`);
      const ap = readJsonSafe(apPath);
      if (!ap) {
        push('FLOW_APPROVAL_MISSING', `${sid} 的 approval 文件不存在：${apPath}`);
      } else {
        if (ap.state === 'void') push('FLOW_APPROVAL_VOID', `${sid} 的 approval state=void，已作废`);
        if (!Array.isArray(ap.jobIds) || !ap.jobIds.includes(f.jobId)) {
          push('FLOW_APPROVAL_JOB_MISMATCH', `${sid} 的 approval.jobIds 不含 jobId=${f.jobId}`);
        }
        if (String(ap.project || '') !== path.basename(manifestDir)) {
          push('FLOW_APPROVAL_PROJECT_MISMATCH', `${sid} 的 approval.project=${ap.project || '(空)'} 与 manifest 目录名 ${path.basename(manifestDir)} 不符`);
        }
      }
    }
  }

  // 6–9, 11–12) sources + 文件 sha
  if (assetId) {
    const src = readJsonSafe(flowSources);
    const asset = src && Array.isArray(src.assets) ? src.assets.find((a) => a && a.id === assetId) : null;
    if (!asset) {
      push('FLOW_ASSET_MISSING', `${sid} 的 assetId=${assetId} 不在 flow sources：${flowSources}`);
    } else {
      if (!(asset.usable === true && asset.qc && asset.qc.verdict === 'pass')) {
        push('FLOW_ASSET_NOT_USABLE', `${sid} 的 asset usable!==true 或 qc.verdict!=='pass'`);
      }
      if (asset.audio !== 'muted') push('FLOW_AUDIO_NOT_MUTED', `${sid} 的 asset.audio !== 'muted'`);
      if (
        String(asset.jobId || '') !== jobId
        || Number(asset.attempt) !== Number(f.attempt)
        || Number(asset.outputIndex) !== Number(f.outputIndex)
        || String(asset.approvalId || '') !== apId
      ) {
        push('FLOW_ASSET_MISMATCH', `${sid} 的 asset 的 jobId/attempt/outputIndex/approvalId 与 seg.flow.* 不一致`);
      }
      const flowDir = path.dirname(flowSources);
      const segFile = String(seg.source_file || '').trim();
      if (!segFile) {
        push('FLOW_SOURCE_FILE_MISMATCH', `${sid} 缺少 source_file`);
      } else {
        const segAbs = path.resolve(manifestDir, segFile);
        const assetAbs = path.resolve(flowDir, String(asset.file || ''));
        const sameFile = platform === 'win32'
          ? segAbs.toLowerCase() === assetAbs.toLowerCase()
          : segAbs === assetAbs;
        if (!sameFile) {
          push('FLOW_SOURCE_FILE_MISMATCH', `${sid} 的 source_file 与 asset.file 不是同一文件：${segAbs} ≠ ${assetAbs}`);
        } else {
          try {
            const actual = sha256File(segAbs, fsMod);
            if (String(actual).toLowerCase() !== String(asset.sha256 || '').toLowerCase()) {
              push('FLOW_SOURCE_SHA_MISMATCH', `${sid} 的 source_file sha256 与 asset.sha256 不一致`);
            }
          } catch {
            push('FLOW_SOURCE_SHA_MISMATCH', `${sid} 的 source_file 读不到，无法校验 sha256：${segAbs}`);
          }
        }
      }
    }
  }

  // 13) beat_id + allowedRoutes
  const beatId = String(seg.beat_id || '').trim();
  if (!beatId) {
    push('FLOW_BEAT_MISSING', `${sid} 的 optional_gen_media 段缺少 beat_id`);
  } else {
    errs.push(...validateBeatRoute({ sid, beatId, rawRoute: seg.visual_route, manifest, fsMod }));
  }

  return errs;
}

// 对齐 build-brief 的单调时间轴。先拒绝交叠，多个绑定区间即可直接求和，空档不作口播时间。
function orderedIntervals(rows) {
  let lastEnd = 0;
  return rows.every(row => {
    if (!Number.isFinite(row?.start_s) || !Number.isFinite(row.end_s) ||
        row.start_s < 0 || row.start_s < lastEnd || row.end_s <= row.start_s) return false;
    lastEnd = row.end_s;
    return true;
  });
}

function perspectiveClock(segments, master, sourcePath, fsMod) {
  let source;
  try {
    source = readJsonFile(sourcePath, fsMod)?.script_segments;
  } catch (err) {
    if (!err.code) throw err;
    return { source: [], reason: '透视项需独立口播时间线，请检查项目的 script-timeline.json 或 --script-timeline' };
  }
  if (!Array.isArray(source) || !source.length || !orderedIntervals(source)) {
    return { source: [], reason: '口播时间线缺失、交叠或区间非法' };
  }
  const seen = new Set();
  const aligned = master.length === source.length && source.every((row, index) => {
    const id = String(row.id ?? '').trim();
    const copy = master[index];
    if (!id || seen.has(id) || !String(row.text ?? '').trim()) return false;
    seen.add(id);
    return id === String(copy?.id ?? '').trim() && row.start_s === copy.start_s && row.end_s === copy.end_s &&
      String(row.text).trim() === String(copy.text ?? '').trim();
  });
  if (!aligned) return { source, reason: '母钟与原口播时间线不符或段号重复' };
  if (!orderedIntervals(segments)) return { source, reason: '分镜区间交叠、倒序或非法' };
  return { source };
}

function perspectiveDensity(seg, clock, scriptById) {
  const bindings = Array.isArray(seg.script_segment_ids) ? seg.script_segment_ids : [];
  const ids = new Set([seg.script_segment_id, ...bindings].map(id => String(id ?? '').trim()).filter(Boolean));
  const bound = clock.source.filter(row => ids.has(String(row.id).trim()));
  const aligned = bound.length > 0 && ids.size === bound.length &&
    seg.start_s === bound[0].start_s && seg.end_s === bound.at(-1).end_s;
  // 母钟即使与原件不符，也保留较短时长与较密正文的阻断结果。
  const embedded = [...ids].map(id => scriptById.get(id)).filter(Boolean);
  const speech = rows => rows.reduce((sum, row) => sum + (row.end_s - row.start_s), 0);
  const span = seg.end_s - seg.start_s;
  const duration = Math.min(span, ...[speech(bound), speech(embedded)].filter(seconds => seconds > 0));
  const denseSpeech = rows => resolveSegmentDensity({ text: rows.map(row => row.text).join('') }, duration).high_text_density;
  const dense = resolveSegmentDensity(seg, duration).high_text_density ||
    bound.some(row => resolveSegmentDensity(row, row.end_s - row.start_s).high_text_density) ||
    denseSpeech(bound) || denseSpeech(embedded);
  return { dense, mismatch: clock.reason || (!aligned && '分镜起止时间与绑定口播段不一致') };
}

export function runComponentGate({
  manifestPath,
  manifestObj = null,
  stage = 'plan',
  mode = 'product-ab-roll',
  catalogPath = '',
  shotIndexPath = '',
  productBriefPath = '',
  scriptTimelinePath = '',
  projectDir = '',
  hashesPath = OFFICIAL_HASHES_PATH,
  flowHome = '',
  flowSources = '',
  fsMod = fs,
  platform = process.platform,
} = {}) {
  // === 步骤 1：参数与枚举校验（非法立即退 2）===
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
  if (!VALID_MODES.has(mode)) {
    const err = new Error(`无效 --mode "${mode}"，仅允许：product-ab-roll / legacy-knowledge`);
    err.code = 'BAD_INPUT';
    throw err;
  }

  // === 步骤 2：--catalog 必填与 Canonical JSON SHA-256 白名单校验（失败立即退 1）===
  if (!catalogPath || !String(catalogPath).trim()) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      action: 'check',
      stage,
      mode,
      technical_passed: false,
      errors: [
        {
          code: 'CATALOG_REQUIRED',
          segmentId: null,
          message: 'Phase 1 强制要求显式传入 --catalog <official-catalog.json>（受官方 Canonical JSON SHA-256 白名单校验）',
        },
      ],
      warnings: [],
    };
  }

  const catTrust = verifyTrustedCatalog(catalogPath, { hashesPath, fsMod });
  if (!catTrust.ok) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      action: 'check',
      stage,
      mode,
      technical_passed: false,
      errors: [
        {
          code: 'UNTRUSTED_CATALOG_DIGEST',
          segmentId: null,
          message: catTrust.error,
        },
      ],
      warnings: [],
    };
  }

  let shotTrust = null;
  let shotIndex = null;
  if (shotIndexPath && String(shotIndexPath).trim()) {
    shotTrust = verifyTrustedShotIndex(shotIndexPath, { hashesPath, fsMod });
    if (!shotTrust.ok) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        action: 'check',
        stage,
        mode,
        technical_passed: false,
        errors: [
          {
            code: 'UNTRUSTED_SHOT_INDEX_DIGEST',
            segmentId: null,
            message: shotTrust.error,
          },
        ],
        warnings: [],
      };
    }
    shotIndex = loadShotIndexFromData(shotTrust.data, shotTrust.absPath);
  }

  const absManifest = path.resolve(manifestPath);
  const manifestDir = path.dirname(absManifest);
  // 缺省在 runComponentGate 内部由 manifestPath 推导（project-ctl 三处直调自动生效）
  const flowHomeDir = flowHome ? path.resolve(flowHome) : path.resolve(manifestDir, '..', '_flow');
  const flowSourcesPath = flowSources ? path.resolve(flowSources) : path.join(manifestDir, 'flow', 'sources.json');
  const manifest = manifestObj !== null ? manifestObj : readJsonFile(absManifest, fsMod);
  const catalog = loadMechanismCatalogFromData(catTrust.data, catTrust.absPath);

  const errors = [];
  const warnings = [];
  if (catalog.catalogIssues.length > 0) {
    for (const msg of catalog.catalogIssues) {
      errors.push({ code: 'CATALOG_INVALID', segmentId: null, message: msg });
    }
  }
  if (shotIndex && shotIndex.issues.length > 0) {
    for (const msg of shotIndex.issues) {
      errors.push({ code: 'SHOT_INDEX_INVALID', segmentId: null, message: msg });
    }
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      action: 'check',
      stage,
      mode,
      technical_passed: false,
      errors: [{ code: 'INVALID_MANIFEST', segmentId: null, message: '分镜清单顶层必须是 JSON 对象' }],
      warnings: [],
    };
  }

  // === 步骤 3：目录 allowedModes 角色匹配校验（推入 errors[]）===
  const allowedModes = Array.isArray(catTrust.entry?.allowedModes) ? catTrust.entry.allowedModes : [];
  if (!allowedModes.includes(mode)) {
    errors.push({
      code: 'CATALOG_ROLE_MISMATCH_FOR_PRODUCT_MODE',
      segmentId: null,
      message: `官方目录 ${catTrust.entry.id}（allowedModes=${JSON.stringify(allowedModes)}）不允许用于 --mode ${mode}`,
    });
  }
  if (shotTrust) {
    const idxModes = Array.isArray(shotTrust.entry?.allowedModes) ? shotTrust.entry.allowedModes : [];
    if (!idxModes.includes(mode)) {
      errors.push({
        code: 'CATALOG_ROLE_MISMATCH_FOR_PRODUCT_MODE',
        segmentId: null,
        message: `镜头卡索引 ${shotTrust.entry.id} 不允许用于 --mode ${mode}`,
      });
    }
  }

  // === 步骤 4：legacy-knowledge 四重防伪装反查（推入 errors[]）===
  if (mode === 'legacy-knowledge') {
    if (productBriefPath && String(productBriefPath).trim()) {
      errors.push({
        code: 'LEGACY_MODE_CONFLICTS_WITH_PRODUCT_BRIEF',
        segmentId: null,
        message: 'legacy-knowledge 模式禁止同时传入 --product-brief，请改用默认 product-ab-roll 模式',
      });
    }
    if (hasProductManifestFeatures(manifest)) {
      errors.push({
        code: 'LEGACY_MODE_FORBIDDEN_FOR_PRODUCT_MANIFEST',
        segmentId: null,
        message: '检测到分镜包含产品/A-B-Roll 字段（host_mode / roll_role / narrative_beat / claim_ref / proof_binding / product-value-ab-roll），禁止伪装走 legacy-knowledge 模式',
      });
    }
    const inspectDir = projectDir ? path.resolve(projectDir) : manifestDir;
    const pbCandidate = path.join(inspectDir, 'product-brief.json');
    let dirHasProduct = fsMod.existsSync(pbCandidate);
    const projRecPath = path.join(inspectDir, 'director-project.json');
    if (!dirHasProduct && fsMod.existsSync(projRecPath)) {
      try {
        const rec = readJsonFile(projRecPath, fsMod);
        if (
          rec?.content_kind === 'product' ||
          Boolean(String(rec?.productBriefPath || '').trim()) ||
          rec?.style?.structureId === 'product-value-ab-roll'
        ) {
          dirHasProduct = true;
        }
      } catch { /* ignore unreadable project record */ }
    }
    if (dirHasProduct) {
      errors.push({
        code: 'LEGACY_MODE_FORBIDDEN_FOR_PRODUCT_PROJECT',
        segmentId: null,
        message: `项目目录（${inspectDir}）包含 product-brief.json 或产品项目标记，禁止走 legacy-knowledge 模式`,
      });
    }
  }

  const segments = Array.isArray(manifest.segments) ? manifest.segments : [];
  const scriptSegments = Array.isArray(manifest.audio_master?.script_segments)
    ? manifest.audio_master.script_segments
    : [];
  // 仅从调用参数或固定项目位置取独立时间线，不接受分镜自报的文件路径。
  const timelineFile = scriptTimelinePath ? path.resolve(scriptTimelinePath) :
    path.resolve(projectDir || manifestDir, 'script-timeline.json');
  let clock;
  const scriptById = new Map();
  for (const sc of scriptSegments) {
    const id = String(sc?.id || '').trim();
    if (id) scriptById.set(id, sc);
  }

  // === 步骤 5：product-ab-roll 专属简报、枚举、台词与全类型磁盘证据强对账（推入 errors[]）===
  if (mode === 'product-ab-roll') {
    let claimIds = new Set();
    let claimProofMap = new Map();
    let productBriefLoaded = false;
    let proofBaseDir = projectDir ? path.resolve(projectDir) : manifestDir;

    // 5.1 --product-brief 必填且过完整 Schema 与量化口径核验
    if (!productBriefPath || !String(productBriefPath).trim() || !fsMod.existsSync(path.resolve(productBriefPath))) {
      errors.push({
        code: 'PRODUCT_BRIEF_REQUIRED_FOR_AB_ROLL',
        segmentId: null,
        message: 'product-ab-roll 模式必须提供存在的 --product-brief <product-brief.json>',
      });
    } else {
      const absBrief = path.resolve(productBriefPath);
      if (!projectDir) proofBaseDir = path.dirname(absBrief);
      try {
        const briefDoc = readJsonFile(absBrief, fsMod);
        productBriefLoaded = true;
        const pbRes = validateProductBrief(briefDoc, errors);
        claimIds = pbRes.claimIds;
        claimProofMap = pbRes.claimProofMap;
      } catch (err) {
        errors.push({
          code: 'PRODUCT_BRIEF_REQUIRED_FOR_AB_ROLL',
          segmentId: null,
          message: `无法解析 --product-brief：${err.message}`,
        });
      }
    }

    // 5.2 顶层 host_mode 与非空 audio_master.script_segments[]
    if (!VALID_HOST_MODES.includes(manifest.host_mode)) {
      errors.push({
        code: 'INVALID_HOST_MODE',
        segmentId: null,
        message: `product-ab-roll 模式顶层 host_mode 非法（当前：${JSON.stringify(manifest.host_mode ?? null)}），仅允许：${VALID_HOST_MODES.join(' / ')}`,
      });
    }
    if (scriptSegments.length === 0) {
      errors.push({
        code: 'SCRIPT_SEGMENTS_REQUIRED_FOR_AB_ROLL',
        segmentId: null,
        message: 'product-ab-roll 模式必须提供非空 audio_master.script_segments[]',
      });
    }

    // 5.3 & 5.4 & 5.5 逐段台词绑定、角色/节拍枚举、B-roll 全类型磁盘证据、三层复读与连播回切
    let brollRunCount = 0;
    let brollRunSec = 0;

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      const sid = String(seg?.id || `segments[${i}]`).trim();
      if (!seg || typeof seg !== 'object') continue;

      const boundIds = [];
      if (typeof seg.script_segment_id === 'string' && seg.script_segment_id.trim()) {
        boundIds.push(seg.script_segment_id.trim());
      }
      if (Array.isArray(seg.script_segment_ids)) {
        for (const x of seg.script_segment_ids) {
          if (String(x || '').trim()) boundIds.push(String(x).trim());
        }
      }
      const boundTexts = [];
      let bindingOk = boundIds.length > 0;
      if (scriptSegments.length > 0) {
        for (const bid of boundIds) {
          if (!scriptById.has(bid)) {
            bindingOk = false;
          } else {
            boundTexts.push(String(scriptById.get(bid).text || ''));
          }
        }
      }
      if (!bindingOk) {
        errors.push({
          code: 'SEGMENT_SCRIPT_BINDING_MISSING',
          segmentId: sid,
          message: `${sid} 缺少有效 script_segment_id(s) 或未命中 audio_master.script_segments[]`,
        });
      }

      if (!VALID_ROLL_ROLES.includes(seg.roll_role)) {
        errors.push({
          code: 'INVALID_ROLL_ROLE',
          segmentId: sid,
          message: `${sid} roll_role 非法（当前：${JSON.stringify(seg.roll_role ?? null)}），仅允许：${VALID_ROLL_ROLES.join(' / ')}`,
        });
      }
      if (!VALID_NARRATIVE_BEATS.includes(seg.narrative_beat)) {
        errors.push({
          code: 'INVALID_NARRATIVE_BEAT',
          segmentId: sid,
          message: `${sid} narrative_beat 非法（当前：${JSON.stringify(seg.narrative_beat ?? null)}），仅允许：${VALID_NARRATIVE_BEATS.join(' / ')}`,
        });
      }

      if (seg.roll_role === 'b_roll_proof') {
        const claimRef = String(seg.claim_ref || '').trim();
        const hasProofBinding = Boolean(seg.proof_binding && typeof seg.proof_binding === 'object' && !Array.isArray(seg.proof_binding));
        if (!claimRef || !hasProofBinding) {
          errors.push({
            code: 'DECORATIVE_BROLL_BLOCKED',
            segmentId: sid,
            message: `${sid} 为 b_roll_proof 但缺少 claim_ref 或 proof_binding，严禁无证据装饰性 B-roll`,
          });
        } else {
          if (productBriefLoaded && (!claimIds.has(claimRef) || !claimProofMap.has(claimRef))) {
            errors.push({
              code: 'CLAIM_REF_NOT_FOUND_IN_BRIEF',
              segmentId: sid,
              message: `${sid} 的 claim_ref "${claimRef}" 未在 product-brief.json 中声明有效证据（简报已声明有效 claim：${[...claimIds].join('、') || '无'}）`,
            });
          }
          const triggerWord = String(seg.trigger_word || '').trim();
          const joinedScript = boundTexts.join(' ');
          if (nonEmptyLen(triggerWord) < 2 || (joinedScript && !joinedScript.includes(triggerWord))) {
            errors.push({
              code: 'BROLL_TRIGGER_WORD_INVALID',
              segmentId: sid,
              message: `${sid} 的 trigger_word（"${triggerWord}"）须 >= 2 字符且为所绑台词的精确子串`,
            });
          }
          const proofErrs = validateProofBindingOnDisk(seg.proof_binding, sid, proofBaseDir, { fsMod, platform });
          errors.push(...proofErrs);
        }

        brollRunCount += 1;
        const dur = Number(seg.end_s) - Number(seg.start_s);
        if (Number.isFinite(dur) && dur > 0) brollRunSec += dur;
        if (brollRunCount > 3 || brollRunSec > 18.0 + 1e-6) {
          errors.push({
            code: 'BROLL_MONOLOGUE_DRIFT',
            segmentId: sid,
            message: `${sid} 连续 b_roll_proof 达到 ${brollRunCount} 段 / ${brollRunSec.toFixed(1)}s，超过上限（3 段 / 18.0s），必须回切主讲/锚点换气`,
          });
        }
      } else {
        brollRunCount = 0;
        brollRunSec = 0;
      }

      // 5.5 三层文字零复读检查（标题层 / 前景层 / 字幕层）
      const lTitle = String(seg.headline ?? seg.title_text ?? seg.text_layers?.title ?? seg.text_layers?.headline ?? '').trim();
      const lFore = String(seg.foreground_text ?? seg.on_screen_text ?? seg.text_layers?.foreground ?? seg.text_layers?.body ?? '').trim();
      const explicitSub = String(seg.subtitle_text ?? seg.subtitle ?? seg.text_layers?.subtitle ?? '').trim();
      const lSub = explicitSub || boundTexts.join(' ').trim();

      const dupTitleFore = Boolean(lTitle && lFore && isNearDuplicateText(lTitle, lFore));
      const dupTitleSub = Boolean(lTitle && explicitSub && isNearDuplicateText(lTitle, explicitSub));
      const dupForeSub = Boolean(lFore && explicitSub && isNearDuplicateText(lFore, explicitSub));
      const dupAllThree = Boolean(lTitle && lFore && lSub && isNearDuplicateText(lTitle, lSub) && isNearDuplicateText(lFore, lSub));
      if (dupTitleFore || dupTitleSub || dupForeSub || dupAllThree) {
        errors.push({
          code: 'THREE_LAYER_TEXT_DUPLICATION',
          segmentId: sid,
          message: `${sid} 命中三层文字复读（标题/前景/字幕内容高度重复），请拆分主标题短语、前景关键证据与口播字幕职责`,
        });
      }
    }
  }

  // === 步骤 6：双模式通用基线校验 ===
  const constraints = manifest.constraints && typeof manifest.constraints === 'object' ? manifest.constraints : {};
  const allowCommercialOnly = constraints.allow_commercial_only !== false;
  const maxConsecutive =
    Number.isInteger(constraints.max_consecutive_same_mechanism) && constraints.max_consecutive_same_mechanism >= 1
      ? constraints.max_consecutive_same_mechanism
      : 2;
  const maxShare =
    typeof constraints.max_mechanism_share === 'number' && constraints.max_mechanism_share > 0 && constraints.max_mechanism_share <= 1
      ? constraints.max_mechanism_share
      : 0.45;

  if (segments.length === 0) {
    errors.push({ code: 'EMPTY_SEGMENTS', segmentId: null, message: 'segments 不能为空，至少包含 1 个分镜段落' });
  }

  // 6.1 口播覆盖、总时长偏差与字幕安全区/单行字数
  const coveredScriptIds = new Set();
  let maxSegEndS = 0;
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
      const es = Number(seg.end_s);
      if (Number.isFinite(es) && es > maxSegEndS) maxSegEndS = es;
    }
  }
  const uncoveredScriptIds = [];
  for (const sc of scriptSegments) {
    const sid = String(sc?.id || '').trim();
    if (sid && !coveredScriptIds.has(sid)) uncoveredScriptIds.push(sid);
  }
  if (uncoveredScriptIds.length > 0) {
    errors.push({
      code: 'SCRIPT_COVERAGE_INCOMPLETE',
      segmentId: null,
      message: `口播段落未达到 100% 覆盖，以下段落缺少对应画面安排：${uncoveredScriptIds.join('、')}`,
    });
  }
  const masterDur = Number(manifest.audio_master?.duration_sec);
  if (scriptSegments.length > 0 && Number.isFinite(masterDur) && masterDur > 0 && segments.length > 0) {
    if (Math.abs(maxSegEndS - masterDur) > Math.max(2.0, masterDur * 0.25)) {
      errors.push({
        code: 'AUDIO_DURATION_DRIFT',
        segmentId: null,
        message: `分镜末段终点 ${maxSegEndS}s 与母钟总时长 ${masterDur}s 偏差过大`,
      });
    }
  }

  const aspectRatio = String(manifest.aspect_ratio || '').trim();
  const maxSubChars = aspectRatio === '16:9' ? 20 : 14;

  const seenSegIds = new Set();
  const mechanismSequence = [];
  const mechanismCounts = new Map();
  const requiredAttrMap = new Map();
  let keyframesVerifiedCount = 0;
  let keyframesHumanReviewedCount = 0;

  for (let i = 0; i < segments.length; i += 1) {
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

    // 可选字幕单行字数与安全区校验
    const explicitSubtitle = String(seg.subtitle_text ?? seg.subtitle ?? '').trim();
    if (explicitSubtitle) {
      const subCleanLen = explicitSubtitle.replace(/[\s。！？，、,.!?]+$/g, '').replace(/\s+/g, '').length;
      if (subCleanLen > maxSubChars || /\r|\n/.test(explicitSubtitle)) {
        errors.push({
          code: 'SUBTITLE_TOO_LONG',
          segmentId: sid,
          message: `${sid} 单行字幕超长或含换行（当前 ${subCleanLen} 字，上限 ${maxSubChars} 字）`,
        });
      }
    }
    if (seg.subtitle_box && typeof seg.subtitle_box === 'object' && aspectRatio === '9:16') {
      const { x, y, width, height } = seg.subtitle_box;
      if (
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        Number.isFinite(width) &&
        Number.isFinite(height) &&
        (x < 116 || x + width > 924 || y < 140 || y + height > 1540)
      ) {
        errors.push({
          code: 'SUBTITLE_OUT_OF_SAFE_ZONE',
          segmentId: sid,
          message: `${sid} 字幕框越出 9:16 安全区（要求 x∈[116,924], y>=140, 底留空>=380px）`,
        });
      }
    }

    // 6.2 路由、可见动作与纯大字页拦截
    const rawRoute = typeof seg.visual_route === 'string' ? seg.visual_route.trim() : '';
    const routeValid = Boolean(rawRoute) && VALID_VISUAL_ROUTES.has(rawRoute);
    if (!routeValid) {
      errors.push({
        code: 'INVALID_VISUAL_ROUTE',
        segmentId: sid,
        message: `${sid} 的 visual_route 缺失或不在 6 类合法枚举内（当前：${JSON.stringify(seg.visual_route ?? null)}），仅允许：${Array.from(VALID_VISUAL_ROUTES).join('、')}`,
      });
    }

    const visibleAction = String(seg.visible_action || '').trim();
    if (BARE_TEXT_FALLBACK_RE.test(visibleAction) && !hasExplicitOriginalAuth(seg)) {
      errors.push({
        code: 'BARE_TEXT_FALLBACK_FORBIDDEN',
        segmentId: sid,
        message: `${sid} 禁止在未经当次显式授权下退化成「${visibleAction}」，请从官方机制目录重新选型或补充 original_authorization`,
      });
    } else if (nonEmptyLen(visibleAction) < 6) {
      errors.push({
        code: 'WEAK_VISIBLE_ACTION',
        segmentId: sid,
        message: `${sid} 缺少具体的可见对象与动作描述 visible_action（至少 6 个有效字符）`,
      });
    }

    // 6.2b optional_gen_media → Google Flow 13 条真校验；其余带 beat_id 的段同样校验 allowedRoutes
    if (routeValid && rawRoute === 'optional_gen_media') {
      errors.push(...validateOptionalGenMediaSegment({
        seg, sid, manifest, manifestDir, flowHome: flowHomeDir, flowSources: flowSourcesPath, fsMod, platform,
      }));
    } else if (routeValid && String(seg.beat_id || '').trim()) {
      errors.push(...validateBeatRoute({
        sid, beatId: String(seg.beat_id).trim(), rawRoute, manifest, fsMod,
      }));
    }

    // 6.3 parametric-code 候选校验（对每一个 selected + rejected 候选按 a..f 子序执行）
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

      for (let cIdx = 0; cIdx < candidates.length; cIdx += 1) {
        const cand = candidates[cIdx];
        const cid = String(cand?.id || '').trim();
        if (!cid) {
          errors.push({ code: 'CANDIDATE_MISSING_ID', segmentId: sid, message: `${sid} 第 ${cIdx + 1} 个候选缺少 id` });
          continue;
        }
        if (uniqueCandIds.has(cid)) {
          errors.push({ code: 'DUPLICATE_CANDIDATE_ID', segmentId: sid, message: `${sid} 存在重复候选 id：${cid}` });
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
        if (FILLER_REASON_RE.test(reason) || nonEmptyLen(reason) < 6) {
          errors.push({
            code: 'CANDIDATE_WEAK_REASON',
            segmentId: sid,
            message: `${sid} 候选 ${cid} 缺少具体取舍理由（当前："${reason}"，须至少 6 字且不得为敷衍空词）`,
          });
          if (decision === 'rejected' && nonEmptyLen(reason) < 6) {
            errors.push({
              code: 'REJECTION_REASON_TOO_SHORT',
              segmentId: sid,
              message: `${sid} 淘汰候选 ${cid} 的淘汰理由过短（须至少 6 个有效字符）`,
            });
          }
        }
      }

      if (selectedCands.length !== 1) {
        errors.push({
          code: 'SELECTED_COUNT_INVALID',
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
        mechanismSequence.push({ sid, id: chosen.id });
        mechanismCounts.set(chosen.id, (mechanismCounts.get(chosen.id) || 0) + 1);
      }

      // 对每一个候选（含 selected 与 rejected）执行固定子序 a -> f
      for (const cand of candidates) {
        if (!cand || typeof cand !== 'object') continue;
        const cid = String(cand.id || '').trim();
        if (!cid) continue;

        // a) custom-authored 在 Phase 1 全局关闭
        if (String(cand.source || '').trim() === 'custom-authored') {
          errors.push({
            code: 'CUSTOM_AUTHORED_DISABLED_PHASE1',
            segmentId: sid,
            message: `${sid} 候选 ${cid} 声明 source="custom-authored"，Phase 1 全局关闭自定义/自建组件直通，仅允许官方哈希白名单目录`,
          });
        }

        // b) 候选自身声明许可必须在 7 项商用白名单内
        const candLicRes = evaluateLicense(cand.license, { allowCommercialOnly });
        if (!candLicRes.ok) {
          errors.push({
            code: 'LICENSE_BLOCKED',
            segmentId: sid,
            message: `${sid} 候选 ${cid} 未通过许可证检查：${candLicRes.reason}`,
          });
        }

        // c) 正交查表：shotcard: 仅查 --shot-index，无前缀仅查 --catalog
        const isShotCard = cid.startsWith('shotcard:');
        let officialItem = null;
        if (isShotCard) {
          if (!shotIndex) {
            errors.push({
              code: 'SHOT_INDEX_REQUIRED_FOR_SHOTCARD',
              segmentId: sid,
              message: `${sid} 候选 ${cid} 属于镜头卡，但未提供官方 --shot-index`,
            });
            continue;
          }
          officialItem = shotIndex.byId.get(cid) || null;
          if (!officialItem) {
            errors.push({
              code: 'MECHANISM_NOT_IN_CATALOG',
              segmentId: sid,
              message: `${sid} 镜头卡 ${cid} 未在官方镜头卡索引中登记`,
            });
            continue;
          }
        } else {
          officialItem = catalog.byId.get(cid) || null;
          if (!officialItem) {
            errors.push({
              code: 'MECHANISM_NOT_IN_CATALOG',
              segmentId: sid,
              message: `${sid} 组件 ${cid} 未在官方机制目录中登记`,
            });
            continue;
          }
        }

        // 手选和自动推荐遵循同一份官方透视约束。独立口播时间线不可由分镜自报时长替代。
        const requirements = officialItem.recommendProfile?.engineRequirements;
        if (requirements?.requires3dPerspective === true && selectedCands.includes(cand)) {
          clock ??= perspectiveClock(segments, scriptSegments, timelineFile, fsMod);
          const { dense, mismatch } = perspectiveDensity(seg, clock, scriptById);
          if (mismatch) {
            errors.push({ code: 'SEGMENT_TIMING_MISMATCH', segmentId: sid, message: `${sid} ${mismatch}` });
          }
          if (!requirements.engines.includes(manifest.engine) || dense) {
            errors.push({
              code: 'PERSPECTIVE_SELECTION_INVALID',
              segmentId: sid,
              message: `${sid} 透视项 ${cid} 仅支持 ${requirements.engines.join(' / ')} 且不可用于高密文字段`,
            });
          }
        }

        // d) 纯函数校验目录条目自身许可与第三方媒体边界
        const entryCompliance = validateCatalogEntryCompliance(officialItem, sid, { allowCommercialOnly });
        if (!entryCompliance.ok) {
          errors.push(...entryCompliance.errors);
        }

        // e) 许可证 1:1 等值断言
        const declaredLic = String(cand.license || '').trim();
        const officialLic = String(officialItem.license || '').trim();
        if (declaredLic !== officialLic) {
          errors.push({
            code: 'LICENSE_LABEL_MISMATCH',
            segmentId: sid,
            message: `${sid} 候选 ${cid} 声明许可证 "${declaredLic}" 与官方登记 "${officialLic}" 不一致`,
          });
        }

        // f) Apache-2.0 署名防剥离校验 + 汇总选中项至 required_attributions[]
        if (officialLic === 'Apache-2.0') {
          const officialAttr = normalizeWs(isShotCard ? officialItem.attribution : officialItem.provenance?.attribution);
          if (!officialAttr) {
            errors.push({
              code: 'OFFICIAL_APACHE_ATTRIBUTION_MISSING',
              segmentId: sid,
              message: `${sid} 官方 Apache-2.0 条目 ${cid} 缺少有效署名信息`,
            });
          } else {
            if (cand.attribution !== undefined) {
              const candAttrNorm = normalizeWs(cand.attribution);
              if (!candAttrNorm || !candAttrNorm.includes(officialAttr)) {
                errors.push({
                  code: 'APACHE_ATTRIBUTION_TAMPERED',
                  segmentId: sid,
                  message: `${sid} 候选 ${cid} 的 Apache-2.0 署名被置空或篡改（须包含完整官方署名 "${officialAttr}"）`,
                });
              }
            }
            if (String(cand.decision || '').trim() === 'selected' && !requiredAttrMap.has(cid)) {
              requiredAttrMap.set(cid, {
                id: cid,
                license: 'Apache-2.0',
                attribution: officialAttr,
              });
            }
          }
        }
      }
    }

    // === 步骤 7：stage === "keyframes" 单数 seg.keyframe 验真 ===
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
              keyframesVerifiedCount += 1;
              if (kf.human_reviewed === true) keyframesHumanReviewedCount += 1;
            }
          }
        }
      }
    }
  }

  // 6.4 整期连用与单一机制占比阈值校验
  let runLen = 0;
  let prevId = null;
  for (const item of mechanismSequence) {
    if (item.id === prevId) {
      runLen += 1;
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
          code: 'MECHANISM_SHARE_EXCEEDED',
          segmentId: null,
          message: `机制 ${mid} 全片占比 ${(share * 100).toFixed(1)}%（${count}/${mechanismSequence.length}），超过上限 ${(maxShare * 100).toFixed(0)}%，请丰富整期表达`,
        });
      }
    }
  }

  const technicalPassed = errors.length === 0;
  const humanReviewedAll = stage === 'keyframes' && segments.length > 0 && keyframesHumanReviewedCount === segments.length;
  const requiredAttributions = [...requiredAttrMap.values()].sort((a, b) => a.id.localeCompare(b.id));

  return {
    ok: technicalPassed,
    exitCode: technicalPassed ? EXIT_OK : EXIT_GATE_FAIL,
    action: 'check',
    stage,
    mode,
    manifest: absManifest,
    catalogId: catTrust.entry.id,
    catalogLoaded: true,
    catalogCount: catalog.count,
    shotIndexId: shotTrust ? shotTrust.entry.id : null,
    shotIndexCount: shotIndex ? shotIndex.count : 0,
    technical_passed: technicalPassed,
    human_reviewed_all: humanReviewedAll,
    required_attributions: requiredAttributions,
    summary: {
      totalSegments: segments.length,
      scriptSegmentsTotal: scriptSegments.length,
      scriptCoverageRatio:
        scriptSegments.length > 0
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
      '用法：',
      '  node scripts/component-gate.mjs check \\',
      '    --manifest <storyboard-manifest.json> \\',
      '    --catalog <official-catalog.json> \\',
      '    [--shot-index <official-shot-cards-index.json>] \\',
      '    [--mode product-ab-roll|legacy-knowledge] \\',
      '    [--product-brief <product-brief.json>] [--script-timeline <script-timeline.json>] \\',
      '    [--project-dir <director-project-dir>] \\',
      '    [--stage plan|keyframes] [--json]',
      '    [--flow-home <_flow 目录>] [--flow-sources <flow/sources.json>]',
      '',
      '说明：强制校验官方 Canonical JSON 哈希白名单、产品 A/B-Roll 证据对账（或纯知识 legacy-knowledge）、Top-3 候选理由、许可等值与 Apache 署名、去重上限及 keyframes 验真。',
    ].join('\n')
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { flags, positional } = parseCliArgs(process.argv.slice(2));
    for (const k of Object.keys(flags)) {
      if (!ALLOWED_CLI_FLAGS.has(k)) {
        const err = new Error(`不支持的参数：--${k}`);
        err.code = 'BAD_INPUT';
        throw err;
      }
    }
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
      mode: flags.mode || 'product-ab-roll',
      catalogPath: flags.catalog || '',
      shotIndexPath: flags['shot-index'] || '',
      productBriefPath: flags['product-brief'] || '',
      scriptTimelinePath: flags['script-timeline'] || '',
      projectDir: flags['project-dir'] || '',
      flowHome: flags['flow-home'] || '',
      flowSources: flags['flow-sources'] || '',
    });
    emitResult(res, { asJson: Boolean(flags.json) });
    process.exit(res.exitCode);
  } catch (err) {
    emitResult({ ok: false, code: err.code || 'BAD_INPUT', error: err.message }, { asJson: process.argv.includes('--json') });
    process.exit(EXIT_BAD_INPUT);
  }
}
