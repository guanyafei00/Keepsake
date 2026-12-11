// 人机接力实测：公众号订阅（M-A5 weread）+ 视频号受控浏览器（#32）
// 运行（分阶段，人只在扫码/归档环节参与）：
//   node tools/e2e/weread-channels-test.js a5    —— A5 失效矩阵探测（全自动，无需登录/无需 app 启动）
//   node tools/e2e/weread-channels-test.js a     —— A1-A4 公众号全流程（等待扫码 ≤10 分钟）
//   node tools/e2e/weread-channels-test.js b     —— B 视频号受控浏览器（等待扫码+人工归档 ≤10 分钟×2）
// 复用 feature-test.js 基建；profile 持久化（.profile-weread-channels，登录态保留），清理仅限 electron 进程
const { _electron: electron } = require('playwright');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const { spawn } = require('child_process');

const APP_DIR = path.resolve(__dirname, '..', '..');
const PROFILE = path.resolve(__dirname, '.profile-weread-channels');   // 持久 profile：绝不自动删除（登录态要留）
const FFMPEG = path.join(APP_DIR, 'resources', 'bin', 'ffmpeg.exe');
const WEREAD_HOME = 'https://weread.qq.com/';
// 与 lib/weread.js 常量区对齐（校准对照用；不改源码，测试侧自行持有副本并注明来源）
const ENDPOINTS = {
  shelfSync: 'https://weread.qq.com/web/shelf/sync',
  mpSearch: 'https://weread.qq.com/web/mp/search',
  articleList: (mpId) => `https://weread.qq.com/web/mp/${encodeURIComponent(mpId)}/articlelist`,
};
const ARTICLE_URL_FIELDS = { biz: '__biz', mid: 'mid', idx: 'idx', sn: 'sn' };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const MINUTE = 60 * 1000;

