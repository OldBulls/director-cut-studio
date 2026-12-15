import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeEnvironment } from '../scripts/env-probe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'env-probe.mjs');

test('env-probe: CLI --json 真实只读运行返回完整结构且退出码 0', () => {
  const proc = spawnSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf8', windowsHide: true });
  assert.equal(proc.status, 0, proc.stderr);
  const data = JSON.parse(proc.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.readOnly, true);
  assert.equal(typeof data.runtime.nodeVersion, 'string');
  assert.equal(data.runtime.nodeOk, true);
  assert.ok(data.mediaTools && typeof data.mediaTools.ffmpeg.available === 'boolean');
  assert.ok(data.optionalAudioTools && data.optionalAudioTools.uvr6External);
  assert.match(data.optionalAudioTools.uvr6External.licenseNote, /名称与 Logo 禁借用/);
  assert.ok(data.videoSkills && typeof data.videoSkills === 'object');
  for (const removed of [['dbs-', 'script-flow'].join(''), ['video-render-', 'audio-qa'].join('')]) {
    assert.equal(Object.hasOwn(data.videoSkills, removed), false, `已移除的可选探测项不应再出现：${removed}`);
  }
});

test('env-probe: 准确检出断链 venv（BROKEN_VENV_SYMLINK）与 Python >=3.14 风险', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-env-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const brokenVenv = path.join(tmp, 'whisper-venv');
  fs.mkdirSync(path.join(brokenVenv, 'bin'), { recursive: true });
  const linkPath = path.join(brokenVenv, 'bin', 'python');
  const nonexistentTarget = path.join(tmp, 'missing-intel-python3.11');
  if (process.platform !== 'win32') {
    fs.symlinkSync(nonexistentTarget, linkPath);
  }

  const fakeExec = (cmd, args) => {
    if (cmd === 'which' && args[0] === 'python3') return { ok: true, status: 0, stdout: '/opt/bin/python3', stderr: '' };
    if (cmd === '/opt/bin/python3' && args[0] === '--version') return { ok: true, status: 0, stdout: 'Python 3.15.0', stderr: '' };
    if (cmd === 'which' && args[0] === 'uv') return { ok: true, status: 0, stdout: '/opt/bin/uv', stderr: '' };
    if (cmd === '/opt/bin/uv' && args[0] === '--version') return { ok: true, status: 0, stdout: 'uv 0.13.1', stderr: '' };
    return { ok: false, status: 1, stdout: '', stderr: 'not found' };
  };

  const res = probeEnvironment({
    platform: 'darwin',
    arch: 'arm64',
    nodeVersion: 'v24.22.0',
    homeDir: tmp,
    cwd: tmp,
    env: {},
    execCmd: fakeExec,
    extraVenvs: [brokenVenv],
  });

  assert.equal(res.ok, true);
  assert.ok(res.warnings.some((w) => w.includes('PY_TOO_NEW_FOR_AUDIO_AI')), '应提示默认 Python >=3.14 不适配音频 AI 轮子');
  assert.ok(res.warnings.some((w) => w.includes('FFMPEG_MISSING')), '缺 ffmpeg 时应有告警');
  if (process.platform !== 'win32') {
    const probed = res.venvs.find((v) => v.dir === path.resolve(brokenVenv));
    assert.ok(probed, '应输出显式检查的 venv');
    assert.equal(probed.status, 'broken_symlink');
    assert.ok(res.warnings.some((w) => w.includes('BROKEN_VENV_SYMLINK')));
  }
});

test('env-probe: Windows 平台形态（where / UVR_CLI / winget 建议）跨平台探测正常', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-env-win-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeExec = (cmd, args) => {
    if (cmd === 'where' && args[0] === 'UVR_CLI') {
      return { ok: true, status: 0, stdout: 'C:\\Programs\\UVR6\\UVR_CLI.exe\r\n', stderr: '' };
    }
    if (cmd === 'where' && args[0] === 'python') {
      return { ok: true, status: 0, stdout: 'C:\\Python312\\python.exe\r\n', stderr: '' };
    }
    if (cmd === 'C:\\Python312\\python.exe' && args[0] === '--version') {
      return { ok: true, status: 0, stdout: 'Python 3.12.7', stderr: '' };
    }
    return { ok: false, status: 1, stdout: '', stderr: '' };
  };

  const res = probeEnvironment({
    platform: 'win32',
    arch: 'x64',
    nodeVersion: 'v22.23.3',
    homeDir: tmp,
    cwd: tmp,
    env: { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
    execCmd: fakeExec,
  });

  assert.equal(res.runtime.nodeOk, true);
  assert.equal(res.runtime.aiCompatiblePythonPresent, true);
  assert.equal(res.optionalAudioTools.uvr6External.available, true);
  assert.match(res.optionalAudioTools.uvr6External.platformNote, /Windows/);
  assert.ok(res.recommendations.some((r) => r.includes('winget install')));
});

test('env-probe: 非法参数返回退出码 2', () => {
  const proc = spawnSync(process.execPath, [SCRIPT, '--check-venv'], { encoding: 'utf8', windowsHide: true });
  assert.equal(proc.status, 2);
});
