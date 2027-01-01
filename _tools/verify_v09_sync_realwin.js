#!/usr/bin/env node
'use strict';
// V09-03 同步（元数据）真窗端到端（真 Electron + CDP 9415，隔离 userData/outDir；同步目标只写本地临时目录，不出网）。
// 覆盖：
//   ① 设置页出现「同步（元数据）」卡（目标类型/目录/策略/按钮齐备）
//   ② 保存本地目录目标 → state 读回 kind/dir（且不回显 WebDAV 明文密码）
//   ③ 立即同步成功 → 报告区出现「同步完成」，同步文件落盘且是合法 JSON
//   ④ 再同步一次 → 冲突 0（幂等）
//   ⑤ 切到不可达 WebDAV → 同步失败且给出可行动原因（不崩、不动本地）
//   ⑥ 全程 0 JS 异常
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-sync-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const SYNC_DIR = path.join(UD, 'sync-target');
const PORT = 9415;
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
function getJson(u) {
  return new Promise((res, rej) => {
    const req = require('http').get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
    req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
    req.on('error', rej);
  });
}
function cdpEval(wsUrl, expr, timeoutMs = 60000) {
  const WebSocket = globalThis.WebSocket;
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (process.env.KS_DBG_CDP) console.error('CDP RAW:', JSON.stringify(m).slice(0, 500));
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 400)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result);
    };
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
  })()`);
  return { el, Ws: page.webSocketDebuggerUrl };
}

(async () => {
  let el = null;
  try {
    fs.mkdirSync(path.join(DL, 'bilibili', 'up1'), { recursive: true });
    fs.writeFileSync(path.join(DL, 'bilibili', 'up1', 'v [BV1abc12345x].mp4'), Buffer.from('0123456789ABCDEF'));
    fs.mkdirSync(SYNC_DIR, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, ocrOn: false, diarizeOn: false, autoTagOn: false,
    }, null, 2));

    const a = await launch(); el = a.el; const Ws = a.Ws;

    // ① 设置页出现「同步（元数据）」卡
    const r1 = await cdpEval(Ws, `(async () => {
      for (let i = 0; i < 80 && typeof switchPage !== 'function'; i++) await new Promise(r => setTimeout(r, 100));
      try { switchPage('settings'); } catch (e) {}
      await new Promise(r => setTimeout(r, 700));
      const card = !!document.getElementById('syncKindSel') && !!document.getElementById('syncDirInput') && !!document.getElementById('syncPolicySel')
        && !!document.querySelector('[onclick="saveSyncTarget()"]') && !!document.querySelector('[onclick="runSyncNow()"]');
      const entry = document.body.textContent.includes('同步（元数据）');
      return 'entry=' + entry + ' card=' + card;
    })()`, 30000);
    checks.push(['① 设置页出现「同步（元数据）」卡与全部控件', typeof r1 === 'string' && r1.includes('entry=true') && r1.includes('card=true'), String(r1).slice(0, 200)]);

    // ② 保存本地目录目标 → state 读回
    const r2 = await cdpEval(Ws, `(async () => {
      document.getElementById('syncKindSel').value = 'local';
      document.getElementById('syncDirInput').value = ${JSON.stringify(SYNC_DIR)};
      document.getElementById('syncPolicySel').value = 'merge';
      const r = await window.keepsake.syncConfigure({ kind: 'local', dir: ${JSON.stringify(SYNC_DIR)}, conflictPolicy: 'merge' });
      const st = await window.keepsake.syncState();
      return JSON.stringify({ r, st });
    })()`, 30000);
    let j2 = null; try { j2 = JSON.parse(r2); } catch (e) {}
    checks.push(['② 保存本地目录目标：state 回读 kind/dir，且不暴露密码字段',
      !!(j2 && j2.r && j2.r.ok && j2.st && j2.st.kind === 'local' && j2.st.dir === SYNC_DIR && j2.st.password === undefined),
      String(r2).slice(0, 220)]);

    // ③ 点「立即同步」按钮 → UI 报告区出现「同步完成」且 keepsake-sync.json 落盘为合法 JSON
    const r3 = await cdpEval(Ws, `(async () => {
      runSyncNow();                                   // 走真实 UI 链路（含报告区渲染）
      await new Promise(r => setTimeout(r, 2500));
      const rep = (document.getElementById('syncReport') || {}).textContent || '';
      const st = await window.keepsake.syncState();
      return JSON.stringify({ rep, last: st.last || null });
    })()`, 60000);
    let j3 = null; try { j3 = JSON.parse(r3); } catch (e) {}
    const syncFile = path.join(SYNC_DIR, 'keepsake-sync.json');
    let fileOk = false, fileInfo = '';
    try { const j = JSON.parse(fs.readFileSync(syncFile, 'utf8')); fileOk = j.schema === 1 && !!j.entries; fileInfo = 'schema=' + j.schema + ' entries=' + Object.keys(j.entries || {}).length; } catch (e) { fileInfo = String(e.message).slice(0, 80); }
    checks.push(['③ 点「立即同步」：报告区出现「同步完成」且 keepsake-sync.json 落盘为合法 JSON',
      !!(j3 && j3.rep.includes('同步完成') && fileOk && j3.last), JSON.stringify({ rep: j3 && j3.rep, file: fileInfo })]);

    // ④ 再同步一次 → 无冲突（幂等）
    const r4 = await cdpEval(Ws, `(async () => { const r = await window.keepsake.syncRun({}); return JSON.stringify({ ok: r.ok, conflicts: (r.conflicts || []).length, summary: r.conflictSummary || '' }); })()`, 60000);
    let j4 = null; try { j4 = JSON.parse(r4); } catch (e) {}
    checks.push(['④ 二次同步幂等：冲突 0', !!(j4 && j4.ok && j4.conflicts === 0), String(r4).slice(0, 200)]);

    // ⑤ 不可达 WebDAV → 可行动失败原因，不崩
    const r5 = await cdpEval(Ws, `(async () => {
      await window.keepsake.syncConfigure({ kind: 'webdav', url: 'http://127.0.0.1:1/dav', username: 'u', password: 'p' });
      const r = await window.keepsake.syncRun({});
      const st = await window.keepsake.syncState();
      return JSON.stringify({ ok: r.ok, reason: r.reason || '', hasPassword: st.hasPassword, passwordField: st.password === undefined });
    })()`, 60000);
    let j5 = null; try { j5 = JSON.parse(r5); } catch (e) {}
    checks.push(['⑤ 不可达 WebDAV：同步失败并给出可行动原因，state 不回显明文密码',
      !!(j5 && j5.ok === false && /连接|解析|超时|拒绝/.test(j5.reason) && j5.passwordField === true && j5.hasPassword === true),
      String(r5).slice(0, 220)]);

    // ⑥ 0 JS 异常
    const errs = await cdpEval(Ws, `window.__errs || []`, 15000);
    checks.push(['⑥ 全程 0 JS 异常', Array.isArray(errs) && errs.length === 0, JSON.stringify(errs).slice(0, 300)]);
  } catch (e) {
    checks.push(['FATAL', false, String((e && e.stack) || e).slice(0, 500)]);
  } finally {
    if (el) { try { el.kill(); } catch (e) {} }
    let pass = 0;
    for (const c of checks) { console.log((c[1] ? 'PASS | ' : 'FAIL | ') + c[0] + (c[1] ? '' : ' :: ' + c[2])); if (c[1]) pass++; }
    console.log('\n' + (pass === checks.length ? 'PASS' : 'FAIL') + ' | verify_v09_sync_realwin ' + pass + '/' + checks.length);
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
    process.exit(pass === checks.length ? 0 : 1);
  }
})();
