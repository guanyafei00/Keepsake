// 受控内嵌浏览器管理器（#32）：微信视频号 + 小红书
// 独立持久会话（persist:channels / persist:xhs）：官方页面正常扫码登录一次，Cookie 由 Chromium
// 落盘长期保留，下次秒开免重登；webRequest 网络层监听播放器发起的真实媒体直链（视频号 CDN
// 带 token 时效签名、小红书 sns-video），配合窗口内「📥 归档」浮条一键入队下载。
// 设计约束：不逆向任何私有协议、不 Hook 外部微信客户端——只在自家 Chromium 里看官方页面，
// 对外表述为「本地受控浏览器与个人媒体备份」（只做不说红线）。
function electron() { return require('electron'); }   // 惰性：域名锁纯函数可 Node 单测
const path = require('path');
const crypto = require('crypto');
const { UA: XHS_UA } = require('./xhs');   // 小红书前台窗与隐藏抓取窗用同一正常 Chrome UA（同分区不混两种身份）
const { denySessionPermissions, guardRemoteWindow, isAllowedSubframeUrl } = require('./session_guard');
const { normalizeMediaUrl } = require('./netguard');

const SITES = {
  channels: {
    site: 'weixin_channels',          // 落盘目录名/任务 site 标签
    hosts: ['channels.weixin.qq.com', 'weixin.qq.com', 'mp.weixin.qq.com', 'open.weixin.qq.com'],
    partition: 'persist:channels',    // 独立持久会话：隔离 Cookie，防与 B 站/小红书串扰
    home: 'https://channels.weixin.qq.com/',
    title: '微信视频号 · 受控浏览器',
    width: 440, height: 780,
    // 媒体流特征：视频号 CDN 域名（带 token= 时效签名）+ mp4 扩展名兜底
    mediaRe: /finder\.video\.qq\.com|\.mp4(\?|$)/i,
    referer: 'https://channels.weixin.qq.com/',
    ua: XHS_UA,   // 微信系页面拒绝 Electron UA：扫码后登录会话校验过不了（实测），换正常 Chrome UA
    hint: '还没截获到视频流：请先在窗口里播放要归档的视频，再点【📥 归档】',
  },
  xhs: {
    site: 'xiaohongshu',
    hosts: ['xiaohongshu.com', 'xhslink.com', 'xhscdn.com'],
    partition: 'persist:xhs',
    home: 'https://www.xiaohongshu.com/',
    title: '小红书 · 受控浏览器',
    width: 440, height: 780,
    mediaRe: /sns-video|\.mp4(\?|$)/i,
    referer: 'https://www.xiaohongshu.com/',
    ua: XHS_UA,   // Electron 默认 UA 带 Electron 字样会被小红书风控
    hint: '未取到内容：请先打开笔记页（图文/视频均可），再点【📥 归档】',
  },
  // 功能⑦（2026-11-29）：抖音受控窗——双职责：
  //   ① 窗内浏览/登录（persist:douyin 与 douyincapture 隐形窗共享登录态，风控放行率命门）；
  //   ② 播放后截获 douyinvod CDN 直链一键归档（与视频号/小红书同款交互）
  douyin: {
    site: 'douyin',
    hosts: ['douyin.com', 'iesdouyin.com', 'douyinvod.com', 'snssdk.com', 'zjcdn.com'],
    partition: 'persist:douyin',
    home: 'https://www.douyin.com/',
    title: '抖音 · 受控浏览器',
    width: 960, height: 640,            // 桌面版布局，竖屏窄窗会被重定向到分享页壳
    mediaRe: /douyinvod\.com|zjcdn\.com\/aweme|aweme\/v1\/play|\.mp4(\?|$)/i,
    referer: 'https://www.douyin.com/',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    hint: '还没截获到视频流：请先在窗口里播放要归档的视频，再点【📥 归档】',
  },
  // 2026-12-02 平台扩展：快手受控窗——登录态与 kuaishou.js 订阅检查隐藏窗共享 persist:kuaishou
  kuaishou: {
    site: 'kuaishou',
    hosts: ['kuaishou.com', 'gifshow.com'],
    partition: 'persist:kuaishou',
    home: 'https://www.kuaishou.com/',
    title: '快手 · 受控浏览器',
    width: 960, height: 640,
    mediaRe: /taiyuan\.kuaishou\.com|\.mp4(\?|$)/i,
    referer: 'https://www.kuaishou.com/',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    hint: '还没截获到视频流：请先在窗口里播放要归档的视频，再点【📥 归档】',
  },
  // 2026-12-03 图文源扩展：知乎受控窗——登录态与 zhihu.js 订阅检查隐藏窗共享 persist:zhihu；
  // 主要职责是登录（游客态被风控拦时打开登录，检查自然恢复）；文章归档走队列粘贴链接（article 引擎）
  zhihu: {
    site: 'zhihu',
    hosts: ['zhihu.com', 'zhimg.com'],
    partition: 'persist:zhihu',
    home: 'https://www.zhihu.com/',
    title: '知乎 · 受控浏览器',
    width: 960, height: 640,
    mediaRe: /pic\d?\.zhimg\.com|vct-zh-cn\.com/i,   // 知乎图床（兜底截获，浮条归档对图文页只提供降级能力）
    referer: 'https://www.zhihu.com/',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    hint: '知乎内容归档：复制内容链接粘贴到订阅页输入框即可（文章引擎）',
  },
};

