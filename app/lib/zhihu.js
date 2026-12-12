// lib/zhihu.js — 知乎用户图文订阅抓取（2026-12-03 图文源扩展）
// 机制与 lib/kuaishou.js 同族（clean-room 自研）：persist:zhihu 分区隐藏窗口加载用户文章页，
//   收集页面渲染出的文章/回答链接（游客态可见最近一页窗口；真实 Chromium 渲染绕过 curl 级风控）。
// 未登录 curl 实测（2026-12-03）：api v4 members/articles 40353 要求登录、people 页 SSR 直接 403——
//   接口级风控闸，与 Cookie 无关，必须走真实渲染。列表 DOM 提取对页面结构变化只有降级风险，无协议逆向。
// 单篇归档不用本模块：zhihu /p/、/question/ 链接 identify 已判 article 引擎（lib/article.js）。
// 失败语义：被跳登录/风控页抛 e.zhihuExpired（main 短路不计 failStreak，同 ksExpired 模式）。
'use strict';
const { BrowserWindow } = require('electron');
const { guardRemoteWindow, hostAllowlist } = require('./session_guard');   // P1-1 权限全拒 + 第二批导航/下载中央闸
const { loadWithTimeout } = require('./load_timeout');   // P2 loadURL 总超时（timeout 选项被 Electron 忽略）

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PARTITION = 'persist:zhihu';
const REFERER = 'https://www.zhihu.com/';
const isAllowedUrl = hostAllowlist(['zhihu.com', 'zhimg.com']);   // 第二批：隐藏窗主框架域名锁（与受控窗同表）

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

