// lib/kuaishou.js — 快手受控抓取：订阅主页作品清单（visionProfilePhotoList）
// 机制与 lib/xhs.js 同族（clean-room 自研）：persist:kuaishou 分区隐藏窗口加载官方页面，
//   fetch/XHR hook 只「记录」页面自签名的 GraphQL 响应体（web 端 token 由页面环境自己算，天然有效），
//   __APOLLO_STATE__ SSR 首屏兜底（快手主页首屏作品是服务端渲染，hook 抓不到第一页）。
// 登录态与受控浏览器窗口（embed_browser 的 kuaishou 分区）共享 persist:kuaishou，扫码一次长期复用。
// 失败语义：被跳登录页抛 e.ksExpired（main 短路不计 failStreak，同 xhsExpired 模式）。
'use strict';
const { BrowserWindow } = require('electron');
const { guardRemoteWindow, hostAllowlist } = require('./session_guard');   // P1-1 权限全拒 + 第二批导航/下载中央闸
const { loadWithTimeout } = require('./load_timeout');   // P2 loadURL 总超时（timeout 选项被 Electron 忽略）

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PARTITION = 'persist:kuaishou';
const REFERER = 'https://www.kuaishou.com/';
const isAllowedUrl = hostAllowlist(['kuaishou.com', 'gifshow.com']);   // 第二批：隐藏窗主框架域名锁（与受控窗同表）

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

