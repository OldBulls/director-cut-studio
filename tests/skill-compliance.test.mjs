import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanTextForBoundaryLeaks } from '../scripts/lib/fs-safe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ALLOWED_EXTS = new Set([
  '.md', '.txt', '.js', '.mjs', '.cjs', '.ts', '.py', '.sh', '.ps1', '.json', '.yml', '.yaml', '.toml',
]);
const ALLOWED_EXTENSIONLESS = new Set(['LICENSE', 'NOTICE', 'README', 'CHANGELOG', '.gitignore', '.gitkeep', '.gitattributes']);

// 动态拼装禁扫模式，防止本测试文件自身包含被扫描器命中的字面量
const FORBIDDEN_PATTERNS = [
  { id: 'net-call-1', regex: new RegExp('\\b' + ['fet', 'ch'].join('') + '\\s*\\(', 'i') },
  { id: 'net-call-2', regex: new RegExp('\\bhttps?\\.' + ['ge', 't'].join('') + '\\b', 'i') },
  { id: 'net-call-3', regex: new RegExp('\\b' + ['url', 'lib'].join('') + '(?:\\.request)?\\b', 'i') },
  { id: 'net-call-4', regex: new RegExp('\\b' + ['req', 'uests'].join('') + '\\.(?:get|post|put|request)\\b', 'i') },
  { id: 'dyn-exec-1', regex: new RegExp('\\b' + ['ev', 'al'].join('') + '\\s*\\(') },
  { id: 'dyn-exec-2', regex: new RegExp('\\bnew\\s+' + ['Func', 'tion'].join('') + '\\s*\\(') },
  { id: 'blocked-file-1', regex: new RegExp(['sta', 'te\\.json'].join(''), 'i') },
  { id: 'blocked-file-2', regex: new RegExp(['sec', 'rets\\.json'].join(''), 'i') },
  { id: 'blocked-env-1', regex: new RegExp(['DSH', '_HOME'].join(''), 'i') },
  { id: 'blocked-dir-1', regex: new RegExp(['\\.', 'dsh/'].join(''), 'i') },
  { id: 'blocked-dir-2', regex: new RegExp(['\\.', 'ds-bot/'].join(''), 'i') },
  { id: 'private-user-1', regex: new RegExp(['zai', 'huilou'].join(''), 'i') },
  { id: 'private-brand-1', regex: new RegExp('(?<![A-Za-z])' + ['XP', 'AN'].join('') + '(?![A-Za-z])', 'i') },
];

function walkAllFiles(rootDir) {
  const files = [];
  const symlinks = [];
  const forbiddenDirs = [];

  function walk(cur) {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === '.DS_Store') continue;
      if (ent.name === 'node_modules') {
        forbiddenDirs.push(path.relative(rootDir, path.join(cur, ent.name)));
        continue;
      }
      const full = path.join(cur, ent.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (ent.isSymbolicLink()) {
        symlinks.push(rel);
        continue;
      }
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        files.push({ full, rel, name: ent.name });
      }
    }
  }
  walk(rootDir);
  return { files, symlinks, forbiddenDirs };
}

test('skill-compliance: 全目录严格符合白名单扩展名、零二进制、零软链、零 node_modules 与零违禁模式', () => {
  const { files, symlinks, forbiddenDirs } = walkAllFiles(ROOT);
  assert.deepEqual(symlinks, [], `禁止存在符号链接：${symlinks.join(', ')}`);
  assert.deepEqual(forbiddenDirs, [], `禁止存在 node_modules：${forbiddenDirs.join(', ')}`);
  assert.ok(files.length >= 12, '技能目录文件数异常偏少');

  const violations = [];
  for (const f of files) {
    const ext = path.extname(f.name).toLowerCase();
    const extOk = ext ? ALLOWED_EXTS.has(ext) : ALLOWED_EXTENSIONLESS.has(f.name);
    if (!extOk) {
      violations.push({ file: f.rel, rule: 'disallowed-extension', detail: `扩展名不在白名单内：${f.name}` });
      continue;
    }
    const buf = fs.readFileSync(f.full);
    if (buf.includes(0)) {
      violations.push({ file: f.rel, rule: 'binary-file-disallowed', detail: '检测到 NUL 字节（疑似二进制文件）' });
      continue;
    }
    const text = buf.toString('utf8');
    for (const pat of FORBIDDEN_PATTERNS) {
      if (pat.regex.test(text)) {
        violations.push({ file: f.rel, rule: pat.id, detail: `命中禁用模式 ${pat.id}` });
      }
    }
    const leakFindings = scanTextForBoundaryLeaks(text, f.rel);
    violations.push(...leakFindings);
  }

  assert.deepEqual(violations, [], `合规自检发现违规项：\n${JSON.stringify(violations, null, 2)}`);
});

