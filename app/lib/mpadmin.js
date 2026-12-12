// 公众号历史回溯（公众平台后台路线）：用户用自己的公众号扫码登录 mp.weixin.qq.com 后台，
// 借后台「插入公众号文章超链接」背后的 searchbiz（搜号拿 fakeid）+ appmsgpublish（文章列表）
// 接口分页拉目标号全量历史。增量追更仍走 weread.js 读书路线，本模块只补回溯。
//
// 核心约束：
//   ① 登录态只存 session 分区（persist:mp-admin，Chromium 加密存储）；token 仅驻内存
//      （登录/探活时从后台 URL 捕获，绝不落盘）；Node 侧每次请求前实时从分区拼 Cookie 头，
//      绝不落明文 cookie 文件——与 weread 同纪律。
//   ② 节流闸：同一时刻只放行 1 个后台接口请求，任意两次请求间隔 ≥3s；单日接口请求配额
//      护栏（DAILY_API_CAP）落 state 文件计数，达限熔断显形、次日自动恢复，不盲目重试。
//   ③ 失效/频控判定：base_resp.ret 非 0 按 errmsg 分类——频控类熔断暂停、会话类判过期
//      引导重新扫码；目标号搜不到（关闭「允许搜索」/名称不符）明确报错，不假装成功。
//   ④ 契约校准声明：以下端点/参数为**非官方接口，以实测为准**——字段映射按社区公开资料
//      （wechat-article-exporter 等）实现并逐级回落解析，全部集中在本文件常量区，
//      微信改版只需修这一个文件。尚无真实公众号账号实测（见待实测清单）。
const https = require('https');
const path = require('path');
const { atomicWrite, readJson } = require('./jsonfile');
const { guardRemoteWindow, hostAllowlist } = require('./session_guard');   // P1-1 权限全拒 + 第二批导航/下载中央闸

function electron() { return require('electron'); }   // 惰性：纯函数可 Node 单测

// ---- 契约常量区（⚠ 非官方接口，以实测为准；改版只动这里）----
const PARTITION = 'persist:mp-admin';
const HOME = 'https://mp.weixin.qq.com/';
const isAllowedMpUrl = hostAllowlist(['mp.weixin.qq.com', 'weixin.qq.com']);   // 第二批：隐藏/登录窗主框架域名锁
const ENDPOINTS = {
  // 搜公众号：action=search_biz，query=昵称/微信号；返回 list[{fakeid,nickname,alias,...}]
  searchBiz: (query, token, begin = 0, count = 5) =>
    `https://mp.weixin.qq.com/cgi-bin/searchbiz?action=search_biz&begin=${begin}&count=${count}` +
    `&query=${encodeURIComponent(query)}&token=${encodeURIComponent(token)}&lang=zh_CN&f=json&ajax=1`,
  // 文章列表：sub=list&sub_action=list_ex，fakeid=目标号，begin=偏移，count=每页条数（社区实测 ≤10，取 5 保守）；
  // 返回 publish_page（JSON 字符串）→ publish_list[].publish_info（JSON 字符串）→ appmsgex[] 文章元数据
  appmsgPublish: (fakeid, token, begin = 0, count = 5) =>
    `https://mp.weixin.qq.com/cgi-bin/appmsgpublish?sub=list&search_field=null&begin=${begin}&count=${count}` +
    `&query=&fakeid=${encodeURIComponent(fakeid)}&type=101_1&free_publish_type=1&sub_action=list_ex` +
    `&token=${encodeURIComponent(token)}&lang=zh_CN&f=json&ajax=1`,
};
const PAGE_COUNT = 5;                 // 每页条数（后台单页上限社区实测约 10，取 5 降频控面）
const MIN_GAP_MS = 3000;              // 模块级请求闸：任意两次后台接口请求最小间隔
const DAILY_API_CAP = 200;            // 单日后台接口请求配额护栏（列表 5 条/页 ≈ 1000 篇/日量级）
const API_TIMEOUT_MS = 15000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const SEARCH_CLOSED_REASON = '在公众平台后台搜不到这个公众号：对方可能关闭了「允许搜索」，或订阅名称与公众号昵称不一致。历史回溯无法进行，增量追更不受影响';
const EXPIRED_REASON = '公众平台后台登录已过期，请重新扫码登录';
const RISK_REASON = '公众平台后台接口触发频控，已自动暂停回溯，稍后再试（不要连续重试）';

