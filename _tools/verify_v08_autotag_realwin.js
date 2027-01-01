// V08-06 自动标签 / 结构化笔记 / AI 用量 真窗端到端（真 Electron + CDP 9411，隔离 userData/outDir；不碰真实库）
//   素材：真 ffmpeg 生成 10s mp4 + 2 句 .srt（[00:00]/[00:05] 锚点）+ 文章目录（article.md/meta.json）+ 本地 mock OpenAI HTTP
//   ① 设置页：自动标签开关 + 自定义 Prompt + 单价保存 → settings.json 落盘；AI 用量区显示累计 0 次与估算费用；「本地模型」按钮填 Ollama 地址并提示无需 Key
//   ② 媒体库 → 视频档案抽屉：手动标签 + 自动标签区状态（尚未生成 / AI 已就绪）
//   ③ 点「生成」：请求带 Bearer+模型，prompt 含自定义要求与带时间戳转写稿；结构化笔记（摘要/要点/实体/引用按钮）渲染；.struct.json/.struct.md 落盘；AI 标签 + 规则标签写入且手动标签保留
//   ④ 点 [00:05] 引用：打开独立阅读页并跳播到 5s 附近
//   ⑤ mock 500 失败：状态 error（第 2 次）、旧笔记与旧标签保留、出现「重试」按钮
//   ⑥ 重试成功：.struct.json 更新、自动标签替换（旧 AI 标签清理）、手动标签保留
//   ⑦ 「重建全部」：批量重建并覆盖笔记，手动标签仍保留
//   ⑧ 设置页 AI 用量：累计调用次数/token/估算费用与账本一致；ai-usage.json 不含 Key 与提示词
//   ⑨ 本地 Ollama 免 Key：aiSaveConfig 空 Key 的 localhost 地址 → aiReady=true；请求不带 Authorization 且成功生成
//   ⑩ 全程 0 JS 异常
'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-autotag-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9411, AI_PORT = 9471;
const MEDIA = path.join(DL, '测试视频.mp4');
const SRT = path.join(DL, '测试视频.srt');
const STRUCT_JSON = path.join(DL, '测试视频.struct.json');
const STRUCT_MD = path.join(DL, '测试视频.struct.md');
const ART_DIR = path.join(DL, '文章A');
const AI_URL = 'http://127.0.0.1:' + AI_PORT + '/v1';
const CUSTOM_PROMPT = '自定义要求：重点提炼方法论，标签偏技术向';
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => {
  const req = http.get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
  req.on('error', rej);
});
function cdpEval(wsUrl, expr, timeoutMs = 60000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 800)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
async function launch() {
  const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
  if (!page) { try { el.kill(); } catch (e) {} throw new Error('CDP 页面未就绪'); }
  const Ws = page.webSocketDebuggerUrl;
  await cdpEval(Ws, `(async () => {
    await new Promise(r => setTimeout(r, 4500));
    document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
    window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
    window.__toasts = [];
    const _orig = window.toast;
    window.toast = function () { try { window.__toasts.push(String(arguments[0] || '')); } catch (e) {} return _orig.apply(this, arguments); };
    return 'ok';
  })()`);
  return { el, Ws };
}

