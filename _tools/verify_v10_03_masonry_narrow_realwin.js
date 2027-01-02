// 真窗验证：V10-02 masonry ≤1100px 单列缩窗重测 + V10-03 插件与权限块冒烟（2027-01-02）
// window.resizeTo 在渲染进程是 no-op、本机 Electron 不暴露 Browser.getWindowForTarget——
// 改用 main.js 的 E2E 钩子 KEEPSAKE_WIN_W/H 指定初始窗口尺寸，分三段隔离会话验证：
//   S1 宽 1400：系统设置段两列；S2 窄 1000：守护/系统段单列 + 无重叠 + ASR 插件块渲染 + 「仅随包」点击往返；S3 宽 1400 复核。
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const APP = 'C:\\Users\\GG\\.dsh\\keepsake-audit\\v060\\Keepsake-main\\app';
const PORTS = [9371, 9374, 9375];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); });
function cdp(wsUrl, method, params, timeoutMs = 30000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('timeout: ' + method)); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.error) { rej(new Error('cdp ' + method + ': ' + (m.error.message || JSON.stringify(m.error)).slice(0, 200))); return; }
      if (m.result && m.result.exceptionDetails) { rej(new Error('eval exception: ' + ((m.result.exceptionDetails.exception || {}).description || '').slice(0, 300))); return; }
      const r = m.result || {};
      if (r.result && (r.result.value !== undefined || r.result.objectId !== undefined)) res(r.result.value);
      else res(r); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
const evalJs = (ws, expr, timeoutMs) => cdp(ws, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, timeoutMs);

const SNAP_FN = `(() => {
  window.__snap = () => {
    const out = { w: window.innerWidth, segs: [] };
    for (const seg of document.querySelectorAll('.rv-set-content')) {
      if (seg.offsetParent === null) continue;   // 隐藏段 computed grid-template-columns 不解析（仍是 repeat() 原文）
      const cs = getComputedStyle(seg);
      const cols = cs.gridTemplateColumns.split(' ').filter(Boolean).length;
      const slots = [...seg.querySelectorAll(':scope > .rv-set-slot')].filter(s => s.offsetParent !== null);
      const cards = slots.map(s => { const c = s.querySelector('.setCard') || s; const r = c.getBoundingClientRect(); return { id: s.dataset.setSlot || '', l: Math.round(r.left), t: Math.round(r.top), b: Math.round(r.bottom), w: Math.round(r.width) }; });
      let overlaps = 0;
      for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
        const a = cards[i], b = cards[j];
        if (Math.abs(a.l - b.l) < 30 && a.t < b.b - 2 && b.t < a.b - 2) overlaps++;
      }
      out.segs.push({ cols, n: cards.length, overlaps });
    }
    return out;
  };
  return true;
})()`;

async function startSession(port, winW, ud) {
  try { fs.rmSync(ud, { recursive: true, force: true }); } catch (e) {}
  const env = { ...process.env, KEEPSAKE_E2E: '1', KEEPSAKE_WIN_W: String(winW) }; delete env.ELECTRON_RUN_AS_NODE;
  const el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'),
    ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + port, '--user-data-dir=' + ud],
    { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    try { const ts = await getJson('http://127.0.0.1:' + port + '/json/list'); page = (ts || []).find(t => t.type === 'page'); if (page) break; } catch (e) {}
  }
  if (!page) { try { el.kill(); } catch (e) {} throw new Error('NO PAGE port=' + port); }
  const ws = page.webSocketDebuggerUrl;
  await evalJs(ws, `(async () => {
    await new Promise(r => setTimeout(r, 3500));
    document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
    await new Promise(r => setTimeout(r, 800));
    window.__errs = []; window.addEventListener('error', e => window.__errs.push(String(e.message)));
    ${SNAP_FN}
    return true;
  })()`, 40000);
  return { el, ws, port, ud };
}
const stopSession = s => { try { s.el.kill(); } catch (e) {} try { fs.rmSync(s.ud, { recursive: true, force: true }); } catch (e) {} };

