// V08 应用内获取随包资源 真窗端到端：
//   浏览器插件桥卡片「下载浏览器插件包（zip）」按钮 + 转写引擎区「导出插件脚本（.py）」按钮
//   preload 暴露 bridgeDownloadExt / asrExportPlugins；页面函数存在；全程无 JS 异常。
//   （原生保存对话框不在 CDP 里点击——保存流程由 test_v08_inapp_assets.js 注入对话框覆盖。）
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const SRC_UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-kbrepro-ud';
const UD = path.join(os.tmpdir(), 'ks-inapp-rw-' + Date.now());
const PORT = 9398;
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 60000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 600)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}

(async () => {
  let el = null;
  try {
    fs.mkdirSync(UD, { recursive: true });
    if (fs.existsSync(SRC_UD)) {
      fs.cpSync(SRC_UD, UD, { recursive: true, filter: s => !/Cache|GPU|Dawn|Dictionaries|Code Cache|blob_storage|Partitions|IndexedDB|Local Storage|Session Storage|Shared Storage|WebStorage/.test(s) });
    } else {
      fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ outDir: path.join(UD, 'dl') }, null, 2));
    }
    fs.mkdirSync(path.join(UD, 'engines', 'whisper'), { recursive: true });
    fs.writeFileSync(path.join(UD, 'engines', 'whisper', process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'), 'stub');

    const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
    delete env.ELECTRON_RUN_AS_NODE;
    const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
    if (!page) throw new Error('CDP 页面未就绪');
    const W = page.webSocketDebuggerUrl;

    const boot = await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 4000));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
      return JSON.stringify({
        api: typeof window.keepsake.bridgeDownloadExt === 'function' && typeof window.keepsake.asrExportPlugins === 'function',
        fn: typeof downloadExtensionPkg === 'function' && typeof exportAsrPlugins === 'function'
      });
    })()`);
    const b = JSON.parse(boot);
    checks.push(['⓪ preload 暴露 bridgeDownloadExt / asrExportPlugins，页面函数 downloadExtensionPkg / exportAsrPlugins 已定义', b.api === true && b.fn === true]);

    // ① 设置页「AI 与集成 → 浏览器插件桥」：下载插件包按钮
    const card = JSON.parse(await cdpEval(W, `(async () => {
      switchPage('settings'); await new Promise(r => setTimeout(r, 1500));
      try { switchSet('set-bridge'); } catch (e) {}
      await new Promise(r => setTimeout(r, 1200));
      const btn = [...document.querySelectorAll('button')].find(x => (x.textContent || '').includes('下载浏览器插件包'));
      const hint = btn ? (btn.parentElement ? btn.parentElement.textContent : '') : '';
      return JSON.stringify({
        found: !!btn,
        onclick: btn ? (btn.getAttribute('onclick') || '') : '',
        hint: /chrome:\\/\\/extensions/.test(hint),
        note: /软件内直接保存|不用去 GitHub/.test(document.body.innerText || '')
      });
    })()`));
    console.log('桥卡片:', JSON.stringify(card));
    checks.push(['① 浏览器插件桥卡片有「下载浏览器插件包（zip）」按钮，onclick=downloadExtensionPkg()，旁注解压安装提示', card.found === true && card.onclick === 'downloadExtensionPkg()' && card.hint === true]);

    // ② 设置页转写引擎区：导出插件脚本按钮
    const eng = JSON.parse(await cdpEval(W, `(async () => {
      try { switchSet('set-asr'); } catch (e) {}
      await new Promise(r => setTimeout(r, 1500));
      const host = document.getElementById('asrEngineList');
      const html = host ? host.innerHTML : '';
      const btn = host ? [...host.querySelectorAll('button')].find(x => (x.textContent || '').includes('导出插件脚本')) : null;
      return JSON.stringify({ has: !!btn, onclick: btn ? (btn.getAttribute('onclick') || '') : '', n: host ? host.querySelectorAll('.model').length : -1, hadBtn: /导出插件脚本/.test(html) });
    })()`));
    console.log('设置页引擎区:', JSON.stringify(eng));
    checks.push(['② 设置页转写引擎区渲染 3 个引擎 + 「导出插件脚本（.py）」按钮 onclick=exportAsrPlugins()', eng.n === 3 && eng.has === true && eng.onclick === 'exportAsrPlugins()']);

    // ③ 转写页引擎区同步出现导出按钮 + 无 JS 异常
    const tr = JSON.parse(await cdpEval(W, `(async () => {
      switchPage('trans'); await new Promise(r => setTimeout(r, 1800));
      const h = document.getElementById('transEngines');
      const btn = h ? [...h.querySelectorAll('button')].find(x => (x.textContent || '').includes('导出插件脚本')) : null;
      return JSON.stringify({ has: !!btn && (btn.getAttribute('onclick') || '') === 'exportAsrPlugins()', errs: window.__errs });
    })()`));
    console.log('转写页引擎区:', JSON.stringify(tr));
    checks.push(['③ 转写文稿页引擎区同样有导出脚本按钮且全程无 JS 异常', tr.has === true && (tr.errs || []).length === 0]);

    let ok = 0;
    for (const [name, pass] of checks) { console.log((pass ? '[PASS] ' : '[FAIL] ') + name); if (pass) ok++; }
    console.log(ok + '/' + checks.length);
    try { el.kill(); } catch (e) {}
    await sleep(800);
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
    process.exit(ok === checks.length ? 0 : 1);
  } catch (e) {
    console.error('FATAL', e);
    try { if (el) el.kill(); } catch (e2) {}
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e3) {}
    process.exit(1);
  }
})();