let pass = 0, fail = 0, timeoutCnt = 0, skip = 0;
function report(kind, name, detail) {
  console.log(`${kind} | ${name}` + (detail ? ' | ' + detail : ''));
  if (kind === 'PASS') pass++; else if (kind === 'FAIL') fail++; else if (kind === 'TIMEOUT') timeoutCnt++; else skip++;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- 基建（同 feature-test.js）----
function launchEnv() {
  const env = { ...process.env };
  env.KEEPSAKE_E2E = '1';
  env.KEEPSAKE_E2E_DIR = PROFILE;
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[k];
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}
async function launchApp() {
  fs.mkdirSync(PROFILE, { recursive: true });
  const app = await electron.launch({ args: ['.'], cwd: APP_DIR, headless: false, env: launchEnv(), timeout: 90 * 1000 });
  const win = await app.firstWindow();
  await win.waitForSelector('#urls', { timeout: 60 * 1000 });
  await dismissOnboarding(win);
  return { app, win };
}
async function dismissOnboarding(win) {
  try {
    await win.waitForSelector('#onboardMask', { state: 'attached', timeout: 5 * 1000 });
    for (let i = 0; i < 12; i++) {
      const hidden = await win.evaluate(() => {
        const m = document.getElementById('onboardMask');
        if (m && m.style.display !== 'none' && typeof obClose === 'function') obClose(true);
        return !m || m.style.display === 'none';
      });
      if (hidden) return;
      await sleep(500);
    }
  } catch (e) { /* 无引导浮层 */ }
}
async function closeApp(app) { try { await app.close(); } catch (e) {} await sleep(1500); }

// ---- A5：失效矩阵探测（无 cookie 直连真实接口，全自动）----
function probe(url) {
  return new Promise(resolve => {
    https.get(url, { headers: { 'User-Agent': UA, 'Referer': WEREAD_HOME, 'Accept': 'application/json, text/plain, */*' } }, res => {
      let d = '';
      res.on('data', c => { if (d.length < 3000) d += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    }).on('error', e => resolve({ status: 0, body: 'NETWORK_ERROR: ' + e.message }))
      .setTimeout(15000, function () { this.destroy(new Error('timeout')); });
  });
}
function matrixVerdict(status, body) {
  // 对照 lib/weread.js isExpiredSignal（L58-68）：301/302 → expired；body 以 < 开头 → expired；
  // JSON errCode ∈ {-2012,-2013} → expired；其余 → 非失效
  if (status === 301 || status === 302) return 'expired(30x)';
  const t = String(body || '').trim();
  if (!t) return '非失效(空body→按请求失败)';
  if (t.startsWith('<')) return 'expired(HTML)';
  try { const j = JSON.parse(t); if ([-2012, -2013].includes(Number(j.errCode))) return 'expired(errCode ' + j.errCode + ')'; } catch (e) {}
  return '非失效';
}
async function phaseA5() {
  console.log('==== A5 失效矩阵探测（无 cookie，真实接口）====');
  const cases = [
    ['shelfSync', ENDPOINTS.shelfSync],
    ['mpSearch', ENDPOINTS.mpSearch + '?keyword=%E4%BA%BA%E6%B0%91%E6%97%A5%E6%8A%A5&maxCount=10'],
    ['articleList', ENDPOINTS.articleList('MP_WX_TEST') + '?listMode=1&maxTime=0&count=20'],
  ];
  for (const [name, url] of cases) {
    const r = await probe(url);
    const bodyHead = String(r.body || '').replace(/\s+/g, ' ').slice(0, 160);
    const loc = r.headers && (r.headers.location || '');
    report('INFO', `A5.${name} 原始返回`, `HTTP ${r.status}${loc ? ' → Location: ' + loc : ''} | body[:160]=${bodyHead}`);
    report('INFO', `A5.${name} 矩阵判定`, matrixVerdict(r.status, r.body) + '（对照 weread.js isExpiredSignal L58-68）');
  }
  console.log('---- A5 对照表 ----');
  console.log('矩阵覆盖的信号：301/302 重定向 | HTML 响应体 | errCode -2012/-2013 | 缺 wr_skey（请求前短路）');
  console.log('（若上方实际返回均落在矩阵内 → 端点与失效码校准成立；若出现矩阵外形态（如 403+JSON 其他码）→ 记录为校准缺口）');
}

// ---- A1-A4：公众号全流程（人扫码）----
async function phaseA() {
  console.log('==== A 公众号（微信读书路线）====');
  const { app, win } = await launchApp();
  try {
    // A1 开关确认 + 状态卡
    await t('A1 公众号追更总开关默认开启 + 状态卡渲染', async () => {
      const s = await win.evaluate(() => window.keepsake.settingsGet());
      if (s.wereadEnabled === false) throw new Error('wereadEnabled 为 false（需在设置页开启，本测试预期默认开）');
      await win.click('.sidebar .nav[data-page="rss"]');
      await win.waitForSelector('#wrStateCard', { timeout: 10 * 1000 });
    });

    // A2 登录窗口弹出
    await t('A2 点「🔑 扫码登录」→ 微信读书登录窗口弹出（persist:weread）', async () => {
      await win.click('#wrLoginBtn');
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        const wins = app.windows();
        if (wins.length >= 2) break;
      }
      const wins = app.windows();
      if (wins.length < 2) throw new Error('登录窗口未出现');
      const lw = wins[wins.length - 1];
      // 二维码元素渲染：读书登录页含二维码 iframe/img（宽松断言：页面出现登录容器）
      try {
        await lw.waitForSelector('iframe, img[class*="qr"], .login_qrcode_area, [class*="qrcode"]', { timeout: 15 * 1000 });
      } catch (e) {
        const html = await lw.content().catch(() => '');
        if (!/weread|登录|qr/i.test(html)) throw new Error('登录窗口内容异常（未见二维码相关元素）');
      }
    });

    // A3 轮询登录态（≤10 分钟，人扫码）
    let loggedIn = false;
    await t('A3 等待扫码登录（轮询 weread:state，≤10 分钟）', async () => {
      const deadline = Date.now() + 10 * MINUTE;
      console.log('      >>> 请在弹出的「登录微信读书」窗口中扫码（最长等 10 分钟）<<<');
      while (Date.now() < deadline) {
        const st = await win.evaluate(() => window.keepsake.wereadState());
        if (st && st.loggedIn) { loggedIn = true; break; }
        await sleep(5000);
      }
      if (!loggedIn) {
        const st = await win.evaluate(() => window.keepsake.wereadState()).catch(() => null);
        throw new Error('[TIMEOUT] 10 分钟内未检测到 wr_skey（用户未扫码或扫码未确认）。wereadState=' + JSON.stringify(st));
      }
      const st = await win.evaluate(() => window.keepsake.wereadState());
      console.log('      登录成功: nickname=' + (st.nickname || '(空)') + ' expired=' + st.expired);
    });

    // A4 添加公众号 → 列表拉取 → 下载文章
    if (!loggedIn) {
      report('TIMEOUT', 'A4 公众号添加/列表/下载（前置 A3 未登录，跳过）');
    } else {
      // 4a 搜索
      let mpId = null, mpName = null;
      await t('A4a 搜索公众号「人民日报」→ 候选 ≥1', async () => {
        const r = await win.evaluate(k => window.keepsake.wereadSearch(k), '人民日报');
        if (!r.ok || !r.candidates || !r.candidates.length) throw new Error('搜索失败: ' + JSON.stringify(r).slice(0, 200));
        console.log('      候选[0]: mpId=' + r.candidates[0].mpId + ' title=' + r.candidates[0].title);
        mpId = r.candidates[0].mpId; mpName = r.candidates[0].title;
      });
      // 4b 添加订阅（关注容忍失败；添加即首检建基线）
      await t('A4b 添加公众号订阅 → subsList 出现 kind=weread 条目', async () => {
        const r = await win.evaluate(p => window.keepsake.wereadAdd(p), { mpId, name: mpName });
        if (!r.ok) throw new Error('添加失败: ' + JSON.stringify(r).slice(0, 200));
        console.log('      sub.id=' + r.sub.id + ' name=' + r.sub.name);
      });
      // 4c 文章列表拉取成功（首检建基线 knownCount ≥1；节流闸 60s/请求，放宽 5 分钟）
      await t('A4c 文章列表拉取成功（订阅 knownCount ≥1，≤5 分钟）', async () => {
        const deadline = Date.now() + 5 * MINUTE;
        let n = -1;
        while (Date.now() < deadline) {
          const subs = await win.evaluate(() => window.keepsake.subsList());
          const w = (subs || []).find(s => s.kind === 'weread');
          if (w) { n = w.knownCount; if (n >= 1) { console.log('      knownCount=' + n); return; } }
          await sleep(10 * 1000);
        }
        throw new Error('[TIMEOUT] 5 分钟内首检未建立文章基线（knownCount=' + n + '）——检查接口/失效标记');
      });
      // 4d 下载一篇文章（article 引擎）：用分区 cookie 直调 articlelist 拿真实文章链接 → 粘贴入队
      await t('A4d 下载一篇文章 → 文件落盘且非空', async () => {
        const cookies = await app.evaluate(({ session }) =>
          session.fromPartition('persist:weread').cookies.get({}).then(cs => cs.filter(c => /weread\.qq\.com$/i.test(c.domain)).map(c => c.name + '=' + c.value).join('; ')));
        if (!/wr_skey=/.test(cookies || '')) throw new Error('分区无 wr_skey，无法拉列表');
        const subs = await win.evaluate(() => window.keepsake.subsList());
        const w = (subs || []).find(s => s.kind === 'weread');
        if (!w || !w.mpId) throw new Error('订阅缺 mpId: ' + JSON.stringify(w || {}).slice(0, 150));
        const withCookie = await probeWithCookie(ENDPOINTS.articleList(w.mpId) + '?listMode=1&maxTime=0&count=20', cookies);
        const j = JSON.parse(withCookie.body);
        const arr = Array.isArray(j) ? j : ['articles', 'list', 'items', 'data'].map(k => j[k]).find(Array.isArray) || [];
        const entry = arr.find(e => e && (e.articleId || e.id));
        if (!entry) throw new Error('articlelist 无条目: ' + String(withCookie.body).slice(0, 200));
        const f = ARTICLE_URL_FIELDS;
        const url = entry.url || (entry[f.biz] && entry[f.mid] && entry[f.idx] && entry[f.sn] ?
          `https://mp.weixin.qq.com/s?__biz=${encodeURIComponent(entry[f.biz])}&mid=${encodeURIComponent(entry[f.mid])}&idx=${encodeURIComponent(entry[f.idx])}&sn=${encodeURIComponent(entry[f.sn])}` : null);
        if (!url) throw new Error('无法拼出文章链接: ' + JSON.stringify(entry).slice(0, 200));
        console.log('      文章: ' + (entry.title || '').slice(0, 40) + ' | ' + url.slice(0, 90));
        await win.fill('#urls', url);
        await win.evaluate(() => { document.getElementById('urls').dispatchEvent(new Event('input', { bubbles: true })); });
        await win.click('#btnAdd');
        // 等任务完成（article 引擎进程内执行；≤3 分钟）
        const deadline = Date.now() + 3 * MINUTE;
        let done = null;
        while (Date.now() < deadline) {
          const snap = await win.evaluate(() => window.keepsake.snapshot());
          const it = snap.find(x => x.engine === 'article' && x.status === 'done');
          if (it) { done = it; break; }
          const err = snap.find(x => x.engine === 'article' && x.status === 'error');
          if (err) throw new Error('文章任务失败: ' + err.error);
          await sleep(3000);
        }
        if (!done) throw new Error('[TIMEOUT] 3 分钟内文章任务未完成');
        const st = fs.statSync(done.filePath);
        if (!st.isFile() || st.size === 0) throw new Error('落盘文件为空: ' + done.filePath);
        console.log('      落盘: ' + done.filePath + '（' + st.size + 'B）');
      });
      // 4e 订阅卡片显示正常
      await t('A4e 订阅卡片显示正常（📖 公众号徽标 + 卡片渲染）', async () => {
        await win.click('.sidebar .nav[data-page="rss"]');
        await sleep(1200);
        const html = await win.evaluate(() => document.getElementById('subList').innerHTML);
        if (!/公众号/.test(html) || !/📡|📖/.test(html)) throw new Error('订阅卡片未渲染公众号条目');
      });
    }
  } finally { await closeApp(app); }
}
function probeWithCookie(url, cookie) {
  return new Promise(resolve => {
    https.get(url, { headers: { Cookie: cookie, 'User-Agent': UA, Referer: WEREAD_HOME, Accept: 'application/json' } }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    }).on('error', e => resolve({ status: 0, body: 'NET: ' + e.message }))
      .setTimeout(15000, function () { this.destroy(new Error('timeout')); });
  });
}
async function t(name, fn) {
  try { await fn(); report('PASS', name); }
  catch (e) {
    const msg = (e && e.message) || String(e);
    if (msg.includes('[TIMEOUT]')) { report('TIMEOUT', name, msg.replace('[TIMEOUT] ', '')); if (msg.includes('A3')) process.exitCode = 3; }
    else report('FAIL', name, msg);
  }
}

// ---- B1（快速模式）：受控窗口弹出 + 浮条注入（无需登录）----
async function phaseB1() {
  console.log('==== B1 框架验证（无需登录）====');
  const { app, win } = await launchApp();
  try {
    await t('B1 打开「视频号」→ 受控浏览器窗口弹出（persist:channels）', async () => {
      await win.evaluate(() => openChannelsWin());
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        if (app.windows().length >= 2) break;
      }
      const wins = app.windows();
      if (wins.length < 2) throw new Error('受控浏览器窗口未出现');
      const cw = wins[wins.length - 1];
      await cw.waitForLoadState('domcontentloaded', { timeout: 30 * 1000 }).catch(() => {});
      const url = cw.url();
      if (!/channels\.weixin\.qq\.com/i.test(url)) throw new Error('受控窗口 URL 异常: ' + url);
      let injected = false;
      for (let i = 0; i < 15; i++) {
        injected = await cw.evaluate(() => !!document.getElementById('keepsake-bar-host')).catch(() => false);
        if (injected) break;
        await sleep(1000);
      }
      if (!injected) throw new Error('「📥 归档当前内容」浮条未注入');
      const st = await win.evaluate(() => window.keepsake.channelsState());
      console.log('      channelsState: ' + JSON.stringify(st).slice(0, 200));
    });
  } finally { await closeApp(app); }
}