test('skill-compliance: LICENSE、README、THIRD_PARTY_NOTICES 与三份 schemas 模板齐全有效', () => {
  const lic = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
  assert.match(lic, /MIT License/);
  assert.match(lic, /Copyright \(c\) 2026 OldBulls/);

  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /node --test tests\/\*\.test\.mjs/);

  const notices = fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  for (const name of ['Hypit', 'FredTalk', 'OrenCut', 'Ultimate Vocal Remover']) {
    assert.ok(notices.includes(name), `THIRD_PARTY_NOTICES.md 缺少 ${name} 边界说明`);
  }

  for (const name of ['project-state.template.json', 'breakdown.template.json', 'storyboard-manifest.template.json']) {
    const full = path.join(ROOT, 'schemas', name);
    assert.ok(fs.existsSync(full), `缺少模板：schemas/${name}`);
    const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
    assert.equal(parsed.schemaVersion, 1);
  }

  // 独立 Draft 2020-12 *.schema.json 校验段（不影响既有 3 份 *.template.json 校验）
  const schemaDir = path.join(ROOT, 'schemas');
  const schemaFiles = fs.readdirSync(schemaDir).filter((f) => f.endsWith('.schema.json')).sort();
  assert.ok(schemaFiles.includes('bilingual-captions-v1.schema.json'), '缺少 schemas/bilingual-captions-v1.schema.json');
  assert.ok(schemaFiles.includes('video-qc-report.schema.json'), '缺少 schemas/video-qc-report.schema.json');
  const strictClosedSchemas = new Set([
    'video-qc-report.schema.json',
    'draft-manifest.schema.json',
    'bilingual-captions-v1.schema.json',
  ]);
  for (const name of schemaFiles) {
    const full = path.join(schemaDir, name);
    const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
    assert.equal(parsed.$schema, 'https://json-schema.org/draft/2020-12/schema', `schemas/${name} 必须声明 Draft 2020-12 $schema`);
    assert.equal(parsed.type, 'object', `schemas/${name} 顶层 type 必须为 object`);
    if (strictClosedSchemas.has(name)) {
      assert.equal(parsed.additionalProperties, false, `schemas/${name} 顶层必须设置 additionalProperties: false`);
    }
    if (name === 'bilingual-captions-v1.schema.json') {
      const checkNestedClosed = (node, p) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'object') {
          assert.equal(node.additionalProperties, false, `${name} ${p} 必须设置 additionalProperties: false`);
        }
        if (node.properties && typeof node.properties === 'object') {
          for (const [k, v] of Object.entries(node.properties)) checkNestedClosed(v, `${p}.properties.${k}`);
        }
        if (node.items && typeof node.items === 'object') checkNestedClosed(node.items, `${p}.items`);
        for (const key of ['oneOf', 'anyOf', 'allOf']) {
          if (Array.isArray(node[key])) node[key].forEach((sub, idx) => checkNestedClosed(sub, `${p}.${key}[${idx}]`));
        }
      };
      checkNestedClosed(parsed, '$');
    }
  }
});

test('skill-compliance: 如 SKILL.md / references / assets 已落盘，同步校验行数上限与 JSON 合法性', () => {
  const skillMd = path.join(ROOT, 'SKILL.md');
  if (fs.existsSync(skillMd)) {
    const text = fs.readFileSync(skillMd, 'utf8');
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/).length;
    assert.ok(lines <= 160, `SKILL.md 超出 160 行上限（当前 ${lines} 行）`);
    assert.match(text, /^---\r?\n[\s\S]*?\bname:\s*director-cut-studio\b[\s\S]*?\bdescription:/);
  }

  const refDir = path.join(ROOT, 'references');
  if (fs.existsSync(refDir)) {
    for (const ent of fs.readdirSync(refDir)) {
      if (!ent.endsWith('.md')) continue;
      const lines = fs.readFileSync(path.join(refDir, ent), 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;
      assert.ok(lines <= 150, `references/${ent} 超出 150 行上限（当前 ${lines} 行）`);
    }
  }

  const assetsDir = path.join(ROOT, 'assets');
  if (fs.existsSync(assetsDir)) {
    const walkJson = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) walkJson(full);
        else if (ent.name.endsWith('.json')) {
          assert.doesNotThrow(() => JSON.parse(fs.readFileSync(full, 'utf8')), `JSON 损坏：${full}`);
        } else if (ent.name.endsWith('.md')) {
          const lines = fs.readFileSync(full, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/).length;
          assert.ok(lines <= 150, `assets Markdown 超出 150 行上限：${full} (${lines} 行)`);
        }
      }
    };
    walkJson(assetsDir);
  }
});