// 3.1 每站域名锁：https-only + URL 解析主机后缀匹配（含登录域名），拒 userinfo 伪造
function isAllowedUrl(siteKey, url) {
  const cfg = SITES[siteKey];
  if (!cfg) return false;
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;   // P3：注释早称拒 userinfo，代码此前未查（凭据嵌 URL 会进日志/历史）
    return (cfg.hosts || []).some(h => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch (e) { return false; }
}

// DOM 元数据抓取脚本（浮条点击后执行）：按站点取标题/作者/笔记 ID + 小红书图组/视频直链。
// 全程 try/catch 返回纯文本 JSON——站点改版只降级为空字段，绝不抛错卡住归档流程。
const META_JS = {
  channels: `(function(){
    var out = {};
    try {
      var el = document.querySelector('.desc, [class*="desc"], [class*="title"]');
      out.title = el ? el.textContent.trim().slice(0, 120) : (document.title || '');
      var a = document.querySelector('.anchor, [class*="nickname"], [class*="author"]');
      out.uploader = a ? a.textContent.trim().slice(0, 60) : '';
      var m = location.href.match(/\\/(?:profile|scene|post)\\/([\\w-]+)/);
      out.vid = m ? m[1] : '';
    } catch (e) {}
    return JSON.stringify(out);
  })()`,
  xhs: `(function(){
    var out = {};
    try {
      var st = window.__INITIAL_STATE__;
      if (st && st.note && st.note.noteDetailMap) {
        var map = st.note.noteDetailMap;
        var cur = (st.note.currentNoteId && map[st.note.currentNoteId]) ? st.note.currentNoteId : Object.keys(map)[0];
        var nd = cur && map[cur] && map[cur].note;
        if (nd) {
          out.title = nd.title || nd.desc || '';
          out.noteText = nd.desc || '';   // 归档文本化 T1：笔记正文全文
          out.noteTime = nd.time || null; // 毫秒时间戳
          out.uploader = (nd.user && (nd.user.nickname || nd.user.nickName)) || '';
          out.vid = nd.noteId || cur || '';
          var vs = (nd.video && nd.video.media && (nd.video.media.stream || nd.video.media.videoStream)) || null;
          // 真实结构（2026-11-19 探针实证）：nd.video.media.stream 按流组号分的对象（EF4/EF5/EF6/EF7），
          // 非空数组内才有 masterUrl/videoBitrate；兼容数组形旧结构
          var flats = [];
          if (Array.isArray(vs)) flats = vs;
          else if (vs && typeof vs === 'object') {
            for (var kk in vs) {
              var gr = vs[kk];
              if (Array.isArray(gr)) flats = flats.concat(gr);
              else if (gr && gr.masterUrl) flats.push(gr);
            }
          }
          var best = null;
          for (var i = 0; i < flats.length; i++) {
            var s = flats[i];
            if (!s || !s.masterUrl) continue;
            if (!best || (/\\.mp4/i.test(s.masterUrl) && !/\\.mp4/i.test(best.masterUrl))
              || (/\\.mp4/i.test(s.masterUrl) === /\\.mp4/i.test(best.masterUrl) && (s.videoBitrate || 0) > (best.videoBitrate || 0))) best = s;
          }
          if (best) out.videoUrl = best.masterUrl;
          var urls = [];
          var il = Array.isArray(nd.imageList) ? nd.imageList : [];
          for (var j = 0; j < il.length; j++) {
            var im = il[j], pick = null;
            if (im) {
              if (im.urlDefault && !im.livePhoto) pick = im.urlDefault;
              else if (Array.isArray(im.infoList)) {
                for (var k = 0; k < im.infoList.length; k++) {
                  if (im.infoList[k] && im.infoList[k].url && im.infoList[k].imageScene === 'WB_DFT') pick = im.infoList[k].url;
                }
                for (var k2 = im.infoList.length - 1; k2 >= 0 && !pick; k2--) {
                  if (im.infoList[k2] && im.infoList[k2].url) pick = im.infoList[k2].url;
                }
              } else if (im.url) pick = im.url;
            }
            if (pick && urls.indexOf(pick) < 0) urls.push(pick);
          }
          if (urls.length) out.imageUrls = urls;
        }
      }
      if (!out.title) out.title = document.title || '';
    } catch (e) {}
    return JSON.stringify(out);
  })()`,
  // 抖音桌面页：DOM 取标题/作者/视频 id（桌面页详情走 API 无静态数据，DOM 元素兜底）
  douyin: `(function(){
    var out = {};
    try {
      var el = document.querySelector('[data-e2e="video-desc"], [class*="video-info-dv"] .title, h1');
      out.title = el ? el.textContent.trim().slice(0, 120) : (document.title || '').replace(/ - 抖音$/, '');
      var a = document.querySelector('[data-e2e="video-author"] [class*="nickname"], a[href^="/user/"] span');
      out.uploader = a ? a.textContent.trim().slice(0, 60) : '';
      var m = location.href.match(/\/video\/(\d+)/) || location.href.match(/modal_id=(\d+)/);
      out.vid = m ? m[1] : '';
    } catch (e) {}
    return JSON.stringify(out);
  })()`,
};

const IMG_RE = /\.(jpg|jpeg|png|webp|heic|gif|ico|svg|css|js|woff2?|ts|json)(\?|$)/i;

// 复审 P2 点击劫持：浮条/信任条已移入 preload 隔离世界的 closed shadow DOM
// （见 embed_preload.js），主进程不再向页面主世界注入任何浮条 DOM——页面无从
// 放大/透明化按钮劫持点击。IPC 另查 senderFrame：必须是登记受控窗的主 frame
// 且 frame URL 在站点白名单内，子 frame/伪造 sender 一律拒绝。
function isTrustedEmbedSender(e, win, siteKey) {
  try {
    if (!e || !e.sender || !win || win.isDestroyed()) return false;
    if (e.sender.id !== win.webContents.id) return false;
    const frame = e.senderFrame;
    if (!frame) return false;
    const main = win.webContents.mainFrame;
    const sameFrame = frame === main
      || (frame.routingId != null && main && frame.routingId === main.routingId);
    if (!sameFrame) return false;
    return isAllowedUrl(siteKey, frame.url);
  } catch (err) { return false; }
}

// 几何防劫持阈值的纯函数镜像（preload 沙箱不能 require 本模块，内联同口径一份）：
// 按钮尺寸/缩放比/host 高度/祖先透明度任一异常即拒。改阈值须两处同步。
function isSaneBarGeometry({ btnRect, hostRect, btnOffsetWidth, btnOffsetHeight, opacities, innerWidth, ancestorStyles }) {
  if (!btnRect || !hostRect) return false;
  if (!(btnRect.width >= 40 && btnRect.width <= 280 && btnRect.height >= 20 && btnRect.height <= 60)) return false;
  if (!(hostRect.width > 0 && hostRect.width <= Math.max(640, (innerWidth || 0) + 2) && hostRect.height > 0 && hostRect.height <= 120)) return false;
  if (btnOffsetWidth && Math.abs(btnRect.width / btnOffsetWidth - 1) > 0.15) return false;
  if (btnOffsetHeight && Math.abs(btnRect.height / btnOffsetHeight - 1) > 0.15) return false;
  if (Array.isArray(opacities) && opacities.some(o => !(parseFloat(o) >= 0.99))) return false;
  // P2（第五批）：祖先链隐藏手法镜像校验（与 embed_preload 同口径）——
  // filter/mask/clip-path/content-visibility 任一非默认、或祖先 transform 即拒
  if (Array.isArray(ancestorStyles)) {
    for (let i = 0; i < ancestorStyles.length; i++) {
      const cs = ancestorStyles[i] || {};
      if (cs.opacity !== undefined && !(parseFloat(cs.opacity) >= 0.99)) return false;
      if (cs.visibility && cs.visibility !== 'visible') return false;
      if (cs.display === 'none') return false;
      if (cs.filter && cs.filter !== 'none') return false;
      const mask = cs.maskImage || cs.webkitMaskImage;
      if (mask && mask !== 'none') return false;
      if (cs.clipPath && cs.clipPath !== 'none') return false;
      if (cs.contentVisibility && cs.contentVisibility !== 'visible') return false;
      if (cs.transform && cs.transform !== 'none') return false;   // P3：[0]=host 本身 transform 同样拒（!important 覆盖面）
      // P3（夜审计·安全③）：独立变换属性 translate/rotate/scale 不进
      // transform 计算值——页面只设 translate 即可把浮条移位到诱饵上，
      // 旧校验全放行。任一非 none 即拒（与 embed_preload 同口径）。
      if (cs.translate && cs.translate !== 'none') return false;
      if (cs.rotate && cs.rotate !== 'none') return false;
      if (cs.scale && cs.scale !== 'none') return false;
    }
  }
  return true;
}

// P2（第五批）：框架导航策略纯函数。主框架：站点域名锁（https+白名单）。
// 子框架：登录/验证码等跨域 iframe 是刚需，不锁域名，但只许 https 与
// about:blank——file:/data:/javascript:/外部协议（ms-*:、weixin:// 等拉起
// 本地应用）一律拒，堵子框架逃逸。will-download 由中央闸 session 级全拒。
// P3（夜审计·安全②）：与 session_guard 同口径——https 内网主机/userinfo
// 一律拒，不再只查协议（本函数与中央闸 isAllowedSubframeUrl 共用实现）。
function isAllowedFrameUrl(siteKey, url, isMainFrame) {
  if (isMainFrame) return isAllowedUrl(siteKey, url);
  return isAllowedSubframeUrl(url);
}

// P3 媒体截获校验发起方：webRequest 是 session 级监听，同 partition 的隐藏窗/
// 子框架广告 iframe 加载任意 .mp4 都会覆盖 _captured，归档物被污染（标题是本页、
// 媒体是广告）。只认登记受控窗 webContents 发起、且发起 frame 在站点白名单内
// 的请求；frame 信息缺失时退到 referrer 白名单校验，两者皆无则拒绝。
function isTrustedCapture(details, winWebContentsId, siteKey) {
  if (!details) return false;
  if (details.webContentsId != null && winWebContentsId != null && details.webContentsId !== winWebContentsId) return false;
  const frameUrl = details.frame && details.frame.url;
  if (frameUrl) return isAllowedUrl(siteKey, frameUrl);
  if (details.referrer) return isAllowedUrl(siteKey, details.referrer);
  return false;
}

// P3（夜审计·安全⑦）：截获媒体与当前页是否同一内容——旧实现只比 pathname，
// query 切视频（抖音 modal_id、视频号/小红书 id 参数）时 pathname 不变，
// 上一条的截获流会被当当前条归档（标题新、媒体旧，归档错条）。
// 口径：origin+pathname+search 全比，仅剥易变/跟踪参数（xsec_token 轮换、
// utm_*/share_*、时间戳类）防同内容误判过期；内容 id 类参数一律参与比对。
const VOLATILE_QUERY_PARAMS = new Set(['xsec_token', 'xsec_source', 'spm', 'from', 'timestamp', '_t', 't', 'share_id', 'share_token']);
function sameCapturePage(a, b) {
  try {
    const norm = u => {
      const p = new URL(String(u || ''));
      const q = [...p.searchParams.entries()]
        .filter(([k]) => !VOLATILE_QUERY_PARAMS.has(k.toLowerCase()) && !/^(utm_|share_)/i.test(k))
        .sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0)
        .map(([k, v]) => k + '=' + v).join('&');
      return p.origin + p.pathname + (q ? '?' + q : '');
    };
    return norm(a) === norm(b);
  } catch (e) { return false; }
}

