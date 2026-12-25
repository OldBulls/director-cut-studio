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
  SHA256_RE,
  buildBoundaryDetectors,
  emitResult,
  findSymlinkOrJunctionInside,
  inspectMagicImage,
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
import {
  REPORT_KIND,
  validateHumanApprovalInput,
  verifyQcReport,
} from './video-qc.mjs';
import {
  canonicalJsonSha256FromPayload,
  parseJsonFileStrict,
} from './lib/video-qc/canonical.mjs';

export const PROJECT_RECORD_FILE = 'director-project.json';
export const PROJECT_LOCK_FILE = '.director-project.lock';
export const DRAFT_MANIFEST_KIND = 'director-cut-studio.draft-manifest';
export const APPROVAL_BINDING_KEYS = Object.freeze([
  'schemaVersion',
  'projectId',
  'generation',
  'stage',
  'evidence_sha256',
  'report_digest',
  'video_sha256',
  'reviewer',
  'note',
  'approved_at',
  'approval_digest',
]);
const DRAFT_MANIFEST_KEYS = Object.freeze([
  'schemaVersion',
  'kind',
  'project_id',
  'qc_report_path',
  'qc_report_sha256',
  'qc_report_digest',
  'video_path',
  'video_sha256',
  'chapters_path',
  'chapters_sha256',
  'cover_path',
  'cover_sha256',
]);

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

function isPlainObj(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function hasExactKeys(obj, keys) {
  if (!isPlainObj(obj)) return false;
  const actual = Object.keys(obj);
  if (actual.length !== keys.length) return false;
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
  }
  return true;
}

export function isLegacyV05Record(record) {
  if (!isPlainObj(record)) return false;
  if (record.qc_policy_version !== undefined || record.generation !== undefined) return false;
  const stages = record.stages || {};
  return Object.values(stages).every((s) => s?.approval_binding === undefined && s?.evidence_generation === undefined);
}

function getLegacyUnsignedStages(record) {
  const stages = record?.stages || {};
  return STAGES.filter((st) => stages[st]?.human_approved === true);
}

function upgradeLegacyFieldsInPlace(record) {
  record.qc_policy_version = 2;
  if (!Number.isInteger(record.generation) || record.generation < 1) {
    record.generation = 1;
  }
  if (!isPlainObj(record.stages)) record.stages = {};
  for (const st of STAGES) {
    if (!isPlainObj(record.stages[st])) {
      record.stages[st] = {
        technical_passed: false,
        human_approved: false,
        evidence: null,
        evidence_generation: null,
        approval_binding: null,
        reviewer: '',
        note: '',
        updated_at: null,
      };
    } else {
      if (record.stages[st].evidence_generation === undefined) {
        record.stages[st].evidence_generation = record.stages[st].technical_passed ? record.generation : null;
      }
      if (record.stages[st].approval_binding === undefined) {
        record.stages[st].approval_binding = null;
      }
    }
  }
}

function buildApprovalBinding({
  projectId,
  generation,
  stage,
  evidenceSha256,
  reportDigest = null,
  videoSha256 = null,
  reviewer,
  note,
  approvedAt,
}) {
  const binding = {
    schemaVersion: 1,
    projectId,
    generation,
    stage,
    evidence_sha256: evidenceSha256,
    report_digest: reportDigest,
    video_sha256: videoSha256,
    reviewer,
    note,
    approved_at: approvedAt,
    approval_digest: '',
  };
  binding.approval_digest = canonicalJsonSha256FromPayload(binding, ['approval_digest']);
  return binding;
}

function resetStageMeta() {
  return {
    technical_passed: false,
    human_approved: false,
    evidence: null,
    evidence_generation: null,
    approval_binding: null,
    reviewer: '',
    note: '',
    updated_at: null,
  };
}

function resolveProjectSafeRelPath(relPath, projDir, { platform = process.platform, fsMod = fs } = {}) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return { ok: false, code: 'QC_UNSAFE_SYMLINK_OR_FILE', error: '路径不能为空' };
  }
  if (path.isAbsolute(relPath) || relPath.startsWith('/') || relPath.includes('\\') || /^[A-Za-z]:/.test(relPath)) {
    return { ok: false, code: 'QC_UNSAFE_SYMLINK_OR_FILE', error: `draft-manifest 仅允许项目内正斜杠相对路径：${relPath}` };
  }
  const segs = relPath.split('/');
  if (segs.some((s) => s === '..' || s === '' || s === '.')) {
    return { ok: false, code: 'QC_UNSAFE_SYMLINK_OR_FILE', error: `draft-manifest 相对路径包含越界或非法段：${relPath}` };
  }
  const abs = path.resolve(projDir, relPath);
  const sym = findSymlinkOrJunctionInside(abs, projDir, { platform, fsMod });
  if (!sym.ok || !isInsideDir(abs, projDir, { platform, fsMod })) {
    return { ok: false, code: 'QC_UNSAFE_SYMLINK_OR_FILE', error: `路径经过项目内符号链接/Junction 或越界：${relPath}` };
  }
  if (!fsMod.existsSync(abs)) {
    return { ok: false, code: 'UPSTREAM_EVIDENCE_DRIFT', error: `引用文件不存在：${relPath}` };
  }
  const lst = fsMod.lstatSync(abs);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, code: 'QC_UNSAFE_SYMLINK_OR_FILE', error: `引用目标非普通文件或为符号链接：${relPath}` };
  }
  return { ok: true, abs };
}