// 隐藏窗口公共创建（受控分区 + 禁开新窗 + dom-ready 尽早注入 hook）
function _hiddenWindow() {
  const win = new BrowserWindow({
    show: false, width: 480, height: 900,
    webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  guardRemoteWindow(win, isAllowedUrl);
  win.webContents.setUserAgent(UA);
  win.webContents.on('dom-ready', () => { win.webContents.executeJavaScript(HOOK_JS, true).catch(() => {}); });
  return win;
}

// 被跳到登录页 = 分区登录态失效（游客态可见部分主页；跳 login 说明该主页必须登录）
function _assertLoggedIn(wc) {
  const u = wc.getURL() || '';
  if (/\/(login|passport)\//i.test(u) || /account\.kuaishou\.com/i.test(u)) {
    const e = new Error('快手登录态失效（受控会话被跳转登录页）——请在受控浏览器中重新登录快手');
    e.ksExpired = true;
    throw e;
  }
}

// 页面内 hook（幂等注入）：把 visionProfilePhotoList 的 GraphQL 响应体记到 window.__ksFeeds。
// 只记录页面自己发起的签名请求，绝不主动构造 API 调用。
const HOOK_JS = `(function(){
  if (window.__ksHooked) return; window.__ksHooked = true;
  window.__ksFeeds = [];
  function RECORD(j){
    try {
      var d = j && j.data && j.data.visionProfilePhotoList;
      if (d && Array.isArray(d.feeds)) window.__ksFeeds.push(d);
    } catch(e){}
  }
  try {
    var of = window.fetch;
    window.fetch = function(){ var args = arguments;
      var u = (args[0] && args[0].url) || args[0] || '';
      return of.apply(this, args).then(function(r){
        try { if (String(u).indexOf('/graphql') >= 0) r.clone().text().then(function(t){
          try { if (String(t).indexOf('visionProfilePhotoList') >= 0) RECORD(JSON.parse(t)); } catch(e){}
        }).catch(function(){}); } catch(e){}
        return r;
      }); };
    var oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function(m, u){ this.__ksUrl = u; return oo.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function(body){ var xhr = this;
      xhr.addEventListener('load', function(){
        try {
          if (String(xhr.__ksUrl || '').indexOf('/graphql') >= 0
            && String(body || '').indexOf('visionProfilePhotoList') >= 0) RECORD(JSON.parse(xhr.responseText));
        } catch(e){}
      });
      return os.apply(this, arguments); };
  } catch(e){}
})()`;

// 主页 SSR 首屏提取（页面环境执行）：快手主页第一屏作品服务端渲染进 __APOLLO_STATE__
// （标准化对象 key 形如 "photo:{userId}-{photoId}" 或 "photo:{photoId}"），hook 永远抓不到第一页。
// 防御式扫描：字段名 snake/camel 都兼容；photoId 兜底从对象 id 字段取。
const SSR_PHOTOS_JS = `(function(){
  var out = []; var profileFound = false;
  try {
    var st = window.__APOLLO_STATE__ || {};
    for (var k in st) {
      var o = st[k];
      if (!o || typeof o !== 'object') continue;
      if (/visionProfile|User:|user:/i.test(k) && (o.name || o.userName || o.id || o.userId)) profileFound = true;
      if (k.indexOf('photo:') < 0 && k.indexOf('Photo:') < 0) continue;
      var id = o.id || o.photoId || '';
      var m = String(k).match(/photo[:_-](.+)$/i);
      if (!id && m) id = m[1];
      if (!id) continue;
      out.push({
        id: String(id),
        type: (o.type === 'video' || o.type === 2 || o.objectType === 'video') ? 'video' : 'normal',
        text: o.caption || o.title || '',
        time: o.timestamp || o.createdAt || o.uploadDate || 0,
      });
    }
  } catch (e) {}
  return JSON.stringify({ apolloFound: Object.keys(window.__APOLLO_STATE__ || {}).length, profileFound: profileFound, photos: out });
})()`;

// hook feeds → items 的页面外归一
function feedsToItems(pages) {
  const items = [];
  for (const d of pages) for (const f of (d.feeds || [])) {
    const p = f.photo || {};
    const id = String(p.id || p.photoId || '');
    if (!id) continue;
    const t = Number(p.timestamp) || 0;
    items.push({
      id,
      type: (p.type === 'video' || p.type === 2) ? 'video' : 'normal',
      time: t > 1e12 ? Math.floor(t / 1000) : t,   // 毫秒归一成秒（title 带发帖日期用）
      text: String(p.caption || '').replace(/\s+/g, ' ').trim().slice(0, 80) || ('快手作品 ' + id),
      url: 'https://www.kuaishou.com/short-video/' + id,   // 单作品页 → direct 引擎（directprobe 快手分支现成）
    });
  }
  return items;
}

/** 抓快手主页作品清单（订阅检查/回溯共用）。
 * 返回 { items: [{id,type,text,time,url}], mpName: 作者昵称|null }。
 * 一页清单（~10-24 条）够增量窗口用；回溯同此窗口（诚实边界：受控翻页深度有限，全量历史不承诺）。 */
async function fetchProfile(uid, opts = {}) {
  const win = _hiddenWindow();
  try {
    const wc = win.webContents;
    await loadWithTimeout(wc, 'https://www.kuaishou.com/profile/' + encodeURIComponent(uid), 30000);
    await delay(2500);
    _assertLoggedIn(wc);
    await wc.executeJavaScript(HOOK_JS, true).catch(() => {});
    // 页面进入已发第一页 visionProfilePhotoList；滚动触发页面自己翻页（拿一页窗口即可）
    let pages = [];
    for (let i = 0; i < 4; i++) {
      await wc.executeJavaScript('window.scrollBy(0, 1200)', true).catch(() => {});
      await delay(1800);
      const raw = await wc.executeJavaScript('JSON.stringify(window.__ksFeeds || [])', true).catch(() => '[]');
      try { pages = JSON.parse(raw) || []; } catch (e) {}
      if (pages.length >= 1 && i >= 1) break;
    }
    // 作者昵称（页头 DOM）：首次检查回填订阅名
    const nickRaw = await wc.executeJavaScript(`(function(){
      var n = null;
      try {
        var el = document.querySelector('[class*="username"], [class*="nickname"], [class*="author-name"]');
        if (!n && el) n = el.textContent.trim();
        if (!n) { var st = window.__APOLLO_STATE__ || {};
          for (var k in st) { var o = st[k];
            if (o && typeof o === 'object' && (o.name || o.userName) && k.indexOf('visionProfile') >= 0) { n = o.name || o.userName; break; } }
        }
      } catch(e){}
      return JSON.stringify({ n: n });
    })()`, true).catch(() => '{"n":null}');
    let nickname = null;
    try { nickname = (JSON.parse(nickRaw) || {}).n || null; } catch (e) {}
    // SSR 首屏（最新一页）在前，hook 翻页在后——整体保持最新在前（subs lastSeen 窗口语义）
    const ssrRaw = await wc.executeJavaScript(SSR_PHOTOS_JS, true).catch(() => '{}');
    let ssr = [], apolloFound = 0, profileFound = false;
    try { const o = JSON.parse(ssrRaw) || {}; ssr = o.photos || []; apolloFound = o.apolloFound || 0; profileFound = !!o.profileFound; } catch (e) {}
    const seen = new Set();
    const items = [];
    const pushItem = (n) => {
      if (!n || !n.id || seen.has(n.id)) return;
      seen.add(n.id);
      const t = Number(n.time) || 0;
      items.push({
        id: String(n.id),
        type: n.type === 'video' ? 'video' : 'normal',
        time: t > 1e12 ? Math.floor(t / 1000) : t,
        text: String(n.text || '').replace(/\s+/g, ' ').trim().slice(0, 80) || ('快手作品 ' + n.id),
        url: 'https://www.kuaishou.com/short-video/' + n.id,
      });
    };
    for (const n of ssr) pushItem(n);
    for (const it of feedsToItems(pages)) pushItem(it);
    if (!items.length) {
      // P3：真 0 作品与结构变化/风控空清单要分开——GraphQL 已明确返回
      // visionProfilePhotoList（feeds 为空数组）或 SSR 有主页身份/昵称，
      // 才认定作者确实 0 作品，返回空清单建基线；无证据仍抛 parseEmpty，
      // main 短路不计 failStreak、不自动暂停（见 main 检查 catch）。
      const feedConfirmed = pages.some(d => d && Array.isArray(d.feeds));
      if (feedConfirmed || profileFound || nickname) return { items, mpName: nickname || null, emptyConfirmed: true };
      const e = new Error('主页作品清单为空（可能需要登录、页面结构变化或被风控）——可在受控浏览器中打开快手登录后重试');
      e.ksParseEmpty = true;
      console.warn('[kuaishou] fetchProfile 0 items，__APOLLO_STATE__ keys=' + apolloFound);
      throw e;
    }
    // P2（夜审计漏下③）：同 xhs——SSR 首屏缺失只剩 hook 翻页 = 清单缺头部，
    // 标 partial 冻结删帖证据；hook 缺失只剩 SSR 不标（窗口收缩 subs 侧冻结）。
    const partial = !ssr.length;
    return { items, mpName: nickname || null, partial: partial || undefined,
      partialReason: partial ? '快手主页首屏未解析到，本轮清单缺最新一页，不判删帖' : undefined };
  } finally {
    try { win.destroy(); } catch (e) {}
  }
}

module.exports = { fetchProfile, feedsToItems, UA, REFERER, isAllowedUrl };
