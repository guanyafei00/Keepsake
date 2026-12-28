// 截图：先关引导弹窗，再分步导航与截图（每步独立 CDP 调用，避免同批竞态）
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const APP = 'C:\\Users\\GG\\.dsh\\keepsake-audit\\v060\\Keepsake-main\\app';
const UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-kbrepro-ud';
const PORT = 9351;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); });
function cdpSend(wsUrl, msg) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('timeout')); }, 30000);
    ws.onopen = () => ws.send(JSON.stringify(Object.assign({ id: 1 }, msg)));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close(); res(m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
const evalIn = (wsUrl, expr) => cdpSend(wsUrl, { method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } });
const shoot = wsUrl => cdpSend(wsUrl, { method: 'Page.captureScreenshot', params: { format: 'png' } });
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
  const ws = page.webSocketDebuggerUrl;
  const OUT = 'D:\\WorkBuddy-Workspace\\2026-12-10-17-00-20\\ardot-shots\\';
  // 0) 就绪 + 关引导弹窗
  let v = await evalIn(ws, `(async () => { await new Promise(r => setTimeout(r, 3500)); document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); }); await new Promise(r => setTimeout(r, 1500)); return 'dismissed'; })()`);
  console.log('dismiss:', JSON.stringify(v));
  // 1) 笔记 tab 折叠默认态
  v = await evalIn(ws, `(async () => { try { switchPage('knowledge'); await new Promise(r => setTimeout(r, 400)); kbSetTab('notes'); await new Promise(r => setTimeout(r, 1200)); return 'tab:' + kbTab + '|nav:' + !!document.querySelector('.kb-nav') + '|groups:' + document.querySelectorAll('.kb-up-head').length; } catch (e) { return 'ERR:' + e.message; } })()`);
  console.log('notes tab:', JSON.stringify(v));
  let shot = await shoot(ws);
  if (shot && shot.data) fs.writeFileSync(OUT + 'kb-notes-collapsed.png', Buffer.from(shot.data, 'base64'));
  console.log('collapsed shot:', !!(shot && shot.data));
  // 2) 导航跳转后的展开态
  v = await evalIn(ws, `(async () => { kbJumpUp(13); await new Promise(r => setTimeout(r, 800)); return 'jumped:' + Math.round(document.getElementById('page-knowledge').scrollTop); })()`);
  console.log('jump:', JSON.stringify(v));
  shot = await shoot(ws);
  if (shot && shot.data) fs.writeFileSync(OUT + 'kb-notes-jump-expanded.png', Buffer.from(shot.data, 'base64'));
  console.log('jump shot:', !!(shot && shot.data));
  el.kill(); process.exit(0);
})().catch(e => { console.log('err:', e.message); process.exit(1); });
