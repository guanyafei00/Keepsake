// V08-01a 真窗端到端：转写引擎适配器（引擎探测 / GPU 与 CPU 回退展示 / UI 切换落盘回显 / 不可用引擎拒绝 / 切回内置）
// 隔离 userData 副本 + PYTHONPATH 注入 stub faster_whisper 模块（让 python 引擎探测为就绪，不装真依赖）。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const SRC_UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-kbrepro-ud';
const UD = path.join(os.tmpdir(), 'ks-asr-rw-' + Date.now());
const PYSTUB = path.join(os.tmpdir(), 'ks-asr-pystub-' + Date.now());
const PORT = 9396;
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
    fs.mkdirSync(PYSTUB, { recursive: true });
    fs.writeFileSync(path.join(PYSTUB, 'faster_whisper.py'), '# stub module for Keepsake V08-01 realwin probe\n__version__ = "0.0-stub"\n');
    fs.cpSync(SRC_UD, UD, { recursive: true, filter: s => !/Cache|GPU|Dawn|Dictionaries|Code Cache|blob_storage|Partitions|IndexedDB|Local Storage|Session Storage|Shared Storage|WebStorage/.test(s) });
    // 让内置 whisper 引擎就绪（放一个占位 cli），并清掉历史 asrEngine 断言默认值
    fs.mkdirSync(path.join(UD, 'engines', 'whisper'), { recursive: true });
    fs.writeFileSync(path.join(UD, 'engines', 'whisper', process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'), 'stub');
    const sp = path.join(UD, 'settings.json');
    const st = JSON.parse(fs.readFileSync(sp, 'utf8'));
    delete st.asrEngine;
    fs.writeFileSync(sp, JSON.stringify(st, null, 2));

    const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', PYTHONPATH: PYSTUB };
    delete env.ELECTRON_RUN_AS_NODE;
    el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'),
      ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
      { cwd: APP, stdio: 'ignore', env });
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
      return JSON.stringify({ api: typeof window.keepsake.asrEngines === 'function' && typeof window.keepsake.asrSetEngine === 'function' });
    })()`);
    checks.push(['⓪ preload 暴露 asrEngines / asrSetEngine', JSON.parse(boot).api === true]);

    // ① enginesStatus 结构 + 探测结果
    const es = JSON.parse(await cdpEval(W, `(async () => { const st = await window.keepsake.asrEngines(); return JSON.stringify(st); })()`));
    const fw = (es.engines || []).find(e => e.id === 'faster-whisper');
    const sv = (es.engines || []).find(e => e.id === 'sensevoice');
    const wc = (es.engines || []).find(e => e.id === 'whisper-cpp');
    checks.push(['① asr:engines 返回 3 引擎，默认激活 whisper-cpp，GPU 字段齐备', (es.engines || []).length === 3 && es.active === 'whisper-cpp' && es.gpu && typeof es.gpu.backend === 'string']);
    checks.push(['② 探测：whisper 内置就绪且固定 CPU；faster-whisper 因 PYTHONPATH stub 就绪；sensevoice 缺依赖给出 pip 安装提示', wc.ready === true && wc.device === 'cpu' && /CPU/.test(wc.deviceReason || '') && fw.ready === true && fw.device === (es.gpu.backend !== 'none' && es.gpu.backend === 'cuda' ? 'cuda' : 'cpu') && sv.ready === false && /pip install funasr/.test(sv.reason || '')]);

    // ③ 设置页渲染引擎卡片
    const ui1 = JSON.parse(await cdpEval(W, `(async () => {
      switchPage('settings'); await new Promise(r => setTimeout(r, 1500));
      try { switchSet('set-asr'); } catch (e) {}
      await new Promise(r => setTimeout(r, 1200));
      const host = document.getElementById('asrEngineList');
      const html = host ? host.innerHTML : '';
      return JSON.stringify({ n: host ? host.querySelectorAll('.model').length : -1, hasCuda: /转写引擎（适配器）/.test(html), fwReady: /faster-whisper/.test(html), svHint: /pip install funasr/.test(html), hasSwitch: /switchAsrEngine\\('faster-whisper'\\)/.test(html), activeTxt: /使用中/.test(html), hasRecheck: /loadAsrEngines\\(true\\)/.test(html) });
    })()`));
    console.log('设置页引擎区:', JSON.stringify(ui1));
    checks.push(['③ 设置页引擎区渲染 3 行：含 GPU/CPU 说明、faster-whisper 切换按钮、sensevoice 安装提示、重新检测按钮', ui1.n === 3 && ui1.hasCuda === true && ui1.fwReady === true && ui1.svHint === true && ui1.hasSwitch === true && ui1.activeTxt === true && ui1.hasRecheck === true]);

    // ④ 点击「切换」faster-whisper：生效 + 落盘 + 回显
    const sw1 = JSON.parse(await cdpEval(W, `(async () => {
      const b = [...document.querySelectorAll('#asrEngineList button')].find(x => (x.getAttribute('onclick') || '').includes('faster-whisper'));
      if (!b) return JSON.stringify({ clicked: false });
      b.click();
      await new Promise(r => setTimeout(r, 2500));
      const st = await window.keepsake.asrEngines();
      const html = (document.getElementById('asrEngineList') || {}).innerHTML || '';
      return JSON.stringify({ clicked: true, active: st.active, toasts: [...document.querySelectorAll('.toast-card')].map(c => c.innerText.replace(/\\s+/g, ' ').slice(0, 100)), cur: /当前引擎/.test(html) });
    })()`));
    console.log('切换 faster-whisper:', JSON.stringify(sw1));
    const d1 = JSON.parse(fs.readFileSync(sp, 'utf8'));
    checks.push(['④ UI 点击切换 faster-whisper：激活生效 + toast 提示 + 当前引擎标记', sw1.clicked === true && sw1.active === 'faster-whisper' && (sw1.toasts || []).some(t => /已切换转写引擎/.test(t)) && sw1.cur === true]);
    checks.push(['⑤ 磁盘 settings.json 落盘 asrEngine=faster-whisper', d1.asrEngine === 'faster-whisper']);

    // ⑥ 尝试切到不可用引擎（sensevoice）：被拒绝，当前引擎不变
    const sw2 = JSON.parse(await cdpEval(W, `(async () => {
      switchAsrEngine('sensevoice');
      await new Promise(r => setTimeout(r, 1500));
      const st = await window.keepsake.asrEngines();
      return JSON.stringify({ active: st.active, toasts: [...document.querySelectorAll('.toast-card')].map(c => c.innerText.replace(/\\s+/g, ' ').slice(0, 160)) });
    })()`));
    console.log('切 sensevoice:', JSON.stringify(sw2));
    const d2 = JSON.parse(fs.readFileSync(sp, 'utf8'));
    checks.push(['⑥ 切换不可用引擎被拒：toast 透出安装提示，active/磁盘保持 faster-whisper', sw2.active === 'faster-whisper' && (sw2.toasts || []).some(t => /切换失败/.test(t) && /pip install funasr/.test(t)) && d2.asrEngine === 'faster-whisper']);

    // ⑦ 切回内置 whisper-cpp
    const sw3 = JSON.parse(await cdpEval(W, `(async () => {
      switchAsrEngine('whisper-cpp');
      await new Promise(r => setTimeout(r, 2000));
      const st = await window.keepsake.asrEngines();
      return JSON.stringify({ active: st.active, toasts: [...document.querySelectorAll('.toast-card')].map(c => c.innerText.replace(/\\s+/g, ' ').slice(0, 100)) });
    })()`));
    console.log('切回 whisper-cpp:', JSON.stringify(sw3));
    const d3 = JSON.parse(fs.readFileSync(sp, 'utf8'));
    checks.push(['⑦ 切回内置 whisper-cpp：active 与磁盘均恢复 whisper-cpp', sw3.active === 'whisper-cpp' && d3.asrEngine === 'whisper-cpp' && (sw3.toasts || []).some(t => /已切换转写引擎/.test(t))]);

    // ⑦b「重新检测」按钮：fresh 探测 IPC 可用 + 点击后卡片仍渲染 3 行、无异常
    const rc = JSON.parse(await cdpEval(W, `(async () => {
      switchPage('settings'); await new Promise(r => setTimeout(r, 800));
      try { switchSet('set-asr'); } catch (e) {}
      await new Promise(r => setTimeout(r, 800));
      const b = [...document.querySelectorAll('#asrEngineList button')].find(x => (x.getAttribute('onclick') || '').includes('loadAsrEngines(true)'));
      if (!b) return JSON.stringify({ clicked: false });
      b.click();
      await new Promise(r => setTimeout(r, 2500));
      const st = await window.keepsake.asrEngines(true);
      const host = document.getElementById('asrEngineList');
      return JSON.stringify({ clicked: true, n: host ? host.querySelectorAll('.model').length : -1, active: st.active, cnt: (st.engines || []).length });
    })()`));
    console.log('重新检测:', JSON.stringify(rc));
    checks.push(['⑦b 点「重新检测」：fresh 探测 IPC 返回 3 引擎、卡片仍渲染 3 行、无异常', rc.clicked === true && rc.n === 3 && rc.cnt === 3 && rc.active === 'whisper-cpp']);

    // ⑧ 转写页引擎区也渲染 + 无 JS 异常
    const tr = JSON.parse(await cdpEval(W, `(async () => {
      switchPage('trans'); await new Promise(r => setTimeout(r, 1800));
      const h = document.getElementById('transEngines');
      return JSON.stringify({ has: !!h && /转写引擎（适配器）/.test(h.innerHTML), errs: window.__errs });
    })()`));
    checks.push(['⑧ 转写文稿页引擎区同步渲染且全程无 JS 异常', tr.has === true && (tr.errs || []).length === 0]);

    let ok = 0;
    for (const [name, pass] of checks) { console.log((pass ? '[PASS] ' : '[FAIL] ') + name); if (pass) ok++; }
    console.log(ok + '/' + checks.length);
    el.kill();
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
    try { fs.rmSync(PYSTUB, { recursive: true, force: true }); } catch (e) {}
    process.exit(ok === checks.length ? 0 : 1);
  } catch (e) { console.log('ERR', e.message); if (el) el.kill(); process.exit(1); }
})();
