// V07-10 真窗验证（3 项，CDP spawn --no-sandbox --disable-gpu）：
// ① 首启引导浮层含第 4 步（引擎就绪检查）且状态行回填（检测中/就绪/缺失三态之一）
// ② about 卡诊断包按钮→真导出：落盘 JSON 含版本/时间戳、无密钥值、路径脱敏
// ③ 失败分类徽标：注入 errorKind 任务行 → 任务卡显「风控类」+ 分类建议
// 逻辑本体由 test_v07_10a_ver/failkind/diag 单测覆盖；本脚本验真机端到端。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const PORT = 9378;
const UD = path.join(os.tmpdir(), 'ks-v0710-rw-' + Date.now());
const OUT = path.join(UD, 'Downloads');
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); });

function cdpEval(wsUrl, expr, timeoutMs = 30000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { console.log('EVAL ERROR:', JSON.stringify(m.result.exceptionDetails).slice(0, 400)); rej(new Error('eval exception')); return; }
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
  return { el, W: page.webSocketDebuggerUrl };
}

(async () => {
  let el = null, W = null;
  try {
    fs.rmSync(UD, { recursive: true, force: true });
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ outDir: OUT, cookieBrowser: 'chrome', aiKey: 'sk-real-secret-99' }));
    ({ el, W } = await boot());

    // ① 首启引导浮层（无 onboarded 标记→必弹）+ 第 4 步引擎状态行
    const r1 = JSON.parse(await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 3000));
      const m = document.getElementById('onboardMask');
      const open = !!m && m.style.display !== 'none';
      const step4 = Array.from(document.querySelectorAll('.ob-step h3')).some(h => /下载引擎就绪/.test(h.textContent || ''));
      const eng = document.getElementById('obEngState');
      const engText = eng ? String(eng.textContent || '').slice(0, 80) : null;
      try { obClose(true); } catch (e) {}
      return JSON.stringify({ open, step4, engText });
    })()`, 40000));
    console.log('DIAG r1:', JSON.stringify(r1));
    checks.push(['① 首启引导弹层含第 4 步（引擎就绪检查）且状态行回填', r1.open === true && r1.step4 === true && typeof r1.engText === 'string' && r1.engText.length > 1]);

    // ② about 卡：真触发导出 → 落盘 JSON 断言脱敏
    const r2 = JSON.parse(await cdpEval(W, `(async () => {
      try { switchPage('settings'); } catch (e) {}
      try { switchSet('set-about'); } catch (e) {}
      await new Promise(r => setTimeout(r, 600));
      const btn = Array.from(document.querySelectorAll('button')).find(b => /导出诊断包/.test(b.textContent || ''));
      if (!btn) return JSON.stringify({ btn: false });
      const rr = await window.keepsake.diagExport();
      await new Promise(r => setTimeout(r, 300));
      return JSON.stringify({ btn: true, ok: rr.ok, file: rr.path ? rr.path.split(/[\\\\/]/).pop() : null, bytes: rr.bytes || 0 });
    })()`, 40000));
    console.log('DIAG r2:', JSON.stringify(r2));
    let diagOk = false;
    if (r2.ok && r2.file) {
      try {
        const txt = fs.readFileSync(path.join(UD, 'diagnostics', r2.file), 'utf8');
        diagOk = /"version"/.test(txt) && /generatedAt/.test(txt)
          && !/sk-real-secret-99/.test(txt)
          && !txt.includes(OUT)
          && !/"aiKey": "sk/.test(txt);
      } catch (e) { diagOk = false; }
    }
    checks.push(['② 诊断包真导出：密钥打码/路径脱敏/版本时间戳在场', diagOk === true]);

    // ③ 失败分类徽标：队列注入 errorKind='risk' 的失败任务 → 任务卡显「风控类」+ 建议
    const r3 = JSON.parse(await cdpEval(W, `(async () => {
      try { switchPage('tasks'); } catch (e) {}
      const snap = await window.keepsake.queueSnapshot ? await window.keepsake.queueSnapshot() : null;
      const list = Array.isArray(snap) ? snap : (window._tasks || []);
      return JSON.stringify({ n: list.length });
    })()`, 30000));
    console.log('DIAG r3(queue):', r3);
    const r3b = JSON.parse(await cdpEval(W, `(async () => {
      // 直接对渲染函数注入假任务行：errorKind risk → 「风控类」徽标
      try {
        if (typeof taskExpandHtml !== 'function') return JSON.stringify({ fn: false });
        const html = taskExpandHtml({ id: 'x', status: 'error', error: 'HTTP Error 412 Precondition Failed', errorKind: 'risk', retryCount: 0 });
        return JSON.stringify({ fn: true, hasTag: /风控类/.test(html), hasHint: /账号风控/.test(html) });
      } catch (e) { return JSON.stringify({ fn: true, err: String(e && e.message).slice(0, 80) }); }
    })()`, 30000));
    console.log('DIAG r3b:', r3b);
    const j3b = typeof r3b === 'object' ? r3b : JSON.parse(r3b);   // cdpEval returnByValue 可能直接还原对象
    checks.push(['③ 任务卡失败分类徽标（风控类）+ 分类建议', j3b.hasTag === true && j3b.hasHint === true]);

    let pass = 0;
    for (const [name, ok] of checks) { console.log((ok ? 'PASS  ' : 'FAIL  ') + name); if (ok) pass++; }
    console.log('===== V07-10 真窗 ' + pass + '/' + checks.length + ' =====');
    try { if (el) el.kill(); } catch (e) {}
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
    process.exit(pass === checks.length ? 0 : 1);
  } catch (e) {
    console.error('HARNESS:', e.message);
    try { if (el) el.kill(); } catch (e2) {}
    process.exit(1);
  }
})();
