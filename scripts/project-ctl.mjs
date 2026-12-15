#!/usr/bin/env node
/**
 * director-cut-studio: 项目状态机、显式风格锁与导出边界校验器（零依赖、跨平台）
 *
 * 阶段链（单向递增，最高止步 draft_ready，严禁自动推进 published）：
 *   brief -> breakdown -> plan -> keyframes -> render -> audio_qa -> draft_ready
 *
 * 诚实原则：
 * - technical_passed（技术门禁通过）与 human_approved（人工审看批准）严格分离；
 * - delivery_ready 仅在 draft_ready 阶段且 keyframes + draft_ready 均已人工批准时为 true；
 * - 运行时项目文件命名为 director-project.json（跨平台原子写入 + 排他锁）。
 *
 * 用法：
 *   node scripts/project-ctl.mjs init --dir <proj> --title <标题> [--tier express|flagship] [--engine hyperframes|remotion|custom] [--structure <id>] [--skin <id>] [--platform <p>] [--aspect-ratio <r>] [--force] [--json]
 *   node scripts/project-ctl.mjs status --dir <proj> [--json]
 *   node scripts/project-ctl.mjs lock-style --dir <proj> [--structure <id>] [--skin <id>] [--engine <e>] [--reason <说明>] [--json]
 *   node scripts/project-ctl.mjs advance --dir <proj> --to <stage> [--evidence <文件>] [--human-approved] [--reviewer <姓名>] [--note <说明>] [--json]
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

function computeStatusSummary(record) {
  const currentStage = record.stage;
  const curIdx = STAGES.indexOf(currentStage);
  const currentMeta = record.stages?.[currentStage] || { technical_passed: false, human_approved: false };
  const keyframesApproved = Boolean(record.stages?.keyframes?.human_approved);
  const draftTechOk = Boolean(record.stages?.draft_ready?.technical_passed);
  const draftHumanOk = Boolean(record.stages?.draft_ready?.human_approved);

  const deliveryReady = currentStage === 'draft_ready' && keyframesApproved && draftTechOk && draftHumanOk;
  const nextStage = curIdx >= 0 && curIdx + 1 < STAGES.length ? STAGES[curIdx + 1] : null;

  let nextAction = '';
  if (deliveryReady) {
    nextAction = '草稿包已通过技术校验与人工确认，请由创作者本人前往目标平台手动审看并发布（本工具绝不自动发布）。';
  } else if (currentStage === 'draft_ready' && !draftHumanOk) {
    nextAction = '当前仅完成技术校验，请人工完整审看成片与音画后执行 advance --to draft_ready --human-approved 确认。';
  } else if (currentStage === 'keyframes' && !keyframesApproved) {
    nextAction = '关键帧已技术验真，请人工逐张审图确认排版/可读性后再推进至 render。';
  } else if (nextStage) {
    nextAction = `准备下一阶段 ${nextStage} 的产出物后运行 advance --to ${nextStage}。`;
  }

  return {
    projectId: record.projectId,
    title: record.title,
    tier: record.tier,
    engine: record.engine,
    style: record.style,
    stage: currentStage,
    technical_passed: Boolean(currentMeta.technical_passed),
    human_approved: Boolean(currentMeta.human_approved),
    keyframes_human_approved: keyframesApproved,
    delivery_ready: deliveryReady,
    auto_publish_allowed: false,
    next_stage: nextStage,
    next_action: nextAction,
    stages: record.stages,
  };
}

export function initProject({
  dir,
  title,
  projectId = '',
  tier = 'express',
  engine = 'hyperframes',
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
  const record = {
    schemaVersion: 1,
    projectId: projectId || slugifyId(title),
    title: String(title).trim(),
    tier,
    platform: String(platformName || 'douyin').trim(),
    aspectRatio: resolvedAspect,
    engine,
    style: {
      structureId: structureId || null,
      skinId: skinId || null,
      lockedAt: structureId || skinId ? now : null,
      history: [],
    },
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
    if (structureId) record.style.structureId = structureId;
    if (skinId) record.style.skinId = skinId;
    if (engine) record.engine = engine;
    record.style.lockedAt = now;
    record.updated_at = now;
    writeJsonAtomic(recordPath, record, fsMod);
    return { ok: true, action: 'lock-style', recordPath, ...computeStatusSummary(record) };
  }, fsMod);
}

export function advanceProjectStage({
  dir,
  to,
  evidence = '',
  humanApproved = false,
  reviewer = '',
  note = '',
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

    // 进入 render 前，关键帧必须已获人工确认（除非仍在补录 keyframes 阶段）
    if (targetStage === 'render' && !record.stages?.keyframes?.human_approved) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'KEYFRAMES_HUMAN_APPROVAL_REQUIRED',
        error: '推进至 render 前，必须先完成关键帧人工审看确认（请先运行 advance --to keyframes --human-approved）',
      };
    }

    let evidenceObj = record.stages?.[targetStage]?.evidence || null;
    if (evidence) {
      const evAbs = path.isAbsolute(evidence) ? path.resolve(evidence) : path.resolve(projDir, evidence);
      const symCheck = findSymlinkOrJunctionInside(evAbs, projDir, { platform, fsMod });
      if (isInsideDir(evAbs, projDir, { platform, fsMod }) && !symCheck.ok) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'UNSAFE_EVIDENCE_PATH',
          error: `证据路径包含项目内符号链接或目录联接：${symCheck.offendingPath}`,
        };
      }
      if (!fsMod.existsSync(evAbs) || !fsMod.statSync(evAbs).isFile()) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          code: 'EVIDENCE_NOT_FOUND',
          error: `证据文件不存在或不是普通文件：${evAbs}`,
        };
      }
      evidenceObj = {
        path: isInsideDir(evAbs, projDir, { platform, fsMod }) ? path.relative(projDir, evAbs).split(path.sep).join('/') : evAbs,
        sha256: sha256File(evAbs, fsMod),
        sizeBytes: fsMod.statSync(evAbs).size,
      };
    } else if (EVIDENCE_REQUIRED_STAGES.has(targetStage) && !evidenceObj) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        code: 'EVIDENCE_REQUIRED',
        error: `阶段 ${targetStage} 必须提供 --evidence <产物或门禁报告文件> 进行客观验真`,
      };
    }

    const now = new Date().toISOString();
    const prevMeta = record.stages[targetStage] || {};
    record.stages[targetStage] = {
      technical_passed: true,
      human_approved: Boolean(humanApproved || prevMeta.human_approved),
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
      '  init            初始化项目与诚实状态机（写入 director-project.json）',
      '  status          查看项目当前阶段、技术/人工确认状态与下一步建议',
      '  lock-style      显式锁定或修订 structure/skin/engine 并记录历史',
      '  advance         推进阶段（brief -> breakdown -> plan -> keyframes -> render -> audio_qa -> draft_ready；禁 published）',
      '  verify-boundary 扫描项目或导出目录，拦截越权软链、私有绝对路径、密钥片段与受限字体文件',
    ].join('\n')
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { flags, positional } = parseCliArgs(process.argv.slice(2), { booleanFlags: ['human-approved'] });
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
        structureId: flags.structure || flags.style || '',
        skinId: flags.skin || '',
        platformName: flags.platform || 'douyin',
        aspectRatio: flags['aspect-ratio'] || '',
        force: Boolean(flags.force),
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
    } else if (cmd === 'advance') {
      res = advanceProjectStage({
        dir: flags.dir,
        to: flags.to,
        evidence: flags.evidence || '',
        humanApproved: Boolean(flags['human-approved']),
        reviewer: flags.reviewer || '',
        note: flags.note || '',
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