// 隐藏窗口公共创建（受控分区 + 禁开新窗）
function _hiddenWindow() {
  const win = new BrowserWindow({
    show: false, width: 780, height: 900,   // 桌面版布局宽度：窄窗知乎会切移动版壳
    webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  guardRemoteWindow(win, isAllowedUrl);
  win.webContents.setUserAgent(UA);
  return win;
}

// 被跳到登录/风控页 = 游客态放行失败（需在受控浏览器登录知乎后重试）
function _assertNotBlocked(wc) {
  const u = wc.getURL() || '';
  if (/\/signin|\/login|unhuman|\/signup/i.test(u) || /account\.zhihu\.com/i.test(u)) {
    const e = new Error('知乎游客态被拦（页面跳转登录/风控）——请在受控浏览器中登录知乎后重试');
    e.zhihuExpired = true;
    throw e;
  }
}

// 页面内链接收集：只收集 href+标题文本（无协议假设），归一交给 Node 侧纯函数。
// 全量 anchors 一次拿回，翻页靠窗口内滚动触发知乎自己加载。
const COLLECT_JS = `(function(){
  var out = [];
  try {
    var as = document.querySelectorAll('a[href]');
    for (var i = 0; i < as.length; i++) {
      var h = as[i].getAttribute('href') || '';
      if (h.indexOf('/p/') < 0 && h.indexOf('/answer/') < 0) continue;
      out.push({ href: as[i].href || h, text: (as[i].textContent || '').trim().slice(0, 120) });
    }
  } catch (e) {}
  var bodyText = (document.body && document.body.innerText) || '';
  return JSON.stringify({ n: document.querySelectorAll('a[href]').length, links: out,
    profileFound: !!document.querySelector('.ProfileHeader, .ProfileHeader-name, [class*="ProfileHeader"]'),
    emptyText: /暂无文章|还没有发布|暂无内容|还没有回答/.test(bodyText) });
})()`;

// 作者昵称（页头 DOM）：首次检查回填订阅名
const NICK_JS = `(function(){
  var n = null;
  try {
    var el = document.querySelector('.ProfileHeader-name, [class*="AuthorInfo-name"] [class*="name"]');
    if (el) n = el.textContent.trim();
    if (!n) { var t = document.title || ''; var m = t.match(/^(.+?)\\s*[-(@｜|]/); if (m) n = m[1].trim(); }
  } catch (e) {}
  return JSON.stringify({ n: n });
})()`;

// 链接归一（页面外纯函数，单测覆盖）：知乎文章 /p/{id}、回答 /question/{qid}/answer/{aid}
// 返回 {items, byId}；items 最新在前（页面渲染顺序），id 去重（置顶/重复渲染天然去重）
function parseZhihuAnchors(links) {
  const items = [];
  const seen = new Set();
  for (const l of (links || [])) {
    const href = String((l && l.href) || '');
    const mArticle = href.match(/(?:^|\.)zhihu\.com\/p\/(\d+)/i) || href.match(/zhuanlan\.zhihu\.com\/p\/(\d+)/i);
    const mAnswer = href.match(/zhihu\.com\/question\/(\d+)\/answer\/(\d+)/i);
    let id = null, url = null;
    if (mArticle) { id = 'a' + mArticle[1]; url = 'https://www.zhihu.com/p/' + mArticle[1]; }
    else if (mAnswer) { id = 'q' + mAnswer[1] + '-' + mAnswer[2]; url = 'https://www.zhihu.com/question/' + mAnswer[1] + '/answer/' + mAnswer[2]; }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = String((l && l.text) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    items.push({
      id,
      type: 'article',
      time: 0,   // DOM 拿不到发布时间；time 仅用于标题日期展示，缺省可接受
      text: title || '知乎内容 ' + id,
      url,
    });
  }
  return items;
}

/** 抓知乎用户文章/回答清单（订阅检查/回溯共用）。
 * 返回 { items: [{id,type,text,time,url}], mpName: 作者昵称|null }。
 * 一页窗口（~20 条）够增量用；回溯同此窗口（诚实边界：游客态可见范围）。
 * 本函数需 Electron 运行时（BrowserWindow），纯逻辑在 parseZhihuAnchors 可无头单测。 */
async function fetchProfile(token, opts = {}) {
  const win = _hiddenWindow();
  try {
    const wc = win.webContents;
    await loadWithTimeout(wc, 'https://www.zhihu.com/people/' + encodeURIComponent(token) + '/posts', 30000);
    await delay(2500);
    _assertNotBlocked(wc);
    let links = [], profileFound = false, emptyText = false;
    for (let i = 0; i < 3; i++) {
      await wc.executeJavaScript('window.scrollBy(0, 1500)', true).catch(() => {});
      await delay(1800);
      const raw = await wc.executeJavaScript(COLLECT_JS, true).catch(() => '{"links":[]}');
      try { const o = JSON.parse(raw) || {}; links = o.links || []; profileFound = !!o.profileFound; emptyText = !!o.emptyText; } catch (e) {}
      if (parseZhihuAnchors(links).length >= 5 && i >= 1) break;
    }
    const nickRaw = await wc.executeJavaScript(NICK_JS, true).catch(() => '{"n":null}');
    let nickname = null;
    try { nickname = (JSON.parse(nickRaw) || {}).n || null; } catch (e) {}
    const items = parseZhihuAnchors(links);
    if (!items.length) {
      // P3：主页身份已渲染（ProfileHeader/昵称）且页面明示暂无内容，
      // 才认定真 0 作品返回空清单；无证据抛 parseEmpty，main 不计
      // failStreak、不自动暂停，避免新作者被误暂停、结构变化被误建基线。
      if ((profileFound || nickname) && emptyText) return { items, mpName: nickname || null, emptyConfirmed: true };
      const e = new Error('知乎文章清单为空（可能需登录、页面结构变化或被风控）——可在受控浏览器中打开知乎登录后重试');
      e.zhihuParseEmpty = true;
      throw e;
    }
    // P2（夜审计漏下③）：主页身份区（ProfileHeader）未渲染却抓到链接 =
    // 页面未完整渲染的截断清单，标 partial 冻结删帖证据（窗口深度浮动
    // 另由 subs windowVariable 收缩冻结尾部证据）。
    const partial = !profileFound;
    return { items, mpName: nickname || null, partial: partial || undefined,
      partialReason: partial ? '知乎主页未完整渲染，本轮清单可能截断，不判删帖' : undefined };
  } finally {
    try { win.destroy(); } catch (e) {}
  }
}

module.exports = { fetchProfile, parseZhihuAnchors, UA, REFERER, isAllowedUrl };
