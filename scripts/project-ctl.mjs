#!/usr/bin/env node
/**
 * director-cut-studio: 项目状态机、显式风格锁与导出边界校验器（零依赖、跨平台）
 *
 * 阶段链（单向递增，最高止步 draft_ready，严禁自动推进 published）：
 *   brief -> breakdown -> plan -> keyframes -> render -> audio_qa -> draft_ready
 *
 * 诚实原则：
 * - technical_passed（技术门禁通过）与 human_approved（人工审看批准）严格分离；
 * - Express 快产档仅在显式登记可审计的「文稿已锁 + 用户明确要求直接出片」授权（authorize-direct 或 advance --express-direct）后，
 *   才允许在 keyframes.technical_passed=true 且 keyframes.human_approved=false 时继续推进 render -> audio_qa -> draft_ready 的技术校验，
 *   期间绝不伪造任何阶段的 human_approved；Flagship 精品档一律强制关键帧人工审看；
 * - delivery_ready 在未获得创作者对成片的真实人工确认（draft_ready.human_approved=true）前恒为 false；
 * - 运行时项目文件命名为 director-project.json（跨平台原子写入 + 排他锁）。
 *
 * 用法：
 *   node scripts/project-ctl.mjs init --dir <proj> --title <标题> [--tier express|flagship] [--engine hyperframes|remotion|custom] [--content-kind knowledge|product] [--product-brief <pb.json>] [--structure <id>] [--skin <id>] [--platform <p>] [--aspect-ratio <r>] [--force] [--json]
 *   node scripts/project-ctl.mjs status --dir <proj> [--json]
 *   node scripts/project-ctl.mjs lock-style --dir <proj> [--structure <id>] [--skin <id>] [--engine <e>] [--reason <说明>] [--json]
 *   node scripts/project-ctl.mjs authorize-direct --dir <proj> --script-locked --direct-note <用户直出指令> [--authorized-by <授权人>] [--script-evidence <锁定文稿>] [--json]
 *   node scripts/project-ctl.mjs advance --dir <proj> --to <stage> [--evidence <文件>] [--catalog <catalog.json>] [--shot-index <shot-index.json>] [--product-brief <pb.json>] [--human-approved] [--reviewer <姓名>] [--note <说明>] [--express-direct --script-locked --direct-note <用户直出指令>] [--json]
 *   node scripts/project-ctl.mjs verify-boundary --dir <proj> [--export-dir <子目录>] [--json]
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
  findSymlinkOrJunctionInside,
  isInsideDir,
  parseCliArgs,
  readJsonFile,
  resolvePathSafe,
  scanTextForBoundaryLeaks,
  sha256File,
  writeJsonAtomic,
} from './lib/fs-safe.mjs';
import { BUILTIN_CATALOG_PATH, resolveOfficialVideoAssetPaths } from './lib/official-assets.mjs';
import { hasProductManifestFeatures, runComponentGate } from './component-gate.mjs';
import { verifyKeyframes } from './keyframe-manifest.mjs';

export const PROJECT_RECORD_FILE = 'director-project.json';
export const PROJECT_LOCK_FILE = '.director-project.lock';

export const STAGES = Object.freeze([
  'brief',
  'breakdown',
  'plan',
  'keyframes',
  'render',
  'audio_qa',
  'draft_ready',
]);

export const VALID_TIERS = new Set(['express', 'flagship']);
export const VALID_ENGINES = new Set(['hyperframes', 'remotion', 'custom']);
export const VALID_CONTENT_KINDS = new Set(['knowledge', 'product']);
const EVIDENCE_REQUIRED_STAGES = new Set(['plan', 'keyframes', 'render', 'audio_qa', 'draft_ready']);
const TEXT_SCAN_EXTS = new Set([
  '.md', '.txt', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.py',
  '.sh', '.ps1', '.yml', '.yaml', '.toml', '.srt', '.vtt', '.css', '.svg',
]);

function slugifyId(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || `proj-${Date.now().toString(36)}`;
}

function withProjectLock(projDir, fn, fsMod = fs) {
  const lockPath = path.join(projDir, PROJECT_LOCK_FILE);
  let fd = null;
  try {
    try {
      fd = fsMod.openSync(lockPath, 'wx');
      fsMod.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8');
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        // 检查是否为超 60 秒残留死锁
        try {
          const st = fsMod.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 60_000) {
            fsMod.rmSync(lockPath, { force: true });
            fd = fsMod.openSync(lockPath, 'wx');
            fsMod.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8');
          } else {
            const busyErr = new Error(`项目目录存在并发写入锁：${lockPath}，请等待另一进程完成或确认无并发后重试`);
            busyErr.code = 'PROJECT_LOCKED';
            throw busyErr;
          }
        } catch (inner) {
          throw inner;
        }
      } else {
        throw err;
      }
    }
    return fn();
  } finally {
    if (fd !== null) {
      try {
        fsMod.closeSync(fd);
      } catch { /* ignore */ }
    }
    try {
      fsMod.rmSync(lockPath, { force: true });
    } catch { /* ignore */ }
  }
}

function createDefaultExpressDirectAuth() {
  return {
    authorized: false,
    script_locked: false,
    authorized_by: '',
    user_instruction: '',
    script_evidence: null,
    authorized_at: null,
  };
}

export function hasValidExpressDirectAuth(record) {
  const auth = record?.express_direct_auth;
  return Boolean(
    record?.tier === 'express' &&
    auth &&
    auth.authorized === true &&
    auth.script_locked === true &&
    typeof auth.user_instruction === 'string' &&
    auth.user_instruction.trim().length >= 4
  );
}

