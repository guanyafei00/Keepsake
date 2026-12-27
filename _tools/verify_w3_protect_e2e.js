// W3 收尾② 端到端：真窗内调 protectFile → settingsGet 校验保护清单落盘
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const os = require('os');

const APP = path.join(__dirname, '..', 'app');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => {
  http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
function cdpEval(wsUrl, expr, timeoutMs = 15000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id !== 1) return;
      clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) console.log('eval exc:', JSON.stringify(m.result.exceptionDetails).slice(0, 400));
      res(m.result && m.result.result ? m.result.result.value : m.result);
    };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'), ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=9336', '--user-data-dir=' + path.join(os.tmpdir(), 'ks-w3verify-ud')], { cwd: APP, stdio: 'ignore', env });
  try {
    let page = null;
    for (let i = 0; i < 30; i++) {
      await sleep(1000);
      try { const ts = await getJson('http://127.0.0.1:9336/json/list'); page = (ts || []).find(t => t.type === 'page'); if (page) break; } catch (e) {}
    }
    if (!page) throw new Error('no page');
    const expr = `(async () => {
      await protectFile('D:\\\\x\\\\demo.mp4');
      const s = await window.keepsake.settingsGet();
      return JSON.stringify(s);
    })()`;
    const val = await cdpEval(page.webSocketDebuggerUrl, expr);
    const s = JSON.parse(val);
    const paths = Array.isArray(s.storageProtected) ? s.storageProtected : [];
    console.log('storageProtected:', JSON.stringify(paths));
    console.log('含 demo.mp4:', paths.some(p => String(p).includes('demo.mp4')) ? 'YES' : 'NO');
  } catch (e) { console.log('err:', e.message); }
  finally { try { el.kill(); } catch (e) {} }
  process.exit(0);
})();