function resolveStageEvidenceAbs(stageMeta, projDir) {
  const evPath = stageMeta?.evidence?.path;
  if (!evPath) return '';
  return path.isAbsolute(evPath) ? path.resolve(evPath) : path.resolve(projDir, evPath);
}

function verifyStageEvidenceLive(stageName, stageMeta, projDir, { fsMod = fs, platform = process.platform } = {}) {
  const ev = stageMeta?.evidence;
  if (!ev || !ev.path || !SHA256_RE.test(String(ev.sha256 || ''))) {
    return { ok: false, code: 'UPSTREAM_EVIDENCE_DRIFT', error: `前序阶段 ${stageName} 缺少有效证据摘要` };
  }
  const abs = resolveStageEvidenceAbs(stageMeta, projDir);
  if (!fsMod.existsSync(abs)) {
    return { ok: false, code: 'UPSTREAM_EVIDENCE_DRIFT', error: `前序阶段 ${stageName} 证据文件缺失：${ev.path}` };
  }
  const lst = fsMod.lstatSync(abs);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, code: 'QC_UNSAFE_SYMLINK_OR_FILE', error: `前序阶段 ${stageName} 证据非普通文件：${ev.path}` };
  }
  if (isInsideDir(abs, projDir, { platform, fsMod })) {
    const sym = findSymlinkOrJunctionInside(abs, projDir, { platform, fsMod });
    if (!sym.ok) {
      return { ok: false, code: 'QC_UNSAFE_SYMLINK_OR_FILE', error: `前序阶段 ${stageName} 证据经过项目内软链：${ev.path}` };
    }
  }
  const liveSha = sha256File(abs, fsMod);
  if (liveSha !== ev.sha256) {
    return { ok: false, code: 'UPSTREAM_EVIDENCE_DRIFT', error: `前序阶段 ${stageName} 证据文件实时 SHA-256 已漂移` };
  }
  return { ok: true, abs, sha256: liveSha };
}