function parseBoolFlag(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0' || lower === '') return false;
  }
  return Boolean(val);
}

function resolveEvidenceObject(evidenceInput, projDir, { platform = process.platform, fsMod = fs } = {}) {
  const evAbs = path.isAbsolute(evidenceInput) ? path.resolve(evidenceInput) : path.resolve(projDir, evidenceInput);
  const symCheck = findSymlinkOrJunctionInside(evAbs, projDir, { platform, fsMod });
  if (isInsideDir(evAbs, projDir, { platform, fsMod }) && !symCheck.ok) {
    return {
      ok: false,
      code: 'UNSAFE_EVIDENCE_PATH',
      error: `证据路径包含项目内符号链接或目录联接：${symCheck.offendingPath}`,
    };
  }
  if (!fsMod.existsSync(evAbs) || !fsMod.statSync(evAbs).isFile()) {
    return {
      ok: false,
      code: 'EVIDENCE_NOT_FOUND',
      error: `证据文件不存在或不是普通文件：${evAbs}`,
    };
  }
  const insideProj = isInsideDir(evAbs, projDir, { platform, fsMod });
  const evReal = insideProj ? resolvePathSafe(evAbs, fsMod) : evAbs;
  return {
    ok: true,
    evidence: {
      path: insideProj
        ? path.relative(projDir, evReal).split(path.sep).join('/')
        : evAbs,
      sha256: sha256File(evAbs, fsMod),
      sizeBytes: fsMod.statSync(evAbs).size,
    },
  };
}

function validateAndBuildExpressDirectAuth(
  record,
  { scriptLocked = false, directNote = '', authorizedBy = '', scriptEvidence = '' },
  projDir,
  { platform = process.platform, fsMod = fs } = {}
) {
  if (record.tier !== 'express') {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'DIRECT_RENDER_TIER_FORBIDDEN',
      error: `仅 Express 快产档允许登记直出技术推进授权（当前项目档位为 ${record.tier}）；Flagship 精品档必须完成 keyframes 人工审图确认。`,
    };
  }
  if (parseBoolFlag(scriptLocked) !== true) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'DIRECT_RENDER_SCRIPT_LOCK_REQUIRED',
      error: 'Express 直出技术推进授权必须显式确认文稿已锁（请传 --script-locked）。',
    };
  }
  const cleanNote = String(directNote || '').trim();
  if (cleanNote.length < 4) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'DIRECT_RENDER_NOTE_REQUIRED',
      error: 'Express 直出技术推进授权必须提供可审计的 --direct-note（至少 4 个字符，记录用户明确要求直接出片的指令依据）。',
    };
  }
  const cleanAuthor = String(authorizedBy || '').trim() || 'user-explicit';
  const noteLeaks = scanTextForBoundaryLeaks(`${cleanNote}\n${cleanAuthor}`, PROJECT_RECORD_FILE);
  if (noteLeaks.length > 0) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'BOUNDARY_CHECK_FAILED',
      error: '直出授权字段中包含疑似密钥或非占位符本机私有路径，已拦截写入。',
      findings: noteLeaks,
    };
  }

  let resolvedScriptEv = record.express_direct_auth?.script_evidence || record.stages?.brief?.evidence || null;
  if (scriptEvidence && String(scriptEvidence).trim()) {
    const evRes = resolveEvidenceObject(String(scriptEvidence).trim(), projDir, { platform, fsMod });
    if (!evRes.ok) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: evRes.code,
        error: evRes.error,
      };
    }
    resolvedScriptEv = evRes.evidence;
  }

  return {
    ok: true,
    auth: {
      authorized: true,
      script_locked: true,
      authorized_by: cleanAuthor,
      user_instruction: cleanNote,
      script_evidence: resolvedScriptEv,
      authorized_at: new Date().toISOString(),
    },
  };
}

function computeStatusSummary(record) {
  const currentStage = record.stage;
  const curIdx = STAGES.indexOf(currentStage);
  const currentMeta = record.stages?.[currentStage] || { technical_passed: false, human_approved: false };
  const keyframesApproved = Boolean(record.stages?.keyframes?.human_approved);
  const expressDirectAuthorized = hasValidExpressDirectAuth(record);
  const draftTechOk = Boolean(record.stages?.draft_ready?.technical_passed);
  const draftHumanOk = Boolean(record.stages?.draft_ready?.human_approved);

  const keyframesGateSatisfied = keyframesApproved || expressDirectAuthorized;
  const deliveryReady = currentStage === 'draft_ready' && keyframesGateSatisfied && draftTechOk && draftHumanOk;
  const nextStage = curIdx >= 0 && curIdx + 1 < STAGES.length ? STAGES[curIdx + 1] : null;

  let nextAction = '';
  if (deliveryReady) {
    nextAction = '草稿包已通过技术校验与人工确认，请由创作者本人前往目标平台手动审看并发布（本工具绝不自动发布）。';
  } else if (currentStage === 'draft_ready' && !draftHumanOk) {
    nextAction = expressDirectAuthorized && !keyframesApproved
      ? 'Express 直出路径已完成全部技术校验（未经过人工审看，delivery_ready=false）；请创作者完整审看成片与音画后执行 advance --to draft_ready --human-approved 确认。'
      : '当前仅完成技术校验，请人工完整审看成片与音画后执行 advance --to draft_ready --human-approved 确认。';
  } else if (currentStage === 'keyframes' && !keyframesApproved) {
    if (expressDirectAuthorized) {
      nextAction = '关键帧已技术验真，且已登记 Express 直出显式授权（keyframes.human_approved 保持 false）；准备 render 产出物后可运行 advance --to render --evidence <文件> 继续技术推进。';
    } else if (record.tier === 'express') {
      nextAction = '关键帧已技术验真：请人工逐张审图后执行 advance --to keyframes --human-approved；若文稿已锁且用户明确要求直接出片，须先运行 authorize-direct --script-locked --direct-note "<用户指令>" 显式登记授权后再推进至 render。';
    } else {
      nextAction = '关键帧已技术验真，Flagship 档必须人工逐张审图确认排版/可读性（advance --to keyframes --human-approved）后方可推进至 render。';
    }
  } else if (nextStage) {
    nextAction = `准备下一阶段 ${nextStage} 的产出物后运行 advance --to ${nextStage}。`;
  }

  return {
    projectId: record.projectId,
    title: record.title,
    tier: record.tier,
    engine: record.engine,
    content_kind: record.content_kind || null,
    style: record.style,
    stage: currentStage,
    technical_passed: Boolean(currentMeta.technical_passed),
    human_approved: Boolean(currentMeta.human_approved),
    keyframes_human_approved: keyframesApproved,
    express_direct_authorized: expressDirectAuthorized,
    express_direct_auth: record.express_direct_auth || createDefaultExpressDirectAuth(),
    delivery_ready: deliveryReady,
    auto_publish_allowed: false,
    next_stage: nextStage,
    next_action: nextAction,
    stages: record.stages,
  };
}

