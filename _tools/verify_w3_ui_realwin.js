// W3 收尾真窗验证 v2：--disable-gpu --no-sandbox 启动 + Node22 原生 WebSocket CDP 注入
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const os = require('os');

const APP = path.join(__dirname, '..', 'app');
const PORT = 9333;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => {
  http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});

function cdpEval(wsUrl, expr, timeoutMs = 12000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('cdp timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id !== 1) return;
      clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) rej(new Error('eval exception: ' + JSON.stringify(m.result.exceptionDetails.exception && m.result.exceptionDetails.exception.description || m.result.exceptionDetails.text)));
      res(m.result && m.result.result ? m.result.result.value : m.result);
    };
    ws.onerror = e => { clearTimeout(t); rej(new Error('ws error')); };
  });
}

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'), ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + path.join(os.tmpdir(), 'ks-w3verify-ud')], { cwd: APP, stdio: 'ignore', env });
  const checks = [];
  try {
    let page = null;
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      try {
        const targets = await getJson('http://127.0.0.1:' + PORT + '/json/list');
        page = (targets || []).find(t => t.type === 'page');
        if (page) break;
      } catch (e) {}
    }
    if (!page) throw new Error('未找到页面 target');
    const expr = `(() => {
      const r = {};
      r.protectFile = typeof protectFile === 'function';
      r.syncQuotaBanner = typeof syncQuotaBanner === 'function';
      r.dFileOps = typeof dFileOps === 'function';
      try { const h = dFileOps({ path: 'D:\\\\x\\\\demo.mp4', name: 'demo.mp4', kind: 'video' }); r.protectBtn = h.includes('protectFile') && h.includes('保护'); r.trashStill = h.includes('trashFile'); } catch (e) { r.dFileOpsErr = String(e); }
      r.bannerCss = [...document.styleSheets].some(ss => { try { return [...ss.cssRules].some(x => x.selectorText && x.selectorText.includes('.quota-banner')); } catch (e) { return false; } });
      r.storageApi = !!(window.keepsake && window.keepsake.storageSetProtected);
      return JSON.stringify(r);
    })()`;
    const val = await cdpEval(page.webSocketDebuggerUrl, expr);
    const r = typeof val === 'string' ? JSON.parse(val) : val;
    checks.push(['protectFile 全局可达', r.protectFile === true]);
    checks.push(['syncQuotaBanner 全局可达', r.syncQuotaBanner === true]);
    checks.push(['dFileOps 渲染含保护按钮', r.protectBtn === true]);
    checks.push(['删除按钮仍在', r.trashStill === true]);
    checks.push(['quota-banner CSS 已加载', r.bannerCss === true]);
    checks.push(['storageSetProtected API 可用', r.storageApi === true]);
    if (r.dFileOpsErr) console.log('dFileOps err:', r.dFileOpsErr);
  } catch (e) {
    checks.push(['真窗 CDP 验证', false]);
    console.log('verify error:', e.message);
  } finally {
    try { el.kill(); } catch (e) {}
  }
  let ok = 0;
  for (const [n, p] of checks) { console.log((p ? '[PASS]' : '[FAIL]') + ' ' + n); if (p) ok++; }
  console.log(ok + '/' + checks.length);
  process.exit(ok === checks.length ? 0 : 1);
})();
