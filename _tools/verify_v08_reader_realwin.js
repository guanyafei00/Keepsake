// V08-05 阅读器 真窗端到端（真 Electron + CDP 9410，隔离 userData/outDir；不碰真实库）
//   素材：ffmpeg 生成 30 分钟真实 mp4（160x90@1fps + 静音 AAC）+ 300 句 .srt（每句 6s，共 30 分钟）
//   ① 字幕工作台顶部点「阅读」→ 关闭工作台并打开独立阅读页 #page-reader：300 句载入，正文段落渲染，播放器就绪
//   ② 时间戳大纲（设置 readerAiOutline=true + 本地 mock AI）：生成 8–15 段且标题/摘要为 AI 返回；prompt 含分段带时间码文本；落盘 .notes.json（ai:true）
//   ③ 点击大纲时间码跳播：播放器 currentTime 跳到该段起点；切回正文后对应段落高亮 .rdr-p.on
//   ④ 高亮批注：正文段落点「高亮」带入该段→写批注+绿色→保存；DOM/内存/磁盘一致；自动写 .highlights.md；搜索过滤生效
//   ⑤ 导出高亮 Markdown（rdrExportHl）
//   ⑥ Side 问答（mock AI）：prompt 以「问题：」开头且含带时间戳字幕；引用 [12:34] 点击跳播到 754s；qa 落盘
//   ⑦ 截图：真 ffmpeg 抽帧到 <base>.shots/shot-*.png，路径回写 notes.outline.segments[2].shot，DOM 显示 .rdr-shot
//   ⑧ 返回文档列表：rdrBackToList → 列表出现「测试视频」（大纲 12 段 / 高亮 2 条）与「存档文章标题」，点视频条目重新打开
//   ⑨ 存档文章并入独立阅读页：列表进文章 → 正文/本地图片/段落高亮/文章问答/导出段落号；档案抽屉 openArticle 入口同走阅读页
//   ⑩ 全程 0 JS 异常；AI 开关 IPC 可切回关闭
'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-reader-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9410, AI_PORT = 9470;
const MEDIA = path.join(DL, '测试视频.mp4');
const SRT = path.join(DL, '测试视频.srt');
const NOTES = path.join(DL, '测试视频.notes.json');
const MD = path.join(DL, '测试视频.highlights.md');
const SHOTS = path.join(DL, '测试视频.shots');
const ART_DIR = path.join(DL, '存档文章');
const ART_MD = path.join(ART_DIR, 'article.md');
const ART_NOTES = path.join(ART_DIR, 'article.notes.json');
const ART_HL = path.join(ART_DIR, 'article.highlights.md');
const MOCK_ANSWER = '结论：前半段讲了第一件事 [00:05]，中段提到重点 [12:34]，结尾做了总结 [24:00]。';
const AI_OUTLINE = JSON.stringify({ items: [{ i: 1, title: 'AI标题一', summary: 'AI摘要一' }, { i: 2, title: 'AI标题二', summary: 'AI摘要二' }] });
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
function pad(n, w) { return String(n).padStart(w, '0'); }
const REAL_FFMPEG = process.env.KS_FFMPEG || 'C:/Users/GG/AppData/Roaming/Keepsake/engines/ffmpeg.exe';
function findFfmpeg() { return REAL_FFMPEG; }
function fmtSrt(ms) { return pad(Math.floor(ms / 3600000), 2) + ':' + pad(Math.floor(ms % 3600000 / 60000), 2) + ':' + pad(Math.floor(ms % 60000 / 1000), 2) + ',' + pad(ms % 1000, 3); }
function makeSrt(n, stepMs, durMs) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const st = i * stepMs, ed = st + durMs;
    out.push((i + 1) + '\n' + fmtSrt(st) + ' --> ' + fmtSrt(ed) + '\n第' + (i + 1) + '句字幕内容，讲的是第' + (i + 1) + '件事。\n');
  }
  return out.join('\n');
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
    const ffBin = findFfmpeg();
    if (!fs.existsSync(ffBin)) throw new Error('真实 ffmpeg 不存在：' + ffBin + '（可用 KS_FFMPEG 指定）');
    fs.mkdirSync(path.join(UD, 'engines'), { recursive: true });
    try { fs.linkSync(ffBin, path.join(UD, 'engines', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')); }
    catch (e) { fs.copyFileSync(ffBin, path.join(UD, 'engines', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')); }
    const ff = spawnSync(ffBin, ['-y', '-f', 'lavfi', '-i', 'color=c=0x1e3a8a:s=160x90:r=1', '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '1800',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-g', '300', '-c:a', 'aac', '-b:a', '16k', '-shortest', MEDIA], { timeout: 180000, windowsHide: true, encoding: 'utf8' });
    if (ff.error || ff.status !== 0 || !fs.existsSync(MEDIA)) throw new Error('ffmpeg 生成 30 分钟素材失败：' + String((ff.error && ff.error.message) || ff.stderr || '').slice(-300));
    fs.writeFileSync(SRT, makeSrt(300, 6000, 5000), 'utf8');
    // 存档文章素材（真实 article.md + meta.json + assets/pic.png）
    fs.mkdirSync(path.join(ART_DIR, 'assets'), { recursive: true });
    fs.writeFileSync(ART_MD, '# 深度文章标题\n\n> 作者甲 · 2026-01-01\n> 原文：https://example.com/a\n\n第一段正文内容，讲重点是本地阅读。\n\n![配图](assets/pic.png)\n\n## 小标题\n\n第二段正文内容，包含更多细节。\n', 'utf8');
    fs.writeFileSync(path.join(ART_DIR, 'meta.json'), JSON.stringify({ title: '存档文章标题', author: '作者甲', publishTime: '2026-01-01', url: 'https://example.com/a' }), 'utf8');
    fs.writeFileSync(path.join(ART_DIR, 'index.html'), '<html></html>', 'utf8');
    fs.writeFileSync(path.join(ART_DIR, 'assets', 'pic.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    console.log('素材大小:', (fs.statSync(MEDIA).size / 1024).toFixed(0) + ' KB');

    const aiReqs = [];
    aiSrv = http.createServer((req, res) => {
      let b = ''; req.on('data', c => b += c); req.on('end', () => {
        let user = '', model = '';
        try { const j = JSON.parse(b); model = j.model; const um = (j.messages || []).find(m => m.role === 'user'); user = um ? um.content : ''; } catch (e) {}
        const isOutline = /分段文本/.test(user) && /只输出严格 JSON/.test(user);
        aiReqs.push({ url: req.url, auth: !!req.headers.authorization, model, user, kind: isOutline ? 'outline' : 'ask' });
        const content = isOutline ? AI_OUTLINE : MOCK_ANSWER;
        setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content } }] })); }, isOutline ? 300 : 600);
      });
    });
    await new Promise((r, j) => { aiSrv.once('error', j); aiSrv.listen(AI_PORT, '127.0.0.1', r); });

    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false,
      aiUrl: 'http://127.0.0.1:' + AI_PORT + '/v1', aiKey: 'mock-key', aiModel: 'mock-model',
      diarizeOn: false, ocrOn: false, readerAiOutline: true,
    }, null, 2));

    const a = await launch(); el = a.el; Ws = a.Ws;

    // ① 工作台 → 点「阅读」→ 独立阅读页
    const openRaw = await cdpEval(Ws, `(async () => {
      await subWorkbench(${JSON.stringify(MEDIA)});
      for (let i = 0; i < 40 && !_swb; i++) await new Promise(r => setTimeout(r, 250));
      const rbtn = [...document.querySelectorAll('#subwb .swb-head button')].find(b => b.textContent.trim() === '阅读');
      if (rbtn) rbtn.click();
      for (let i = 0; i < 40 && !(_rd && _rd.cues && _rd.cues.length === 300); i++) await new Promise(r => setTimeout(r, 250));
      const v = document.getElementById('rdrPlayer');
      for (let i = 0; i < 40 && v && !(v.readyState >= 1 && isFinite(v.duration) && v.duration > 0); i++) await new Promise(r => setTimeout(r, 250));
      return JSON.stringify({
        hasBtn: !!rbtn, pageOn: document.getElementById('page-reader').classList.contains('on'),
        wbHidden: document.getElementById('subwb').hidden, wbCleared: !_swb,
        cues: _rd ? _rd.cues.length : -1, paras: document.querySelectorAll('#rdrBody .rdr-p').length,
        docTitle: (document.querySelector('.rdr-doc-title') || {}).textContent || '',
        tabOn: document.querySelectorAll('.rdr-tabs .ks-btn.on').length,
        ready: v ? v.readyState : -1, dur: v ? v.duration : -1, errs: window.__errs || []
      });
    })()`, 90000);
    console.log('打开阅读页:', openRaw.slice(0, 600));
    const op = JSON.parse(openRaw);
    checks.push(['① 工作台顶部点「阅读」：关闭工作台并打开独立阅读页 #page-reader，300 句载入、正文段落渲染、播放器就绪、默认选中「正文」标签',
      op.hasBtn && op.pageOn && op.wbHidden && op.wbCleared && op.cues === 300 && op.paras > 20 && op.docTitle === '测试视频'
      && op.tabOn === 1 && op.ready >= 1 && op.dur > 1700 && Array.isArray(op.errs) && op.errs.length === 0]);

    // ② AI 写大纲标题摘要
    const genRaw = await cdpEval(Ws, `(async () => {
      rdrSetTab('outline');
      await new Promise(r => setTimeout(r, 200));
      const btn = document.querySelector('#rdrBody .rdr-head button');
      if (btn) btn.click();
      for (let i = 0; i < 80 && !(_rd && _rd.notes && _rd.notes.outline && !_rd.busy); i++) await new Promise(r => setTimeout(r, 250));
      await new Promise(r => setTimeout(r, 300));
      const o = _rd.notes.outline;
      return JSON.stringify({ n: o.segments.length, ai: !!o.ai, t0: o.segments[0].title, s0: o.segments[0].summary, t1: o.segments[1].title,
        domSegs: document.querySelectorAll('#rdrBody .rdr-seg').length, headTxt: (document.querySelector('#rdrBody .rdr-head .meta') || {}).textContent || '',
        toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 90000);
    console.log('大纲:', genRaw.slice(0, 600));
    const gn = JSON.parse(genRaw);
    const notesDisk = fs.existsSync(NOTES) ? JSON.parse(fs.readFileSync(NOTES, 'utf8')) : null;
    const outlReq = aiReqs.find(r => r.kind === 'outline') || {};
    checks.push(['② 时间戳大纲（readerAiOutline=true + mock AI）：12 段（8–15）；AI 返回的标题/摘要写入（AI标题一/AI摘要一），outline.ai=true 落盘 .notes.json；请求带 Bearer+模型，prompt 含「分段文本」与 [00:00–…] 带时间码文本；DOM 段数一致、头部标「AI 标题/摘要」；toast 提示 AI',
      gn.n === 12 && gn.ai === true && gn.t0 === 'AI标题一' && gn.s0 === 'AI摘要一' && gn.t1 === 'AI标题二'
      && gn.domSegs === 12 && /AI 标题\/摘要/.test(gn.headTxt)
      && !!notesDisk && notesDisk.outline.ai === true && notesDisk.outline.segments.length === 12 && notesDisk.outline.segments[0].title === 'AI标题一'
      && outlReq.auth === true && outlReq.model === 'mock-model' && /\/chat\/completions$/.test(outlReq.url || '')
      && /分段文本/.test(outlReq.user || '') && /1\. \[00:00–\d{2}:\d{2}\]/.test(outlReq.user || '')
      && (gn.toasts || []).some(t => /已生成时间戳大纲：12 段（AI 标题与摘要）/.test(t))
      && Array.isArray(gn.errs) && gn.errs.length === 0]);

    // ③ 点大纲时间码跳播
    const seekRaw = await cdpEval(Ws, `(async () => {
      const seg = _rd.notes.outline.segments[3];
      const v = document.getElementById('rdrPlayer');
      const tn = document.querySelector('#rdrBody .rdr-seg[data-i="3"] .rdr-time');
      if (tn) tn.click();
      await new Promise(r => setTimeout(r, 900));
      const cur = v ? v.currentTime : -1;
      rdrSetTab('body');
      await new Promise(r => setTimeout(r, 700));
      const on = document.querySelector('#rdrBody .rdr-p.on');
      return JSON.stringify({ startMs: seg.startMs, cur, onCount: document.querySelectorAll('#rdrBody .rdr-p.on').length, onTxt: on ? on.textContent : '', errs: window.__errs || [] });
    })()`, 30000);
    console.log('跳播:', seekRaw.slice(0, 400));
    const sk = JSON.parse(seekRaw);
    checks.push(['③ 点击第 4 段大纲时间码：播放器 currentTime 跳到该段起点（±1.5s）；切回正文后该时间所在段落高亮 .rdr-p.on（含第 N 句字幕内容）',
      Math.abs(sk.cur - sk.startMs / 1000) <= 1.5 && sk.onCount === 1 && /第\d+句字幕内容/.test(sk.onTxt)
      && Array.isArray(sk.errs) && sk.errs.length === 0]);

    // ④ 高亮批注：正文第 1 段点「高亮」带入 → 写批注 + 绿色 → 保存；再加第二条
    const hlRaw = await cdpEval(Ws, `(async () => {
      const hb = document.querySelector('#rdrBody .rdr-p[data-i="0"] .rdr-phl');
      if (hb) hb.click();
      await new Promise(r => setTimeout(r, 300));
      const taT = document.getElementById('rdrHlText'), taN = document.getElementById('rdrHlNote');
      const prefill = { t: taT ? taT.value : '', range: (document.querySelector('.rdr-hl-range') || {}).textContent || '' };
      if (taN) { taN.value = '这是重点批注'; taN.dispatchEvent(new Event('input')); }
      rdrHlSetColor('green');
      const sb = document.getElementById('rdrHlSaveBtn'); if (sb) sb.click();
      for (let i = 0; i < 20 && !(_rd.notes.highlights && _rd.notes.highlights.length >= 1); i++) await new Promise(r => setTimeout(r, 200));
      await new Promise(r => setTimeout(r, 300));
      const r2 = await window.keepsake.readerHlSave(_rd.srtPath, { startMs: 60000, endMs: 62000, text: '第二处高亮句子', note: '另一个批注', color: 'blue' });
      if (r2 && r2.ok) _rd.notes = r2.notes;
      rdrSetTab('body'); rdrSetTab('hl');
      await new Promise(r => setTimeout(r, 300));
      const domAll = document.querySelectorAll('#rdrBody .rdr-hl').length;
      rdrHlSearch('重点批注');
      await new Promise(r => setTimeout(r, 150));
      const domHit = document.querySelectorAll('#rdrBody .rdr-hl').length;
      const hitCount = (document.getElementById('rdrHlCount') || {}).textContent || '';
      rdrHlSearch('');
      await new Promise(r => setTimeout(r, 150));
      const domAfter = document.querySelectorAll('#rdrBody .rdr-hl').length;
      return JSON.stringify({ prefill, domAll, domHit, hitCount, domAfter, n: _rd.notes.highlights.length, toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 30000);
    console.log('高亮:', hlRaw.slice(0, 700));
    const hl = JSON.parse(hlRaw);
    const nd2 = JSON.parse(fs.readFileSync(NOTES, 'utf8'));
    const mdTxt = fs.existsSync(MD) ? fs.readFileSync(MD, 'utf8') : '';
    checks.push(['④ 高亮批注全链路：正文第 1 段点「高亮」带入该段文本与时间范围（00:00 – 00:29，第 1–5 句合成段）；保存后内存/DOM/磁盘 .notes.json 一致（批注「这是重点批注」+绿色）；自动写 .highlights.md；搜索过滤 1 条、清空恢复 2 条',
      /第1句字幕内容/.test(hl.prefill.t) && /第2句字幕内容/.test(hl.prefill.t) && /00:00 – 00:29/.test(hl.prefill.range)
      && hl.n === 2 && hl.domAll === 2 && hl.domHit === 1 && hl.domAfter === 2 && /1 \/ 2/.test(hl.hitCount)
      && nd2.highlights.length === 2 && nd2.highlights.some(h => h.text.includes('第1句字幕内容') && h.note === '这是重点批注' && h.color === 'green' && h.startMs === 0 && h.endMs === 29000)
      && mdTxt.includes('# 高亮与批注 · 测试视频') && mdTxt.includes('批注：这是重点批注')
      && (hl.toasts || []).some(t => /已添加高亮与批注/.test(t))
      && Array.isArray(hl.errs) && hl.errs.length === 0]);

    // ⑤ 导出高亮 Markdown
    try { fs.unlinkSync(MD); } catch (e) {}
    const exRaw = await cdpEval(Ws, `(async () => {
      await rdrExportHl();
      await new Promise(r => setTimeout(r, 400));
      return JSON.stringify({ toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 20000);
    const ex = JSON.parse(exRaw);
    const md2 = fs.existsSync(MD) ? fs.readFileSync(MD, 'utf8') : '';
    checks.push(['⑤ 导出高亮 Markdown：同名 .highlights.md 重新生成，含 2 条高亮与批注；toast 报导出条数',
      md2.includes('第1句字幕内容') && md2.includes('第二处高亮句子') && md2.includes('批注：这是重点批注') && md2.includes('批注：另一个批注')
      && (ex.toasts || []).some(t => /已导出 2 条高亮与批注/.test(t))
      && Array.isArray(ex.errs) && ex.errs.length === 0]);

    // ⑥ Side 问答（mock AI）
    const qaRaw = await cdpEval(Ws, `(async () => {
      rdrSetTab('qa');
      await new Promise(r => setTimeout(r, 200));
      const inp = document.getElementById('rdrAskQ'); if (inp) inp.value = '这份视频讲了哪几件事？';
      const btn = document.getElementById('rdrAskBtn'); if (btn) btn.click();
      for (let i = 0; i < 60 && !(_rd.notes.qa && _rd.notes.qa.length >= 1 && !_rd.busy); i++) await new Promise(r => setTimeout(r, 250));
      await new Promise(r => setTimeout(r, 300));
      const cites = [...document.querySelectorAll('#rdrBody .rdr-cite')];
      const before = document.getElementById('rdrPlayer').currentTime;
      if (cites[1]) cites[1].click();
      await new Promise(r => setTimeout(r, 800));
      const after = document.getElementById('rdrPlayer').currentTime;
      return JSON.stringify({ qaN: _rd.notes.qa.length, q: _rd.notes.qa[0].q, cites: cites.map(c => c.textContent.trim()), before, after,
        qaDom: document.querySelectorAll('#rdrBody .rdr-qa').length, toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 40000);
    console.log('问答:', qaRaw.slice(0, 700));
    const qa = JSON.parse(qaRaw);
    const nd3 = JSON.parse(fs.readFileSync(NOTES, 'utf8'));
    const askReqs = aiReqs.filter(r => r.kind === 'ask');
    const req0 = askReqs[0] || {};
    checks.push(['⑥ Side 问答（mock AI）：带 Bearer+模型发出 ask 请求；prompt 以「问题：这份视频讲了哪几件事？」开头且含「带时间戳字幕」与 [mm:ss]；回答渲染 3 个可点击时间引用；点 [12:34] 播放器跳到 754s（±1.5s）；qa 落盘',
      askReqs.length === 1 && req0.auth === true && req0.model === 'mock-model' && /\/chat\/completions$/.test(req0.url || '')
      && String(req0.user).startsWith('问题：这份视频讲了哪几件事？') && /带时间戳字幕/.test(req0.user) && /\[\d{2}:\d{2}\] 第\d+句字幕内容/.test(req0.user)
      && qa.qaN === 1 && qa.qaDom === 1 && qa.q === '这份视频讲了哪几件事？'
      && qa.cites.length === 3 && qa.cites[0] === '[00:05]' && qa.cites[1] === '[12:34]' && qa.cites[2] === '[24:00]'
      && Math.abs(qa.after - 754) <= 1.5 && qa.before !== qa.after
      && nd3.qa.length === 1
      && (qa.toasts || []).some(t => /已回答（3 处时间引用可点击跳播）/.test(t))
      && Array.isArray(qa.errs) && qa.errs.length === 0]);

    // ⑦ 截图（真 ffmpeg）
    const shotRaw = await cdpEval(Ws, `(async () => {
      rdrSetTab('outline');
      await new Promise(r => setTimeout(r, 300));
      const seg = _rd.notes.outline.segments[2];
      const row = document.querySelector('#rdrBody .rdr-seg[data-i="2"]');
      const b = row ? [...row.querySelectorAll('button')].find(x => x.textContent.trim() === '截图') : null;
      if (b) b.click();
      for (let i = 0; i < 80 && !(_rd.notes.outline.segments[2].shot && !_rd.busy); i++) await new Promise(r => setTimeout(r, 300));
      await new Promise(r => setTimeout(r, 400));
      const row2 = document.querySelector('#rdrBody .rdr-seg[data-i="2"]');
      const img = row2 ? row2.querySelector('img.rdr-shot') : null;
      return JSON.stringify({ startMs: seg.startMs, shot: _rd.notes.outline.segments[2].shot || '', hasImg: !!img, imgSrc: img ? img.getAttribute('src') : '',
        toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 60000);
    console.log('截图:', shotRaw.slice(0, 600));
    const sh = JSON.parse(shotRaw);
    const nd4 = JSON.parse(fs.readFileSync(NOTES, 'utf8'));
    const pngOk = sh.shot && fs.existsSync(sh.shot) && fs.statSync(sh.shot).size > 100
      && fs.readFileSync(sh.shot).slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47]));
    checks.push(['⑦ 截图：点第 3 段「截图」真 ffmpeg 抽帧到 <base>.shots/shot-*.png（PNG 魔数、>100B），路径回写磁盘 notes.outline.segments[2].shot，DOM 显示 .rdr-shot 缩略图，toast 提示',
      pngOk && String(sh.shot).startsWith(SHOTS) && /shot-\d{2}-\d{2}\.png$/.test(sh.shot)
      && nd4.outline.segments[2].shot === sh.shot && sh.hasImg === true && String(sh.imgSrc).includes('shot-')
      && (sh.toasts || []).some(t => /截图已保存/.test(t))
      && Array.isArray(sh.errs) && sh.errs.length === 0]);

    // ⑧ 返回文档列表 + 重新打开 + AI 开关 IPC
    const listRaw = await cdpEval(Ws, `(async () => {
      rdrBackToList();
      for (let i = 0; i < 40 && !(_rdList.loaded && document.querySelectorAll('#rdrList .rdr-doc-item').length >= 1); i++) await new Promise(r => setTimeout(r, 250));
      const items = [...document.querySelectorAll('#rdrList .rdr-doc-item')].map(n => n.textContent);
      const off = await window.keepsake.settingsSetReaderAiOutline(false);
      const on = await window.keepsake.settingsSetReaderAiOutline(true);
      const it = [...document.querySelectorAll('#rdrList .rdr-doc-item')].find(n => /测试视频/.test(n.textContent || ''));
      if (it) it.click();
      for (let i = 0; i < 40 && !(_rd && _rd.cues && _rd.cues.length === 300); i++) await new Promise(r => setTimeout(r, 250));
      return JSON.stringify({ n: items.length, items, docBack: !!(_rd && _rd.cues.length === 300), hlBack: _rd && _rd.notes ? _rd.notes.highlights.length : -1,
        offOk: off && off.ok && off.readerAiOutline === false, onOk: on && on.ok && on.readerAiOutline === true, errs: window.__errs || [] });
    })()`, 40000);
    console.log('列表:', listRaw.slice(0, 600));
    const ls = JSON.parse(listRaw);
    checks.push(['⑧ 返回文档列表：列出「测试视频」（含大纲 12 段/高亮 2 条元信息）与「存档文章标题」；点视频条目重新打开同一文档 300 句且笔记保留；settingsSetReaderAiOutline(false/true) 可切换落盘',
      ls.n === 2 && ls.items.some(x => /测试视频/.test(x) && /大纲 12 段/.test(x) && /高亮 2 条/.test(x))
      && ls.items.some(x => /存档文章标题/.test(x) && /存档文章/.test(x))
      && ls.docBack === true && ls.hlBack === 2 && ls.offOk === true && ls.onOk === true
      && Array.isArray(ls.errs) && ls.errs.length === 0]);

    // ⑨ 存档文章并入独立阅读页（列表点开 → 正文/图片/段落高亮/问答/导出；档案抽屉入口 openArticle）
    const artRaw = await cdpEval(Ws, `(async () => {
      rdrBackToList();
      for (let i = 0; i < 40 && !(_rdList.loaded && document.querySelectorAll('#rdrList .rdr-doc-item').length >= 2); i++) await new Promise(r => setTimeout(r, 250));
      const it = [...document.querySelectorAll('#rdrList .rdr-doc-item')].find(n => /存档文章标题/.test(n.textContent || ''));
      if (it) it.click();
      for (let i = 0; i < 40 && !(_rd && _rd.kind === 'article'); i++) await new Promise(r => setTimeout(r, 250));
      const tabNames = [...document.querySelectorAll('.rdr-tabs .ks-btn')].map(b => b.textContent.trim());
      let img = document.querySelector('#rdrBody .rdr-art-img');
      for (let i = 0; i < 25 && !(img && img.complete && img.naturalWidth > 0); i++) { await new Promise(r => setTimeout(r, 100)); img = document.querySelector('#rdrBody .rdr-art-img'); }
      const imgOk = !!(img && img.complete && img.naturalWidth > 0);
      const imgSrc = img ? img.getAttribute('src') : '';
      const imgW = img ? img.naturalWidth : -1;
      // 正文段落高亮
      const hb = document.querySelector('#rdrBody .rdr-p[data-i="3"] .rdr-phl');
      if (hb) hb.click();
      await new Promise(r => setTimeout(r, 200));
      const range = (document.querySelector('.rdr-hl-range') || {}).textContent || '';
      const taN = document.getElementById('rdrHlNote');
      if (taN) { taN.value = '文章重点批注'; taN.dispatchEvent(new Event('input')); }
      rdrHlSetColor('blue');
      const sb = document.getElementById('rdrHlSaveBtn'); if (sb) sb.click();
      for (let i = 0; i < 30 && !(_rd.notes.highlights && _rd.notes.highlights.length >= 1); i++) await new Promise(r => setTimeout(r, 200));
      await new Promise(r => setTimeout(r, 250));
      const ex = await window.keepsake.readerExportHl(_rd.srtPath);
      // 文章问答
      rdrSetTab('qa');
      await new Promise(r => setTimeout(r, 150));
      const inp = document.getElementById('rdrAskQ'); if (inp) inp.value = '这篇文章讲了什么？';
      const btn = document.getElementById('rdrAskBtn'); if (btn) btn.click();
      for (let i = 0; i < 60 && !(_rd.notes.qa && _rd.notes.qa.length >= 1 && !_rd.busy); i++) await new Promise(r => setTimeout(r, 250));
      await new Promise(r => setTimeout(r, 250));
      const cites = document.querySelectorAll('#rdrBody .rdr-cite').length;
      // 档案抽屉入口（传文章目录）
      await openArticle(${JSON.stringify(ART_DIR)});
      for (let i = 0; i < 40 && !(_rd && _rd.kind === 'article'); i++) await new Promise(r => setTimeout(r, 250));
      return JSON.stringify({ kind: _rd.kind, title: _rd.title, tabNames, blocks: document.querySelectorAll('#rdrBody .rdr-art-body .rdr-p').length,
        imgOk, imgSrc, imgW, h2: document.querySelectorAll('#rdrBody .rdr-art-b-h2').length, noPlayer: !document.getElementById('rdrPlayer'),
        range, hlN: _rd.notes.highlights.length, para: _rd.notes.highlights[0] ? _rd.notes.highlights[0].para : -1,
        exOk: ex && ex.ok === true, qaN: _rd.notes.qa.length, cites, errs: window.__errs || [] });
    })()`, 60000);
    console.log('文章:', artRaw.slice(0, 700));
    const art = JSON.parse(artRaw);
    const artDisk = fs.existsSync(ART_NOTES) ? JSON.parse(fs.readFileSync(ART_NOTES, 'utf8')) : null;
    const artHlTxt = fs.existsSync(ART_HL) ? fs.readFileSync(ART_HL, 'utf8') : '';
    const artAsk = aiReqs.filter(r => r.kind === 'ask').slice(-1)[0] || {};
    checks.push(['⑨ 存档文章并入独立阅读页：列表点开文章→无播放器/仅 3 标签（无大纲）、正文段落与本地图片渲染、小标题渲染；点第 4 段「高亮」带入段落号并写批注落盘 article.notes.json；' +
       '导出 article.highlights.md 用「第 N 段」无时间码；文章 Side 问答 prompt 以「问题：」开头且含「文章正文：」不含「带时间戳字幕」，回答时间戳不转跳播按钮；openArticle(文章目录) 同走阅读页',
      art.kind === 'article' && art.title === '存档文章标题' && art.noPlayer && art.tabNames.length === 3 && !art.tabNames.includes('时间戳大纲')
      && art.blocks >= 5 && art.imgOk === true && art.h2 === 1 && /第 4 段/.test(art.range)
      && art.hlN === 1 && art.para === 3 && art.exOk === true && art.qaN === 1 && art.cites === 0
      && !!artDisk && artDisk.highlights.length === 1 && artDisk.highlights[0].para === 3 && artDisk.highlights[0].note === '文章重点批注' && artDisk.qa.length === 1
      && /第 4 段/.test(artHlTxt) && /文章重点批注/.test(artHlTxt) && !/00:00/.test(artHlTxt)
      && String(artAsk.user).startsWith('问题：这篇文章讲了什么？') && /文章正文：/.test(artAsk.user) && !/带时间戳字幕/.test(artAsk.user) && /第一段正文内容/.test(artAsk.user)
      && Array.isArray(art.errs) && art.errs.length === 0]);

    // ⑩ 全程 0 JS 错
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
