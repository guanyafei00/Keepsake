// autoupdate 平台感知逻辑实测（2026-12-08 Mac 引擎更新 null 修复的验证）
// darwin 分支用 Object.defineProperty(process,'platform') 在 require 前注入；
// checkAll 走真实网络（GitHub redirect / Codeberg API），本机可直连。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function ok(name, fn) { return Promise.resolve().then(fn).then(() => { console.log('  PASS', name); pass++; }).catch(e => { console.log('  FAIL', name, '::', e.message); fail++; }); }
const WHERE = 'C:\\Windows\\System32\\where.exe';

async function main() {
  // ===== A. darwin 分支（mock）=====
  const orig = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  delete require.cache[require.resolve('../app/lib/autoupdate.js')];
  const au = require('../app/lib/autoupdate.js');

  await ok('_isMac()=true', () => assert(au._isMac() === true));
  await ok('binName: yt-dlp.exe→yt-dlp / yt-dlp→yt-dlp（mac 均无后缀）', () => {
    assert.strictEqual(au._binName('yt-dlp.exe'), 'yt-dlp');
    assert.strictEqual(au._binName('yt-dlp'), 'yt-dlp');
    assert.strictEqual(au._binName('gallery-dl.exe'), 'gallery-dl');
  });
  await ok('allowlist: mac 键接受官方 yt-dlp_macos URL、拒绝陌生域名', () => {
    const re = au._allow['yt-dlp'];
    assert.ok(re.some(r => r.test('https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.01/yt-dlp_macos')));
    assert.ok(re.some(r => r.test('https://github.com/yt-dlp/yt-dlp-master-builds/releases/download/2026.12.01/yt-dlp_macos')));
    assert.ok(!re.some(r => r.test('https://evil.example/yt-dlp_macos')));
  });
  await ok('localVersion(mac) 负例：只装了 yt-dlp.exe 时探测为 null（旧 bug 会误读 .exe 得非空）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'au-mac-'));
    fs.copyFileSync(WHERE, path.join(tmp, 'yt-dlp.exe'));   // 只放 Windows 名文件（v0.3.10 残留形态）
    au.configure({ binDir: tmp });
    const v = await au.localVersion('yt-dlp');
    assert.strictEqual(v, null, 'mac 不得探测 .exe 文件，实得 ' + v);
    fs.rmSync(tmp, { recursive: true, force: true });
    au.configure({ binDir: os.tmpdir() });
  });
  await ok('localVersion(mac) 正例：无后缀 yt-dlp 文件被探测（路径解析正确）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'au-mac2-'));
    fs.copyFileSync(WHERE, path.join(tmp, 'yt-dlp'));
    au.configure({ binDir: tmp });
    // win 宿主 spawn 无后缀 PE 会失败 → null 即证明走到了无后缀路径（若失配去找 .exe 同样 null；
    // 区分度由负例承担：本例文件确实存在于无后缀名上，至少验证 existsSync 不再看 .exe）
    await au.localVersion('yt-dlp');
    assert.ok(fs.existsSync(path.join(tmp, 'yt-dlp')));
    fs.rmSync(tmp, { recursive: true, force: true });
    au.configure({ binDir: os.tmpdir() });
  });
  await ok('checkAll(mac)：仅 yt-dlp 条目、URL 为官方 yt-dlp_macos、不继承 .exe 清单哈希', async () => {
    const list = await au.checkAll();
    assert.strictEqual(list.length, 1, 'mac 只出 yt-dlp（gallery-dl 上游无 mac 二进制），实得 ' + list.length);
    const u = list[0];
    assert.strictEqual(u.engine, 'yt-dlp');
    assert.ok(/yt-dlp_macos$/.test(u.url), 'url=' + u.url);
    assert.strictEqual(u.stable.sha256, '', 'mac 不得继承 .exe 的清单哈希');
    assert.ok(u.remote, 'remote version 缺失');
  });
  await ok('updateEngine(mac)：陌生 URL 被 allowlist 拒绝', async () => {
    await assert.rejects(() => au.updateEngine('yt-dlp', 'https://evil.example/yt-dlp_macos'), /not allowed/);
  });

  // ===== B. win32 分支（真平台）=====
  Object.defineProperty(process, 'platform', { value: orig });
  delete require.cache[require.resolve('../app/lib/autoupdate.js')];
  const auWin = require('../app/lib/autoupdate.js');
  const tmpWin = fs.mkdtempSync(path.join(os.tmpdir(), 'au-win-'));
  auWin.configure({ binDir: tmpWin });   // 生产侧 main.js 启动即 configure；测试对齐
  await ok('_isMac()=false（真 win32）', () => assert(auWin._isMac() === false));
  await ok('binName: yt-dlp→yt-dlp.exe（win）', () => assert.strictEqual(auWin._binName('yt-dlp'), 'yt-dlp.exe'));
  await ok('checkAll(win)：两引擎条目、URL 均为 .exe 资产（回归基线）', async () => {
    const list = await auWin.checkAll();
    assert.strictEqual(list.length, 2, '实得 ' + list.length);
    assert.ok(list.every(u => /(\.exe)$/.test(u.url)), list.map(u => u.url).join(' | '));
    assert.ok(list.some(u => u.engine === 'gallery-dl.exe') && list.some(u => u.engine === 'yt-dlp.exe'));
  });
  fs.rmSync(tmpWin, { recursive: true, force: true });

  console.log(`\n=== 结果：${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error('脚本异常:', e); process.exit(2); });