// ---- base_resp 分类（纯函数，单测覆盖）----
// ret=0 正常；频控类（200013 / errmsg 含 freq/频率/繁忙）→ risk 熔断；
// 会话类（200003 / errmsg 含 session/登录/失效）→ expired 引导重扫；其余普通失败带 errmsg。
function classifyBaseResp(json) {
  const br = (json && (json.base_resp || json.baseResp)) || {};
  const ret = br.ret !== undefined && br.ret !== null ? Number(br.ret) : (json && json.ret !== undefined ? Number(json.ret) : 0);
  const errmsg = String(br.err_msg || br.errmsg || (json && json.errmsg) || '');
  if (!ret) return { ok: true, ret: 0, errmsg };
  if (ret === 200013 || /freq|频率|繁忙|too fast|rate limit/i.test(errmsg)) return { ok: false, kind: 'risk', ret, errmsg };
  if (ret === 200003 || /session|登录|失效|invalid.*token|token.*invalid/i.test(errmsg)) return { ok: false, kind: 'expired', ret, errmsg };
  return { ok: false, kind: 'error', ret, errmsg };
}

// ---- searchbiz 响应 → 候选列表（纯函数，逐级回落）----
function parseSearchBiz(json) {
  const cls = classifyBaseResp(json);
  if (!cls.ok) return { ok: false, kind: cls.kind, reason: cls.kind === 'risk' ? RISK_REASON : cls.kind === 'expired' ? EXPIRED_REASON : `搜号失败（ret=${cls.ret}${cls.errmsg ? ' ' + cls.errmsg : ''}）`, candidates: [] };
  const list = (json && (json.list || json.data || json.result)) || [];
  const candidates = (Array.isArray(list) ? list : []).map(c => ({
    fakeid: String((c && (c.fakeid || c.fakeId || c.id)) || ''),
    nickname: String((c && (c.nickname || c.nick_name || c.name)) || '').slice(0, 40),
    alias: String((c && c.alias) || ''),
  })).filter(c => c.fakeid);
  if (!candidates.length) return { ok: false, kind: 'search-closed', reason: SEARCH_CLOSED_REASON, candidates: [] };
  return { ok: true, candidates, total: Number(json && json.total) || candidates.length };
}

// 候选挑选：昵称精确匹配优先，其次 alias 匹配，都不中返回 null（调用方报错，不乱选第一个防回溯错号）
function pickCandidate(candidates, name) {
  const n = String(name || '').trim();
  if (!n || !Array.isArray(candidates)) return null;
  return candidates.find(c => c.nickname === n) || candidates.find(c => c.alias && c.alias === n) || null;
}

