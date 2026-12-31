// V08-04 感知去重（pHash）真窗端到端（真 Electron + CDP 9408，隔离 userData + 隔离 outDir，真 ffmpeg 抽 25 帧拼图 + nativeImage pHash）：
//   ① 隔离库造 8 个真实媒体：同图重传（跨作者目录，字节相同）/近图（整体提亮 6）/无关图；同一视频重传（字节相同）/近视频（不同 crf）/无关视频
//   ② 档案页「重复内容」入口 #dupEntryBtn → libView='dup'，标题「重复内容」，工具条隐藏，0 JS 错
//   ③ UI 点「开始扫描」→ 后台进度事件（dedup:status）→ 完成；dedupList 返回 2 组：
//      图片组 3 件 exact（同图+近图 同组）、视频组 3 件 exact（同视频+近视频 同组）、无关图/视频不成组
//   ④ 视频组每件有证据帧拼图（dedup-evidence/*.png，800x500=5x5 拼图），图片组证据即原图；
//      UI .dup-group/.dup-item 渲染、缩略图 file:// 可显示、0 JS 错
//   ⑤ 默认只提示：扫描前后 outDir 下所有文件路径+大小完全不变（未删除/未移动/未改名）
//   ⑥ 处置落盘：merge 指定主项（须属于该组）、keep、reset 撤销、ignore；dedup-state.json 与 dedupList 一致；非法组/主项被拒
//   ⑦ 取消：force 扫描后立刻 cancel → status.phase='canceled'（或极快跑完时容错），取消后再次增量扫描恢复：成功条目复用（reused>0）
'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-dedup-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9408;
const REAL_FFMPEG = process.env.KS_FFMPEG || 'C:/Users/GG/AppData/Roaming/Keepsake/engines/ffmpeg.exe';
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => {
  const req = http.get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
  req.on('error', rej);
});
function cdpEval(wsUrl, expr, timeoutMs = 120000) {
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
// ---- 极简 PNG 编码器（真 PNG 文件，nativeImage 可解码；RGB 8bit 无滤波）----
let _crcTab = null;
function crc32(buf) {
  if (!_crcTab) { _crcTab = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); _crcTab[n] = c; } }
  let c = -1; for (let i = 0; i < buf.length; i++) c = _crcTab[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function makePng(w, h, rgb) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3); }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })), pngChunk('IEND', Buffer.alloc(0))]);
}
function patternRgb(w, h, kind) {
  const rgb = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r, g, b;
    if (kind === 'other') {
      // 明显不同的图：粗棋盘 + 反向渐变
      const c = ((Math.floor(x / 24) + Math.floor(y / 24)) % 2);
      r = c ? 240 : 30; g = 255 - Math.round(255 * y / h); b = c ? 40 : 210;
    } else {
      const off = kind === 'near' ? 6 : 0;
      r = Math.min(255, Math.round(255 * x / w) + off);
      g = Math.min(255, Math.round(255 * y / h) + off);
      b = Math.min(255, Math.max(0, Math.round(128 + 90 * Math.sin(x / 9) * Math.cos(y / 7)) + off));
    }
    const i = (y * w + x) * 3; rgb[i] = r; rgb[i + 1] = g; rgb[i + 2] = b;
  }
  return rgb;
}
function listTree(dir) {
  const out = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else { const st = fs.statSync(p); out.push(p + '|' + st.size); }
    }
  })(dir);
  return out.sort();
}
function pngSize(file) {
  try {
    const b = fs.readFileSync(file);
    if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) return null;
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), bytes: b.length };
  } catch (e) { return null; }
}