function verifyDraftEvidenceAndQc({ evidenceAbs, projDir, record, requireFaststart = true, fsMod = fs, platform = process.platform }) {
  let doc;
  try {
    doc = parseJsonFileStrict(evidenceAbs, fsMod, path.basename(evidenceAbs));
  } catch (err) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      code: err?.code === 'DUPLICATE_JSON_KEY' || err?.code === 'UNPAIRED_SURROGATE' ? err.code : 'QC_REPORT_REQUIRED',
      error: `无法解析质检/草稿证据 JSON：${err.message}`,
    };
  }

  const planAbs = resolveStageEvidenceAbs(record.stages?.plan, projDir);

  if (isPlainObj(doc) && doc.kind === DRAFT_MANIFEST_KIND) {
    if (!hasExactKeys(doc, DRAFT_MANIFEST_KEYS) || doc.schemaVersion !== 1) {
      return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'QC_REPORT_REQUIRED', error: 'draft-manifest.json 缺失必填键或包含未知字段' };
    }
    if (doc.project_id !== record.projectId) {
      return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'UPSTREAM_EVIDENCE_DRIFT', error: `draft-manifest project_id (${doc.project_id}) 与项目 ${record.projectId} 不符` };
    }
    const rPath = resolveProjectSafeRelPath(doc.qc_report_path, projDir, { platform, fsMod });
    if (!rPath.ok) return { ok: false, exitCode: EXIT_GATE_FAIL, code: rPath.code, error: rPath.error };
    const vPath = resolveProjectSafeRelPath(doc.video_path, projDir, { platform, fsMod });
    if (!vPath.ok) return { ok: false, exitCode: EXIT_GATE_FAIL, code: vPath.code, error: vPath.error };

    const liveReportFileSha = sha256File(rPath.abs, fsMod);
    if (liveReportFileSha !== doc.qc_report_sha256) {
      return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'UPSTREAM_EVIDENCE_DRIFT', error: 'draft-manifest.qc_report_sha256 与磁盘报告文件不符' };
    }
    const audioQaSha = record.stages?.audio_qa?.evidence?.sha256;
    if (!audioQaSha || liveReportFileSha !== audioQaSha) {
      return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'UPSTREAM_EVIDENCE_DRIFT', error: 'draft-manifest 引用的质检报告与 audio_qa 阶段通过的报告不一致' };
    }

    let chapAbs = '';
    if (doc.chapters_path !== null) {
      const cPath = resolveProjectSafeRelPath(doc.chapters_path, projDir, { platform, fsMod });
      if (!cPath.ok) return { ok: false, exitCode: EXIT_GATE_FAIL, code: cPath.code, error: cPath.error };
      if (!SHA256_RE.test(String(doc.chapters_sha256 || '')) || sha256File(cPath.abs, fsMod) !== doc.chapters_sha256) {
        return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'UPSTREAM_EVIDENCE_DRIFT', error: 'draft-manifest.chapters_sha256 与磁盘原生章节文件不符' };
      }
      chapAbs = cPath.abs;
    }

    if (doc.cover_path !== null) {
      const covPath = resolveProjectSafeRelPath(doc.cover_path, projDir, { platform, fsMod });
      if (!covPath.ok) return { ok: false, exitCode: EXIT_GATE_FAIL, code: covPath.code, error: covPath.error };
      const magic = inspectMagicImage(covPath.abs, fsMod);
      if (!magic.ok || !SHA256_RE.test(String(doc.cover_sha256 || '')) || sha256File(covPath.abs, fsMod) !== doc.cover_sha256) {
        return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'UPSTREAM_EVIDENCE_DRIFT', error: 'draft-manifest 封面魔数或 SHA-256 校验失败' };
      }
    }

    const qcRes = verifyQcReport({
      reportPath: rPath.abs,
      videoPath: vPath.abs,
      manifestPath: planAbs || '',
      chaptersPath: chapAbs,
      projectDir: projDir,
      requireScope: 'full',
      requireFaststart,
      fsMod,
      platform,
    });
    if (!qcRes.ok) return qcRes;
    if (qcRes.report.report_digest !== doc.qc_report_digest) {
      return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'QC_REPORT_DIGEST_MISMATCH', error: 'draft-manifest.qc_report_digest 与质检报告摘要不符' };
    }
    if (qcRes.report.video.sha256 !== doc.video_sha256) {
      return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'QC_VIDEO_HASH_DRIFT', error: 'draft-manifest.video_sha256 与质检报告视频摘要不符' };
    }
    if (chapAbs && (!qcRes.report.checks?.chapters?.passed || qcRes.report.bindings.chapters_sha256 !== doc.chapters_sha256)) {
      return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'UPSTREAM_EVIDENCE_DRIFT', error: '原生章节未通过质检报告绑定核验' };
    }
    return {
      ok: true,
      report: qcRes.report,
      reportDigest: qcRes.report.report_digest,
      videoSha256: qcRes.report.video.sha256,
    };
  }

  if (isPlainObj(doc) && doc.kind === REPORT_KIND) {
    const qcRes = verifyQcReport({
      reportPath: evidenceAbs,
      manifestPath: planAbs || '',
      projectDir: projDir,
      requireScope: 'full',
      requireFaststart,
      fsMod,
      platform,
    });
    if (!qcRes.ok) return qcRes;
    return {
      ok: true,
      report: qcRes.report,
      reportDigest: qcRes.report.report_digest,
      videoSha256: qcRes.report.video.sha256,
    };
  }

  return {
    ok: false,
    exitCode: EXIT_GATE_FAIL,
    code: 'QC_REPORT_REQUIRED',
    error: 'draft_ready 阶段仅接受合法的 video-qc-report.json 或 draft-manifest.json',
  };
}

/**
 * 11 项逐键完整性验真（§6.3）。
 */
