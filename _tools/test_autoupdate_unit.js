#!/usr/bin/env node
// autoupdate 确定性单测（审查第三批 CI P2：从 test_autoupdate_platform.js live 文件拆出
// mock 部分进阻断集；live 文件只留真联网 checkAll 与真平台 where.exe 探测）。
// 全离线：platform/arch 用 defineProperty 注入，清单用 deps mock，不碰网络。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const mp = require('../app/lib/manifest_pin');   // P1② mock 清单 pin 注入
const pinsFor = (name, j) => ({ releaseTag: 'v0.4.5', manifests: { [name]: mp.manifestDigest(name, j) } });
const GDL_MAC = { version: 'v1.32.22', x64: { asset: 'gallery-dl-macos-x64', sha256: 'a'.repeat(64) }, arm64: { asset: 'gallery-dl-macos-arm64', sha256: 'b'.repeat(64) } };
const GDL_LEGACY = { version: 'v1.32.22', sha256: 'c'.repeat(64) };
const FF_MAC = { version: '6.1.1', x64: { asset: 'ffmpeg-macos-x64', sha256: 'f'.repeat(64) }, arm64: { asset: 'ffmpeg-macos-arm64', sha256: '0'.repeat(64) } };
let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
function loadAu(platform, arch) {
  Object.defineProperty(process, 'platform', { value: platform });
  if (arch) Object.defineProperty(process, 'arch', { value: arch });
  delete require.cache[require.resolve('../app/lib/autoupdate.js')];
  return require('../app/lib/autoupdate.js');
}

