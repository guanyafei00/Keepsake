#!/usr/bin/env node
// 发布资产齐全断言（P2 第五批④）：publish 建 draft 前对汇总目录做
// 全集校验——此前 publish 先建 draft、mac 引擎资产后挂，人工提前
// 发布即资产不全（客户端 pin 指向缺资产的 Release）。现 mac 引擎
// 改产 artifact、publish needs 全部资产 job，本脚本再断言资产全集，
// 缺任一即红、不建 draft。用法：node _tools/check_release_assets.js <dir>
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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

// 分块流式哈希（同步读 1MB/块）：资产含百 MB 级 dmg/安装包，旧实现
// readFileSync 整文件进内存再哈希，汇总目录全集校验时内存峰值随最大
// 资产走。保持同步 API（CI/单测直接调用），只改读法不改语义。
function hashFileSync(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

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
  // 插件 zip 恰好一份且按 extension/manifest.json 版本钉名：release/ 里
  // 旧版 zip 与新版并存时通配 cp 会把两份都挂上 Release，用户不知下哪份。
  const extZips = names.filter(n => /^Keepsake-Extension-.+\.zip$/.test(n));
  let extExpected = null;
  try {
    const mf = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', 'manifest.json'), 'utf8'));
    if (mf && mf.version) extExpected = 'Keepsake-Extension-' + mf.version + '.zip';
  } catch (e) { /* manifest 不可读在下面 fail-closed */ }
  if (!extExpected) missing.push('extension/manifest.json 版本不可读（插件 zip 无法钉名校验）');
  else if (extZips.length !== 1 || extZips[0] !== extExpected)
    missing.push(extExpected + '（浏览器插件包应恰好一份且与 manifest 版本一致，实得 ' + (extZips.join(', ') || '无') + '）');
  const installers = names.filter(n => n.endsWith('.exe') && !ENGINE_EXES.has(n));
  if (!installers.length) missing.push('Win 安装包 *.exe');
  // 资产名含空格会被 GitHub 上传时改名（空格→点号），SHA256SUMS 里的
  // 原名随即对不上实际资产、校验报找不到文件（v0.5.0 实发中招）。
  // 安装包命名靠 nsis.artifactName 显式无空格，这里再兜底断言全资产。
  for (const n of names)
    if (/\s/.test(n)) missing.push(n + '（资产名含空格，GitHub 上传会改名致 SHA256SUMS 对不上）');
  // SHA256SUMS 双向校验：①每行条目必须对应真实资产且哈希与文件一致
  // （artifact 汇总途中文件被截断/串换，条目在而哈希对不上同样是残缺）；
  // ②反向：用户下载件（Win 安装包+插件 zip / 双 dmg）必须都在对应
  // SUMS 里有条目——此前插件 zip 不进任何 SUMS，用户无从校验下载完整性。
  const sumsEntries = {};
  const hashCache = new Map();   // 按资产名缓存哈希：同一资产在双 SUMS/重复条目里只算一次
  for (const sums of ['SHA256SUMS.txt', 'SHA256SUMS-mac.txt']) {
    sumsEntries[sums] = new Map();
    if (!has(sums)) continue;
    let lines = [];
    try { lines = fs.readFileSync(path.join(dir, sums), 'utf8').split(/\r?\n/).filter(Boolean); } catch (e) {}
    if (!lines.length) { missing.push(sums + '（无校验条目）'); continue; }
    for (const line of lines) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
      if (!m) { missing.push(sums + ' 条目格式异常: ' + line); continue; }
      const name = m[2].trim();
      if (!has(name)) { missing.push(sums + ' 条目与资产名不符: ' + name); continue; }
      if (sumsEntries[sums].has(name)) missing.push(sums + ' 条目重复: ' + name);
      sumsEntries[sums].set(name, m[1].toLowerCase());
      let actual = hashCache.get(name) || null;
      if (!actual) {
        try { actual = hashFileSync(path.join(dir, name)); hashCache.set(name, actual); } catch (e) {}
      }
      if (actual !== m[1].toLowerCase()) missing.push(sums + ' 哈希与资产不一致: ' + name);
    }
  }
  for (const n of [...installers, ...extZips])
    if (has('SHA256SUMS.txt') && !sumsEntries['SHA256SUMS.txt'].has(n))
      missing.push(n + '（未纳入 SHA256SUMS.txt，用户无从校验）');
  for (const n of dmgs)
    if (has('SHA256SUMS-mac.txt') && !sumsEntries['SHA256SUMS-mac.txt'].has(n))
      missing.push(n + '（未纳入 SHA256SUMS-mac.txt，用户无从校验）');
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
  console.log('RELEASE ASSETS PASS: ' + r.count + ' 项资产齐全（安装包/双 dmg/mac 引擎 8 件/清单 7 份/win 引擎全集/插件 zip 钉名一份/双 SHA256SUMS 双向哈希一致）');
}
module.exports = { checkReleaseAssets, hashFileSync, MAC_BINARIES, MANIFESTS, WHISPER_WIN };
