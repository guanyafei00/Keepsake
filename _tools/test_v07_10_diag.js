// V07-10c 脱敏诊断包（先红后绿）：密钥串/原路径绝不出现 + IPC/UI 契约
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
  const diag = require('../app/lib/diagbundle.js');

  const OUTDIR = 'D:\\\\Private\\\\MediaVault';
  const HOME = 'C:\\\\Users\\\\zhangsan';
  const settings = {
    outDir: OUTDIR, backupDir: OUTDIR, engineAutoUpdate: true, aiUrl: 'http://127.0.0.1:11434',
    aiKey: 'sk-secret-123456', bridgeDeviceKey: 'DEVKEY-abcdef', cookieBrowser: 'chrome',
    notifyRemote: { token: 'rm-token-xyz' }, recycleRetainDays: 30,
  };

  await t('① 密钥名键值一律打码（key/token/device/cookie，含嵌套）', () => {
    const { json } = diag.buildDiagBundle({ version: '0.7.0', platform: 'win32', arch: 'x64', settings, engines: [], logTail: '', redactPaths: [OUTDIR, HOME] });
    assert.ok(!json.includes('sk-secret-123456'), 'aiKey 值不出现');
    assert.ok(!json.includes('DEVKEY-abcdef'), 'bridgeDeviceKey 值不出现');
    assert.ok(!json.includes('rm-token-xyz'), 'notifyRemote.token 值不出现');
    assert.ok(/"aiKey": "\[redacted\]"/.test(json), 'aiKey 键在、值打码（键名无信息量）');
    assert.ok(/"token": "\[redacted\]"/.test(json), '嵌套 token 值打码');
    assert.ok(/"cookieBrowser": "chrome"/.test(json), '无害设置名（值=浏览器名）正常保留');
  });

  await t('② 路径整串脱敏（outDir/home）+ 版本/引擎/日志在场', () => {
    const { json } = diag.buildDiagBundle({
      version: '0.7.0', platform: 'win32', arch: 'x64', settings, engines: [{ engine: 'yt-dlp', ok: true, version: '2026.12.28', ms: 210 }],
      logTail: '[12:00:00] [info] [boot] 下载目录 ' + OUTDIR + ' 就绪；home=' + HOME,
      redactPaths: [OUTDIR, HOME],
    });
    assert.ok(!json.includes(OUTDIR), 'outDir 原串不出现');
    assert.ok(!json.includes(HOME), 'home 原串不出现');
    assert.ok(json.includes('[PATH1]') && json.includes('[PATH2]'), '占位符替换');
    assert.ok(/"version": "0\.7\.0"/.test(json), '应用版本在场');
    assert.ok(/"engine": "yt-dlp"/.test(json) && /2026\.12\.28/.test(json), '引擎版本在场');
    assert.ok(/generatedAt/.test(json), '时间戳在场');
  });

  await t('③ 引擎明细只留白名单字段（detail 截断）', () => {
    const { bundle } = diag.buildDiagBundle({
      version: '0.7.0', platform: 'darwin', settings: {},
      engines: [{ engine: 'ffmpeg', ok: false, detail: 'spawn ENOENT ' + HOME + '\\\\x.exe', extraJunk: 'junk', fn: () => {} }, 'junk-entry', null],
      redactPaths: [HOME],
    });
    assert.strictEqual(bundle.engines.length, 1, '坏条目剔除');
    const e = bundle.engines[0];
    assert.deepStrictEqual(Object.keys(e).sort(), ['detail', 'engine', 'ms', 'ok', 'version'], '字段白名单');
    assert.ok(!JSON.stringify(bundle).includes(HOME), 'detail 内路径也脱敏');
    assert.ok(!JSON.stringify(bundle).includes('extraJunk'), '垃圾字段不入包');
  });

  await t('④ 契约：diag:export 注册 + preload 暴露 + about 卡按钮 + 基线 188', () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'main.js'), 'utf8');
    assert.ok(/'diag:export'/.test(mainSrc), 'main 注册 diag:export');
    assert.ok(/diagbundle/.test(mainSrc), 'main 用 diagbundle');
    const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'preload.js'), 'utf8');
    assert.ok(preloadSrc.includes('diagExport:'), 'preload 暴露 diagExport');
    const html = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');
    assert.ok(/exportDiagBundle\(\)/.test(html), 'about 卡有导出按钮');
    const ui = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8');
    assert.ok(/async function exportDiagBundle/.test(ui), 'UI 函数存在');
    const bl = fs.readFileSync(path.join(__dirname, '..', '_tools', 'ipc_channels_baseline.txt'), 'utf8');
    assert.ok(/diag:export/.test(bl), '基线含 diag:export');
  });

  console.log('\n===== V07-10c 诊断包 ' + pass + '/' + (pass + fail) + ' =====');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); process.exit(1); });
