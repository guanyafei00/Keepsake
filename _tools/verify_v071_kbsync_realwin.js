// V07.1 真窗端到端：知识库对接（Obsidian 目录直连 / IMA 配置加密落盘 / 测试连接失败透出 / 生成自动推送失败不阻断）
// 用临时 userData 副本 + 本地 mock AI；IMA 凭据为假值（真请求 ima.qq.com 只会鉴权失败，用来验证错误透出）。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const SRC_UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-kbrepro-ud';
const UD = path.join(os.tmpdir(), 'ks-kbsync-rw-' + Date.now());
const OBS_DIR = path.join(os.tmpdir(), 'ks-obsidian-vault-' + Date.now());
const PORT = 9393, AI_PORT = 9462;
const SAMPLE = '为什么国家突然这么重视2027年的股市';
const MOCK_BODY = '## 要点\n\n- 测试要点 A（mock）\n';
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 60000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 400)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}

(async () => {
  let el = null, aiSrv = null;
  try {
    fs.mkdirSync(OBS_DIR, { recursive: true });
    fs.cpSync(SRC_UD, UD, { recursive: true, filter: s => !/Cache|GPU|Dawn|Dictionaries|Code Cache|blob_storage|Partitions|IndexedDB|Local Storage|Session Storage|Shared Storage|WebStorage/.test(s) });
    const sp = path.join(UD, 'settings.json');
    const st = JSON.parse(fs.readFileSync(sp, 'utf8'));
    st.aiUrl = 'http://127.0.0.1:' + AI_PORT + '/v1'; st.aiKey = 'mock-key'; st.aiModel = 'mock-model';
    delete st.kbOutDir; delete st.kbSync;
    fs.writeFileSync(sp, JSON.stringify(st, null, 2));
    aiSrv = http.createServer((req, res) => {
      let b = ''; req.on('data', c => b += c); req.on('end', () => {
        setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: MOCK_BODY } }] })); }, 800);
      });
    });
    await new Promise(r => aiSrv.listen(AI_PORT, '127.0.0.1', r));

    const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json' }; delete env.ELECTRON_RUN_AS_NODE;
    el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'),
      ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
      { cwd: APP, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
    if (!page) throw new Error('CDP 页面未就绪');
    const W = page.webSocketDebuggerUrl;
    await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 4000));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
      return 'ok';
    })()`);

    // 等索引就绪
    let found = false;
    for (let i = 0; i < 30 && !found; i++) {
      const r = await cdpEval(W, `(async () => { try { const r = await window.keepsake.kbNotes(); return JSON.stringify({ has: r.docs.some(d => String(d.title || '').includes(${JSON.stringify(SAMPLE)}) && !d.noteFile), dir: r.dir }); } catch (e) { return JSON.stringify({ err: String(e && e.message || e) }); } })()`);
      found = /"has":true/.test(r);
      if (!found) await sleep(2000);
    }
    checks.push(['索引就绪：样本仅有文稿', found]);

    // 打开知识库笔记 tab，查对接按钮
    const btn = JSON.parse(await cdpEval(W, `(async () => {
      switchPage('knowledge'); await new Promise(r => setTimeout(r, 300));
      kbSetTab('notes'); await new Promise(r => setTimeout(r, 1500));
      const b = [...document.querySelectorAll('button')].find(x => (x.textContent || '').includes('对接 Obsidian'));
      return JSON.stringify({ found: !!b, onclick: b ? (b.getAttribute('onclick') || '') : '' });
    })()`));
    checks.push(['①笔记页出现「对接 Obsidian / IMA / Notion」按钮', btn.found && btn.onclick === 'openKbSync()']);

    // 点击打开弹层
    const modal = JSON.parse(await cdpEval(W, `(async () => {
      const b = [...document.querySelectorAll('button')].find(x => (x.textContent || '').includes('对接 Obsidian'));
      if (b) b.click();
      await new Promise(r => setTimeout(r, 900));
      const ids = ['kbSyncDir', 'kbSyncImaEn', 'kbSyncImaCid', 'kbSyncImaKey', 'kbSyncImaKb', 'kbSyncNoEn', 'kbSyncNoToken', 'kbSyncNoParent', 'kbSyncMsg'];
      return JSON.stringify({ title: document.getElementById('modalTitle').textContent, show: document.getElementById('modal').style.display, has: ids.every(id => !!document.getElementById(id)), dir: (document.getElementById('kbSyncDir') || {}).value || '' });
    })()`));
    console.log('弹层:', JSON.stringify({ title: modal.title, show: modal.show, has: modal.has }));
    checks.push(['②对接弹层打开且字段齐备', modal.show === 'flex' && modal.title === '知识库对接' && modal.has === true]);

    // 填自定义目录 + IMA 假凭据 + 启用 IMA，点保存
    const saved = JSON.parse(await cdpEval(W, `(async () => {
      document.getElementById('kbSyncDir').value = ${JSON.stringify(OBS_DIR)};
      document.getElementById('kbSyncImaEn').checked = true;
      document.getElementById('kbSyncImaCid').value = 'cid-test';
      document.getElementById('kbSyncImaKey').value = 'KEY-SECRET-123';
      document.getElementById('kbSyncImaKb').value = 'kb-test';
      kbSyncSave();
      await new Promise(r => setTimeout(r, 1500));
      const el = document.getElementById('kbSyncMsg');
      const notes = await window.keepsake.kbNotes();
      return JSON.stringify({ msg: el ? el.textContent : '', dirShown: (document.getElementById('kbSyncDir') || {}).value || '', keyPh: (document.getElementById('kbSyncImaKey') || {}).placeholder || '', notesDir: notes.dir, toasts: [...document.querySelectorAll('.toast-card')].map(c => c.innerText.replace(/\\s+/g, ' ').slice(0, 80)) });
    })()`));
    console.log('保存后:', JSON.stringify(saved).slice(0, 400));
    const disk = JSON.parse(fs.readFileSync(sp, 'utf8'));
    checks.push(['③保存后回显：目录=自定义 / clientId 保留 / Key 只显示已保存占位', saved.dirShown === OBS_DIR && saved.keyPh.includes('已保存')]);
    checks.push(['④磁盘 kbOutDir = 自定义目录，kbNotes.dir 同步', disk.kbOutDir === OBS_DIR && saved.notesDir === OBS_DIR]);
    checks.push(['⑤IMA API Key 落盘为 enc:v1: 密文（磁盘无明文）', /^enc:v1:/.test((disk.kbSync || {}).ima.apiKey || '') && !JSON.stringify(disk).includes('KEY-SECRET-123') && disk.kbSync.ima.clientId === 'cid-test' && disk.kbSync.ima.kbId === 'kb-test']);

    // 测试连接（真实请求 ima.qq.com，假凭据必失败，验证失败透出且不抛炸）
    const tested = JSON.parse(await cdpEval(W, `(async () => {
      kbSyncTest('ima');
      let msg = '';
      for (let i = 0; i < 40; i++) { await new Promise(r => setTimeout(r, 500)); msg = (document.getElementById('kbSyncMsg') || {}).textContent || ''; if (/连接失败|连接成功/.test(msg)) break; }
      return JSON.stringify({ msg, errs: window.__errs });
    })()`, 60000));
    console.log('测试连接:', JSON.stringify(tested).slice(0, 300));
    checks.push(['⑥测试连接失败原因透出到弹层（连接失败：…）且无 JS 异常', /连接失败/.test(tested.msg) && tested.msg.length > 6 && (tested.errs || []).length === 0]);

    // 关闭弹层，点生成笔记：本地生成成功 + 云同步失败不阻断
    await cdpEval(W, `(() => { closeModal(); return 'ok'; })()`);
    await cdpEval(W, `(async () => {
      if (typeof kbNotesExpandToggle === 'function' && !kbNotesExpandAll) kbNotesExpandToggle();
      await new Promise(r => setTimeout(r, 800));
      const b = [...document.querySelectorAll('.kb-note-row button')].find(x => (x.getAttribute('onclick') || '').includes(${JSON.stringify(SAMPLE)}));
      if (b) b.click();
      return !!b;
    })()`);
    let state = null;
    for (let i = 0; i < 30; i++) {
      await sleep(700);
      state = JSON.parse(await cdpEval(W, `JSON.stringify({ busy: kbNotesBusy, toasts: [...document.querySelectorAll('.toast-card')].map(c => c.innerText.replace(/\\s+/g, ' ').slice(0, 200)), errs: window.__errs })`));
      if (state.busy === false && (state.toasts || []).some(t => /笔记已生成/.test(t))) break;
    }
    console.log('生成后:', JSON.stringify(state).slice(0, 500));
    const dirOut = path.join(OBS_DIR, '珍大户');
    let md = null, mdContent = '';
    try { md = fs.readdirSync(dirOut).map(f => path.join(dirOut, f)).find(f => f.endsWith('.md')); if (md) mdContent = fs.readFileSync(md, 'utf8'); } catch (e) {}
    const toastAll = (state.toasts || []).join(' | ');
    checks.push(['⑦笔记写到自定义目录（Obsidian 直连）：<OBS>/珍大户/<标题>.md 含 YAML+正文', !!md && path.basename(md).includes(SAMPLE) && /^---\n[\s\S]*tool: keepsake-kb[\s\S]*---\n/.test(mdContent) && mdContent.includes('测试要点 A（mock）')]);
    checks.push(['⑧toast「笔记已生成」+ 云同步失败原因透出（不阻断本地落盘）', /笔记已生成/.test(toastAll) && /云同步失败：IMA/.test(toastAll)]);
    const stateFile = path.join(UD, 'kb-sync-state.json');
    let stateJson = {};
    try { stateJson = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (e) {}
    checks.push(['⑨推送失败不写成功账本（kb-sync-state 无该文件记录）', !Object.values(stateJson).some(v => v && v.ima)]);
    checks.push(['⑩全程无 JS 异常', (state.errs || []).length === 0]);

    let ok = 0;
    for (const [name, pass] of checks) { console.log((pass ? '[PASS] ' : '[FAIL] ') + name); if (pass) ok++; }
    console.log(ok + '/' + checks.length);
    el.kill(); try { aiSrv.close(); } catch (e) {}
    process.exit(ok === checks.length ? 0 : 1);
  } catch (e) { console.log('ERR', e.message); if (el) el.kill(); if (aiSrv) aiSrv.close(); process.exit(1); }
})();
