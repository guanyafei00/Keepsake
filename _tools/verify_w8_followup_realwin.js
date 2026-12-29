// W8 收尾 + V07-07 复核修复真窗验证（6 项）：
// ① B1 回归：保存搜索（kind='all'）应用后 libFacets.kind 必须为空串（旧实现恒过滤致列表空）
// ② 合集创建+加入（动态取真实库文件 path）
// ③ 合集浏览视图：下拉进入 → 横幅显形 + 列表按合集过滤（1/1）
// ④ 批量条「加入合集」按钮显形
// ⑤ 备注编辑框：抽屉 #dNoteBox 存在 → drawerNoteSave 保存 → notes 表回读 + 行内「有备注」徽标
// ⑥ W8③ prune 自动挂钩：悬空 key（假路径）在完整扫描后台任务后被清出合集，真实文件保留
// 引擎口径（offline/截断不剪、悬空拒绝等）由 test_w8_followup.js 单测覆盖。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const PORT = 9371;
const UD = path.join(os.tmpdir(), 'ks-w8-rw-' + Date.now());
const MEDIA = path.join(UD, 'media');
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
    fs.mkdirSync(path.join(MEDIA, 'demo组'), { recursive: true });
    fs.writeFileSync(path.join(MEDIA, 'demo组', 'demo.mp4'), Buffer.alloc(64 * 1024, 7));
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ autoUpdate: false, outDir: MEDIA }));
    ({ el, W } = await boot());

    // 进档案页，等扫描出真实文件
    const lib = JSON.parse(await cdpEval(W, `(async () => {
      try { switchPage('lib'); } catch (e) {}
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 1000));
        if (libData && libData.groups && libData.groups.some(g => (g.files || []).length)) break;
      }
      const g = (libData.groups || []).find(x => (x.files || []).length);
      const f = g ? g.files[0] : null;
      return JSON.stringify({ ok: !!f, gKey: g ? g.key : '', path: f ? f.path : '' });
    })()`, 45000));
    console.log('DIAG lib:', JSON.stringify(lib));
    checks.push(['⓪ 真实文件入库（outDir 造文件 + 扫描）', lib.ok === true && !!lib.path]);

    // ① B1 回归：保存搜索 kind='all' → 应用后 libFacets.kind 必须是空串
    const b1 = JSON.parse(await cdpEval(W, `(async () => {
      const r = await window.keepsake.tagsMutate('searchSave', { name: 'B1回归', filter: { kw: '', tagsFilter: [], starred: false, tag: '', time: 'all', kind: 'all' } });
      if (!(r && r.ok)) return JSON.stringify({ ok: false, reason: r && r.reason });
      tagData = r.data; tagDeriveSets();
      const id = r.data.searches.find(s => s.name === 'B1回归').id;
      tagApplySearch(String(id));
      await new Promise(rr => setTimeout(rr, 400));
      return JSON.stringify({ ok: true, facetKind: libFacets.kind, libKind: libKind, sel: tagSearchSel ? 'sel' : 'no' });
    })()`, 20000));
    console.log('DIAG b1:', JSON.stringify(b1));
    checks.push(['① B1 修复：应用 kind=all 的保存搜索后 libFacets.kind===""（旧实现恒空列表）', b1.ok === true && b1.facetKind === '' && b1.libKind === 'all']);

    // ② 合集创建 + 加入真实文件
    const coll = JSON.parse(await cdpEval(W, `(async () => {
      const P = ${JSON.stringify(lib.path)};
      const r = await window.keepsake.tagsMutate('collCreate', { name: 'W8合集' });
      if (!(r && r.ok)) return JSON.stringify({ ok: false, reason: r && r.reason });
      const cid = r.result.id;
      const r2 = await window.keepsake.tagsMutate('collAdd', { id: cid, keys: [P] });
      await loadTagData();
      const c = (tagData.collections || []).find(x => x.id === cid);
      return JSON.stringify({ ok: true, cid, keys: c ? c.keys : null });
    })()`, 20000));
    console.log('DIAG coll:', JSON.stringify(coll));
    checks.push(['② 合集创建+加入真实文件（collList 回带 keys）', coll.ok === true && Array.isArray(coll.keys) && coll.keys.includes(lib.path)]);

    // ③ 合集浏览视图：下拉进入 → 横幅 + 计数 1/1；④ 批量条「加入合集」按钮
    const view = JSON.parse(await cdpEval(W, `(async () => {
      libViewGo('manual');      // 档案页默认订阅画廊视图不渲染平铺列表/横幅——切 manual 视图验证
      await new Promise(r => setTimeout(r, 400));
      libCollGo(${coll.cid});
      await new Promise(r => setTimeout(r, 600));
      const bar = document.querySelector('#libTagBar');
      const sel = document.querySelector('#tagCollSel');
      const cnt = document.querySelector('#rvLibResult');
      const bulk = document.querySelector('#libBulkBar');
      return JSON.stringify({
        collId: libCollId,
        banner: /正在浏览合集/.test(document.body.innerHTML),
        selSelected: !!sel && String(sel.value) === String(${coll.cid}),
        count: cnt ? (cnt.textContent || '') : '',
        bulkBtn: !!bulk && [...bulk.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '加入合集'),
        bulkBtn2: !!bulk && [...bulk.querySelectorAll('button')].some(b => (b.textContent || '').trim() === '移出合集')
      });
    })()`, 20000));
    console.log('DIAG view:', JSON.stringify(view));
    checks.push(['③ 合集浏览视图：libCollId 生效 + 横幅显形 + 计数 1/1 + 下拉选中态', view.collId === coll.cid && view.banner === true && view.selSelected === true && /^1 \//.test(view.count)]);
    checks.push(['④ 批量条「加入合集/移出合集」按钮显形', view.bulkBtn === true && view.bulkBtn2 === true]);

    // ⑤ 备注编辑框：抽屉打开 → 填写 → drawerNoteSave → notes 回读 + 行内「有备注」
    const note = JSON.parse(await cdpEval(W, `(async () => {
      const P = ${JSON.stringify(lib.path)};
      const G = ${JSON.stringify(lib.gKey)};
      libCollGo('');            // 退出合集回到全库，行内徽标断言在全库列表做
      libViewGo('manual');      // 平铺列表视图才有行内「有备注」徽标
      await new Promise(r => setTimeout(r, 400));
      openFileDrawer(G, P);
      await new Promise(r => setTimeout(r, 300));
      const ta = document.querySelector('#dNoteBox');
      if (!ta) return JSON.stringify({ ok: false, reason: 'no dNoteBox' });
      ta.value = 'W8真窗备注';
      await drawerNoteSave(G, P);
      await new Promise(r => setTimeout(r, 400));
      const meta = document.querySelector('#dNoteMeta');
      closeLibDrawer();
      await new Promise(r => setTimeout(r, 300));
      const up = ((libData.groups || []).find(x => x.key === G) || {}).uploader || '—';
      libUnfold.add(up);        // 分组默认折叠（夜审计③：折叠组不渲染行）——展开后徽标才可见
      renderLibrary();
      await new Promise(r => setTimeout(r, 400));
      const d = await window.keepsake.tagsData();
      const listHtml = document.querySelector('#libList') ? document.querySelector('#libList').innerHTML : '';
      return JSON.stringify({
        ok: true,
        libView: libView,
        saved: d.data && d.data.notes && d.data.notes[P] === 'W8真窗备注',
        notesKeys: d.data && d.data.notes ? Object.keys(d.data.notes) : null,
        tagDataNotes: tagData && tagData.notes ? Object.keys(tagData.notes) : null,
        metaTxt: meta ? meta.textContent : '',
        listHead: listHtml.slice(0, 200),
        badge: /有备注/.test(listHtml)
      });
    })()`, 25000));
    console.log('DIAG note:', JSON.stringify(note));
    checks.push(['⑤ 备注编辑框：抽屉 #dNoteBox → 保存 → notes 表回读 + 行内「有备注」徽标', note.ok === true && note.saved === true && /已保存备注/.test(note.metaTxt) && note.badge === true]);

    // ⑥ prune 自动挂钩：悬空 key 完整扫描后被清出合集，真实文件保留
    const prune = JSON.parse(await cdpEval(W, `(async () => {
      const P = ${JSON.stringify(lib.path)};
      const cid = ${coll.cid};
      await window.keepsake.tagsMutate('collAdd', { id: cid, keys: ['C:\\\\ghost\\\\x.mp4'] });
      let before = ((await window.keepsake.tagsData()).data.collections.find(c => c.id === cid).keys || []);
      if (!before.includes('C:\\\\ghost\\\\x.mp4')) return JSON.stringify({ ok: false, reason: 'ghost 未加入', before });
      await loadLibrary(true);   // 触发完整扫描 → 后台 reindex 循环 → pruneAfterScan
      let after = null;
      for (let i = 0; i < 15; i++) {
        await new Promise(r => setTimeout(r, 1000));
        const ks = ((await window.keepsake.tagsData()).data.collections.find(c => c.id === cid).keys || []);
        if (!ks.includes('C:\\\\ghost\\\\x.mp4')) { after = ks; break; }
      }
      return JSON.stringify({ ok: true, after });
    })()`, 45000));
    console.log('DIAG prune:', JSON.stringify(prune));
    checks.push(['⑥ W8③ prune 自动挂钩：悬空 ghost key 扫描后被清，真实文件保留', prune.ok === true && Array.isArray(prune.after) && !prune.after.includes('C:\\ghost\\x.mp4') && prune.after.includes(lib.path)]);
  } catch (e) {
    console.log('HARNESS ERROR:', e.message);
    checks.push(['异常中断', false]);
  } finally {
    try { el && el.kill(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {} }, 1500);
  }
  let pass = 0;
  console.log('\n===== W8 收尾+复核修复真窗验证 =====');
  for (const [name, ok] of checks) { console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); if (ok) pass++; }
  console.log('===== ' + pass + '/' + checks.length + ' =====');
  process.exit(pass === checks.length ? 0 : 1);
})();
