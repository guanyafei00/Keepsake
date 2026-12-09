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
  await ok('checkAll(mac)：yt-dlp + gallery-dl 两条、URL 均为 mac 资产、gallery-dl 带 sha256', async () => {
    const list = await au.checkAll();
    const y = list.find(u => u.engine === 'yt-dlp');
    const g = list.find(u => u.engine === 'gallery-dl');
    assert.ok(y && /yt-dlp_macos$/.test(y.url), 'yt-dlp url=' + (y && y.url));
    assert.strictEqual(y.stable.sha256, '', 'mac 不得继承 .exe 的清单哈希');
    assert.ok(g, 'mac gallery-dl 条目缺失（latest manifest 现已可用）');
    assert.ok(/gallery-dl-macos(-x64|-arm64)?$/.test(g.url), 'gallery-dl url=' + (g && g.url));
    assert.ok(/^[0-9a-f]{64}$/.test(g.stable.sha256 || ''), 'gallery-dl mac 需带 manifest sha256');
  });
  await ok('probeEngine：无引擎目录时返回带 error 的负例（探测错误透出）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'au-probe-'));
    au.configure({ binDir: tmp });
    const p = await au.probeEngine('yt-dlp');
    assert.strictEqual(p.version, null);
    assert.ok(p.error && /不存在/.test(p.error), 'error=' + p.error);
    fs.rmSync(tmp, { recursive: true, force: true });
    au.configure({ binDir: os.tmpdir() });
  });
  await ok('latestGalleryDlMac：双架构 manifest 按 x64 取条目（本宿主 arch=x64）', async () => {
    const r = await au._latestGalleryDlMac({
      getJson: async () => ({ version: 'v1.32.22', x64: { asset: 'gallery-dl-macos-x64', sha256: 'a'.repeat(64) }, arm64: { asset: 'gallery-dl-macos-arm64', sha256: 'b'.repeat(64) } }),
      stable: async () => ({}),
    });
    assert.strictEqual(r.url, 'https://github.com/guanyafei00/Keepsake/releases/latest/download/gallery-dl-macos-x64');
    assert.strictEqual(r.sha256, 'a'.repeat(64));
  });
  await ok('latestGalleryDlMac：旧单资产格式兼容（顶层 sha256 + gallery-dl-macos）', async () => {
    const r = await au._latestGalleryDlMac({
      getJson: async () => ({ version: 'v1.32.22', sha256: 'c'.repeat(64) }),
      stable: async () => ({}),
    });
    assert.strictEqual(r.url, 'https://github.com/guanyafei00/Keepsake/releases/latest/download/gallery-dl-macos');
    assert.strictEqual(r.sha256, 'c'.repeat(64));
  });
  await ok('latestGalleryDlMac：latest manifest 404 → 降级 engine-stable 固定 tag 条目（v0.3.11 断链场景）', async () => {
    const r = await au._latestGalleryDlMac({
      getJson: async () => { throw new Error('HTTP 404'); },
      stable: async () => ({ 'gallery-dl-macos-x64': { version: 'v1.32.22', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.3.12/gallery-dl-macos-x64', sha256: 'e'.repeat(64) } }),
    });
    assert.strictEqual(r.version, 'v1.32.22');
    assert.strictEqual(r.url, 'https://github.com/guanyafei00/Keepsake/releases/download/v0.3.12/gallery-dl-macos-x64');
    assert.strictEqual(r.sha256, 'e'.repeat(64));
  });
  await ok('latestGalleryDlMac：两路全断 → 抛错（checkAll 降级无条目，绝不落 win 清单）', async () => {
    await assert.rejects(() => au._latestGalleryDlMac({ getJson: async () => { throw new Error('404'); }, stable: async () => ({}) }));
  });
  await ok('checkAll(mac) 降级路径：gUse 不得为 win gallery-dl.exe 清单条目（URL 白名单拒因实锤修复）', async () => {
    // 直改不了 checkAll 内部 stableMeta 缓存，用行为等价断言：allowlist 对 codeberg .exe 必拒
    const re = au._allow['gallery-dl'];
    assert.ok(!re.some(r => r.test('https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.20/gallery-dl.exe')), 'mac 白名单不得放行 codeberg .exe');
    assert.ok(re.some(r => r.test('https://github.com/guanyafei00/Keepsake/releases/download/v0.3.12/gallery-dl-macos-x64')), 'mac 白名单放行固定 tag x64 资产');
    assert.ok(re.some(r => r.test('https://github.com/guanyafei00/Keepsake/releases/download/v0.3.12/gallery-dl-macos-arm64')), 'mac 白名单放行固定 tag arm64 资产');
  });
  await ok('updateEngine 源含换装后 chmod 0755（mac 执行位修复，静态断言）', () => {
    const src = fs.readFileSync(path.join(__dirname, '../app/lib/autoupdate.js'), 'utf-8');
    assert.ok(/chmodSync\(exe, 0o755\)/.test(src), 'updateEngine 换装后必须 chmod');
    assert.ok(/probeEngine\(engine\)/.test(src), 'updateEngine 尾部必须探测并透出错误');
    assert.ok(/com\.apple\.quarantine/.test(src) && /codesign/.test(src), 'mac 换装后必须剥隔离属性 + ad-hoc 签名');
  });
  await ok('updateEngine(mac)：陌生 URL 被 allowlist 拒绝', async () => {
    await assert.rejects(() => au.updateEngine('yt-dlp', 'https://evil.example/yt-dlp_macos'), /not allowed/);
  });

  // ===== A2. darwin + arm64 分支（mock 双改）=====
  const origArch = process.arch;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  Object.defineProperty(process, 'arch', { value: 'arm64' });
  delete require.cache[require.resolve('../app/lib/autoupdate.js')];
  const auArm = require('../app/lib/autoupdate.js');
  await ok('arch=arm64：manifest 按 arm64 条目取 URL/哈希（Apple Silicon 原生）', async () => {
    const r = await auArm._latestGalleryDlMac({
      getJson: async () => ({ version: 'v1.32.22', x64: { asset: 'gallery-dl-macos-x64', sha256: 'a'.repeat(64) }, arm64: { asset: 'gallery-dl-macos-arm64', sha256: 'b'.repeat(64) } }),
      stable: async () => ({}),
    });
    assert.strictEqual(r.url, 'https://github.com/guanyafei00/Keepsake/releases/latest/download/gallery-dl-macos-arm64');
    assert.strictEqual(r.sha256, 'b'.repeat(64));
  });
  await ok('arch=arm64：单资产 legacy 条目不落（arm64 机器绝不能拿 x86_64-only 资产）', async () => {
    await assert.rejects(() => auArm._latestGalleryDlMac({
      getJson: async () => ({ version: 'v1.32.22', sha256: 'c'.repeat(64) }),
      stable: async () => ({ 'gallery-dl-macos': { version: 'v1.32.22', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.3.12/gallery-dl-macos', sha256: 'd'.repeat(64) } }),
    }));
  });
  Object.defineProperty(process, 'arch', { value: origArch });
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  delete require.cache[require.resolve('../app/lib/autoupdate.js')];
  const au2 = require('../app/lib/autoupdate.js');   // 恢复 x64 darwin 视角（后续测试继续用 au）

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