// ---- appmsgpublish 响应 → 文章条目（纯函数，逐级回落）----
// 主形态：{ publish_page: "<json>", base_resp }，publish_page.publish_list[].publish_info 为 JSON 字符串，
// 内含 appmsgex[]。回落形态：publish_list 直接是对象数组 / app_msg_list（旧 appmsg 接口）/ list。
function maybeJson(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch (e) { return null; }
}
function normalizeArticle(a) {
  if (!a || typeof a !== 'object') return null;
  const link = String(a.link || a.url || a.content_url || '').replace(/&amp;/gi, '&');
  const aid = String(a.aid || a.appmsgid || a.appmsg_id || a.id || '');
  if (!link && !aid) return null;
  return {
    aid,
    title: String(a.title || '').slice(0, 120),
    link: link || null,
    cover: String(a.cover || a.cover_img || a.thumb_url || ''),
    digest: String(a.digest || '').slice(0, 200),
    createTime: Number(a.create_time || a.createTime || a.update_time || 0) || 0,
    deleted: !!(a.is_deleted || a.deleted || a.isDeleted),
  };
}
function parsePublishPage(json) {
  const cls = classifyBaseResp(json);
  if (!cls.ok) return { ok: false, kind: cls.kind, reason: cls.kind === 'risk' ? RISK_REASON : cls.kind === 'expired' ? EXPIRED_REASON : `拉取文章列表失败（ret=${cls.ret}${cls.errmsg ? ' ' + cls.errmsg : ''}）`, items: [], total: 0 };
  const rawPage = json && (json.publish_page || json.publishPage);
  const page = maybeJson(rawPage) || json || {};
  // P2：形态不符判 error，不得误标完成——publish_page 在但解析不出/无任何已知列表字段 = 接口改版信号
  const hasListField = ['publish_list', 'publishList', 'app_msg_list', 'list'].some(k => page[k] !== undefined);
  if ((rawPage !== undefined && rawPage !== null && !maybeJson(rawPage)) || !hasListField) {
    return { ok: false, kind: 'parse', reason: '公众号文章列表响应形态异常（接口可能已改版），回溯已中止，未标记完成', items: [], total: 0 };
  }
  let rawList = page.publish_list || page.publishList || page.app_msg_list || page.list || [];
  if (!Array.isArray(rawList)) {
    return { ok: false, kind: 'parse', reason: '公众号文章列表响应形态异常（列表字段非数组），回溯已中止，未标记完成', items: [], total: 0 };
  }
  const items = [];
  for (const entry of rawList) {
    const info = maybeJson(entry && (entry.publish_info || entry.publishInfo)) || entry || {};
    const ex = info.appmsgex || info.appmsg_ex || info.articles || null;
    if (Array.isArray(ex)) { for (const a of ex) { const n = normalizeArticle(a); if (n) items.push(n); } }
    else { const n = normalizeArticle(info); if (n) items.push(n); }
  }
  const total = Number(page.total_count || page.totalCount || page.total || 0) || 0;
  // P2：有原始条目却解析出 0 篇 = 形态不符（全删条目仍有 aid/link 可解析，不在此列）。
  // 空 rawList 是真末页信号（begin 越过末尾时接口回空列表、total_count 仍报总数），
  // 按末页 ok 返回——旧实现 total>0 即判 parse 错，回溯永远走不到完成判定。
  if (!items.length && rawList.length > 0) {
    return { ok: false, kind: 'parse', reason: '公众号文章列表解析为空但响应非空（接口可能已改版），回溯已中止，未标记完成', items: [], total };
  }
  return { ok: true, items, total, rawCount: rawList.length };
}

// 文章链接 → 短链 token（/s/<token>）；长链无 token 返回 null
function linkToken(link) {
  const m = String(link || '').match(/mp\.weixin\.qq\.com\/s\/([A-Za-z0-9_~\-]{4,})/i);
  return m ? m[1] : null;
}
// 与 weread reviewId 同格式的 known id：<mpId>_<token 中 _ 编码为 ~>，增量/回溯共用一套去重键；
// 无 token 时退到 aid 键（mp:<aid>），仍可去重但与读书增量键不互通（诚实边界）。
function knownIdFor(mpId, item) {
  const token = linkToken(item && item.link);
  if (token && mpId) return `${mpId}_${token.replace(/_/g, '~')}`;
  if (item && item.aid) return 'mp:' + item.aid;
  return null;
}
// 回溯计划（纯函数）：按 doneIds（已处置账）与队列已有 URL 判定每条去留。
// P1（2026-12-12 夜审计②）：旧口径按 known 跳过——known 混「基线见过」
// 与「已下载」，基线期见过未下载的文章（至少最新一篇）被静默跳过且
// 回溯报完成、永不补；deletedKnown 同口径把本地没存的记成已存、删帖
// 账本失真。与 subs.backfill 同口径：只跳 doneIds（下载产出记账/用户
// 忽略经 markKnown 落账），knownIds 参数不再采信（传了也忽略，防旧
// 调用方把 known 当已处置）。存量订阅无 doneIds 时首轮回溯全量入队
// 一轮、落账后自愈（与 subs.backfill 存量语义一致）。
// 返回 { enqueue:[{item,knownId}], skippedDone, skippedQueued,
//        deletedDone:[knownId] }（skippedKnown/deletedKnown 为同值别名，
//        兼容旧消费方，语义已是 doneIds 口径）
function planBackfillItems(items, { mpId, doneIds, queuedUrls } = {}) {
  const done = new Set(doneIds || []);
  const queued = new Set(queuedUrls || []);
  const out = { enqueue: [], skippedDone: 0, skippedQueued: 0, deletedDone: [] };
  for (const item of items || []) {
    const kid = knownIdFor(mpId, item);
    if (item.deleted) { if (kid && done.has(kid)) out.deletedDone.push(kid); continue; }
    if (!item.link) continue;
    if (kid && done.has(kid)) { out.skippedDone++; continue; }
    if (queued.has(item.link)) { out.skippedQueued++; continue; }
    out.enqueue.push({ item, knownId: kid });
  }
  out.skippedKnown = out.skippedDone;
  out.deletedKnown = out.deletedDone;
  return out;
}

