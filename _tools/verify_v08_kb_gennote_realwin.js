// V08 真窗端到端：知识库 → 笔记 → 点「生成笔记」按钮（DOM click，验 onclick 引号修复后的整条链）
// 流程：真实 userData 拷贝 + settings 指本地 mock AI（localhost http）→ 展开全部 → 点样本「生成笔记」
// 断言：①按钮 onclick 带引号 ②点击后按钮变「生成中…」且 disabled（onclick 真执行） ③mock 收到请求
//      ④完成后 toast「笔记已生成」 ⑤磁盘落 <UD>/知识库/珍大户/<标题>.md 含 YAML 头 + mock 内容 ⑥行按钮变「打开笔记」
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const SRC_UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-kbrepro-ud';
const UD = path.join(os.tmpdir(), 'ks-kbgen-rw-' + Date.now());
const PORT = 9391, AI_PORT = 9461;
const SAMPLE = '为什么国家突然这么重视2027年的股市';
const MOCK_BODY = '## 要点\n\n- 测试要点 A（mock）\n- 测试要点 B（mock）\n';
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 40000) {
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
    fs.cpSync(SRC_UD, UD, { recursive: true, filter: s => !/Cache|GPU|Dawn|Dictionaries|Code Cache|blob_storage|Partitions|IndexedDB|Local Storage|Session Storage|Shared Storage|WebStorage/.test(s) });
    const sp = path.join(UD, 'settings.json');
    const st = JSON.parse(fs.readFileSync(sp, 'utf8'));
    st.aiUrl = 'http://127.0.0.1:' + AI_PORT + '/v1'; st.aiKey = 'mock-key'; st.aiModel = 'mock-model';
    fs.writeFileSync(sp, JSON.stringify(st, null, 2));
    const aiReqs = [];
    aiSrv = http.createServer((req, res) => {
      let b = ''; req.on('data', c => b += c); req.on('end', () => {
        aiReqs.push({ url: req.url, auth: !!req.headers.authorization, len: b.length, model: (() => { try { return JSON.parse(b).model; } catch (e) { return ''; } })() });
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: MOCK_BODY } }] }));
        }, 1500);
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

    // 等待后台索引完成（kbNotes 出现样本）
    let found = false;
    for (let i = 0; i < 30 && !found; i++) {
      const r = await cdpEval(W, `(async () => { try { const r = await window.keepsake.kbNotes(); return JSON.stringify({ n: r.docs.length, has: r.docs.some(d => String(d.title || '').includes(${JSON.stringify(SAMPLE)}) && !d.noteFile), aiReady: r.aiReady }); } catch (e) { return JSON.stringify({ err: String(e && e.message || e) }); } })()`);
      found = /"has":true/.test(r);
      if (!found) await sleep(2000);
      if (i === 0) console.log('kbNotes 初查:', r);
    }
    checks.push(['后台索引完成，kbNotes 出现样本(仅有文稿)', found]);

    // 打开知识库 → 笔记 tab → 全部展开
    await cdpEval(W, `(async () => {
      switchPage('knowledge'); await new Promise(r => setTimeout(r, 300));
      kbSetTab('notes'); await new Promise(r => setTimeout(r, 1500));
      if (typeof kbNotesExpandToggle === 'function' && !kbNotesExpandAll) kbNotesExpandToggle();
      await new Promise(r => setTimeout(r, 800));
      return 'ok';
    })()`);

    const pre = JSON.parse(await cdpEval(W, `JSON.stringify((() => {
      const b = [...document.querySelectorAll('.kb-note-row button')].find(x => (x.getAttribute('onclick') || '').includes(${JSON.stringify(SAMPLE)}));
      return { found: !!b, onclick: b ? b.getAttribute('onclick') : '', txt: b ? b.textContent.trim() : '' };
    })())`));
    console.log('按钮预览:', JSON.stringify({ found: pre.found, txt: pre.txt, onclick: pre.onclick.slice(0, 120) }));
    checks.push(['①按钮 onclick 属性单引号包裹路径（含 \\ 转义）', pre.found && /^kbGenNote\('D:\\\\/.test(pre.onclick)]);

    // DOM click（真走 onclick 属性路径）
    await cdpEval(W, `(() => { const b = [...document.querySelectorAll('.kb-note-row button')].find(x => (x.getAttribute('onclick') || '').includes(${JSON.stringify(SAMPLE)})); if (b) b.click(); return !!b; })()`);
    await sleep(350);
    const mid = JSON.parse(await cdpEval(W, `JSON.stringify((() => {
      const b = [...document.querySelectorAll('.kb-note-row button')].find(x => (x.getAttribute('onclick') || '').includes(${JSON.stringify(SAMPLE)}));
      return { busy: kbNotesBusy, txt: b ? b.textContent.trim() : '', disabled: b ? b.disabled : null, errs: window.__errs };
    })())`));
    console.log('点击后 0.35s:', JSON.stringify(mid));
    checks.push(['②点击后进入生成态（按钮「生成中…」+ disabled + 无 JS 异常）', mid.busy === true && mid.txt === '生成中…' && mid.disabled === true && (mid.errs || []).length === 0]);

    // 等生成完成（mock 1.5s + 写盘 + 刷新清单）
    let state = null;
    for (let i = 0; i < 20; i++) {
      await sleep(700);
      state = JSON.parse(await cdpEval(W, `JSON.stringify({
        busy: kbNotesBusy,
        toasts: [...document.querySelectorAll('.toast-card')].map(c => c.innerText.replace(/\\s+/g, ' ').slice(0, 120)),
        btn: (() => { const b = [...document.querySelectorAll('.kb-note-row button')].find(x => /打开笔记|生成笔记/.test(x.textContent) && (x.closest('.kb-note-row') || {}).innerText && x.closest('.kb-note-row').innerText.includes(${JSON.stringify(SAMPLE)})); return b ? b.textContent.trim() : ''; })(),
        errs: window.__errs
      })`));
      if (state.busy === false && /已生成/.test((state.toasts || []).join('|'))) break;
    }
    console.log('完成后:', JSON.stringify(state));
    checks.push(['③mock AI 收到 1 次请求（Bearer + 模型名）', aiReqs.length === 1 && aiReqs[0].auth === true && aiReqs[0].model === 'mock-model' && /\/chat\/completions$/.test(aiReqs[0].url)]);
    checks.push(['④toast 显示「笔记已生成」', (state.toasts || []).some(t => /笔记已生成/.test(t))]);
    const dir = path.join(UD, '知识库', '珍大户');
    let md = null, mdContent = '';
    try { md = fs.readdirSync(dir).map(f => path.join(dir, f)).find(f => f.endsWith('.md')); if (md) mdContent = fs.readFileSync(md, 'utf8'); } catch (e) {}
    checks.push(['⑤磁盘落盘 <UD>/知识库/珍大户/<标题>.md', !!md && path.basename(md).includes(SAMPLE)]);
    checks.push(['⑥笔记含 YAML 头（tool: keepsake-kb）+ mock 正文', /^---\n[\s\S]*tool: keepsake-kb[\s\S]*---\n/.test(mdContent) && mdContent.includes('测试要点 A（mock）')]);
    checks.push(['⑦行按钮刷新为「打开笔记」', state.btn === '打开笔记']);
    checks.push(['⑧全程无 JS 异常', (state.errs || []).length === 0]);

    let ok = 0;
    for (const [name, pass] of checks) { console.log((pass ? '[PASS] ' : '[FAIL] ') + name); if (pass) ok++; }
    console.log(ok + '/' + checks.length);
    el.kill(); try { aiSrv.close(); } catch (e) {}
    process.exit(ok === checks.length ? 0 : 1);
  } catch (e) { console.log('ERR', e.message); if (el) el.kill(); if (aiSrv) aiSrv.close(); process.exit(1); }
})();
