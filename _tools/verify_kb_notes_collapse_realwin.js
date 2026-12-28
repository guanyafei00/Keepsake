// 真窗验证：笔记 tab 折叠卡片 + 博主导航
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const APP = 'C:\\Users\\GG\\.dsh\\keepsake-audit\\v060\\Keepsake-main\\app';
const UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-kbrepro-ud';
const PORT = 9343;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 20000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { console.log('EVAL ERROR:', JSON.stringify(m.result.exceptionDetails).slice(0, 400)); rej(new Error('eval exception')); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'),
    ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
    { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); if (page) break; } catch (e) {}
  }
  if (!page) { console.log('NO PAGE'); el.kill(); process.exit(1); }
  const SETUP = `
    await new Promise(r => setTimeout(r, 3500));
    if (typeof switchPage === 'function') switchPage('knowledge');
    await new Promise(r => setTimeout(r, 300));
    if (typeof kbSetTab === 'function') kbSetTab('notes');
    await new Promise(r => setTimeout(r, 1200));
  `;
  const checks = [];
  // 1. 初始态：折叠（可见行数 ≤ 14*5=70）+ 导航条 14 chips
  let v = await cdpEval(page.webSocketDebuggerUrl, `(async () => { ${SETUP}
    return JSON.stringify({
      chips: document.querySelectorAll('.kb-nav .kb-nav-chip').length,
      rows: document.querySelectorAll('#page-knowledge .kb-note-row').length,
      collapsedHeads: document.querySelectorAll('#page-knowledge .kb-up-head[aria-expanded="false"]').length,
      heads: document.querySelectorAll('#page-knowledge .kb-up-head').length,
      previews: document.querySelectorAll('#page-knowledge .kb-more').length
    }); })()`, 25000);
  const s0 = JSON.parse(v);
  checks.push(['折叠默认态：chips=14', s0.chips === 14]);
  checks.push(['折叠默认态：可见行 ≤ 70（实际 ' + s0.rows + '）', s0.rows <= 70]);
  checks.push(['折叠默认态：组头 14 个全部 aria-expanded=false', s0.heads === 14 && s0.collapsedHeads === 14]);
  checks.push(['大组有「展开全部」按钮（≥2 个）', s0.previews >= 2]);
  // 2. 点导航 chip 跳转 Misamisaaa_a（gi=13）→ 该组展开且滚到组头
  v = await cdpEval(page.webSocketDebuggerUrl, `
    (function(){ kbJumpUp(13); return new Promise(res => setTimeout(() => {
      const head = document.getElementById('kb-up-13');
      const r = head ? head.getBoundingClientRect() : null;
      res(JSON.stringify({ expanded: head && head.getAttribute('aria-expanded'), top: r ? Math.round(r.top) : -1, vh: innerHeight, scrollY: Math.round(scrollY) }));
    }, 2000)); })()`, 25000);
  const s1 = JSON.parse(v);
  checks.push(['导航跳转：目标组自动展开', s1.expanded === 'true']);
  checks.push(['导航跳转：组头滚入视口（top=' + s1.top + ' vh=' + s1.vh + '）', s1.expanded === 'true' && s1.top >= 0 && s1.top < s1.vh]);
  // 3. 折叠回去
  v = await cdpEval(page.webSocketDebuggerUrl, `
    (function(){ kbToggleUp(13); return new Promise(res => setTimeout(() => {
      res(JSON.stringify({ expanded: document.getElementById('kb-up-13').getAttribute('aria-expanded') }));
    }, 500)); })()`, 20000);
  checks.push(['再点组头可收起', JSON.parse(v).expanded === 'false']);
  // 4. 全部展开
  v = await cdpEval(page.webSocketDebuggerUrl, `
    (function(){ kbNotesExpandToggle(); return new Promise(res => setTimeout(() => {
      res(JSON.stringify({ rows: document.querySelectorAll('#page-knowledge .kb-note-row').length,
        openHeads: document.querySelectorAll('#page-knowledge .kb-up-head[aria-expanded="true"]').length,
        btn: [...document.querySelectorAll('.kb-notebar .ks-btn')].map(b => b.textContent).find(t => t.includes('收起')) }));
    }, 500)); })()`, 20000);
  const s3 = JSON.parse(v);
  checks.push(['全部展开：500 行全显（实际 ' + s3.rows + '）', s3.rows === 500]);
  checks.push(['全部展开：14 组头 aria-expanded=true', s3.openHeads === 14]);
  checks.push(['按钮切为「全部收起」', s3.btn === '全部收起']);
  let ok = 0;
  for (const [name, pass] of checks) { console.log((pass ? '[PASS]' : '[FAIL]') + ' ' + name); if (pass) ok++; }
  console.log(ok + '/' + checks.length);
  el.kill();
  process.exit(ok === checks.length ? 0 : 1);
})().catch(e => { console.log('err:', e.message); process.exit(1); });
