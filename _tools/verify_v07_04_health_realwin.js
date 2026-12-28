// 真窗验证：V07-04 完整性巡检卡（守护页通栏 + 巡检编排 + 忽略交互）
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const APP = 'C:\\Users\\GG\\.dsh\\keepsake-audit\\v060\\Keepsake-main\\app';
const DEMO = 'D:\\WorkBuddy-Workspace\\2026-12-10-17-00-20\\ks-health-demo';
const UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-health-ud';
const PORT = 9349;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 30000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { console.log('EVAL ERROR:', JSON.stringify(m.result.exceptionDetails).slice(0, 300)); rej(new Error('eval exception')); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
(async () => {
  // 1. 准备演示库：good.md（ok）+ 0 字节 broken.mp4（corrupt）+ settings 指向 demo 目录
  fs.rmSync(UD, { recursive: true, force: true });
  fs.rmSync(DEMO, { recursive: true, force: true });
  fs.mkdirSync(DEMO, { recursive: true });
  fs.mkdirSync(UD, { recursive: true });
  fs.writeFileSync(path.join(DEMO, 'good.mp4'), Buffer.alloc(16));   // 非 0 字节 → tier1 ok；测试环境无 ffprobe → 探测不可用保留 ok（不误判）
  fs.writeFileSync(path.join(DEMO, 'broken.mp4'), Buffer.alloc(0));
  fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ outDir: DEMO, autoUpdate: false }));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'),
    ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
    { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); if (page) break; } catch (e) {}
  }
  const checks = [];
  try {
    if (!page) throw new Error('NO PAGE');
    // 2. 导航到守护页 → 数据与保护段
    const v0 = await cdpEval(page.webSocketDebuggerUrl, `(async () => {
      await new Promise(r => setTimeout(r, 3500));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      await new Promise(r => setTimeout(r, 800));
      switchPage('guardian'); await new Promise(r => setTimeout(r, 300));
      switchSet('set-health'); await new Promise(r => setTimeout(r, 800));
      const slot = document.querySelector('[data-set-slot="set-health"]');
      return JSON.stringify({ full: slot ? slot.className.includes('rv-set-full') : false, cardShown: !!slot && !slot.hidden && slot.offsetParent !== null });
    })()`, 30000);
    const s0 = JSON.parse(v0);
    checks.push(['巡检卡在通栏槽且可见', s0.full === true && s0.cardShown === true]);
    checks.push(['healthGet 懒加载触发（计数 chips 渲染）', await cdpEval(page.webSocketDebuggerUrl, `!!document.querySelector('#healthCounts .tag')`) === true]);
    // 3. 点「开始巡检」→ 完成后计数损坏 1 / 正常 1
    const v1 = await cdpEval(page.webSocketDebuggerUrl, `(async () => {
      const btn = document.getElementById('healthRunBtn');
      btn.click();
      for (let i = 0; i < 60; i++) { await new Promise(r => setTimeout(r, 500)); if (!btn.disabled) break; }
      const chips = [...document.querySelectorAll('#healthCounts .tag')].map(t => (t.textContent || '').trim());
      const issues = [...document.querySelectorAll('#healthIssues .health-issue-row')].map(r2 => {
        const b = r2.querySelector('b'); const tags = [...r2.querySelectorAll('.tag')].map(t => (t.textContent || '').trim());
        const btns = [...r2.querySelectorAll('button')].map(x => (x.textContent || '').trim());
        return { name: b ? b.textContent : '', status: tags[0] || '', btns };
      });
      return JSON.stringify({ chips, issues, lastRun: (document.getElementById('healthLastRun') || {}).textContent || '' });
    })()`, 60000);
    const s1 = JSON.parse(v1);
    checks.push(['巡检完成：损坏 1 · 正常 1（chips=' + JSON.stringify(s1.chips) + '）', s1.chips.some(c => c.includes('损坏 1')) && s1.chips.some(c => c.includes('正常 1'))]);
    checks.push(['问题行渲染 broken.mp4（损坏）+ 操作按钮', s1.issues.some(i => i.name === 'broken.mp4' && i.status.includes('损坏') && i.btns.some(b => b === '忽略'))]);
    checks.push(['good.mp4 未进问题清单（非 0 字节非损坏）', !s1.issues.some(i => i.name === 'good.mp4')]);
    checks.push(['「上次」时间戳已更新（' + s1.lastRun + '）', /上次/.test(s1.lastRun)]);
    // 4. 忽略 broken.mp4 → 计数忽略 1 / 损坏 0
    const v2 = await cdpEval(page.webSocketDebuggerUrl, `(async () => {
      const btn = [...document.querySelectorAll('#healthIssues .health-issue-row button')].find(b => (b.textContent || '').trim() === '忽略');
      btn.click();
      for (let i = 0; i < 20; i++) { await new Promise(r => setTimeout(r, 400)); const chips = [...document.querySelectorAll('#healthCounts .tag')].map(t => (t.textContent || '').trim()); if (chips.some(c => c.includes('忽略 1'))) break; }
      const chips = [...document.querySelectorAll('#healthCounts .tag')].map(t => (t.textContent || '').trim());
      return JSON.stringify(chips);
    })()`, 30000);
    const s2 = JSON.parse(v2);
    checks.push(['忽略生效：忽略 1 · 损坏 0（chips=' + JSON.stringify(s2) + '）', s2.some(c => c.includes('忽略 1')) && s2.some(c => c.includes('损坏 0'))]);
  } catch (e) { checks.push(['异常: ' + e.message, false]); }
  let okc = 0;
  for (const [name, pass] of checks) { console.log((pass ? '[PASS]' : '[FAIL]') + ' ' + name); if (pass) okc++; }
  console.log(okc + '/' + checks.length);
  try { el.kill(); } catch (e) {}
  process.exit(okc === checks.length ? 0 : 1);
})();