class EmbedBrowserManager {
  /** 管理视频号/小红书两个平台各一个前台窗口单例与持久会话。 */
  constructor() {
    this._wins = { channels: null, xhs: null };
    this._captured = { channels: null, xhs: null };   // 最近截获的媒体载荷（CapturedMedia）
    this._nonces = {};   // webContents.id -> { siteKey, nonce } 一次性动作凭据（P1-2）
    this._ipcReady = false;
    this._onPayload = null;   // main 注入：payload → queue.add（免嗅探直落）
    this._onEvent = null;     // main 注入：{ siteKey, type, msg } 通知中转（toast）
    this._onAuthor = null;    // main 注入：{ siteKey, url } 归档当前作者（订阅主页）
  }

  /** 注入归档回调（main.js 在队列就绪后调用）。 */
  configure({ onPayload, onEvent, onAuthor } = {}) {
    if (onPayload) this._onPayload = onPayload;
    if (onEvent) this._onEvent = onEvent;
    if (onAuthor) this._onAuthor = onAuthor;
  }

  _emit(msg) { if (this._onEvent) { try { this._onEvent(msg); } catch (e) {} } }

  // 浮条动作 IPC（P1-2）：校验 sender 是登记过的受控窗 + nonce 一致，消费后立即轮换
  // 并把新 nonce 只发回该窗 preload。页面脚本拿不到 nonce、伪造不了 sender。
  _ensureIpc() {
    if (this._ipcReady) return;
    this._ipcReady = true;
    try {
      electron().ipcMain.on('ks-embed:action', (e, data) => {
        const rec = e && e.sender ? this._nonces[e.sender.id] : null;
        if (!rec || !data || data.nonce !== rec.nonce) return;
        const win = this._wins[rec.siteKey];
        if (!isTrustedEmbedSender(e, win, rec.siteKey)) return;   // 复审 P2：senderFrame 主 frame+白名单 URL
        rec.nonce = crypto.randomBytes(16).toString('hex');   // 一次性：用后轮换
        try { win.webContents.send('ks-embed:init', { nonce: rec.nonce, siteKey: rec.siteKey }); } catch (err) {}
        if (data.type === 'archive') this.archiveCurrent(rec.siteKey);
        else if (data.type === 'copy') this.copyCurrent(rec.siteKey, win.webContents.getURL());
        else if (data.type === 'author' && this._onAuthor) {
          // URL 只取窗口当前地址（同 copy 口径，页面塞不了任意链接）；是否作者主页由 main 的 subs.classify 判定
          try { this._onAuthor({ siteKey: rec.siteKey, url: win.webContents.getURL() }); } catch (err) {}
        }
      });
    } catch (e) {}
  }

