// V08-01 打包核实（真窗·打包态）：直接启动 pkg 输出的 win-unpacked/Keepsake.exe，
// 核实随包资源在安装目录生效：
//   - resources/asr_plugins 两个 .py 被打包（无 __pycache__/*.pyc）
//   - resources/extension 11 个文件被打包
//   - 打包态 asr:engines 能找到随包插件脚本：把基准 venv 的 Scripts 前置到 PATH 模拟
//     「依赖已安装」环境，faster-whisper / sensevoice 应报就绪（若插件找不到会报「插件脚本缺失」）
//   - 打包版设置页引擎区正常渲染 3 行、无 JS 异常
// 用法: node verify_v08_packaged_resources.js [pkgDir]
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const PKG = process.argv[2] || 'D:/WorkBuddy-Workspace/2026-12-10-17-00-20/v0.8-w1/pkg-verify';
const UNPACKED = path.join(PKG, 'win-unpacked');
const EXE = path.join(UNPACKED, 'Keepsake.exe');
const BENCH_VENV_SCRIPTS = 'D:/WorkBuddy-Workspace/2026-12-10-17-00-20/v0.8-w1/bench/venv/Scripts';
const UD = path.join(os.tmpdir(), 'ks-pkg-rw-' + Date.now());
const PORT = 9402;
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 90000) {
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
    // 0) 包内文件静态核实
    const pluginsDir = path.join(UNPACKED, 'resources', 'asr_plugins');
    const extDir = path.join(UNPACKED, 'resources', 'extension');
    const pFiles = fs.existsSync(pluginsDir) ? fs.readdirSync(pluginsDir).sort() : [];
    const extWalk = [];
    (function walk(d, rel) { for (const n of fs.readdirSync(d).sort()) { const p = path.join(d, n); const r = rel ? rel + '/' + n : n; if (fs.statSync(p).isDirectory()) walk(p, r); else extWalk.push(r); } })(extDir, '');
    const asarSize = fs.existsSync(path.join(UNPACKED, 'resources', 'app.asar')) ? fs.statSync(path.join(UNPACKED, 'resources', 'app.asar')).size : -1;
    const pack = {
      exe: fs.existsSync(EXE),
      plugins: pFiles,
      noPycache: pFiles.every(f => !/\.pyc$/i.test(f)) && !fs.existsSync(path.join(pluginsDir, '__pycache__')),
      extCount: extWalk.length,
      extOk: extWalk.includes('manifest.json') && extWalk.includes('background.js') && extWalk.includes('popup.js') && extWalk.includes('options.js'),
      asarSize,
    };
    console.log('包内资源:', JSON.stringify(pack));
    checks.push(['① 打包产物含 asr_plugins 两个插件脚本且无 __pycache__/*.pyc', pack.exe === true && pFiles.length === 2 && pFiles.includes('asr_plugin_faster_whisper.py') && pFiles.includes('asr_plugin_sensevoice.py') && pack.noPycache === true]);
    checks.push(['② 打包产物含 extension 全部 11 个文件（manifest/background/popup/options 齐备）', pack.extCount === 11 && pack.extOk === true]);

    // 1) 启动打包版 exe（隔离 userData；PATH 前置基准 venv 模拟已装 Python 依赖）
    fs.mkdirSync(UD, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ outDir: path.join(UD, 'dl') }, null, 2));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.PATH = BENCH_VENV_SCRIPTS + ';' + (env.PATH || env.Path || '');
    env.PYTHONIOENCODING = 'utf-8';
    el = spawn(EXE, ['--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: UNPACKED, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 45 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
    if (!page) throw new Error('打包版 CDP 页面未就绪（exe 启动失败？）');
    const W = page.webSocketDebuggerUrl;

    const boot = await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 5000));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      await new Promise(r => setTimeout(r, 500));
      window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
      return JSON.stringify({ href: location.href, hasK: !!window.keepsake, proc: navigator.userAgent });
    })()`);
    const b = JSON.parse(boot);
    console.log('启动:', JSON.stringify(b));
    checks.push(['③ 打包版启动并加载页面，preload 注入 window.keepsake', b.hasK === true]);

    // 2) asr:engines 探测：随包插件在打包态可被找到（venv 依赖已装 → python 引擎 ready）
    const st = JSON.parse(await cdpEval(W, `(async () => {
      const r = await window.keepsake.asrEngines(true);
      return JSON.stringify({ active: r.active, engines: (r.engines || []).map(e => ({ id: e.id, ready: e.ready, reason: e.reason, device: e.device })), gpu: r.gpu });
    })()`));
    console.log('打包态 asr:engines:', JSON.stringify(st));
    const fw = (st.engines || []).find(e => e.id === 'faster-whisper') || {};
    const sv = (st.engines || []).find(e => e.id === 'sensevoice') || {};
    checks.push(['④ 打包态找到随包插件：faster-whisper 就绪（非「插件脚本缺失」）', fw.ready === true && !/插件脚本缺失/.test(fw.reason || '')]);
    checks.push(['⑤ 打包态找到随包插件：sensevoice 就绪（非「插件脚本缺失」）', sv.ready === true && !/插件脚本缺失/.test(sv.reason || '')]);

    // 3) 设置页引擎区渲染 3 行
    const ui = JSON.parse(await cdpEval(W, `(async () => {
      switchPage('settings'); await new Promise(r => setTimeout(r, 1500));
      try { switchSet('set-asr'); } catch (e) {}
      await new Promise(r => setTimeout(r, 2500));
      const host = document.getElementById('asrEngineList');
      const html = host ? host.innerHTML : '';
      return JSON.stringify({ n: host ? host.querySelectorAll('.model').length : -1, hasSwitch: /switchAsrEngine\\(/.test(html), hasExport: /exportAsrPlugins/.test(html), errs: window.__errs });
    })()`));
    console.log('打包版引擎区:', JSON.stringify(ui));
    checks.push(['⑥ 打包版设置页引擎区渲染 3 行 + 切换/导出按钮 + 无 JS 异常', ui.n === 3 && ui.hasSwitch === true && ui.hasExport === true && (ui.errs || []).length === 0]);

    let ok = 0;
    for (const [name, pass] of checks) { console.log((pass ? '[PASS] ' : '[FAIL] ') + name); if (pass) ok++; }
    console.log(ok + '/' + checks.length);
    try { el.kill(); } catch (e) {}
    await sleep(1200);
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
    process.exit(ok === checks.length ? 0 : 1);
  } catch (e) {
    console.log('FATAL ' + (e && e.stack || e));
    try { if (el) el.kill(); } catch (e2) {}
    process.exit(1);
  }
})();
