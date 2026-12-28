// 真窗验证：守护页 下载引擎 通栏长条 + 字幕与文稿自动化 对调
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const APP = 'C:\\Users\\GG\\.dsh\\keepsake-audit\\v060\\Keepsake-main\\app';
const UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-guard-layout-ud';
const PORT = 9346;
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
  const checks = [];
  try {
    // 进守护页 → 打开 引擎与限流 段
    const v = await cdpEval(page.webSocketDebuggerUrl, `(async () => {
      await new Promise(r => setTimeout(r, 3500));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      await new Promise(r => setTimeout(r, 800));
      switchPage('guardian');
      await new Promise(r => setTimeout(r, 300));
      switchSet('set-engines');
      await new Promise(r => setTimeout(r, 600));
      const engSlot = document.querySelector('[data-set-slot="set-engines"]');
      const autoSlot = document.querySelector('[data-set-slot="set-automation"]');
      const concSlot = document.querySelector('[data-set-slot="set-conc"]');
      const engFull = engSlot ? engSlot.className.includes('rv-set-full') : false;
      const autoCol = autoSlot ? autoSlot.className.includes('rv-set-slot') && !autoSlot.className.includes('rv-set-full') : false;
      const engCard = engSlot ? engSlot.querySelector('.setCard') : null;
      const engW = engCard ? engCard.getBoundingClientRect().width : 0;
      const concCard = concSlot ? concSlot.querySelector('.setCard') : null;
      const concW = concCard ? concCard.getBoundingClientRect().width : 0;
      // DOM 顺序：automation 应在 engine 之前
      const all = [...document.querySelectorAll('[data-set-slot^="set-"]')];
      const iAuto = all.indexOf(autoSlot), iEng = all.indexOf(engSlot);
      // 表格不横向溢出 + 更新按钮在卡片视口内（无拖动即可见）
      // 沙箱内 checkUpdate 网络被卡（真实环境正常渲染），注入与 ui.js 渲染模板逐字同构的 mock 表格验证几何
      let tblOverflow = -1, btnVisible = false, btnText = '';
      if (engCard) {
        if (typeof loadEngines === 'function') { loadEngines(); await new Promise(r => setTimeout(r, 4000)); }
        let tbl = engCard.querySelector('#engineList .eng-tbl');
        if (!tbl) {
          const sel = '<select aria-label="版本通道" style="max-width:170px;padding:6px 9px;border:1px solid var(--line);border-radius:var(--r-md);font:inherit;background:var(--panel2);color:var(--txt);outline:none"><option>稳定版 v1.2.3</option></select>';
          const rows = ['yt-dlp', 'ffmpeg', 'BBDown', 'you-get', 'lux'].map(function (eng) {
            return '<tr><td><b>' + eng + '</b></td><td>2026.12.01</td><td>稳定版 2026.12.15</td><td><span class="tag warn">可更新</span></td><td>' + sel + '</td><td><span id="engBtns-' + eng + '"><button type="button" class="btn-ghost" title="下载所选版本并替换">更新</button></span></td></tr>';
          }).join('');
          document.getElementById('engineList').innerHTML = '<table class="eng-tbl" aria-label="下载引擎"><thead><tr><th>引擎</th><th>本地版本</th><th>远端版本</th><th>状态</th><th>通道</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table>';
          tbl = engCard.querySelector('#engineList .eng-tbl');
        }
        if (tbl) tblOverflow = tbl.scrollWidth - tbl.clientWidth;
        engCard.scrollIntoView({ block: 'center' });
        await new Promise(r => setTimeout(r, 300));
        const btn = engCard.querySelector('#engineList .btn-ghost') || engCard.querySelector('.btn-ghost');
        if (btn) {
          btnText = (btn.textContent || '').trim();
          const r = btn.getBoundingClientRect();
          const cr = engCard.getBoundingClientRect();
          btnVisible = r.left >= cr.left - 1 && r.right <= cr.right + 1 && r.width > 0;
        }
      }
      return JSON.stringify({ engFull, autoCol, engW: Math.round(engW), concW: Math.round(concW), autoBeforeEng: iAuto >= 0 && iEng >= 0 && iAuto < iEng, tblOverflow: Math.round(tblOverflow), btnVisible, btnText });
    })()`, 30000);
    const s = JSON.parse(v);
    checks.push(['引擎卡在通栏槽（rv-set-full）', s.engFull === true]);
    checks.push(['自动化卡在双列槽（rv-set-slot）', s.autoCol === true]);
    checks.push(['引擎卡宽度≈通栏（' + s.engW + 'px vs 普通卡 ' + s.concW + 'px）', s.engW > s.concW * 1.5]);
    checks.push(['自动化在引擎之前（对调生效）', s.autoBeforeEng === true]);
    checks.push(['引擎表无横向溢出（scrollWidth-clientWidth=' + s.tblOverflow + '）', s.tblOverflow <= 0]);
    checks.push(['更新按钮完整落在卡内无需拖动（按钮=' + s.btnText + '）', s.btnVisible === true]);
  } catch (e) { checks.push(['异常: ' + e.message, false]); }
  let ok = 0;
  for (const [name, pass] of checks) { console.log((pass ? '[PASS]' : '[FAIL]') + ' ' + name); if (pass) ok++; }
  console.log(ok + '/' + checks.length);
  try { el.kill(); } catch (e) {}
  process.exit(ok === checks.length ? 0 : 1);
})();