function verifyApprovalBinding11({ stageName, stageMeta, record, liveQcReport = null, liveVideoSha256 = null }) {
  const fail = (message) => ({ ok: false, code: 'TAMPERED_HUMAN_APPROVAL', stage: stageName, message });
  const b = stageMeta?.approval_binding;
  // ① 11 键精确闭合
  if (!hasExactKeys(b, APPROVAL_BINDING_KEYS)) {
    return fail(`阶段 ${stageName} 的 human_approved=true 缺失或损坏了 11 键 approval_binding`);
  }
  // ② schemaVersion
  if (b.schemaVersion !== 1) return fail(`阶段 ${stageName} approval_binding.schemaVersion 非法`);
  // ③ projectId
  if (b.projectId !== record.projectId) {
    return fail(`阶段 ${stageName} approval_binding.projectId (${b.projectId}) 与当前项目 (${record.projectId}) 不符`);
  }
  // ④ stage
  if (b.stage !== stageName) {
    return fail(`阶段 ${stageName} approval_binding.stage (${b.stage}) 跨阶段错配`);
  }
  // ⑤ generation
  const recGen = Number.isInteger(record.generation) ? record.generation : 1;
  if (!Number.isInteger(b.generation) || b.generation < 1 || b.generation > recGen || b.generation !== stageMeta.evidence_generation) {
    return fail(`阶段 ${stageName} approval_binding.generation (${b.generation}) 与当前证据代次 (${stageMeta.evidence_generation}) 不符`);
  }
  // ⑥ evidence_sha256
  if (!SHA256_RE.test(String(b.evidence_sha256 || '')) || b.evidence_sha256 !== stageMeta.evidence?.sha256) {
    return fail(`阶段 ${stageName} approval_binding.evidence_sha256 与阶段证据不符`);
  }
  // ⑦⑧ reviewer & note 与 stages[S] 一致且过 reason-guard
  if (b.reviewer !== stageMeta.reviewer || b.note !== stageMeta.note) {
    return fail(`阶段 ${stageName} approval_binding 的 reviewer/note 与阶段记录不一致`);
  }
  const rg = validateHumanApprovalInput({ reviewer: b.reviewer, reason: b.note });
  if (!rg.ok) {
    return fail(`阶段 ${stageName} approval_binding 的 reviewer/note 未通过 reason-guard：${rg.error}`);
  }
  // ⑨ approved_at
  if (typeof b.approved_at !== 'string' || !Number.isFinite(Date.parse(b.approved_at))) {
    return fail(`阶段 ${stageName} approval_binding.approved_at 非合法时间戳`);
  }
  // ⑩ report_digest & video_sha256
  if (stageName === 'keyframes') {
    if (b.report_digest !== null || b.video_sha256 !== null) {
      return fail('keyframes 阶段 approval_binding 的 report_digest 与 video_sha256 必须为 null');
    }
  } else if (stageName === 'draft_ready') {
    if (!SHA256_RE.test(String(b.report_digest || '')) || !SHA256_RE.test(String(b.video_sha256 || ''))) {
      return fail('draft_ready 阶段 approval_binding 缺少 64 位 report_digest 或 video_sha256');
    }
    if (liveQcReport && b.report_digest !== liveQcReport.report_digest) {
      return fail('draft_ready 阶段 approval_binding.report_digest 与实时质检报告不符');
    }
    if (liveVideoSha256 && b.video_sha256 !== liveVideoSha256) {
      return fail('draft_ready 阶段 approval_binding.video_sha256 与磁盘成片实时哈希不符');
    }
  }
  // ⑪ approval_digest
  try {
    const recomputed = canonicalJsonSha256FromPayload(b, ['approval_digest']);
    if (recomputed !== b.approval_digest) {
      return fail(`阶段 ${stageName} approval_binding.approval_digest 校验失败`);
    }
  } catch (err) {
    return fail(`阶段 ${stageName} approval_binding 摘要计算失败：${err.message}`);
  }
  return { ok: true };
}

