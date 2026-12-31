// V08-02 字幕工作台 真窗端到端：
//   临时 userData（拷贝真实 userData + 隔离 outDir 放假视频与 .srt）→ 真 Electron + CDP：
//   ① preload 8 接口 + UI 函数存在
//   ② 打开工作台：浮层可见、3 句渲染、播放器挂上媒体
//   ③ 改原文 → 保存草稿落盘（UD/subwork 草稿文件含改后文本）
//   ④ 拆分 → 4 句；合并 → 回 3 句且文本还原
//   ⑤ 搜索替换（#swbQ/#swbR + swbReplaceAll）
//   ⑥ 术语表保存并应用（写 glossary.json + 命中替换）
//   ⑦ 撤销/重做
//   ⑧ 导出双语 SRT（.zh.srt 落盘含译文）
//   ⑨ 关闭浮层 + 全程无 JS 异常
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const SRC_UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-kbrepro-ud';
const UD = path.join(os.tmpdir(), 'ks-subwb-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9400;
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 60000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 600)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}

const SRT = [
  '1', '00:00:00,500 --> 00:00:03,000', '傍晚的时候，小镇的街道慢慢安静下来。', '',
  '2', '00:00:03,200 --> 00:00:06,400', '卖糖葫芦的老人收起摊子。', '',
  '3', '00:00:06,500 --> 00:00:09,000', '孩子们追着最后一点晚霞跑回家。', '',
].join('\n');

