#!/usr/bin/env node
'use strict';
// V09-01 手机访问（只读）真窗端到端（真 Electron + CDP 9414，隔离 userData/outDir；服务只回环，不出网）
// 覆盖：
//   ① 设置页出现「手机访问（只读）」入口卡 + 卡主体（开关/监听范围/令牌）
//   ② 默认关闭：state.on=false 且端口无监听（连接被拒）
//   ③ 开启后：running + 匿名 401 / 错 token 401 / health 匿名 200
//   ④ 渲染进程生成令牌（明文只返回一次）→ node 侧带 token：/api/library 200、/api/media Range 206
//   ⑤ 切局域网绑定：settings.mobileBind=lan 且监听自动重启（loopback 可连）
//   ⑥ 关闭开关：端口断开
//   ⑦ 全程 0 JS 异常
//   ⑧⑨ 只读端壳页（V09-02）：node 侧模拟手机浏览器——GET / 匿名 200 壳页 + 带 Bearer 调 /api/library 拿分组
//   ⑦ 全程 0 JS 异常
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-mobile-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9414;
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => {
  const req = http.get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
  req.on('error', rej);
});
// 对本地服务的原始 HTTP 请求（node 侧）
function reqRaw(method, urlPath, headers) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: SrvPort || 0, path: urlPath, method, headers: headers || {}, timeout: 4000 }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, headers: {}, body: Buffer.alloc(0) }); });
    req.on('error', () => resolve({ status: 0, headers: {}, body: Buffer.alloc(0) }));   // 连接被拒 → status 0
    req.end();
  });
}
function cdpEval(wsUrl, expr, timeoutMs = 60000) {
  const WebSocket = globalThis.WebSocket;
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close(); if (process.env.KS_DBG_CDP) console.error('CDP RAW:', JSON.stringify(m).slice(0, 600));
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 500)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
async function launch() {
  const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
  if (!page) { try { el.kill(); } catch (e) {} throw new Error('CDP 页面未就绪'); }
  await cdpEval(page.webSocketDebuggerUrl, `(async () => {
    await new Promise(r => setTimeout(r, 4500));
    document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
    window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
    return 'ok';
  })`);
  return { el, Ws: page.webSocketDebuggerUrl };
}