function computeStatusSummary(record, { projDir = '', fsMod = fs, platform = process.platform } = {}) {
  const currentStage = record.stage;
  const curIdx = STAGES.indexOf(currentStage);
  const currentMeta = record.stages?.[currentStage] || { technical_passed: false, human_approved: false };
  const expressDirectAuthorized = hasValidExpressDirectAuth(record);
  const draftTechOk = Boolean(record.stages?.draft_ready?.technical_passed);

  const legacy = isLegacyV05Record(record);
  let legacyUnsigned = false;
  let integrityOk = true;
  const integrityErrors = [];

  let effectiveKeyframesApproved = Boolean(record.stages?.keyframes?.human_approved);
  let effectiveDraftHumanOk = Boolean(record.stages?.draft_ready?.human_approved);
  let effectiveDraftTechOk = draftTechOk;

  if (legacy) {
    for (const st of STAGES) {
      if (record.stages?.[st]?.human_approved === true) {
        legacyUnsigned = true;
        integrityOk = false;
        integrityErrors.push({
          code: 'LEGACY_UNSIGNED_APPROVAL',
          stage: st,
          message: `检测到 v0.5 存量未绑定成片指纹的历史人工批准（${st}）；请运行 video-qc.mjs inspect 补充成片质检证据并执行 project-ctl.mjs advance --human-approved --reviewer <姓名> --note <理由> 重新确认以升级至 v0.6 指纹锁`,
        });
      }
    }
    if (legacyUnsigned) {
      effectiveKeyframesApproved = false;
      effectiveDraftHumanOk = false;
    }
  } else {
    // 若已达 draft_ready 技术通过或已签字，实时核对磁盘证据与成片视频
    let liveDraftQc = null;
    let liveVideoSha = null;
    if (projDir && (draftTechOk || record.stages?.draft_ready?.human_approved)) {
      for (const upStage of ['plan', 'keyframes', 'render', 'audio_qa', 'draft_ready']) {
        const stMeta = record.stages?.[upStage];
        if (stMeta?.technical_passed && stMeta?.evidence) {
          const evChk = verifyStageEvidenceLive(upStage, stMeta, projDir, { fsMod, platform });
          if (!evChk.ok) {
            integrityOk = false;
            effectiveDraftTechOk = false;
            integrityErrors.push({ code: evChk.code, stage: upStage, message: evChk.error });
          }
        }
      }
      const draftEvAbs = resolveStageEvidenceAbs(record.stages?.draft_ready, projDir);
      if (draftEvAbs && fsMod.existsSync(draftEvAbs)) {
        const dRes = verifyDraftEvidenceAndQc({
          evidenceAbs: draftEvAbs,
          projDir,
          record,
          requireFaststart: true,
          fsMod,
          platform,
        });
        if (!dRes.ok) {
          integrityOk = false;
          effectiveDraftTechOk = false;
          integrityErrors.push({ code: dRes.code || 'QC_REPORT_DIGEST_MISMATCH', stage: 'draft_ready', message: dRes.error || dRes.errors?.[0]?.message || '质检复核失败' });
        } else {
          liveDraftQc = dRes.report;
          liveVideoSha = dRes.videoSha256;
        }
      } else if (draftTechOk) {
        integrityOk = false;
        effectiveDraftTechOk = false;
        integrityErrors.push({ code: 'UPSTREAM_EVIDENCE_DRIFT', stage: 'draft_ready', message: 'draft_ready 证据文件缺失' });
      }
    }

    // 校验全部 human_approved === true 阶段的 11 项 approval_binding
    for (const st of STAGES) {
      const stMeta = record.stages?.[st];
      if (stMeta?.human_approved === true) {
        const bChk = verifyApprovalBinding11({
          stageName: st,
          stageMeta: stMeta,
          record,
          liveQcReport: st === 'draft_ready' ? liveDraftQc : null,
          liveVideoSha256: st === 'draft_ready' ? liveVideoSha : null,
        });
        if (!bChk.ok) {
          integrityOk = false;
          integrityErrors.push({ code: bChk.code, stage: st, message: bChk.message });
          if (st === 'keyframes') effectiveKeyframesApproved = false;
          if (st === 'draft_ready') effectiveDraftHumanOk = false;
        }
      }
    }
  }

  const keyframesGateSatisfied = effectiveKeyframesApproved || expressDirectAuthorized;
  const deliveryReady =
    integrityOk &&
    !legacyUnsigned &&
    currentStage === 'draft_ready' &&
    keyframesGateSatisfied &&
    effectiveDraftTechOk &&
    effectiveDraftHumanOk;
  const nextStage = curIdx >= 0 && curIdx + 1 < STAGES.length ? STAGES[curIdx + 1] : null;

  let nextAction = '';
  if (legacyUnsigned) {
    nextAction = '检测到 v0.5 存量未绑定成片指纹的历史人工批准；请运行 video-qc.mjs inspect 补充成片质检证据并执行 project-ctl.mjs advance --human-approved --reviewer <姓名> --note <理由> 重新确认以升级至 v0.6 指纹锁。';
  } else if (!integrityOk) {
    nextAction = `项目完整性核查未通过（${integrityErrors.map((e) => e.code).join(', ')}），delivery_ready 已强制降为 false，请重新生成质检报告并由人工重新确认。`;
  } else if (deliveryReady) {
    nextAction = '草稿包已通过技术校验与人工确认，请由创作者本人前往目标平台手动审看并发布（本工具绝不自动发布）。';
  } else if (currentStage === 'draft_ready' && !effectiveDraftHumanOk) {
    nextAction = expressDirectAuthorized && !effectiveKeyframesApproved
      ? 'Express 直出路径已完成全部技术校验（未经过人工审看，delivery_ready=false）；请创作者完整审看成片与音画后执行 advance --to draft_ready --human-approved --reviewer <姓名> --note <理由> 确认。'
      : '当前仅完成技术校验，请人工完整审看成片与音画后执行 advance --to draft_ready --human-approved --reviewer <姓名> --note <理由> 确认。';
  } else if (currentStage === 'keyframes' && !effectiveKeyframesApproved) {
    if (expressDirectAuthorized) {
      nextAction = '关键帧已技术验真，且已登记 Express 直出显式授权（keyframes.human_approved 保持 false）；准备 render 产出物（video-qc-report.json）后可运行 advance --to render --evidence <文件> 继续技术推进。';
    } else if (record.tier === 'express') {
      nextAction = '关键帧已技术验真：请人工逐张审图后执行 advance --to keyframes --human-approved --reviewer <姓名> --note <理由>；若文稿已锁且用户明确要求直接出片，须先运行 authorize-direct --script-locked --direct-note "<用户指令>" 显式登记授权后再推进至 render。';
    } else {
      nextAction = '关键帧已技术验真，Flagship 档必须人工逐张审图确认排版/可读性（advance --to keyframes --human-approved --reviewer <姓名> --note <理由>）后方可推进至 render。';
    }
  } else if (nextStage) {
    nextAction = `准备下一阶段 ${nextStage} 的产出物后运行 advance --to ${nextStage}。`;
  }

  return {
    projectId: record.projectId,
    title: record.title,
    tier: record.tier,
    engine: record.engine,
    qc_policy_version: record.qc_policy_version ?? 1,
    generation: record.generation ?? 1,
    content_kind: record.content_kind || null,
    style: record.style,
    stage: currentStage,
    technical_passed: Boolean(currentMeta.technical_passed),
    human_approved: currentStage === 'draft_ready' ? effectiveDraftHumanOk : (currentStage === 'keyframes' ? effectiveKeyframesApproved : Boolean(currentMeta.human_approved)),
    keyframes_human_approved: effectiveKeyframesApproved,
    express_direct_authorized: expressDirectAuthorized,
    express_direct_auth: record.express_direct_auth || createDefaultExpressDirectAuth(),
    legacy_unsigned: legacyUnsigned,
    integrity_ok: integrityOk,
    integrity_errors: integrityErrors,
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
      evidence_generation: st === 'brief' ? 1 : null,
      approval_binding: null,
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
    qc_policy_version: 2,
    generation: 1,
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
    return { ok: true, action: 'init', recordPath, ...computeStatusSummary(record, { projDir, fsMod }) };
  }, fsMod);
}

