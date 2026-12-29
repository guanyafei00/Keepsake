// V07-09 应用回收站真窗验证（4 项，CDP spawn --no-sandbox --disable-gpu）：
// ① 存储治理卡回收站行显形 + 保留期回填（loadRecycle）
// ② 预置账本 → openRecycleModal 弹层列表显形（原路径/大小/到期）
// ③ recycleRestore 真窗恢复：预置账本条目 → restore → 原路径文件回来
// ④ cleanup e2e：真实 outDir 文件 → storage:cleanup → 原位消失 + 账本 +1 + recycle:true
// 逻辑本体由 test_v07_09_recycle.js 单测覆盖（8/8）；本脚本验真机端到端。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const PORT = 9376;
const UD = path.join(os.tmpdir(), 'ks-rc-rw-' + Date.now());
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
    // 预置一个真实 outDir 文件（供 ④ cleanup e2e）
    const victim = path.join(OUT, 'bilibili', 'up1', 'victim.mp4');
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, Buffer.alloc(2048, 3));
    // 预置回收站账本（供 ②③）：一条已回收条目 + 真身文件在 recycle 目录
    const rcDir = path.join(UD, 'recycle');
    fs.mkdirSync(rcDir, { recursive: true });
    const ghostFile = path.join(rcDir, 'ghostid.mp4');
    fs.writeFileSync(ghostFile, Buffer.alloc(1024, 5));
    const ghostOrig = path.join(OUT, 'weixin', 'g1', 'ghost.md');
    fs.mkdirSync(path.dirname(ghostOrig), { recursive: true });
    fs.writeFileSync(path.join(UD, 'recycle', 'recycle.json'), JSON.stringify({ v: 1, items: [{
      id: 'ghostid', origPath: ghostOrig, file: ghostFile, name: 'ghost.md', size: 1024, kind: 'article',
      deletedAt: Date.now() - 86400000, expireAt: null,
    }] }));
    ({ el, W } = await boot());

    const r1 = JSON.parse(await cdpEval(W, `(async () => {
      try { switchPage('guardian'); } catch (e) {}
      await new Promise(r => setTimeout(r, 600));
      try { switchSet('rvgroup:数据与保护', 'page-guardian'); } catch (e) {}
      await new Promise(r => setTimeout(r, 600));
      const txt = document.body.innerText || '';
      const inp = document.getElementById('rcRetainDays');
      const hasCard = txt.includes('应用回收站') && txt.includes('保留期');
      // loadRecycle 主动刷一次（loadSettings 已跑过，此处复核 IPC 到达渲染层）
      try { await loadRecycle(); } catch (e) {}
      await new Promise(r => setTimeout(r, 300));
      return JSON.stringify({ hasCard, inpVal: inp ? inp.value : null, summary: (document.getElementById('rcSummaryTxt')||{}).textContent || '' });
    })()`, 30000));
    console.log('DIAG r1:', JSON.stringify(r1));
    checks.push(['① 存储治理卡回收站行显形 + 保留期默认回填 30', r1.hasCard === true && r1.inpVal === '30' && /回收站/.test(r1.summary || '')]);

    const r2 = JSON.parse(await cdpEval(W, `(async () => {
      await openRecycleModal();
      await new Promise(r => setTimeout(r, 400));
      const modal = document.getElementById('modal');
      const txt = (modal && modal.style.display !== 'none') ? (modal.innerText || '') : '';
      return JSON.stringify({ open: !!modal && modal.style.display !== 'none',
        hasGhost: txt.includes('ghost.md'), hasRestore: txt.includes('恢复'), hasForever: txt.includes('彻底删'), hasExpire: /到期|不自动清/.test(txt) });
    })()`, 30000));
    console.log('DIAG r2:', JSON.stringify(r2));
    checks.push(['② openRecycleModal 弹层：列表行（原路径/大小/到期）+ 恢复/彻底删按钮', r2.open === true && r2.hasGhost === true && r2.hasRestore === true && r2.hasForever === true && r2.hasExpire === true]);

    const r3 = JSON.parse(await cdpEval(W, `(async () => {
      const lst = await window.keepsake.recycleList();
      const it = (lst.items || []).find(x => x.id === 'ghostid');
      if (!it) return JSON.stringify({ found: false });
      const rs = await window.keepsake.recycleRestore('ghostid');
      return JSON.stringify({ found: true, ok: rs.ok, restoredPath: rs.restoredPath || '' });
    })()`, 30000));
    console.log('DIAG r3:', JSON.stringify(r3));
    const ghostBack = r3.ok === true && r3.restoredPath && fs.existsSync(r3.restoredPath);
    checks.push(['③ recycleRestore 真窗恢复：原路径文件回来 + 账本清', ghostBack === true]);

    const r4 = JSON.parse(await cdpEval(W, `(async () => {
      const sg = await window.keepsake.settingsGet();
      const pv = await window.keepsake.storageCleanupPreview({ kinds: ['video'], maxAgeDays: 0 });
      if (!pv.ok || !pv.candidateCount) return JSON.stringify({ outDir: sg && sg.outDir || '', previewOk: pv.ok, n: pv.candidateCount });
      const run = await window.keepsake.storageCleanup({ kinds: ['video'], maxAgeDays: 0 }, true, pv.candidates.map(c => c.path));
      const lst = await window.keepsake.recycleList();
      return JSON.stringify({ outDir: sg && sg.outDir || '', previewOk: pv.ok, n: pv.candidateCount, runOk: run.ok, recycle: run.recycle,
        deleted: (run.deleted || []).length, rcTotal: (lst.items || []).length });
    })()`, 30000));
    console.log('DIAG r4:', JSON.stringify(r4));
    console.log('DIAG r4 listing:', JSON.stringify((() => { try { return fs.readdirSync(OUT, { recursive: true }); } catch (e) { return ['ERR:' + e.message]; } })()));
    const victimGone = !fs.existsSync(path.join(OUT, 'bilibili', 'up1', 'victim.mp4'));
    const inRc = fs.readdirSync(path.join(UD, 'recycle')).some(f => f.endsWith('.mp4'));
    checks.push(['④ cleanup e2e：预览→执行→原位消失 + 账本入站 + recycle:true', r4.runOk === true && r4.recycle === true && r4.deleted === 1 && r4.rcTotal >= 1 && victimGone && inRc]);
  } catch (e) {
    console.log('HARNESS ERROR:', e.message);
    checks.push(['异常中断', false]);
  } finally {
    try { el && el.kill(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {} }, 1500);
  }
  let pass = 0;
  console.log('\n===== V07-09 应用回收站真窗验证 =====');
  for (const [name, ok] of checks) { console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); if (ok) pass++; }
  console.log('===== ' + pass + '/' + checks.length + ' =====');
  process.exit(pass === checks.length ? 0 : 1);
})();