// cap 窗口（纯函数，复审第二批 P2）：scanned 只计真正新扫过的条目。
// 旧语义 cap 截断页不推进 begin、续跑重扫整页且 scanned 重复计已扫前缀，
// 提高 cap 也被重复计数吃掉、被截断篇目永远补不齐。现以 pageOffset 记
// 当前页内已处理条数（随断点持久化），续跑只取 offset 之后的新条目：
// 返回 { items: 本轮新条目, nextOffset, pageDone: 本页是否扫完, truncated: 是否被 cap 截断 }
// P3 断点位置偏移跳篇：pageOffset 是页内下标，暂停期间有新篇发布/旧篇删除时
// 同一 begin 页内容整体平移，按旧下标续跑会跳过平移进已扫区的新篇（或重复）。
// 锚点 = 上轮最后处理条目的稳定键（aid/link）；续跑先在页内定位锚点，
// 锚点之后才是未扫区。锚点找不到（被删/页形态大变）宁可整页重扫（known/队列
// 去重兜底）也不按偏移跳篇。
function itemAnchorKey(item) {
  if (!item) return null;
  if (item.aid) return 'aid:' + item.aid;
  if (item.link) return 'link:' + item.link;
  return null;
}
function anchorOffset(items, pageOffset, anchor) {
  const list = Array.isArray(items) ? items : [];
  const offset = Math.min(Math.max(0, Math.floor(Number(pageOffset) || 0)), list.length);
  if (!anchor || offset <= 0) return offset;
  const idx = list.findIndex(it => itemAnchorKey(it) === anchor);
  return idx >= 0 ? idx + 1 : 0;
}
function capWindow(items, pageOffset, remainCap) {
  const list = Array.isArray(items) ? items : [];
  const offset = Math.min(Math.max(0, Math.floor(Number(pageOffset) || 0)), list.length);
  const remain = remainCap === Infinity ? Infinity : Math.max(0, Math.floor(Number(remainCap) || 0));
  const slice = remain === Infinity ? list.slice(offset) : list.slice(offset, offset + remain);
  const nextOffset = offset + slice.length;
  return { items: slice, nextOffset, pageDone: nextOffset >= list.length, truncated: nextOffset < list.length };
}

// ---- 节流闸（纯逻辑，可注入时钟单测；同 weread 模式）----
function createThrottleGate(minGapMs = MIN_GAP_MS, now = () => Date.now()) {
  let chain = Promise.resolve();
  let lastStart = -Infinity;
  return {
    run(fn) {
      const exec = async () => {
        const wait = Math.max(0, lastStart + minGapMs - now());
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        lastStart = now();
        return fn();
      };
      const p = chain.then(exec, exec);
      chain = p.then(() => {}, () => {});
      return p;
    },
  };
}
const gate = createThrottleGate();