export function resolveEffectiveContentKind(projectDir, record, manifestObj, fsMod = fs) {
  const hasBriefFile = fsMod.existsSync(path.join(projectDir, 'product-brief.json'));
  const hasBriefField = Boolean(String(record?.productBriefPath || '').trim());
  const hasProductStructure = record?.style?.structureId === 'product-value-ab-roll';
  const hasManifestProduct = hasProductManifestFeatures(manifestObj);
  const hasAnyProductArtifact = hasBriefFile || hasBriefField || hasProductStructure || hasManifestProduct;

  if (record?.content_kind === 'product') {
    return { ok: true, contentKind: 'product' };
  }
  if (hasAnyProductArtifact) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'LEGACY_PROJECT_CONTAINS_PRODUCT_ARTIFACTS',
      error: '项目未声明为 content_kind="product"（缺失或为 knowledge），但检测到 product-brief.json / 产品结构 / 产品分镜字段；已按零静默升档规则阻断且零写盘，请先显式锁定为产品项目后再推进',
    };
  }
  return { ok: true, contentKind: 'knowledge' };
}

export function initProject({
  dir,
  title,
  projectId = '',
  tier = 'express',
  engine = 'hyperframes',
  contentKind = '',
  productBrief = '',
  structureId = '',
  skinId = '',
  platformName = 'douyin',
  aspectRatio = '',
  force = false,
  fsMod = fs,
} = {}) {
  if (!dir || !String(dir).trim()) {
    const err = new Error('缺少 --dir 项目目录');
    err.code = 'BAD_INPUT';
    throw err;
  }
  if (!title || !String(title).trim()) {
    const err = new Error('缺少 --title 项目标题');
    err.code = 'BAD_INPUT';
    throw err;
  }
  if (!VALID_TIERS.has(tier)) {
    const err = new Error(`无效 --tier "${tier}"，仅允许：${[...VALID_TIERS].join(' / ')}`);
    err.code = 'BAD_INPUT';
    throw err;
  }
  if (!VALID_ENGINES.has(engine)) {
    const err = new Error(`无效 --engine "${engine}"，仅允许：${[...VALID_ENGINES].join(' / ')}`);
    err.code = 'BAD_INPUT';
    throw err;
  }
  const cleanKind = String(contentKind || '').trim();
  if (cleanKind && !VALID_CONTENT_KINDS.has(cleanKind)) {
    const err = new Error(`无效 --content-kind "${cleanKind}"，仅允许：knowledge / product`);
    err.code = 'BAD_INPUT';
    throw err;
  }
  const resolvedContentKind =
    cleanKind === 'product' || Boolean(String(productBrief || '').trim()) || structureId === 'product-value-ab-roll'
      ? 'product'
      : 'knowledge';

  const projDir = resolvePathSafe(dir, fsMod);
  fsMod.mkdirSync(projDir, { recursive: true });
  const recordPath = path.join(projDir, PROJECT_RECORD_FILE);
  if (fsMod.existsSync(recordPath) && !force) {
    const err = new Error(`项目记录已存在（${recordPath}），如需覆盖请显式加 --force`);
    err.code = 'ALREADY_EXISTS';
    throw err;
  }

  const now = new Date().toISOString();
  const stages = {};
  for (const st of STAGES) {
    stages[st] = {
      technical_passed: st === 'brief',
      human_approved: false,
      evidence: null,
      reviewer: '',
      note: st === 'brief' ? '项目已初始化' : '',
      updated_at: st === 'brief' ? now : null,
    };
  }

  const resolvedAspect = aspectRatio || (tier === 'express' ? '9:16' : '16:9');
  let resolvedBriefField = null;
  if (productBrief && String(productBrief).trim()) {
    const pbAbs = path.isAbsolute(productBrief) ? path.resolve(productBrief) : path.resolve(projDir, productBrief);
    resolvedBriefField = isInsideDir(pbAbs, projDir, { fsMod })
      ? path.relative(projDir, resolvePathSafe(pbAbs, fsMod)).split(path.sep).join('/')
      : pbAbs;
  }
  const record = {
    schemaVersion: 1,
    projectId: projectId || slugifyId(title),
    title: String(title).trim(),
    tier,
    content_kind: resolvedContentKind,
    ...(resolvedBriefField ? { productBriefPath: resolvedBriefField } : {}),
    platform: String(platformName || 'douyin').trim(),
    aspectRatio: resolvedAspect,
    engine,
    style: {
      structureId: structureId || null,
      skinId: skinId || null,
      lockedAt: structureId || skinId ? now : null,
      history: [],
    },
    express_direct_auth: createDefaultExpressDirectAuth(),
    stage: 'brief',
    stages,
    publish_policy: {
      auto_publish_allowed: false,
      note: '最高止步于 draft_ready，最终审核与发布必须由创作者本人手动完成',
    },
    created_at: now,
    updated_at: now,
  };

  return withProjectLock(projDir, () => {
    writeJsonAtomic(recordPath, record, fsMod);
    return { ok: true, action: 'init', recordPath, ...computeStatusSummary(record) };
  }, fsMod);
}

