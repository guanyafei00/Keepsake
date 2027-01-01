// V09-08 评论区归档 真窗端到端（真 Electron + CDP 9413，隔离 userData/outDir；不碰真实库与真实 B站/YouTube）
//   素材：B站/YouTube 各一条假媒体（文件名带 [BV…]/[YouTubeID]，1 字节，扫描按扩展名归类）+ 无 ID 负例
//   mock：本地 HTTP 9472 充当 api.bilibili.com / youtube.com（KS_COMMENTS_BASE/KS_COMMENTS_YT_BASE 覆盖）
//   ① 媒体库→B站档案抽屉：出现「评论」页签
//   ② 点页签：懒加载面板出现（抓取按钮 + 下载图片勾选）
//   ③ 抓取（勾选图片）：评论/楼中楼渲染、UP主徽标、统计行（3 条/UP 1）；归档 .comments.md 落盘且内容含 UP 标记与相对图片链接
//   ④ 评论图片：2 张落盘 comments-img/、媒体库自动刷新后 comments-img 文件入库可见、抽屉缩略图 <img> 渲染
//   ⑤ 只看UP主回复：仅 UP 主一条可见
//   ⑥ YouTube：抽屉页签 + commentsFetch → 2 条评论（alice creator 标 UP）、不下载图片、归档落盘
//   ⑦ 负例：无 ID 文件 → 明确失败原因；outDir 外路径 → 安全闸拦截
//   ⑧ 全程 0 JS 异常
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-comments-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9413, MOCK_PORT = 9472;
const BILI_FILE = path.join(DL, 'bilibili', 'up1', 'mock 视频 [BV1MOCKBV012].mp4');
const YT_FILE = path.join(DL, 'youtube', 'chan', 'yt 视频 [dQw4w9WgXcQ].mp4');
const NOID_FILE = path.join(DL, 'bilibili', 'up2', '没有ID命名.mp4');
const ARCHIVE = path.join(DL, 'bilibili', 'up1', 'mock 视频 [BV1MOCKBV012].comments.md');
const IMG_DIR = path.join(DL, 'bilibili', 'up1', 'comments-img', 'mock 视频 [BV1MOCKBV012]');
const YT_ARCHIVE = path.join(DL, 'youtube', 'chan', 'yt 视频 [dQw4w9WgXcQ].comments.md');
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
  const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu', KS_COMMENTS_BASE: 'http://127.0.0.1:' + MOCK_PORT, KS_COMMENTS_YT_BASE: 'http://127.0.0.1:' + MOCK_PORT };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: process.env.KS_DEBUG_MAIN ? 'inherit' : 'ignore', env });
  let page = null;
  for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
  if (!page) { try { el.kill(); } catch (e) {} throw new Error('CDP 页面未就绪'); }
  const Ws = page.webSocketDebuggerUrl;
  await cdpEval(Ws, `(async () => {
    await new Promise(r => setTimeout(r, 4500));
    document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || b.title.includes('跳过') || (t.includes('跳过'))) b.click(); });
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
    window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
    return 'ok';
  })()`);
  return { el, Ws };
}