  /** 打开（或唤起已存在的）受控窗口。单例：重复打开只 focus，绝不重复创建。 */
  open(siteKey, initialUrl) {
    const cfg = SITES[siteKey];
    if (!cfg) return { ok: false, reason: '未知平台: ' + siteKey };
    const w = this._wins[siteKey];
    if (w && !w.isDestroyed()) {
      w.show(); w.focus();
      // 唤起已有窗口时若带了初始 URL（如视频号分享链接），导航过去（will-navigate 域名锁对
      // loadURL 不生效，这里自行校验必须 https 且白名单域）
      const u = String(initialUrl || '');
      if (isAllowedUrl(siteKey, u)) w.webContents.loadURL(u).catch(() => {});
      return { ok: true, reused: true };
    }
    this._captured[siteKey] = null;
    const { BrowserWindow, session } = electron();
    const ses = session.fromPartition(cfg.partition);
    denySessionPermissions(ses);   // P1-1：远程 partition 权限全拒（摄像头/定位/通知/剪贴板读…）
    this._ensureIpc();
    let win;
    try {
      win = new BrowserWindow({
        width: cfg.width, height: cfg.height, title: cfg.title, autoHideMenuBar: true,
        webPreferences: {
          partition: cfg.partition, contextIsolation: true, nodeIntegration: false, sandbox: true,
          preload: path.join(__dirname, 'embed_preload.js'),   // P1-2 不可伪造动作通道
        },
      });
    } catch (e) {
      return { ok: false, reason: '受控浏览器窗口创建失败: ' + String(e && e.message || e).slice(0, 80) };
    }
    this._wins[siteKey] = win;
    // 站点 UA 覆盖：session 级同步（下载头 / window 内后续加载一致），webContents 级兜底
    if (cfg.ua) {
      try { ses.setUserAgent(cfg.ua); } catch (e) {}
      win.webContents.setUserAgent(cfg.ua);
    }
    this._setupInterception(win, siteKey, cfg);
    // 一次性 nonce 登记 + 下发 preload（全量导航后 preload 重跑，须重发；SPA 内导航不重跑）
    const nonce = crypto.randomBytes(16).toString('hex');
    this._nonces[win.webContents.id] = { siteKey, nonce };
    const sendInit = () => { try { if (!win.isDestroyed()) win.webContents.send('ks-embed:init', { nonce: (this._nonces[win.webContents.id] || {}).nonce, siteKey }); } catch (e) {} };
    win.webContents.on('dom-ready', sendInit);
    win.webContents.on('did-finish-load', () => { sendInit(); });   // 浮条由 preload closed shadow 自建，主世界零注入
    win.on('closed', () => {
      this._wins[siteKey] = null;
      delete this._nonces[win.webContents.id];
      try { ses.webRequest.onBeforeRequest(null); } catch (e) {}   // 注销拦截监听，防后台网络监听泄漏
    });
    // 中央闸（session_guard.guardRemoteWindow，与隐藏窗/登录窗同口径）：权限/下载
    // 全拒 + 主框架站点域名锁 + 子框架 https-only（isAllowedFrameUrl 子框架口径）。
    // window.open / _blank：小红书作者头像/昵称/关注列表全是 target="_blank"，
    // 一刀切 deny 会导致点谁都没反应——站内白名单域在当前窗口内跳转
    // （loadURL 不触发 will-navigate，白名单在此自行校验）；站外一律 deny。
    guardRemoteWindow(win, url => isAllowedUrl(siteKey, url), {
      windowOpenHandler: (details) => {
        const url = String((details && details.url) || '');
        if (isAllowedUrl(siteKey, url)) {
          setImmediate(() => {
            try { if (!win.isDestroyed()) win.webContents.loadURL(url).catch(() => {}); } catch (e) {}
          });
        }
        return { action: 'deny' };
      },
    });
    win.loadURL(initialUrl && isAllowedUrl(siteKey, String(initialUrl)) ? String(initialUrl) : cfg.home).catch(() => {});   // 首开与复用共用域名锁
    win.show();
    return { ok: true };
  }

