// V08-05 阅读器 真窗端到端（真 Electron + CDP 9410，隔离 userData/outDir；不碰真实库）
//   素材：ffmpeg 生成 30 分钟真实 mp4（160x90@1fps + 静音 AAC）+ 300 句 .srt（每句 6s，共 30 分钟）
//   ① 真窗打开字幕工作台：300 句载入；生成时间戳大纲 → 8–15 段（目标 12），落盘 .notes.json
//   ② 点击大纲时间码跳播：播放器 currentTime 跳到该段起点，左侧列表对应句高亮 .swb-cue.on
//   ③ 高亮批注：在句子上点「高亮」带入该句→写批注+绿色→保存：DOM/内存/磁盘 .notes.json 一致；
//      自动生成 .highlights.md（可全文检索）；搜索高亮/批注过滤生效
//   ④ 导出高亮 Markdown：文件存在含标题与批注；多一条高亮后计数 2
//   ⑤ Side 问答（本地 mock AI）：请求带 Bearer+模型；prompt 以「问题：」开头且含带时间戳字幕；
//      回答里的 [mm:ss] 渲染成可点击引用，点击后播放器跳到该时间；qa 落盘
//   ⑥ 截图：真 ffmpeg 抽帧到 <base>.shots/shot-xx-xx.png（PNG 魔数），路径回写 notes.outline.segments[i].shot 且 DOM 显示缩略图
//   ⑦ 全程 0 JS 异常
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
const MOCK_ANSWER = '结论：前半段讲了第一件事 [00:05]，中段提到重点 [12:34]，结尾做了总结 [24:00]。';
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
async function waitFor(Ws, expr, tries, gapMs) {
  for (let i = 0; i < tries; i++) {
    const v = await cdpEval(Ws, expr);
    if (v === true || v === 'true') return true;
    await sleep(gapMs || 500);
  }
  return false;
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
    // 生成 30 分钟真实视频（160x90@1fps 静音）+ 300 句 SRT；并把真 ffmpeg 放进隔离 UD/engines（模拟已安装引擎）
    const ffBin = findFfmpeg();
    if (!fs.existsSync(ffBin)) throw new Error('真实 ffmpeg 不存在：' + ffBin + '（可用 KS_FFMPEG 指定）');
    fs.mkdirSync(path.join(UD, 'engines'), { recursive: true });
    try { fs.linkSync(ffBin, path.join(UD, 'engines', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')); }
    catch (e) { fs.copyFileSync(ffBin, path.join(UD, 'engines', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')); }
    const ff = spawnSync(ffBin, ['-y', '-f', 'lavfi', '-i', 'color=c=0x1e3a8a:s=160x90:r=1', '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '1800',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-g', '300', '-c:a', 'aac', '-b:a', '16k', '-shortest', MEDIA], { timeout: 180000, windowsHide: true, encoding: 'utf8' });
    if (ff.error || ff.status !== 0 || !fs.existsSync(MEDIA)) throw new Error('ffmpeg 生成 30 分钟素材失败：' + String((ff.error && ff.error.message) || ff.stderr || '').slice(-300));
    fs.writeFileSync(SRT, makeSrt(300, 6000, 5000), 'utf8');
    console.log('素材大小:', (fs.statSync(MEDIA).size / 1024).toFixed(0) + ' KB');

    const aiReqs = [];
    aiSrv = http.createServer((req, res) => {
      let b = ''; req.on('data', c => b += c); req.on('end', () => {
        let user = '', model = '';
        try { const j = JSON.parse(b); model = j.model; const um = (j.messages || []).find(m => m.role === 'user'); user = um ? um.content : ''; } catch (e) {}
        aiReqs.push({ url: req.url, auth: !!req.headers.authorization, model, user });
        setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: MOCK_ANSWER } }] })); }, 600);
      });
    });
    await new Promise((r, j) => { aiSrv.once('error', j); aiSrv.listen(AI_PORT, '127.0.0.1', r); });

    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false,
      aiUrl: 'http://127.0.0.1:' + AI_PORT + '/v1', aiKey: 'mock-key', aiModel: 'mock-model',
      diarizeOn: false, ocrOn: false,
    }, null, 2));

    const a = await launch(); el = a.el; Ws = a.Ws;

    // ① 打开工作台 → 生成大纲
    const openRaw = await cdpEval(Ws, `(async () => {
      await subWorkbench(${JSON.stringify(MEDIA)});
      for (let i = 0; i < 40 && !(_swb && _swb.notes); i++) await new Promise(r => setTimeout(r, 250));
      const v = document.getElementById('swbPlayer');
      for (let i = 0; i < 40 && v && !(v.readyState >= 1 && isFinite(v.duration) && v.duration > 0); i++) await new Promise(r => setTimeout(r, 250));
      rdrToggle('outline');
      const btn = document.querySelector('#swbRdr .rdr-head button');
      if (btn) btn.click();
      for (let i = 0; i < 60 && !(_swb && _swb.notes && _swb.notes.outline && !_swb.rdrBusy); i++) await new Promise(r => setTimeout(r, 250));
      return JSON.stringify({ cues: _swb ? _swb.cues.length : -1, segs: _swb && _swb.notes && _swb.notes.outline ? _swb.notes.outline.segments.length : -1,
        domSegs: document.querySelectorAll('#swbRdr .rdr-seg').length, dur: v ? v.duration : -1, ready: v ? v.readyState : -1, errs: window.__errs || [] });
    })()`, 90000);
    console.log('打开+大纲:', openRaw.slice(0, 600));
    const op = JSON.parse(openRaw);
    const notesDisk = fs.existsSync(NOTES) ? JSON.parse(fs.readFileSync(NOTES, 'utf8')) : null;
    checks.push(['① 真窗打开字幕工作台载入 300 句；生成时间戳大纲 8–15 段（目标 12），DOM 段数一致，落盘 .notes.json',
      op.cues === 300 && op.segs >= 8 && op.segs <= 15 && op.segs === 12 && op.domSegs === op.segs
      && !!notesDisk && Array.isArray(notesDisk.outline.segments) && notesDisk.outline.segments.length === op.segs
      && op.ready >= 1 && op.dur > 1700
      && Array.isArray(op.errs) && op.errs.length === 0]);

    // ② 点大纲时间码跳播
    const seekRaw = await cdpEval(Ws, `(async () => {
      const seg = _swb.notes.outline.segments[3];
      const v = document.getElementById('swbPlayer');
      const tn = document.querySelector('#swbRdr .rdr-seg[data-i="3"] .rdr-time');
      if (tn) tn.click();
      await new Promise(r => setTimeout(r, 900));
      const onEl = document.querySelector('#swbList .swb-cue.on');
      return JSON.stringify({ startMs: seg.startMs, cur: v ? v.currentTime : -1, onIdx: onEl ? Number(onEl.dataset.i) : -1,
        onText: onEl ? onEl.querySelector('.swb-ta').value : '', segTitle: seg.title, errs: window.__errs || [] });
    })()`, 30000);
    console.log('跳播:', seekRaw.slice(0, 400));
    const sk = JSON.parse(seekRaw);
    checks.push(['② 点击第 4 段大纲时间码：播放器 currentTime 跳到该段起点（±1.5s），左侧字幕列表对应句高亮 .swb-cue.on 且文本属该段',
      Math.abs(sk.cur - sk.startMs / 1000) <= 1.5 && sk.onIdx >= 0 && /第\d+句字幕内容/.test(sk.onText)
      && (sk.startMs === 0 || (sk.onIdx * 6000 <= sk.startMs + 100 && (sk.onIdx + 1) * 6000 >= sk.startMs))
      && Array.isArray(sk.errs) && sk.errs.length === 0]);

    // ③ 高亮批注：句子上点「高亮」带入 → 写批注 + 绿色 → 保存（再经 API 加第二条验证计数/搜索）
    const hlRaw = await cdpEval(Ws, `(async () => {
      rdrToggle('hl');   // 先开关一次确保面板渲染
      if (_swb.rdrOpen !== 'hl') rdrToggle('hl');
      const cueBtn = [...document.querySelectorAll('#swbList .swb-cue[data-i="1"] button')].find(b => b.textContent.trim() === '高亮');
      if (cueBtn) cueBtn.click();
      await new Promise(r => setTimeout(r, 300));
      const taT = document.getElementById('rdrHlText'), taN = document.getElementById('rdrHlNote');
      const prefill = { t: taT ? taT.value : '', range: (document.querySelector('.rdr-hl-range') || {}).textContent || '' };
      if (taN) taN.value = '这是重点批注';
      rdrHlSetColor('green');
      const sb = document.getElementById('rdrHlSaveBtn'); if (sb) sb.click();
      for (let i = 0; i < 20 && !(_swb.notes.highlights && _swb.notes.highlights.length >= 1); i++) await new Promise(r => setTimeout(r, 200));
      await new Promise(r => setTimeout(r, 300));
      // 第二条（绿色/批注关键词搜索用）
      const r2 = await window.keepsake.readerHlSave(_swb.srtPath, { startMs: 60000, endMs: 62000, text: '第二处高亮句子', note: '另一个批注', color: 'blue' });
      if (r2 && r2.ok) _swb.notes = r2.notes;
      rdrToggle('hl');   // 关
      rdrToggle('hl');   // 开→重渲染列表
      await new Promise(r => setTimeout(r, 300));
      const domAll = document.querySelectorAll('#swbHlList .rdr-hl, #rdrHlList .rdr-hl').length;
      rdrHlSearch('重点批注');
      await new Promise(r => setTimeout(r, 150));
      const domHit = document.querySelectorAll('#rdrHlList .rdr-hl').length;
      const hitCount = (document.getElementById('rdrHlCount') || {}).textContent || '';
      rdrHlSearch('');
      await new Promise(r => setTimeout(r, 150));
      const domAfter = document.querySelectorAll('#rdrHlList .rdr-hl').length;
      return JSON.stringify({ prefill, domAll, domHit, hitCount, domAfter, n: _swb.notes.highlights.length, toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 30000);
    console.log('高亮:', hlRaw.slice(0, 700));
    const hl = JSON.parse(hlRaw);
    const nd2 = JSON.parse(fs.readFileSync(NOTES, 'utf8'));
    const mdTxt = fs.existsSync(MD) ? fs.readFileSync(MD, 'utf8') : '';
    checks.push(['③ 高亮批注全链路：点句子「高亮」带入该句文本与时间范围；保存后内存/DOM/磁盘 .notes.json 一致（批注「这是重点批注」+绿色+原文）；自动写 .highlights.md；搜索批注关键词过滤为 1 条、清空恢复 2 条',
      /第2句字幕内容/.test(hl.prefill.t) && /00:06 – 00:11/.test(hl.prefill.range)
      && hl.n === 2 && hl.domAll === 2 && hl.domHit === 1 && hl.domAfter === 2 && /1 \/ 2/.test(hl.hitCount)
      && nd2.highlights.length === 2 && nd2.highlights.some(h => h.text.includes('第2句字幕内容') && h.note === '这是重点批注' && h.color === 'green' && h.startMs === 6000 && h.endMs === 11000)
      && mdTxt.includes('# 高亮与批注 · 测试视频') && mdTxt.includes('批注：这是重点批注')
      && (hl.toasts || []).some(t => /已添加高亮与批注/.test(t))
      && Array.isArray(hl.errs) && hl.errs.length === 0]);

    // ④ 导出高亮 Markdown（UI 按钮 rdrExportHl）
    try { fs.unlinkSync(MD); } catch (e) {}
    const exRaw = await cdpEval(Ws, `(async () => {
      await rdrExportHl();
      await new Promise(r => setTimeout(r, 400));
      return JSON.stringify({ toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 20000);
    console.log('导出:', exRaw.slice(0, 400));
    const ex = JSON.parse(exRaw);
    const md2 = fs.existsSync(MD) ? fs.readFileSync(MD, 'utf8') : '';
    checks.push(['④ 导出高亮 Markdown：同名 .highlights.md 重新生成，含 2 条高亮与批注；toast 报导出条数',
      md2.includes('第2句字幕内容') && md2.includes('第二处高亮句子') && md2.includes('批注：这是重点批注') && md2.includes('批注：另一个批注')
      && (ex.toasts || []).some(t => /已导出 2 条高亮与批注/.test(t))
      && Array.isArray(ex.errs) && ex.errs.length === 0]);

    // ⑤ Side 问答（mock AI）
    const qaRaw = await cdpEval(Ws, `(async () => {
      rdrToggle('qa');
      if (_swb.rdrOpen !== 'qa') rdrToggle('qa');
      await new Promise(r => setTimeout(r, 200));
      const inp = document.getElementById('rdrAskQ'); if (inp) inp.value = '这份视频讲了哪几件事？';
      const btn = document.getElementById('rdrAskBtn'); if (btn) btn.click();
      for (let i = 0; i < 60 && !(_swb.notes.qa && _swb.notes.qa.length >= 1 && !_swb.rdrBusy); i++) await new Promise(r => setTimeout(r, 250));
      await new Promise(r => setTimeout(r, 300));
      const cites = [...document.querySelectorAll('#swbRdr .rdr-cite')];
      const before = document.getElementById('swbPlayer').currentTime;
      if (cites[1]) cites[1].click();
      await new Promise(r => setTimeout(r, 800));
      const after = document.getElementById('swbPlayer').currentTime;
      return JSON.stringify({ qaN: _swb.notes.qa.length, q: _swb.notes.qa[0].q, cites: cites.map(c => c.textContent.trim()), before, after,
        qaDom: document.querySelectorAll('#swbRdr .rdr-qa').length, toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 40000);
    console.log('问答:', qaRaw.slice(0, 700));
    const qa = JSON.parse(qaRaw);
    const nd3 = JSON.parse(fs.readFileSync(NOTES, 'utf8'));
    const req0 = aiReqs[0] || {};
    checks.push(['⑤ Side 问答（mock AI）：带 Bearer+模型发出 1 次请求；prompt 以「问题：这份视频讲了哪几件事？」开头且含「带时间戳字幕」与 [mm:ss]；回答渲染 3 个可点击时间引用；点 [12:34] 播放器跳到 754s（±1.5s）；qa 落盘',
      aiReqs.length === 1 && req0.auth === true && req0.model === 'mock-model' && /\/chat\/completions$/.test(req0.url || '')
      && String(req0.user).startsWith('问题：这份视频讲了哪几件事？') && /带时间戳字幕/.test(req0.user) && /\[\d{2}:\d{2}\] 第\d+句字幕内容/.test(req0.user)
      && qa.qaN === 1 && qa.qaDom === 1 && qa.q === '这份视频讲了哪几件事？'
      && qa.cites.length === 3 && qa.cites[0] === '[00:05]' && qa.cites[1] === '[12:34]' && qa.cites[2] === '[24:00]'
      && Math.abs(qa.after - 754) <= 1.5 && qa.before !== qa.after
      && nd3.qa.length === 1
      && (qa.toasts || []).some(t => /已回答（3 处时间引用可点击跳播）/.test(t))
      && Array.isArray(qa.errs) && qa.errs.length === 0]);

    // ⑥ 截图（真 ffmpeg）
    const shotRaw = await cdpEval(Ws, `(async () => {
      rdrToggle('outline');
      if (_swb.rdrOpen !== 'outline') rdrToggle('outline');
      await new Promise(r => setTimeout(r, 300));
      const seg = _swb.notes.outline.segments[2];
      const row = document.querySelector('#swbRdr .rdr-seg[data-i="2"]');
      const b = row ? [...row.querySelectorAll('button')].find(x => x.textContent.trim() === '截图') : null;
      if (b) b.click();
      for (let i = 0; i < 80 && !(_swb.notes.outline.segments[2].shot && !_swb.rdrBusy); i++) await new Promise(r => setTimeout(r, 300));
      await new Promise(r => setTimeout(r, 400));
      const row2 = document.querySelector('#swbRdr .rdr-seg[data-i="2"]');
      const img = row2 ? row2.querySelector('img.rdr-shot') : null;
      return JSON.stringify({ startMs: seg.startMs, shot: _swb.notes.outline.segments[2].shot || '', hasImg: !!img, imgSrc: img ? img.getAttribute('src') : '',
        toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 60000);
    console.log('截图:', shotRaw.slice(0, 600));
    const sh = JSON.parse(shotRaw);
    const nd4 = JSON.parse(fs.readFileSync(NOTES, 'utf8'));
    const pngOk = sh.shot && fs.existsSync(sh.shot) && fs.statSync(sh.shot).size > 100
      && fs.readFileSync(sh.shot).slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47]));
    checks.push(['⑥ 截图：点第 3 段「截图」真 ffmpeg 抽帧到 <base>.shots/shot-*.png（PNG 魔数、>100B），路径回写磁盘 notes.outline.segments[2].shot，DOM 显示 .rdr-shot 缩略图，toast 提示',
      pngOk && String(sh.shot).startsWith(SHOTS) && /shot-\d{2}-\d{2}\.png$/.test(sh.shot)
      && nd4.outline.segments[2].shot === sh.shot && sh.hasImg === true && String(sh.imgSrc).includes('shot-')
      && (sh.toasts || []).some(t => /截图已保存/.test(t))
      && Array.isArray(sh.errs) && sh.errs.length === 0]);

    // ⑦ 全程 0 JS 错 + 关闭工作台
    const closeRaw = await cdpEval(Ws, `(async () => {
      await swbClose();
      await new Promise(r => setTimeout(r, 400));
      return JSON.stringify({ closed: !_swb && document.getElementById('subwb').hidden, errs: window.__errs || [] });
    })()`, 20000);
    const cl = JSON.parse(closeRaw);
    checks.push(['⑦ 关闭工作台干净退出；全程 0 JS 异常', cl.closed === true && Array.isArray(cl.errs) && cl.errs.length === 0]);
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
