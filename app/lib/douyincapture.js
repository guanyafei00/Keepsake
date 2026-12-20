// 抖音捕获引擎（功能⑦ P2，2026-11-29）
// 机制（clean-room，行为语义参考 Captae douyin.rs 的公开表现）：
//   1. 隐形窗加载桌面页 douyin.com/video/<id>（preload 注入 fetch/XHR 钩子，dyhook.js）
//   2. 页面自身 JS 发出带 a_bogus 签名的 /aweme/v1/web/aweme/detail/ 请求 → 钩子截获响应原文
//   3. judge：usable（aweme_detail 对象 / 明示已删）→ Take；Argus 拦截壳 → 计数 ≥2 本页止损；
//      超时/无果 → 整页重开，最多 3 次（重开间隙 1.2s，订阅批量场景靠上层错峰闸兜底）
//   4. 全败 resolve null → 上层回落 directprobe 截流通道
// detailToInfo 是纯函数（detail JSON → yt-dlp info JSON），可离线单测。

const path = require('path');
const fs = require('fs');
const dy = require('./douyin');
const crypto = require('crypto');
const { guardRemoteWindow } = require('./session_guard');   // P1-1 权限全拒 + 第二批导航/下载中央闸
const { normalizeMediaUrl, guardedMediaGet } = require('./netguard');   // 第二批 SSRF：info-JSON 直链/短链过闸

const HOSTS = ['douyin.com', 'iesdouyin.com', 'snssdk.com'];
function isAllowedUrl(url) {
  try { const u = new URL(String(url)); return u.protocol === 'https:' && HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h)); } catch (e) { return false; }
}
const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ATTEMPTS = 3;          // 整页重开上限（Captae 同款）
const BLOCKED_ENOUGH = 2;    // 本页被拦计数止损线
const POLL_MS = 700;         // 钩子结果轮询间隔
const PAGE_TIMEOUT = 15000;  // 单页等待上限

// ---- 拦截率统计（问题④）：每次 probe 终局追加一行 JSONL，静默失败不影响主流程 ----
// 分析：读 <statsDir>/douyin-stats.jsonl 按 outcome 分组算比例（ok/captcha/blocked/timeout/badformat/skip）
function recordStats(statsDir, entry) {
  if (!statsDir) return;
  try {
    fs.mkdirSync(statsDir, { recursive: true });
    fs.appendFileSync(path.join(statsDir, 'douyin-stats.jsonl'), JSON.stringify(entry) + '\n', 'utf-8');
  } catch (e) { /* 统计绝不干扰下载 */ }
}

// ---- 短链跟跳（纯 Node，无 electron）：返回落地的最终 URL ----
// 第二批 SSRF：短链只跟 https 抖音域，且连接走 guardedMediaGet（DNS 公网+钉 IP），
// 域名被重绑定到内网时连接前拒。
function followShortUrl(url, opts = {}) {
  return new Promise(resolve => {
    (async () => {
      if (!isAllowedUrl(url)) return resolve(null);
      let req;
      try {
        req = await guardedMediaGet(url, { headers: { 'User-Agent': UA_DESKTOP }, lookupImpl: opts.lookupImpl, getImpl: opts.getImpl }, res => {
          res.resume();
          if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
            const loc = res.headers.location;
            let next = null;
            try { next = loc ? new URL(loc, url).toString() : url; } catch (e) {}
            resolve(next && isAllowedUrl(next) ? next : null);
          } else if (res.statusCode === 200) {
            resolve(url);   // 无跳转（少见，短链直接渲染）——原样返回
          } else {
            resolve(null);
          }
        });
      } catch (e) { return resolve(null); }
      req.on('error', () => resolve(null));
      if (req.setTimeout) req.setTimeout(12000, () => { try { req.destroy(); } catch (e) {} resolve(null); });
    })();
  });
}