(async () => {
  let el = null, Ws = null, aiSrv = null;
  try {
    fs.mkdirSync(DL, { recursive: true });
    const ffBin = process.env.KS_FFMPEG || 'C:/Users/GG/AppData/Roaming/Keepsake/engines/ffmpeg.exe';
    if (!fs.existsSync(ffBin)) throw new Error('真实 ffmpeg 不存在：' + ffBin + '（可用 KS_FFMPEG 指定）');
    const ff = spawnSync(ffBin, ['-y', '-f', 'lavfi', '-i', 'color=c=0x1e3a8a:s=160x90:r=1', '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '10',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-g', '10', '-c:a', 'aac', '-b:a', '16k', '-shortest', MEDIA], { timeout: 60000, windowsHide: true, encoding: 'utf8' });
    if (ff.error || ff.status !== 0 || !fs.existsSync(MEDIA)) throw new Error('ffmpeg 生成素材失败：' + String((ff.error && ff.error.message) || ff.stderr || '').slice(-300));
    fs.writeFileSync(SRT, '1\n00:00:00,000 --> 00:00:05,000\n这是一段 AI 编程 教程 的第一句内容。\n\n2\n00:00:05,000 --> 00:00:09,000\n第二句内容讲的是 摄影 与 旅行。\n', 'utf8');
    fs.mkdirSync(path.join(ART_DIR, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(ART_DIR, 'article.md'), '# 文章标题A\n\n第一段正文内容，讲 AI 与自动化。\n\n第二段正文内容，讲文件归档与检索。\n', 'utf8');
    fs.writeFileSync(path.join(ART_DIR, 'meta.json'), JSON.stringify({ title: '文章A标题', author: '作者A', publishTime: '2026-01-01', url: 'https://example.com/a' }), 'utf8');
    fs.writeFileSync(path.join(ART_DIR, 'index.html'), '<html></html>', 'utf8');
    fs.writeFileSync(path.join(ART_DIR, 'assets', 'pic.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));

    // mock OpenAI：aiMode 控制返回
    let aiMode = 'ok';
    const aiReqs = [];
    const P1 = JSON.stringify({
      tags: ['AI结构化', '测试标签'], summary: '第一版结构化摘要',
      points: [{ text: '要点一：讲了第一件事', refs: ['[00:05]', '[99:99]'] }],
      entities: [{ name: '人物甲', kind: '人物', refs: ['[00:00]'] }],
    });
    const P2 = JSON.stringify({
      tags: ['重试标签'], summary: '重试成功摘要',
      points: [{ text: '重试要点', refs: ['[00:05]'] }],
    });
    const P3 = JSON.stringify({
      tags: ['重建全部标签'], summary: '重建全部摘要',
      points: [{ text: '重建要点', refs: ['[00:05]'] }],
    });
    const P4 = JSON.stringify({
      tags: ['本地标签'], summary: '本地模型摘要',
      points: [{ text: '本地要点', refs: ['[00:05]'] }],
    });
    aiSrv = http.createServer((req, res) => {
      let b = ''; req.on('data', c => b += c); req.on('end', () => {
        let j = {}, user = '', sys = '';
        try { j = JSON.parse(b); const um = (j.messages || []).find(m => m.role === 'user'); user = um ? um.content : ''; const sm = (j.messages || []).find(m => m.role === 'system'); sys = sm ? sm.content : ''; } catch (e) {}
        const model = j.model || '';
        aiReqs.push({ url: req.url, auth: !!req.headers.authorization, authVal: String(req.headers.authorization || ''), model, user, sys, mode: aiMode });
        if (aiMode === 'fail') {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'mock 500 内部错误' } }));
          return;
        }
        const content = aiMode === 'retry' ? P2 : aiMode === 'rebuild' ? P3 : aiMode === 'local' ? P4 : P1;
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 321, completion_tokens: 123 } }));
        }, 200);
      });
    });
    await new Promise((r, j) => { aiSrv.once('error', j); aiSrv.listen(AI_PORT, '127.0.0.1', r); });

    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false,
      aiUrl: AI_URL, aiKey: 'mock-key', aiModel: 'mock-model',
      diarizeOn: false, ocrOn: false, autoTagOn: false,
    }, null, 2));

    const a = await launch(); el = a.el; Ws = a.Ws;

    // ① 设置页：自动标签开关 + 自定义 Prompt + 单价 + 本地模型按钮
    const setRaw = await cdpEval(Ws, `(async () => {
      switchPage('settings');
      await new Promise(r => setTimeout(r, 1200));
      const chk0 = !!document.getElementById('autoTagChk').checked;
      const chk = document.getElementById('autoTagChk');
      chk.checked = true; chk.dispatchEvent(new Event('change'));
      for (let i = 0; i < 40; i++) { const t = (document.getElementById('autoTagCfgState') || {}).textContent || ''; if (/已开启/.test(t)) break; await new Promise(r => setTimeout(r, 100)); }
      document.getElementById('autoTagPromptBox').value = ${JSON.stringify(CUSTOM_PROMPT)};
      document.getElementById('autoTagSaveBtn').click();
      for (let i = 0; i < 40 && !window.__toasts.includes('自动标签与结构化笔记已开启 ✓'); i++) await new Promise(r => setTimeout(r, 100));
      document.getElementById('aiPriceIn').value = '2';
      document.getElementById('aiPriceOut').value = '8';
      document.getElementById('aiPriceSaveBtn').click();
      for (let i = 0; i < 40 && !window.__toasts.includes('AI 单价已保存 ✓'); i++) await new Promise(r => setTimeout(r, 100));
      for (let i = 0; i < 20; i++) { const t = (document.getElementById('aiUsageStat') || {}).textContent || ''; if (/估算费用/.test(t)) break; await new Promise(r => setTimeout(r, 100)); }
      const usage0 = (document.getElementById('aiUsageStat') || {}).textContent || '';
      const cfgState = (document.getElementById('autoTagCfgState') || {}).textContent || '';
      document.getElementById('useOllamaBtn').click();
      await new Promise(r => setTimeout(r, 150));
      const ollamaUrl = document.getElementById('aiUrl').value;
      const keyPh = document.getElementById('aiKey').placeholder;
      const hint = (document.getElementById('aiModelHint') || {}).textContent || '';
      // 还原 AI 输入框（未保存过，仅 UI 填充）
      document.getElementById('aiUrl').value = ${JSON.stringify(AI_URL)};
      document.getElementById('aiKey').placeholder = 'sk-...';
      delete document.getElementById('aiUrl').dataset.dirty;
      delete document.getElementById('aiKey').dataset.dirty;
      return JSON.stringify({ chk0, cfgState, usage0, ollamaUrl, keyPh, hint, toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 40000);
    console.log('设置页:', setRaw.slice(0, 700));
    const st = JSON.parse(setRaw);
    const sDisk = JSON.parse(fs.readFileSync(path.join(UD, 'settings.json'), 'utf8'));
    checks.push(['① 设置页：自动标签初始关→勾选开启并保存自定义 Prompt（≤2000 字）→ settings.json autoTagOn=true/autoTagPrompt 一致；单价 2/8 保存成功且用量区显示「累计调用 0 次 … 估算费用 ¥0.0000」；「本地模型」按钮填 http://127.0.0.1:11434/v1 并提示无需 Key',
      st.chk0 === false && sDisk.autoTagOn === true && sDisk.autoTagPrompt === CUSTOM_PROMPT && sDisk.aiPriceIn === 2 && sDisk.aiPriceOut === 8
      && /已开启/.test(st.cfgState) && /累计调用 0 次/.test(st.usage0) && /估算费用 ¥0\.0000/.test(st.usage0)
      && st.ollamaUrl === 'http://127.0.0.1:11434/v1' && /无需 Key/.test(st.keyPh) && /Ollama/.test(st.hint)
      && (st.toasts || []).includes('AI 单价已保存 ✓') && Array.isArray(st.errs) && st.errs.length === 0]);

    // ② 媒体库 → 手动标签 → 打开视频抽屉：状态「尚未生成」+ AI 已就绪
    const openRaw = await cdpEval(Ws, `(async () => {
      switchPage('library');
      await loadLibrary(true);
      for (let i = 0; i < 60 && !(typeof libData !== 'undefined' && libData && Array.isArray(libData.groups) && libData.groups.length); i++) await new Promise(r => setTimeout(r, 200));
      await tagMutate('createTag', { name: '手动保留', color: '#abcdef' });
      const tid = ((tagData && tagData.tags) || []).find(t => t.name === '手动保留').id;
      await tagMutate('assign', { tagId: tid, keys: [${JSON.stringify(MEDIA)}], on: true });
      let g = null, f = null;
      for (const gg of libData.groups) { const ff = (gg.files || []).find(x => x.path === ${JSON.stringify(MEDIA)}); if (ff) { g = gg; f = ff; break; } }
      if (!g) return JSON.stringify({ found: false, groups: libData.groups.length, errs: window.__errs || [] });
      openFileDrawer(g.key, f.path);
      for (let i = 0; i < 50; i++) { const el = document.getElementById('dAutoTagStat'); if (el) break; await new Promise(r => setTimeout(r, 150)); }
      const box = document.getElementById('dAutoTagBox');
      const stat = (document.getElementById('dAutoTagStat') || {}).textContent || '';
      const opsMeta = box ? (box.querySelector('.at-ops .meta') || {}).textContent || '' : '';
      return JSON.stringify({ found: true, gKey: g.key, hasText: !!f.hasText, kind: f.kind, hasRunBtn: !!document.getElementById('dAutoTagRunBtn'),
        stat, opsMeta, manualId: tid, errs: window.__errs || [] });
    })()`, 60000);
    console.log('抽屉:', openRaw.slice(0, 700));
    const op = JSON.parse(openRaw);
    checks.push(['② 媒体库扫到视频（hasText=true）→ 打开档案抽屉：自动标签区状态「尚未生成（自动开关已开…）」、显示「AI 已就绪」、有「生成」按钮；手动标签「手动保留」已指派',
      op.found === true && op.hasText === true && op.kind === 'video' && op.hasRunBtn === true
      && /尚未生成/.test(op.stat) && /自动开关已开/.test(op.stat) && /AI 已就绪/.test(op.opsMeta)
      && Array.isArray(op.errs) && op.errs.length === 0]);

    // ③ 点「生成」→ 结构化笔记 + 标签 + 落盘 + 请求校验
    const genRaw = await cdpEval(Ws, `(async () => {
      const btn = document.getElementById('dAutoTagRunBtn');
      if (btn) btn.click();
      for (let i = 0; i < 150; i++) {
        const st = (document.getElementById('dAutoTagStat') || {}).textContent || '';
        if (!(typeof _drawerATBusy !== 'undefined' && _drawerATBusy) && /已生成结构化笔记/.test(st)) break;
        await new Promise(r => setTimeout(r, 200));
      }
      await new Promise(r => setTimeout(r, 300));
      const box = document.getElementById('dAutoTagBox');
      const stat = (document.getElementById('dAutoTagStat') || {}).textContent || '';
      const tagsDom = [...document.querySelectorAll('#dAutoTagBox .at-tag')].map(n => n.textContent);
      const note = document.getElementById('dStructNote');
      const summary = note ? (note.querySelector('.at-summary') || {}).textContent || '' : '';
      const points = [...document.querySelectorAll('#dAutoTagBox .at-points li')].map(n => n.textContent);
      const ents = [...document.querySelectorAll('#dAutoTagBox .at-ents .at-ent')].map(n => n.textContent);
      const refs = [...document.querySelectorAll('#dAutoTagBox .at-ref')].map(n => n.dataset.ref);
      const tg = (tagData.tags || []);
      const mt = tg.find(t => t.name === '手动保留');
      return JSON.stringify({ stat, tagsDom, summary, points, ents, refs, toasts: window.__toasts,
        manual: mt, manualAttached: !!(mt && ((tagData.entryTags || {})[${JSON.stringify(MEDIA)}] || []).includes(mt.id)),
        autoNames: tg.filter(t => t.source === 'auto').map(t => t.name),
        errs: window.__errs || [] });
    })()`, 60000);
    console.log('生成:', genRaw.slice(0, 800));
    const gn = JSON.parse(genRaw);
    const sj = fs.existsSync(STRUCT_JSON) ? JSON.parse(fs.readFileSync(STRUCT_JSON, 'utf8')) : null;
    const smd = fs.existsSync(STRUCT_MD) ? fs.readFileSync(STRUCT_MD, 'utf8') : '';
    const req1 = aiReqs[aiReqs.length - 1] || {};
    const usageDisk = fs.existsSync(path.join(UD, 'ai-usage.json')) ? JSON.parse(fs.readFileSync(path.join(UD, 'ai-usage.json'), 'utf8')) : null;
    checks.push(['③ 点「生成」：请求带 Bearer mock-key + model=mock-model，prompt 含自定义要求与「带时间戳转写稿」及 [00:05]；抽屉渲染摘要/要点/实体与 [00:05]/[00:00] 引用按钮；.struct.json（model/summary/droppedRefs=1/引用仅留 [00:05]）与 .struct.md 落盘；AI 标签+规则标签（含「视频」）写为 auto，手动标签仍 manual 并存；用量账本记 1 次成功 321/123',
      req1.auth === true && req1.authVal === 'Bearer mock-key' && req1.model === 'mock-model' && /\/chat\/completions$/.test(req1.url || '')
      && /归档整理助理/.test(req1.sys || '') && req1.user.includes(CUSTOM_PROMPT) && /带时间戳转写稿/.test(req1.user) && /\[00:05\]/.test(req1.user)
      && /已生成结构化笔记/.test(gn.stat) && /模型 mock-model/.test(gn.stat) && /引用 2 条/.test(gn.stat) && /丢弃无法定位引用 1 条/.test(gn.stat)
      && gn.summary === '第一版结构化摘要' && gn.points.length === 1 && /要点一/.test(gn.points[0]) && gn.ents.length === 1 && /人物甲/.test(gn.ents[0])
      && gn.refs.includes('[00:05]') && gn.refs.includes('[00:00]')
      && gn.tagsDom.includes('AI结构化') && gn.tagsDom.includes('测试标签') && gn.tagsDom.includes('视频') && gn.tagsDom.includes('教程')
      && !!gn.manual && gn.manual.source === 'manual' && gn.manual.color === '#abcdef' && gn.manualAttached === true
      && gn.autoNames.includes('AI结构化') && gn.autoNames.includes('视频') && gn.autoNames.includes('手动保留') === false
      && (gn.toasts || []).some(t => /结构化笔记已生成/.test(t))
      && !!sj && sj.summary === '第一版结构化摘要' && sj.model === 'mock-model' && sj.sourceKind === 'transcript' && sj.droppedRefs === 1
      && sj.points.length === 1 && sj.points[0].refs.length === 1 && sj.points[0].refs[0] === '[00:05]'
      && smd.includes('# 测试视频 · AI 结构化笔记') && smd.includes('第一版结构化摘要') && smd.includes('[00:05]')
      && !!usageDisk && usageDisk.totals.calls === 1 && usageDisk.totals.ok === 1 && usageDisk.totals.promptTokens === 321 && usageDisk.totals.completionTokens === 123
      && !JSON.stringify(usageDisk).includes('mock-key') && !JSON.stringify(usageDisk).includes('自定义要求')
      && Array.isArray(gn.errs) && gn.errs.length === 0]);

    // ④ 点 [00:05] 引用 → 打开独立阅读页并跳播
    const refRaw = await cdpEval(Ws, `(async () => {
      const btn = [...document.querySelectorAll('#dAutoTagBox .at-ref')].find(b => b.dataset.ref === '[00:05]');
      if (btn) btn.click();
      for (let i = 0; i < 60 && !(typeof _rd !== 'undefined' && _rd && _rd.cues && _rd.cues.length === 2); i++) await new Promise(r => setTimeout(r, 200));
      const v = document.getElementById('rdrPlayer');
      for (let i = 0; i < 30 && v && !(v.readyState >= 1 && isFinite(v.duration) && v.duration > 0); i++) await new Promise(r => setTimeout(r, 200));
      await new Promise(r => setTimeout(r, 900));
      return JSON.stringify({ hasBtn: !!btn, pageOn: document.getElementById('page-reader').classList.contains('on'), cues: _rd ? _rd.cues.length : -1,
        cur: v ? v.currentTime : -1, errs: window.__errs || [] });
    })()`, 30000);
    console.log('引用:', refRaw.slice(0, 500));
    const rf = JSON.parse(refRaw);
    checks.push(['④ 点要点上的 [00:05] 引用按钮：打开独立阅读页 #page-reader（2 句字幕载入、播放器就绪）并跳播到 5s 附近（±1.5s）',
      rf.hasBtn === true && rf.pageOn === true && rf.cues === 2 && Math.abs(rf.cur - 5) <= 1.5
      && Array.isArray(rf.errs) && rf.errs.length === 0]);

    // ⑤ 失败：500 → 状态 error，旧笔记/旧标签保留，可重试
    aiMode = 'fail';
    const failRaw = await cdpEval(Ws, `(async () => {
      switchPage('library');
      await new Promise(r => setTimeout(r, 300));
      await drawerAutoTagRun();
      await new Promise(r => setTimeout(r, 300));
      const stat = (document.getElementById('dAutoTagStat') || {}).textContent || '';
      const retry = !!document.getElementById('dAutoTagRetryBtn');
      const summary = (document.querySelector('#dStructNote .at-summary') || {}).textContent || '';
      const noteShown = !!document.getElementById('dStructNote');
      const tagsDom = [...document.querySelectorAll('#dAutoTagBox .at-tag')].map(n => n.textContent);
      const stt = await window.keepsake.autotagStatus(${JSON.stringify(MEDIA)});
      const mt = (tagData.tags || []).find(t => t.name === '手动保留');
      return JSON.stringify({ stat, retry, summary, noteShown, tagsDom, toasts: window.__toasts,
        usageFail: stt.usage.totals.fail, calls: stt.usage.totals.calls, attempts: stt.entries[0] && stt.entries[0].attempts,
        manualStill: !!(mt && mt.source === 'manual' && ((tagData.entryTags || {})[${JSON.stringify(MEDIA)}] || []).includes(mt.id)), errs: window.__errs || [] });
    })()`, 60000);
    console.log('失败:', failRaw.slice(0, 700));
    const fl = JSON.parse(failRaw);
    const sjFail = JSON.parse(fs.readFileSync(STRUCT_JSON, 'utf8'));
    checks.push(['⑤ mock 返回 500：状态显示「✗ 生成失败：AI 接口 500…（第 2 次）· 旧笔记与手动标签保留，可重试」并出现「重试」按钮；旧笔记摘要/磁盘 .struct.json 均未变，旧自动标签未清，手动标签仍在；成功 1/失败 1/调用 2',
      /生成失败/.test(fl.stat) && /500/.test(fl.stat) && /第 2 次/.test(fl.stat) && /可重试/.test(fl.stat)
      && fl.retry === true && fl.noteShown === true && fl.summary === '第一版结构化摘要'
      && fl.tagsDom.includes('AI结构化') && fl.manualStill === true
      && sjFail.summary === '第一版结构化摘要' && sjFail.tags.includes('AI结构化')
      && fl.usageFail === 1 && fl.calls === 2 && fl.attempts === 2
      && (fl.toasts || []).some(t => /生成失败/.test(t))
      && Array.isArray(fl.errs) && fl.errs.length === 0]);

    // ⑥ 重试成功：笔记更新、自动标签替换、手动保留
    aiMode = 'retry';
    const retryRaw = await cdpEval(Ws, `(async () => {
      const rb = document.getElementById('dAutoTagRetryBtn') || document.getElementById('dAutoTagRunBtn');
      const hadRetry = !!document.getElementById('dAutoTagRetryBtn');
      if (rb) rb.click();
      for (let i = 0; i < 150; i++) {
        const st = (document.getElementById('dAutoTagStat') || {}).textContent || '';
        if (!(typeof _drawerATBusy !== 'undefined' && _drawerATBusy) && /已生成结构化笔记/.test(st) && !/失败/.test(st)) break;
        await new Promise(r => setTimeout(r, 200));
      }
      await new Promise(r => setTimeout(r, 300));
      const tg = (tagData.tags || []);
      const mt = tg.find(t => t.name === '手动保留');
      return JSON.stringify({ hadRetry, stat: (document.getElementById('dAutoTagStat') || {}).textContent || '',
        summary: (document.querySelector('#dStructNote .at-summary') || {}).textContent || '',
        tagsDom: [...document.querySelectorAll('#dAutoTagBox .at-tag')].map(n => n.textContent),
        hasRetryBtn: !!document.getElementById('dAutoTagRetryBtn'),
        manualStill: !!(mt && mt.source === 'manual' && ((tagData.entryTags || {})[${JSON.stringify(MEDIA)}] || []).includes(mt.id)),
        autoNames: tg.filter(t => t.source === 'auto').map(t => t.name), toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 60000);
    console.log('重试:', retryRaw.slice(0, 700));
    const rt = JSON.parse(retryRaw);
    const sj2 = JSON.parse(fs.readFileSync(STRUCT_JSON, 'utf8'));
    checks.push(['⑥ 点「重试」成功：状态回到「✓ 已生成结构化笔记（模型 mock-model）· 引用 1 条」、无「重试」按钮；摘要变「重试成功摘要」并落盘；自动标签替换为含「重试标签」+规则标签，旧 AI 标签（AI结构化/测试标签）无引用被清理；手动标签保留',
      rt.hadRetry === true && rt.hasRetryBtn === false && /已生成结构化笔记/.test(rt.stat) && /模型 mock-model/.test(rt.stat) && /引用 1 条/.test(rt.stat) && !/丢弃/.test(rt.stat)
      && rt.summary === '重试成功摘要' && sj2.summary === '重试成功摘要' && sj2.model === 'mock-model'
      && rt.tagsDom.includes('重试标签') && rt.tagsDom.includes('视频')
      && rt.manualStill === true && rt.autoNames.includes('重试标签') && !rt.autoNames.includes('AI结构化') && !rt.autoNames.includes('测试标签')
      && (rt.toasts || []).some(t => /结构化笔记已生成/.test(t))
      && Array.isArray(rt.errs) && rt.errs.length === 0]);

    // ⑦ 重建全部（按钮）→ 批量重建并更新笔记
    aiMode = 'rebuild';
    const rebRaw = await cdpEval(Ws, `(async () => {
      switchPage('settings');
      await new Promise(r => setTimeout(r, 600));
      const before = window.__toasts.length;
      document.getElementById('autoTagRebuildAllBtn').click();
      for (let i = 0; i < 80 && !(window.__toasts.slice(before).some(t => /重建完成/.test(t))); i++) await new Promise(r => setTimeout(r, 200));
      await new Promise(r => setTimeout(r, 400));
      const tg = (tagData.tags || []);
      const mt = tg.find(t => t.name === '手动保留');
      return JSON.stringify({ toasts: window.__toasts.slice(before), summaryDom: (document.querySelector('#dStructNote .at-summary') || {}).textContent || '',
        manualStill: !!(mt && mt.source === 'manual' && ((tagData.entryTags || {})[${JSON.stringify(MEDIA)}] || []).includes(mt.id)),
        autoNames: tg.filter(t => t.source === 'auto').map(t => t.name), errs: window.__errs || [] });
    })()`, 60000);
    console.log('重建:', rebRaw.slice(0, 600));
    const rb = JSON.parse(rebRaw);
    const sj3 = JSON.parse(fs.readFileSync(STRUCT_JSON, 'utf8'));
    checks.push(['⑦ 点「重建全部（有文本源的前 50 条）」：toast「重建完成：成功 N 条」（无失败）；视频 .struct.json 覆盖为「重建全部摘要」/标签含「重建全部标签」；旧自动标签「重试标签」清理，手动标签仍保留',
      (rb.toasts || []).some(t => /重建完成：成功 [12] 条/.test(t)) && !(rb.toasts || []).some(t => /失败 [1-9]/.test(t))
      && sj3.summary === '重建全部摘要' && sj3.tags.includes('重建全部标签')
      && rb.manualStill === true && rb.autoNames.includes('重建全部标签') && !rb.autoNames.includes('重试标签')
      && Array.isArray(rb.errs) && rb.errs.length === 0]);

    // ⑧ 设置页 AI 用量：与账本一致（次数/token/估算费用），不含密钥
    const usgRaw = await cdpEval(Ws, `(async () => {
      await refreshAiUsage();
      await new Promise(r => setTimeout(r, 300));
      const stt = await window.keepsake.autotagStatus();
      return JSON.stringify({ dom: (document.getElementById('aiUsageStat') || {}).textContent || '', usage: stt.usage,
        priceIn: stt.priceIn, priceOut: stt.priceOut, aiReady: stt.aiReady, errs: window.__errs || [] });
    })()`, 20000);
    console.log('用量:', usgRaw.slice(0, 600));
    const ug = JSON.parse(usgRaw);
    const uTot = (ug.usage && ug.usage.totals) || {};
    const costStr = '¥' + Number(uTot.cost || 0).toFixed(4);
    const usageTxt = fs.readFileSync(path.join(UD, 'ai-usage.json'), 'utf8');
    checks.push(['⑧ 设置页 AI 用量区与实际账本一致：累计调用 N 次（成功/失败）、输入/输出 tokens、估算费用 ¥x.xxxx；当日次数=累计；ai-usage.json 可读且不含 API Key/自定义 Prompt；priceIn=2/priceOut=8',
      /累计调用 \d+ 次/.test(ug.dom) && ug.dom.includes('累计调用 ' + uTot.calls + ' 次') && ug.dom.includes('成功 ' + uTot.ok + ' / 失败 ' + uTot.fail)
      && ug.dom.includes('输入 ' + uTot.promptTokens + ' / 输出 ' + uTot.completionTokens + ' tokens') && ug.dom.includes('估算费用 ' + costStr)
      && ug.dom.includes('今日 ' + ug.usage.today.calls + ' 次') && ug.usage.today.calls === uTot.calls
      && uTot.calls >= 4 && uTot.ok >= 3 && uTot.fail >= 1 && ug.priceIn === 2 && ug.priceOut === 8
      && !usageTxt.includes('mock-key') && !usageTxt.includes('自定义要求')
      && Array.isArray(ug.errs) && ug.errs.length === 0]);

    // ⑨ 本地 Ollama 免 Key：重启（settings 无 aiKey + localhost 地址）→ aiReady=true、请求无 Authorization、生成成功
    aiMode = 'local';
    try { el.kill(); } catch (e) {}
    await sleep(3000);
    const sLoc = JSON.parse(fs.readFileSync(path.join(UD, 'settings.json'), 'utf8'));
    sLoc.aiUrl = 'http://127.0.0.1:' + AI_PORT + '/v1';
    sLoc.aiModel = 'mock-local';
    delete sLoc.aiKey;
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify(sLoc, null, 2));
    const a2 = await launch(); el = a2.el; Ws = a2.Ws;
    const locRaw = await cdpEval(Ws, `(async () => {
      switchPage('library');
      await loadLibrary(true);
      for (let i = 0; i < 60 && !(typeof libData !== 'undefined' && libData && Array.isArray(libData.groups) && libData.groups.length); i++) await new Promise(r => setTimeout(r, 200));
      let g = null, f = null;
      for (const gg of libData.groups) { const ff = (gg.files || []).find(x => x.path === ${JSON.stringify(MEDIA)}); if (ff) { g = gg; f = ff; break; } }
      if (g && f) openFileDrawer(g.key, f.path);
      for (let i = 0; i < 50; i++) { if (document.getElementById('dAutoTagStat')) break; await new Promise(r => setTimeout(r, 150)); }
      const cfgIpc = await window.keepsake.aiGetConfig();
      const stt = await window.keepsake.autotagStatus();
      const before = (document.getElementById('dAutoTagStat') || {}).textContent || '';
      await drawerAutoTagRun();
      await new Promise(r => setTimeout(r, 400));
      const stt2 = await window.keepsake.autotagStatus();
      return JSON.stringify({ cfgIpc, aiReady: stt.aiReady, beforeStat: before, stat: (document.getElementById('dAutoTagStat') || {}).textContent || '',
        summary: (document.querySelector('#dStructNote .at-summary') || {}).textContent || '',
        usage: stt2.usage.totals, errs: window.__errs || [] });
    })()`, 60000);
    console.log('本地:', locRaw.slice(0, 700));
    const lc = JSON.parse(locRaw);
    const reqL = aiReqs[aiReqs.length - 1] || {};
    const sj4 = JSON.parse(fs.readFileSync(STRUCT_JSON, 'utf8'));
    checks.push(['⑨ 本地 Ollama 免 Key：重启（settings 无 aiKey + localhost 地址 + model=mock-local）→ aiReady=true（aiGetConfig.hasKey=false）；再次生成成功且请求不带 Authorization、model=mock-local，笔记摘要变「本地模型摘要」落盘',
      lc.aiReady === true && lc.cfgIpc && lc.cfgIpc.hasKey === false
      && reqL.auth === false && reqL.model === 'mock-local' && /\/chat\/completions$/.test(reqL.url || '')
      && /已生成结构化笔记/.test(lc.stat) && /模型 mock-local/.test(lc.stat)
      && lc.summary === '本地模型摘要' && sj4.summary === '本地模型摘要' && sj4.model === 'mock-local'
      && Array.isArray(lc.errs) && lc.errs.length === 0]);

    // ⑩ 全程 0 JS 异常
    const finalRaw = await cdpEval(Ws, `(async () => { await new Promise(r => setTimeout(r, 300)); return JSON.stringify({ errs: window.__errs || [] }); })()`, 10000);
    const fin = JSON.parse(finalRaw);
    checks.push(['⑩ 全程 0 JS 异常', Array.isArray(fin.errs) && fin.errs.length === 0]);
  } catch (e) {
    console.log('异常: ' + (e && e.stack || e));
    checks.push(['异常中断: ' + String(e && e.message || e), false]);
  } finally {
    try { if (el) el.kill(); } catch (e) {}
    try { if (aiSrv) aiSrv.close(); } catch (e) {}
    let pass = 0;
    for (const [name, ok] of checks) { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (ok) pass++; }
    console.log('\n' + pass + '/' + checks.length + ' 通过');
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true, maxRetries: 8, retryDelay: 400 }); } catch (e) {} process.exit(pass === checks.length ? 0 : 1); }, 2000);
  }
})();