export function getProjectStatus({ dir, fsMod = fs } = {}) {
  if (!dir) {
    const err = new Error('缺少 --dir 项目目录');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const projDir = resolvePathSafe(dir, fsMod);
  const recordPath = path.join(projDir, PROJECT_RECORD_FILE);
  const record = readJsonFile(recordPath, fsMod);
  return { ok: true, action: 'status', recordPath, ...computeStatusSummary(record) };
}

export function lockProjectStyle({
  dir,
  structureId = '',
  skinId = '',
  engine = '',
  reason = '',
  fsMod = fs,
} = {}) {
  if (!dir) {
    const err = new Error('缺少 --dir 项目目录');
    err.code = 'BAD_INPUT';
    throw err;
  }
  if (!structureId && !skinId && !engine) {
    const err = new Error('至少需要提供 --structure、--skin 或 --engine 之一');
    err.code = 'BAD_INPUT';
    throw err;
  }
  if (engine && !VALID_ENGINES.has(engine)) {
    const err = new Error(`无效 --engine "${engine}"，仅允许：${[...VALID_ENGINES].join(' / ')}`);
    err.code = 'BAD_INPUT';
    throw err;
  }

  const projDir = resolvePathSafe(dir, fsMod);
  const recordPath = path.join(projDir, PROJECT_RECORD_FILE);

  return withProjectLock(projDir, () => {
    const record = readJsonFile(recordPath, fsMod);
    const now = new Date().toISOString();
    const prev = {
      structureId: record.style?.structureId || null,
      skinId: record.style?.skinId || null,
      engine: record.engine,
      changedAt: now,
      reason: String(reason || '').trim() || '显式风格锁定/修订',
    };
    if (!record.style) record.style = { structureId: null, skinId: null, lockedAt: null, history: [] };
    if (!Array.isArray(record.style.history)) record.style.history = [];
    if (record.style.structureId || record.style.skinId) {
      record.style.history.push(prev);
    }
    if (structureId) {
      record.style.structureId = structureId;
      if (structureId === 'product-value-ab-roll') {
        record.content_kind = 'product';
      }
    }
    if (skinId) record.style.skinId = skinId;
    if (engine) record.engine = engine;
    record.style.lockedAt = now;
    record.updated_at = now;
    writeJsonAtomic(recordPath, record, fsMod);
    return { ok: true, action: 'lock-style', recordPath, ...computeStatusSummary(record) };
  }, fsMod);
}

export function authorizeDirectRender({
  dir,
  scriptLocked = false,
  directNote = '',
  authorizedBy = '',
  scriptEvidence = '',
  fsMod = fs,
  platform = process.platform,
} = {}) {
  if (!dir) {
    const err = new Error('缺少 --dir 项目目录');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const projDir = resolvePathSafe(dir, fsMod);
  const recordPath = path.join(projDir, PROJECT_RECORD_FILE);

  return withProjectLock(projDir, () => {
    const record = readJsonFile(recordPath, fsMod);
    const authRes = validateAndBuildExpressDirectAuth(
      record,
      { scriptLocked, directNote, authorizedBy, scriptEvidence },
      projDir,
      { platform, fsMod }
    );
    if (!authRes.ok) {
      return authRes;
    }
    record.express_direct_auth = authRes.auth;
    record.updated_at = authRes.auth.authorized_at;
    writeJsonAtomic(recordPath, record, fsMod);
    return {
      ok: true,
      exitCode: EXIT_OK,
      action: 'authorize-direct',
      recordPath,
      ...computeStatusSummary(record),
    };
  }, fsMod);
}

export function advanceProjectStage({
  dir,
  to,
  evidence = '',
  catalogPath = '',
  shotIndexPath = '',
  productBriefPath = '',
  humanApproved = false,
  reviewer = '',
  note = '',
  expressDirect = false,
  scriptLocked = false,
  directNote = '',
  authorizedBy = '',
  scriptEvidence = '',
  fsMod = fs,
  platform = process.platform,
} = {}) {
  if (!dir || !to) {
    const err = new Error('advance 需要同时提供 --dir 与 --to');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const targetStage = String(to).trim().toLowerCase();
  if (targetStage === 'published' || targetStage === 'publish') {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'AUTO_PUBLISH_FORBIDDEN',
      error: '严禁自动推进至 published：项目最高阶段为 draft_ready，最终发布必须由创作者本人手动审核点击。',
    };
  }
  const targetIdx = STAGES.indexOf(targetStage);
  if (targetIdx === -1) {
    const err = new Error(`未知目标阶段 "${to}"，允许值：${STAGES.join(' -> ')}`);
    err.code = 'BAD_INPUT';
    throw err;
  }

  const projDir = resolvePathSafe(dir, fsMod);
  const recordPath = path.join(projDir, PROJECT_RECORD_FILE);
  const wantExpressDirect = parseBoolFlag(expressDirect);
  const hasPartialDirectFields =
    parseBoolFlag(scriptLocked) ||
    Boolean(String(directNote || '').trim()) ||
    Boolean(String(scriptEvidence || '').trim()) ||
    Boolean(String(authorizedBy || '').trim());

  if (!wantExpressDirect && hasPartialDirectFields) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: 'EXPRESS_DIRECT_FLAG_REQUIRED',
      error: '在 advance 中附带直出授权字段时，必须显式传入 --express-direct --script-locked --direct-note "<用户指令>"（或先运行 authorize-direct 子命令）。',
    };
  }

  return withProjectLock(projDir, () => {
    const record = readJsonFile(recordPath, fsMod);
    const curIdx = STAGES.indexOf(record.stage);
    if (curIdx === -1) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'CORRUPT_STAGE',
        error: `当前记录阶段非法：${record.stage}`,
      };
    }

    let pendingDirectAuth = null;
    if (wantExpressDirect) {
      const authRes = validateAndBuildExpressDirectAuth(
        record,
        {
          scriptLocked,
          directNote,
          authorizedBy: authorizedBy || reviewer || '',
          scriptEvidence,
        },
        projDir,
        { platform, fsMod }
      );
      if (!authRes.ok) {
        return authRes;
      }
      pendingDirectAuth = authRes.auth;
    }

    // 允许：1) 推进到下一个阶段；2) 对当前或已完成阶段补充人工批准或刷新证据；禁止跳级
    if (targetIdx > curIdx + 1) {
      const missingStage = STAGES[curIdx + 1];
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'STAGE_ORDER_VIOLATION',
        error: `禁止跳级：当前阶段为 ${record.stage}，请先完成 ${missingStage} 再推进至 ${targetStage}`,
      };
    }

    if (targetIdx > 0) {
      const prevStage = STAGES[targetIdx - 1];
      if (!record.stages?.[prevStage]?.technical_passed) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'PREV_STAGE_NOT_PASSED',
          error: `前置阶段 ${prevStage} 尚未通过技术检验（technical_passed=false），无法推进至 ${targetStage}`,
        };
      }
    }

    // 进入 plan 前必须已通过 lock-style 显式锁定 structureId 与 skinId
    if (targetStage === 'plan' && (!record.style?.structureId || !record.style?.skinId)) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'STYLE_LOCK_REQUIRED',
        error: '推进至 plan 前，必须先运行 lock-style 显式锁定本期 --structure 与 --skin（禁止静默套用默认风格）',
      };
    }

    // 进入 render 前：常规路径与 Flagship 档必须完成关键帧人工审看；
    // Express 档仅在显式登记可审计的「文稿已锁 + 用户明确要求直接出片」授权后，允许继续推进技术校验（不伪造 keyframes.human_approved）
    const effectiveDirectAuth = pendingDirectAuth
      ? record.tier === 'express'
      : hasValidExpressDirectAuth(record);
    if (targetStage === 'render' && !record.stages?.keyframes?.human_approved && !effectiveDirectAuth) {
      const errMsg = record.tier === 'express'
        ? '推进至 render 前，必须先完成关键帧人工审看确认（advance --to keyframes --human-approved）；若文稿已锁且用户明确要求直接出片，请先运行 authorize-direct --script-locked --direct-note "<用户指令>" 显式登记授权'
        : '推进至 render 前，Flagship 精品档必须先完成关键帧人工审看确认（请先运行 advance --to keyframes --human-approved）';
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'KEYFRAMES_HUMAN_APPROVAL_REQUIRED',
        error: errMsg,
      };
    }

    let evidenceObj = record.stages?.[targetStage]?.evidence || null;
    if (evidence) {
      const evRes = resolveEvidenceObject(evidence, projDir, { platform, fsMod });
      if (!evRes.ok) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: evRes.code,
          error: evRes.error,
        };
      }
      evidenceObj = evRes.evidence;
    } else if (EVIDENCE_REQUIRED_STAGES.has(targetStage) && !evidenceObj) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'EVIDENCE_REQUIRED',
        error: `阶段 ${targetStage} 必须提供 --evidence <产物或门禁报告文件> 进行客观验真`,
      };
    }

    // plan 与 keyframes 阶段强制执行组件门禁（与 verifyKeyframes 联动），失败零写盘
    const isHumanOnlyRefresh =
      !evidence && parseBoolFlag(humanApproved) && Boolean(record.stages?.[targetStage]?.technical_passed);

    if ((targetStage === 'plan' || targetStage === 'keyframes') && !isHumanOnlyRefresh) {
      const evInput = evidence || evidenceObj?.path || '';
      const evAbs = path.isAbsolute(evInput) ? path.resolve(evInput) : path.resolve(projDir, evInput);

      const resolveGateParams = (contentKind) => {
        if (contentKind === 'product') {
          const official = resolveOfficialVideoAssetPaths({ catalogPath, shotIndexPath, fsMod });
          const pb =
            productBriefPath
              ? path.resolve(productBriefPath)
              : record.productBriefPath
                ? path.resolve(projDir, record.productBriefPath)
                : path.join(projDir, 'product-brief.json');
          return {
            mode: 'product-ab-roll',
            catalogPath: official.catalogPath,
            shotIndexPath: official.shotIndexPath,
            productBriefPath: pb,
          };
        }
        return {
          mode: 'legacy-knowledge',
          catalogPath: catalogPath ? path.resolve(catalogPath) : BUILTIN_CATALOG_PATH,
          shotIndexPath: shotIndexPath ? path.resolve(shotIndexPath) : '',
          productBriefPath: '',
        };
      };

      if (targetStage === 'plan') {
        let planManifest;
        try {
          planManifest = readJsonFile(evAbs, fsMod);
        } catch (err) {
          return {
            ok: false,
            exitCode: EXIT_GATE_FAIL,
            code: 'COMPONENT_GATE_FAILED',
            errors: [{ code: err.code || 'INVALID_JSON', segmentId: null, message: err.message }],
            error: `无法解析 plan 分镜证据：${err.message}`,
          };
        }
        const kindRes = resolveEffectiveContentKind(projDir, record, planManifest, fsMod);
        if (!kindRes.ok) return kindRes;

        const gParams = resolveGateParams(kindRes.contentKind);
        const gateRes = runComponentGate({
          manifestPath: evAbs,
          manifestObj: planManifest,
          stage: 'plan',
          mode: gParams.mode,
          catalogPath: gParams.catalogPath,
          shotIndexPath: gParams.shotIndexPath,
          productBriefPath: gParams.productBriefPath,
          projectDir: projDir,
          fsMod,
          platform,
        });
        if (!gateRes.ok) {
          return {
            ok: false,
            exitCode: EXIT_GATE_FAIL,
            code: 'COMPONENT_GATE_FAILED',
            errors: gateRes.errors,
            gateResult: gateRes,
            error: '推进至 plan 前组件选型门禁未通过（零写盘）',
          };
        }
      }

      if (targetStage === 'keyframes') {
        const planEvRel = record.stages?.plan?.evidence?.path || '';
        const planManifestAbs = planEvRel
          ? path.isAbsolute(planEvRel)
            ? path.resolve(planEvRel)
            : path.resolve(projDir, planEvRel)
          : '';
        if (!planManifestAbs || !fsMod.existsSync(planManifestAbs)) {
          return {
            ok: false,
            exitCode: EXIT_GATE_FAIL,
            code: 'COMPONENT_GATE_FAILED',
            errors: [{ code: 'PLAN_MANIFEST_NOT_FOUND', segmentId: null, message: '缺少已通过的 plan 分镜清单文件' }],
            error: '推进至 keyframes 需要先存在有效的 plan 分镜清单',
          };
        }
        const planManifest = readJsonFile(planManifestAbs, fsMod);
        const kindRes = resolveEffectiveContentKind(projDir, record, planManifest, fsMod);
        if (!kindRes.ok) return kindRes;

        const gParams = resolveGateParams(kindRes.contentKind);
        let kfDoc;
        try {
          kfDoc = readJsonFile(evAbs, fsMod);
        } catch (err) {
          return {
            ok: false,
            exitCode: EXIT_GATE_FAIL,
            code: 'COMPONENT_GATE_FAILED',
            errors: [{ code: err.code || 'INVALID_JSON', segmentId: null, message: err.message }],
            error: `无法解析 keyframes 证据：${err.message}`,
          };
        }

        if (Array.isArray(kfDoc?.frames)) {
          const kfVerify = verifyKeyframes({
            kfPath: evAbs,
            requireHumanReview: false,
            fsMod,
            platform,
          });
          if (!kfVerify.ok) {
            return {
              ok: false,
              exitCode: EXIT_GATE_FAIL,
              code: 'COMPONENT_GATE_FAILED',
              errors: kfVerify.errors,
              verifyResult: kfVerify,
              error: '推进至 keyframes 前关键帧清单魔数头/SHA-256 校验未通过（零写盘）',
            };
          }

          const planSegIds = new Set((planManifest.segments || []).map((s) => String(s?.id || '').trim()).filter(Boolean));
          const mapErrors = [];
          const primaryKfBySeg = new Map();
          const kfDir = path.dirname(evAbs);
          const planDir = path.dirname(planManifestAbs);

          for (const fr of kfDoc.frames) {
            const segId = String(fr?.segment_id || '').trim();
            if (!segId || !planSegIds.has(segId)) {
              mapErrors.push({
                code: 'KEYFRAME_UNKNOWN_SEGMENT_ID',
                segmentId: segId || null,
                message: `关键帧 ${fr?.id || '?'} 引用了分镜中不存在的 segment_id "${segId}"`,
              });
              continue;
            }
            if (fr.kind === 'keyframe') {
              if (primaryKfBySeg.has(segId)) {
                mapErrors.push({
                  code: 'DUPLICATE_SEGMENT_KEYFRAME',
                  segmentId: segId,
                  message: `分镜 ${segId} 存在多条 kind="keyframe" 主关键帧记录`,
                });
                continue;
              }
              const absImg = path.isAbsolute(fr.path) ? path.resolve(fr.path) : path.resolve(kfDir, fr.path);
              const relFromPlan = path.relative(planDir, absImg).split(path.sep).join('/');
              primaryKfBySeg.set(segId, {
                path: relFromPlan,
                sha256: fr.sha256,
                human_reviewed: Boolean(fr.human_reviewed),
              });
            }
          }
          if (mapErrors.length > 0) {
            return {
              ok: false,
              exitCode: EXIT_GATE_FAIL,
              code: 'COMPONENT_GATE_FAILED',
              errors: mapErrors,
              error: '关键帧清单与分镜段落映射校验失败（零写盘）',
            };
          }

          const hydratedManifest = structuredClone(planManifest);
          for (const seg of hydratedManifest.segments || []) {
            const sid = String(seg?.id || '').trim();
            if (primaryKfBySeg.has(sid)) {
              seg.keyframe = primaryKfBySeg.get(sid);
            } else {
              delete seg.keyframe;
            }
          }

          const gateRes = runComponentGate({
            manifestPath: planManifestAbs,
            manifestObj: hydratedManifest,
            stage: 'keyframes',
            mode: gParams.mode,
            catalogPath: gParams.catalogPath,
            shotIndexPath: gParams.shotIndexPath,
            productBriefPath: gParams.productBriefPath,
            projectDir: projDir,
            fsMod,
            platform,
          });
          if (!gateRes.ok) {
            return {
              ok: false,
              exitCode: EXIT_GATE_FAIL,
              code: 'COMPONENT_GATE_FAILED',
              errors: gateRes.errors,
              gateResult: gateRes,
              error: '推进至 keyframes 前组件门禁校验未通过（零写盘）',
            };
          }
        } else {
          const gateRes = runComponentGate({
            manifestPath: evAbs,
            manifestObj: kfDoc,
            stage: 'keyframes',
            mode: gParams.mode,
            catalogPath: gParams.catalogPath,
            shotIndexPath: gParams.shotIndexPath,
            productBriefPath: gParams.productBriefPath,
            projectDir: projDir,
            fsMod,
            platform,
          });
          if (!gateRes.ok) {
            return {
              ok: false,
              exitCode: EXIT_GATE_FAIL,
              code: 'COMPONENT_GATE_FAILED',
              errors: gateRes.errors,
              gateResult: gateRes,
              error: '推进至 keyframes 前组件门禁校验未通过（零写盘）',
            };
          }
        }
      }
    }

    // 推进至 draft_ready 时强制执行密钥、私有路径、内部软链与受限字体边界扫描（任何档位与授权均不可绕过）
    if (targetStage === 'draft_ready') {
      const boundaryRes = verifyProjectBoundary({ dir: projDir, fsMod, platform });
      if (!boundaryRes.ok) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'BOUNDARY_CHECK_FAILED',
          error: '推进至 draft_ready 前项目隐私与许可证边界扫描未通过（检测到疑似密钥、私有绝对路径、越权软链或受限字体）',
          findings: boundaryRes.findings,
        };
      }
    }

    if (pendingDirectAuth) {
      record.express_direct_auth = pendingDirectAuth;
    } else if (!record.express_direct_auth) {
      record.express_direct_auth = createDefaultExpressDirectAuth();
    }

    const now = new Date().toISOString();
    const prevMeta = record.stages[targetStage] || {};
    record.stages[targetStage] = {
      technical_passed: true,
      human_approved: Boolean(parseBoolFlag(humanApproved) || prevMeta.human_approved),
      evidence: evidenceObj,
      reviewer: reviewer ? String(reviewer).trim() : (prevMeta.reviewer || ''),
      note: note ? String(note).trim() : (prevMeta.note || ''),
      updated_at: now,
    };
    if (targetIdx > curIdx) {
      record.stage = targetStage;
    }
    record.updated_at = now;
    writeJsonAtomic(recordPath, record, fsMod);

    return {
      ok: true,
      exitCode: EXIT_OK,
      action: 'advance',
      recordPath,
      advancedTo: targetStage,
      ...computeStatusSummary(record),
    };
  }, fsMod);
}