(async () => {
  const checks = [];
  let diag = '';
  try {
    // —— S1 宽 1400：系统设置段两列 ——
    const s1 = await startSession(PORTS[0], 1400, 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-v103-wide-ud');
    try {
      await evalJs(s1.ws, `(async () => { switchPage('settings'); await new Promise(r => setTimeout(r, 700)); return true; })()`);
      const wide = JSON.parse(await evalJs(s1.ws, `JSON.stringify(window.__snap())`));
      diag += 'S1 w=' + wide.w + ' cols=' + JSON.stringify(wide.segs.map(x => x.cols));
      checks.push(['S1 宽屏(1400)设置段两列（w=' + wide.w + '）',
        wide.w > 1100 && wide.segs.length > 0 && wide.segs.every(x => x.cols === 2), diag]);
    } finally { stopSession(s1); }

    // —— S2 窄 1000：单列 + 无重叠 + 插件块 + 开关往返 ——
    const s2 = await startSession(PORTS[1], 1000, 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-v103-narrow-ud');
    try {
      await evalJs(s2.ws, `(async () => { switchPage('guardian'); await new Promise(r => setTimeout(r, 500)); switchSet('set-asr'); await new Promise(r => setTimeout(r, 900)); return true; })()`);
      const narrowGuard = JSON.parse(await evalJs(s2.ws, `JSON.stringify(window.__snap())`));
      await evalJs(s2.ws, `(async () => { switchPage('settings'); await new Promise(r => setTimeout(r, 700)); return true; })()`);
      const narrowSys = JSON.parse(await evalJs(s2.ws, `JSON.stringify(window.__snap())`));
      await evalJs(s2.ws, `(async () => { switchPage('guardian'); await new Promise(r => setTimeout(r, 400)); switchSet('set-asr'); await new Promise(r => setTimeout(r, 800)); return true; })()`);
      const plugInfo = JSON.parse(await evalJs(s2.ws, `JSON.stringify({
        rows: document.querySelectorAll('#asrPlugins .asr-plug-row').length,
        count: (window._asrEngines && Array.isArray(window._asrEngines.plugins)) ? window._asrEngines.plugins.length : -1,
        proto: (window._asrEngines && window._asrEngines.pluginProtocol) || -1,
        hasChk: !!document.querySelector('#asrBuiltinOnlyChk') })`));
      await evalJs(s2.ws, `(async () => { const c = document.querySelector('#asrBuiltinOnlyChk'); if (!c) return false; c.click(); await new Promise(r => setTimeout(r, 1800)); return true; })()`);
      const togOn = JSON.parse(await evalJs(s2.ws, `JSON.stringify({ on: (window._asrEngines || {}).builtinOnly === true, chk: (document.querySelector('#asrBuiltinOnlyChk')||{}).checked === true })`));
      await evalJs(s2.ws, `(async () => {
        const log = [];
        const orig = window.setAsrBuiltinOnly;
        window.setAsrBuiltinOnly = async (on) => {
          const chkAtCall = (document.querySelector('#asrBuiltinOnlyChk')||{}).checked;
          let r = 'throw';
          try { await orig(on); r = 'done'; } catch (e) { r = 'ERR:' + e.message; }
          log.push({ on, chkAtCall, r, chkAfter: (document.querySelector('#asrBuiltinOnlyChk')||{}).checked, bi: (window._asrEngines||{}).builtinOnly });
        };
        const c = document.querySelector('#asrBuiltinOnlyChk'); if (!c) return false;
        c.click();
        await new Promise(r => setTimeout(r, 2200));
        await new Promise(r => setTimeout(r, 2500));
        log.push({ at: 'final', chk: (document.querySelector('#asrBuiltinOnlyChk')||{}).checked, bi: (window._asrEngines||{}).builtinOnly });
        window.setAsrBuiltinOnly = orig;
        window.__offLog = log;
        return true;
      })()`);
      const togOff = JSON.parse(await evalJs(s2.ws, `JSON.stringify({ off: (window._asrEngines || {}).builtinOnly === false, chk: (document.querySelector('#asrBuiltinOnlyChk')||{}).checked === false, log: window.__offLog || [] })`));
      const errs = await evalJs(s2.ws, `JSON.stringify((window.__errs || []).slice(0, 5))`);
      diag += ' | S2 w=' + narrowGuard.w + ' gCols=' + JSON.stringify(narrowGuard.segs.map(x => x.cols)) +
        ' sCols=' + JSON.stringify(narrowSys.segs.map(x => x.cols)) +
        ' gOver=' + JSON.stringify(narrowGuard.segs.map(x => x.overlaps)) + ' sOver=' + JSON.stringify(narrowSys.segs.map(x => x.overlaps)) +
        ' plug=' + JSON.stringify(plugInfo) + ' togOn=' + JSON.stringify(togOn) + ' togOff=' + JSON.stringify(togOff) + ' errs=' + errs;
      if (togOff.log && togOff.log.length) console.log('OFFLOG ' + JSON.stringify(togOff.log));
      checks.push(['S2 缩窗(1000)守护页单列（w=' + narrowGuard.w + '）',
        narrowGuard.w <= 1100 && narrowGuard.segs.length > 0 && narrowGuard.segs.every(x => x.cols === 1)]);
      checks.push(['S2 缩窗(1000)系统页单列', narrowSys.segs.length > 0 && narrowSys.segs.every(x => x.cols === 1)]);
      checks.push(['S2 缩窗无卡重叠（守护 ' + narrowGuard.segs.map(x => x.overlaps).join('/') + '，系统 ' + narrowSys.segs.map(x => x.overlaps).join('/') + '）',
        narrowGuard.segs.every(x => x.overlaps === 0) && narrowSys.segs.every(x => x.overlaps === 0)]);
      checks.push(['S2 插件块渲染（行数=' + plugInfo.rows + ' 清单=' + plugInfo.count + ' 协议=v' + plugInfo.proto + ' 开关在=' + plugInfo.hasChk + '）',
        plugInfo.rows === 4 && plugInfo.count === 4 && plugInfo.proto === 2 && plugInfo.hasChk === true]);
      checks.push(['S2 仅随包开关点击往返（on=' + togOn.on + '/' + togOn.chk + ' off=' + togOff.off + '/' + togOff.chk + '）',
        togOn.on === true && togOn.chk === true && togOff.off === true && togOff.chk === true]);
      checks.push(['S2 0 JS 异常 ' + errs, errs === '[]']);
    } finally { stopSession(s2); }

    // —— S3 宽 1400 复核（另一个全新会话仍两列，排除偶发）——
    const s3 = await startSession(PORTS[2], 1400, 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-v103-wide2-ud');
    try {
      await evalJs(s3.ws, `(async () => { switchPage('settings'); await new Promise(r => setTimeout(r, 700)); return true; })()`);
      const wide2 = JSON.parse(await evalJs(s3.ws, `JSON.stringify(window.__snap())`));
      checks.push(['S3 复核宽屏两列（w=' + wide2.w + '）', wide2.w > 1100 && wide2.segs.every(x => x.cols === 2)]);
    } finally { stopSession(s3); }
  } catch (e) { checks.push(['异常: ' + e.message, false]); }
  if (diag) console.log('DIAG ' + diag);
  let okc = 0;
  for (const [name, pass] of checks) { console.log((pass ? '[PASS]' : '[FAIL]') + ' ' + name); if (pass) okc++; }
  console.log(okc + '/' + checks.length);
  process.exit(okc === checks.length ? 0 : 1);
})();
