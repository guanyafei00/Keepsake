#!/usr/bin/env node
// 2026-12-16 真机反馈三项回归：
// ① ffmpeg 更新 EPERM fsync——Win 只读 fd 上 FlushFileBuffers 必 EPERM，
//    引擎换装路径不得再 openSync(x,'r')+fsyncSync 裸奔，统一 jsonfile.fsyncFile（r+ best-effort）。
// ② MCP 只显示 Claude 配置——main 须产出多客户端 confs，UI 须有客户端切换。
// ③ 浏览器插件无处下载——图标齐全、release 流水线打包并挂附件、资产断言要求 zip、UI/README 写清名字与下载。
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

T('① app/lib 无只读 fd 裸 fsync（EPERM 根因）', () => {
  for (const f of fs.readdirSync(path.join(ROOT, 'app/lib')).filter(n => n.endsWith('.js'))) {
    const s = src('app/lib/' + f);
    if (f !== 'jsonfile.js') assert.ok(!/openSync\([^)]*,\s*'r'\)\s*;\s*fs\.fsyncSync/.test(s), f + ' 残留只读 fd fsync');
    if (f !== 'jsonfile.js') {
      // 强断言（旧版只查前 30 字符含 try，附近任一 try 都假绿）：每处裸
      // fsyncSync(fd) 必须恰是 try{...}catch 语句本身，或改走 fsyncFd。
      const bare = [...s.matchAll(/fs\.fsyncSync\(fd\)/g)].length;
      const wrapped = [...s.matchAll(/try\s*\{\s*fs\.fsyncSync\(fd\);?\s*\}\s*catch/g)].length;
      assert.strictEqual(wrapped, bare, f + ' 有未包 best-effort 的 fsyncSync(fd)（' + wrapped + '/' + bare + '）');
    }
  }
});
T('① fsyncFd/fsyncFile best-effort 行为：真调用、EPERM 不抛且报 false', () => {
  const { fsyncFd, fsyncFile } = require(path.join(ROOT, 'app/lib/jsonfile.js'));
  assert.strictEqual(typeof fsyncFd, 'function', 'jsonfile 须导出 fsyncFd 统一入口');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-fsync-'));
  const f = path.join(dir, 'ffmpeg.exe.part');
  fs.writeFileSync(f, 'x'.repeat(1024));
  // 正常 fd：真同步并报 true（旧断言只查不抛，空实现也能过）
  let fd = fs.openSync(f, 'r+');
  assert.strictEqual(fsyncFd(fd), true); fs.closeSync(fd);
  assert.strictEqual(fsyncFile(f), true);
  // 模拟 Win 只读 fd EPERM：fsyncSync 抛错时不抛、报 false、且确实调用过
  const orig = fs.fsyncSync; let calls = 0;
  fs.fsyncSync = () => { calls++; const e = new Error('EPERM'); e.code = 'EPERM'; throw e; };
  try {
    fd = fs.openSync(f, 'r');
    assert.strictEqual(fsyncFd(fd), false); fs.closeSync(fd);
    assert.strictEqual(fsyncFile(f), false);
    assert.ok(calls >= 2, 'fsync 必须真调用而非空转，calls=' + calls);
  } finally { fs.fsyncSync = orig; }
  // 只读文件（r+ 打开失败回落 r）同样不抛
  fs.chmodSync(f, 0o444); fsyncFile(f); fs.chmodSync(f, 0o644);
  fs.rmSync(dir, { recursive: true, force: true });
});
T('① 注释串行错位防回归：netguard/manifestPin/downloadSource 注释各归其行', () => {
  const au = src('app/lib/autoupdate.js').split('\n');
  const ng = au.find(l => l.includes("require('./netguard')"));
  const jf = au.find(l => l.includes("require('./jsonfile')"));
  assert.ok(/SSRF/.test(ng) && !/SSRF/.test(jf) && /fsync/.test(jf), 'autoupdate 注释错位');
  const eb = src('app/lib/engines_boot.js').split('\n');
  const line = m => eb.find(l => l.includes(m));
  assert.ok(/清单 pin/.test(line("require('./manifest_pin')")), 'engines_boot manifestPin 注释错位');
  assert.ok(/下载源选择/.test(line("require('./download_source')")), 'engines_boot downloadSource 注释错位');
  assert.ok(/SSRF/.test(line("require('./netguard')")), 'engines_boot netguard 注释错位');
  assert.ok(!/SSRF|下载源选择|清单 pin/.test(line("require('./jsonfile')")), 'engines_boot jsonfile 行串了他人注释');
});
T('② MCP 多客户端 confs + UI 切换', () => {
  const main = src('app/main.js');
  assert.ok(/confs\s*=/.test(main) && /mcp_servers\.keepsake/.test(main) && /claude mcp add/.test(main), 'main 未产出 Codex/Claude Code 配置');
  const idx = src('app/index.html');
  for (const v of ['claude', 'cursor', 'workbuddy', 'codex', 'claudeCode'])
    assert.ok(idx.includes(`value="${v}"`), 'UI 缺客户端选项 ' + v);
  assert.ok(/switchMcpClient/.test(idx), 'UI 缺切换逻辑');
  const readme = src('README.md');
  assert.ok(/config\.toml/.test(readme) && /WorkBuddy/.test(readme), 'README 缺多客户端表');
});
T('③ 插件图标齐全 + 发布附件 + 入口说明', () => {
  const mf = JSON.parse(src('extension/manifest.json'));
  assert.strictEqual(mf.name, 'Keepsake 收藏按钮');
  for (const rel of Object.values(mf.icons))
    assert.ok(fs.existsSync(path.join(ROOT, 'extension', rel)), '缺图标 ' + rel);
  const rel = src('.github/workflows/release.yml');
  assert.ok(/pack_extension\.js/.test(rel), 'release 未打包插件 zip');
  // 钉名恰好一份 + 纳入 SHA256SUMS：通配 cp（旧版 zip 并存会双挂）不得回归
  assert.ok(!/cp release\/Keepsake-Extension-\*\.zip/.test(rel), '插件 zip 不得通配 cp');
  assert.ok(/extension\/manifest\.json'\).*version|manifest\.json.*version/.test(rel)
    && /cp "release\/\$ZIP" dist-all\//.test(rel), 'release 未按 manifest 版本钉名 cp');
  assert.ok(/sha256sum "\$ZIP" >> SHA256SUMS\.txt/.test(rel), '插件 zip 未纳入 SHA256SUMS.txt');
  // 资产断言行为：全集齐全放行；双 zip/错版本/未入 SUMS/哈希不符逐一拒绝
  const { checkReleaseAssets, MAC_BINARIES, MANIFESTS, WHISPER_WIN } = require('./check_release_assets');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-assets-'));
  const zip = 'Keepsake-Extension-' + mf.version + '.zip';
  const all = [...MAC_BINARIES, ...MANIFESTS, ...WHISPER_WIN, 'bili-probe.exe',
    'Keepsake-Setup-9.9.9.exe', 'Keepsake-9.9.9-x64.dmg', 'Keepsake-9.9.9-arm64.dmg', zip];
  for (const n of all) fs.writeFileSync(path.join(dir, n), 'x-' + n);
  const sumLine = n => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, n))).digest('hex') + '  ' + n + '\n';
  const writeSums = (win, mac) => {
    fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), win.map(sumLine).join(''));
    fs.writeFileSync(path.join(dir, 'SHA256SUMS-mac.txt'), mac.map(sumLine).join(''));
  };
  writeSums(['Keepsake-Setup-9.9.9.exe', zip], ['Keepsake-9.9.9-x64.dmg', 'Keepsake-9.9.9-arm64.dmg']);
  assert.strictEqual(checkReleaseAssets(dir).ok, true, '全集齐全应放行: ' + checkReleaseAssets(dir).missing);
  fs.writeFileSync(path.join(dir, 'Keepsake-Extension-0.0.1.zip'), 'old');
  assert.strictEqual(checkReleaseAssets(dir).ok, false, '双份插件 zip（旧版并存）须拒绝');
  fs.unlinkSync(path.join(dir, 'Keepsake-Extension-0.0.1.zip'));
  fs.renameSync(path.join(dir, zip), path.join(dir, 'Keepsake-Extension-9.9.9.zip'));
  assert.strictEqual(checkReleaseAssets(dir).ok, false, '插件 zip 版本与 manifest 不符须拒绝');
  fs.renameSync(path.join(dir, 'Keepsake-Extension-9.9.9.zip'), path.join(dir, zip));
  writeSums(['Keepsake-Setup-9.9.9.exe'], ['Keepsake-9.9.9-x64.dmg', 'Keepsake-9.9.9-arm64.dmg']);
  assert.ok(checkReleaseAssets(dir).missing.some(m => m.includes(zip)), '插件 zip 未入 SHA256SUMS 须拒绝');
  writeSums(['Keepsake-Setup-9.9.9.exe', zip], ['Keepsake-9.9.9-x64.dmg']);
  assert.strictEqual(checkReleaseAssets(dir).ok, false, 'dmg 未入 SHA256SUMS-mac 须拒绝');
  writeSums(['Keepsake-Setup-9.9.9.exe', zip], ['Keepsake-9.9.9-x64.dmg', 'Keepsake-9.9.9-arm64.dmg']);
  fs.appendFileSync(path.join(dir, zip), 'tamper');
  assert.strictEqual(checkReleaseAssets(dir).ok, false, 'SUMS 哈希与资产不一致须拒绝');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(src('app/index.html').includes('Keepsake 收藏按钮'), 'UI 未写插件名');
  assert.ok(/Keepsake-Extension-\*\.zip/.test(src('README.md')), 'README 未写插件下载');
});
console.log(`----\nfsync_mcp_ext: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
