#!/usr/bin/env node
// 2.2/2.4/4.4 工作流门禁：Actions pin SHA、Node 统一、npm ci、release 前置 test、单 publish、
// mac 引擎版本锁定（gallery-dl/Miniforge/Python/PyInstaller/pip 不许漂移）。
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const wfDir = path.join(ROOT, '.github/workflows');
const fails = [];
const NODE_VERSION = '22';

for (const f of fs.readdirSync(wfDir).filter(f => /\.ya?ml$/.test(f))) {
  const src = fs.readFileSync(path.join(wfDir, f), 'utf8').split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  for (const m of src.matchAll(/uses:\s*([^\s#]+)/g)) {
    if (!m[1].startsWith('./') && !/@[0-9a-f]{40}$/.test(m[1])) fails.push(`${f}: action 未 pin commit SHA: ${m[1]}`);
  }
  for (const m of src.matchAll(/node-version:\s*'?([\d.]+)'?/g)) {
    if (m[1] !== NODE_VERSION) fails.push(`${f}: Node 版本 ${m[1]} != 统一 ${NODE_VERSION}`);
  }
  if (/\bnpm install\b/.test(src)) fails.push(`${f}: 出现 npm install，应为 npm ci（lockfile 为准）`);
  if (/releases\/latest\/download/.test(src)) fails.push(`${f}: 下载走 releases/latest，未锁版本`);
  if (/pip install(?!.*==)[^\n]*\bpyinstaller\b/i.test(src) && !/pyinstaller==/.test(src))
    fails.push(`${f}: PyInstaller 未锁 == 版本`);
  if (/pip install --upgrade pip(?!\s*==)/.test(src)) fails.push(`${f}: pip --upgrade 未锁版本`);
  if (/python=3\.\d+(?!\.\d+)/.test(src)) fails.push(`${f}: conda python 未锁到补丁版本`);
}

// release.yml 结构：test job 前置、构建 needs test、仅 publish job 发 release
const rel = fs.readFileSync(path.join(wfDir, 'release.yml'), 'utf8');
if (!/^ {2}test:/m.test(rel)) fails.push('release.yml: 缺前置 test job');
for (const job of ['build-win', 'build-mac']) {
  const seg = rel.split(new RegExp('^ {2}' + job + ':', 'm'))[1] || '';
  if (!/needs:\s*\[?test\]?/.test(seg.split(/^ {2}\w[\w-]*:/m)[0]))
    fails.push(`release.yml: ${job} 未 needs: test（测试红仍会产安装包）`);
}
const publishers = (rel.match(/action-gh-release/g) || []).length;
if (publishers !== 1) fails.push(`release.yml: action-gh-release 出现 ${publishers} 次，应只有单一 publish job`);
if (!/^ {2}publish:/m.test(rel)) fails.push('release.yml: 缺单一 publish job');
if (!/check_release\.js/.test(rel)) fails.push('release.yml: 未跑发布预检脚本 check_release.js');
if (!/check_asar\.js/.test(rel)) fails.push('release.yml: 未跑 ASAR 内容断言 check_asar.js');

// gallery-dl mac 引擎锁定（4.4）
const gal = fs.readFileSync(path.join(wfDir, 'gallery-dl-mac.yml'), 'utf8');
if (!/GALLERY_DL_VERSION:\s*['"]?v?\d+\.\d+\.\d+/.test(gal)) fails.push('gallery-dl-mac.yml: gallery-dl 版本未锁定（现为浮动取最新 tag）');
if (!/MINIFORGE_VERSION:/.test(gal)) fails.push('gallery-dl-mac.yml: Miniforge 版本未锁定');
if (/ls-remote/.test(gal)) fails.push('gallery-dl-mac.yml: 仍用 ls-remote 浮动解析 gallery-dl tag');
if (!/binary-manifest|BINARIES\.md|manifest.*license|许可证/.test(gal))
  fails.push('gallery-dl-mac.yml: manifest 未含许可证/构建方式字段（4.4 二进制 manifest）');

if (fails.length) { fails.forEach(f => console.error('FAIL:', f)); process.exit(1); }
console.log(`WORKFLOWS PASS: Actions 全 pin SHA、Node ${NODE_VERSION} 统一、npm ci、release 前置 test+单 publish、mac 引擎版本锁定`);