// hook 记录验真（第二批）：tag = sha256(nonce + url + body)，nonce 只在主进程与
// preload 闭包；页面伪造/篡改的记录 tag 对不上，一律忽略。
function verifyHookItem(it, nonce) {
  if (!it || !nonce || typeof it.tag !== 'string' || !it.tag) return false;
  const expect = crypto.createHash('sha256')
    .update(String(nonce) + '\n' + String(it.url || '') + '\n' + String(it.body || ''), 'utf8').digest('hex');
  const a = Buffer.from(expect), b = Buffer.from(it.tag);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- 捕获一个视频的详情 ----
function probe(url, { electron, note, statsDir } = {}) {
  // P3 修复（2026-12-19）：原 `new Promise(async resolve => {...})` 的 async executor
  // 在 await 后抛错时外层 Promise 永不 settle（任务卡死）→ 改为显式 IIFE + catch 兜底。
  return new Promise(resolve => {
   (async () => {
    const { BrowserWindow } = electron;
    // 解析 id：直接取 → 短链跟跳再取
    let id = dy.videoId(url);
    if (!id && dy.isShortUrl(url)) {
      const landed = await followShortUrl(url);
      if (landed) id = dy.videoId(landed);
    }
    if (!id) {
      recordStats(statsDir, { ts: Date.now(), url: String(url).slice(0, 120), outcome: 'skip' });
      return resolve({ ok: false, skip: true, error: '非抖音视频链接（图集/直播/其他）' });
    }
    const t0 = Date.now();
    const pageUrl = 'https://www.douyin.com/video/' + id;
    let win = null;
    let settled = false;
    let prevPageCaptcha = false;   // 连续两页都落验证码墙 → 未登录会话，提前止损不再重试
    let pageCaptchaSeen = false;   // 当前页是否见过验证码墙（重开时归档到 prevPageCaptcha）
    const finish = (val, outcome) => {
      if (settled) return; settled = true;
      recordStats(statsDir, { ts: Date.now(), id, outcome: outcome || (val && val.ok ? 'ok' : 'unknown'), ms: Date.now() - t0 });
      try { if (win && !win.isDestroyed()) win.destroy(); } catch (e) {}
      resolve(val);
    };

    let attempt = 0;
    const openPage = () => {
      attempt++;
      try { if (win && !win.isDestroyed()) win.destroy(); } catch (e) {}
      const hookNonce = crypto.randomBytes(24).toString('hex');   // 第二批：本窗一次性 hook 凭据（登记窗校验）
      win = new BrowserWindow({
        show: false, width: 1280, height: 800,
        webPreferences: {
          preload: path.join(__dirname, 'dyhook.js'),
          contextIsolation: false,   // 必须关：preload 要包装页面主世界的 fetch/XHR
          sandbox: true,   // P3：沙箱 preload 无 Node require/process 特权（dyhook 纯 JS SHA-256），页面逃逸不到 Node
          nodeIntegration: false,
          additionalArguments: ['--ks-dy-nonce=' + hookNonce],
          partition: 'persist:douyin',   // 与抖音受控窗（embed_browser）共享登录态：登录一次风控放行率大幅提升（实测无 cookie 新会话直接落验证码中间页）
          javascript: true,
        },
      });
      win.__ksHookNonce = hookNonce;
      if (pageCaptchaSeen) prevPageCaptcha = true;   // 上一页见过验证码墙：本页再见即止损
      pageCaptchaSeen = false;
      win.webContents.session.setUserAgent(UA_DESKTOP);
      guardRemoteWindow(win, isAllowedUrl);   // 中央闸：权限/下载全拒+主框架抖音域+子框架 https-only+弹窗 deny
      let pageDone = false;
      const deadline = Date.now() + PAGE_TIMEOUT;
      let blocked = 0;
      const seenHook = new Set();   // P2：轮询每 700ms 重看同一批 hook items——去重计数，同一条被拦壳不得重复累加止损

      const timer = setInterval(async () => {
        if (settled || pageDone) { clearInterval(timer); return; }
        if (Date.now() > deadline) {
          clearInterval(timer); pageDone = true;
          if (attempt < ATTEMPTS) { setTimeout(openPage, 1200); }
          else finish({ ok: false, error: '抖音页面连续 ' + ATTEMPTS + ' 次未给出视频信息（可能触发风控验证）——回落备用通道' }, 'timeout');
          return;
        }
        let raw = null;
        try { raw = await win.webContents.executeJavaScript("JSON.stringify({u:location.href.slice(0,200),k:!!document.querySelector('[class*=captcha],[class*=verify],[id*=captcha],.captcha_verify_container]'),h:window.__ksDyHook||null})", true); } catch (e) { return; }
        let snap = null;
        try { snap = raw ? JSON.parse(raw) : null; } catch (e) {}
        if (!snap) return;
        // 问题①：验证码中间页（无 cookie 会话必落）——连续两页即判定未登录，提前止损
        //（不再空耗 3 次重试 × 15s；登录态在受控窗里一次性解决）
        if (/verify\.snssdk\.com|\/verify\//i.test(snap.u || '') || snap.k) {
          clearInterval(timer); pageDone = true; pageCaptchaSeen = true;
          if (prevPageCaptcha || attempt >= ATTEMPTS) {
            return finish({ ok: false, needLogin: true, error: '抖音要求登录/验证（未登录会话被风控拦）——在 设置→本土平台受控浏览器 打开抖音登录一次即可' }, 'captcha');
          }
          return setTimeout(openPage, 1200);
        }
        const hook = snap.h;
        if (!hook || !Array.isArray(hook.items)) return;
        // judge：只认本视频的详情请求（页面还会请求推荐视频的详情）
        for (const it of hook.items) {
          if (!it || !it.body) continue;
          if (!verifyHookItem(it, win.__ksHookNonce)) continue;   // 第二批：页面伪造记录不入判（不计被拦壳）
          const hookKey = String(it.url || '') + '|' + String(it.body).length + '|' + String(it.body).slice(0, 200);
          if (seenHook.has(hookKey)) continue;   // P2 去重：同一响应只判一次
          seenHook.add(hookKey);
          if (!String(it.url).includes('aweme_id=' + id) && !String(it.body).includes('"' + id + '"')) continue;
          if (dy.usableDetail(it.body)) {
            let detail;
            try { detail = JSON.parse(it.body); } catch (e) { continue; }
            // P2：校验 aweme_id 与目标一致——推荐流详情 body 里也可能含目标 id 字样（张冠李戴）
            const gotId = detail && detail.aweme_detail && String(detail.aweme_detail.aweme_id || '');
            if (detail.aweme_detail && gotId && gotId !== String(id)) continue;
            clearInterval(timer); pageDone = true;
            if (!detail.aweme_detail) return finish({ ok: false, gone: true, id, error: '作品不可见（已被发布者删除或设为私密）' }, 'gone');
            return finish({ ok: true, id, detail: detail.aweme_detail, pageUrl });
          }
          // 被拦壳（Argus）：计数，够数本页止损重开
          blocked++;
          if (blocked >= BLOCKED_ENOUGH) {
            clearInterval(timer); pageDone = true;
            if (attempt < ATTEMPTS) return setTimeout(openPage, 1200);
            return finish({ ok: false, error: '抖音风控连续拦截（' + ATTEMPTS + ' 次尝试均未放行）——稍后重试或登录抖音账号' }, 'blocked');
          }
        }
      }, POLL_MS);

      win.webContents.on('did-fail-load', () => { /* 渲染失败靠 deadline 兜底重开 */ });
      win.loadURL(pageUrl, { userAgent: UA_DESKTOP }).catch(() => {});
    };
    openPage();
   })().catch(e => {
     try { recordStats(statsDir, { ts: Date.now(), url: String(url || '').slice(0, 120), outcome: 'error' }); } catch (e2) {}
     resolve({ ok: false, error: 'capture failed: ' + String((e && e.message) || e) });
   });
  });
}

// ---- 转换层：aweme detail → yt-dlp info JSON（纯函数，离线单测）----
// 格式筛选（2026-12-07 升级，行为规格对齐 Captae douyin.rs 公开表现，代码 clean-room 自研）：
//   bytevc2(h266) 全剔（播放器兼容差）；
//   H.265 改为码率感知：只剔码率低于最佳 h264 的档（抖音 4K h265 常是 2.4Mbps 伪高清——选了 2160p
//   下到的是 1080p 观感），真正码率更高的 h265 照留；没有 h264 时 h265 全留
//   URL 选择：play_addr.url_list 优先 CDN 直链，不用播放 API 端点；去重以 url_key（官方稳定键）优先
function _titleTrim(desc) {
  let t = String(desc || '').trim();
  if (!t) return null;
  // 话题 #xxx 处截断（防 C# 误截：C# 后须跟空白才视作话题分隔）
  const h = t.search(/(^|[^C\p{L}])#/u);
  if (h > 10) t = t.slice(0, h);
  // @人 处截断（防邮箱误截：@ 前必须有文字且 @ 后无点号直连域名特征时才截——简化：@ 在 20 字符内截）
  const at = t.indexOf('@');
  if (at > 10 && at < 40) t = t.slice(0, at);
  return t.trim().slice(0, 120) || null;
}

// 播放 API 端点（带签名时效、经常 302 且限速）不是好直链；url_list 里通常有一个 CDN 域名候选
const PLAY_API_RE = /\/aweme\/v1\/play|api\.amemv\.com|\/play\/\?video_id/i;
function _pickPlayUrl(urls) {
  // 第二批 SSRF：直链先过 netguard（https-only/http 公网升 https/内网拒），
  // info-JSON 交给 yt-dlp 后它会自行跟跳——内网直链绝不能写进去
  const list = (Array.isArray(urls) ? urls : []).map(u => normalizeMediaUrl(u)).filter(Boolean);
  if (!list.length) return null;
  return list.find(u => !PLAY_API_RE.test(u)) || list[0];
}

// 图集：JPEG 优先（浏览器/照片应用兼容最好；url_list 里可能混 webp/heic）
function _pickImageUrl(im) {
  const list = (im && Array.isArray(im.url_list) ? im.url_list : []).map(u => normalizeMediaUrl(u)).filter(Boolean);
  if (!list.length) return null;
  return list.find(u => /\.jpe?g(\?|$)/i.test(u)) || list[0];
}

// create_time（unix 秒）→ yt-dlp upload_date（YYYYMMDD）；非法值给 null
function _uploadDate(sec) {
  const n = Number(sec);
  if (!n || n < 1000000000) return null;
  try { const d = new Date(n * 1000); return d.toISOString().slice(0, 10).replace(/-/g, ''); } catch (e) { return null; }
}

function detailToInfo(detail, pageUrl) {
  if (!detail || typeof detail !== 'object') return null;
  const video = detail.video || {};
  const isImagePost = Array.isArray(detail.images) && detail.images.length > 0;

  const uploader = (detail.author && detail.author.nickname) || null;
  const title = _titleTrim(detail.desc) || '抖音视频';
  const duration = Number(detail.duration || video.duration || 0) / 1000 || null;   // aweme duration 单位 ms
  const thumb = [video.origin_cover, video.cover]
    .flatMap(c => (c && Array.isArray(c.url_list)) ? c.url_list : [])
    .map(u => normalizeMediaUrl(u)).find(Boolean) || null;   // 第二批：封面直链同样过闸

  const common = {
    webpage_url: normalizeMediaUrl(pageUrl),
    uploader,
    uploader_id: (detail.author && (detail.author.sec_uid || detail.author.unique_id)) || null,
    duration,
    thumbnail: thumb,
    extractor: 'douyin',
    extractor_key: 'Douyin',
    upload_date: _uploadDate(detail.create_time),
    // 互动统计（yt-dlp 标准字段；缺省不写，宁缺勿假）
    ...(detail.statistics && typeof detail.statistics === 'object' ? {
      view_count: Number(detail.statistics.play_count) || undefined,
      like_count: Number(detail.statistics.digg_count) || undefined,
      comment_count: Number(detail.statistics.comment_count) || undefined,
      repost_count: Number(detail.statistics.share_count) || undefined,
    } : {}),
    http_headers: { Referer: 'https://www.douyin.com/', 'User-Agent': UA_DESKTOP },
  };

  // 图集：playlist，每图一个 entry（yt-dlp 直接下 jpg）
  if (isImagePost) {
    return Object.assign({}, common, {
      _type: 'playlist', id: detail.aweme_id, title,
      entries: detail.images.map((im, i) => ({
        _type: 'url', ie_key: 'Douyin', id: detail.aweme_id + '-' + (i + 1),
        url: _pickImageUrl(im), title: title + ' 图' + (i + 1), ext: 'jpg',
      })).filter(e => e.url),
    });
  }

  const rawFormats = Array.isArray(video.bit_rate) ? video.bit_rate : [];
  const seen = new Set();
  const fmts = [];
  for (const b of rawFormats) {
    const pa = b.play_addr || {};
    const fmtUrl = _pickPlayUrl(pa.url_list);
    if (!fmtUrl) continue;
    const vstr = String((pa.vcodec || (b.format && b.format) || video.vcodec || '') + ' ' + (b.gear_name || '')).toLowerCase();
    const codec = String(pa.vcodec || video.vcodec || (b.play_addr && b.play_addr.vcodec) || '').toLowerCase();
    const isH264 = /h264|avc1|avc\b|mp4v/.test(codec) || /h264|avc1/.test(vstr);
    const isH265 = /h265|hevc|h266|bytevc/.test(codec) || /h265|bytevc/.test(vstr);
    const bit = Number(b.bit_rate || 0);
    const size = Number(pa.data_size || 0) || null;
    // url_key 是抖音官方的稳定去重键（同一档位换 CDN 域名时 key 不变）；缺省退 gear_name，再退 URL 尾段
    const key = pa.url_key ? 'uk:' + pa.url_key : (b.gear_name || fmtUrl.slice(-40));
    if (seen.has(key)) continue;
    seen.add(key);
    fmts.push({ raw: { fmtUrl, gear: b.gear_name, bit, size, isH264, isH265 } });
  }
  const bestH264Bit = Math.max(0, ...fmts.filter(f => f.raw.isH264).map(f => f.raw.bit));
  const kept = fmts.filter(f => {
    if (/bytevc2|h266/.test(f.raw.gear || '')) return false;      // h266/bytevc2 全剔
    if (f.raw.isH265 && !f.raw.isH264) {
      if (!bestH264Bit) return true;               // 无 h264 档：h265 全留
      return f.raw.bit >= bestH264Bit;             // 码率感知：低于最佳 h264 的 h265 是伪高清，剔
    }
    return true;
  });
  const formats = kept.map(f => ({
    format_id: f.raw.gear || 'default',
    url: f.raw.fmtUrl,
    ext: 'mp4',
    tbr: f.raw.bit ? Math.round(f.raw.bit / 1000) : null,          // bps → kbps
    filesize: f.raw.size,
    vcodec: f.raw.isH264 ? 'h264' : (f.raw.isH265 ? 'h265' : null),
    acodec: 'mp4a.40.2',
    format_note: f.raw.gear,
    protocol: 'https',
  }));
  if (!formats.length && video.play_addr && (video.play_addr.url_list || [])[0]) {
    formats.push({
      format_id: 'default', url: _pickPlayUrl(video.play_addr.url_list), ext: 'mp4',
      filesize: Number(video.play_addr.data_size || 0) || null, protocol: 'https',
    });
  }
  if (!formats.length) return null;

  return Object.assign({}, common, {
    _type: 'video', id: detail.aweme_id || (pageUrl.match(/\/video\/(\d+)/) || [])[1] || 'douyin',
    title, fulltitle: detail.desc || title, formats,
  });
}

// ---- 捕获 → 落盘 info JSON 一条龙（queue 调用入口）----
function captureToInfoFile(url, { electron, tmpDir } = {}) {
  return probe(url, { electron, statsDir: tmpDir }).then(r => {
    if (!r || r.ok === false || r.skip) return r;   // skip=非视频链接：上层直接回落
    const info = detailToInfo(r.detail, r.pageUrl);
    if (!info) {
      recordStats(tmpDir, { ts: Date.now(), id: r.id, outcome: 'badformat' });
      return { ok: false, needLogin: r.needLogin, error: '详情拿到了但格式解析为空（可能仅剩不支持的编码）——回落备用通道' };
    }
    fs.mkdirSync(tmpDir, { recursive: true });
    const f = path.join(tmpDir, 'douyin-' + r.id + '.info.json');
    fs.writeFileSync(f, JSON.stringify(info), 'utf-8');
    return { ok: true, infoPath: f, id: r.id, title: info.title, uploader: info.uploader, isPlaylist: info._type === 'playlist' };
  });
}

module.exports = { probe, detailToInfo, captureToInfoFile, followShortUrl, recordStats, UA_DESKTOP, ATTEMPTS, isAllowedUrl, verifyHookItem };
