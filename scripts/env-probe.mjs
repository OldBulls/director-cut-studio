#!/usr/bin/env node
/**
 * director-cut-studio: 跨平台多媒体与音频环境只读探测脚本（零依赖，零网络，零写盘）
 *
 * 用法：
 *   node scripts/env-probe.mjs [--json] [--cwd <dir>] [--check-venv <dir>] [--help]
 *
 * 退出码：
 *   0 = 探测完成（缺失可选工具仍返回 0，通过字段与建议说明降级路径）
 *   2 = 参数非法
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { EXIT_BAD_INPUT, EXIT_OK, emitResult, parseCliArgs } from './lib/fs-safe.mjs';

const COMPANION_SKILLS = [
  'director-cut-studio',
  'kelip-edit',
  'video-shotcraft',
  'hyperframes',
  'remotion',
  'sound-effects',
  'sfxmint',
  'earshot',
  'watch',
  'yt-dlp-watch',
];

function defaultExecCmd(cmd, args = [], { timeout = 5000, env = process.env } = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    env,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? -1,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
    errorCode: res.error?.code || null,
  };
}

function parseSemver(raw) {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(raw || ''));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] || 0), raw: m[0] };
}

function locateBinary(name, { platform, execCmd, env }) {
  const finder = platform === 'win32' ? 'where' : 'which';
  const r = execCmd(finder, [name], { timeout: 3000, env });
  if (!r.ok || !r.stdout) return null;
  const firstLine = r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  return firstLine || null;
}

function probeCommandVersion(name, versionArgs, { platform, execCmd, env }) {
  const binPath = locateBinary(name, { platform, execCmd, env });
  if (!binPath) return { available: false, path: null, version: null };
  const r = execCmd(binPath, versionArgs, { timeout: 5000, env });
  const text = (r.stdout || r.stderr || '').split(/\r?\n/)[0] || '';
  return {
    available: r.ok,
    path: binPath,
    version: text || null,
    ...(r.ok ? {} : { issue: r.errorCode || `退出码 ${r.status}` }),
  };
}

function probeChrome({ platform, execCmd, env, fsMod }) {
  const envChrome = String(env?.CHROME_PATH || env?.PUPPETEER_EXECUTABLE_PATH || '').trim();
  const candidates = [];
  if (envChrome) candidates.push(envChrome);

  if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else if (platform === 'win32') {
    const pf = env?.ProgramFiles || 'C:\\Program Files';
    const pf86 = env?.['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = env?.LOCALAPPDATA || '';
    candidates.push(
      path.win32.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.win32.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(local ? [path.win32.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
      path.win32.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    );
  } else {
    for (const bin of ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      const found = locateBinary(bin, { platform, execCmd, env });
      if (found) candidates.push(found);
    }
  }

  for (const cand of candidates) {
    try {
      if (fsMod.existsSync(cand)) {
        return { available: true, path: cand };
      }
    } catch { /* ignore */ }
  }
  return { available: false, path: null };
}

function probeVenv(venvDir, { platform, execCmd, env, fsMod }) {
  const abs = path.resolve(venvDir);
  if (!fsMod.existsSync(abs)) {
    return { dir: abs, status: 'missing', pythonPath: null, pythonVersion: null, packages: {}, warnings: [] };
  }

  const pyNames = platform === 'win32'
    ? [path.join(abs, 'Scripts', 'python.exe')]
    : [path.join(abs, 'bin', 'python'), path.join(abs, 'bin', 'python3')];

  let foundEntry = null;
  let brokenSymlink = null;
  let permissionDenied = false;

  for (const cand of pyNames) {
    try {
      const lst = fsMod.lstatSync(cand);
      if (lst.isSymbolicLink()) {
        // 实查符号链接指向是否真实存在，防旧架构（如 Intel->ARM）断链陷阱
        if (!fsMod.existsSync(cand)) {
          let linkTarget = '';
          try {
            linkTarget = fsMod.readlinkSync(cand);
          } catch { /* ignore */ }
          brokenSymlink = { path: cand, target: linkTarget };
          continue;
        }
      }
      if (fsMod.existsSync(cand)) {
        foundEntry = cand;
        break;
      }
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        permissionDenied = true;
      }
      continue;
    }
  }

  if (!foundEntry && permissionDenied) {
    return {
      dir: abs,
      status: 'unreadable',
      pythonPath: null,
      pythonVersion: null,
      packages: {},
      warnings: [`当前进程无权限读取虚拟环境内部解释器：${abs}（请在正常终端复查）`],
    };
  }

  if (!foundEntry && brokenSymlink) {
    return {
      dir: abs,
      status: 'broken_symlink',
      pythonPath: brokenSymlink.path,
      brokenTarget: brokenSymlink.target,
      pythonVersion: null,
      packages: {},
      warnings: [
        `[BROKEN_VENV_SYMLINK] 虚拟环境解释器符号链接已失效：${brokenSymlink.path} -> ${brokenSymlink.target || '(未知目标)'}，需用本机 Python 3.11/3.12 重建该 venv`,
      ],
    };
  }

  if (!foundEntry) {
    return {
      dir: abs,
      status: 'incomplete',
      pythonPath: null,
      pythonVersion: null,
      packages: {},
      warnings: [`虚拟环境目录存在但缺少可执行 Python 解释器：${abs}`],
    };
  }

  const verRes = execCmd(foundEntry, ['--version'], { timeout: 4000, env });
  if (!verRes.ok) {
    return {
      dir: abs,
      status: 'unusable',
      pythonPath: foundEntry,
      pythonVersion: null,
      packages: {},
      warnings: [`虚拟环境 Python 无法执行（${verRes.errorCode || verRes.status}）：${foundEntry}`],
    };
  }
  const pyVer = parseSemver(verRes.stdout || verRes.stderr)?.raw || (verRes.stdout || verRes.stderr);

  // 探测轻量模块导入状态（不加载权重）
  const modCheck = execCmd(
    foundEntry,
    [
      '-c',
      'import importlib.util, json; mods=["faster_whisper","whisperx","audio_separator","demucs","torch","numpy"]; print(json.dumps({m: bool(importlib.util.find_spec(m)) for m in mods}))',
    ],
    { timeout: 6000, env }
  );
  let packages = {};
  if (modCheck.ok && modCheck.stdout) {
    try {
      packages = JSON.parse(modCheck.stdout);
    } catch {
      packages = {};
    }
  }

  return {
    dir: abs,
    status: 'healthy',
    pythonPath: foundEntry,
    pythonVersion: pyVer,
    packages,
    warnings: [],
  };
}