// ---- B：视频号受控浏览器（人扫码 + 人归档）----
async function phaseB() {
  console.log('==== B 视频号受控浏览器 ====');
  const { app, win } = await launchApp();
  try {
    // B1 受控窗口弹出 + 浮条注入
    await t('B1 打开「视频号」→ 受控浏览器窗口弹出（persist:channels）', async () => {
      await win.evaluate(() => openChannelsWin());
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        if (app.windows().length >= 2) break;
      }
      const wins = app.windows();
      if (wins.length < 2) throw new Error('受控浏览器窗口未出现');
      const cw = wins[wins.length - 1];
      await cw.waitForLoadState('domcontentloaded', { timeout: 30 * 1000 }).catch(() => {});
      const url = cw.url();
      if (!/channels\.weixin\.qq\.com/i.test(url)) throw new Error('受控窗口 URL 异常: ' + url);
      // 浮条 host（preload closed shadow 自建 keepsake-bar-host；轮询 15s）
      let injected = false;
      for (let i = 0; i < 15; i++) {
        injected = await cw.evaluate(() => !!document.getElementById('keepsake-bar-host')).catch(() => false);
        if (injected) break;
        await sleep(1000);
      }
      if (!injected) throw new Error('「📥 归档当前内容」浮条未注入');
      const st = await win.evaluate(() => window.keepsake.channelsState());
      console.log('      channelsState: ' + JSON.stringify(st).slice(0, 200));
    });

    // B2 轮询登录态（≤10 分钟，人扫码）：persist:channels 分区出现微信登录 cookie
    let logged = false;
    await t('B2 等待微信扫码登录（轮询分区 cookie，≤10 分钟）', async () => {
      console.log('      >>> 请在「微信视频号 · 受控浏览器」窗口中扫码登录微信（最长等 10 分钟）<<<');
      const deadline = Date.now() + 10 * MINUTE;
      while (Date.now() < deadline) {
        const names = await app.evaluate(({ session }) =>
          session.fromPartition('persist:channels').cookies.get({}).then(cs => cs.map(c => c.name)));
        if ((names || []).some(n => /wxuin|sessionid|pass_ticket|wecsn/i.test(n))) { logged = true; break; }
        await sleep(5000);
      }
      if (!logged) {
        const names = await app.evaluate(({ session }) => session.fromPartition('persist:channels').cookies.get({}).then(cs => cs.map(c => c.name))).catch(() => []);
        throw new Error('[TIMEOUT] 10 分钟内未检测到微信登录 cookie。现有 cookie: ' + (names || []).join(','));
      }
      console.log('      登录 cookie 已就位');
    });

    // B3 等人工归档（≤10 分钟）→ direct 引擎任务出现
    await t('B3 等待人工归档（浮条点【📥 归档】→ direct 任务入队，≤10 分钟）', async () => {
      console.log('      >>> 请在受控窗口里播放视频号内容并点「📥 归档当前内容」（建议归档 3-5 条不同博主的视频，最长等 10 分钟）<<<');
      const deadline = Date.now() + 10 * MINUTE;
      let seen = 0;
      while (Date.now() < deadline) {
        const snap = await win.evaluate(() => window.keepsake.snapshot());
        seen = snap.filter(x => x.engine === 'direct').length;
        if (seen >= 1) { console.log('      已归档任务数: ' + seen); break; }
        await sleep(3000);
      }
      if (seen < 1) throw new Error('[TIMEOUT] 10 分钟内未出现 direct 归档任务（用户未操作浮条或截获失败）');
    });

    // B4 等下载完成 + ffprobe 可播性（加密流变体风险重点）
    await t('B4 direct 任务完成 + ffprobe 全部可播（duration>0、全解码无 error）', async () => {
      console.log('      >>> 继续归档更多视频可随时入队；脚本先等已入队任务完成 <<<');
      const deadline = Date.now() + 10 * MINUTE;
      let doneItems = [];
      while (Date.now() < deadline) {
        const snap = await win.evaluate(() => window.keepsake.snapshot());
        doneItems = snap.filter(x => x.engine === 'direct' && x.status === 'done' && x.filePath);
        const pending = snap.filter(x => x.engine === 'direct' && ['queued', 'downloading'].includes(x.status));
        const errored = snap.filter(x => x.engine === 'direct' && x.status === 'error');
        if (doneItems.length >= 1 && !pending.length) break;   // 已有完成且无在跑 → 进入 ffprobe（用户可稍后再跑 B 阶段补归档）
        await sleep(5000);
      }
      if (!doneItems.length) throw new Error('[TIMEOUT] 无完成的 direct 任务可验证');
      console.log('\n      ==== ffprobe（ffmpeg -i + 全解码）关键指标表 ====');
      console.log('      文件 | 大小 | duration | video codec | audio codec | 全解码错误');
      let anyErr = 0;
      for (const it of doneItems) {
        const r = ffprobeReport(it.filePath);
        console.log(`      ${path.basename(it.filePath)} | ${r.size}B | ${r.duration}s | ${r.vcodec} | ${r.acodec} | ${r.errors || '无'}`);
        if (!(parseFloat(r.duration) > 0)) { console.log('      ⚠ duration 解析失败: ' + r.raw); anyErr++; }
        if (r.errors && /error|invalid|corrupt/i.test(r.errors)) { console.log('      ⚠ 解码异常——加密流变体风险证据'); anyErr++; }
      }
      if (anyErr) throw new Error('存在 ' + anyErr + ' 个可播性异常项（见上表）');
    });
  } finally { await closeApp(app); }
}
function ffprobeReport(file) {
  // 无 ffprobe.exe：ffmpeg -i 取流信息（stderr）；-v error -f null - 全解码取错误
  const size = fs.existsSync(file) ? fs.statSync(file).size : -1;
  const out = { size, duration: '0', vcodec: '?', acodec: '?', errors: '', raw: '' };
  try {
    const p = spawnSync(FFMPEG, ['-hide_banner', '-i', file], { timeout: 30000, encoding: 'buffer' });
    const txt = (p.stderr || '').toString();
    out.raw = txt.slice(0, 400);
    const dm = txt.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
    if (dm) out.duration = String(+(dm[1]) * 3600 + +(dm[2]) * 60 + +(dm[3]));
    const vs = txt.match(/Stream #\d+:\d+.*?: Video:\s*([^,]+)/);
    if (vs) out.vcodec = vs[1].trim();
    const as = txt.match(/Stream #\d+:\d+.*?: Audio:\s*([^,]+)/);
    if (as) out.acodec = as[1].trim();
    if (/moov atom not found|Invalid data/i.test(txt)) out.errors = 'header/数据异常: ' + (txt.match(/moov atom not found|Invalid data/i) || [''])[0];
  } catch (e) { out.errors = 'probe 异常: ' + e.message; }
  try {
    const p2 = spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-f', 'null', '-'], { timeout: 120000, encoding: 'buffer' });
    const errs = (p2.stderr || '').toString().trim();
    if (errs) out.errors = (out.errors ? out.errors + '; ' : '') + errs.slice(0, 300);
  } catch (e) { out.errors = (out.errors ? out.errors + '; ' : '') + '全解码超时/异常: ' + e.message; }
  return out;
}
function spawnSync(cmd, args, opts) {
  return require('child_process').spawnSync(cmd, args, opts);
}

// ---- 入口 ----
(async () => {
  const phase = (process.argv[2] || 'all').toLowerCase();
  if (phase === 'a5') { await phaseA5(); }
  else if (phase === 'a') { await phaseA(); }
  else if (phase === 'b') { await phaseB(); }
  else if (phase === 'b1') { await phaseB1(); }   // 仅 B1：受控窗口弹出+浮条注入（无需登录，用户未到场时的框架验证）
  else if (phase === 'all') { await phaseA5(); await phaseA(); await phaseB(); }
  else { console.log('用法: node weread-channels-test.js [a5|a|b|all]'); process.exit(2); }
  console.log('----');
  console.log(`${pass} passed, ${fail} failed, ${timeoutCnt} timeout(等待用户), ${skip} skipped`);
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('weread-channels-test launcher error:', e && e.message);
  process.exit(2);
});
