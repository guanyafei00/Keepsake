// 截图：守护页 引擎与限流 段新布局（引擎通栏 + 自动化对调）
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const APP = 'C:\\Users\\GG\\.dsh\\keepsake-audit\\v060\\Keepsake-main\\app';
const UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-guard-layout-ud';
const PORT = 9348;
const OUT = 'D:\\WorkBuddy-Workspace\\2026-12-10-17-00-20\\ardot-shots';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); });
function cdp(wsUrl, calls) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    let id = 0; const results = [];
    ws.onopen = () => calls.forEach(c => ws.send(JSON.stringify({ id: ++id, method: c.method, params: c.params || {} })));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && m.id <= calls.length) { results.push(m); if (m.id === calls.length) { ws.close(); res(results); } } };
    ws.onerror = () => rej(new Error('ws error'));
    setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('cdp timeout')); }, 40000);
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
  // 1. 导航（分步 evaluate）
  await cdp(page.webSocketDebuggerUrl, [
    { method: 'Runtime.enable', params: {} },
    { method: 'Runtime.evaluate', params: { expression: `(async () => { await new Promise(r => setTimeout(r, 3500)); document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); }); await new Promise(r => setTimeout(r, 800)); switchPage('guardian'); await new Promise(r => setTimeout(r, 300)); switchSet('set-engines'); await new Promise(r => setTimeout(r, 500)); return 'nav-ok'; })()`, returnByValue: true, awaitPromise: true } },
  ]);
  // 2. 注入 mock 表格让更新按钮可见
  await cdp(page.webSocketDebuggerUrl, [
    { method: 'Runtime.evaluate', params: { expression: `(function(){ const engNames = ['yt-dlp','ffmpeg','BBDown','you-get','lux']; const sel = '<select aria-label="版本通道" style="max-width:170px;padding:6px 9px;border:1px solid var(--line);border-radius:var(--r-md);font:inherit;background:var(--panel2);color:var(--txt);outline:none"><option>稳定版 v1.2.3</option></select>'; const rows = engNames.map(function (eng) { return '<tr><td><b>' + eng + '</b></td><td>2026.12.01</td><td>稳定版 2026.12.15</td><td><span class="tag warn">可更新</span></td><td>' + sel + '</td><td><span><button type="button" class="btn-ghost">更新</button></span></td></tr>'; }).join(''); const el2 = document.getElementById('engineList'); if (el2 && !el2.querySelector('.eng-tbl')) el2.innerHTML = '<table class="eng-tbl" aria-label="下载引擎"><thead><tr><th>引擎</th><th>本地版本</th><th>远端版本</th><th>状态</th><th>通道</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table>'; const card = document.querySelector('[data-set-slot="set-engines"] .setCard'); if (card) card.scrollIntoView({ block: 'center' }); return 'mock-ok'; })()`, returnByValue: true, awaitPromise: true } },
  ]);
  await sleep(500);
  // 3. 单独截图
  const r = await cdp(page.webSocketDebuggerUrl, [
    { method: 'Page.enable', params: {} },
    { method: 'Page.captureScreenshot', params: { format: 'png' } },
  ]);
  const shot = r.find(x => x.result && x.result.data);
  if (shot) { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, 'guard-engine-fullwidth.png'), Buffer.from(shot.result.data, 'base64')); console.log('saved'); }
  else console.log('no shot');
  try { el.kill(); } catch (e) {}
  process.exit(0);
})();