  /** 注册网络层媒体流监听：截获即记录（CapturedMedia），带时效签名以新换旧。 */
  _setupInterception(win, siteKey, cfg) {
    const ses = win.webContents.session;
    ses.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, cb) => {
      try {
        const u = details.url || '';
        if (u && !IMG_RE.test(u) && (details.resourceType === 'media' || cfg.mediaRe.test(u))
          && isTrustedCapture(details, win && !win.isDestroyed() ? win.webContents.id : null, siteKey)
          && normalizeMediaUrl(u)) {   // P3：发起方白名单 + 直链 https 公网闸，截获即拒污染源
          this._capture(siteKey, u, ses, win && !win.isDestroyed() ? win.webContents.getURL() : '');
        }
      } catch (e) {}
      cb({});
    });
  }

  _capture(siteKey, url, ses, pageUrl) {
    const cfg = SITES[siteKey];
    const prev = this._captured[siteKey];
    if (prev && prev.mediaUrl === url) return;
    this._captured[siteKey] = {
      site: cfg.site, siteKey, kind: 'video',
      mediaUrl: url, mediaUrls: null,
      title: (prev && prev.title) || null, uploader: (prev && prev.uploader) || null, coverUrl: null,
      headers: { 'User-Agent': ses.getUserAgent(), 'Referer': cfg.referer },
      timestamp: Date.now(), pageUrl: pageUrl || '',
    };
    this._emit({ siteKey, type: 'captured', msg: '已截获媒体流：点受控窗口里的【📥 归档】即可保存' });
  }


  /** 一键归档：DOM 抓标题/作者 + 取截获媒体/小红书图组 → onPayload 入队（免二次嗅探直落）。 */
  async archiveCurrent(siteKey) {
    const cfg = SITES[siteKey];
    const win = this._wins[siteKey];
    if (!cfg || !win || win.isDestroyed()) return;
    let meta = {};
    try {
      const raw = await win.webContents.executeJavaScript(META_JS[siteKey] || 'JSON.stringify({})', true);
      if (raw) meta = JSON.parse(raw) || {};
    } catch (e) {}
    const ua = win.webContents.session.getUserAgent();
    const headers = { 'User-Agent': ua, 'Referer': cfg.referer };
    const cap = this._captured[siteKey];

    // 小红书：视频直链优先（视频笔记的 imageList 也带封面帧，图组先判会误收封面），其次图组，最后网络层截获流
    // P1-2：页面数据可被污染，直链先过 https/内网闸；有直链但被闸拒时不降级收封面图组
    if (siteKey === 'xhs' && meta.videoUrl) {
      if (!normalizeMediaUrl(meta.videoUrl)) {
        this._emit({ siteKey, type: 'archive-fail', msg: '视频直链未通过安全校验（非 https 公网地址），已拒绝归档' });
        return;
      }
      return this._dispatch({
        site: 'xiaohongshu', kind: 'video', directUrl: meta.videoUrl, directUrls: null,
        title: meta.title || '', uploader: meta.uploader || '', vid: meta.vid || '', coverUrl: null, headers,
        noteText: meta.noteText || '', noteTime: meta.noteTime || null, noteUrl: win.webContents.getURL(),
      }, siteKey);
    }
    if (siteKey === 'xhs' && Array.isArray(meta.imageUrls) && meta.imageUrls.length) {
      if (!meta.imageUrls.some(u => normalizeMediaUrl(u))) {
        this._emit({ siteKey, type: 'archive-fail', msg: '图片直链未通过安全校验（非 https 公网地址），已拒绝归档' });
        return;
      }
      return this._dispatch({
        site: 'xiaohongshu', kind: 'images', directUrl: null, directUrls: meta.imageUrls,
        title: meta.title || '', uploader: meta.uploader || '', vid: meta.vid || '', coverUrl: null, headers,
        noteText: meta.noteText || '', noteTime: meta.noteTime || null, noteUrl: win.webContents.getURL(),
      }, siteKey);
    }
    if (cap && cap.mediaUrl && cap.pageUrl && !sameCapturePage(cap.pageUrl, win.webContents.getURL())) {   // P3 安全⑦：query 切条同样作废旧截获
      this._captured[siteKey] = null;
      this._emit({ siteKey, type: 'archive-fail', msg: '截获媒体属于上一页，已作废——在本页播放后重新点归档' });
      return;
    }
    if (cap && cap.mediaUrl) {
      return this._dispatch({
        site: cfg.site, kind: 'video', directUrl: cap.mediaUrl, directUrls: null,
        title: meta.title || cap.title || '', uploader: meta.uploader || cap.uploader || '',
        vid: meta.vid || '', coverUrl: cap.coverUrl || null, headers: cap.headers,
        pageUrl: cap.pageUrl || win.webContents.getURL(),   // 夜审计④ 页面身份：载荷过期/重启后现取锚点
      }, siteKey);
    }
    this._emit({ siteKey, type: 'archive-fail', msg: cfg.hint });
  }

  /** 复制当前页链接（工具条「🔗 复制链接」）：博主主页链接裁掉 query（uid 裸链即可加订阅），
   * 其余页（笔记等）原样复制。写剪贴板在主进程做，页面内无权限依赖。 */
  copyCurrent(siteKey, url) {
    let out = String(url || '');
    if (!isAllowedUrl(siteKey, out)) return;
    // P1-2：只接受与窗口当前 URL 完全一致的值（bridge 通道本就传当前 URL，
    // 这里再兜一层，任何其他来源塞的链接一律不进剪贴板）
    const win = this._wins[siteKey];
    if (!win || win.isDestroyed() || win.webContents.getURL() !== out) return;
    try {
      const u = new URL(out);
      if (/^\/user\/profile\/[\w-]+$/.test(u.pathname)) out = u.origin + u.pathname;
    } catch (e) {}
    if (!out) return;
    try { electron().clipboard.writeText(out); } catch (e) {}
    this._emit({ siteKey, type: 'copied', msg: '已复制链接：' + out.slice(0, 64) });
  }

  _dispatch(payload, siteKey) {
    // P1-2 中央闸：所有归档载荷的媒体直链统一过 https/内网校验（同 queue:addDirect），
    // http 公网升 https；全被拒则不入队并如实提示
    if (payload.directUrl) payload = { ...payload, directUrl: normalizeMediaUrl(payload.directUrl) };
    if (Array.isArray(payload.directUrls)) {
      payload = { ...payload, directUrls: payload.directUrls.map(u => normalizeMediaUrl(u)).filter(Boolean) };
    }
    if (!payload.directUrl && !(Array.isArray(payload.directUrls) && payload.directUrls.length)) {
      this._emit({ siteKey, type: 'archive-fail', msg: '媒体直链未通过安全校验（非 https 公网地址），已拒绝归档' });
      return;
    }
    if (!this._onPayload) { this._emit({ siteKey, type: 'archive-fail', msg: '归档通道未就绪（下载队列未初始化）' }); return; }
    try {
      this._onPayload(payload);
      this._emit({ siteKey, type: 'archived', msg: '已加入下载队列：' + String(payload.title || payload.directUrl || '').slice(0, 40) });
      this._captured[siteKey] = null;   // 归档后清空截获，防同一直链重复入队
    } catch (e) {
      this._emit({ siteKey, type: 'archive-fail', msg: '入队失败：' + String(e && e.message || e).slice(0, 80) });
    }
  }

  /** 当前窗口与截获状态（channels:state / xhs:state 返回值）。 */
  state(siteKey) {
    const win = this._wins[siteKey];
    let currentTitle = null;
    try { if (win && !win.isDestroyed()) currentTitle = win.webContents.getURL(); } catch (e) {}
    return { isOpen: !!(win && !win.isDestroyed()), hasCaptured: !!this._captured[siteKey], currentTitle };
  }

  getCaptured(siteKey) { return this._captured[siteKey] || null; }

  /** 关闭窗口（只销毁界面实体，不清理 session 数据——persist 分区由 Chromium 管理在磁盘）。 */
  closeWindow(siteKey) {
    const win = this._wins[siteKey];
    if (win && !win.isDestroyed()) { try { win.destroy(); } catch (e) {} }
    this._wins[siteKey] = null;
  }

  closeAll() {
    for (const k of Object.keys(this._wins)) this.closeWindow(k);
  }

  /** 清理站点持久会话（登录态/Cookie/缓存）——用户登出或换号时用。返回是否成功。 */
  async clearSession(siteKey) {
    const cfg = SITES[siteKey];
    if (!cfg) return false;
    this.closeWindow(siteKey);
    try {
      const { BrowserWindow, session } = electron();
    const ses = session.fromPartition(cfg.partition);
      await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage', 'serviceworkers'  /* P3 夜审计安全④：Electron 合法值无下划线，拼错整批清理被拒/SW 不清 */] });
      await ses.clearCache();
      return true;
    } catch (e) { return false; }
  }
}

module.exports = { EmbedBrowserManager, SITES, isAllowedUrl, isAllowedFrameUrl, isTrustedEmbedSender, isSaneBarGeometry, isTrustedCapture, sameCapturePage };
