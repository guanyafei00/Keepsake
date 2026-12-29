// V07-10a 引擎本地导入版本回显（先红后绿）：
// ① installLocalEngine 成功路径回传 version（探测 out/err 首行，≤80 字符）；
// ② 注入 probeImpl 返回 bool（hermetic 契约）时 version=null 不断链；
// ③ UI 契约：pickLocalEngine toast 显版本。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' — ' + e.message); }
}

(async () => {
  const boot = require('../app/lib/engines_boot.js');

  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-10a-'));
  const mkExe = (name) => {
    const p = path.join(TMP, name);
    if (process.platform === 'win32') fs.writeFileSync(p, 'process.exit(0);\n//' + 'a'.repeat(600 * 1024));
    else { fs.writeFileSync(p, '#!/bin/sh\nexit 0\n' + '#'.repeat(600 * 1024)); fs.chmodSync(p, 0o755); }
    return p;
  };

  await t('① installLocalEngine 回传 version（探测输出首行）', async () => {
    const src = mkExe('gd.exe');
    const r = await boot.installLocalEngine({ engine: 'gallery-dl', src, destDir: path.join(TMP, 'e1'), platform: 'win32',
      probeImpl: async () => ({ ok: true, out: '2026.12.28\n' }) });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.version, '2026.12.28', '版本=探测 stdout 首行');
  });

  await t('①b stderr 输出（部分工具 -version 走 stderr）也取版本', async () => {
    const src = mkExe('ff.exe');
    const r = await boot.installLocalEngine({ engine: 'ffmpeg', src, destDir: path.join(TMP, 'e2'), platform: 'win32',
      probeImpl: async () => ({ ok: true, err: 'ffmpeg version 7.1-20261201\nbuilt with: gcc' }) });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.version, 'ffmpeg version 7.1-20261201', '版本=stderr 首行');
  });

  await t('② probeImpl 返回 bool（hermetic 契约）时 version=null 不断链', async () => {
    const src = mkExe('ytdlp.exe');
    const r = await boot.installLocalEngine({ engine: 'yt-dlp', src, destDir: path.join(TMP, 'e3'), platform: 'win32',
      probeImpl: async () => true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.version, null, '拿不到输出→如实 null，不编造');
  });

  await t('③ 探测失败（size 闸前）不抛 version 相关错', async () => {
    const src = path.join(TMP, 'tiny.exe');
    fs.writeFileSync(src, Buffer.alloc(10, 1));   // 过小→大小闸拒绝
    const r = await boot.installLocalEngine({ engine: 'gallery-dl', src, destDir: path.join(TMP, 'e4'), platform: 'win32' });
    assert.strictEqual(r.ok, false);
    assert.ok(!('version' in r) || r.version == null);
  });

  await t('④ UI 契约：pickLocalEngine toast 显版本 + main 透传不改名', () => {
    const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8');
    assert.ok(/已安装 ✓.*version/.test(uiSrc), 'toast 含 version 回显');
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'main.js'), 'utf8');
    assert.ok(/installLocalEngine\(\{ engine, src: r\.filePaths\[0\], destDir: enginesDir \}\)/.test(mainSrc), 'main 调用点不破坏');
  });

  console.log('\n===== V07-10a 版本回显 ' + pass + '/' + (pass + fail) + ' =====');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); process.exit(1); });
