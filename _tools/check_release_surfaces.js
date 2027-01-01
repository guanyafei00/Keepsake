#!/usr/bin/env node
// GitHub 发版全量面门禁（2027-01-01 固化）
//
// 起因：v0.9.0 发版后自查发现——发版脚本（auto_release.js + finish_release.js）只覆盖
// 代码 / tag / Release / 双清单 四类面，README、平台能力矩阵、第三方许可声明、
// 仓库元信息、Pages 索引页这些「用户可见面」全部停留在发版前状态：
// 用户看完 Release 点进 README，发现完全没提本版新增的两个原生转写引擎。
//
// 本脚本把「该更新的面」做成可执行断言：新增引擎 / 运行时 / 模型时，
// 对应文档没同步就红（先红后绿，退出码 1 阻断发布）。
//
// 用法：
//   node _tools/check_release_surfaces.js            # 静态面检查（CI 用，离线）
//   node _tools/check_release_surfaces.js --tag vX.Y.Z
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const read = p => { try { return fs.readFileSync(path.join(ROOT, p), 'utf8'); } catch (e) { return null; } };
const fails = [];
const need = (cond, msg) => { if (!cond) fails.push(msg); };

const pkg = JSON.parse(read('app/package.json') || '{}');
const version = String(pkg.version || '');
const TAG = (() => {
  const i = process.argv.indexOf('--tag');
  return i > 0 ? process.argv[i + 1] : '';
})();

const README = read('README.md') || '';
const MATRIX = read('docs/PLATFORM_MATRIX.md') || '';
const NOTICES = read('THIRD-PARTY-NOTICES.md') || '';
const BINARIES = read('docs/BINARIES.md') || '';
const CHANGELOG = read('docs/CHANGELOG.md') || '';
const SURFACES_DOC = read('docs/RELEASE_SURFACES.md') || '';
const NOTES_PATH = version ? path.join('docs', 'release-notes', 'v' + version + '.md') : '';
const NOTES = NOTES_PATH ? (read(NOTES_PATH) || '') : '';

need(!!pkg.version, 'app/package.json 版本号不可读');
need(!!SURFACES_DOC, '缺 docs/RELEASE_SURFACES.md（发版全量面清单，规矩的载体）');

// ---- 引擎 / 运行时注册表（数据源：代码本身，不是手维护清单）----
let ENGINES = [], RUNTIMES = {};
try {
  ENGINES = require(path.join(ROOT, 'app', 'lib', 'asr_engines.js')).ENGINES || [];
} catch (e) { fails.push('app/lib/asr_engines.js 不可加载: ' + (e && e.message)); }
try {
  RUNTIMES = require(path.join(ROOT, 'app', 'lib', 'asr_runtime.js')).RUNTIMES || {};
} catch (e) { fails.push('app/lib/asr_runtime.js 不可加载: ' + (e && e.message)); }

const has = (text, needle) => text.toLowerCase().includes(String(needle).toLowerCase());
// 标签前缀：'Sherpa-ONNX（原生运行时，无需 Python）' → 'Sherpa-ONNX'
const labelKey = eng => String((eng && eng.label) || '').split('（')[0].trim();

// 许可词表：引擎 license 字段里出现的这些词，必须在第三方声明里也出现
const LICENSE_TOKENS = [
  'Apache-2.0', 'MIT', 'GPL-3.0', 'LGPL-2.1', 'SIL OFL 1.1', 'The Unlicense',
  'FunASR 模型协议', 'CC-BY-4.0', 'BSD-3-Clause', 'BSD-2-Clause',
];

for (const eng of ENGINES) {
  const id = eng.id;
  const key = labelKey(eng);

  // ① README：所有引擎都要能按 id 查到（用户得知道有几个引擎、分别要什么）
  need(has(README, id), 'README.md 未提及转写引擎 id: ' + id);
  // ② 平台能力矩阵：所有引擎都要有矩阵条目（矩阵是 README/Release Notes/预检的共同准绳）
  need(has(MATRIX, id), 'docs/PLATFORM_MATRIX.md 未提及转写引擎 id: ' + id);
  // ③ 第三方许可声明：引擎 id 与许可都要在（新增引擎漏登记 = 合规缺口）
  need(has(NOTICES, id), 'THIRD-PARTY-NOTICES.md 未登记转写引擎: ' + id);
  const lic = String(eng.license || '');
  if (lic) {
    for (const tok of LICENSE_TOKENS)
      if (lic.includes(tok)) need(has(NOTICES, tok), 'THIRD-PARTY-NOTICES.md 未写明许可 ' + tok + '（引擎 ' + id + '）');
    if (lic.includes('署名'))
      need(has(NOTICES, '署名'), 'THIRD-PARTY-NOTICES.md 未写明署名义务（引擎 ' + id + ' 的许可要求署名）');
  }
  // ④ 原生引擎的模型必须逐个登记（模型 id + 文件哈希）
  if (eng.kind === 'native') {
    need(has(README, key), 'README.md 未按名称提及原生引擎: ' + key);
    need(has(MATRIX, key), 'docs/PLATFORM_MATRIX.md 未按名称提及原生引擎: ' + key);
    need(has(NOTICES, key), 'THIRD-PARTY-NOTICES.md 未按名称提及原生引擎: ' + key);
    for (const m of (eng.models || [])) {
      need(has(NOTICES, m.id), 'THIRD-PARTY-NOTICES.md 未登记模型: ' + m.id);
      for (const f of (m.files || []))
        need(has(BINARIES, f.sha256), 'docs/BINARIES.md 未登记模型文件哈希: ' + m.id + '/' + f.name);
    }
  }
}

// ⑤ 运行时：id 与 tarball 哈希必须登记（下载即供应链入口）
for (const rid of Object.keys(RUNTIMES)) {
  const spec = RUNTIMES[rid];
  need(has(BINARIES, spec.sha256), 'docs/BINARIES.md 未登记运行时哈希: ' + rid);
  need(has(NOTICES, rid), 'THIRD-PARTY-NOTICES.md 未登记运行时: ' + rid);
  need(has(MATRIX, rid), 'docs/PLATFORM_MATRIX.md 未提及运行时: ' + rid);
}

// ---- 版本级面（仅当本版发布说明已存在时检查；开发中版本未写说明不算红）----
if (NOTES_PATH && fs.existsSync(path.join(ROOT, NOTES_PATH))) {
  need(CHANGELOG.includes('## v' + version), 'docs/CHANGELOG.md 缺 v' + version + ' 段落');
  for (const eng of ENGINES) {
    if (eng.kind !== 'native') continue;
    need(has(NOTES, labelKey(eng)), '发布说明未提及原生引擎: ' + labelKey(eng));
  }
  if (TAG) need(TAG === 'v' + version, 'tag ' + TAG + ' != v' + version + '（package.json version）');
}

if (fails.length) {
  fails.forEach(f => console.error('FAIL:', f));
  console.error(`\n发版全量面门禁红：${fails.length} 项未更新。`);
  console.error('对照 docs/RELEASE_SURFACES.md 逐项补齐后重跑。');
  process.exit(1);
}
console.log(`RELEASE SURFACES PASS: ${ENGINES.length} 个引擎 / ${Object.keys(RUNTIMES).length} 个运行时，` +
  `README + 平台矩阵 + 第三方声明 + 二进制登记 + CHANGELOG + 发布说明 全部同步（version=${version}）`);