export function getProjectStatus({ dir, fsMod = fs, platform = process.platform } = {}) {
  if (!dir) {
    const err = new Error('缺少 --dir 项目目录');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const projDir = resolvePathSafe(dir, fsMod);
  const recordPath = path.join(projDir, PROJECT_RECORD_FILE);
  const record = readJsonFile(recordPath, fsMod);
  return { ok: true, action: 'status', recordPath, ...computeStatusSummary(record, { projDir, fsMod, platform }) };
}

export function lockProjectStyle({
  dir,
  structureId = '',
  skinId = '',
  engine = '',
  reason = '',
  fsMod = fs,
  platform = process.platform,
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
    const curIdx = STAGES.indexOf(record.stage);
    const oldStructure = record.style?.structureId || null;
    const oldSkin = record.style?.skinId || null;
    const oldEngine = record.engine;
    const changed = Boolean(
      (structureId && structureId !== oldStructure) ||
      (skinId && skinId !== oldSkin) ||
      (engine && engine !== oldEngine)
    );
    if (isLegacyV05Record(record)) {
      const unsignedStages = getLegacyUnsignedStages(record);
      const willClearAllUnsigned = curIdx >= 2 && changed && unsignedStages.every((st) => STAGES.indexOf(st) >= 2);
      if (unsignedStages.length > 0 && !willClearAllUnsigned) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'LEGACY_UNSIGNED_APPROVAL',
          error: `检测到 v0.5 存量未绑定指纹的历史人工批准（${unsignedStages.join(', ')}）；请先执行 advance --to <阶段> --human-approved --reviewer <姓名> --note <理由> 补签升级至 v0.6 指纹锁，再执行 lock-style`,
        };
      }
      upgradeLegacyFieldsInPlace(record);
    }
    const prev = {
      structureId: oldStructure,
      skinId: oldSkin,
      engine: oldEngine,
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

    // 变更加锁风格且项目已过 plan（curIdx >= 2）：代次递增，plan..draft_ready 全部级联清零
    if (curIdx >= 2 && changed) {
      record.generation = (record.generation || 1) + 1;
      for (let idx = 2; idx < STAGES.length; idx++) {
        record.stages[STAGES[idx]] = resetStageMeta();
      }
      record.stage = record.stages?.breakdown?.technical_passed ? 'breakdown' : 'brief';
    }

    record.updated_at = now;
    writeJsonAtomic(recordPath, record, fsMod);
    return { ok: true, action: 'lock-style', recordPath, ...computeStatusSummary(record, { projDir, fsMod, platform }) };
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
    if (isLegacyV05Record(record)) {
      const unsignedStages = getLegacyUnsignedStages(record);
      if (unsignedStages.length > 0) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'LEGACY_UNSIGNED_APPROVAL',
          error: `检测到 v0.5 存量未绑定指纹的历史人工批准（${unsignedStages.join(', ')}）；请先执行 advance --to <阶段> --human-approved --reviewer <姓名> --note <理由> 补签升级至 v0.6 指纹锁，再登记直出授权`,
        };
      }
      upgradeLegacyFieldsInPlace(record);
    }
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
      ...computeStatusSummary(record, { projDir, fsMod, platform }),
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
    const wasLegacy = isLegacyV05Record(record);
    const effectiveDirectAuth = pendingDirectAuth
      ? record.tier === 'express'
      : hasValidExpressDirectAuth(record);

    if (targetStage === 'render') {
      if (record.stages?.keyframes?.human_approved === true) {
        if (wasLegacy) {
          return {
            ok: false,
            exitCode: EXIT_GATE_FAIL,
            code: 'LEGACY_UNSIGNED_APPROVAL',
            error: '检测到 v0.5 存量未绑定指纹的 keyframes 历史批准；请先执行 advance --to keyframes --human-approved --reviewer <姓名> --note <理由> 补签升级至 v0.6 指纹锁',
          };
        }
        if (!effectiveDirectAuth) {
          const kfBind = verifyApprovalBinding11({ stageName: 'keyframes', stageMeta: record.stages.keyframes, record });
          if (!kfBind.ok) {
            return { ok: false, exitCode: EXIT_GATE_FAIL, code: kfBind.code, error: kfBind.message };
          }
        }
      } else if (!effectiveDirectAuth) {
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
    }

    // 若为带 --human-approved 的人工签字请求，先通过 reason-guard 严格校验审片人与审片理由（零写盘）
    const wantHumanApprove = parseBoolFlag(humanApproved);
    if (wantHumanApprove) {
      const rgRes = validateHumanApprovalInput({ reviewer, reason: note });
      if (!rgRes.ok) {
        return {
          ok: false,
          exitCode: rgRes.exitCode,
          code: rgRes.code,
          error: rgRes.error,
        };
      }
      // 推进 draft_ready 终审签字时，若非 Express 直出，亦需核验上游 keyframes 批准未被篡改
      if (targetStage === 'draft_ready' && !effectiveDirectAuth && record.stages?.keyframes?.human_approved === true) {
        if (wasLegacy) {
          return {
            ok: false,
            exitCode: EXIT_GATE_FAIL,
            code: 'LEGACY_UNSIGNED_APPROVAL',
            error: '上游 keyframes 为 v0.5 未绑定指纹批准，请先补签 keyframes',
          };
        }
        const kfBind = verifyApprovalBinding11({ stageName: 'keyframes', stageMeta: record.stages.keyframes, record });
        if (!kfBind.ok) {
          return { ok: false, exitCode: EXIT_GATE_FAIL, code: kfBind.code, error: kfBind.message };
        }
      }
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

    // 后三阶段（render / audio_qa / draft_ready）强制接入 video-qc 报告与磁盘成片实时复核（零写盘拦截）
    let verifiedDraftQc = null;
    if (targetStage === 'render' || targetStage === 'audio_qa' || targetStage === 'draft_ready') {
      const evInput = evidence || evidenceObj?.path || '';
      const evAbs = path.isAbsolute(evInput) ? path.resolve(evInput) : path.resolve(projDir, evInput);
      const planAbs = resolveStageEvidenceAbs(record.stages?.plan, projDir);

      if (targetStage === 'render') {
        const qcRes = verifyQcReport({
          reportPath: evAbs,
          manifestPath: planAbs || '',
          projectDir: projDir,
          requireScope: 'video',
          fsMod,
          platform,
        });
        if (!qcRes.ok) {
          return { ok: false, exitCode: qcRes.exitCode, code: qcRes.code, errors: qcRes.errors, error: qcRes.error || qcRes.errors?.[0]?.message };
        }
        if (!qcRes.report.checks?.video?.passed) {
          return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'QC_REPORT_NOT_PASSED', error: 'render 阶段要求 video-qc 报告 checks.video.passed === true' };
        }
      } else if (targetStage === 'audio_qa') {
        const qcRes = verifyQcReport({
          reportPath: evAbs,
          manifestPath: planAbs || '',
          projectDir: projDir,
          requireScope: 'full',
          fsMod,
          platform,
        });
        if (!qcRes.ok) {
          return { ok: false, exitCode: qcRes.exitCode, code: qcRes.code, errors: qcRes.errors, error: qcRes.error || qcRes.errors?.[0]?.message };
        }
        const chks = qcRes.report.checks || {};
        if (!chks.video?.passed || !chks.audio?.passed || !chks.av_sync?.passed) {
          return { ok: false, exitCode: EXIT_GATE_FAIL, code: 'QC_REPORT_NOT_PASSED', error: 'audio_qa 阶段要求 video / audio / av_sync 校验全通过' };
        }
      } else if (targetStage === 'draft_ready') {
        const dRes = verifyDraftEvidenceAndQc({
          evidenceAbs: evAbs,
          projDir,
          record,
          requireFaststart: true,
          fsMod,
          platform,
        });
        if (!dRes.ok) {
          return { ok: false, exitCode: dRes.exitCode || EXIT_GATE_FAIL, code: dRes.code, errors: dRes.errors, error: dRes.error || dRes.errors?.[0]?.message };
        }
        verifiedDraftQc = dRes;

        // 若报告绑定了 chapters 或项目根目录存在 native-chapters.json，强制核对章节通过与实时 SHA
        const rootChapters = path.join(projDir, 'native-chapters.json');
        if (dRes.report.bindings.chapters_path || fsMod.existsSync(rootChapters)) {
          const cAbs = dRes.report.bindings.chapters_path
            ? resolveStageEvidenceAbs({ evidence: { path: dRes.report.bindings.chapters_path } }, projDir)
            : rootChapters;
          if (!dRes.report.checks?.chapters?.passed || !dRes.report.bindings.chapters_sha256 || !fsMod.existsSync(cAbs) || sha256File(cAbs, fsMod) !== dRes.report.bindings.chapters_sha256) {
            return {
              ok: false,
              exitCode: EXIT_GATE_FAIL,
              code: 'UPSTREAM_EVIDENCE_DRIFT',
              error: '项目存在 native-chapters.json 或报告绑定了章节，但章节未通过质检核验或文件实时 SHA-256 已漂移',
            };
          }
        }

        // 实时复算 plan / keyframes / audio_qa 全部前序证据无漂移
        for (const upStage of ['plan', 'keyframes', 'audio_qa']) {
          const upMeta = record.stages?.[upStage];
          if (upMeta?.evidence) {
            const upChk = verifyStageEvidenceLive(upStage, upMeta, projDir, { fsMod, platform });
            if (!upChk.ok) {
              return { ok: false, exitCode: EXIT_GATE_FAIL, code: upChk.code, error: upChk.error };
            }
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

    if (wasLegacy) {
      const unsignedStages = getLegacyUnsignedStages(record);
      const upstreamUnsigned = unsignedStages.filter((st) => STAGES.indexOf(st) < targetIdx);
      if (upstreamUnsigned.length > 0) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'LEGACY_UNSIGNED_APPROVAL',
          error: `上游阶段（${upstreamUnsigned.join(', ')}）存在 v0.5 存量未绑定指纹的历史批准，请先补签升级至 v0.6 指纹锁`,
        };
      }
      upgradeLegacyFieldsInPlace(record);
      for (const st of unsignedStages) {
        if (STAGES.indexOf(st) > targetIdx && record.stages[st]) {
          record.stages[st].human_approved = false;
          record.stages[st].approval_binding = null;
        }
      }
    }

    if (pendingDirectAuth) {
      record.express_direct_auth = pendingDirectAuth;
    } else if (!record.express_direct_auth) {
      record.express_direct_auth = createDefaultExpressDirectAuth();
    }

    const now = new Date().toISOString();
    const prevMeta = record.stages[targetStage] || {};
    const isEvidenceRefresh = Boolean(evidence) && targetIdx <= curIdx && Boolean(prevMeta.technical_passed);

    // 上游重提证据：代次递增 + 下游全部清零 + 禁止隐式继承旧人工批准
    if (isEvidenceRefresh) {
      record.generation = (record.generation || 1) + 1;
      for (let idx = targetIdx + 1; idx < STAGES.length; idx++) {
        record.stages[STAGES[idx]] = resetStageMeta();
      }
      record.stage = targetStage;
    }

    const stageEvidenceGen = isHumanOnlyRefresh
      ? (Number.isInteger(prevMeta.evidence_generation) ? prevMeta.evidence_generation : (record.generation || 1))
      : (record.generation || 1);

    let outHumanApproved = false;
    let outApprovalBinding = null;
    let outReviewer = '';
    let outNote = '';

    if (wantHumanApprove) {
      outHumanApproved = true;
      outReviewer = String(reviewer);
      outNote = String(note);
      outApprovalBinding = buildApprovalBinding({
        projectId: record.projectId,
        generation: stageEvidenceGen,
        stage: targetStage,
        evidenceSha256: evidenceObj ? evidenceObj.sha256 : '',
        reportDigest: targetStage === 'draft_ready' && verifiedDraftQc ? verifiedDraftQc.reportDigest : null,
        videoSha256: targetStage === 'draft_ready' && verifiedDraftQc ? verifiedDraftQc.videoSha256 : null,
        reviewer: outReviewer,
        note: outNote,
        approvedAt: now,
      });
    } else if (!isEvidenceRefresh && !evidence && prevMeta.human_approved === true && prevMeta.approval_binding) {
      outHumanApproved = true;
      outApprovalBinding = prevMeta.approval_binding;
      outReviewer = prevMeta.reviewer || '';
      outNote = prevMeta.note || '';
    } else {
      outReviewer = reviewer ? String(reviewer) : '';
      outNote = note ? String(note) : '';
    }

    record.stages[targetStage] = {
      technical_passed: true,
      human_approved: outHumanApproved,
      evidence: evidenceObj,
      evidence_generation: stageEvidenceGen,
      approval_binding: outApprovalBinding,
      reviewer: outReviewer,
      note: outNote,
      updated_at: now,
    };
    if (!isEvidenceRefresh && targetIdx > curIdx) {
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
      ...computeStatusSummary(record, { projDir, fsMod, platform }),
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
