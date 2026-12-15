#!/usr/bin/env node
/**
 * director-cut-studio: 关键帧清单生成、魔数头/SHA-256 校验与可选 FFmpeg 审片网格图（零依赖、跨平台）
 *
 * 设计红线：
 * - plan 与 verify 子命令 100% 纯 Node 离线运行，严禁调用 ffmpeg；
 * - 仅 sheet 子命令可调用本机 ffmpeg；若未检测到 ffmpeg，明确返回退出码 3（FFMPEG_MISSING）并给出三平台安装指引。
 *
 * 用法：
 *   node scripts/keyframe-manifest.mjs plan --manifest <storyboard.json> --out <kf-manifest.json> [--include-seams] [--json]
 *   node scripts/keyframe-manifest.mjs verify --kf <kf-manifest.json> [--require-human-review] [--json]
 *   node scripts/keyframe-manifest.mjs sheet --video <preview.mp4> --kf <kf-manifest.json> --out <grid.png> [--cols <n>] [--tile-width <px>] [--ffmpeg <bin>] [--json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  EXIT_BAD_INPUT,
  EXIT_GATE_FAIL,
  EXIT_OK,
  EXIT_TOOL_MISSING,
  SHA256_RE,
  emitResult,
  findSymlinkOrJunctionInside,
  inspectMagicImage,
  isInsideDir,
  parseCliArgs,
  readJsonFile,
  sha256File,
  writeJsonAtomic,
} from './lib/fs-safe.mjs';

function roundTime(sec) {
  return Math.round(Number(sec) * 1000) / 1000;
}

export function planKeyframes({
  manifestPath,
  outPath,
  includeSeams = false,
  fsMod = fs,
} = {}) {
  if (!manifestPath || !outPath) {
    const err = new Error('plan 需要同时提供 --manifest <storyboard.json> 与 --out <kf-manifest.json>');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const absManifest = path.resolve(manifestPath);
  const absOut = path.resolve(outPath);
  const manifest = readJsonFile(absManifest, fsMod);
  const segments = Array.isArray(manifest?.segments) ? manifest.segments : [];
  if (segments.length === 0) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      action: 'plan',
      errors: [{ code: 'EMPTY_SEGMENTS', message: '分镜清单中 segments 为空，无法生成关键帧清单' }],
    };
  }

  const frames = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const sid = String(seg?.id || `SEG${String(i + 1).padStart(2, '0')}`).trim();
    const startS = Number(seg?.start_s);
    const endS = Number(seg?.end_s);
    if (!Number.isFinite(startS) || !Number.isFinite(endS) || startS < 0 || endS <= startS) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        action: 'plan',
        errors: [{ code: 'INVALID_TIMING', message: `${sid} 时间区间非法（${seg?.start_s} -> ${seg?.end_s}）` }],
      };
    }

    const mid = roundTime(startS + (endS - startS) * 0.5);
    const defaultPath = seg?.keyframe?.path || `keyframes/${sid}-mid.png`;
    frames.push({
      id: `${sid}-mid`,
      segment_id: sid,
      kind: 'keyframe',
      timestamp_s: mid,
      path: defaultPath,
      sha256: String(seg?.keyframe?.sha256 || '').trim(),
      human_reviewed: Boolean(seg?.keyframe?.human_reviewed),
      note: String(seg?.visible_action || '').trim(),
    });

    if (includeSeams && i > 0) {
      const seamBefore = roundTime(Math.max(0, startS - 0.15));
      const seamAfter = roundTime(Math.min(endS, startS + 0.15));
      frames.push(
        {
          id: `${sid}-seam-in`,
          segment_id: sid,
          kind: 'seam',
          timestamp_s: seamBefore,
          path: `keyframes/${sid}-seam-in.png`,
          sha256: '',
          human_reviewed: false,
          note: `${sid} 接缝前 0.15s 检查帧`,
        },
        {
          id: `${sid}-seam-out`,
          segment_id: sid,
          kind: 'seam',
          timestamp_s: seamAfter,
          path: `keyframes/${sid}-seam-out.png`,
          sha256: '',
          human_reviewed: false,
          note: `${sid} 接缝后 0.15s 检查帧`,
        }
      );
    }
  }

  const outDoc = {
    schemaVersion: 1,
    project_id: manifest.project_id || 'untitled',
    source_manifest: path.relative(path.dirname(absOut), absManifest).split(path.sep).join('/'),
    include_seams: Boolean(includeSeams),
    generated_at: new Date().toISOString(),
    frames,
  };

  writeJsonAtomic(absOut, outDoc, fsMod);
  return {
    ok: true,
    exitCode: EXIT_OK,
    action: 'plan',
    outFile: absOut,
    frameCount: frames.length,
    segmentCount: segments.length,
  };
}

export function verifyKeyframes({
  kfPath,
  requireHumanReview = false,
  fsMod = fs,
  platform = process.platform,
} = {}) {
  if (!kfPath) {
    const err = new Error('verify 需要提供 --kf <kf-manifest.json>');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const absKf = path.resolve(kfPath);
  const baseDir = path.dirname(absKf);
  const doc = readJsonFile(absKf, fsMod);
  const frames = Array.isArray(doc?.frames) ? doc.frames : [];
  if (frames.length === 0) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      action: 'verify',
      technical_passed: false,
      human_reviewed_all: false,
      errors: [{ code: 'EMPTY_FRAMES', message: '关键帧清单 frames 为空' }],
      results: [],
    };
  }

  const errors = [];
  const results = [];
  let verifiedCount = 0;
  let reviewedCount = 0;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const fid = String(f?.id || `frames[${i}]`).trim();
    const relPath = String(f?.path || '').trim();
    if (!relPath) {
      errors.push({ code: 'MISSING_PATH', frameId: fid, message: `${fid} 缺少 path` });
      results.push({ id: fid, ok: false, error: '缺少 path' });
      continue;
    }

    const absImg = path.isAbsolute(relPath) ? path.resolve(relPath) : path.resolve(baseDir, relPath);
    const symCheck = findSymlinkOrJunctionInside(absImg, baseDir, { platform, fsMod });
    if (!isInsideDir(absImg, baseDir, { platform, fsMod }) || !symCheck.ok) {
      errors.push({ code: 'UNSAFE_PATH', frameId: fid, message: `${fid} 路径越界或经过符号链接：${relPath}` });
      results.push({ id: fid, ok: false, path: relPath, error: '路径越界或经过符号链接' });
      continue;
    }

    const img = inspectMagicImage(absImg, fsMod);
    if (!img.ok) {
      errors.push({ code: 'INVALID_IMAGE', frameId: fid, message: `${fid}（${relPath}）校验失败：${img.error}` });
      results.push({ id: fid, ok: false, path: relPath, error: img.error });
      continue;
    }

    const actualSha = sha256File(absImg, fsMod);
    const declaredSha = String(f.sha256 || '').trim();
    if (!SHA256_RE.test(declaredSha)) {
      errors.push({
        code: 'MISSING_SHA256',
        frameId: fid,
        message: `${fid} 缺少合法 64 位 sha256（实盘 SHA-256：${actualSha}）`,
      });
      results.push({ id: fid, ok: false, path: relPath, format: img.format, actualSha256: actualSha, error: '缺少合法 sha256' });
      continue;
    }
    if (declaredSha.toLowerCase() !== actualSha.toLowerCase()) {
      errors.push({
        code: 'SHA256_MISMATCH',
        frameId: fid,
        message: `${fid} 哈希不匹配（声明 ${declaredSha.slice(0, 12)}…，实盘 ${actualSha.slice(0, 12)}…）`,
      });
      results.push({ id: fid, ok: false, path: relPath, format: img.format, actualSha256: actualSha, error: 'sha256 不一致' });
      continue;
    }

    verifiedCount++;
    const humanReviewed = f.human_reviewed === true;
    if (humanReviewed) reviewedCount++;

    results.push({
      id: fid,
      ok: true,
      path: relPath,
      format: img.format,
      width: img.width,
      height: img.height,
      bytes: img.bytes,
      sha256: actualSha,
      human_reviewed: humanReviewed,
    });
  }

  const technicalPassed = errors.length === 0 && verifiedCount === frames.length;
  const humanReviewedAll = reviewedCount === frames.length && frames.length > 0;

  if (requireHumanReview && !humanReviewedAll) {
    errors.push({
      code: 'HUMAN_REVIEW_INCOMPLETE',
      frameId: null,
      message: `人工审图尚未全部确认（已确认 ${reviewedCount}/${frames.length}），技术通过不等于视觉合格`,
    });
  }

  const passed = technicalPassed && (!requireHumanReview || humanReviewedAll);
  return {
    ok: passed,
    exitCode: passed ? EXIT_OK : EXIT_GATE_FAIL,
    action: 'verify',
    kfFile: absKf,
    technical_passed: technicalPassed,
    human_reviewed_all: humanReviewedAll,
    summary: {
      totalFrames: frames.length,
      verifiedCount,
      reviewedCount,
      coverageRatio: Math.round((verifiedCount / frames.length) * 1000) / 1000,
    },
    errors,
    results,
  };
}

function defaultSpawnFfmpeg(bin, args, opts = {}) {
  return spawnSync(bin, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: opts.timeout || 30000,
  });
}

function ffmpegInstallHint(platform) {
  if (platform === 'win32') return 'winget install -e --id Gyan.FFmpeg';
  if (platform === 'darwin') return 'brew install ffmpeg';
  return '使用系统包管理器安装 ffmpeg（例如 sudo apt install ffmpeg）';
}

export function generateContactSheet({
  videoPath,
  kfPath,
  outPath,
  cols = 4,
  tileWidth = 360,
  ffmpegBin = 'ffmpeg',
  platform = process.platform,
  fsMod = fs,
  spawnFn = defaultSpawnFfmpeg,
} = {}) {
  if (!videoPath || !kfPath || !outPath) {
    const err = new Error('sheet 需要同时提供 --video <视频>、--kf <kf-manifest.json> 与 --out <grid.png>');
    err.code = 'BAD_INPUT';
    throw err;
  }
  const absVideo = path.resolve(videoPath);
  const absKf = path.resolve(kfPath);
  const absOut = path.resolve(outPath);

  if (!fsMod.existsSync(absVideo) || !fsMod.statSync(absVideo).isFile()) {
    const err = new Error(`视频文件不存在：${absVideo}`);
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }
  const doc = readJsonFile(absKf, fsMod);
  const frames = Array.isArray(doc?.frames) ? doc.frames : [];
  if (frames.length === 0) {
    return {
      ok: false,
      exitCode: EXIT_GATE_FAIL,
      action: 'sheet',
      errors: [{ code: 'EMPTY_FRAMES', message: '关键帧清单为空，无法生成网格图' }],
    };
  }

  // 仅在 sheet 子命令检测并调用本机 ffmpeg
  const probe = spawnFn(ffmpegBin, ['-version'], { timeout: 5000 });
  if (probe.error || probe.status !== 0) {
    return {
      ok: false,
      exitCode: EXIT_TOOL_MISSING,
      action: 'sheet',
      code: 'FFMPEG_MISSING',
      error: `未检测到可用的 ffmpeg（${ffmpegBin}），无法抽帧生成审片网格图。请先安装：${ffmpegInstallHint(platform)}`,
      installHint: ffmpegInstallHint(platform),
    };
  }

  const colNum = Math.max(1, Math.min(8, Number.parseInt(String(cols), 10) || 4));
  const widthNum = Math.max(120, Math.min(1280, Number.parseInt(String(tileWidth), 10) || 360));
  const rows = Math.ceil(frames.length / colNum);

  const tmpDir = fsMod.mkdtempSync(path.join(os.tmpdir(), 'dcs-sheet-'));
  try {
    const extracted = [];
    for (let i = 0; i < frames.length; i++) {
      const ts = Number(frames[i].timestamp_s);
      if (!Number.isFinite(ts) || ts < 0) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          action: 'sheet',
          errors: [{ code: 'INVALID_TIMESTAMP', message: `frames[${i}] timestamp_s 非法：${frames[i].timestamp_s}` }],
        };
      }
      const outFrame = path.join(tmpDir, `f_${String(i + 1).padStart(4, '0')}.png`);
      const extRes = spawnFn(ffmpegBin, [
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-ss', String(ts),
        '-i', absVideo,
        '-frames:v', '1',
        '-vf', `scale=${widthNum}:-2`,
        outFrame,
      ]);
      if (extRes.error || extRes.status !== 0 || !fsMod.existsSync(outFrame)) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          action: 'sheet',
          code: 'FFMPEG_EXTRACT_FAILED',
          error: `在 ${ts}s 处抽帧失败：${String(extRes.stderr || extRes.error?.message || '未知错误').trim()}`,
        };
      }
      extracted.push(outFrame);
    }

    fsMod.mkdirSync(path.dirname(absOut), { recursive: true });
    if (extracted.length === 1) {
      fsMod.copyFileSync(extracted[0], absOut);
    } else {
      const tileArgs = [
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-framerate', '1',
        '-i', path.join(tmpDir, 'f_%04d.png'),
        '-frames:v', '1',
        '-vf', `tile=${colNum}x${rows}:padding=8:margin=8:color=0x111111`,
        absOut,
      ];
      const tileRes = spawnFn(ffmpegBin, tileArgs);
      if (tileRes.error || tileRes.status !== 0) {
        return {
          ok: false,
          exitCode: EXIT_GATE_FAIL,
          action: 'sheet',
          code: 'FFMPEG_TILE_FAILED',
          error: `拼合网格图失败：${String(tileRes.stderr || tileRes.error?.message || '未知错误').trim()}`,
        };
      }
    }

    const img = inspectMagicImage(absOut, fsMod);
    if (!img.ok) {
      return {
        ok: false,
        exitCode: EXIT_GATE_FAIL,
        action: 'sheet',
        code: 'SHEET_OUTPUT_INVALID',
        error: `输出网格图校验失败：${img.error}`,
      };
    }

    return {
      ok: true,
      exitCode: EXIT_OK,
      action: 'sheet',
      outFile: absOut,
      frameCount: extracted.length,
      grid: `${colNum}x${rows}`,
      format: img.format,
      width: img.width,
      height: img.height,
      bytes: img.bytes,
      sha256: sha256File(absOut, fsMod),
      note: '网格图已生成，请用读图工具逐格人工审看画面可读性、对齐与接缝，技术生成不代表视觉验收通过',
    };
  } finally {
    try {
      fsMod.rmSync(tmpDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}

function printHelp() {
  console.log(
    [
      '用法：node scripts/keyframe-manifest.mjs <子命令> [参数]',
      '',
      '子命令：',
      '  plan    纯离线按分镜生成关键帧/接缝抽帧计划（--manifest <json> --out <json> [--include-seams]）',
      '  verify  纯离线按魔数头 + SHA-256 校验关键帧存在与完整性（--kf <json> [--require-human-review]）',
      '  sheet   调用本机 ffmpeg 按清单抽帧拼合审片网格图（--video <mp4> --kf <json> --out <grid.png>；缺 ffmpeg 返回退出码 3）',
    ].join('\n')
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { flags, positional } = parseCliArgs(process.argv.slice(2), {
      booleanFlags: ['include-seams', 'require-human-review'],
    });
    const cmd = positional[0];
    if (flags.help || !cmd) {
      printHelp();
      process.exit(flags.help ? EXIT_OK : EXIT_BAD_INPUT);
    }
    let res;
    if (cmd === 'plan') {
      res = planKeyframes({
        manifestPath: flags.manifest,
        outPath: flags.out,
        includeSeams: Boolean(flags['include-seams']),
      });
    } else if (cmd === 'verify') {
      res = verifyKeyframes({
        kfPath: flags.kf,
        requireHumanReview: Boolean(flags['require-human-review']),
      });
    } else if (cmd === 'sheet') {
      res = generateContactSheet({
        videoPath: flags.video,
        kfPath: flags.kf,
        outPath: flags.out,
        cols: flags.cols || 4,
        tileWidth: flags['tile-width'] || 360,
        ffmpegBin: flags.ffmpeg || 'ffmpeg',
      });
    } else {
      const err = new Error(`未知子命令：${cmd}`);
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