function probeVideoSkills({ cwd, homeDir, fsMod }) {
  const searchRoots = [
    { scope: 'project', dir: path.join(cwd, '.agents', 'skills') },
    { scope: 'global', dir: path.join(homeDir, '.agents', 'skills') },
  ];
  const installed = {};
  for (const name of COMPANION_SKILLS) {
    installed[name] = { available: false, scope: null, path: null };
    for (const root of searchRoots) {
      const md = path.join(root.dir, name, 'SKILL.md');
      try {
        if (fsMod.existsSync(md)) {
          installed[name] = { available: true, scope: root.scope, path: md };
          break;
        }
      } catch { /* ignore */ }
    }
  }
  return installed;
}

export function probeEnvironment({
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
  homeDir = os.homedir(),
  cwd = process.cwd(),
  env = process.env,
  fsMod = fs,
  execCmd = defaultExecCmd,
  extraVenvs = [],
} = {}) {
  const warnings = [];
  const recommendations = [];

  const nodeVer = parseSemver(nodeVersion);
  const nodeOk = Boolean(nodeVer && (nodeVer.major > 22 || (nodeVer.major === 22 && nodeVer.minor >= 19)));
  if (!nodeOk) {
    warnings.push(`[NODE_VERSION_LOW] 当前 Node ${nodeVersion} 低于 22.19，请升级本机 Node.js`);
  }

  // Python 多版本与 uv 探测
  const pythonCandidates = platform === 'win32'
    ? [['py', ['-3', '--version']], ['python', ['--version']], ['python3', ['--version']]]
    : [['python3', ['--version']], ['python3.12', ['--version']], ['python3.11', ['--version']], ['python3.13', ['--version']], ['python', ['--version']]];

  const pythonBins = {};
  let defaultPy = null;
  let hasAiCompatiblePy = false;

  for (const [cmd, args] of pythonCandidates) {
    const info = probeCommandVersion(cmd, args, { platform, execCmd, env });
    if (info.available) {
      const parsed = parseSemver(info.version);
      pythonBins[cmd] = { ...info, parsed };
      if (!defaultPy) defaultPy = { cmd, ...info, parsed };
      if (parsed && parsed.major === 3 && parsed.minor >= 10 && parsed.minor <= 13) {
        hasAiCompatiblePy = true;
      }
    }
  }
  const uvInfo = probeCommandVersion('uv', ['--version'], { platform, execCmd, env });

  if (defaultPy?.parsed && (defaultPy.parsed.major > 3 || (defaultPy.parsed.major === 3 && defaultPy.parsed.minor >= 14))) {
    warnings.push(
      `[PY_TOO_NEW_FOR_AUDIO_AI] 默认 ${defaultPy.cmd} 为 ${defaultPy.parsed.raw}（>=3.14），多数语音/分轨原生依赖（PyTorch/WhisperX/ONNX）尚缺预编译轮子；` +
      (hasAiCompatiblePy || uvInfo.available
        ? '请通过 python3.11/3.12 或 uv 隔离建虚拟环境，切勿直接 pip install 到默认 Python'
        : '如需本地 ASR/人声分离，请先安装 uv 或 Python 3.11–3.12')
    );
  }

  // 常见本地音频 venv + 用户显式 --check-venv 探测
  const defaultVenvPaths = [
    path.join(homeDir, '.local', 'share', 'whisper-venv'),
    path.join(homeDir, '.local', 'share', 'cosyvoice', '.venv'),
  ];
  const venvTargets = [...new Set([...defaultVenvPaths, ...extraVenvs].map((p) => path.resolve(p)))];
  const venvs = [];
  for (const vdir of venvTargets) {
    const res = probeVenv(vdir, { platform, execCmd, env, fsMod });
    if (res.status !== 'missing' || extraVenvs.some((x) => path.resolve(x) === vdir)) {
      venvs.push(res);
      warnings.push(...res.warnings);
    }
  }

  // 基础多媒体工具探测
  const ffmpeg = probeCommandVersion('ffmpeg', ['-version'], { platform, execCmd, env });
  const ffprobe = probeCommandVersion('ffprobe', ['-version'], { platform, execCmd, env });
  const ytDlp = probeCommandVersion('yt-dlp', ['--version'], { platform, execCmd, env });
  const chrome = probeChrome({ platform, execCmd, env, fsMod });

  if (!ffmpeg.available) {
    warnings.push('[FFMPEG_MISSING] 未检测到 ffmpeg：项目状态、拆解校验与组件门禁仍可离线运行，但抽帧拼图（sheet）与音视频合成需要 ffmpeg');
    recommendations.push(
      platform === 'win32'
        ? '安装 FFmpeg：winget install -e --id Gyan.FFmpeg'
        : platform === 'darwin'
          ? '安装 FFmpeg：brew install ffmpeg'
          : '安装 FFmpeg：使用系统包管理器安装 ffmpeg'
    );
  }

  // 衔接的视频技能
  const videoSkills = probeVideoSkills({ cwd, homeDir, fsMod });

  // 可选音频/分轨/ASR 工具（均不强制要求）
  const healthyVenvPkg = (pkg) => venvs.find((v) => v.status === 'healthy' && v.packages?.[pkg]);

  const uvrBinName = platform === 'win32' ? 'UVR_CLI' : 'uvr6-cli';
  const uvrPath = locateBinary(uvrBinName, { platform, execCmd, env }) || locateBinary('UVR_CLI', { platform, execCmd, env });
  const audioSepPath = locateBinary('audio-separator', { platform, execCmd, env });
  const demucsPath = locateBinary('demucs', { platform, execCmd, env });
  const whisperxPath = locateBinary('whisperx', { platform, execCmd, env });

  const optionalAudioTools = {
    audioSeparator: {
      available: Boolean(audioSepPath || healthyVenvPkg('audio_separator')),
      path: audioSepPath || healthyVenvPkg('audio_separator')?.pythonPath || null,
      licenseNote: 'MIT（纯命令行轻量人声分离，模型各自独立许可）',
      platformNote: '支持 macOS Apple Silicon MPS/CoreML 与 Windows/Linux',
    },
    demucs: {
      available: Boolean(demucsPath || healthyVenvPkg('demucs')),
      path: demucsPath || healthyVenvPkg('demucs')?.pythonPath || null,
      licenseNote: 'MIT（经典 4 轨分离）',
      platformNote: '支持 macOS MPS 与 CUDA/CPU',
    },
    uvr6External: {
      available: Boolean(uvrPath),
      path: uvrPath,
      licenseNote: '自研代码 MIT；名称与 Logo 禁借用；核心依赖含 GPL-3.0 matchering，社区模型含大量未声明/CC BY-NC 禁商权重，使用前须逐一核对模型许可',
      platformNote: platform === 'win32'
        ? 'Windows 可选官方安装包（UVR_CLI.exe）'
        : '官方目前无 macOS/Linux 安装包，仅可源码建 Python 3.11/3.12 独立 venv；轻量需求优先 audio-separator 或 ffmpeg',
    },
    fasterWhisper: {
      available: Boolean(healthyVenvPkg('faster_whisper')),
      path: healthyVenvPkg('faster_whisper')?.pythonPath || null,
      licenseNote: 'MIT',
      platformNote: platform === 'darwin' ? 'Apple Silicon 上 CTranslate2 走 CPU int8（无 MPS 加速）' : '支持 CUDA / CPU',
    },
    whisperx: {
      available: Boolean(whisperxPath || healthyVenvPkg('whisperx')),
      path: whisperxPath || healthyVenvPkg('whisperx')?.pythonPath || null,
      licenseNote: 'BSD-4-Clause / 依赖模型各自许可',
      platformNote: '建议 Python 3.10–3.12/3.13 独立 venv；Apple Silicon 仅 CPU int8',
    },
  };

  recommendations.push(
    '音频策略默认：干净 TTS 配音或安静室内录音无需先做人声分离；仅在含背景音乐/明显环境噪音时按需启用分离工具或 ffmpeg 滤波。',
    '渲染底座：轻量 HTML/CSS 口播优先 hyperframes（Apache-2.0）；复杂 React/3D 长片可选 remotion（注意 >3 人营利组织商用需购官方授权）。'
  );

  const flywheelReadiness = {
    L0_local_file: Boolean(nodeOk && ffmpeg.available && ffprobe.available),
    L0_public_url: Boolean(nodeOk && ffmpeg.available && ffprobe.available && ytDlp.available),
    L1_optional: {
      whisperx: optionalAudioTools.whisperx.available,
      watch: Boolean(videoSkills.watch?.available),
      earshot: Boolean(videoSkills.earshot?.available),
      librosa: Boolean(healthyVenvPkg('librosa')),
    },
  };

  return {
    ok: true,
    readOnly: true,
    checkedAt: new Date().toISOString(),
    runtime: {
      platform,
      arch,
      nodeVersion,
      nodeOk,
      defaultPython: defaultPy ? { cmd: defaultPy.cmd, path: defaultPy.path, version: defaultPy.parsed?.raw || defaultPy.version } : null,
      pythonCandidates: pythonBins,
      aiCompatiblePythonPresent: hasAiCompatiblePy,
      uv: uvInfo,
    },
    mediaTools: {
      ffmpeg,
      ffprobe,
      ytDlp,
      chrome,
    },
    flywheelReadiness,
    venvs,
    videoSkills,
    optionalAudioTools,
    warnings,
    recommendations,
  };
}