let SrvPort = 0;
(async () => {
  let el = null;
  try {
    // 隔离 outDir 放一个媒体 + 文稿
    fs.mkdirSync(path.join(DL, 'bilibili', 'up1'), { recursive: true });
    fs.writeFileSync(path.join(DL, 'bilibili', 'up1', 'v [BV1abc12345x].mp4'), Buffer.from('0123456789ABCDEF'));
    fs.writeFileSync(path.join(DL, 'bilibili', 'up1', 'v [BV1abc12345x].comments.md'), '# 归档');
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, ocrOn: false, diarizeOn: false, autoTagOn: false,
    }, null, 2));
    const a = await launch(); el = a.el; const Ws = a.Ws;

    // ① 设置页入口卡 + 卡主体
    const r1 = await cdpEval(Ws, `(async () => {
      let spErr = '';
      for (let i = 0; i < 80 && typeof switchPage !== 'function'; i++) await new Promise(r => setTimeout(r, 100));   // 等 ui.js 就绪（启动早期 eval 会撞上脚本未执行完）
      try { switchPage('settings'); } catch (e) { spErr = String(e && e.message); }
      await new Promise(r => setTimeout(r, 600));
      const entry = document.body.textContent.includes('手机访问（只读）');
      const card = !!document.getElementById('mobileOnChk') && !!document.getElementById('mobileBindSel') && !!document.querySelector('[onclick="mobileRenewNow()"]');
      return 'entry=' + entry + ' card=' + card + ' spErr=' + spErr + ' href=' + location.href.slice(-30);
    })()`, 30000);
    checks.push(['① 设置页出现「手机访问（只读）」入口与卡主体（开关/监听范围/令牌按钮）', typeof r1 === 'string' && r1.includes('entry=true') && r1.includes('card=true') && !/spErr=\S/.test(r1), JSON.stringify(r1) + ' keys=' + (r1 && typeof r1 === 'object' ? Object.keys(r1).join(',') : typeof r1)]);

    // ② 默认关闭
    const r2 = await cdpEval(Ws, `window.keepsake.mobileState()`, 15000);
    const portDefault = r2.port;
    const refused = await reqRaw('GET', '/api/health').then(r => r.status === 0);
    checks.push(['② 默认关闭：state.on=false 且端口 ' + portDefault + ' 无监听（连接被拒）', r2 && r2.on === false && r2.running === false && refused, JSON.stringify({ on: r2.on, running: r2.running, refused })]);

    // ③ 开启
    const r3 = await cdpEval(Ws, `(async () => {
      const st0 = await window.keepsake.mobileState();
      const preTok = st0.hasToken ? null : await window.keepsake.mobileRenewToken(false);   // 无令牌先生成（服务端不自动生成）
      const r = await window.keepsake.mobileSetOn(true);
      return { r, st: await window.keepsake.mobileState(), preTok };
    })()` , 30000);
    SrvPort = r3 && r3.st && r3.st.port;
    const anon401 = await reqRaw('GET', '/api/library');
    const badTok = await reqRaw('GET', '/api/library', { Authorization: 'Bearer wrong' });
    const health = await reqRaw('GET', '/api/health');
    checks.push(['③ 开启后运行中：匿名 401 / 错 token 401 / health 匿名 200', r3 && r3.r && r3.r.ok && r3.st.running && anon401.status === 401 && badTok.status === 401 && health.status === 200, JSON.stringify({ ok: r3.r.ok, running: r3.st.running, anon: anon401.status, bad: badTok.status, health: health.status, port: SrvPort })]);

    // ④ 渲染进程生成令牌 → node 侧认证请求
    const r4 = await cdpEval(Ws, `(async () => {
      const r = await window.keepsake.mobileRenewToken(false);
      return { ok: r.ok, token: r.token, st: await window.keepsake.mobileState() };
    })()`, 30000);
    SrvPort = r4.st.port;
    const tok = { Authorization: 'Bearer ' + r4.token };
    const lib = await reqRaw('GET', '/api/library', tok);
    const libOk = lib.status === 200 && JSON.parse(lib.body.toString('utf8')).ok === true;
    const media = await reqRaw('GET', '/api/media?path=' + encodeURIComponent(path.join(DL, 'bilibili', 'up1', 'v [BV1abc12345x].mp4')), { ...tok, Range: 'bytes=0-9' });
    const txt = await reqRaw('GET', '/api/text?path=' + encodeURIComponent(path.join(DL, 'bilibili', 'up1', 'v [BV1abc12345x].comments.md')), tok);
    const evil = await reqRaw('GET', '/api/meta?path=' + encodeURIComponent(path.join(os.tmpdir(), 'evil.md')), tok);
    checks.push(['④ 令牌认证：library 200 / media Range 206 content-range / text 200 / outDir 外 403',
      libOk && media.status === 206 && /^bytes 0-9\//.test(String(media.headers['content-range'])) && media.body.toString() === '0123456789' && txt.status === 200 && evil.status === 403,
      JSON.stringify({ lib: lib.status, media: media.status, cr: media.headers['content-range'], txt: txt.status, evil: evil.status }).slice(0, 300)]);

    // ⑤ 切局域网绑定（自动重启监听）
    const r5 = await cdpEval(Ws, `(async () => { const r = await window.keepsake.mobileSetBind('lan'); return { r, st: await window.keepsake.mobileState() }; })()` , 30000);
    SrvPort = r5.st.port;
    const lanOk = await reqRaw('GET', '/api/health');
    checks.push(['⑤ 切局域网绑定：mobileBind=lan 且监听自动重启（回环仍可达）', r5 && r5.r && r5.r.ok && r5.st.bind === 'lan' && r5.st.running && lanOk.status === 200, JSON.stringify({ bind: r5.st.bind, running: r5.st.running, health: lanOk.status, port: SrvPort })]);

    // ⑥ 关闭
    const r6 = await cdpEval(Ws, `(async () => { const r = await window.keepsake.mobileSetOn(false); return { r, st: await window.keepsake.mobileState() }; })()` , 30000);
    await sleep(700);
    const off = await reqRaw('GET', '/api/health');
    checks.push(['⑥ 关闭开关：服务停止、端口断开', r6 && r6.r && r6.r.ok && r6.st.running === false && off.status === 0, JSON.stringify({ running: r6.st.running, refused: off.status === 0 })]);

    // ⑦ 0 JS 异常
    const errs = await cdpEval(Ws, `window.__errs || []`, 15000);
    checks.push(['⑦ 全程 0 JS 异常', Array.isArray(errs) && errs.length === 0, JSON.stringify(errs).slice(0, 300)]);

    // ⑧ 只读端壳页（V09-02）：node 侧模拟手机浏览器——GET / 匿名取壳（渲染进程 origin 是 file://，
    // fetch 自身 origin 拿不到 http 服务，壳页流程必须在 node 侧验证）。⑥ 已关服务，先经 IPC 重新开启。
    await cdpEval(Ws, `(async () => { const s0 = await window.keepsake.mobileState(); if (!s0.running) await window.keepsake.mobileSetOn(true); return 'ok'; })()` , 30000);
    const sh = await reqRaw('GET', '/');
    checks.push(['⑧ 壳页 200 且含门禁标记（匿名）', sh.status === 200 && sh.body.toString('utf8').includes('Keepsake 只读端') && sh.body.toString('utf8').includes('访问令牌'), 'status=' + sh.status + ' len=' + sh.body.length]);

    // ⑨ 手机端真实认证流程：壳页 JS 的行为 = 带 Bearer 调 /api/library 拿分组渲染
    const lib9 = await reqRaw('GET', '/api/library', tok);
    const j9 = (() => { try { return JSON.parse(lib9.body.toString('utf8')); } catch (e) { return null; } })();
    checks.push(['⑨ 壳页认证流程：/api/library 200 且有分组可渲染', lib9.status === 200 && !!(j9 && j9.ok) && (j9.groups || []).length >= 1, 'status=' + lib9.status + ' groups=' + (j9 && j9.groups ? j9.groups.length : 'N/A')]);
  } catch (e) {
    checks.push(['FATAL', false, String((e && e.stack) || e).slice(0, 500)]);
  } finally {
    if (el) { try { el.kill(); } catch (e) {} }
  }
  let nFail = 0;
  for (const [name, ok, detail] of checks) { console.log((ok ? 'PASS' : 'FAIL') + ' | ' + name + (ok ? '' : ' :: ' + detail)); if (!ok) nFail++; }
  console.log(nFail === 0 ? `\nPASS | verify_v09_mobile_realwin ${checks.length}/${checks.length}` : `\nFAIL | ${nFail}/${checks.length}`);
  process.exitCode = nFail === 0 ? 0 : 1;
})();
