#!/usr/bin/env node
// 2026-12-16 审计批（main/pixivauth/login/_tools/README）：
// ② pack_extension 白名单/symlink/version 校验/JSON.stringify 拼 Python/
//    execFileSync/manifest 引用逐项自检
// ③ check_release_assets 分块哈希 + 按名缓存
// ④ main 自定义更新源 prefixOf null 跳过记账
// ⑤ pixivauth 代理凭据严格 host/port 匹配删兜底
// ⑥ login collect 返回值 _cr.errors 显形
// ⑧ README 游客口径（空夹/7 天复探）+ 插件随发布页附件
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const src = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0, fail = 0;
function T(name, fn) { try { fn(); pass++; console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '-', e.message); } }

T('② pack_extension version 严格校验（挡路径穿越）', () => {
  const { validateVersion } = require('./pack_extension');
  for (const ok of ['0.1.0', '1', '1.2.3.4', '65535.0'])
    assert.strictEqual(validateVersion(ok), true, ok + ' 应合法');
  for (const bad of ['../evil', '1.0/../../x', '1.0.0.0.0', '01.0', '65536', '1.0 ', ' 1.0', 'v1.0', '', null, undefined, '1..0', '1.0;rm'])
    assert.strictEqual(validateVersion(bad), false, JSON.stringify(bad) + ' 应非法');
});