(async () => {
  let el = null;
  try {
    fs.mkdirSync(DL, { recursive: true });
    if (fs.existsSync(SRC_UD)) {
      fs.cpSync(SRC_UD, UD, { recursive: true, filter: s => !/Cache|GPU|Dawn|Dictionaries|Code Cache|blob_storage|Partitions|IndexedDB|Local Storage|Session Storage|Shared Storage|WebStorage|subwork/.test(s) });
    }
    // outDir 指向本测试隔离目录，放一个假视频 + 真 srt
    let st = {};
    try { st = JSON.parse(fs.readFileSync(path.join(UD, 'settings.json'), 'utf8')); } catch (e) {}
    st.outDir = DL;
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify(st, null, 2));
    const media = path.join(DL, 'vid.mp4');
    const srtFile = path.join(DL, 'vid.srt');
    fs.writeFileSync(media, 'fake-media-bytes');
    fs.writeFileSync(srtFile, SRT, 'utf8');
    try { fs.rmSync(path.join(UD, 'subwork'), { recursive: true, force: true }); } catch (e) {}

    const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
    delete env.ELECTRON_RUN_AS_NODE;
    const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
    if (!page) throw new Error('CDP 页面未就绪');
    const W = page.webSocketDebuggerUrl;
    const J = s => JSON.stringify(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

    const boot = JSON.parse(await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 4000));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
      const api = ['subOpen', 'subSaveDraft', 'subExport', 'subDiscardDraft', 'subGlossaryGet', 'subGlossarySet', 'subAiPolish', 'subAiTranslate'].every(k => typeof window.keepsake[k] === 'function');
      const fn = ['subWorkbench', 'openSubWorkbench', 'swbSaveNow', 'swbUndo', 'swbRedo', 'swbSplit', 'swbMerge', 'swbReplaceAll', 'swbApplyGlossary', 'swbPolish', 'swbTranslate', 'swbExport'].every(k => typeof window[k] === 'function');
      return JSON.stringify({ api, fn, srt: ${J(srtFile)}, media: ${J(media)} });
    })()`));
    checks.push(['⓪ preload 8 个 sub* 接口 + 工作台 UI 函数全部存在', boot.api === true && boot.fn === true]);

    const open = JSON.parse(await cdpEval(W, `(async () => {
      await subWorkbench(${J(media)});
      await new Promise(r => setTimeout(r, 600));
      const ov = document.getElementById('subwb');
      return JSON.stringify({
        visible: !!ov && ov.hidden === false,
        cues: document.querySelectorAll('#swbList .swb-cue').length,
        hasVideo: !!document.getElementById('swbPlayer'),
        first: (document.querySelector('#swbList .swb-ta') || {}).value || '',
        btns: ['保存字幕', '导出双语 SRT', 'AI 润色', 'AI 翻译待译', '术语表', '全部替换'].every(t => [...ov.querySelectorAll('button')].some(b => (b.textContent || '').includes(t))),
        title: /字幕工作台/.test(ov.innerText || '')
      });
    })()`));
    console.log('打开工作台:', JSON.stringify(open));
    checks.push(['① 浮层可见、渲染 3 句、播放器挂载、工具栏按钮齐全', open.visible === true && open.cues === 3 && open.hasVideo === true && open.btns === true && open.first === '傍晚的时候，小镇的街道慢慢安静下来。' && open.title === true]);

    const edit = JSON.parse(await cdpEval(W, `(async () => {
      swbEdit(0, 'src', '改过的第一句');
      const r = await swbSaveNow();
      await new Promise(r => setTimeout(r, 200));
      return JSON.stringify({ ok: !!(r && r.ok), saved: (document.getElementById('swbSaved') || {}).textContent || '', dirty: _swb.dirty });
    })()`));
    await sleep(300);
    const draftDir = path.join(UD, 'subwork');
    const draftFiles = fs.existsSync(draftDir) ? fs.readdirSync(draftDir).filter(f => f.endsWith('.json') && f !== 'glossary.json') : [];
    let draftHas = false;
    if (draftFiles.length) draftHas = fs.readFileSync(path.join(draftDir, draftFiles[0]), 'utf8').includes('改过的第一句');
    console.log('编辑保存:', JSON.stringify(edit), '草稿文件:', draftFiles);
    checks.push(['② 改原文 → 保存草稿成功且草稿文件落盘含改后文本', edit.ok === true && edit.dirty === false && draftFiles.length === 1 && draftHas === true]);

    const sm = JSON.parse(await cdpEval(W, `(async () => {
      swbCaret(0, { selectionStart: 3 });
      swbSplit(0);
      const afterSplit = _swb.cues.length;
      const left = _swb.cues[0].src, right = _swb.cues[1].src;
      swbMerge(0);
      const afterMerge = _swb.cues.length;
      return JSON.stringify({ afterSplit, left, right, afterMerge, merged: _swb.cues[0].src, second: _swb.cues[1].src });
    })()`));
    console.log('拆分合并:', JSON.stringify(sm));
    checks.push(['③ 光标处拆分 → 4 句（左「改过的」右「第一句」）；合并 → 回 3 句且文本还原', sm.afterSplit === 4 && sm.left === '改过的' && sm.right === '第一句' && sm.afterMerge === 3 && sm.merged === '改过的第一句' && sm.second === '卖糖葫芦的老人收起摊子。']);

    const rep = JSON.parse(await cdpEval(W, `(async () => {
      document.getElementById('swbQ').value = '第一句';
      document.getElementById('swbR').value = '第二句';
      swbReplaceAll();
      return JSON.stringify({ src0: _swb.cues[0].src, n: _swb.cues.length });
    })()`));
    console.log('搜索替换:', JSON.stringify(rep));
    checks.push(['④ 全部替换：第 1 句「第一句」→「第二句」', rep.src0 === '改过的第二句' && rep.n === 3]);

    const gl = JSON.parse(await cdpEval(W, `(async () => {
      swbToggleGloss();
      document.getElementById('swbGlossTa').value = '第二句=第二句话';
      await swbSaveGlossary(true);
      return JSON.stringify({ src0: _swb.cues[0].src, terms: _swb.glossary.length });
    })()`));
    await sleep(200);
    let glossFileHas = false;
    try { glossFileHas = fs.readFileSync(path.join(draftDir, 'glossary.json'), 'utf8').includes('第二句话'); } catch (e) {}
    console.log('术语表:', JSON.stringify(gl), 'glossary.json 落盘:', glossFileHas);
    checks.push(['⑤ 术语表保存并应用：第 1 句变「改过的第二句话」且 glossary.json 落盘', gl.src0 === '改过的第二句话' && gl.terms === 1 && glossFileHas === true]);

    const ur = JSON.parse(await cdpEval(W, `(async () => {
      swbUndo();
      const afterUndo = _swb.cues[0].src;
      swbRedo();
      const afterRedo = _swb.cues[0].src;
      return JSON.stringify({ afterUndo, afterRedo });
    })()`));
    console.log('撤销重做:', JSON.stringify(ur));
    checks.push(['⑥ 撤销回到替换前「改过的第二句」；重做回到「改过的第二句话」', ur.afterUndo === '改过的第二句' && ur.afterRedo === '改过的第二句话']);

    const ex = JSON.parse(await cdpEval(W, `(async () => {
      swbEdit(0, 'dst', '译文A');
      swbEdit(1, 'dst', '译文B');
      await swbExport('bilingual');
      return JSON.stringify({ dirty: _swb.dirty, saved: (document.getElementById('swbSaved') || {}).textContent || '' });
    })()`));
    await sleep(300);
    const biFile = path.join(DL, 'vid.zh.srt');
    const biTxt = fs.existsSync(biFile) ? fs.readFileSync(biFile, 'utf8') : '';
    console.log('导出双语:', JSON.stringify(ex), 'zh.srt 存在:', fs.existsSync(biFile));
    checks.push(['⑦ 导出双语 SRT：vid.zh.srt 落盘含改后原文与译文', ex.dirty === false && ex.saved === '已导出' && biTxt.includes('改过的第二句话\n译文A') && biTxt.includes('2\n00:00:03,200 --> 00:00:06,400\n卖糖葫芦的老人收起摊子。\n译文B')]);

    const cls = JSON.parse(await cdpEval(W, `(async () => {
      await swbClose();
      await new Promise(r => setTimeout(r, 300));
      const ov = document.getElementById('subwb');
      return JSON.stringify({ hidden: !ov || ov.hidden === true, cur: _swb === null, errs: window.__errs });
    })()`));
    console.log('关闭:', JSON.stringify(cls));
    checks.push(['⑧ 关闭浮层（隐藏并清空状态）且全程无 JS 异常', cls.hidden === true && cls.cur === true && (cls.errs || []).length === 0]);

    let ok = 0;
    for (const [name, pass] of checks) { console.log((pass ? '[PASS] ' : '[FAIL] ') + name); if (pass) ok++; }
    console.log(ok + '/' + checks.length);
    try { el.kill(); } catch (e) {}
    await sleep(800);
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
    process.exit(ok === checks.length ? 0 : 1);
  } catch (e) {
    console.error('FATAL', e);
    try { if (el) el.kill(); } catch (e2) {}
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e3) {}
    process.exit(1);
  }
})();
