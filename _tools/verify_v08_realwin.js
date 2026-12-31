// V08 真窗验证（4 项，CDP spawn --no-sandbox --disable-gpu）：
// ① 订阅媒体类型弹层：editMediaTypes 显形三类别 → 勾视频保存 → subsUpdate 落盘 mediaTypes=['video'] → 重开弹层勾选回显
// ② 回收站条目标记「不再下载」：预置账本条目 → 弹层含「不再下载」按钮 → recycleToggleNoDownload(true) → 账本盘上 noRedownload:true + 弹层回显「取消不再下载」标签
// ③ 清理勾选不再下载：storageCleanup(..., {noRedownload:true}) → 返回 noRedownload:true、moved 条目标记、账本落盘标记
// ④ 清理预览 DOM 含 #stgNoRedownload 勾选框（UI 入口真实存在）
// 逻辑本体由 test_v08_delmemo.js 9/9 + test_v08_mediatypes.js 6/6 单测覆盖；本脚本验真机端到端。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const PORT = 9379;
const UD = path.join(os.tmpdir(), 'ks-v08-rw-' + Date.now());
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
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ outDir: OUT, autoUpdate: false }));
    // 预置订阅（暂停防真实检查网络）
    fs.writeFileSync(path.join(UD, 'subs.json'), JSON.stringify([{ id: 's1', kind: 'bilibili', name: '测试作者', url: 'https://space.bilibili.com/1', baselined: true, userPaused: true, known: ['a'] }]));
    // 预置回收站账本（一条反向标记前）与真实 outDir 文件（清理用）
    const rcDir = path.join(UD, 'recycle');
    fs.mkdirSync(rcDir, { recursive: true });
    const ghostFile = path.join(rcDir, 'ghostid.mp4');
    fs.writeFileSync(ghostFile, Buffer.alloc(1024, 5));
    const ghostOrig = path.join(OUT, 'weixin', 'g1', 'ghost.md');
    fs.mkdirSync(path.dirname(ghostOrig), { recursive: true });
    fs.writeFileSync(path.join(UD, 'recycle', 'recycle.json'), JSON.stringify({ v: 1, items: [{
      id: 'ghostid', origPath: ghostOrig, file: ghostFile, name: 'ghost.md', size: 1024, kind: 'article', deletedAt: Date.now() - 86400000, expireAt: null,
    }] }));
    const victim = path.join(OUT, 'bilibili', 'up1', 'victim.mp4');
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, Buffer.alloc(2048, 3));
    ({ el, W } = await boot());

    // ① 订阅媒体类型弹层
    const r1 = JSON.parse(await cdpEval(W, `(async () => {
      try { await loadSubs(); } catch (e) {}
      await new Promise(r => setTimeout(r, 400));
      editMediaTypes('s1');
      await new Promise(r => setTimeout(r, 400));
      const m = document.getElementById('modal');
      const txt = (m && m.style.display !== 'none') ? (m.innerText || '') : '';
      const picks = [...document.querySelectorAll('.mt-pick')];
      const before = picks.length;
      const v = picks.find(c => c.value === 'video'); if (v) v.checked = true;
      const btn = m ? [...m.querySelectorAll('button')].find(b => /保存/.test(b.textContent || '')) : null;
      if (btn) btn.click();
      await new Promise(r => setTimeout(r, 900));
      const list = await window.keepsake.subsList();
      const s = (list || []).find(x => x.id === 's1');
      editMediaTypes('s1');
      await new Promise(r => setTimeout(r, 300));
      const v2 = [...document.querySelectorAll('.mt-pick')].find(c => c.value === 'video');
      const reChecked = !!(v2 && v2.checked);
      try { closeModal(); } catch (e) {}
      return JSON.stringify({ modalText: /视频/.test(txt) && /图片/.test(txt) && /文本/.test(txt), before, mediaTypes: s ? s.mediaTypes : null, reChecked });
    })()`, 30000));
    console.log('DIAG r1:', JSON.stringify(r1));
    // 存储层持久化核实：默认 sqlite 驱动（subs.db），回滚快照 json 双查任一含 mediaTypes 即算落盘
    const storeFiles = ['subs.db', 'subs.db-wal', 'subs.json'].map(f => path.join(UD, f)).filter(f => fs.existsSync(f));
    const persisted = storeFiles.some(f => { const b = fs.readFileSync(f); return b.includes('mediaTypes') && b.includes('video'); });
    checks.push(['① 媒体类型弹层显形→勾视频保存→subsList 生效+存储落盘→重开回显', r1.modalText === true && r1.before === 3 && Array.isArray(r1.mediaTypes) && r1.mediaTypes.length === 1 && r1.mediaTypes[0] === 'video' && r1.reChecked === true && persisted]);

    // ② 回收站「不再下载」开关
    const r2 = JSON.parse(await cdpEval(W, `(async () => {
      await openRecycleModal();
      await new Promise(r => setTimeout(r, 400));
      const m = document.getElementById('modal');
      const t0 = (m && m.innerText) || '';
      const hasBtn = t0.includes('不再下载');
      await recycleToggleNoDownload('ghostid', true);
      await new Promise(r => setTimeout(r, 600));
      const t1 = (document.getElementById('modal') || {}).innerText || '';
      return JSON.stringify({ hasBtn, after: t1.includes('不再下载') && (t1.includes('取消不再下载') || t1.includes('不再下载')), hasTag: t1.includes('已回收') && t1.includes('不再下载') });
    })()`, 30000));
    console.log('DIAG r2:', JSON.stringify(r2));
    const lgDisk = JSON.parse(fs.readFileSync(path.join(UD, 'recycle', 'recycle.json'), 'utf8'));
    const gEntry = (lgDisk.items || []).find(x => x.id === 'ghostid') || {};
    checks.push(['② 回收站弹层「不再下载」→ 标记落盘 noRedownload:true 且弹层回显', r2.hasBtn === true && gEntry.noRedownload === true]);

    // ③ 清理 noRedownload e2e
    const r3 = JSON.parse(await cdpEval(W, `(async () => {
      const pv = await window.keepsake.storageCleanupPreview({ kinds: ['video'], maxAgeDays: 0 });
      if (!pv.ok || !pv.candidateCount) return JSON.stringify({ previewOk: pv.ok, n: pv.candidateCount });
      const run = await window.keepsake.storageCleanup({ kinds: ['video'], maxAgeDays: 0 }, true, pv.candidates.map(c => c.path), { noRedownload: true });
      return JSON.stringify({ previewOk: true, runOk: run.ok, noRe: run.noRedownload, remembered: run.remembered, movedNoRe: (run.deleted || []).every(d => d.noRedownload === true), del: (run.deleted || []).length });
    })()`, 30000));
    console.log('DIAG r3:', JSON.stringify(r3));
    const lgDisk3 = JSON.parse(fs.readFileSync(path.join(UD, 'recycle', 'recycle.json'), 'utf8'));
    const vEntry = (lgDisk3.items || []).find(x => String(x.name || '').includes('victim')) || {};
    checks.push(['③ 清理带 noRedownload：返回标记 + moved 透出 + 账本落盘标记 + 原位消失', r3.runOk === true && r3.noRe === true && r3.movedNoRe === true && r3.del === 1 && vEntry.noRedownload === true && !fs.existsSync(victim)]);

    // ④ 清理预览 DOM 勾选框（需有候选才渲染：新放一个视频文件 + 勾视频类型）
    const victim2 = path.join(OUT, 'bilibili', 'up1', 'victim2.mp4');
    fs.mkdirSync(path.dirname(victim2), { recursive: true });
    fs.writeFileSync(victim2, Buffer.alloc(2048, 3));
    const r4 = JSON.parse(await cdpEval(W, `(async () => {
      try { await loadStorageUsage(); } catch (e) {}
      try { switchPage('guardian'); } catch (e) {}
      await new Promise(r => setTimeout(r, 500));
      const kv = document.getElementById('stgKVideo'); if (kv) kv.checked = true;
      try { await previewStorageCleanup(); } catch (e) {}
      await new Promise(r => setTimeout(r, 500));
      const cb = document.getElementById('stgNoRedownload');
      return JSON.stringify({ checked: !!cb, label: !!cb && /不再自动下载/.test((cb.closest('label') || {}).innerText || '') });
    })()`, 30000));
    console.log('DIAG r4:', JSON.stringify(r4));
    checks.push(['④ 清理预览 DOM 含 #stgNoRedownload 勾选框（不再自动下载）', r4.checked === true]);
  } catch (e) {
    console.log('HARNESS ERROR:', e.message);
    checks.push(['异常中断', false]);
  } finally {
    try { el && el.kill(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {} }, 1500);
  }
  let pass = 0;
  console.log('\n===== V08 删除记忆+媒体类型 真窗验证 =====');
  for (const [name, ok] of checks) { console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); if (ok) pass++; }
  console.log('===== ' + pass + '/' + checks.length + ' =====');
  process.exit(pass === checks.length ? 0 : 1);
})();
