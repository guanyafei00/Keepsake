// V07-06 导出/导入真窗验证：set-io 卡显形、按钮齐全、preload 桥接通。
// 不实际触发 dialog（系统对话框会阻塞真窗）——IPC 注册由 smoke 176/176 覆盖，
// 导出/导入引擎逻辑由 test_v07_06 单测覆盖（14 断言，含 1 万条流式）。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const PORT = 9367;
const UD = path.join(os.tmpdir(), 'ks-v0706-rw-' + Date.now());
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

(async () => {
  let el;
  try {
    fs.rmSync(UD, { recursive: true, force: true });
    fs.mkdirSync(UD, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ autoUpdate: false }));
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'),
      ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
      { cwd: APP, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 40 && !page; i++) {
      await sleep(1000);
      try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {}
    }
    if (!page) throw new Error('CDP 页面未就绪');
    const W = page.webSocketDebuggerUrl;
    // 等窗口就绪 + 关引导 → 守护页
    await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 3500));
      document.querySelectorAll('button').forEach(b => { const t=(b.textContent||'').trim(); if (t==='知道了'||t==='开始使用'||t.includes('跳过')) b.click(); });
      await new Promise(r => setTimeout(r, 800));
      return 'ok';
    })()`, 40000);
    const ui1 = JSON.parse(await cdpEval(W, `(async () => {
      try { switchPage('guardian'); } catch (e) {}
      await new Promise(r => setTimeout(r, 800));
      try { switchSet('set-io'); } catch (e) {}
      await new Promise(r => setTimeout(r, 600));
      const card = document.querySelector('#set-io');
      const head = card ? (card.querySelector('summary') || card.querySelector('h3') || {}) : {};
      return JSON.stringify({ exists: !!card, visible: !!card && card.offsetParent !== null, title: head.textContent || '', head: card ? card.innerHTML.slice(0, 80) : '' });
    })()`, 20000));
    console.log('DIAG ui1:', JSON.stringify(ui1));
    checks.push(['① set-io 卡存在且在守护页显形', ui1.exists && ui1.visible && /导出与导入/.test(ui1.title)]);
    const btns = JSON.parse(await cdpEval(W, `JSON.stringify([...document.querySelectorAll('#set-io button')].map(b => (b.textContent||'').trim()))`, 20000));
    checks.push(['② 7 个按钮齐全（5 导出 + 2 导入）', btns.length === 7 && ['全库 CSV','全库 JSON','条目 Markdown','阅读列表 HTML','订阅 OPML','浏览器书签 HTML','OPML 订阅'].every(t => btns.includes(t))]);
    const bridge = JSON.parse(await cdpEval(W, `JSON.stringify({ ex: typeof window.keepsake.exportRun, im: typeof window.keepsake.importRun })`, 15000));
    checks.push(['③ preload 桥接通（exportRun/importRun 是函数）', bridge.ex === 'function' && bridge.im === 'function']);
    // 未知导出类型走错误路径（不弹 dialog）——直接走底层通道
    const bad = JSON.parse(await cdpEval(W, `(async () => JSON.stringify(await window.keepsake.exportRun('__bad__')))()`, 15000));
    checks.push(['④ 未知导出类型显形报错不弹窗', /未知导出类型/.test(String(bad.reason || ''))]);
    const badImp = JSON.parse(await cdpEval(W, `(async () => JSON.stringify(await window.keepsake.importRun('__bad__')))()`, 15000));
    checks.push(['⑤ 未知导入类型显形报错不弹窗', /未知导入类型/.test(String(badImp.reason || ''))]);
  } catch (e) {
    console.log('HARNESS ERROR:', e.message);
    checks.push(['异常中断', false]);
  } finally {
    try { el && el.kill(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {} }, 1500);
  }
  let pass = 0;
  console.log('\n===== V07-06 导出/导入真窗验证 =====');
  for (const [name, ok] of checks) { console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); if (ok) pass++; }
  console.log('===== ' + pass + '/' + checks.length + ' =====');
  process.exit(pass === checks.length ? 0 : 1);
})();