export function verifyProjectBoundary({
  dir,
  exportDir = '',
  fsMod = fs,
  platform = process.platform,
} = {}) {
  if (!dir) {
    const err = new Error('缺少 --dir 项目目录');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const projDir = resolvePathSafe(dir, fsMod);
  if (!fsMod.existsSync(projDir) || !fsMod.statSync(projDir).isDirectory()) {
    const err = new Error(`项目目录不存在：${projDir}`);
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }

  let scanRoot = projDir;
  if (exportDir) {
    const candidate = path.isAbsolute(exportDir) ? path.resolve(exportDir) : path.resolve(projDir, exportDir);
    const symCheck = findSymlinkOrJunctionInside(candidate, projDir, { platform, fsMod });
    if (!symCheck.ok) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        action: 'verify-boundary',
        scanRoot: candidate,
        filesScanned: 0,
        findings: [
          {
            file: exportDir,
            line: 0,
            rule: symCheck.reason,
            detail: `导出目录越权或经过项目内符号链接/目录联接：${symCheck.offendingPath}`,
          },
        ],
      };
    }
    if (!isInsideDir(candidate, projDir, { platform, fsMod })) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        action: 'verify-boundary',
        scanRoot: candidate,
        filesScanned: 0,
        findings: [{ file: exportDir, line: 0, rule: 'outside_project', detail: '导出目录必须位于项目目录之内' }],
      };
    }
    if (!fsMod.existsSync(candidate)) {
      const err = new Error(`导出目录不存在：${candidate}`);
      err.code = 'FILE_NOT_FOUND';
      throw err;
    }
    scanRoot = resolvePathSafe(candidate, fsMod);
  }

  const { forbiddenFilenames } = buildBoundaryDetectors();
  const findings = [];
  let filesScanned = 0;

  function walk(curDir) {
    for (const ent of fsMod.readdirSync(curDir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '.DS_Store') continue;
      const full = path.join(curDir, ent.name);
      const rel = path.relative(scanRoot, full).split(path.sep).join('/');

      let lst;
      try {
        lst = fsMod.lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        findings.push({
          file: rel,
          line: 0,
          rule: 'symlink_or_junction_disallowed',
          detail: '项目/导出目录内禁止存在符号链接或 Windows Junction，防止越界打包敏感文件',
        });
        continue;
      }

      if (lst.isDirectory()) {
        walk(full);
      } else if (lst.isFile()) {
        filesScanned++;
        for (const pat of forbiddenFilenames) {
          if (pat.regex.test(ent.name)) {
            findings.push({
              file: rel,
              line: 0,
              rule: pat.id,
              detail: `禁止将敏感凭据或受限字体文件留在项目/导出目录：${ent.name}`,
            });
          }
        }
        const ext = path.extname(ent.name).toLowerCase();
        if (TEXT_SCAN_EXTS.has(ext) && lst.size <= 2 * 1024 * 1024) {
          try {
            const buf = fsMod.readFileSync(full);
            if (!buf.includes(0)) {
              findings.push(...scanTextForBoundaryLeaks(buf.toString('utf8'), rel));
            }
          } catch { /* ignore unreadable */ }
        }
      }
    }
  }

  walk(scanRoot);

  return {
    ok: findings.length === 0,
    exitCode: findings.length === 0 ? EXIT_OK : EXIT_GATE_FAIL,
    action: 'verify-boundary',
    scanRoot,
    filesScanned,
    hitCount: findings.length,
    findings,
  };
}