T('② pack_extension 白名单/symlink/未知文件报错', () => {
  const { WHITELIST, listExtensionFiles, assertWhitelist } = require('./pack_extension');
  // 真实 extension/ 与白名单全集一致（新增文件未登记会在此红）
  assert.deepStrictEqual(listExtensionFiles(path.join(ROOT, 'extension')), WHITELIST);
  assertWhitelist(WHITELIST);   // 不抛
  assert.throws(() => assertWhitelist([...WHITELIST, 'secret.key']), /白名单外/);
  assert.throws(() => assertWhitelist(WHITELIST.slice(1)), /缺白名单文件/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ext-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'x');
    fs.symlinkSync(path.join(ROOT, 'README.md'), path.join(dir, 'link.md'));
    assert.throws(() => listExtensionFiles(dir), /symlink/, 'symlink 须报错不跟随');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

T('② pack_extension manifest 引用逐项核 + version 一致', () => {
  const { WHITELIST, manifestRefs, verifyPacked } = require('./pack_extension');
  const mf = JSON.parse(src('extension/manifest.json'));
  const refs = manifestRefs(mf);
  for (const r of ['background.js', 'popup.html', 'options.html',
    'icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png'])
    assert.ok(refs.includes(r), 'manifestRefs 缺 ' + r + '（实得 ' + refs.join(',') + '）');
  const pre = 'Keepsake-Extension-' + mf.version + '/';
  const names = WHITELIST.map(f => pre + f);
  assert.deepStrictEqual(verifyPacked(names, mf, mf.version), [], '全集齐全应零错误');
  // 缺一个被引用文件 → 逐项报错点名
  const errs1 = verifyPacked(names.filter(n => !n.endsWith('popup.html')), mf, mf.version);
  assert.ok(errs1.some(e => e.includes('popup.html')), '缺 popup.html 须点名: ' + errs1);
  // version 不一致 / 多塞文件 / 前缀外条目
  assert.ok(verifyPacked(names, mf, '9.9.9').some(e => e.includes('不一致')), 'version 不一致须报错');
  assert.ok(verifyPacked([...names, pre + 'evil.js'], mf, mf.version).some(e => e.includes('evil.js')), '白名单外条目须报错');
  assert.ok(verifyPacked([...names, 'other/manifest.json'], mf, mf.version).some(e => e.includes('前缀外')), '前缀外条目须报错');
  assert.ok(verifyPacked(names, { ...mf, key: '' }, mf.version).some(e => e.includes('key')), '缺 key 须报错');
});

T('② pack_extension 执行面：execFileSync + JSON.stringify 拼 Python', () => {
  const s = src('_tools/pack_extension.js');
  assert.ok(/execFileSync\(pythonBin\(\), \[pyFile\]/.test(s), '打包须 execFileSync 参数数组');
  assert.ok(!/\bexecSync\s*\(/.test(s), '不得残留 shell 字符串 execSync');
  // 插值进 Python 的每一处都经 JSON.stringify，不手拼单引号
  for (const v of ['stagingList', 'pre'])
    assert.ok(s.includes('JSON.stringify(' + v + ')'), v + ' 须 JSON.stringify 插值');
  assert.ok(!/EXT_FWD|OUT_FWD/.test(s), '不得残留手拼单引号路径变量进 Python');
});

T('③ check_release_assets 分块哈希与整文件哈希一致（跨 1MB 块界）', () => {
  const { hashFileSync } = require('./check_release_assets');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-hash-'));
  try {
    const f = path.join(dir, 'big.bin');
    const buf = crypto.randomBytes(1024 * 1024 + 12345);
    fs.writeFileSync(f, buf);
    assert.strictEqual(hashFileSync(f), crypto.createHash('sha256').update(buf).digest('hex'));
    const empty = path.join(dir, 'empty.bin');
    fs.writeFileSync(empty, '');
    assert.strictEqual(hashFileSync(empty), crypto.createHash('sha256').digest('hex'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

T('③ check_release_assets 按名缓存：双 SUMS 同资产只哈希一次', () => {
  const { checkReleaseAssets, MAC_BINARIES, MANIFESTS, WHISPER_WIN } = require('./check_release_assets');
  const mf = JSON.parse(src('extension/manifest.json'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-assets2-'));
  const zip = 'Keepsake-Extension-' + mf.version + '.zip';
  const all = [...MAC_BINARIES, ...MANIFESTS, ...WHISPER_WIN, 'bili-probe.exe',
    'Keepsake-Setup-9.9.9.exe', 'Keepsake-9.9.9-x64.dmg', 'Keepsake-9.9.9-arm64.dmg', zip];
  try {
    for (const n of all) fs.writeFileSync(path.join(dir, n), 'x-' + n);
    const sumLine = n => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, n))).digest('hex') + '  ' + n + '\n';
    // 安装包同时进双 SUMS：无缓存时哈希两遍，有缓存只开一次文件
    fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'),
      ['Keepsake-Setup-9.9.9.exe', zip].map(sumLine).join(''));
    fs.writeFileSync(path.join(dir, 'SHA256SUMS-mac.txt'),
      ['Keepsake-Setup-9.9.9.exe', 'Keepsake-9.9.9-x64.dmg', 'Keepsake-9.9.9-arm64.dmg'].map(sumLine).join(''));
    const origOpen = fs.openSync;
    let installerOpens = 0;
    fs.openSync = function (p, ...rest) {
      if (String(p).endsWith('Keepsake-Setup-9.9.9.exe')) installerOpens++;
      return origOpen.call(this, p, ...rest);
    };
    let r;
    try { r = checkReleaseAssets(dir); } finally { fs.openSync = origOpen; }
    assert.strictEqual(r.ok, true, '全集齐全应放行: ' + r.missing);
    assert.strictEqual(installerOpens, 1, '同一资产双 SUMS 只应哈希一次（缓存），实开 ' + installerOpens + ' 次');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

T('④ main 自定义更新源 prefixOf null 跳过记账', () => {
  const main = src('app/main.js');
  assert.ok(!/record(Success|Failure)\(_ds\.prefixOf/.test(main), '不得把 prefixOf 结果直喂记账（null 会污染健康表）');
  assert.ok(/const _p = _ds\.prefixOf\(cand\); if \(_p != null\) _ds\.recordProbeSuccess/.test(main), '成功记账须 != null 判空（\'\' 是直连合法键）');
  assert.ok(/const _p = _ds\.prefixOf\(cand\); if \(_p != null\) _ds\.recordFailure/.test(main), '失败记账须 != null 判空');
});

T('⑤ pixivauth 代理凭据严格 host/port 匹配删兜底', () => {
  const s = src('app/lib/pixivauth.js');
  assert.ok(!/credentials\[0\]/.test(s), '不得残留单凭据兜底 credentials[0]');
  assert.ok(/normHost\(c\.host\) === host/.test(s) && /Number\(c\.port\) === Number\(authInfo\.port\)/.test(s),
    '须归一 host + 数值 port 严格匹配');
  assert.ok(/if \(!cred\) return callback\(\);/.test(s), '不匹配须空回调拒绝供凭据');
});

T('⑥ login collect 返回值 _cr.errors 显形（登录+登出两处）', () => {
  const s = src('app/lib/login.js');
  const checks = [...s.matchAll(/_cr && _cr\.errors && _cr\.errors\.length/g)].length;
  assert.strictEqual(checks, 2, 'login finish 与 logout 都须检查 collect errors，实得 ' + checks);
  assert.ok(/凭据收编失败，登录未完成/.test(s), '登录收编失败须显形而非报成功');
});

T('⑧ README 游客口径与插件下载口径', () => {
  const readme = src('README.md');
  assert.ok(!/即可全程游客态/.test(readme), '不得承诺设公开即全程游客态');
  assert.ok(/空收藏夹/.test(readme) && /登录态核实/.test(readme), '须写清空夹游客读空会登录态核实');
  assert.ok(/7 天/.test(readme) && /复探/.test(readme), '须写清已确认私密 7 天复探');
  assert.ok(/插件包随发布页附件提供/.test(readme) && /Keepsake-Extension-\*\.zip/.test(readme) && !/下一版起/.test(readme),
    '插件须注明随发布页附件提供（v0.5.4 起已有附件，不得再写下一版）');
});

console.log(`----\naudit_batch2: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
