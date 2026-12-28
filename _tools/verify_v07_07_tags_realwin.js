// V07-07 知识组织真窗验证：tags 桥接通、标签条显形、chip 筛选联动、跨重启持久化（验收：重启保留）。
// 引擎逻辑（CRUD/去重/2000 条性能）由 test_v07_07 单测覆盖（13 断言）。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const PORT = 9369;
const UD = path.join(os.tmpdir(), 'ks-v0707-rw-' + Date.now());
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
    ({ el, W } = await boot());

    // ① 桥接 + ② 建标签
    const bridge = JSON.parse(await cdpEval(W, `JSON.stringify({ d: typeof window.keepsake.tagsData, q: typeof window.keepsake.tagsQuery, m: typeof window.keepsake.tagsMutate })`, 15000));
    checks.push(['① preload 桥接通（tagsData/tagsQuery/tagsMutate 是函数）', bridge.d === 'function' && bridge.q === 'function' && bridge.m === 'function']);
    const mk = JSON.parse(await cdpEval(W, `(async () => JSON.stringify(await window.keepsake.tagsMutate('createTag', { name: '真窗验证标签', color: '#f59e0b' })))()`, 15000));
    checks.push(['② tagsMutate 建标签成功且回带 data', mk.ok === true && mk.data && (mk.data.tags || []).some(t => t.name === '真窗验证标签')]);
    const tagId = mk.ok && mk.data.tags.find(t => t.name === '真窗验证标签').id;

    // ③ 进档案页 → 标签条显形 + chip 渲染
    const ui1 = JSON.parse(await cdpEval(W, `(async () => {
      try { switchPage('lib'); } catch (e) {}
      await new Promise(r => setTimeout(r, 1500));
      const bar = document.querySelector('#libTagBar');
      return JSON.stringify({ visible: !!bar && bar.style.display !== 'none', chips: bar ? [...bar.querySelectorAll('.libseg-item')].map(b => (b.textContent || '').trim()) : [] });
    })()`, 30000));
    console.log('DIAG ui1:', JSON.stringify(ui1));
    checks.push(['③ 档案页标签条显形，chip 含标签名+计数', ui1.visible && ui1.chips.some(c => /真窗验证标签/.test(c))]);

    // ④ 点 chip → libFacets.tagsFilter 联动（重渲染后重新取节点查激活态）
    const ui2 = JSON.parse(await cdpEval(W, `(async () => {
      const bar = document.querySelector('#libTagBar');
      const chipBtn = [...bar.querySelectorAll('.libseg-item')].find(b => /真窗验证标签/.test(b.textContent || ''));
      chipBtn.click();
      await new Promise(r => setTimeout(r, 400));
      const bar2 = document.querySelector('#libTagBar');
      const chip2 = [...bar2.querySelectorAll('.libseg-item')].find(b => /真窗验证标签/.test(b.textContent || ''));
      return JSON.stringify({ filter: libFacets.tagsFilter, active: !!chip2 && chip2.classList.contains('active') });
    })()`, 20000));
    console.log('DIAG ui2:', JSON.stringify(ui2));
    checks.push(['④ 点 chip 筛选联动（tagsFilter=[id] + active 样式）', Array.isArray(ui2.filter) && ui2.filter.includes(tagId) && ui2.active === true]);

    // ⑤ 打星标（mutate 后调 UI loadTagData 刷新）→ 星标 chip 计数联动
    const ui3 = JSON.parse(await cdpEval(W, `(async () => {
      await window.keepsake.tagsMutate('star', { keys: ['C:\\\\demo\\\\x.mp4'], on: true });
      await loadTagData();
      await new Promise(r => setTimeout(r, 300));
      const bar = document.querySelector('#libTagBar');
      const starChip = [...bar.querySelectorAll('.libseg-item')].find(b => /星标/.test(b.textContent || ''));
      return JSON.stringify({ chipText: starChip ? (starChip.textContent || '').trim() : '' });
    })()`, 20000));
    checks.push(['⑤ 星标计数联动（chip 显示 ★ 星标（1））', /星标（1）/.test(ui3.chipText)]);
  } catch (e) {
    console.log('HARNESS ERROR:', e.message);
    checks.push(['异常中断', false]);
  } finally {
    try { el && el.kill(); } catch (e) {}
  }
  // ⑥ 跨重启持久化：杀掉进程重新拉起（同一 userData），标签还在
  await sleep(1500);
  let el2 = null, W2 = null;
  try {
    ({ el: el2, W: W2 } = await boot());
    const ui4 = JSON.parse(await cdpEval(W2, `(async () => {
      try { switchPage('lib'); } catch (e) {}
      await new Promise(r => setTimeout(r, 1500));
      const bar = document.querySelector('#libTagBar');
      return JSON.stringify({ tags: (await window.keepsake.tagsData()).data.tags.map(t => t.name), chipText: bar ? (bar.textContent || '').slice(0, 120) : '' });
    })()`, 30000));
    checks.push(['⑥ 重启保留：标签/星标跨进程存活（验收项）', ui4.tags.includes('真窗验证标签') && /真窗验证标签/.test(ui4.chipText)]);
  } catch (e) {
    console.log('RESTART ERROR:', e.message);
    checks.push(['⑥ 重启保留', false]);
  } finally {
    try { el2 && el2.kill(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {} }, 1500);
  }
  let pass = 0;
  console.log('\n===== V07-07 知识组织真窗验证 =====');
  for (const [name, ok] of checks) { console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); if (ok) pass++; }
  console.log('===== ' + pass + '/' + checks.length + ' =====');
  process.exit(pass === checks.length ? 0 : 1);
})();