// ---- 单日配额（纯逻辑，可注入时钟单测）----
function dayKey(nowMs) { const d = new Date(nowMs); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }
function createDailyQuota(cap = DAILY_API_CAP, now = () => Date.now(), initial = null) {
  let day = initial && initial.day ? initial.day : dayKey(now());
  let used = initial && initial.day === dayKey(now()) ? (Number(initial.used) || 0) : 0;
  return {
    tryConsume() {
      const today = dayKey(now());
      if (today !== day) { day = today; used = 0; }
      if (used >= cap) return false;
      used++;
      return true;
    },
    snapshot() { const today = dayKey(now()); return { day: today, used: today === day ? used : 0, cap }; },
  };
}

// ---- 状态与登录态（Electron 侧）----
let STATE_FILE = null;
let _lastSaveError = null, _onSaveError = null;   // P3 旁路保存失败显形（旧静默吞）
function onSaveError(cb) { _onSaveError = typeof cb === 'function' ? cb : null; }
function lastSaveError() { return _lastSaveError; }
let state = { nickname: null, expired: false, riskAt: 0 };
let quota = createDailyQuota();
let _token = null;
let _authGen = 0;        // 登录/登出代际：探活窗口迟到结果不得复活已登出会话
let _probePromise = null;   // 仅驻内存，绝不落盘

function configure({ userData }) {
  STATE_FILE = path.join(userData, 'mpadmin-state.json');
  state = readJson(STATE_FILE, {}, v => v && typeof v === 'object' && !Array.isArray(v));
  if (state.expired === undefined) state.expired = false;
  quota = createDailyQuota(DAILY_API_CAP, () => Date.now(), state.quota || null);
}
function saveState() {
  if (!STATE_FILE) return;
  state.quota = quota.snapshot();
  try { atomicWrite(STATE_FILE, JSON.stringify(state, null, 2)); _lastSaveError = null; return { ok: true }; }
  catch (e) {
    _lastSaveError = e;
    console.warn('[state] 保存失败:', e.message);
    if (_onSaveError) { try { _onSaveError(e); } catch (e2) {} }
    return { ok: false, reason: e.message };
  }
}

