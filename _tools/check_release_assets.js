#!/usr/bin/env node
// 发布资产齐全断言（P2 第五批④）：publish 建 draft 前对汇总目录做
// 全集校验——此前 publish 先建 draft、mac 引擎资产后挂，人工提前
// 发布即资产不全（客户端 pin 指向缺资产的 Release）。现 mac 引擎
// 改产 artifact、publish needs 全部资产 job，本脚本再断言资产全集，
// 缺任一即红、不建 draft。用法：node _tools/check_release_assets.js <dir>
'use strict';
const fs = require('fs');
const path = require('path');

const MAC_BINARIES = [
  'gallery-dl-macos-x64', 'gallery-dl-macos-arm64',
  'ffmpeg-macos-x64', 'ffmpeg-macos-arm64',
  'bili-probe-macos-x64', 'bili-probe-macos-arm64',
  'whisper-macos-x64', 'whisper-macos-arm64',
];
const MANIFESTS = [
  'gallery-dl-mac.json', 'ffmpeg-mac.json', 'bili-probe-mac.json', 'whisper-mac.json',
  'bili-probe-win.json', 'whisper-win.json', 'binary-manifest.json',
];
const WHISPER_WIN = ['whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll',
  'ggml-cpu-x64.dll', 'ggml-cpu-sse42.dll', 'ggml-cpu-haswell.dll', 'ggml-cpu-alderlake.dll',
  'ggml-cpu-cannonlake.dll', 'ggml-cpu-cascadelake.dll', 'ggml-cpu-icelake.dll',
  'ggml-cpu-sandybridge.dll', 'ggml-cpu-skylakex.dll'];
const ENGINE_EXES = new Set(['bili-probe.exe', 'whisper-cli.exe']);

function checkReleaseAssets(dir) {
  const missing = [];
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => fs.statSync(path.join(dir, n)).isFile()); }
  catch (e) { return { ok: false, missing: ['<目录不可读: ' + dir + '>'], count: 0 }; }
  const has = n => names.includes(n);
  for (const n of [...MAC_BINARIES, ...MANIFESTS, ...WHISPER_WIN,
    'bili-probe.exe', 'SHA256SUMS.txt', 'SHA256SUMS-mac.txt'])
    if (!has(n)) missing.push(n);
  const dmgs = names.filter(n => n.endsWith('.dmg'));
  if (!dmgs.some(n => n.endsWith('-x64.dmg'))) missing.push('*-x64.dmg');
  if (!dmgs.some(n => n.endsWith('-arm64.dmg'))) missing.push('*-arm64.dmg');
  if (dmgs.length !== 2) missing.push('dmg 应恰好双架构两份（实得 ' + dmgs.length + '）');
  if (!names.some(n => /^Keepsake-Extension-.+\.zip$/.test(n))) missing.push('Keepsake-Extension-*.zip（浏览器插件包）');
  const installers = names.filter(n => n.endsWith('.exe') && !ENGINE_EXES.has(n));
  if (!installers.length) missing.push('Win 安装包 *.exe');
  // 资产名含空格会被 GitHub 上传时改名（空格→点号），SHA256SUMS 里的
  // 原名随即对不上实际资产、校验报找不到文件（v0.5.0 实发中招）。
  // 安装包命名靠 nsis.artifactName 显式无空格，这里再兜底断言全资产。
  for (const n of names)
    if (/\s/.test(n)) missing.push(n + '（资产名含空格，GitHub 上传会改名致 SHA256SUMS 对不上）');
  // SHA256SUMS 每行条目必须对应目录里真实存在的资产名
  for (const sums of ['SHA256SUMS.txt', 'SHA256SUMS-mac.txt']) {
    if (!has(sums)) continue;
    let lines = [];
    try { lines = fs.readFileSync(path.join(dir, sums), 'utf8').split(/\r?\n/).filter(Boolean); } catch (e) {}
    if (!lines.length) { missing.push(sums + '（无校验条目）'); continue; }
    for (const line of lines) {
      const m = line.match(/^[0-9a-f]{64}\s+\*?(.+)$/i);
      if (!m) { missing.push(sums + ' 条目格式异常: ' + line); continue; }
      if (!has(m[1].trim())) missing.push(sums + ' 条目与资产名不符: ' + m[1].trim());
    }
  }
  // 空文件视为缺失（上传截断的 0 字节资产挂上 Release 同样是残缺发布）
  for (const n of names) {
    if (missing.includes(n)) continue;
    try { if (fs.statSync(path.join(dir, n)).size === 0) missing.push(n + '（0 字节）'); } catch (e) {}
  }
  return { ok: missing.length === 0, missing, count: names.length };
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) { console.error('用法: node _tools/check_release_assets.js <资产汇总目录>'); process.exit(2); }
  const r = checkReleaseAssets(dir);
  if (!r.ok) {
    console.error('FAIL: 发布资产不齐，拒绝建 draft。缺失: ' + r.missing.join(', '));
    process.exit(1);
  }
  console.log('RELEASE ASSETS PASS: ' + r.count + ' 项资产齐全（安装包/双 dmg/mac 引擎 8 件/清单 7 份/win 引擎全集/双 SHA256SUMS）');
}
module.exports = { checkReleaseAssets, MAC_BINARIES, MANIFESTS, WHISPER_WIN };
