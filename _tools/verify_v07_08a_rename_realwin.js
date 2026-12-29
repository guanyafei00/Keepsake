// V07-08a 改名识别真窗验证（2 项）：
// ① 预写 subs.json 注入带 renameEvents 的订阅 → 订阅卡 meta 行显形「1 条已改名」
// ② subs:list IPC 瘦身：渲染层拿到的订阅对象不带 titleMap（全量标题快照不进 IPC）
// 改名检测逻辑本体由 test_v07_08a_rename.js 单测覆盖（真网标题变化无法在沙箱构造，
// netguard 拒本地 mock 与 fake-IP DNS——见 V07-08 真窗脚本注）。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const PORT = 9373;
const UD = path.join(os.tmpdir(), 'ks-rename-rw-' + Date.now());
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); });

function cdpEval(wsUrl, expr, timeoutMs = 30000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { console.log('EVAL ERROR:', JSON.stringify(m.result.exceptionDetails).slice(0, 300)); rej(new Error('eval exception')); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}

async function boot() {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'),
    ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
    { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(1000);
    try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {}
  }
  if (!page) throw new Error('CDP 页面未就绪');
  const W = page.webSocketDebuggerUrl;
  await cdpEval(W, `(async () => {
    await new Promise(r => setTimeout(r, 3500));
    document.querySelectorAll('button').forEach(b => { const t=(b.textContent||'').trim(); if (t==='知道了'||t==='开始使用'||t.includes('跳过')) b.click(); });
    await new Promise(r => setTimeout(r, 800));
    return 'ok';
  })()`, 40000);
  return { el, W };
}

(async () => {
  let el = null, W = null;
  try {
    fs.rmSync(UD, { recursive: true, force: true });
    fs.mkdirSync(UD, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ autoUpdate: false }));
    // 注入一个带改名审计账本的订阅（pause 防真实检查触发网络）
    fs.writeFileSync(path.join(UD, 'subs.json'), JSON.stringify([{
      id: 's-rename-test', url: 'https://www.youtube.com/playlist?list=PLtest', kind: 'youtube-playlist',
      name: '改名测试合集', baselined: true, userPaused: true,
      known: ['vid1', 'vid2'],
      titleMap: { vid1: '旧标题一', vid2: '旧标题二' },
      renameEvents: [{ id: 'vid1', at: Date.now() - 60000, type: 'renamed', from: '旧标题一', to: '新标题一' }],
    }]));
    ({ el, W } = await boot());

    const r1 = JSON.parse(await cdpEval(W, `(async () => {
      try { switchPage('subs'); } catch (e) {}
      await new Promise(r => setTimeout(r, 800));
      const list = await window.keepsake.subsList();
      const s = (list || []).find(x => x.id === 's-rename-test');
      const bodyHas = document.body.innerHTML.includes('条已改名');
      return JSON.stringify({ hasSub: !!s, titleMapLeaked: s && ('titleMap' in s), renEvents: s ? (s.renameEvents || []).length : -1, bodyHas });
    })()`, 30000));
    console.log('DIAG r1:', JSON.stringify(r1));
    checks.push(['① 订阅卡 meta 显形「条已改名」+ renameEvents 到达渲染层（封顶下发）', r1.hasSub === true && r1.renEvents === 1 && r1.bodyHas === true]);
    checks.push(['② subs:list IPC 瘦身：titleMap 不下发渲染层', r1.hasSub === true && r1.titleMapLeaked === false]);

    // ③ 改名明细弹层（V07-08b 后续）：徽标可点 → openRenamedModal → 明细行 from→to 显形
    const r3 = JSON.parse(await cdpEval(W, `(async () => {
      try {
        const badge = [...document.querySelectorAll('.tag')].find(el => /条已改名/.test(el.textContent || ''));
        if (!badge) return JSON.stringify({ badge: false });
        badge.click();
        await new Promise(r => setTimeout(r, 600));
        const modal = document.getElementById('modal');
        const txt = document.body.innerText || '';
        return JSON.stringify({ badge: true, modalOpen: !!modal && modal.style.display !== 'none',
          hasFrom: txt.includes('旧标题一'), hasTo: txt.includes('新标题一'), hasTitle: /改名明细/.test(txt) });
      } catch (e) { return JSON.stringify({ err: String(e) }); }
    })()`, 30000));
    console.log('DIAG r3:', JSON.stringify(r3));
    checks.push(['③ 改名明细弹层：徽标可点 → 弹层显形 from→to 明细行', r3.badge === true && r3.modalOpen === true && r3.hasFrom === true && r3.hasTo === true && r3.hasTitle === true]);
  } catch (e) {
    console.log('HARNESS ERROR:', e.message);
    checks.push(['异常中断', false]);
  } finally {
    try { el && el.kill(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {} }, 1500);
  }
  let pass = 0;
  console.log('\n===== V07-08a 改名识别真窗验证 =====');
  for (const [name, ok] of checks) { console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); if (ok) pass++; }
  console.log('===== ' + pass + '/' + checks.length + ' =====');
  process.exit(pass === checks.length ? 0 : 1);
})();