const JPEG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');   // 完整 1x1 PNG（截断 JPEG 头无法解码，img onerror 非加载失败）
const mockReqs = [];
let mockSrv = null;
async function startMock() {
  const view = { code: 0, data: { aid: 12345, bvid: 'BV1MOCKBV012', title: 'mock 评论视频', owner: { mid: 999, name: 'UP本尊' } } };
  const page1 = { code: 0, data: { replies: [
    { rpid: 1, mid: 999, ctime: 1767225600, like: 42, member: { mid: '999', uname: 'UP本尊' }, content: { message: '感谢支持，置顶答疑在这条！', pictures: [{ img_src: 'http://127.0.0.1:' + MOCK_PORT + '/img/a.jpg', width: 80, height: 80 }] },
      replies: [{ rpid: 11, mid: 100, ctime: 1767225700, like: 3, member: { mid: '100', uname: '路人甲' }, content: { message: 'UP 好人' } }] },
    { rpid: 2, mid: 100, ctime: 1767225800, like: 1, member: { mid: '100', uname: '路人甲' }, content: { message: '很棒的教程，学到了', pictures: [{ img_src: 'http://127.0.0.1:' + MOCK_PORT + '/img/b.jpg' }] } },
  ], cursor: { next: 2, is_end: false } } };
  const page2 = { code: 0, data: { replies: [
    { rpid: 3, mid: 101, ctime: 1767225900, like: 0, member: { mid: '101', uname: '路人乙' }, content: { message: '第二页评论' } },
  ], cursor: { next: 0, is_end: true } } };
  const ytResp = { frameworkUpdates: { entityBatchUpdate: { mutations: [
    { payload: { commentEntityPayload: { key: 'c1', properties: { author: { displayName: 'alice' }, content: { content: 'great video' } }, author: { isCreator: true } } } },
    { payload: { commentEntityPayload: { key: 'c2', properties: { author: { displayName: 'bob' }, content: { content: 'hi there' } }, author: { isCreator: false } } } },
  ] } } };
  mockSrv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    mockReqs.push(req.url);
    if (u.pathname === '/x/web-interface/view') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(view)); return; }
    if (u.pathname === '/x/v2/reply/main') {
      const body = u.searchParams.get('next') === '2' ? page2 : page1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      setTimeout(() => res.end(JSON.stringify(body)), 80);   // 页间限流节奏
      return;
    }
    if (u.pathname.startsWith('/img/')) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(JPEG); return; }
    if (u.pathname === '/youtubei/v1/next') {
      let b = ''; req.on('data', c => b += c); req.on('end', () => {
        const j = JSON.parse(b || '{}');
        if (!j.videoId) { res.writeHead(400); res.end('no videoId'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(ytResp));
      });
      return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise((r, j) => { mockSrv.once('error', j); mockSrv.listen(MOCK_PORT, '127.0.0.1', r); });
}

(async () => {
  let el = null, Ws = null;
  try {
    fs.mkdirSync(path.dirname(BILI_FILE), { recursive: true });
    fs.mkdirSync(path.dirname(YT_FILE), { recursive: true });
    fs.mkdirSync(path.dirname(NOID_FILE), { recursive: true });
    fs.writeFileSync(BILI_FILE, Buffer.alloc(8, 1));
    fs.writeFileSync(YT_FILE, Buffer.alloc(8, 1));
    fs.writeFileSync(NOID_FILE, Buffer.alloc(8, 1));
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false,
      aiUrl: 'http://127.0.0.1:1/v1', aiKey: '', aiModel: '', diarizeOn: false, ocrOn: false, autoTagOn: false,
    }, null, 2));
    await startMock();
    const a = await launch(); el = a.el; Ws = a.Ws;

    // ①② 媒体库 → B站档案抽屉出现「评论」页签 → 点开懒加载面板
    const r1 = await cdpEval(Ws, `(async () => {
      switchPage('lib');
      await loadLibrary(true);
      await new Promise(r => setTimeout(r, 900));
      const g = (libData.groups || []).find(x => (x.files || []).some(f => f.path.includes('BV1MOCKBV012')));
      if (!g) return { fail: 'libData 无目标组', dbgAll: JSON.stringify((libData.groups || []).map(x => ({ site: x.site, up: x.uploader, paths: (x.files || []).slice(0, 4).map(f => f.path) }))) };
      const f = (g.files || []).find(x => x.path.includes('BV1MOCKBV012'));
      if (!f) return { fail: '组内无目标文件', dbgAll: JSON.stringify(dbgAll) };
      openFileDrawer(g.key, f.path);
      await new Promise(r => setTimeout(r, 300));
      const tab = document.querySelector('[data-drawer-tab="comments"]');
      if (!tab) return { fail: '抽屉无「评论」页签' };
      setDrawerTab('comments');
      await new Promise(r => setTimeout(r, 200));
      const body = document.getElementById('rvDrawerCommentsBody');
      return {
        tabText: tab.textContent.trim(),
        hasFetchBtn: !!document.getElementById('dCmFetchBtn'),
        hasImgsChk: !!document.getElementById('dCmImgs'),
        panelVisible: !document.getElementById('rvDrawerComments').hidden,
        introOk: body && body.textContent.includes('还没抓取过'),
      };
    })()`, 45000);
    checks.push(['① 媒体库→B站档案抽屉出现「评论」页签且点开懒加载面板（抓取按钮/下载图片勾选/面板可见/空态文案）',
      r1 && !r1.fail && r1.hasFetchBtn && r1.hasImgsChk && r1.panelVisible && r1.introOk, JSON.stringify(r1).slice(0, 1200)]);

    // ③④ 抓取（勾选图片）→ 渲染 + 落盘 + 媒体库自动刷新入库
    const r2 = await cdpEval(Ws, `(async () => {
      const btn = document.getElementById('dCmFetchBtn');
      if (!btn) return { fail: '无抓取按钮' };
      btn.click();
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, 250));
        const t = document.getElementById('rvDrawerCommentsBody').textContent;
        if (t.includes('共 3 条') || t.includes('抓取失败')) break;
      }
      await new Promise(r => setTimeout(r, 600));   // loadLibrary(true) 异步刷新
      const body = document.getElementById('rvDrawerCommentsBody').textContent;
      const items = document.querySelectorAll('#rvDrawerCommentsBody .cm-item').length;
      const upBadges = document.querySelectorAll('#rvDrawerCommentsBody .cm-item .tag.ok').length;
      const imgs = document.querySelectorAll('#rvDrawerCommentsBody .cm-imgs img').length;
      const libHasImg = (libData.groups || []).some(g => (g.files || []).some(f => f.path.includes('comments-img')));
      return { bodyHasStats: body.includes('共 3 条') && body.includes('UP主回复 1 条') && body.includes('图片已存 2 张'), items, upBadges, imgs, libHasImg,
        hasSubReply: body.includes('UP 好人'), err: body.includes('抓取失败') ? body.slice(0, 200) : '',
        cmIds: Array.from(document.querySelectorAll('#rvDrawerCommentsBody .cm-item')).slice(0, 4).map(el => el.className + '|' + el.textContent.slice(0, 24)),
        dbgImg: await (async () => {
          const gg = (libData.groups || []).find(x => (x.files || []).some(f => f.path.includes('BV1MOCKBV012')));
          const ff = gg && (gg.files || []).find(f2 => f2.path.includes('BV1MOCKBV012') && f2.path.toLowerCase().endsWith('.mp4'));
          if (!ff) return { miss: 'file' };
          const res = (_drawerCm && _drawerCm.path === _drawerMeta.path && _drawerCm.res) ? _drawerCm.res : { imageFiles: [] };   // 复用按钮抓取结果，不再重复 fetch（否则 mock 计数翻倍）
          const fp0 = (res.imageFiles || [])[0] || '';
          const srcTest = await new Promise(done => { const im = new Image(); const t0 = setTimeout(() => done({ timeout: true, src: im.src }), 1500); im.onload = () => { clearTimeout(t0); done({ loaded: true, w: im.naturalWidth, src: im.src.slice(0, 120) }); }; im.onerror = () => { clearTimeout(t0); done({ loadErr: true, src: im.src.slice(0, 120) }); }; im.src = localImgUrl(fp0); });
          const dataTest = await new Promise(done => { const im = new Image(); const t0 = setTimeout(() => done('timeout'), 1000); im.onload = () => { clearTimeout(t0); done('loaded'); }; im.onerror = () => { clearTimeout(t0); done('err'); }; im.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'; });
          const rawTest = await new Promise(done => { const im = new Image(); const t0 = setTimeout(() => done('timeout'), 1000); im.onload = () => { clearTimeout(t0); done('loaded'); }; im.onerror = () => { clearTimeout(t0); done('err'); }; im.src = fp0; });
          return { ok: res.ok, n: (res.imageFiles || []).length, fileEncoded: srcTest, dataUrl: dataTest, fileRaw: rawTest,
            fetchTest: await (async () => { try { const fr = await fetch(localImgUrl(fp0)); return { status: fr.status, ct: fr.headers.get('content-type'), body: (await fr.text()).slice(0, 80) }; } catch (e) { return { fetchErr: String(e && e.message).slice(0, 80) }; } })() };
        })() };
    })()`, 60000);
    checks.push(['③④ 抓取成功：评论/楼中楼渲染（4 条 cm-item）、UP主徽标、统计「共 3 条/UP主回复 1 条/图片已存 2 张」、2 张缩略图 <img>、媒体库刷新后 comments-img 入库',
      r2 && !r2.fail && r2.bodyHasStats && r2.items === 4 && r2.upBadges === 1 && r2.imgs === 2 && r2.libHasImg && r2.hasSubReply, JSON.stringify({ ...r2 }).slice(0, 900)]);
    const mdOk = fs.existsSync(ARCHIVE);
    const mdTxt = mdOk ? fs.readFileSync(ARCHIVE, 'utf8') : '';
    const imgOk = fs.existsSync(IMG_DIR);
    checks.push(['③b 落盘核验：.comments.md 存在且含 UP主 标记/统计/相对图片链接；comments-img/ 内 2 张图片',
      mdOk && mdTxt.includes('**UP本尊**（UP主）') && mdTxt.includes('评论 3 条（其中 UP主回复 1 条）') && mdTxt.includes('· 图片 2 张') && mdTxt.includes('comments-img/mock 视频 [BV1MOCKBV012]/01_1.jpg') && imgOk && fs.readdirSync(IMG_DIR).length === 2,
      JSON.stringify({ mdOk, head: mdTxt.slice(0, 260), footer: mdTxt.slice(-260), imgs: imgOk ? fs.readdirSync(IMG_DIR) : null })]);

    // ⑤ 只看UP主回复
    const r3 = await cdpEval(Ws, `(async () => {
      drawerCommentsOnlyUp(true);
      await new Promise(r => setTimeout(r, 150));
      const topItems = document.querySelectorAll('#rvDrawerCommentsBody .cm-item:not(.cm-reply)').length;
      const allItems = document.querySelectorAll('#rvDrawerCommentsBody .cm-item').length;
      const first = document.querySelector('#rvDrawerCommentsBody .cm-item');
      drawerCommentsOnlyUp(false);
      return { topItems, allItems, isUpFirst: first && first.textContent.includes('UP主') };
    })()`);
    checks.push(['⑤ 只看UP主回复：顶层仅 UP 主一条（嵌套楼中楼随根渲染）', r3 && r3.topItems === 1 && r3.isUpFirst, JSON.stringify(r3).slice(0, 200)]);

    // ⑥ YouTube：抽屉页签 + 抓取（不下载图片路径）
    const r4 = await cdpEval(Ws, `(async () => {
      closeLibDrawer();
      await new Promise(r => setTimeout(r, 200));
      const g = (libData.groups || []).find(x => (x.files || []).some(f => f.path.includes('dQw4w9WgXcQ')));
      if (!g) return { fail: '无 youtube 组' };
      const f = (g.files || []).find(x => x.path.includes('[dQw4w9WgXcQ]'));
      if (!f) return { fail: '无 youtube 目标文件' };
      openFileDrawer(g.key, f.path);
      await new Promise(r => setTimeout(r, 300));
      const hasTab = !!document.querySelector('[data-drawer-tab="comments"]');
      const res = await window.keepsake.commentsFetch(f.path, { downloadImages: true });
      await new Promise(r => setTimeout(r, 200));
      return { hasTab, ok: res.ok, commentCount: res.commentCount, upCount: res.upCount, imageCount: res.imageCount,
        aliceUp: res.ok && (res.comments[0].isUp === true) && res.comments[0].author === 'alice',
        archiveWritten: res.ok && !!res.archivePath };
    })()`, 45000);
    checks.push(['⑥ YouTube 抽屉页签 + 抓取：2 条评论、alice creator 标 UP、不下载图片（imageCount=0）、归档落盘',
      r4 && !r4.fail && r4.hasTab && r4.ok && r4.commentCount === 2 && r4.upCount === 1 && r4.imageCount === 0 && r4.aliceUp && r4.archiveWritten, JSON.stringify(r4).slice(0, 300)]);
    checks.push(['⑥b YouTube 归档 md 落盘且含 creator 标记', fs.existsSync(YT_ARCHIVE) && fs.readFileSync(YT_ARCHIVE, 'utf8').includes('**alice**（UP主）'), 'yt md on disk']);

    // ⑦ 负例：无 ID 文件 / outDir 外路径
    const r5 = await cdpEval(Ws, `(async () => {
      const g = (libData.groups || []).find(x => (x.files || []).some(f => f.path.includes('没有ID命名')));
      const noId = g ? (g.files || []).find(f => f.path.includes('没有ID命名')).path : null;
      const outside = ${JSON.stringify(path.join(UD, 'settings.json'))};
      const a = noId ? await window.keepsake.commentsFetch(noId, {}) : { ok: false, reason: 'noId 文件不在媒体库组' };
      const b = await window.keepsake.commentsFetch(outside, {});
      return { a: { ok: a.ok, reason: a.reason }, b: { ok: b.ok, reason: b.reason } };
    })()`, 30000);
    checks.push(['⑦ 负例：无 ID 文件给出「未包含 BV 号」明确原因；outDir 外路径被安全闸拦截',
      r5 && !r5.a.ok && /BV/.test(r5.a.reason) && !r5.b.ok && /媒体库/.test(r5.b.reason), JSON.stringify(r5).slice(0, 300)]);

    // ⑧ 全程 0 JS 异常
    const errs = await cdpEval(Ws, 'window.__errs');
    checks.push(['⑧ 全程 0 JS 异常', Array.isArray(errs) && errs.length === 0, JSON.stringify(errs).slice(0, 300)]);

    // mock 请求核验：分页两次、图片带 Referer（httpReq 由 mock 记录 headers 更难，改为核验 URL 序列）
    console.log('DBG mockReqs:', JSON.stringify(mockReqs.slice(0, 20)));
    const replyCalls = mockReqs.filter(u => u.includes('/x/v2/reply/main')).length;
    const imgCalls = mockReqs.filter(u => u.startsWith('/img/')).length;
    checks.push(['⑧b mock 侧核验：reply/main 分页 2 次、图片请求 2 次', replyCalls === 2 && imgCalls === 2, 'replyCalls=' + replyCalls + ' imgCalls=' + imgCalls]);

    // ⑪ 遗留修复核验：ksimg Range 206 分段 + 全量 200 accept-ranges + 匿名抓取提示
    const r11 = await cdpEval(Ws, `(async () => {
      const out = {};
      // 用媒体库索引里的 comments-img 绝对路径测 Range（不依赖抽屉状态，YouTube 抓取后仍稳定）
      const imgF = (libData.groups || []).flatMap(g => g.files || []).find(f => f.path.includes('comments-img') && f.path.endsWith('.jpg'));
      const fp = (imgF && imgF.path) || '';
      try {
        const fr = await fetch(localImgUrl(fp), { headers: { Range: 'bytes=0-9' } });
        out.rangeStatus = fr.status;
        out.contentRange = fr.headers.get('content-range');
        out.len = Number(fr.headers.get('content-length'));
        out.bytes = (await fr.arrayBuffer()).byteLength;
      } catch (e) { out.rangeErr = String(e && e.message).slice(0, 80); }
      try {
        const fr2 = await fetch(localImgUrl(fp));
        out.fullStatus = fr2.status;
        out.acceptRanges = fr2.headers.get('accept-ranges');
      } catch (e) { out.fullErr = String(e && e.message).slice(0, 80); }
      // 匿名抓取提示：重新打开 B站 抽屉并抓取（当前抽屉停在 YouTube 结果，anon 无提示属预期）
      const gg = (libData.groups || []).find(x => (x.files || []).some(f => f.path.includes('BV1MOCKBV012')));
      const ff = gg && (gg.files || []).find(f2 => f2.path.includes('BV1MOCKBV012') && f2.path.toLowerCase().endsWith('.mp4'));
      if (!ff) { out.miss = 'file'; return out; }
      openFileDrawer(gg.key, ff.path);
      await new Promise(r => setTimeout(r, 300));
      setDrawerTab('comments');
      const btn = document.getElementById('dCmFetchBtn');
      if (btn) { btn.click(); for (let i = 0; i < 60; i++) { await new Promise(r => setTimeout(r, 250)); if (document.getElementById('rvDrawerCommentsBody').textContent.includes('共 ')) break; } await new Promise(r => setTimeout(r, 600)); }
      out.anonHint = document.getElementById('rvDrawerCommentsBody').textContent.includes('匿名抓取');
      return out;
    })()`, 60000);
    checks.push(['⑪ 遗留修复：ksimg Range 分段 206/content-range、全量 200 带 accept-ranges、匿名抓取 UI 提示',
      r11 && r11.rangeStatus === 206 && /^bytes 0-9\//.test(r11.contentRange || '') && r11.len === 10 && r11.bytes === 10
      && r11.fullStatus === 200 && r11.acceptRanges === 'bytes' && r11.anonHint === true,
      JSON.stringify(r11).slice(0, 400)]);

  } catch (e) {
    checks.push(['FATAL', false, String((e && e.stack) || e).slice(0, 500)]);
  } finally {
    if (el) { try { el.kill(); } catch (e) {} }
    if (mockSrv) { try { mockSrv.close(); } catch (e) {} }
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
  }
  let nFail = 0;
  for (const [name, ok, detail] of checks) { console.log((ok ? 'PASS' : 'FAIL') + ' | ' + name + (ok ? '' : ' :: ' + detail)); if (!ok) nFail++; }
  console.log(nFail === 0 ? `\nPASS | verify_v09_comments_realwin ${checks.length}/${checks.length}` : `\nFAIL | ${nFail}/${checks.length}`);
  process.exitCode = nFail === 0 ? 0 : 1;
})();
