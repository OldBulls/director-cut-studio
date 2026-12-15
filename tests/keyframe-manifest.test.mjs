import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  generateContactSheet,
  planKeyframes,
  verifyKeyframes,
} from '../scripts/keyframe-manifest.mjs';
import { inspectMagicImage, sha256File } from '../scripts/lib/fs-safe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'keyframe-manifest.mjs');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

// 合法最小 JPEG 头（含 SOF0 16x16）
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
]);

test('keyframe-manifest: plan 与 verify 纯离线不依赖 ffmpeg，严格校验魔数头、SHA-256 与人工审图', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-kf-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const sbPath = path.join(tmp, 'storyboard.json');
  const kfPath = path.join(tmp, 'keyframes-manifest.json');
  fs.writeFileSync(
    sbPath,
    JSON.stringify({
      schemaVersion: 1,
      project_id: 'kf-demo',
      segments: [
        { id: 'SEG01', start_s: 0, end_s: 4, visible_action: '开场数字卡', keyframe: { path: 'keyframes/SEG01.png' } },
        { id: 'SEG02', start_s: 4, end_s: 8, visible_action: '三步清单', keyframe: { path: 'keyframes/SEG02.jpg' } },
      ],
    }),
    'utf8'
  );

  // plan（带接缝帧：2 主帧 + 2 接缝帧 = 4 帧）
  const planSeam = planKeyframes({ manifestPath: sbPath, outPath: kfPath, includeSeams: true });
  assert.equal(planSeam.ok, true);
  assert.equal(planSeam.frameCount, 4);

  // 重新 plan 仅主帧以测 verify
  const planMain = planKeyframes({ manifestPath: sbPath, outPath: kfPath, includeSeams: false });
  assert.equal(planMain.frameCount, 2);

  fs.mkdirSync(path.join(tmp, 'keyframes'), { recursive: true });
  const img1 = path.join(tmp, 'keyframes', 'SEG01.png');
  const img2 = path.join(tmp, 'keyframes', 'SEG02.jpg');
  fs.writeFileSync(img1, TINY_PNG);
  fs.writeFileSync(img2, TINY_JPEG);

  // 写入真实 sha256，但 human_reviewed 保持 false
  const kfDoc = JSON.parse(fs.readFileSync(kfPath, 'utf8'));
  kfDoc.frames[0].sha256 = sha256File(img1);
  kfDoc.frames[1].sha256 = sha256File(img2);
  fs.writeFileSync(kfPath, JSON.stringify(kfDoc, null, 2), 'utf8');

  const vTech = verifyKeyframes({ kfPath, requireHumanReview: false });
  assert.equal(vTech.ok, true, JSON.stringify(vTech.errors));
  assert.equal(vTech.technical_passed, true);
  assert.equal(vTech.human_reviewed_all, false);
  assert.equal(vTech.results[0].format, 'png');
  assert.equal(vTech.results[1].format, 'jpeg');
  assert.equal(vTech.results[1].width, 16);

  // 开启 --require-human-review 必须阻断
  const vHumanFail = verifyKeyframes({ kfPath, requireHumanReview: true });
  assert.equal(vHumanFail.ok, false);
  assert.equal(vHumanFail.exitCode, 1);
  assert.ok(vHumanFail.errors.some((e) => e.code === 'HUMAN_REVIEW_INCOMPLETE'));

  // 篡改文件字节应触发 SHA256_MISMATCH
  fs.writeFileSync(img1, Buffer.concat([TINY_PNG, Buffer.from([0x00])]));
  const vTampered = verifyKeyframes({ kfPath });
  assert.equal(vTampered.ok, false);
  assert.ok(vTampered.errors.some((e) => e.code === 'SHA256_MISMATCH'));
});

test('keyframe-manifest: sheet 缺少 ffmpeg 时精确返回退出码 3 与跨平台安装指引', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-sheet-missing-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeMp4 = path.join(tmp, 'v.mp4');
  const kfPath = path.join(tmp, 'kf.json');
  const outPng = path.join(tmp, 'sheet.png');
  fs.writeFileSync(fakeMp4, 'stub', 'utf8');
  fs.writeFileSync(kfPath, JSON.stringify({ frames: [{ id: 'F1', timestamp_s: 0.5, path: 'a.png' }] }), 'utf8');

  const res = generateContactSheet({
    videoPath: fakeMp4,
    kfPath,
    outPath: outPng,
    platform: 'win32',
    spawnFn: () => ({ error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' }),
  });

  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 3);
  assert.equal(res.code, 'FFMPEG_MISSING');
  assert.match(res.installHint, /winget/);

  // 通过真实 CLI 传不存在的 --ffmpeg 二进制验证退出码 3
  const cliProc = spawnSync(
    process.execPath,
    [SCRIPT, 'sheet', '--video', fakeMp4, '--kf', kfPath, '--out', outPng, '--ffmpeg', 'nonexistent-ffmpeg-binary-xyz', '--json'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(cliProc.status, 3);
  assert.equal(JSON.parse(cliProc.stdout).code, 'FFMPEG_MISSING');
});

test('keyframe-manifest: 本机存在 ffmpeg 时真实合成 2 秒短片并生成有效 PNG 网格图', (t) => {
  const probe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', windowsHide: true });
  if (probe.error || probe.status !== 0) {
    t.skip('本机未安装 ffmpeg，跳过真实抽帧集成用例');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-sheet-real-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const video = path.join(tmp, 'sample.mp4');
  const gen = spawnSync(
    'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x180:rate=25', '-pix_fmt', 'yuv420p', video],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(gen.status, 0, gen.stderr);

  const kfPath = path.join(tmp, 'kf.json');
  fs.writeFileSync(
    kfPath,
    JSON.stringify({
      frames: [
        { id: 'F1', timestamp_s: 0.2, path: 'keyframes/f1.png' },
        { id: 'F2', timestamp_s: 0.9, path: 'keyframes/f2.png' },
        { id: 'F3', timestamp_s: 1.5, path: 'keyframes/f3.png' },
      ],
    }),
    'utf8'
  );

  const outGrid = path.join(tmp, 'grid.png');
  const res = generateContactSheet({ videoPath: video, kfPath, outPath: outGrid, cols: 2, tileWidth: 240 });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.exitCode, 0);
  assert.equal(res.frameCount, 3);
  assert.equal(res.grid, '2x2');
  const img = inspectMagicImage(outGrid);
  assert.equal(img.ok, true);
  assert.equal(img.format, 'png');
  assert.ok(img.width > 400 && img.height > 200);
});