async function sessionCookies() {
  try {
    const ses = electron().session.fromPartition(PARTITION);
    const all = await ses.cookies.get({});
    return all.filter(c => /(^|\.)mp\.weixin\.qq\.com$/i.test(c.domain));
  } catch (e) { return []; }
}
async function cookieHeader() {
  return (await sessionCookies()).map(c => `${c.name}=${c.value}`).join('; ');
}
function extractToken(url) {
  const m = String(url || '').match(/[?&#]token=(\d+)/);
  return m ? m[1] : null;
}

// 探活取 token：隐藏窗加载后台首页，已登录会跳到带 token 的 URL；未登录停在扫码页超时返回 null。
// token 只进内存；每次进程启动首次回溯探一次，之后复用。
function probeToken(timeoutMs = 15000) {
  if (_token) return Promise.resolve(_token);
  if (_probePromise) return _probePromise;
  const gen = _authGen;
  _probePromise = new Promise(resolve => {
    let win = null, settled = false;
    const finish = v => {
      if (settled) return; settled = true;
      if (win && !win.isDestroyed()) { try { win.destroy(); } catch (e) {} }
      resolve(gen === _authGen ? v : _token);
    };
    try {
      win = new (electron().BrowserWindow)({
        show: false, width: 900, height: 700,
        webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
    } catch (e) { return finish(null); }
    guardRemoteWindow(win, isAllowedMpUrl);
    const check = () => {
      try {
        const t = extractToken(win.webContents.getURL());
        if (t) { if (gen === _authGen) _token = t; finish(t); }
      } catch (e) {}
    };
    win.webContents.on('did-navigate', check);
    win.webContents.on('did-navigate-in-page', check);
    win.webContents.on('did-finish-load', check);
    win.loadURL(HOME).catch(() => finish(null));
    setTimeout(() => finish(_token), timeoutMs);
  }).finally(() => { _probePromise = null; });
  return _probePromise;
}

async function mpState() {
  const cookies = await sessionCookies();
  return {
    loggedIn: !!_token || cookies.length > 0,
    hasToken: !!_token,
    nickname: state.nickname || null,
    expired: !!state.expired,
    riskAt: state.riskAt || 0,
    quota: quota.snapshot(),
  };
}

async function logout() {
  closeLoginWindow();
  _authGen++; _token = null;
  try {
    const ses = electron().session.fromPartition(PARTITION);
    await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage', 'serviceworkers']  /* P3 夜审计安全④：SW 一并清（合法值无下划线） */ });
  } catch (e) {}
  state = { nickname: null, expired: false, riskAt: 0, quota: quota.snapshot() };
  saveState();
  return { ok: true };
}

// ---- HTTP 层：节流闸 + 配额 + cookie 动态拼装 ----
function rawGet(url) {
  return new Promise(resolve => {
    cookieHeader().then(cookie => {
      https.get(url, {
        headers: { 'Cookie': cookie, 'User-Agent': UA, 'Referer': HOME, 'Accept': 'application/json, text/plain, */*' },
      }, res => {
        let d = '';
        res.on('data', c => { d += c; if (d.length > 2 * 1024 * 1024) { res.destroy(new Error('公众平台接口响应过大')); } });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            const expired = res.statusCode === 301 || res.statusCode === 302;
            return resolve({ ok: false, kind: expired ? 'expired' : 'error', reason: expired ? EXPIRED_REASON : `公众平台接口请求失败（HTTP ${res.statusCode}）` });
          }
          try { resolve({ ok: true, json: JSON.parse(d) }); }
          catch (e) { resolve({ ok: false, kind: 'error', reason: '公众平台接口返回非 JSON（可能已改版，需校准端点）' }); }
        });
        res.on('error', e => resolve({ ok: false, kind: 'error', reason: '网络中断: ' + e.message }));
      }).on('error', e => resolve({ ok: false, kind: 'error', reason: '网络请求失败: ' + e.message }))
        .setTimeout(API_TIMEOUT_MS, function () { this.destroy(new Error('公众平台接口请求超时')); });
    }).catch(e => resolve({ ok: false, kind: 'error', reason: '读取登录态失败: ' + String(e && e.message || e) }));
  });
}

// 统一出口：配额先行（达限直接熔断不发请求），节流闸串行；_get 可注入供离线单测。
async function apiGet(url, _get = rawGet) {
  if (!quota.tryConsume()) {
    return { ok: false, kind: 'quota', reason: `今日公众平台接口请求配额已用完（${DAILY_API_CAP} 次），回溯已暂停，明日自动恢复` };
  }
  saveState();
  return gate.run(() => _get(url));
}

function noteResultKind(kind) {
  if (kind === 'expired') { state.expired = true; _token = null; saveState(); }
  else if (kind === 'risk') { state.riskAt = Date.now(); saveState(); }
}

// 搜号：分页拉候选直到精确命中/拉满 total/上限 4 页（同名号多时首 5 条未必含目标，
// 只查首页会误报「关闭搜索」）。返回 parseSearchBiz 形态；未登录先探 token。
async function searchBiz(name, _get) {
  const token = _get ? 'TEST' : await probeToken();
  if (!token) { noteResultKind('expired'); return { ok: false, kind: 'expired', reason: EXPIRED_REASON, candidates: [] }; }
  const merged = [];
  for (let pageNo = 0; pageNo < 4; pageNo++) {
    const r = await apiGet(ENDPOINTS.searchBiz(name, token, pageNo * 5, 5), _get);
    if (!r.ok) { noteResultKind(r.kind); return { ok: false, kind: r.kind, reason: r.reason, candidates: merged }; }
    const parsed = parseSearchBiz(r.json);
    if (!parsed.ok) {
      if (parsed.kind === 'search-closed' && merged.length) break;
      noteResultKind(parsed.kind); return parsed;
    }
    if (state.expired) { state.expired = false; saveState(); }
    merged.push(...parsed.candidates);
    if (pickCandidate(merged, name)) break;
    if (merged.length >= (parsed.total || merged.length)) break;
    if (parsed.candidates.length < 5) break;
  }
  if (!merged.length) return { ok: false, kind: 'search-closed', reason: SEARCH_CLOSED_REASON, candidates: [] };
  return { ok: true, candidates: merged, total: merged.length };
}

// 拉一页历史列表：返回 parsePublishPage 形态
async function fetchHistoryPage(fakeid, begin, _get) {
  const token = _get ? 'TEST' : await probeToken();
  if (!token) { noteResultKind('expired'); return { ok: false, kind: 'expired', reason: EXPIRED_REASON, items: [], total: 0 }; }
  const r = await apiGet(ENDPOINTS.appmsgPublish(fakeid, token, begin, PAGE_COUNT), _get);
  if (!r.ok) { noteResultKind(r.kind); return { ok: false, kind: r.kind, reason: r.reason, items: [], total: 0 }; }
  const parsed = parsePublishPage(r.json);
  if (!parsed.ok) noteResultKind(parsed.kind);
  else if (state.expired) { state.expired = false; saveState(); }
  return parsed;
}

// ---- 登录窗口（persist:mp-admin 分区；参照 weread 先例）----
let _loginWin = null;
function closeLoginWindow() {
  if (_loginWin && !_loginWin.isDestroyed()) { try { _loginWin.destroy(); } catch (e) {} }
  _loginWin = null;
}
function openLoginWindow() {
  if (_loginWin && !_loginWin.isDestroyed()) { _loginWin.show(); _loginWin.focus(); return Promise.resolve({ ok: false, reason: '登录窗口已打开' }); }
  return new Promise(resolve => {
    let settled = false, poll = null, bail = null;
    const finish = val => {
      if (settled) return; settled = true;
      if (poll) clearInterval(poll);
      if (bail) clearTimeout(bail);
      resolve(val);
    };
    let win;
    try {
      win = new (electron().BrowserWindow)({
        width: 980, height: 760, title: '登录微信公众平台（扫码）', autoHideMenuBar: true,
        webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
    } catch (e) {
      return finish({ ok: false, reason: '登录窗口创建失败: ' + String(e && e.message || e).slice(0, 80) });
    }
    _loginWin = win;
    // 导航限制（第二批中央闸）：只许微信公众平台域名+子框架 https-only+下载全拒+弹窗 deny
    guardRemoteWindow(win, isAllowedMpUrl);
    win.on('closed', () => { _loginWin = null; finish({ ok: false, reason: '登录窗口已关闭' }); });
    win.loadURL(HOME).catch(() => {});
    win.show();
    // 轮询 URL：登录成功跳后台首页且 URL 带 token= 即完成
    poll = setInterval(() => {
      try {
        if (!win || win.isDestroyed()) { finish({ ok: false, reason: '登录窗口已关闭' }); return; }
        const t = extractToken(win.webContents.getURL());
        if (t) {
          _authGen++; _token = t;
          state.expired = false; state.riskAt = 0; saveState();
          finish({ ok: true });
          closeLoginWindow();
        }
      } catch (e) { /* 瞬时失败等下一轮 */ }
    }, 1000);
    bail = setTimeout(() => { if (!settled) { finish({ ok: false, reason: '登录超时（5 分钟未完成扫码），请重试' }); if (_loginWin === win) closeLoginWindow(); } }, 5 * 60 * 1000);
  });
}

module.exports = { onSaveError, lastSaveError,
  configure, mpState, logout, openLoginWindow, closeLoginWindow, probeToken, searchBiz, fetchHistoryPage,
  // 纯函数（离线单测）
  classifyBaseResp, parseSearchBiz, pickCandidate, parsePublishPage, normalizeArticle,
  linkToken, knownIdFor, planBackfillItems, capWindow, itemAnchorKey, anchorOffset, createThrottleGate, createDailyQuota, extractToken, dayKey,
  // 常量
  PARTITION, ENDPOINTS, PAGE_COUNT, isAllowedMpUrl, MIN_GAP_MS, DAILY_API_CAP, SEARCH_CLOSED_REASON, EXPIRED_REASON, RISK_REASON,
};