(async () => {
  let el = null;
  try {
    fs.mkdirSync(DL, { recursive: true });
    // 隔离 settings：仅 outDir 指向隔离库，其它功能全关
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false, aiKey: '', aiUrl: '', aiModel: '',
      diarizeOn: false, ocrOn: false,
    }, null, 2));
    // 隔离 UD 的引擎目录：硬链接真实 ffmpeg（同盘瞬时；不复制 110MB）
    fs.mkdirSync(path.join(UD, 'engines'), { recursive: true });
    const ffDst = path.join(UD, 'engines', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    if (!fs.existsSync(REAL_FFMPEG)) throw new Error('真实 ffmpeg 不存在：' + REAL_FFMPEG + '（可用 KS_FFMPEG 指定）');
    try { fs.linkSync(REAL_FFMPEG, ffDst); } catch (e) { fs.copyFileSync(REAL_FFMPEG, ffDst); }

    const dirA = path.join(DL, 'bili', 'authorA');
    const dirB = path.join(DL, 'bili', 'authorB');
    fs.mkdirSync(dirA, { recursive: true }); fs.mkdirSync(dirB, { recursive: true });
    const W = 240, H = 160;
    const imgA = path.join(dirA, 'imgA.png');
    const imgRetrans = path.join(dirB, 'imgA_retrans.png');
    const imgNear = path.join(dirB, 'imgA_near.png');
    const imgOther = path.join(dirB, 'imgOther.png');
    fs.writeFileSync(imgA, makePng(W, H, patternRgb(W, H, 'base')));
    fs.copyFileSync(imgA, imgRetrans);
    fs.writeFileSync(imgNear, makePng(W, H, patternRgb(W, H, 'near')));
    fs.writeFileSync(imgOther, makePng(W, H, patternRgb(W, H, 'other')));
    // 真视频：从静帧生成（libx264），再派生「字节相同重传」「不同 crf 近视频」「无关视频」
    const mk = (img, out, crf) => {
      const r = spawnSync(REAL_FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-loop', '1', '-i', img, '-t', '2', '-r', '10', '-vf', 'scale=320:240', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), out], { windowsHide: true, timeout: 60000 });
      if (r.status !== 0 || !fs.existsSync(out)) throw new Error('生成测试视频失败: ' + out + ' ' + String(r.stderr || ''));
    };
    const vidA = path.join(dirA, 'vidA.mp4');
    const vidRetrans = path.join(dirB, 'vidA_retrans.mp4');
    const vidNear = path.join(dirB, 'vidA_near.mp4');
    const vidB = path.join(dirB, 'vidB.mp4');
    mk(imgA, vidA, 20);
    fs.copyFileSync(vidA, vidRetrans);
    mk(imgA, vidNear, 34);
    mk(imgOther, vidB, 20);

    const before = listTree(DL);
    const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
    delete env.ELECTRON_RUN_AS_NODE;
    const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
    if (!page) throw new Error('CDP 页面未就绪');
    const Ws = page.webSocketDebuggerUrl;

    // ① 启动：API 齐全 + 入口按钮切换到 dup 视图 + 进度事件收集
    const bootRaw = await cdpEval(Ws, `(async () => {
      await new Promise(r => setTimeout(r, 4500));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
      window.__dupStatuses = [];
      if (window.keepsake.onDedupStatus) window.keepsake.onDedupStatus(st => { try { window.__dupStatuses.push({ running: !!st.running, phase: st.phase, done: st.done, total: st.total, totalFiles: st.totalFiles, reused: st.reused }); } catch (e) {} });
      const api = ['dedupScan', 'dedupStatus', 'dedupList', 'dedupAct', 'onDedupStatus'].every(k => typeof window.keepsake[k] === 'function');
      const fn = ['libDupGo', 'renderDupView', 'dupScan', 'dupAct', 'dupPollList'].every(k => typeof window[k] === 'function');
      const btn = document.getElementById('dupEntryBtn');
      switchPage('lib'); libViewGo('manual');
      await new Promise(r => setTimeout(r, 800));
      const btnVisible = btn ? (btn.offsetParent !== null) : false;
      if (btn) btn.click();
      await new Promise(r => setTimeout(r, 900));
      return JSON.stringify({ api, fn, btn: !!btn, btnVisible, view: libView, title: (document.getElementById('libTitle') || {}).textContent || '', hasHead: !!document.querySelector('#libList .dup-head'), filtersHidden: document.getElementById('rvLibFilters').style.display === 'none' });
    })()`);
    console.log('启动:', bootRaw);
    const boot = JSON.parse(bootRaw);
    checks.push(['① preload 5 接口 + UI 5 函数齐全；点 #dupEntryBtn 进入重复内容视图（标题/说明头/工具条隐藏）',
      boot.api === true && boot.fn === true && boot.btn === true && boot.view === 'dup' && boot.title === '重复内容' && boot.hasHead === true && boot.filtersHidden === true]);

    // ② 点 UI「开始扫描」按钮 → 等后台完成（进度事件 → done）
    const scanRaw = await cdpEval(Ws, `(async () => {
      const b = [...document.querySelectorAll('#libList button')].find(x => (x.textContent || '').trim() === '开始扫描');
      if (b) b.click();
      let st = null, polls = 0;
      for (let i = 0; i < 240; i++) {
        await new Promise(r => setTimeout(r, 500));
        st = await window.keepsake.dedupStatus();
        polls++;
        if (st && st.running === false && (st.phase === 'done' || st.phase === 'error' || st.phase === 'canceled')) break;
      }
      await dupPollList();
      await new Promise(r => setTimeout(r, 700));
      const list = await window.keepsake.dedupList();
      return JSON.stringify({ st, polls, ok: !!(list && list.ok), active: (list && list.active) || [], statuses: (window.__dupStatuses || []).slice(-12), errs: window.__errs || [] });
    })()`, 150000);
    console.log('扫描:', scanRaw.slice(0, 3000));
    const scan = JSON.parse(scanRaw);
    const st = scan.st || {};
    const active = scan.active || [];
    const gImg = active.find(g => g.kind === 'image' && g.items.some(it => it.path === imgA));
    const gVid = active.find(g => g.kind === 'video' && g.items.some(it => it.path === vidA));
    const allPaths = active.reduce((a, g) => a.concat(g.items.map(it => it.path)), []);
    const gImgOk = gImg && gImg.count === 3 && gImg.level === 'exact'
      && [imgA, imgRetrans, imgNear].every(p => gImg.items.some(it => it.path === p))
      && !gImg.items.some(it => it.path === imgOther);
    const gVidOk = gVid && gVid.count === 3 && gVid.level === 'exact'
      && [vidA, vidRetrans, vidNear].every(p => gVid.items.some(it => it.path === p))
      && !gVid.items.some(it => it.path === vidB);
    checks.push(['② UI 点「开始扫描」后台跑完：phase=done、totalFiles=8、产生 2 组（图片 3 件 exact / 视频 3 件 exact；无关图与无关视频不成组）',
      st.running === false && st.phase === 'done' && st.totalFiles === 8 && active.length === 2 && !!gImgOk && !!gVidOk
      && !allPaths.includes(imgOther) && !allPaths.includes(vidB)]);
    checks.push(['③ 扫描期间有进度事件推送（running=true → 结束 running=false）',
      Array.isArray(scan.statuses) && scan.statuses.some(s => s.running === true) && scan.statuses.some(s => s.running === false && s.phase === 'done')]);

    // ④ 证据帧：视频为 800x500 拼图 PNG（5x5×160x100），图片为原图；UI 渲染缩略图
    const evDir = path.join(UD, 'dedup-evidence');
    const evFiles = fs.existsSync(evDir) ? fs.readdirSync(evDir).filter(f => f.endsWith('.png')) : [];
    let vidEvOk = !!gVid && evFiles.length >= 3;
    if (gVid) for (const it of gVid.items) {
      const ev = it.evidence;
      const sz = ev ? pngSize(ev) : null;
      if (!ev || !/dedup-evidence/.test(ev) || !sz || sz.w !== 800 || sz.h !== 500) vidEvOk = false;
    }
    const imgEvOk = !!gImg && gImg.items.every(it => it.evidence === it.path);
    const uiRaw = await cdpEval(Ws, `(async () => {
      await dupPollList();
      await new Promise(r => setTimeout(r, 500));
      const groups = [...document.querySelectorAll('#libList .dup-group')];
      const items = [...document.querySelectorAll('#libList .dup-item')];
      const imgs = [...document.querySelectorAll('#libList .dup-item img')];
      const srcs = imgs.map(im => im.getAttribute('src') || '');
      const dec = await Promise.all(srcs.map(src => new Promise(res => {
        const im = new Image();
        const fin = ok => { try { im.onload = im.onerror = null; } catch (e) {} res(ok); };
        im.onload = () => fin(im.naturalWidth > 0 && im.naturalHeight > 0);
        im.onerror = () => fin(false);
        im.src = src;
        setTimeout(() => fin(im.naturalWidth > 0 && im.naturalHeight > 0), 2500);
      })));
      const errs = window.__errs || [];
      return JSON.stringify({ groups: groups.length, items: items.length, imgs: imgs.length, allFile: srcs.every(x => x.startsWith('file:')), completed: dec.filter(Boolean).length, text: (document.getElementById('libList').textContent || '').includes('待处置 2 组'), errs });
    })()`);
    console.log('证据/UI:', uiRaw);
    const ui = JSON.parse(uiRaw);
    checks.push(['④ 视频组每件有 800x500 证据帧拼图（dedup-evidence/*.png ≥3 个），图片组证据=原图；UI 渲染 2 组 6 项、6 张 file:// 缩略图正常加载',
      vidEvOk && imgEvOk && ui.groups === 2 && ui.items === 6 && ui.imgs === 6 && ui.allFile === true && ui.completed === 6 && ui.text === true]);

    // ⑤ 默认只提示：扫描前后库目录文件清单与大小完全一致（不删不移不改名）
    const afterScan = listTree(DL);
    checks.push(['⑤ 扫描只读：outDir 内 8 个媒体文件路径+字节数前后完全一致（未删除/未移动/未改名）',
      JSON.stringify(before) === JSON.stringify(afterScan) && before.length === 8]);

    // ⑥ 处置：merge（非法主项被拒/合法落盘）、keep、reset、ignore；state 文件与 list 一致
    const actRaw = await cdpEval(Ws, `(async () => {
      const list = await window.keepsake.dedupList();
      const gI = (list.active || []).find(g => g.kind === 'image' && g.items.some(it => it.path === ${JSON.stringify(imgA)}));
      const gV = (list.active || []).find(g => g.kind === 'video' && g.items.some(it => it.path === ${JSON.stringify(vidA)}));
      const badPrimary = await window.keepsake.dedupAct(gI.id, 'merge', 'C:/not/in/group.png');
      const badGroup = await window.keepsake.dedupAct('nope', 'merge', ${JSON.stringify(imgRetrans)});
      const rMerge = await window.keepsake.dedupAct(gI.id, 'merge', ${JSON.stringify(imgRetrans)});
      const rKeep = await window.keepsake.dedupAct(gV.id, 'keep');
      const mid = await window.keepsake.dedupList();
      const rReset = await window.keepsake.dedupAct(gI.id, 'reset');
      const rIgnore = await window.keepsake.dedupAct(gI.id, 'ignore');
      const end = await window.keepsake.dedupList();
      await dupPollList();
      await new Promise(r => setTimeout(r, 500));
      return JSON.stringify({
        gidI: gI.id, gidV: gV.id, badPrimary, badGroup,
        rMerge, rKeep, rReset, rIgnore,
        midActive: (mid.active || []).map(g => g.id), midDecided: (mid.decided || []).map(g => ({ id: g.id, act: g.decision && g.decision.action, primary: g.decision && g.decision.primary })),
        endActive: (end.active || []).map(g => g.id), endDecided: (end.decided || []).map(g => ({ id: g.id, act: g.decision && g.decision.action })),
        uiText: (document.getElementById('libList').textContent || ''),
        errs: window.__errs || [],
      });
    })()`);
    console.log('处置:', actRaw);
    const act = JSON.parse(actRaw);
    const stateFile = path.join(UD, 'dedup-state.json');
    const stateDisk = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null;
    checks.push(['⑥ 处置校验与落盘：非法主项/未知组被拒；merge/keep 后均进已处置且 primary 落盘；reset 撤销回待处置；ignore 最终落盘 {图片组:ignore, 视频组:keep}',
      act.badPrimary && act.badPrimary.ok === false && act.badGroup && act.badGroup.ok === false
      && act.rMerge && act.rMerge.ok === true && act.rKeep && act.rKeep.ok === true && act.rReset && act.rReset.ok === true && act.rIgnore && act.rIgnore.ok === true
      && act.midActive.length === 0 && act.midDecided.length === 2
      && act.midDecided.some(d => d.id === act.gidI && d.act === 'merge' && d.primary === imgRetrans)
      && act.midDecided.some(d => d.id === act.gidV && d.act === 'keep')
      && act.endActive.length === 0 && act.endDecided.length === 2
      && act.endDecided.some(d => d.id === act.gidI && d.act === 'ignore') && act.endDecided.some(d => d.id === act.gidV && d.act === 'keep')
      && stateDisk && stateDisk.v === 1 && Object.keys(stateDisk.decisions || {}).length === 2
      && stateDisk.decisions[act.gidI].action === 'ignore' && stateDisk.decisions[act.gidV].action === 'keep'
      && Array.isArray(act.errs) && act.errs.length === 0]);

    // ⑦ 取消 + 取消后恢复 + 增量复用
    const cancelRaw = await cdpEval(Ws, `(async () => {
      const s1 = await window.keepsake.dedupScan({ force: true });
      const s2 = await window.keepsake.dedupScan({ cancel: true });
      let st = null;
      for (let i = 0; i < 120; i++) { await new Promise(r => setTimeout(r, 300)); st = await window.keepsake.dedupStatus(); if (st && st.running === false) break; }
      // 取消/完成后：重启一轮增量扫描，成功条目应复用缓存
      const s3 = await window.keepsake.dedupScan({ force: false });
      let st2 = null;
      for (let i = 0; i < 240; i++) { await new Promise(r => setTimeout(r, 400)); st2 = await window.keepsake.dedupStatus(); if (st2 && st2.running === false && (st2.phase === 'done' || st2.phase === 'error')) break; }
      await dupPollList();
      const list = await window.keepsake.dedupList();
      return JSON.stringify({ s1, s2, phase1: (st || {}).phase, s3, phase2: (st2 || {}).phase, st2, active: (list.active || []).length, decided: (list.decided || []).length, errs: window.__errs || [] });
    })()`, 180000);
    console.log('取消/增量:', cancelRaw);
    const c = JSON.parse(cancelRaw);
    checks.push(['⑦ 取消：force 后立即 cancel 返回 canceling 或已跑完；取消不丢旧索引，随后增量扫描 phase=done 且全部复用缓存（reused>0），2 组与 2 条处置决定保留',
      c.s1 && c.s1.ok === true && c.s2 && c.s2.ok === true && (c.phase1 === 'canceled' || c.phase1 === 'done')
      && c.phase2 === 'done' && c.st2 && c.st2.reused > 0 && c.active === 0 && c.decided === 2
      && Array.isArray(c.errs) && c.errs.length === 0]);

    // ⑨ 孤儿证据帧清理：放一个未被索引引用的 20-hex png → 增量扫描完成后被清掉；在用证据帧保留
    const evBefore2 = fs.existsSync(evDir) ? fs.readdirSync(evDir).filter(f => /^[0-9a-f]{20}\.png$/.test(f)) : [];
    if (evBefore2.length) {
      const orphan = path.join(evDir, 'aaaaaaaaaaaaaaaaaaaa.png');
      fs.copyFileSync(path.join(evDir, evBefore2[0]), orphan);
      const scan3Raw = await cdpEval(Ws, `(async () => {
        await window.keepsake.dedupScan({ force: false });
        let s = null;
        for (let i = 0; i < 120; i++) { await new Promise(r => setTimeout(r, 300)); s = await window.keepsake.dedupStatus(); if (s && s.running === false && (s.phase === 'done' || s.phase === 'error')) break; }
        await dupPollList();
        return JSON.stringify({ phase: (s || {}).phase, errs: window.__errs || [] });
      })()`, 120000);
      const s3r = JSON.parse(scan3Raw);
      const orphanRemoved = !fs.existsSync(orphan);
      const evKept = evBefore2.every(f => fs.existsSync(path.join(evDir, f)));
      checks.push(['⑨ 孤儿证据帧清理：增量扫描后未被索引引用的 dedup-evidence/*.png 被删掉，在用的证据帧全部保留',
        s3r.phase === 'done' && orphanRemoved && evKept && Array.isArray(s3r.errs) && s3r.errs.length === 0]);
    } else {
      checks.push(['⑨ 孤儿证据帧清理：dedup-evidence 为空，无法验证', false]);
    }

    // ⑩ UI 回归：dup 视图下顶栏搜索让位给正常结果列表；回普通视图批量条行内 display 恢复
    const uiFixRaw = await cdpEval(Ws, `(async () => {
      const out = {};
      switchPage('lib'); libViewGo('manual');
      await new Promise(r => setTimeout(r, 700));
      const first = (typeof libData !== 'undefined' && libData && libData.groups && libData.groups[0] && libData.groups[0].files && libData.groups[0].files[0]) ? libData.groups[0].files[0].path : '';
      if (first) toggleLibSel(first, true);
      const bb = document.getElementById('libBulkBar');
      const bbOpen1 = bb.classList.contains('open');
      libDupGo();
      await new Promise(r => setTimeout(r, 500));
      const bbHiddenInDup = bb.style.display === 'none';
      libViewGo('manual');
      await new Promise(r => setTimeout(r, 600));
      out.bulk = { first: !!first, bbOpen1, bbHiddenInDup, dispBack: bb.style.display, openBack: bb.classList.contains('open') };
      try { clearLibSel(); } catch (e) {}
      libDupGo();
      await new Promise(r => setTimeout(r, 400));
      libKw = 'vidA'; renderLibrary();
      await new Promise(r => setTimeout(r, 400));
      out.search = { title: (document.getElementById('libTitle') || {}).textContent || '', hasDupHead: !!document.querySelector('#libList .dup-head'), text: (document.getElementById('libList').textContent || '') };
      libKw = ''; renderLibrary();
      await new Promise(r => setTimeout(r, 300));
      out.backDup = { title: (document.getElementById('libTitle') || {}).textContent || '', hasDupHead: !!document.querySelector('#libList .dup-head'), view: libView };
      out.errs = window.__errs || [];
      return JSON.stringify(out);
    })()`, 60000);
    console.log('UI 回归:', uiFixRaw.slice(0, 1200));
    const uf = JSON.parse(uiFixRaw);
    checks.push(['⑩ UI 回归：dup 视图下顶栏搜索让位给正常结果（标题「搜索结果」、无 dup-head），清空后回 dup；批量条回档案视图行内 display 恢复且 open',
      uf.bulk.first === true && uf.bulk.bbOpen1 === true && uf.bulk.bbHiddenInDup === true && uf.bulk.dispBack === '' && uf.bulk.openBack === true
      && uf.search.title === '搜索结果' && uf.search.hasDupHead === false && uf.search.text.includes('vidA')
      && uf.backDup.title === '重复内容' && uf.backDup.hasDupHead === true && uf.backDup.view === 'dup'
      && Array.isArray(uf.errs) && uf.errs.length === 0]);

    // ⑧ 全程 0 JS 错 + 文件最终完好
    const afterAll = listTree(DL);
    const errsRaw = await cdpEval(Ws, `JSON.stringify(window.__errs || [])`);
    const finalErrs = JSON.parse(errsRaw);
    checks.push(['⑧ 全程无 JS 异常；所有处置后 outDir 仍为原始 8 个文件（默认只提示，绝不自动删文件）',
      Array.isArray(finalErrs) && finalErrs.length === 0 && JSON.stringify(before) === JSON.stringify(afterAll)]);
  } catch (e) {
    console.log('异常: ' + (e && e.stack || e));
    checks.push(['异常中断: ' + String(e && e.message || e), false]);
  } finally {
    try { if (el) el.kill(); } catch (e) {}
    let pass = 0;
    for (const [name, ok] of checks) { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (ok) pass++; }
    console.log('\n' + pass + '/' + checks.length + ' 通过');
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch (e) {} process.exit(pass === checks.length ? 0 : 1); }, 1500);
  }
})();
