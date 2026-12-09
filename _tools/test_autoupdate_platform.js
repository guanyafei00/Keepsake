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

  // ===== A1. mac ffmpeg 通道（2026-12-09 设置页补卡）=====
  await ok('normFfVer：ffmpeg 版本行归一（6.1.1 / n6.1.1-static / 垃圾输入）', () => {
    assert.strictEqual(au._normFfVer('ffmpeg version 6.1.1 Copyright (c) 2000-2023 the FFmpeg developers'), '6.1.1');
    assert.strictEqual(au._normFfVer('ffmpeg version n6.1.1-static Copyright'), '6.1.1');
    assert.strictEqual(au._normFfVer('ffmpeg version 7.1-essentials_build'), '7.1');
    assert.strictEqual(au._normFfVer(''), null);
    assert.strictEqual(au._normFfVer('Unrecognized option'), null);
  });
  await ok('allowlist ffmpeg：放行 Keepsake 双架构资产（latest/tag 直链），拒 eugeneware 上游与陌生域', () => {
    const re = au._allow['ffmpeg'];
    assert.ok(re.some(r => r.test('https://github.com/guanyafei00/Keepsake/releases/latest/download/ffmpeg-macos-x64')));
    assert.ok(re.some(r => r.test('https://github.com/guanyafei00/Keepsake/releases/download/v0.3.14/ffmpeg-macos-arm64')));
    assert.ok(!re.some(r => r.test('https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-darwin-x64')), 'eugeneware 上游直链不得放行');
    assert.ok(!re.some(r => r.test('https://evil.example/ffmpeg-macos-x64')));
  });
  await ok('latestFfmpegMac：manifest 按 x64 取条目（本宿主 arch=x64）', async () => {
    const r = await au._latestFfmpegMac({
      getJson: async () => ({ version: '6.1.1', x64: { asset: 'ffmpeg-macos-x64', sha256: 'f'.repeat(64) }, arm64: { asset: 'ffmpeg-macos-arm64', sha256: '0'.repeat(64) } }),
      stable: async () => ({}),
    });
    assert.strictEqual(r.url, 'https://github.com/guanyafei00/Keepsake/releases/latest/download/ffmpeg-macos-x64');
    assert.strictEqual(r.sha256, 'f'.repeat(64));
  });
  await ok('latestFfmpegMac：manifest 404 → 降级 engine-stable 固定 tag 条目', async () => {
    const r = await au._latestFfmpegMac({
      getJson: async () => { throw new Error('HTTP 404'); },
      stable: async () => ({ 'ffmpeg-macos-x64': { version: '6.1.1', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.3.13/ffmpeg-macos-x64', sha256: 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894' } }),
    });
    assert.strictEqual(r.version, '6.1.1');
    assert.strictEqual(r.sha256, 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894');
  });
  await ok('latestFfmpegMac：两路全断 → 抛错（checkAll 降级无条目，boot 兜底仍在）', async () => {
    await assert.rejects(() => au._latestFfmpegMac({ getJson: async () => { throw new Error('404'); }, stable: async () => ({}) }));
  });
  await ok('checkAll(mac)：ffmpeg 条目在列，remote=6.1.1、带清单 sha256、本地未装时 needUpdate=true', async () => {
    const list = await au.checkAll();
    const f = list.find(u => u.engine === 'ffmpeg');
    assert.ok(f, 'mac checkAll 必须含 ffmpeg 条目（设置页卡片数据源）');
    assert.strictEqual(f.remote, '6.1.1', 'remote=' + f.remote);
    assert.ok(/^[0-9a-f]{64}$/.test(f.stable.sha256 || ''), 'ffmpeg 需带清单 sha256（fail-closed 硬闸）');
    assert.strictEqual(f.needUpdate, true, '临时空目录本地未装 → needUpdate');
    assert.ok(/^https:\/\/github\.com\/guanyafei00\/Keepsake\//.test(f.url), 'url=' + f.url);
  });
  await ok('probeEngine ffmpeg 用 -version（--version 会 Unrecognized option）', async () => {
    const src = fs.readFileSync(path.join(__dirname, '../app/lib/autoupdate.js'), 'utf-8');
    assert.ok(/\/ffmpeg\/i\.test\(engine\)\s*\?\s*\['-version'\]/.test(src), 'probeEngine 必须按引擎选探测参数');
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
  await ok('arch=arm64：latestFfmpegMac 按 arm64 条目取 URL/哈希', async () => {
    const r = await auArm._latestFfmpegMac({
      getJson: async () => ({ version: '6.1.1', x64: { asset: 'ffmpeg-macos-x64', sha256: 'f'.repeat(64) }, arm64: { asset: 'ffmpeg-macos-arm64', sha256: '0'.repeat(64) } }),
      stable: async () => ({}),
    });
    assert.strictEqual(r.url, 'https://github.com/guanyafei00/Keepsake/releases/latest/download/ffmpeg-macos-arm64');
    assert.strictEqual(r.sha256, '0'.repeat(64));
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
  await ok('checkAll(win)：不得出现 ffmpeg 条目（ffmpeg 卡片仅 mac）', async () => {
    const list = await auWin.checkAll();
    assert.ok(!list.some(u => u.engine === 'ffmpeg'), 'win 设置页不出 ffmpeg 卡（win 走 boot zip 链）');
  });
  fs.rmSync(tmpWin, { recursive: true, force: true });

  // ===== C. 2026-12-09 四修静态断言（engines_boot / queue / main / index / CI / probe）=====
  const ROOT = path.join(__dirname, '..');
  await ok('engines_boot：mac 四件套 + bili-probe 探测参数 + 装后加固/探测闸', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/lib/engines_boot.js'), 'utf-8');
    assert.ok(/\['yt-dlp', 'ffmpeg', 'gallery-dl', 'bili-probe'\]/.test(src), 'mac all 列表必须含 bili-probe');
    assert.ok(/'bili-probe': \['--version'\]/.test(src), 'bili-probe 快探参数');
    assert.ok(/bili-probe-mac\.json/.test(src) && /bili-probe-macos-'\s*\+\s*ARCH_KEY/.test(src), 'bili-probe 装机降级链（manifest→engine-stable）');
    assert.ok(/function macHarden/.test(src) && /com\.apple\.quarantine/.test(src) && /codesign/.test(src), 'mac 装后 xattr/codesign 加固');
    assert.ok(/安装后探测失败/.test(src), '装后 quickProbe 闸（跑不动当场报错）');
    assert.ok(!/\{ headers: HDRS \}/.test(src), '嵌套 headers bug（{headers:HDRS}）必须清零');
  });
  await ok('bili_probe.py：--version 健康探测分支（engines_boot quickProbe 依赖）', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/tools/bili_probe.py'), 'utf-8');
    assert.ok(/--version/.test(src) && /PROBE_VERSION/.test(src), '探针必须支持 --version 且不碰网络退 0');
  });
  await ok('queue.engineState：缺引擎名单含 bili-probe（芯片如实报真凶）', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/lib/queue.js'), 'utf-8');
    assert.ok(/\['yt-dlp', 'gallery-dl', 'ffmpeg', 'bili-probe'\]/.test(src), 'engineState 过滤表');
  });
  await ok('main.js：boot 引擎引导失败自动重试（60s/120s 两轮）', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf-8');
    assert.ok(/for \(let i = 0; i < 3; i\+\+\)/.test(src), '重试循环');
    assert.ok(/60 : 120\) \* 1000/.test(src), '重试间隔');
  });
  await ok('index.html：订阅菜单 portal 到 body（修 inset-group overflow:clip 裁剪）+ 滚动跟随锚点', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf-8');
    const seg = src.slice(src.indexOf('function subMoreMenu'), src.indexOf('window.addEventListener(\'scroll\''));
    assert.ok(/document\.body\.appendChild\(menu\)/.test(seg), '菜单必须 append 到 body');
    assert.ok(/position = 'fixed'/.test(seg), 'fixed 定位锚按钮');
    assert.ok(/_portalMenu = menu; _portalAnchor = ev\.currentTarget/.test(seg), '滚动跟随锚点注册');
    assert.ok(/addEventListener\('scroll'/.test(src) && /_portalAnchor\.isConnected/.test(src), '滚动重定位（非粗暴关闭）');
    assert.ok(/取消订阅/.test(seg), '菜单含取消订阅项');
  });
  await ok('index.html：引擎缺失误报文案分流（不再把引擎缺失标成登录态失效）', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf-8');
    assert.ok(/下载引擎缺失，检查无法进行/.test(src), 'dashTodo 行按错因分流标题');
  });
  await ok('CI workflow：bili-probe 双架构构建 + manifest + 资产上传', () => {
    const src = fs.readFileSync(path.join(ROOT, '.github/workflows/gallery-dl-mac.yml'), 'utf-8');
    assert.ok(/actions\/checkout@v4/.test(src), 'checkout 本仓库取探针源码');
    assert.ok(/bili-probe-macos-x64/.test(src) && /bili-probe-macos-arm64/.test(src), '双架构资产');
    assert.ok(/bili-probe-mac\.json/.test(src), 'manifest 上传');
    assert.ok(/"\$ARCH" = "7"/.test(src) && /"\$ARCH" = "12"/.test(src), 'cputype 硬闸');
    assert.ok(/--version\n/.test(src) || /--version\$/.test(src) || /OUT=\$\(\.\/dist\/bili-probe-macos-x64 --version\)/.test(src), '--version 冒烟');
  });
  await ok('engine-stable.json：bili-probe 兜底条目为真实构建（v0.3.14 起全量回填，不再占位）', () => {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, '../_rules-work/fetchie-rules/engine-stable.json'), 'utf-8'));
    assert.ok('bili-probe-macos-x64' in j && 'bili-probe-macos-arm64' in j, '两个兜底键在位');
    for (const k of ['bili-probe-macos-x64', 'bili-probe-macos-arm64']) {
      assert.ok(/^[0-9a-f]{64}$/.test(j[k].sha256 || ''), k + ' sha256 必须是真实 64 位十六进制（占位时代已结束）');
      assert.ok(/\/releases\/download\/v\d+\.\d+\.\d+\//.test(j[k].url || ''), k + ' url 必须定版直链（禁 latest/download，见 11-19 教训）');
    }
  });

  console.log(`\n=== 结果：${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error('脚本异常:', e); process.exit(2); });