function printHelp() {
  console.log(
    [
      '用法：node scripts/project-ctl.mjs <子命令> [参数]',
      '',
      '子命令：',
      '  init             初始化项目与诚实状态机（写入 director-project.json）',
      '  status           查看项目当前阶段、技术/人工确认状态与下一步建议',
      '  lock-style       显式锁定或修订 structure/skin/engine 并记录历史',
      '  authorize-direct 仅 Express 档：显式登记「文稿已锁 + 用户明确要求直接出片」可审计授权（不伪造 human_approved）',
      '  advance          推进阶段（brief -> breakdown -> plan -> keyframes -> render -> audio_qa -> draft_ready；禁 published）',
      '  verify-boundary  扫描项目或导出目录，拦截越权软链、私有绝对路径、密钥片段与受限字体文件',
    ].join('\n')
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { flags, positional } = parseCliArgs(process.argv.slice(2), {
      booleanFlags: ['human-approved', 'express-direct', 'script-locked'],
    });
    const cmd = positional[0];
    if (flags.help || !cmd) {
      printHelp();
      process.exit(flags.help ? EXIT_OK : EXIT_BAD_INPUT);
    }
    let res;
    if (cmd === 'init') {
      res = initProject({
        dir: flags.dir,
        title: flags.title,
        projectId: flags['project-id'] || '',
        tier: flags.tier || 'express',
        engine: flags.engine || 'hyperframes',
        contentKind: flags['content-kind'] || '',
        productBrief: flags['product-brief'] || '',
        structureId: flags.structure || flags.style || '',
        skinId: flags.skin || '',
        platformName: flags.platform || 'douyin',
        aspectRatio: flags['aspect-ratio'] || '',
        force: parseBoolFlag(flags.force),
      });
    } else if (cmd === 'status') {
      res = getProjectStatus({ dir: flags.dir });
    } else if (cmd === 'lock-style') {
      res = lockProjectStyle({
        dir: flags.dir,
        structureId: flags.structure || flags.style || '',
        skinId: flags.skin || '',
        engine: flags.engine || '',
        reason: flags.reason || '',
      });
    } else if (cmd === 'authorize-direct') {
      res = authorizeDirectRender({
        dir: flags.dir,
        scriptLocked: parseBoolFlag(flags['script-locked']),
        directNote: flags['direct-note'] || '',
        authorizedBy: flags['authorized-by'] || flags.reviewer || '',
        scriptEvidence: flags['script-evidence'] || '',
      });
    } else if (cmd === 'advance') {
      res = advanceProjectStage({
        dir: flags.dir,
        to: flags.to,
        evidence: flags.evidence || '',
        catalogPath: flags.catalog || '',
        shotIndexPath: flags['shot-index'] || '',
        productBriefPath: flags['product-brief'] || '',
        humanApproved: parseBoolFlag(flags['human-approved']),
        reviewer: flags.reviewer || '',
        note: flags.note || '',
        expressDirect: parseBoolFlag(flags['express-direct']),
        scriptLocked: parseBoolFlag(flags['script-locked']),
        directNote: flags['direct-note'] || '',
        authorizedBy: flags['authorized-by'] || '',
        scriptEvidence: flags['script-evidence'] || '',
      });
    } else if (cmd === 'verify-boundary') {
      res = verifyProjectBoundary({
        dir: flags.dir,
        exportDir: flags['export-dir'] || '',
      });
    } else {
      const err = new Error(`未知子命令：${cmd}`);
      err.code = 'BAD_INPUT';
      throw err;
    }

    emitResult(res, { asJson: Boolean(flags.json) });
    process.exit(res.exitCode ?? (res.ok ? EXIT_OK : EXIT_GATE_FAIL));
  } catch (err) {
    const code = err.code === 'PROJECT_LOCKED' ? EXIT_GATE_FAIL : EXIT_BAD_INPUT;
    emitResult({ ok: false, code: err.code || 'BAD_INPUT', error: err.message }, { asJson: process.argv.includes('--json') });
    process.exit(code);
  }
}
