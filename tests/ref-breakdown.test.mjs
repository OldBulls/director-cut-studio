import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  exportBreakdownMarkdown,
  initBreakdown,
  validateBreakdownData,
  validateBreakdownFile,
} from '../scripts/ref-breakdown.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ref-breakdown.mjs');

test('ref-breakdown: init -> validate -> export-md 完整正例闭环', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-brk-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const jsonFile = path.join(tmp, 'breakdown.json');
  const mdFile = path.join(tmp, 'breakdown.md');

  const initRes = initBreakdown({
    out: jsonFile,
    title: '60秒节奏参考样本',
    source: 'https://example.com/ref-01',
    duration: 45,
  });
  assert.equal(initRes.ok, true);

  const valRes = validateBreakdownFile({ file: jsonFile });
  assert.equal(valRes.ok, true, JSON.stringify(valRes.errors));
  assert.equal(valRes.stats.segmentCount, 1);

  const expRes = exportBreakdownMarkdown({ file: jsonFile, out: mdFile });
  assert.equal(expRes.ok, true);
  const mdText = fs.readFileSync(mdFile, 'utf8');
  assert.match(mdText, /60秒节奏参考样本/);
  assert.match(mdText, /不复用|仅借鉴节奏与结构/);
});

test('ref-breakdown: 拦截时间码倒挂、超总时长、照搬无改造、无授权原片复用', () => {
  const badDoc = {
    schemaVersion: 1,
    source: {
      title: '测试反例',
      origin_type: 'url',
      reference_locator: 'https://example.com/bad',
      duration_sec: 10,
    },
    rights: {
      media_reused: true,
      authorization_ref: '',
    },
    segments: [
      {
        id: 'B01',
        start_s: 5,
        end_s: 3,
        anchor_word: 'TODO',
        why_it_works: '太短',
        adapt_plan: '直接照抄原样复刻不做改动',
      },
      {
        id: 'B02',
        start_s: 6,
        end_s: 15,
        anchor_word: '实测对比',
        why_it_works: '节奏紧凑且镜头信息密度合理',
        adapt_plan: '改为本期原创数据和自有配色呈现',
      },
    ],
  };

  const res = validateBreakdownData(badDoc);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 1);
  const codes = new Set(res.errors.map((e) => e.code));
  assert.ok(codes.has('REF_MEDIA_REUSE_UNAUTHORIZED'));
  assert.ok(codes.has('TIME_ORDER_INVALID'));
  assert.ok(codes.has('MISSING_ANCHOR_WORD'));
  assert.ok(codes.has('WEAK_WHY_IT_WORKS'));
  assert.ok(codes.has('COPYCAT_ADAPT_FORBIDDEN'));
  assert.ok(codes.has('EXCEEDS_SOURCE_DURATION'));

  // 隐私路径与密钥污染必须拦截
  const leakyPath = ['/Us', 'ers/', 'realperson88/raw.mp4'].join('');
  const leakyDoc = {
    schemaVersion: 1,
    source: {
      title: '隐私路径测试',
      origin_type: 'local_file',
      reference_locator: leakyPath,
      duration_sec: 15,
    },
    rights: { media_reused: false, authorization_ref: '' },
    segments: [
      {
        id: 'B01',
        start_s: 0,
        end_s: 5,
        anchor_word: '核心对比',
        why_it_works: '前五秒抛出反差数字建立观看预期',
        adapt_plan: '改用本期真实业务指标与自有视觉主题重新制作',
      },
    ],
  };
  const leakyRes = validateBreakdownData(leakyDoc);
  assert.equal(leakyRes.ok, false);
  assert.ok(leakyRes.errors.some((e) => e.code === 'BOUNDARY_LEAK_DETECTED'));
});

test('ref-breakdown: media_reused=true 但具备显式授权凭据时放行，CLI 退出码正确', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dcs-brk-auth-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'auth.json');

  const okDoc = {
    schemaVersion: 1,
    source: {
      title: '自有历史素材授权样本',
      origin_type: 'local_file',
      reference_locator: 'archive/self-recorded-2026.mp4',
      duration_sec: 30,
    },
    rights: {
      media_reused: true,
      authorization_ref: 'AUTHOR-OWNED-RECORDING-2026-CC0',
    },
    segments: [
      {
        id: 'B01',
        start_s: 0,
        end_s: 8,
        anchor_word: '耗时对比',
        why_it_works: '对比镜头前 3 秒抛出明确问题与耗时指标',
        adapt_plan: '用本期新案例脚本与自有品牌皮肤重写全部文字与图表',
      },
    ],
  };
  fs.writeFileSync(file, JSON.stringify(okDoc, null, 2), 'utf8');

  const proc = spawnSync(process.execPath, [SCRIPT, 'validate', '--file', file, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(proc.status, 0, proc.stdout);
  assert.equal(JSON.parse(proc.stdout).ok, true);

  const badProc = spawnSync(process.execPath, [SCRIPT, 'validate', '--file', path.join(tmp, 'missing.json'), '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(badProc.status, 2);
});