function formatHumanReport(res) {
  const lines = [];
  lines.push(`=== director-cut-studio 环境只读探测 ===`);
  lines.push(`系统：${res.runtime.platform} (${res.runtime.arch}) | Node：${res.runtime.nodeVersion}（${res.runtime.nodeOk ? '满足 >=22.19' : '版本偏低'}）`);
  const pyText = res.runtime.defaultPython
    ? `${res.runtime.defaultPython.cmd} ${res.runtime.defaultPython.version} (${res.runtime.defaultPython.path})`
    : '未检测到';
  lines.push(`Python：${pyText} | uv：${res.runtime.uv.available ? res.runtime.uv.version : '未安装'}`);
  lines.push(
    `基础媒体工具：ffmpeg=${res.mediaTools.ffmpeg.available ? '可用' : '缺失'} | ffprobe=${res.mediaTools.ffprobe.available ? '可用' : '缺失'} | yt-dlp=${res.mediaTools.ytDlp.available ? '可用' : '缺失'} | Chrome=${res.mediaTools.chrome.available ? '可用' : '未找到'}`
  );
  const availSkills = Object.entries(res.videoSkills)
    .filter(([, v]) => v.available)
    .map(([k]) => k);
  lines.push(`已装衔接视频 Skill（${availSkills.length}）：${availSkills.length ? availSkills.join('、') : '无（不影响本技能离线门禁）'}`);
  if (res.venvs.length > 0) {
    lines.push('本地虚拟环境检查：');
    for (const v of res.venvs) {
      lines.push(`  - ${v.dir}：${v.status}${v.pythonVersion ? ` (Python ${v.pythonVersion})` : ''}`);
    }
  }
  if (res.warnings.length > 0) {
    lines.push('告警：');
    for (const w of res.warnings) lines.push(`  ! ${w}`);
  }
  lines.push('建议：');
  for (const r of res.recommendations) lines.push(`  · ${r}`);
  return lines.join('\n');
}

function printHelp() {
  console.log(
    [
      '用法：node scripts/env-probe.mjs [--json] [--cwd <目录>] [--check-venv <目录>] [--help]',
      '',
      '说明：100% 只读探测本机 Node/Python/FFmpeg/Chrome/yt-dlp/视频技能/音频工具与虚拟环境健康状态；不联网、不装包、不写盘。',
    ].join('\n')
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { flags, multi } = parseCliArgs(process.argv.slice(2));
    if (flags.help) {
      printHelp();
      process.exit(EXIT_OK);
    }
    const result = probeEnvironment({
      cwd: flags.cwd ? path.resolve(flags.cwd) : process.cwd(),
      extraVenvs: multi['check-venv'] || [],
    });
    emitResult(result, { asJson: Boolean(flags.json), formatHuman: formatHumanReport });
    process.exit(EXIT_OK);
  } catch (err) {
    const payload = { ok: false, code: err.code || 'BAD_INPUT', error: err.message };
    emitResult(payload, { asJson: process.argv.includes('--json') });
    process.exit(EXIT_BAD_INPUT);
  }
}