(async () => {
  const origPlatform = process.platform, origArch = process.arch;
  // ===== darwin x64 =====
  const au = loadAu('darwin', 'x64');
  await ok('_isMac()=true / binName mac 无后缀', () => {
    assert.strictEqual(au._isMac(), true);
    assert.strictEqual(au._binName('yt-dlp.exe'), 'yt-dlp');
    assert.strictEqual(au._binName('gallery-dl.exe'), 'gallery-dl');
  });
  await ok('allowlist mac：官方 yt-dlp_macos 放行、陌生域拒、codeberg .exe 拒', () => {
    assert.ok(au.validateEngineUrl('yt-dlp', 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.01/yt-dlp_macos', 'stable'));
    assert.ok(!au.validateEngineUrl('yt-dlp', 'https://evil.example/yt-dlp_macos', 'stable'));
    assert.ok(!au.validateEngineUrl('gallery-dl', 'https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.20/gallery-dl.exe', 'stable'));
    assert.ok(au.validateEngineUrl('gallery-dl', 'https://github.com/guanyafei00/Keepsake/releases/download/v0.3.12/gallery-dl-macos-x64', 'stable'));
  });
  await ok('probeEngine：无引擎文件返回带 error 的负例', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'au-unit-'));
    au.configure({ binDir: tmp });
    const p = await au.probeEngine('yt-dlp');
    assert.strictEqual(p.version, null);
    assert.ok(/不存在/.test(p.error), 'error=' + p.error);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await ok('latestGalleryDlMac：双架构 manifest 按 x64 取条目', async () => {
    const r = await au._latestGalleryDlMac({
      getJson: async () => GDL_MAC,
      stable: async () => ({}), pins: pinsFor('gallery-dl-mac.json', GDL_MAC),
    });
    assert.strictEqual(r.url, 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.5/gallery-dl-macos-x64');   // P1② pinTag 版本化基址
    assert.strictEqual(r.sha256, 'a'.repeat(64));
  });
  await ok('latestGalleryDlMac：旧单资产格式兼容（x64）', async () => {
    const r = await au._latestGalleryDlMac({
      getJson: async () => GDL_LEGACY,
      stable: async () => ({}), pins: pinsFor('gallery-dl-mac.json', GDL_LEGACY),
    });
    assert.strictEqual(r.url, 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.5/gallery-dl-macos');
  });
  await ok('latestGalleryDlMac：manifest 404 → engine-stable 固定 tag 兜底；两路全断抛错', async () => {
    const r = await au._latestGalleryDlMac({
      getJson: async () => { throw new Error('HTTP 404'); },
      stable: async () => ({ 'gallery-dl-macos-x64': { version: 'v1.32.22', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.3.12/gallery-dl-macos-x64', sha256: 'e'.repeat(64) } }),
    });
    assert.strictEqual(r.sha256, 'e'.repeat(64));
    await assert.rejects(() => au._latestGalleryDlMac({ getJson: async () => { throw new Error('404'); }, stable: async () => ({}) }));
  });
  await ok('normFfVer：ffmpeg 版本行归一', () => {
    assert.strictEqual(au._normFfVer('ffmpeg version 6.1.1 Copyright (c) 2000-2023'), '6.1.1');
    assert.strictEqual(au._normFfVer('ffmpeg version n6.1.1-static Copyright'), '6.1.1');
    assert.strictEqual(au._normFfVer('ffmpeg version 7.1-essentials_build'), '7.1');
    assert.strictEqual(au._normFfVer(''), null);
  });
  await ok('allowlist ffmpeg mac：Keepsake 双架构放行、eugeneware 上游拒', () => {
    assert.ok(au.validateEngineUrl('ffmpeg', 'https://github.com/guanyafei00/Keepsake/releases/latest/download/ffmpeg-macos-x64', 'stable'));
    assert.ok(!au.validateEngineUrl('ffmpeg', 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/ffmpeg-darwin-x64', 'stable'));
  });
  await ok('latestFfmpegMac：manifest / stable 兜底 / 两路全断', async () => {
    const r = await au._latestFfmpegMac({
      getJson: async () => FF_MAC,
      stable: async () => ({}), pins: pinsFor('ffmpeg-mac.json', FF_MAC),
    });
    assert.strictEqual(r.sha256, 'f'.repeat(64));
    const r2 = await au._latestFfmpegMac({
      getJson: async () => { throw new Error('HTTP 404'); },
      stable: async () => ({ 'ffmpeg-macos-x64': { version: '6.1.1', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.3.13/ffmpeg-macos-x64', sha256: 'ebdddc936f61e14049a2d4b549a412b8a40deeff6540e58a9f2a2da9e6b18894' } }),
    });
    assert.strictEqual(r2.version, '6.1.1');
    await assert.rejects(() => au._latestFfmpegMac({ getJson: async () => { throw new Error('404'); }, stable: async () => ({}) }));
  });
  await ok('updateEngine：陌生 URL 被 allowlist 拒绝', async () => {
    await assert.rejects(() => au.updateEngine('yt-dlp', 'https://evil.example/yt-dlp_macos'), /not allowed/);
  });
  await ok('updateEngine 源契约：换装后 chmod + 隔离属性剥离 + 探测透出', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/lib/autoupdate.js'), 'utf8');
    assert.ok(/chmodSync\(exe, 0o755\)/.test(src));
    assert.ok(/com\.apple\.quarantine/.test(src) && /codesign/.test(src));
    assert.ok(/\/ffmpeg\/i\.test\(engine\)\s*\?\s*\['-version'\]/.test(src), 'ffmpeg 探测用 -version');
  });

  // ===== darwin arm64 =====
  const auArm = loadAu('darwin', 'arm64');
  await ok('arm64：manifest 按 arm64 取条目；legacy 单资产不落', async () => {
    const r = await auArm._latestGalleryDlMac({
      getJson: async () => GDL_MAC,
      stable: async () => ({}), pins: pinsFor('gallery-dl-mac.json', GDL_MAC),
    });
    assert.strictEqual(r.sha256, 'b'.repeat(64));
    await assert.rejects(() => auArm._latestGalleryDlMac({
      getJson: async () => GDL_LEGACY, pins: pinsFor('gallery-dl-mac.json', GDL_LEGACY),
      stable: async () => ({ 'gallery-dl-macos': { version: 'v1.32.22', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.3.12/gallery-dl-macos', sha256: 'd'.repeat(64) } }),
    }));
    const f = await auArm._latestFfmpegMac({
      getJson: async () => FF_MAC,
      stable: async () => ({}), pins: pinsFor('ffmpeg-mac.json', FF_MAC),
    });
    assert.strictEqual(f.sha256, '0'.repeat(64));
  });

  // ===== win32 命名（mock，不依赖宿主）=====
  const auWin = loadAu('win32', 'x64');
  await ok('win32：_isMac()=false / binName 加 .exe / sumsUrlFor 推导', () => {
    assert.strictEqual(auWin._isMac(), false);
    assert.strictEqual(auWin._binName('yt-dlp'), 'yt-dlp.exe');
    assert.strictEqual(
      auWin.sumsUrlFor('yt-dlp.exe', 'https://github.com/yt-dlp/yt-dlp-master-builds/releases/download/2026.12.01/yt-dlp.exe'),
      'https://github.com/yt-dlp/yt-dlp-master-builds/releases/download/2026.12.01/SHA2-256SUMS');
    assert.strictEqual(auWin.parseEngineSha('a'.repeat(64) + '  yt-dlp.exe\n', 'yt-dlp.exe'), 'a'.repeat(64));
  });

  Object.defineProperty(process, 'platform', { value: origPlatform });
  Object.defineProperty(process, 'arch', { value: origArch });
  delete require.cache[require.resolve('../app/lib/autoupdate.js')];

  // ===== 静态契约（原 live 文件 C 组，修正过期断言后进阻断）=====
  await ok('engines_boot：mac 五件套 + bili-probe/whisper 链 + 装后加固/探测闸', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/lib/engines_boot.js'), 'utf8');
    assert.ok(/\['yt-dlp', 'ffmpeg', 'gallery-dl', 'bili-probe', 'whisper'\]/.test(src), 'mac all 列表五件套');
    assert.ok(/'bili-probe': \['--version'\]/.test(src));
    assert.ok(/bili-probe-mac\.json/.test(src) && /whisper-mac\.json/.test(src));
    assert.ok(/function macHarden/.test(src) && /安装后探测失败/.test(src));
    assert.ok(!/\{ headers: HDRS \}/.test(src), '嵌套 headers bug 清零');
  });
  await ok('bili_probe.py --version / queue engineState 含 bili-probe / main boot 重试', () => {
    const bp = fs.readFileSync(path.join(ROOT, 'app/tools/bili_probe.py'), 'utf8');
    assert.ok(/--version/.test(bp) && /PROBE_VERSION/.test(bp));
    const q = fs.readFileSync(path.join(ROOT, 'app/lib/queue.js'), 'utf8');
    assert.ok(/\['yt-dlp', 'gallery-dl', 'ffmpeg', 'bili-probe'\]/.test(q));
    const main = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8');
    assert.ok(/for \(let i = 0; i < 3; i\+\+\)/.test(main) && /60 : 120\) \* 1000/.test(main));
  });
  await ok('CI workflow：bili-probe/whisper 双架构 + manifest + cputype 闸 + checkout pin SHA', () => {
    const src = fs.readFileSync(path.join(ROOT, '.github/workflows/gallery-dl-mac.yml'), 'utf8');
    assert.ok(/actions\/checkout@[0-9a-f]{40}/.test(src), 'checkout pin commit SHA');
    assert.ok(/bili-probe-macos-x64/.test(src) && /whisper-macos-arm64/.test(src));
    assert.ok(/bili-probe-mac\.json/.test(src) && /whisper-mac\.json/.test(src));
    assert.ok(/"\$ARCH" = "7"/.test(src) && /"\$ARCH" = "12"/.test(src));
  });

  console.log(`\n=== autoupdate unit: ${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('脚本异常:', e); process.exit(2); });