test('skill-compliance: 参考分册数量（01–10）与 README / SKILL 导航索引一致且无已移除技能残留', () => {
  const refDir = path.join(ROOT, 'references');
  assert.ok(fs.existsSync(refDir), '缺少 references/ 目录');
  const refFiles = fs.readdirSync(refDir).filter((ent) => ent.endsWith('.md')).sort();
  assert.equal(refFiles.length, 10, `references/ 下应恰好有 10 篇 .md 分册（当前 ${refFiles.length} 篇）`);
  assert.deepEqual(
    refFiles.map((f) => f.slice(0, 2)),
    ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10'],
    `references/ 分册编号应连续覆盖 01–10：${refFiles.join(', ')}`,
  );

  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const skill = fs.readFileSync(path.join(ROOT, 'SKILL.md'), 'utf8');

  assert.match(readme, /01[–-]10/, 'README.md 应写明 references 范围为 01–10');
  for (const refFile of refFiles) {
    assert.ok(
      skill.includes(`references/${refFile}`),
      `SKILL.md 导航索引未引用 references/${refFile}`,
    );
  }

  const removedSkills = [
    ['dbs-', 'script-flow'].join(''),
    ['video-render-', 'audio-qa'].join(''),
  ];
  for (const name of removedSkills) {
    assert.ok(!readme.includes(name), `README.md 不应再出现已移除技能 ${name}`);
    assert.ok(!skill.includes(name), `SKILL.md 不应再出现已移除技能 ${name}`);
  }
});

test('skill-compliance: 原创声明与许可证一致性（禁绝对原创宣称、写明 MIT 与自行编写/自编、无第三方许可文件）', () => {
  const { files } = walkAllFiles(ROOT);

  const rootLicensePath = path.join(ROOT, 'LICENSE');
  assert.ok(fs.existsSync(rootLicensePath), '根目录必须存在 LICENSE');
  const rootLicense = fs.readFileSync(rootLicensePath, 'utf8');
  assert.match(rootLicense, /\bMIT License\b/);
  assert.doesNotMatch(rootLicense, /Apache License/i);

  const extraLicenseFiles = files
    .map((f) => f.rel)
    .filter((rel) => rel !== 'LICENSE' && /(?:^|\/)(?:LICENSE|COPYING|APACHE)(?:[._-].*)?$/i.test(rel));
  assert.deepEqual(extraLicenseFiles, [], `技能包内不得新增 Apache 等第三方许可文件：${extraLicenseFiles.join(', ')}`);

  const absoluteOriginalPatterns = [
    { id: 'abs-100pct-original', regex: new RegExp('100%\\s*' + ['原', '创'].join('')) },
    { id: 'abs-pure-original', regex: new RegExp(['纯', '原创'].join('')) },
    { id: 'abs-pure-mit-original', regex: new RegExp(['纯', '\\s*MIT\\s*', '原创'].join(''), 'i') },
    { id: 'abs-cleanroom-original', regex: new RegExp(['洁净室', '原创'].join('')) },
  ];

  // 自检模式精度：不误伤正常业务百分比表述
  for (const sample of ['100% 单行字幕零孤字', '100% 覆盖']) {
    for (const pat of absoluteOriginalPatterns) {
      assert.doesNotMatch(sample, pat.regex, `禁扫模式 ${pat.id} 不应误伤 "${sample}"`);
    }
  }

  const claimHits = [];
  for (const f of files) {
    const text = fs.readFileSync(f.full, 'utf8');
    for (const pat of absoluteOriginalPatterns) {
      if (pat.regex.test(text)) {
        claimHits.push({ file: f.rel, rule: pat.id });
      }
    }
  }
  assert.deepEqual(claimHits, [], `全包不得出现绝对原创宣称：\n${JSON.stringify(claimHits, null, 2)}`);

  const requiredAuthorshipDocs = [
    'README.md',
    'THIRD_PARTY_NOTICES.md',
    'references/05-optional-upstream-tools.md',
    'references/07-choreography-and-aesthetics.md',
  ];
  for (const rel of requiredAuthorshipDocs) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(content, /\bMIT\b/, `${rel} 应出现 MIT 许可表述`);
    assert.match(content, /(?:自行编写|自编)/, `${rel} 应出现“自行编写/自编”准确表述`);
  }
});

test('skill-compliance: references/07 洁净室防回退（禁止回退到已点名上游分类与术语表达）', () => {
  const ref07Path = path.join(ROOT, 'references', '07-choreography-and-aesthetics.md');
  const ref07 = fs.readFileSync(ref07Path, 'utf8');

  const bannedUpstreamExpressions = [
    { id: 'video-shotcraft', regex: new RegExp(['video-', 'shotcraft'].join(''), 'i') },
    { id: 'ten-categories', regex: new RegExp(['十大', '类'].join('')) },
    { id: 'rqsp-axis', regex: new RegExp('R\\s*/\\s*Q\\s*/\\s*S\\s*/(?:\\s*C\\s*/)?\\s*P') },
    { id: 'layout-css-zoom', regex: new RegExp(['布局级', '\\s*`?CSS\\s*zoom'].join(''), 'i') },
    { id: 'dual-sample-alt', regex: new RegExp(['双样本', '交替'].join('')) },
    { id: 'volume-ladder', regex: new RegExp(['音量阶梯', '递减'].join('')) },
  ];

  for (const item of bannedUpstreamExpressions) {
    assert.doesNotMatch(ref07, item.regex, `references/07 不得出现上游表达（${item.id}）`);
  }
});
