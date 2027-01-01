// 订阅管理：UP 主/频道更新即自动下载（M1 核心）
// 策略：
//   B站 UP 主  → 动态 feed API 单次请求（游客 cookie），覆盖图文+视频动态，轻量防风控
//   YouTube 频道 → yt-dlp --flat-playlist --playlist-items 1-5（增量只看最新几条）
//   首次检查只记录 knownIds（不回溯轰炸），之后每轮检查增量入队
//   源头删除感知：knownIds 里的 id 若从最新列表消失 → 标记 sourceDeleted（仅标记，绝不删本地文件）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const netguard = require('./netguard');   // 第二批 SSRF：RSS feed 每跳过闸
const podcastMod = require('./podcast');   // V09-04：JSON Feed 解析 + 播客 enclosure 识别 + 保留 N 期

// ---- 站点检查错峰闸（2026-11-27 X 封号实证）----
// 手动挨个点「追更/恢复追更」走 onlyId 单查，绕过自动轮询的 10 分钟兕底；
// 同站点多订阅连续检查（gallery-dl 每次检查都是独立进程拉时间线，几秒一个）
// = 带 cookie 密集访问 → 站点风控判「不真实行为」封号。
// 手动单查与自动轮询统一吃闸：敏感站 60s / 其余 15s（同 host 记上次检查时刻）。
const CHECK_GAP_SENSITIVE = 60 * 1000;
const CHECK_GAP_DEFAULT = 15 * 1000;
// 敏感名单：登录态强风控站点（新增按需追加，host 后缀精确匹配）
const SENSITIVE_HOSTS = /(^|\.)(x\.com|twitter\.com|pixiv\.net|instagram\.com|weibo\.com|weibo\.cn)$/i;
// ===== A1 删帖证据状态机（2026-12-10，外部审计 P0-1 收编）=====
// 证据分级：连续缺席 <3 轮 = 疑似消失（橙，带轮数/时间）；≥3 轮且观察期内仍缺席 = 确认删除（红）。
// 观察期 30 分钟（约 3 轮检查）：id 滑出 lastSeen 窗口后观察不中断，过期清除防「自然滑出」误判。
// 部分返回轮（拉回 < 上轮 60%）证据冻结：不计数也不累加——「宁可漏报也不误报」。
// 1.6 确认要求：≥3 轮 且 firstMissingAt→now 跨度 ≥2h（手动连查不能快速确认）；
// 观察过期与订阅间隔挂钩：max(30min, interval*2.5)，60 分钟间隔也能走到确认。
const GONE_CONFIRM_SPAN_MS = 2 * 60 * 60 * 1000;
function goneObserveMs(sub) {
  const intervalMs = (Number(sub && sub.intervalMin) > 0 ? Number(sub.intervalMin) : 10) * 60 * 1000;
  return Math.max(GONE_OBSERVE_MS, Math.floor(intervalMs * 2.5));
}
function _normGsEntry(e, nowMs) {
  // 旧格式 {n,t}：t 是最近缺席时刻，作 firstMissingAt 的保守下界（跨度只会低估）
  const first = Number(e && (e.firstMissingAt || e.t)) || nowMs;
  const last = Number(e && (e.lastMissingAt || e.t)) || first;
  return { n: Math.max(0, Number(e && e.n) || 0), t: last, firstMissingAt: first, lastMissingAt: last,
    windowSize: (e && e.windowSize) || null, authState: (e && e.authState) || null };
}
function judgeGone(sub, items, nowMs, opts = {}) {
  const known = new Set(sub.known || []);
  const fresh = items.filter(it => !known.has(it.id));
  const visible = new Set(items.map(it => it.id));
  const gone = [];
  const goneAtNew = {};
  const rounds = {};
  const confirmRounds = opts.confirmRounds || GONE_CONFIRM_ROUNDS;
  const confirmSpanMs = opts.confirmSpanMs !== undefined ? opts.confirmSpanMs : GONE_CONFIRM_SPAN_MS;
  // 复活：账本里已确认删除的 id 再次可见 → revived（调用方写 retraction 事件派生撤销）
  const goneEv = sub.goneEvents || [];
  const goneLatest = new Map();
  for (const e of goneEv) if (e && e.id) goneLatest.set(e.id, e.type || 'gone');
  const revived = [];
  const revSeen = new Set();
  for (const e of goneEv) {
    if (!e || !e.id || revSeen.has(e.id)) continue;
    revSeen.add(e.id);
    if (goneLatest.get(e.id) !== 'retracted' && visible.has(e.id)) revived.push(e.id);
  }
  if (sub.kind === 'rss' || sub.kind === 'weread') {
    return { fresh, gone, goneAtNew, rounds, suspected: {}, gs: {}, blocked: false, revived };
  }
  const gs = {};
  for (const id of Object.keys(sub.goneSeen || {})) gs[id] = _normGsEntry(sub.goneSeen[id], nowMs);
  const partial = !!items.partial || items.length < (sub.lastSeen || []).length * 0.6;   // P2：引擎明示部分失败（gdl code!==0 残缺清单）同样冻结 gone 证据
  if (partial) {
    // 部分返回轮证据冻结：不计数不累加（调用方同时不得覆盖 lastSeen 基线）
    const suspected = {};
    for (const id of Object.keys(gs)) if (gs[id].n >= 1) suspected[id] = { ...gs[id] };
    return { fresh, gone, goneAtNew, rounds, suspected, gs, blocked: true, revived };
  }
  let candidates;
  let displacementExplained = new Set();
  let shrinkFrozen = 0;
  if (sub.kind === 'bili-collection') {
    candidates = [...known].filter(id => !visible.has(id));
  } else {
    // P2（v0.4.5 审查第三批①）：位移解释必须按位置算，不能按 fresh 数量抵扣。
    // 旧实现 candidates = missing.slice(0, missing.length - fresh.length)：
    // 中间条目被删 + 同轮有新帖时，missing=[被删条目]、fresh=1 → 候选被抵成
    // 空集，删帖被 fresh 位移掩盖、永远进不了证据账本。
    // 位置模型（清单最新在前，与 latestCut 同假设）：位移只挤出窗口尾部——
    // missing 中其后仍有可见旧条目的（非尾部缺席）不可能是位移，一律候选；
    // 尾部连续缺席才可能被位移解释，解释额度 = 入窗新条目（fresh，或插入
    // 可见旧条目之前的已知条目）− 尾部拉入的已知旧条目（删帖把窗口外旧
    // 条目拉进尾部，本身就是删帖证据，要扣回解释额度）。窗口收缩不作解释：
    // 小作者删最老条目时清单同步变短，拿收缩抵扣会永久掩盖；截断返回的
    // 尾部缺席下一轮完整清单会复活清账，3 轮/2h 确认门槛兜底误报。
    // 额度内的尾部缺席与纯位移不可区分（宁可漏报也不误报）：证据冻结、
    // 不计数不续期，观察期届满自然清除（P3 续期误报修复语义保留）。
    const lastSeen = sub.lastSeen || [];
    const lastSeenSet = new Set(lastSeen);
    let suffixStart = lastSeen.length;
    while (suffixStart > 0 && !visible.has(lastSeen[suffixStart - 1])) suffixStart--;
    const nonSuffixMissing = lastSeen.slice(0, suffixStart).filter(id => !visible.has(id));
    const suffixMissing = lastSeen.slice(suffixStart);
    let lastVisibleOldIdx = -1;
    items.forEach((it, i) => { if (lastSeenSet.has(it.id)) lastVisibleOldIdx = i; });
    let displacing = 0, pulledInKnown = 0;
    items.forEach((it, i) => {
      if (lastSeenSet.has(it.id)) return;   // 窗口内旧条目，不占新槽位
      if (!known.has(it.id) || i < lastVisibleOldIdx) displacing++;
      else pulledInKnown++;   // 已知旧条目出现在尾部 = 被删帖/窗口扩大拉入
    });
    let explainedN = Math.min(suffixMissing.length, Math.max(0, displacing - pulledInKnown));
    // P2（夜审计漏下③）：小红书/快手/知乎是滚动窗口抓取（items.windowVariable），
    // 每轮窗口深度随滚动/hook 命中浮动——窗口收缩造成的尾部缺席与删帖不可区分，
    // 旧实现抓取器不标 partial，收缩量被当删帖证据累加、3 轮后误报确认删除。
    // 窗口型订阅：收缩量（lastSeen 长 − 本轮长）解释同等数量的尾部缺席（冻结
    // 不计数，shrinkFrozen 显形）；中间缺席（非尾部）与删帖拉入旧条目
    // （pulledInKnown 抵扣后仍有候选）照常判——只降尾部删帖灵敏度，不关检测。
    if (items.windowVariable && items.length < lastSeen.length) {
      shrinkFrozen = Math.max(0, Math.min(suffixMissing.length - explainedN, lastSeen.length - items.length));
      explainedN += shrinkFrozen;
    }
    displacementExplained = new Set(suffixMissing.slice(suffixMissing.length - explainedN));
    candidates = [...nonSuffixMissing, ...suffixMissing.slice(0, suffixMissing.length - explainedN)];
  }
  const observeMs = goneObserveMs(sub);
  const counted = new Set();
  for (const id of candidates) {
    const prev = gs[id] || { n: 0, firstMissingAt: nowMs };
    gs[id] = { n: prev.n + 1, t: nowMs, firstMissingAt: prev.firstMissingAt || nowMs, lastMissingAt: nowMs,
      windowSize: items.length, authState: opts.authState || prev.authState || null };
    counted.add(id);
  }
  for (const id of Object.keys(gs)) {
    if (visible.has(id)) { delete gs[id]; continue; }   // 疑似阶段复活即清除
    if (counted.has(id)) continue;
    if (displacementExplained.has(id)) {
      if (nowMs - (gs[id].lastMissingAt || 0) > observeMs) delete gs[id];   // 冻结不续期，届满清除
      continue;
    }
    if (nowMs - (gs[id].lastMissingAt || 0) <= observeMs) {
      gs[id].n++; gs[id].t = nowMs; gs[id].lastMissingAt = nowMs; gs[id].windowSize = items.length;
    } else delete gs[id];   // 观察过期（与间隔挂钩，见 goneObserveMs）
  }
  for (const id of Object.keys(gs)) {
    if (gs[id].n >= confirmRounds && nowMs - gs[id].firstMissingAt >= confirmSpanMs) {
      gone.push(id);
      goneAtNew[id] = gs[id].firstMissingAt;
      rounds[id] = gs[id].n;
      delete gs[id];
    }
  }
  const suspected = {};
  for (const id of Object.keys(gs)) if (gs[id].n >= 1) suspected[id] = { ...gs[id] };
  return { fresh, gone, goneAtNew, rounds, suspected, gs, blocked: false, revived, shrinkFrozen };
}
const GONE_CONFIRM_ROUNDS = 3;
const GONE_OBSERVE_MS = 30 * 60 * 1000;

// ===== 清单语义（2026-12-14 大项目批次②，调研 favorites-collections §2）=====
// 作者订阅 vs 用户自选清单不是同一种东西：清单条目消失多为用户自己移出，
// 绝不能套 goneEvents「源头已删」账本。collection 语义下消失只记独立的
// removedEvents「已移出清单」（中性文案、永不删本地文件）；空清单/partial
// 冻结移除判定（cookie 失效拉空 ≠ 整夹移除）；私有清单绑 owner 换号暂停。
const COLLECTION_KINDS = new Set(['bili-collection', 'bili-favorites', 'bili-watchlater', 'youtube-playlist']);
const COLLECTION_DEFAULT_INTERVAL_MIN = 60;   // 清单只在用户动手时变，60 分钟默认（可调 30/60/手动=-1）
const REMOVED_CONFIRM_ROUNDS = 2;             // 完整清单连续 2 轮缺席才落账（防一次残缺返回误报）
const REMOVED_CONFIRM_SPAN_MS = 30 * 60 * 1000;   // P2 removed 确认无时间跨度：手动连点两轮几秒确认不可，须跨 ≥30 分钟（清单间隔档 30/60 自然满足）
const EMPTY_CONVERGE_ROUNDS = 3;              // P2 合法清空永不收敛：连续 3 轮空清单且跨 ≥2h 视为真清空，落 removed 账
const EMPTY_CONVERGE_SPAN_MS = 2 * 60 * 60 * 1000;
function listSemanticsOf(sub) {
  if (sub && (sub.listSemantics === 'collection' || sub.listSemantics === 'author')) return sub.listSemantics;
  return COLLECTION_KINDS.has(sub && sub.kind) ? 'collection' : 'author';
}
function isCollectionSub(sub) { return listSemanticsOf(sub) === 'collection'; }
// 移除派生状态：removedEvents append-only（removed/readded），最新事件决定当前状态
// 2026-12-19 二轮性能：WeakMap 绑定已派生的 removedEvents 数组引用——同一份账本多次读
// （list() 每次 IPC、judgeCollection 每轮检查）不再重复 O(事件数) 重算。
const _removedCacheRef = new WeakMap();
function deriveRemovedState(s) {
  const ev = s.removedEvents || [];
  const latest = new Map();
  for (const e of ev) if (e && e.id) latest.set(e.id, e);
  const removedIds = [...latest.values()].filter(e => e.type === 'removed').map(e => e.id);
  s.removedIds = removedIds;
  s.removedCount = removedIds.length;
  _removedCacheRef.set(s, ev);
  return removedIds;
}
function removedIdsOf(s) {
  const ev = s.removedEvents || [];
  if (Array.isArray(s.removedIds) && _removedCacheRef.get(s) === ev) return s.removedIds;
  return deriveRemovedState(s);
}
// P2 账本截断丢账：append-only 账本超上限旧实现 slice(-5000) 丢最旧——
// 若最旧恰是某 id 的最新事件（removed/gone 后再无事件），派生状态里它
// 直接消失（removedCount 回退、条目被重新判移出）。压实：每 id 最新事件
// 必留，剩余配额留最新历史；最新事件本身超配额时留最近的并计数 dropped
// 显形（调用方据此抬计数下限，不静默）。
function compactLedger(events, cap = 5000) {
  const ev = Array.isArray(events) ? events : [];
  if (ev.length <= cap) return { events: ev, dropped: 0 };
  const latestIdx = new Map();
  ev.forEach((e, i) => { if (e && e.id) latestIdx.set(e.id, i); });
  const keep = new Set(latestIdx.values());
  let dropped = 0;
  if (keep.size > cap) {
    const sorted = [...keep].sort((a, b) => a - b);
    dropped = keep.size - cap;
    for (const i of sorted.slice(0, dropped)) keep.delete(i);
  } else {
    for (let i = ev.length - 1; i >= 0 && keep.size < cap; i--) keep.add(i);
    dropped = ev.length - keep.size;
  }
  return { events: ev.filter((_, i) => keep.has(i)), dropped };
}
// 清单判定纯函数：全量 diff（任意排序/中间插入不漏），与 judgeGone 严格分离。
// fresh = 未见过的新条目 + 移出后加回且从未下载成功（不在 doneIds）的条目；
// 已下载过的加回只撤销移除标记、不重下。blocked=本轮冻结移除判定
// （partial/总数对不上/空清单），fresh 仍可入队（与 partial 既有语义一致）。
// ---- V07-08a 清单改名识别（纯函数，接线侧显式合并）：ids 不变但标题变化 → 审计事件 ----
// 语义：改名不是移出——绝不影响 removedEvents/removedCount，不误删口径完全无关。
// 空标题与 feed 兜底名「未命名文章」不记录不比对（占位名来回跳不算改名）；
// 首见条目只落 titleMap 静默记名。事件账本 renameEvents append-only 封顶 300。
const RENAME_EVENTS_CAP = 300;
function _isBlankTitle(t) { const s = String(t == null ? '' : t).trim(); return !s || s === '未命名文章'; }
function detectRenames(sub, items, nowMs) {
  const at = nowMs || Date.now();
  const prev = (sub && sub.titleMap && typeof sub.titleMap === 'object') ? sub.titleMap : {};
  const next = {};
  const events = [];
  for (const it of (Array.isArray(items) ? items : [])) {
    if (!it || !it.id) continue;
    const title = String(it.text != null && it.text !== '' ? it.text : (it.title || '')).trim();
    if (_isBlankTitle(title)) {   // 瞬时空标题（feed 故障/占位）：保留旧值不擦知识，否则恢复后真改名漏报
      const pv = prev[it.id];
      if (pv !== undefined && !_isBlankTitle(pv)) next[it.id] = pv;
      continue;
    }
    next[it.id] = title;
    const old = prev[it.id];
    if (old === undefined || _isBlankTitle(old) || old === title) continue;   // 首见/旧占位/未变
    events.push({ id: it.id, at, type: 'renamed', from: old, to: title });
  }
  return { events, titleMap: next };
}
function mergeRenames(sub, ren) {
  if (!ren) return 0;
  const ev = (sub.renameEvents || []).concat(ren.events).slice(-RENAME_EVENTS_CAP);
  sub.renameEvents = ev;
  // titleMap 并集合并（旧键保留）：partial/空冻结/增量窗口轮本轮只见到子集，
  // 不在场的条目不是消失了——全量替换会把它们的旧标题擦掉，后续真改名按「首见」静默漏报。
  // 上界=历史见过条目数（与 known 同级），可接受。
  const prev = (sub.titleMap && typeof sub.titleMap === 'object') ? sub.titleMap : {};
  sub.titleMap = { ...prev, ...(ren.titleMap || {}) };
  return ren.events.length;
}

function judgeCollection(sub, items, nowMs, opts = {}) {
  const known = new Set(sub.known || []);
  const done = new Set(sub.doneIds || []);
  const visible = new Set(items.map(it => it.id));
  const removedNow = new Set(removedIdsOf(sub));
  // 失效条目（源头已删/转私有，清单里留占位）：算可见（不判移出）、不入队重试下载，
  // 单独报 invalid 显形——与「用户移出清单」是两种事，不混账（批次③④）
  const invalid = [...new Set(items.filter(it => it.unavailable).map(it => it.id))];
  const freshSeen = new Set();
  const fresh = items.filter(it => !it.unavailable && (!known.has(it.id) || (removedNow.has(it.id) && !done.has(it.id)))
    && !freshSeen.has(it.id) && freshSeen.add(it.id));
  const readded = [...removedNow].filter(id => visible.has(id));
  // partial 只信解析层标记：totalCount 是源站条数（含重复条目/失效占位），
  // 与去重后 items.length 比会把「同一视频在 PL 里出现两次」的完整清单
  // 永久误判截断、移除判定永远冻结。截断判定在 parseYtDlpPlaylist 用
  // raw entries 数完成。
  const partial = !!items.partial;
  const emptyFreeze = items.length === 0 && known.size > 0;   // 空清单+此前非空=强 partial 信号（登录失效）
  const rs = {};
  for (const id of Object.keys(sub.removedSeen || {})) rs[id] = { ...sub.removedSeen[id] };
  if (emptyFreeze && !partial) {
    // P2 合法清空永不收敛：用户真把清单清空时旧实现每轮 emptyFreeze 永久
    // 冻结，removed 账永不落、removedCount 永假。连续多轮空且跨度足够
    // （登录失效通常伴随报错/恢复，手动连点凑不出跨度）→ 判定真清空，
    // 全部 known 落 removed（移出≠删帖，条目回来走 readded 撤销）。
    const streak = (Number(sub.emptyStreak) || 0) + 1;
    const firstEmptyAt = Number(sub.firstEmptyAt) || nowMs;
    if (streak >= EMPTY_CONVERGE_ROUNDS && nowMs - firstEmptyAt >= EMPTY_CONVERGE_SPAN_MS) {
      const removed = [...known].filter(id => !removedNow.has(id));
      return { fresh, removed, readded, invalid, suspected: {}, rs: {}, blocked: false,
        emptyStreak: streak, firstEmptyAt, emptied: true };
    }
    return { fresh, removed: [], readded, invalid, suspected: rs, rs, blocked: true,
      blockReason: 'empty', emptyStreak: streak, firstEmptyAt };
  }
  if (partial || emptyFreeze) {
    return { fresh, removed: [], readded, invalid, suspected: rs, rs, blocked: true,
      blockReason: emptyFreeze ? 'empty' : 'partial',
      emptyStreak: emptyFreeze ? (Number(sub.emptyStreak) || 0) + 1 : 0,
      firstEmptyAt: emptyFreeze ? (Number(sub.firstEmptyAt) || nowMs) : 0 };
  }
  const confirmRounds = opts.confirmRounds || REMOVED_CONFIRM_ROUNDS;
  const removed = [];
  for (const id of known) {
    if (visible.has(id) || removedNow.has(id)) { delete rs[id]; continue; }
    const prev = rs[id] || { n: 0, firstMissingAt: nowMs };
    rs[id] = { n: prev.n + 1, firstMissingAt: prev.firstMissingAt || nowMs, lastMissingAt: nowMs };
    // P2 确认须轮数+跨度双满足（同 gone 证据机口径）：跨度未到继续疑似
    const spanMs = opts.confirmSpanMs !== undefined ? opts.confirmSpanMs : REMOVED_CONFIRM_SPAN_MS;
    if (rs[id].n >= confirmRounds && nowMs - rs[id].firstMissingAt >= spanMs) { removed.push(id); delete rs[id]; }
  }
  for (const id of Object.keys(rs)) if (!known.has(id)) delete rs[id];
  return { fresh, removed, readded, invalid, suspected: rs, rs, blocked: false, emptyStreak: 0, firstEmptyAt: 0 };
}
// 首次添加三选一计划（条数预检后给 UI）：全部/最近N/只追新增。
// 大清单（>500）全部下载需二次确认标记，防一键入队几千任务打爆队列/风控。
// owner 闸（纯函数）：bind=首次绑定 / ok=一致或无从比对 / mismatch=换号暂停
// P1 owner 命名空间未证：items.ownerId 来自 yt-dlp uploader_id/channel_id，
// 各提取器形态不一（B站可能是 uid 数字、也可能是昵称；YouTube 是 UC 频道
// id）。拿昵称与绑定 uid 比对必然 mismatch→永久暂停；拿昵称绑 owner 又
// 毫无换号保护价值。只认「可比形态」：B站系纯数字 uid、YouTube 频道 id
// 形态（UC 开头或无空格无 CJK 的 id 串）。不可比 → ok（靠空清单/swap
// 启发式兜底），绝不 bind、绝不 mismatch。
function ownerIdUsable(kind, id) {
  const v = String(id == null ? '' : id).trim();
  if (!v || v.length > 100) return false;
  if (kind === 'youtube-playlist') return /^UC[\w-]{10,}$/.test(v) || /^[A-Za-z0-9_-]{6,}$/.test(v);
  return /^\d+$/.test(v);   // bili-collection/favorites/watchlater：uid 数字
}
function ownerGate(sub, items) {
  const incoming = items && items.ownerId;
  if (!ownerIdUsable(sub && sub.kind, incoming)) return 'ok';
  if (!sub.ownerId) return 'bind';
  if (!ownerIdUsable(sub.kind, sub.ownerId)) return 'bind';   // 存量绑的是不可比形态（昵称等）：用可比 id 重新绑定
  return String(sub.ownerId) !== String(incoming).trim() ? 'mismatch' : 'ok';
}
// WL/LL 换号启发式（批次④）：无 owner id 可见，只能靠清单突变——
// 与 known 零重叠 + 条数剧变（<一半或 >两倍）→ 疑似换号，暂停询问，
// 绝不把整表差异当增删执行。普通 PL 公开列表不套（内容本就可整表更换）。
function detectListSwap(sub, items) {
  if (!sub || sub.kind !== 'youtube-playlist') return false;
  if (sub.subtype !== 'watchlater' && sub.subtype !== 'liked') return false;
  if (!sub.baselined || !(sub.known || []).length || !items || !items.length) return false;
  const known = new Set(sub.known);
  const overlap = items.filter(it => known.has(it.id)).length;
  // P1 WL/LL 换号绕过：旧启发式要求条数剧变（<一半或 >两倍），换到一个
  // 条数相近的账号整表误入队；留 1 条重叠也绕过。现：零重叠且双方条数
  // 足够（≥5，排除小清单合法整表更换）即疑似，与条数比无关，partial
  // 清单同样判（残缺清单 fresh 照样入队，暂停才挡得住）；大清单近乎
  // 零重叠（双向 <10%）同样疑似。误暂停代价=用户确认一次，远小于整表误下。
  if (overlap === 0 && known.size >= 5 && items.length >= 5) return true;
  if (known.size >= 20 && items.length >= 20
    && overlap / known.size < 0.1 && overlap / items.length < 0.1) return true;
  if (overlap > 0) return false;
  if (items.partial) return false;
  const ratio = items.length / known.size;
  return ratio < 0.5 || ratio > 2;
}
function collectionFirstPlan(total, opts = {}) {
  // P2 首选 total 低估绕确认：total 可能来自去重/剔失效后的 items.length，
  // 源站总数（playlist_count，含重复/失效占位）更大时以大者为准，
  // >500 二次确认不被低估绕过。
  const n = Math.max(0, Math.floor(Number(total) || 0),
    Math.floor(Number(opts.totalCount) || 0), Math.floor(Number(opts.rawCount) || 0));
  return {
    total: n,
    options: [
      { key: 'all', label: `下载现有全部（${n} 条）`, maxBackfill: 0, needsConfirm: n > 500 },
      { key: 'recent', label: '只下载最近 50 条', maxBackfill: 50, needsConfirm: false },
      { key: 'newOnly', label: '只追踪今后新增', maxBackfill: -1, needsConfirm: false },
    ],
    defaultKey: 'all',
  };
}

function checkGapHost(url) { try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; } }
function checkGapMs(url, lastAt, now) {
  const host = checkGapHost(url);
  if (!host) return 0;
  const gap = SENSITIVE_HOSTS.test(host) ? CHECK_GAP_SENSITIVE : CHECK_GAP_DEFAULT;
  const elapsed = now - (lastAt || 0);
  return elapsed >= gap ? 0 : gap - elapsed;
}

// 平台化引擎文件名：win 加 .exe，mac/linux 裸名
function exe(n) { return process.platform === 'win32' ? n + '.exe' : n; }
const https = require('https');
const { spawn } = require('child_process');
const { atomicWrite, readJson } = require('./jsonfile');
const sstore = require('./sqlite_store');
const { TolerantDecoder } = require('./dec');   // #46⑤ 引擎输出 UTF-8 优先、GBK 回退容错解码
const { isFeedUrl } = require('./identify');   // feed 链接识别（单一事实源，与 identify.js 共用同一套模式）
const { cookieBrowserWarning } = require('./browsercookies');   // 浏览器登录态预警（Windows 文件锁根因见该文件头注释）
const { ytDlpProxyArgs, gdlProxyArgs } = require('./proxyargs');   // 带凭据代理不进 argv（P3）
const procreg = require('./procregistry');   // 退出只杀登记 PID（P2）
const guestFallback = require('./guest_fallback');   // 游客回落分类器+按站 hasAuth（与 queue 共用口径）

// 订阅名清洗（审查第二批 P2 路径穿越）：名字会被拼进下载子目录路径（openFolder/
// goneFilesOf），恶意 RSS 标题/导入名如 ..\..\evil.exe 可越界。剥路径分隔符与控制符、
// 去首尾点/空格（Windows 尾随点等价），纯点名归空由调用方兜底。
function sanitizeSubName(name) {
  return String(name || '')
    .replace(/[\\/\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 40)
    .replace(/[.\s]+$/g, '');
}

let COOKIE = null;
let BIN = null;
const { createResolver } = require('./engine_paths');   // P1-10 统一 pick（engines 优先）
const _resolver = createResolver();
function pickEngine(name) { return _resolver.pick(name); }
let FILE = null;
let PROXY = null;
let GDL_CFG = null;   // gallery-dl 配置：stdout/stderr 强制 UTF-8（否则韩/日/emoji 被内部替换成字面 '???',环境变量救不回）
let PIXIV_AUTH = null;   // pixiv-auth.json：OAuth refresh_token 存放处（cookie 对 Pixiv 完全无效，见 lib/pixivauth.js）
let PIXIV_CFG = null;    // gdl-pixiv.json：gallery-dl 的 refresh-token 配置（授权后由 pixivauth 写入）
let COOKIE_BROWSER = ''; // 浏览器登录态来源（''=用 cookies.txt；chrome/edge/firefox/brave=引擎 --cookies-from-browser 直读，主程序经 setCookieBrowser 热更）
let BILI_LINE = ''; // B站 CDN/线路手动选线（''=自动；baidu/tencent/aliyun/wscloud/huawei=国内 CDN 线路枚举，经 --extractor-args "bilibili:cdn=<值>" 透传，主程序经 setBiliLine 热更）
let subs = [];
// S1 第二增量：driver='sqlite' 时订阅行级落 SQLite（subs 表，k=sub.id，seq 保序）。
// subs.json 只读保留为回滚快照（显式 flushJsonSnapshot() 刷新：before-quit/备份前）。
// 迁移口径：表空且 JSON 有货 → 无损导入；表非空 → DB 是主存储（JSON 视为过期快照不读）。失败如实回落 JSON。
let _rows = null;
let _persisted = new Map();   // SQLite 模式：id → 上次落库 JSON 串（脏行增量写基线）

// M-A5 公众号追更：weread 抓取器由 main.js 注入（subs.js 不硬依赖 electron 侧 weread 模块，
// 保持离线可测；签名 fetcher(sub, pages) → Promise<items[{id,type:'feed',text,url}]>）
let _wereadFetch = null;
function setWereadFetcher(fn) { _wereadFetch = typeof fn === 'function' ? fn : null; }
let _xhsFetch = null;
function setXhsFetcher(fn) { _xhsFetch = typeof fn === 'function' ? fn : null; }
let _ksFetch = null;
function setKsFetcher(fn) { _ksFetch = typeof fn === 'function' ? fn : null; }
let _zhihuFetch = null;
function setZhihuFetcher(fn) { _zhihuFetch = typeof fn === 'function' ? fn : null; }
// 清单/gdl 拉取注入点（同 weread/xhs 模式）：离线 evals 验证 owner/swap
// 闸、readded 时序、partial 基线推进，不打真站点。签名同 fetchViaYtDlp/
// fetchViaGdl：(url, maxItems) → Promise<items>。
let _collectionFetch = null;
function setCollectionFetcher(fn) { _collectionFetch = typeof fn === 'function' ? fn : null; }
let _gdlFetch = null;
function setGdlFetcher(fn) { _gdlFetch = typeof fn === 'function' ? fn : null; }

function configure({ binDir, cookiePath, file, enginesDir, driver }) {
  BIN = binDir; COOKIE = cookiePath; FILE = file;
  _resolver.configure({ bundledDir: binDir, enginesDir: enginesDir || null });
  subs = readJson(FILE, [], Array.isArray).filter(s => s && typeof s === 'object' && !Array.isArray(s));
  for (const s of subs) { if (!Array.isArray(s.known)) s.known = []; }
  // S1 双驱动：JSON 读入后、迁移清洗前决定主存储——DB 非空则整表覆盖内存（JSON 是过期快照），
  // DB 空则把 JSON 迁入；后续 ID 修复/间隔/基线/形态迁移对最终态统一生效，两条路径行为一致。
  if (_rows) { try { _rows.close(); } catch (e) {} }   // 重开前关旧连接（Windows 文件锁 + 连接泄漏）
  _rows = null;
  if (driver === 'sqlite') {
    if (!sstore.sqliteAvailable()) console.warn('[subs] driver=sqlite 但 node:sqlite 不可用，回落 JSON');
    else {
      try {
        _rows = sstore.openRows(String(FILE || '').replace(/\.[^.\\/]+$/, '') + '.db', { table: 'subs' });
        // P1 迁移标记（2026-12-19）：只首次打开且 DB 空才从 subs.json 导入一次；清空后重启不回导。
        if (sstore.getMeta(_rows.db, 'imported') !== '1') {
          if (_rows.count() === 0) {
            const entries = subs.filter(s => s && s.id).map(s => [String(s.id), s]);
            if (entries.length) _rows.reconcile(entries);
          }
          sstore.setMeta(_rows.db, 'imported', '1');
        }
        // DB 是权威主存储：即使 0 行也必须覆盖内存（空队列/清空后不得回读过期 subs.json）
        subs = _rows.rowsOut().map(([, s]) => s).filter(s => s && typeof s === 'object' && !Array.isArray(s));
        for (const s of subs) { if (!Array.isArray(s.known)) s.known = []; }
        // 脏行增量写基线（DB 当前态；后续 configure 内迁移改动会被 save() 差异捕获）
        _persisted = new Map();
        for (const s of subs) { if (s && s.id) { try { _persisted.set(String(s.id), JSON.stringify(s)); } catch (e) {} } }
      } catch (e) { if (_rows) { try { _rows.close(); } catch (e2) {} } _rows = null; _persisted = new Map(); console.warn('[subs] SQLite 打开/迁移失败，回落 JSON:', e.message); }
    }
  }
  // 小红书订阅检查频率下限迁移（旧数据 intervalMin=0 → 30）：小红书检查走隐藏窗加载页面，
  // 10 分钟一轮风控风险高（报告评估 2026-11-19），与 weread 读书接口同红线待遇
  let migrated = false;
  const seenIds = new Set();
  for (const s of subs) {
    if (!s.id || seenIds.has(s.id)) { s.id = newSubId(); migrated = true; }
    seenIds.add(s.id);
  }
  for (const s of subs) {
    if ((s.kind === 'xhs-user' || s.kind === 'kuaishou-user' || s.kind === 'zhihu-user') && (!Number.isFinite(s.intervalMin) || s.intervalMin < 30)) { s.intervalMin = 30; migrated = true; }
  }
  // P1-6 基线标记迁移：存量订阅 checked>0 说明已成功检查过（基线已建，哪怕当时作者
  // 0 帖 known=[]）→ baselined=true，之后首批新内容走增量下载，不再被空清单基线吞掉。
  // checked=0 的从未成功检查，仍待首检建基线。
  for (const s of subs) {
    if (s.baselined === undefined) { s.baselined = (Number(s.checked) || 0) > 0; migrated = true; }
  }
  // 存量订阅名路径穿越清洗（P2）：旧数据/导入包里的分隔符名就地剥掉并落盘
  for (const s of subs) {
    const clean = sanitizeSubName(s.name);
    if (clean && clean !== s.name) { s.name = clean; migrated = true; }
  }
  // P2 存量订阅无形态迁移 + P0#3 存量 SSRF 收口：旧版订阅缺
  // listSemantics/gdlForm/manualOnly/fid/subtype/ownerId 等形态字段，
  // 且 url 是用户原串（可能已被植入冒认 host）。启动时逐条按现行
  // classify 复检：补形态字段、canonical 化 url、manualOnly 风险门控
  // 落地（间隔收 -1）；kind 被旧误判（如收藏夹存成 bilibili）则纠正
  // kind 并重置基线（只记不下防整夹洪水，doneIds 保留）；复检不过的
  // （冒认 host/形态非法）标记 invalidUrl 并暂停，巡检不再自动 GET。
  for (const s of subs) {
    if (s.kind === 'weread' || !s.url) continue;
    const c = classify(s.url);
    if (!c || c.needFid || c.ambiguous) {
      if (!s.invalidUrl) { s.invalidUrl = true; s.userPaused = true; migrated = true; }
      continue;
    }
    if (s.invalidUrl) { delete s.invalidUrl; migrated = true; }
    if (c.kind !== s.kind) {
      s.kind = c.kind; s.baselined = false; s.checked = 0; s.known = [];
      delete s.baselinePending; delete s.baselineAnchorId; migrated = true;
    }
    if (c.url && c.url !== s.url) { s.url = c.url; migrated = true; }
    for (const k of ['uid', 'handle', 'fid', 'subtype', 'listId', 'gdlForm']) {
      if (c[k] != null && s[k] !== c[k]) { s[k] = c[k]; migrated = true; }
    }
    const sem = COLLECTION_KINDS.has(s.kind) ? 'collection' : 'author';
    if (s.listSemantics !== sem) { s.listSemantics = sem; migrated = true; }
    if (c.manualOnly && !s.manualOnly) {
      s.manualOnly = true;
      if (![-1, 60].includes(Number(s.intervalMin))) s.intervalMin = -1;
      migrated = true;
    }
    if ((isCollectionSub(s) || s.gdlForm) && !s.manualOnly
        && ![30, 60, -1].includes(Number(s.intervalMin))) { s.intervalMin = 60; migrated = true; }
    if (isCollectionSub(s) && !s.ownerId && c.uid) { s.ownerId = c.uid; migrated = true; }
  }
  if (migrated) save();
  // 生成/刷新 gallery-dl 配置文件（随 subs.json 同目录）
  try {
    GDL_CFG = path.join(path.dirname(FILE), 'gdl-utf8.json');
    atomicWrite(GDL_CFG, JSON.stringify({ output: {
      stdout: { encoding: 'utf-8', errors: 'replace' },
      stderr: { encoding: 'utf-8', errors: 'replace' },
    } }));
  } catch (e) { GDL_CFG = null; console.warn('[subs] gdl config write fail:', e.message); }
  PIXIV_AUTH = path.join(path.dirname(FILE), 'pixiv-auth.json');
  PIXIV_CFG = path.join(path.dirname(FILE), 'gdl-pixiv.json');
}
// gallery-dl 启动参数前缀：配置文件先行（所有 spawn 共用）。
// gdl-pixiv.json 只在已授权后存在 → spawn 时才查，授权即时生效不用重启
function gdlBaseArgs(guest) {
  // --config-ignore 只跳过默认配置（~/.config/gallery-dl 等用户自有配置
  // 可能带 cookies/extractor 凭据，游客态会因此漏登录态、登录态也会被
  // 外部配置污染）；显式 --config（UTF-8/Pixiv/代理凭据）是 additional
  // 配置，不受影响、照常加载。
  const args = ['--config-ignore'];
  if (GDL_CFG) args.push('--config', GDL_CFG);
  // 游客态（保号）：不加载 Pixiv OAuth token 配置，请求不带任何登录凭据
  if (!guest && PIXIV_CFG && fs.existsSync(PIXIV_CFG)) args.push('--config', PIXIV_CFG);
  return args;
}
function setCookieBrowser(b) { COOKIE_BROWSER = ['', 'chrome', 'edge', 'firefox', 'brave'].includes(b) ? b : ''; }
// B站 线路/CDN 手动选线（#15）：热更新；bilibili URL 的检查/回溯命令里透传 --extractor-args "bilibili:cdn=<值>"
function setBiliLine(l) { BILI_LINE = ['', 'baidu', 'tencent', 'aliyun', 'wscloud', 'huawei'].includes(l) ? l : ''; }

// cookie 来源参数（gallery-dl 用）：浏览器直读优先，回落 cookies.txt
function cookieArgs() {
  if (COOKIE_BROWSER) return ['--cookies-from-browser', COOKIE_BROWSER];
  return (COOKIE && fs.existsSync(COOKIE)) ? ['--cookies', COOKIE] : [];
}

// Pixiv 是否已 OAuth 授权（gallery-dl 的 Pixiv 通道只认 refresh-token，2026-10-17 实测）
function pixivAuthorized() {
  try { return !!JSON.parse(fs.readFileSync(PIXIV_AUTH, 'utf-8')).refresh_token; } catch (e) { return false; }
}

// ===== 收藏夹游客态优先（保号，2026-12-15 用户定版）=====
// 能公开读的收藏夹/清单走游客态（不带登录 Cookie/token），平台看到的
// 是匿名访客；登录态只留给私密内容（稍后再看、WL/LL、书签/已保存、
// Pixiv 收藏——引擎本身要 OAuth token）。游客读失败/读空（疑似私密）
// 才回落登录态，并记住 accessMode：私密夹后续直走登录态（7 天后复探
// 一次游客，夹子转公开能自动切回）；公开夹后续恒游客，零登录态请求。
const GUEST_FIRST_FORMS = new Set(['pinterest-board', 'deviantart-favourites',
  'flickr-favorites', 'flickr-album', 'tumblr-likes']);
const ACCESS_REPROBE_MS = 7 * 24 * 3600 * 1000;
function collectionAccessPlan(sub) {
  if (!sub) return 'auth-only';
  if (sub.kind === 'bili-favorites' || sub.kind === 'bili-collection') return 'guest-first';
  if (sub.kind === 'youtube-playlist')
    return (sub.subtype === 'watchlater' || sub.subtype === 'liked') ? 'auth-only' : 'guest-first';
  if (sub.gdlForm && GUEST_FIRST_FORMS.has(sub.gdlForm) && !sub.manualOnly) return 'guest-first';
  return 'auth-only';   // bili-watchlater / x-bookmarks / x-likes / instagram-saved / pixiv-bookmarks 等私密清单
}
// hasAuth 按站点判：cookie 文件里有目标站域名才算有登录态可回落
// （只有 B站 cookie 时对 YouTube 夹回落只是再打一次游客、还误坐实）。
function hasAuthAvailable(url) {
  return guestFallback.hasAuthForUrl(url, {
    cookieBrowser: COOKIE_BROWSER, cookiePath: COOKIE,
    pixivCfgPath: PIXIV_CFG, pixivAuthPath: PIXIV_AUTH,
  });
}
function markAccessMode(sub, mode) {
  // 模式未变不落盘：公开夹每轮检查都坐实 guest，旧实现每轮全量
  // stringify+atomicWrite 写 subs.json。probe 时间只更新内存——代价是
  // auth 复探同模式再坐实后重启会再复探一次游客（7 天一探、可接受），
  // 换每轮检查零冗余落盘。模式变化才 save。
  const changed = sub.accessMode !== mode;
  sub.accessMode = mode;
  sub.accessProbeAt = Date.now();
  if (changed) save();
  return changed;
}
// guest 空夹降频：游客空+登录空（双空）连续 ≥2 轮后，登录核实降到
// 24h 一次——真空夹/已删夹每轮双打（游客+登录）纯浪费风控面；夹子
// 转私密且有内容时最迟 24h 内核实发现。计数/时间戳落 sub 持久化。
const ACCESS_EMPTY_VERIFY_MS = 24 * 3600 * 1000;
function noteDoubleEmpty(sub, now) {
  sub.accessEmptyStreak = (Number(sub.accessEmptyStreak) || 0) + 1;
  sub.accessEmptyAt = now;
  save();
}
function clearEmptyStreak(sub) {
  if (sub.accessEmptyStreak || sub.accessEmptyAt) {
    sub.accessEmptyStreak = 0;
    sub.accessEmptyAt = null;
    save();
  }
}
function errText(e) {
  if (e && typeof e.message === 'string' && e.message) return e.message;
  try { return String(e); } catch (e2) { return '未知错误'; }
}
// fetchFn(url, maxItems, { guest })：guest=true 时引擎参数不带任何登录凭据
async function fetchCollectionGuestFirst(sub, url, maxItems, fetchFn) {
  if (collectionAccessPlan(sub) !== 'guest-first')
    return fetchFn(url, maxItems, { guest: false });
  const now = Date.now();
  // 已确认私密：直走登录态，7 天复探一次游客（转公开自动切回保号）
  if (sub.accessMode === 'auth' && now - (Number(sub.accessProbeAt) || 0) < ACCESS_REPROBE_MS)
    return fetchFn(url, maxItems, { guest: false });
  let guestItems = null, guestErr = null;
  try { guestItems = await fetchFn(url, maxItems, { guest: true }); }
  catch (e) { guestErr = e; }
  if (!Array.isArray(guestItems)) guestItems = null;   // 非数组返回按游客失败处理，不让 .length 崩穿
  // 游客读到非空完整清单 = 公开夹坐实，此后恒游客
  if (guestItems && guestItems.length > 0 && !guestItems.partial) {
    clearEmptyStreak(sub);
    markAccessMode(sub, 'guest');
    return guestItems;
  }
  // 回落分类（与 queue 共用 guest_fallback）：游客报错只对私密/年龄门/
  // 会员/需登录/403 登录墙回落；限流 429/412/-352/captcha/blocked/
  // 网络/404/引擎缺失不回落、不坐实 auth——原样抛游客错误，下轮再试。
  // 游客读空/残缺（无报错）是疑似私密的弱信号，仍回落登录核实；
  // partialReason 明示风控类时同样不回落（残缺清单交下游冻结判定）。
  if (guestErr && !guestFallback.guestFallbackAllowed(errText(guestErr)))
    throw guestErr instanceof Error ? guestErr : new Error(errText(guestErr));
  if (!guestErr && guestItems && guestItems.partial && guestItems.partialReason
      && guestFallback.classifyGuestFailure(guestItems.partialReason) === 'hard-no')
    return guestItems;
  if (!hasAuthAvailable(url || sub.url)) {
    if (guestItems) return guestItems;   // 无该站登录态可回落：空/残缺清单交下游冻结判定，不编造
    throw new Error(errText(guestErr) + '（游客态读不到该清单，可能是私密收藏夹：设置 → Cookie 管理登录后重试）');
  }
  // 双空降频：连续双空 ≥2 轮后 24h 内不再登录核实，直接交游客空清单
  // （下游 emptyFreeze 冻结删帖判定，不误判）。游客残缺非空不吃降频。
  const guestEmpty = !guestErr && guestItems && guestItems.length === 0;
  if (guestEmpty && (Number(sub.accessEmptyStreak) || 0) >= 2
      && now - (Number(sub.accessEmptyAt) || 0) < ACCESS_EMPTY_VERIFY_MS)
    return guestItems;
  // 游客失败（登录类）/读空/残缺 → 回落登录态核实（私密夹只有登录态读得到）
  let authItems;
  try { authItems = await fetchFn(url, maxItems, { guest: false }); }
  catch (e) {
    if (guestItems) return guestItems;   // 登录态也失败：游客残缺清单仍比整轮失败强（下游 partial 冻结）
    throw e instanceof Error ? e : new Error(errText(e));   // 非 Error 异常字符串化，下游 .message 不崩
  }
  if (!Array.isArray(authItems)) authItems = [];
  const guestLen = guestItems ? guestItems.length : 0;
  if (guestEmpty && authItems.length === 0) noteDoubleEmpty(sub, now);
  else if (authItems.length > 0 || guestLen > 0) clearEmptyStreak(sub);
  // 游客已读到非空（残缺）而登录态读空/读得更少：游客结果不被登录空
  // 覆盖——登录空更可能是 cookie 失效/风控，而非夹子私密；也不坐实
  // auth（无强证据），下轮仍游客优先。
  if (guestLen > 0 && authItems.length <= guestLen && (authItems.partial || authItems.length === 0))
    return guestItems;
  if (guestLen > 0 && authItems.length < guestLen)
    return guestItems;   // 登录态完整但更短：与游客残缺更长矛盾，保留更全者、不坐实
  // 坐实 auth 需强证据：登录态读到非空完整清单，且游客侧确实读不到
  // （失败/读空）或只读到更少的残缺清单。双空（哪怕存量非空——夹子
  // 清空/删除/双侧风控都长这样）、登录残缺、游客残缺不输登录态，
  // 一律不坐实，下轮仍游客优先+登录核实（双空连续后降频，见上）。
  if (authItems.length > 0 && !authItems.partial && authItems.length > guestLen)
    markAccessMode(sub, 'auth');
  return authItems;
}
// 条目本体下载是否走游客态（保号延伸到下载层）：公开清单
// （guest-first 且未坐实私密）入队时打 _guestDownload 标记，queue
// 不带 cookies 下载；失败由 queue 回落登录态重试一次（年龄门/会员
// 内容游客下不了）。例外 B站收藏/合集：清单仍游客优先，但条目本体
// 不走游客——B站游客态画质静默降档（未登录最高 480P 且不报错），
// 本体必须带登录态拿原画质。已坐实私密与 auth-only 不标记。
function shouldGuestDownload(sub) {
  if (!sub || sub.kind === 'bili-favorites' || sub.kind === 'bili-collection') return false;
  return collectionAccessPlan(sub) === 'guest-first' && sub.accessMode !== 'auth';
}
function setProxy(p) { PROXY = p || null; }
let _lastSaveError = null;
let _onSaveError = null;
function onSaveError(cb) { _onSaveError = typeof cb === 'function' ? cb : null; }
function lastSaveError() { return _lastSaveError; }
// 批量落盘（P2 第四批⑨）：迁移包导入逐条 add/update/restoreIncrement
// 每条全量 stringify+atomicWrite，n 条 = O(n²) IO 冻结主进程。导入期
// beginBatch 后 save 只标脏，endBatch 单次落盘；最终落盘失败由调用方
// 显形（批内单条不再逐条回滚——整批以 endBatch 结果为准）。
let _batchDepth = 0, _batchDirty = false;
function beginBatch() { _batchDepth++; }
function endBatch() {
  if (_batchDepth > 0) _batchDepth--;
  if (_batchDepth > 0) return { ok: true, deferred: true };
  if (!_batchDirty) return { ok: true, written: false };
  _batchDirty = false;
  const r = save();
  return { ...r, written: !!r.ok };
}
function inBatch() { return _batchDepth > 0; }
function save() {
  if (_batchDepth > 0) { _batchDirty = true; return { ok: true, deferred: true }; }
  if (!FILE) return { ok: false, reason: '未配置 subs 文件' };
  try {
    if (_rows) {
      // 2026-12-19 脏行增量写：只 UPSERT 变化的订阅、只删移除的订阅（原每次 save 全表 stringify+UPSERT）。
      const entries = subs.filter(s => s && s.id).map(s => [String(s.id), s]);
      const changed = []; const keep = new Set(); const next = new Map();
      for (let i = 0; i < entries.length; i++) {
        const [k, obj] = entries[i];
        keep.add(k);
        let js; try { js = JSON.stringify(obj); } catch (e) { js = ''; }
        next.set(k, js);
        if (_persisted.get(k) !== js) changed.push([k, obj, i]);
      }
      const removed = [];
      for (const k of _persisted.keys()) if (!keep.has(k)) removed.push(k);
      const r = _rows.reconcileDelta(changed, removed);
      _persisted = next;
      _lastSaveError = null;
      return { ok: true, rows: entries.length };
    }
    atomicWrite(FILE, JSON.stringify(subs, null, 2)); _lastSaveError = null; return { ok: true };
  } catch (e) {
    _lastSaveError = e;
    console.warn('[subs] save fail:', e.message);
    if (_onSaveError) { try { _onSaveError(e); } catch (e2) {} }
    return { ok: false, error: e, reason: e.message };
  }
}
// 回滚锚点：DB 模式下把内存态写回 subs.json（before-quit/备份前调用；JSON 模式下 save 已是同一动作）
function flushJsonSnapshot() {
  if (!FILE) return { ok: true, noop: true };
  try { atomicWrite(FILE, JSON.stringify(subs, null, 2)); return { ok: true }; }
  catch (e) { return { ok: false, reason: e.message }; }
}
// 1.4 ID 唯一：UUID（同毫秒批量导入不撞）；存量重复 ID 在 configure 时修复
function newSubId() { return 's' + crypto.randomUUID(); }
// P3 去重口径统一：findByUrl 按 urlnorm 归一比较（协议/www/尾斜杠/
// 锚点/userinfo 差异视为同一订阅），与 backup 导入去重共用同一口径。
const urlnorm = require('./urlnorm');
function findByUrl(url) { const u = String(url || '').trim(); return subs.find(x => x.url && urlnorm.samePage(x.url, u)) || null; }
// P2（v0.4.5 审查第三批⑤⑦）：known 混了「基线见过」与「已下载」两种语义，
// 回溯拿 known 过滤会把基线条目（见过没下过）全跳过、拿它不过滤又全量重下。
// doneIds 单独记「已处置」（下载产出记账 / 用户忽略，均经 markKnown 落账），
// 回溯只跳 doneIds。存量订阅无 doneIds：首次回溯仍全量入队一轮（引擎跳过
// 已有文件），落账后此后回溯只补未处置条目；启动时 main 还会从存量 done/
// partial 任务播种（见 main 恢复段）。
// failAttempts 记确定性失败的尝试账：{id:{n,lastAt,nextAt,error}}。旧实现
// 失败条目不记 known → 每轮检查都是 fresh → 每 10 分钟重打站点无限循环。
// 现退避（30m→1h→2h→4h）+ 上限 5 次，耗尽后自动通道不再入队、订阅卡
// 显形，手动同步/手动回溯（force）仍可重试；成功落账即清账。
const ITEM_FAIL_MAX = 5;
const ITEM_FAIL_BACKOFF_MS = [30, 60, 120, 240].map(m => m * 60 * 1000);
function markKnown(id, ids) {
  const s = get(id); if (!s || !Array.isArray(ids) || !ids.length) return { ok: false };
  const set = new Set(s.known || []); let n = 0;
  for (const x of ids) if (x && !set.has(x)) { set.add(x); n++; }
  const done = new Set(s.doneIds || []); let dn = 0;
  for (const x of ids) if (x && !done.has(x)) { done.add(x); dn++; }
  let cleared = 0;
  if (s.failAttempts) for (const x of ids) if (s.failAttempts[x]) { delete s.failAttempts[x]; cleared++; }
  if (n || dn || cleared) { s.known = [...set]; s.doneIds = [...done]; save(); }
  return { ok: true, added: n };
}
// 🔴#10 partial 多嫌疑死局修复：failedIdsToRecord 对多条未产出一律不记账（口径=下轮缩小
// 批次隔离坏条目），但两条嫌疑同时持续失败时批次永远缩不小 → 永远无失败账 → itemRetryGate
// 永远放行 → 每轮检查无限 fresh 重推且退避账不累加。此处按「同一批未产出条目连续
// PARTIAL_STALE_MAX 轮集合不变」累计 partStale，达限返回这批条目让调用方记失败
//（宁可多记触发退避也不无限循环；手动重试仍可绕过）。状态挂 sub 账本随 save 持久化。
const PARTIAL_STALE_MAX = 3;
function notePartialStale(id, ids, nowMs) {
  const s = get(id); if (!s || !Array.isArray(ids) || !ids.length) return null;
  const now = nowMs || Date.now();
  const sig = ids.filter(Boolean).sort().join('\u0000');
  if (!sig) return null;
  const prev = s.partialStale || { sig: null, n: 0 };
  const n = prev.sig === sig ? (Number(prev.n) || 0) + 1 : 1;
  if (n < PARTIAL_STALE_MAX) { s.partialStale = { sig, n, lastAt: now }; return null; }
  s.partialStale = { sig: null, n: 0, lastAt: now };   // 达限记账后清零，重新观察
  return ids.filter(Boolean);
}

function recordItemFailures(id, ids, error, nowMs) {
  const s = get(id); if (!s || !Array.isArray(ids) || !ids.length) return { ok: false, recorded: 0 };
  const now = nowMs || Date.now();
  if (!s.failAttempts || typeof s.failAttempts !== 'object') s.failAttempts = {};
  let recorded = 0;
  for (const x of ids) {
    if (!x) continue;
    const prev = s.failAttempts[x] || { n: 0 };
    const n = (Number(prev.n) || 0) + 1;
    s.failAttempts[x] = {
      n, lastAt: now,
      nextAt: n >= ITEM_FAIL_MAX ? null : now + ITEM_FAIL_BACKOFF_MS[Math.min(n - 1, ITEM_FAIL_BACKOFF_MS.length - 1)],
      error: String(error || '').slice(0, 160) || prev.error || null,
    };
    recorded++;
  }
  // 账本上限：条目滑出窗口后失败账不再被访问，防长年累积（删最旧）
  const keys = Object.keys(s.failAttempts);
  if (keys.length > 500) {
    keys.sort((a, b) => (s.failAttempts[a].lastAt || 0) - (s.failAttempts[b].lastAt || 0));
    for (const k of keys.slice(0, keys.length - 500)) delete s.failAttempts[k];
  }
  if (recorded) save();
  return { ok: true, recorded };
}
// 条目现在能不能自动入队：无失败账 / 退避已到期 = 可；退避中 / 已耗尽 = 不可（force 手动重试绕过）
function itemRetryGate(sub, itemId, nowMs, force) {
  if (force) return { ok: true };
  const f = sub && sub.failAttempts && sub.failAttempts[itemId];
  if (!f) return { ok: true };
  if ((Number(f.n) || 0) >= ITEM_FAIL_MAX) return { ok: false, exhausted: true, attempts: f.n };
  if (f.nextAt && (nowMs || Date.now()) < f.nextAt) return { ok: false, backoff: true, attempts: f.n, nextAt: f.nextAt };
  return { ok: true };
}
function failedSummary(s) {
  const fa = (s && s.failAttempts) || {};
  const ids = Object.keys(fa);
  return {
    failedCount: ids.length,
    failedExhausted: ids.filter(x => (Number(fa[x].n) || 0) >= ITEM_FAIL_MAX).length,
    failedItems: ids.slice(0, 20).map(x => ({ id: x, n: fa[x].n, nextAt: fa[x].nextAt || null, error: fa[x].error || null })),
  };
}
function list() {
  return subs.map(s => ({
    ...s, known: undefined, knownCount: (s.known || []).length, goneSeen: undefined,
    removedEvents: undefined, removedSeen: undefined, removedIds: undefined,
    removedCount: removedIdsOf(s).length,
    invalidCount: (s.invalidIds || []).length,   // P2 invalidIds 数据透出（UI 徽章用；invalidIds 本体随 ...s 透出）
    doneIds: undefined, doneCount: (s.doneIds || []).length,
    failAttempts: undefined, ...failedSummary(s),
  }));
}
// A3 迁移连续性：导入包恢复增量比对状态（known/lastSeen/goneSeen/删帖账本/计数）。
// update 白名单不管这些内部字段；类型钳制在 backup.extractIncrement 已做，这里仅按键赋值。
// 恢复 checked/known>0 → 导入后首检走增量路径：不重复下载、不误报删帖（审计 P0-4 验收项）
function restoreIncrement(id, patch) {
  const s = get(id);
  if (!s || !patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, reason: '订阅不存在或增量包非法' };
  // 1.4 合并语义（已有订阅重导/部分导入后重导连续性不断）：并集/取大，绝不覆盖丢失
  if (Array.isArray(patch.known)) s.known = [...new Set([...(s.known || []), ...patch.known])];
  if (Array.isArray(patch.doneIds)) s.doneIds = [...new Set([...(s.doneIds || []), ...patch.doneIds])];
  if (patch.failAttempts && typeof patch.failAttempts === 'object') {
    s.failAttempts = s.failAttempts || {};
    for (const fid of Object.keys(patch.failAttempts)) {
      const inc = patch.failAttempts[fid], old = s.failAttempts[fid];
      if (!old || (inc && (inc.n || 0) > (old.n || 0))) s.failAttempts[fid] = inc;
    }
  }
  if (Array.isArray(patch.lastSeen) && patch.lastSeen.length) {
    const cur = s.lastSeen || [];
    s.lastSeen = [...new Set([...patch.lastSeen, ...cur])].slice(0, 100);
  }
  for (const k of ['goneSeen', 'goneSuspected']) {
    if (patch[k] && typeof patch[k] === 'object') {
      const cur = s[k] || {};
      for (const gid of Object.keys(patch[k])) {
        const inc = patch[k][gid], old = cur[gid];
        if (!old || (inc && (inc.n || 0) > (old.n || 0))) cur[gid] = inc;
      }
      s[k] = cur;
    }
  }
  if (Array.isArray(patch.goneEvents)) {
    const cur = s.goneEvents || [];
    const key = e => e.id + '|' + e.at + '|' + (e.type || 'gone');
    const seen = new Set(cur.map(key));
    for (const e of patch.goneEvents) if (e && e.id && !seen.has(key(e))) { cur.push(e); seen.add(key(e)); }
    cur.sort((a, b) => (a.at || 0) - (b.at || 0));
    s.goneEvents = cur;
  }
  if (patch.goneAt && typeof patch.goneAt === 'object') s.goneAt = { ...(s.goneAt || {}), ...patch.goneAt };
  if (Array.isArray(patch.removedEvents)) {
    const cur = s.removedEvents || [];
    const key = e => e.id + '|' + e.at + '|' + (e.type || 'removed');
    const seen = new Set(cur.map(key));
    for (const e of patch.removedEvents) if (e && e.id && !seen.has(key(e))) { cur.push(e); seen.add(key(e)); }
    cur.sort((a, b) => (a.at || 0) - (b.at || 0));
    s.removedEvents = cur; deriveRemovedState(s);
  }
  if (patch.removedSeen && typeof patch.removedSeen === 'object') {
    const cur = s.removedSeen || {};
    for (const rid of Object.keys(patch.removedSeen)) {
      const inc = patch.removedSeen[rid], old = cur[rid];
      if (!old || (inc && (inc.n || 0) > (old.n || 0))) cur[rid] = inc;
    }
    s.removedSeen = cur;
  }
  if (Array.isArray(patch.invalidIds)) s.invalidIds = [...new Set([...(s.invalidIds || []), ...patch.invalidIds])].slice(0, 500);
  if (patch.removedEventsDropped !== undefined) s.removedEventsDropped = Math.max(s.removedEventsDropped || 0, Number(patch.removedEventsDropped) || 0);
  if (!s.ownerId && patch.ownerId) s.ownerId = String(patch.ownerId);
  if (patch.listSemantics === 'collection' || patch.listSemantics === 'author') s.listSemantics = patch.listSemantics;
  if (patch.checked !== undefined) s.checked = Math.max(s.checked || 0, Number(patch.checked) || 0);
  // P1-6：导入包已建基线 → 本地同样视为已基线，空 known 不吞首批。
  // 复审第二批 P2：baselined=false 是「首检清单残缺、基线未建」的显式标记，
  // 即使 checked>0 也不得翻成已基线（否则残缺清单外的旧内容整批当新内容下载）；
  // 只有旧包无 baselined 字段时才用 checked>0 兜底推断。
  if (patch.baselined === true || (patch.baselined === undefined && (Number(patch.checked) || 0) > 0)) s.baselined = true;
  else if (!s.baselined && (patch.baselinePending === true || (patch.baselined === false && (Number(patch.checked) || 0) > 0))) s.baselinePending = true;
  if (!s.baselined && typeof patch.baselineAnchorId === 'string' && patch.baselineAnchorId) s.baselineAnchorId = patch.baselineAnchorId.slice(0, 200);
  if (!s.baselined && patch.baselineGapPending === true) s.baselineGapPending = true;
  if (patch.lastCheck !== undefined) s.lastCheck = Math.max(s.lastCheck || 0, Number(patch.lastCheck) || 0);
  if (patch.sourceDeleted !== undefined) s.goneCountFloor = Math.max(s.goneCountFloor || 0, Number(patch.sourceDeleted) || 0);
  // P3 迁移状态恢复（backup.extractIncrement 已钳制）：并集/取大/或语义，
  // 重导不回退本机已有状态。
  if (Array.isArray(patch.kw) && patch.kw.length) s.kw = [...new Set([...(s.kw || []), ...patch.kw])].slice(0, 20);
  if (patch.autoBackfill === true) s.autoBackfill = true;
  if (patch.paused === true) s.paused = true;
  if (patch.observe === true && patch.observeUntil && patch.observeUntil > Date.now()) {
    s.observe = true;
    s.observeUntil = Math.max(s.observeUntil || 0, patch.observeUntil);
    if (patch.observeSince) s.observeSince = s.observeSince ? Math.min(s.observeSince, patch.observeSince) : patch.observeSince;
    if (Array.isArray(patch.observeSeenIds)) s.observeSeenIds = [...new Set([...(s.observeSeenIds || []), ...patch.observeSeenIds])].slice(-5000);
    s.observeFreshCount = Math.max(s.observeFreshCount || 0, Number(patch.observeFreshCount) || 0, (s.observeSeenIds || []).length);
  }
  if (patch.goneCountFloor !== undefined) s.goneCountFloor = Math.max(s.goneCountFloor || 0, Number(patch.goneCountFloor) || 0);
  if (patch.goneEventsDropped !== undefined) s.goneEventsDropped = Math.max(s.goneEventsDropped || 0, Number(patch.goneEventsDropped) || 0);
  deriveGoneState(s);
  const saved = save();
  // P2：落盘失败必须报 ok:false——旧实现恒 ok:true，导入摘要谎报增量已恢复
  return { ok: !!saved.ok, saved: saved.ok, reason: saved.ok ? undefined : ('增量状态保存失败: ' + (saved.reason || '未知')) };
}
// 删帖派生状态：账本 append-only（含 retracted 撤销事件），最新事件决定当前状态
function deriveGoneState(s) {
  const latest = new Map();
  for (const e of (s.goneEvents || [])) if (e && e.id) latest.set(e.id, e);
  const goneIds = [...latest.values()].filter(e => e.type !== 'retracted').map(e => e.id);
  const prevGoneAt = s.goneAt || {};
  s.goneAt = { ...prevGoneAt };   // 导入的 goneAt 无对应事件时保留，不被账本重建抹掉
  for (const e of latest.values()) { if (e.type !== 'retracted') s.goneAt[e.id] = e.at; else delete s.goneAt[e.id]; }
  s.sourceDeleted = Math.max(goneIds.length, s.goneCountFloor || 0);   // 历史计数下限（账本曾截断时不回退）
  // P3 映射表只增不减：goneAt 随删帖历史无限增长，钳最近 5000 条
  // （与账本上限同口径；计数下限已保 sourceDeleted 不回退）
  const gk = Object.keys(s.goneAt);
  if (gk.length > 5000) {
    gk.sort((a, b) => (s.goneAt[a] || 0) - (s.goneAt[b] || 0));
    for (const k of gk.slice(0, gk.length - 5000)) delete s.goneAt[k];
  }
  s.gone = goneIds.slice(-20);
  return goneIds;
}
// 外部确证删帖记账（公众号回溯：后台列表明确标记 is_deleted 且本地已存）：
// 与 checkSub 证据状态机共用 append-only 账本语义——已记过的不重复记，派生状态随即更新。
function recordGone(id, ids) {
  const s = get(id);
  if (!s || !Array.isArray(ids) || !ids.length) return { ok: false, added: 0 };
  const ev = s.goneEvents || (s.goneEvents = []);
  // 2026-12-19 二轮性能：先建 latestType 索引 O(账本) 后逐条查 O(1)（原每条 events.filter = O(n²)）
  const latest = new Map();
  for (const e of ev) if (e && e.id) latest.set(e.id, e.type || 'gone');
  let added = 0;
  for (const gid of ids) {
    if (gid && latest.get(gid) !== 'gone') { ev.push({ id: gid, at: Date.now(), rounds: GONE_CONFIRM_ROUNDS, type: 'gone' }); latest.set(gid, 'gone'); added++; }
  }
  if (added) { deriveGoneState(s); save(); }
  return { ok: true, added };
}
// 1.5 观察档后端接口：setObserve 记录到期（默认次日零点）/发现数，expireObserve 到期自动清
function setObserve(id, { until, now } = {}) {
  const s = get(id);
  if (!s) return { ok: false, reason: '订阅不存在' };
  const t = now || Date.now();
  if (!s.observe || (s.observeUntil && s.observeUntil <= t)) { s.observeSeenIds = []; s.observeFreshCount = 0; s.observeSince = t; }   // 新观察期（含已过期未清的旧期）重新计数，旧期计数不带入虚高
  s.observe = true;
  s.observeSince = s.observeSince || t;
  if (until) s.observeUntil = until;
  else { const d = new Date(t); d.setHours(24, 0, 0, 0); s.observeUntil = d.getTime(); }
  if (s.observeFreshCount === undefined) s.observeFreshCount = 0;
  save();
  return { ok: true, observeUntil: s.observeUntil };
}
function recordObserveFresh(id, countOrIds, now) {
  const s = get(id);
  if (!s || !s.observe) return { ok: false };
  // 复审第三批 P3 observe 计数逐轮虚增：观察档不入队也不记 known，同一批
  // fresh 每轮检查都再出现，旧实现按 fresh.length 逐轮累加（3 条新内容
  // 三轮后报 9 条）。现按条目 id 去重记账：observeSeenIds 记本观察期已
  // 见过的 fresh id，计数=去重后总数。旧调用传数字时维持累加语义兼容。
  if (Array.isArray(countOrIds)) {
    const seen = new Set(Array.isArray(s.observeSeenIds) ? s.observeSeenIds : []);
    for (const x of countOrIds) if (x !== undefined && x !== null && x !== '') seen.add(String(x));
    s.observeSeenIds = [...seen].slice(-5000);
    s.observeFreshCount = s.observeSeenIds.length;
  } else {
    s.observeFreshCount = (s.observeFreshCount || 0) + Math.max(0, Number(countOrIds) || 0);
  }
  s.observeLastSeenAt = now || Date.now();
  save();
  return { ok: true, observeFreshCount: s.observeFreshCount };
}
function approveObserve(id) {
  const s = get(id);
  if (!s) return { ok: false, reason: '订阅不存在' };
  s.observe = false; s.observeUntil = 0; s.observeFreshCount = 0; s.observeSince = 0; s.observeSeenIds = [];
  save();
  return { ok: true };
}
function expireObserve(now) {
  const t = now || Date.now();
  const cleared = [];
  for (const s of subs) {
    if (s.observe && (!s.observeUntil || t >= s.observeUntil)) {   // P2：无到期时间的存量 observe 一并解除，不永久卡档
      s.observe = false; s.observeUntil = 0; s.observeFreshCount = 0; s.observeSince = 0; s.observeSeenIds = [];
      cleared.push(s.id);
    }
  }
  if (cleared.length) save();
  return cleared;
}
function get(id) { return subs.find(s => s.id === id); }

// （cookieHeader 已移除：全项目无调用的死代码，

function getJson(url, headers = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = e => { if (!settled) { settled = true; reject(e); } };
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36', 'Referer': 'https://www.bilibili.com/', ...headers } }, res => {
      let d = '';
      res.on('data', c => { d += c; if (d.length > 5 * 1024 * 1024) { req.destroy(); fail(new Error('响应过大，已中止')); } });
      res.on('end', () => { if (!settled) { settled = true; try { resolve(JSON.parse(d)); } catch (e) { reject(new Error('bad json: ' + d.slice(0, 80))); } } });
      res.on('error', fail);
    });
    req.on('error', fail);
    // P2：socket 空闲超时 + 总超时——socket 超时在连接建立前不生效（实测不可达地址挂数分钟），
    // 总计时器兜底连接阶段，无超时请求不得把整条检查链永久卡死
    const totalTimer = setTimeout(() => { req.destroy(); fail(new Error('请求超时（' + timeoutMs + 'ms 无响应）')); }, timeoutMs);
    if (totalTimer.unref) totalTimer.unref();
    const clearTotal = () => clearTimeout(totalTimer);
    req.on('error', clearTotal);
    req.setTimeout(timeoutMs, () => { req.destroy(); fail(new Error('请求超时（' + timeoutMs + 'ms 无响应）')); });
  });
}

// P0#3 classify 未锚定 host → SSRF：旧正则在整串上匹配，
// https://evil.com/space.bilibili.com/123/lists/9、http://127.0.0.1/pixiv.net/users/1/bookmarks
// 都能冒认订阅且 url 原样保存，巡检每轮自动 GET 内网/任意地址。
// 现统一：先 URL 解析（只收 http/https），逐分支校验 hostname 白名单
// （精确域或其子域），保存的 url 一律 canonical 重构（剥 userinfo/fragment/
// 敏感 query），导入包走同一 classify 复检（subs.add 是唯一入口）。
function parseSubUrl(raw) {
  const t = String(raw || '').trim();
  if (!t || t.length > 2048) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : 'https://' + t);
    if (!['https:', 'http:'].includes(u.protocol)) return null;
    u.hostname = u.hostname.toLowerCase();
    return u;
  } catch (e) { return null; }
}
function hostIs(host, domain) { return host === domain || host.endsWith('.' + domain); }
function canonUrl(u, pathname, search) {
  const c = new URL('https://' + u.hostname);
  c.pathname = pathname != null ? pathname : u.pathname;
  if (search != null) c.search = search;
  else {
    // 保留功能 query（tags/fid 等），剥凭据类参数不落盘
    for (const [k, v] of u.searchParams)
      if (!/(?:token|secret|apikey|password|signature|session|cookie)$/i.test(k.replace(/[-_.]/g, '')))
        c.searchParams.append(k, v);
  }
  return c.toString();
}
const segsOf = u => u.pathname.split('/').filter(Boolean)
  .map(x => { try { return decodeURIComponent(x); } catch (e) { return x; } });

function classify(rawUrl) {
  const u = parseSubUrl(rawUrl);
  if (!u) return null;
  const host = u.hostname;
  const segs = segsOf(u);
  // ---- B站（space.bilibili.com 精确 host）----
  if (host === 'space.bilibili.com') {
    const uid = /^\d+$/.test(segs[0] || '') ? segs[0] : null;
    if (!uid) return null;
    if (segs[1] === 'lists' && /^\d+$/.test(segs[2] || ''))
      return { kind: 'bili-collection', uid, sid: segs[2], url: `https://space.bilibili.com/${uid}/lists/${segs[2]}` };
    if (segs[1] === 'channel' && ['collectiondetail', 'seriesdetail'].includes(segs[2])) {
      const sid = u.searchParams.get('sid');
      if (sid && /^\d+$/.test(sid))
        return { kind: 'bili-collection', uid, sid, url: `https://space.bilibili.com/${uid}/channel/${segs[2]}?sid=${sid}` };
      return null;
    }
    if (segs[1] === 'favlist') {
      const fid = u.searchParams.get('fid');
      // P1 无 fid 收藏夹误判 UP 主：旧通用分支只取 uid 把收藏夹当 UP 订阅。
      // 无 fid 明确标 needFid，add 拒绝并提示补全链接，绝不降级成 UP 主。
      if (!fid || !/^\d+$/.test(fid) || fid === '0')
        return { kind: 'bili-favorites', uid, fid: null, needFid: true, url: `https://space.bilibili.com/${uid}/favlist` };
      return { kind: 'bili-favorites', uid, fid, url: `https://space.bilibili.com/${uid}/favlist?fid=${fid}` };
    }
    if (segs[1] === 'read' || segs[1] === 'posts') {
      if (segs.length > 2) return null;
      return { kind: 'bili-articles', uid, url: `https://space.bilibili.com/${uid}/read` };
    }
    if (segs.length === 1 || (segs.length === 2 && ['video', 'dynamic', 'article', 'audio'].includes(segs[1])))
      return { kind: 'bilibili', uid, url: `https://space.bilibili.com/${uid}` };
    return null;
  }
  if (hostIs(host, 'bilibili.com')) {
    if (/^\/(?:watchlater|list\/watchlater)\/?$/.test(u.pathname))
      return { kind: 'bili-watchlater', url: 'https://www.bilibili.com/watchlater' };
    return null;   // B站单视频/专栏等不是订阅形态
  }
  // ---- X/Twitter ----
  if (hostIs(host, 'x.com') || hostIs(host, 'twitter.com')) {
    if (segs[0] === 'i' && segs[1] === 'bookmarks' && segs.length === 2)
      return { kind: 'x', url: 'https://x.com/i/bookmarks', gdlForm: 'x-bookmarks', manualOnly: true, nameHint: 'X 书签' };
    if (segs[0] === 'i' && segs[1] === 'lists' && /^\d+$/.test(segs[2] || '') && segs.length === 3)
      return { kind: 'x', url: 'https://x.com/i/lists/' + segs[2], gdlForm: 'x-list', manualOnly: true, nameHint: 'X 列表 · ' + segs[2] };
    const X_RESERVED = new Set(['i', 'home', 'explore', 'search', 'notifications', 'messages', 'settings', 'login', 'signup', 'share', 'intent', 'hashtag', 'compose', 'tos', 'privacy']);
    const handle = (segs[0] || '').replace(/^@/, '');
    if (/^[A-Za-z0-9_]{1,15}$/.test(handle) && !X_RESERVED.has(handle.toLowerCase())) {
      if (segs.length === 2 && segs[1] === 'likes')
        return { kind: 'x', handle, url: 'https://x.com/' + handle + '/likes', gdlForm: 'x-likes', manualOnly: true, nameHint: 'X 喜欢 · @' + handle };
      if (segs.length === 1) return { kind: 'x', handle, url: 'https://x.com/' + handle };
    }
    return null;
  }
  // ---- YouTube ----
  if (hostIs(host, 'youtube.com')) {
    const listId = u.searchParams.get('list');
    if (listId && /^[\w-]{2,}$/.test(listId) && (/^\/playlist\/?$/.test(u.pathname) || /^\/watch\/?$/.test(u.pathname))) {
      const subtype = listId === 'WL' ? 'watchlater' : listId === 'LL' ? 'liked' : 'playlist';
      const base = { kind: 'youtube-playlist', subtype, listId,
        url: 'https://www.youtube.com/playlist?list=' + listId };
      if (/^\/watch\/?$/.test(u.pathname) && u.searchParams.get('v'))
        return { ...base, ambiguous: true, videoId: u.searchParams.get('v') };
      if (/^\/playlist\/?$/.test(u.pathname)) return base;
      return null;
    }
    if (/^(?:@[\w.-]+|channel\/[\w-]+|c\/[\w.-]+|user\/[\w.-]+)(?:\/(?:videos|shorts|streams|playlists|community|about|featured))?$/.test(segs.join('/')))
      return { kind: 'youtube', url: 'https://www.youtube.com/' + segs.join('/') };
    return null;
  }
  // ---- 小红书/快手/知乎用户主页 ----
  if (hostIs(host, 'xiaohongshu.com')) {
    if (segs[0] === 'user' && segs[1] === 'profile' && /^[\w-]+$/.test(segs[2] || ''))
      return { kind: 'xhs-user', uid: segs[2], url: 'https://www.xiaohongshu.com/user/profile/' + segs[2] };
    return null;
  }
  if (hostIs(host, 'kuaishou.com')) {
    if (segs[0] === 'profile' && /^\w+$/.test(segs[1] || ''))
      return { kind: 'kuaishou-user', uid: segs[1], url: 'https://www.kuaishou.com/profile/' + segs[1] };
    return null;
  }
  if (hostIs(host, 'zhihu.com')) {
    if ((segs[0] || '').toLowerCase() === 'people' && /^[\w.-]+$/.test(segs[1] || ''))
      return { kind: 'zhihu-user', uid: segs[1], url: 'https://www.zhihu.com/people/' + segs[1] + '/posts' };
    return null;
  }
  // ---- RSS/Atom：任意公开 host 合法（拉取走 netguard SSRF 闸），但
  // canonical 剥凭据/fragment 后保存，不原样落盘 ----
  if (isFeedUrl(u.toString())) return { kind: 'rss', url: canonUrl(u) };
  // ---- gallery-dl 通用订阅：host 白名单 + 路径形态双校验 ----
  const gdlSite = matchGdlSite(u, segs);
  if (gdlSite) return { kind: 'gdl', url: canonUrl(u), gdlForm: gdlSite.form || null,
    manualOnly: !!gdlSite.manualOnly,
    nameHint: gdlSite.nameOf ? gdlSite.nameOf(segs) : null };
  return null;
}

// gallery-dl 型订阅支持的站点（host 锚定版；P3 形态误认一并修：
// Pinterest 保留段/地区域、IG 保留名、Reddit 单帖不再当订阅）
const PINTEREST_HOST = /^(?:[\w-]+\.)?pinterest\.[a-z]{2,}(?:\.[a-z]{2})?$/;
const PIN_RESERVED = new Set(['pin', 'search', 'settings', 'ideas', 'today', 'explore', 'categories', 'business', 'login', 'signup', 'about', 'help']);
const PIN_BOARD_RESERVED = new Set(['boards', '_saved', '_created', 'pins', 'followers', 'following', 'created', 'saved']);
const IG_RESERVED = new Set(['explore', 'reels', 'reel', 'accounts', 'direct', 'stories', 'p', 'tv', 'about', 'developer', 'legal', 'privacy', 'terms', 'challenge', 'emails', 'session']);
function matchGdlSite(u, segs) {
  const host = u.hostname;
  const [a, b, c] = segs;
  const S = (name, form, manualOnly, nameOf) => ({ name, form: form || null, manualOnly: !!manualOnly, nameOf });
  // ---- 收藏形态（批次⑤）----
  if (hostIs(host, 'pixiv.net') && a === 'users' && /^\d+$/.test(b || '') && c === 'bookmarks')
    return S('Pixiv 收藏', 'pixiv-bookmarks', false, () => 'Pixiv 收藏 · ' + b);
  if (PINTEREST_HOST.test(host) && segs.length >= 2 && segs.length <= 3
      && !PIN_RESERVED.has((a || '').toLowerCase()) && !PIN_BOARD_RESERVED.has((b || '').toLowerCase())
      && /^[\w.-]+$/.test(a) && /^[\w.-]+$/.test(b))
    return S('Pinterest 画板', 'pinterest-board', false, () => 'Pinterest 画板 · ' + b);
  if (hostIs(host, 'deviantart.com') && a && ['favourites', 'collections'].includes(b))
    return S('DeviantArt 收藏', 'deviantart-favourites', false, () => 'DeviantArt 收藏 · ' + a);
  if (hostIs(host, 'flickr.com') && a === 'photos' && b && c === 'favorites')
    return S('Flickr 收藏', 'flickr-favorites', false, () => 'Flickr 收藏 · ' + b);
  if (hostIs(host, 'flickr.com') && a === 'photos' && b && ['albums', 'sets'].includes(c) && /^\d+$/.test(segs[3] || ''))
    return S('Flickr 相册', 'flickr-album', false, () => 'Flickr 相册 · ' + b);
  if (hostIs(host, 'tumblr.com') && a === 'liked' && b === 'by' && c)
    return S('Tumblr 喜欢', 'tumblr-likes', false, () => 'Tumblr 喜欢 · ' + c);
  if (hostIs(host, 'instagram.com') && a && !IG_RESERVED.has(a.toLowerCase())
      && /^[A-Za-z0-9_.]+$/.test(a) && b === 'saved' && segs.length <= 3)
    return S('Instagram 已保存', 'instagram-saved', true, () => 'Instagram 已保存 · ' + a);
  // ---- 用户/标签页形态 ----
  if (hostIs(host, 'pixiv.net') && (a === 'users' || a === 'user') && /^[\w-]+$/.test(b || ''))
    return S('Pixiv 用户');
  if ((hostIs(host, 'weibo.com') || hostIs(host, 'weibo.cn'))
      && ((a === 'u' && /^\d+$/.test(b || '')) || (a === 'n' && !!b)))
    return S('微博用户');
  // P3 booru 形态误认：登录/注册/单帖页不是订阅——danbooru 只认 /posts 搜索与
  // /pools、/artists 等列表形态，gelbooru 只认 index.php?page=post&s=list 搜索，
  // yande/konachan 只认 /post 列表与 /pool（单帖 post/show、user/login 拒）。
  if (host === 'danbooru.donmai.us') {
    if (a === 'posts' && !b) return S('Danbooru');
    if (['pools', 'artists', 'tags'].includes(a) && b) return S('Danbooru');
    return null;
  }
  if (hostIs(host, 'gelbooru.com')) {
    if ((a === 'index.php' || !a) && u.searchParams.get('page') === 'post' && u.searchParams.get('s') === 'list') return S('Gelbooru');
    return null;
  }
  if (hostIs(host, 'yande.re') || hostIs(host, 'konachan.com') || hostIs(host, 'konachan.net')) {
    if ((a === 'post' && (!b || b === 'index')) || (a === 'pool' && b)) return S(hostIs(host, 'yande.re') ? 'yande.re' : 'Konachan');
    return null;
  }
  if (hostIs(host, 'artstation.com') && segs.length === 1 && /^[\w-]+$/.test(a)
      && !['artwork', 'projects', 'search', 'marketplace', 'learning', 'jobs', 'blogs'].includes(a.toLowerCase()))
    return S('ArtStation 用户');
  if (hostIs(host, 'deviantart.com') && segs.length === 1 && /^[\w-]+$/.test(a)
      && !['art', 'tag', 'search', 'daily-deviations', 'topic'].includes(a.toLowerCase()))
    return S('DeviantArt 用户');
  if (hostIs(host, 'imgur.com') && a === 'user' && b && segs.length <= 3) return S('Imgur 用户');
  if (hostIs(host, 'flickr.com') && a === 'photos' && b && !(segs.length >= 3 && /^\d+$/.test(c || '')))
    return S('Flickr 相册');
  if (PINTEREST_HOST.test(host) && segs.length === 2 && PIN_BOARD_RESERVED.has((b || '').toLowerCase())
      && !PIN_RESERVED.has((a || '').toLowerCase()))
    return S('Pinterest 用户');   // /alice/boards 等用户页 tab，按用户订阅不误认画板
  if (PINTEREST_HOST.test(host) && segs.length === 1 && /^[\w.-]+$/.test(a)
      && !PIN_RESERVED.has(a.toLowerCase()))
    return S('Pinterest 用户');
  if (hostIs(host, 'tumblr.com') && a === 'blog' && b && segs.length === 2) return S('Tumblr 博客');   // P3 /blog/<name>/<postId> 单帖不是订阅
  if (/^[\w-]+\.tumblr\.com$/.test(host) && host !== 'www.tumblr.com' && segs.length === 0)
    return S('Tumblr 博客');
  if (hostIs(host, 'reddit.com')) {
    // P3 RD 形态误认：/r/x/comments/<id> 单帖、/user/x/comments/<id> 不是订阅
    if ((a === 'user' || a === 'u') && b && (segs.length === 2
        || (segs.length === 3 && ['submitted', 'comments', 'upvoted', 'downvoted', 'gilded', 'overview', 'saved'].includes(c))))
      return S('Reddit');
    if (a === 'r' && b && (segs.length === 2
        || (segs.length === 3 && ['hot', 'new', 'top', 'rising', 'controversial'].includes(c))))
      return S('Reddit');
    return null;
  }
  if (hostIs(host, 'tiktok.com') && /^@[\w.-]+$/.test(a || '') && segs.length === 1)
    return S('TikTok 用户');
  if (hostIs(host, 'instagram.com') && segs.length === 1 && /^[A-Za-z0-9_.]+$/.test(a)
      && !IG_RESERVED.has(a.toLowerCase()))
    return S('Instagram 用户');
  return null;
}

// 已知游客态必失败的站点（2026-10-17 实测：pixiv 用户页直接 AuthenticationError 要 refresh-token、
// instagram graphql 401、x 时间线需登录）——无对应域名 cookie 时添加阶段就告知，
// 别让用户点完「立即检查」才看到失败，再连点三次触发「连续失败暂停」
const GUEST_HOSTILE = ['pixiv.net', 'instagram.com', 'twitter.com', 'x.com'];
// cookies.txt 域清单（add 时一次性读；导入 cookie 后由 main.js 调 resetCookieCache 失效缓存）
let _cookieDomainsCache = null;
function cookieDomains() {
  if (_cookieDomainsCache) return _cookieDomainsCache;
  const set = [];
  try {
    if (COOKIE && fs.existsSync(COOKIE)) {
      for (const line of fs.readFileSync(COOKIE, 'utf-8').split('\n')) {
        const t = line.trim();
        if (!t || (t.startsWith('#') && !t.startsWith('#HttpOnly_'))) continue;
        const d = (t.startsWith('#HttpOnly_') ? t.slice('#HttpOnly_'.length) : t).split('\t')[0];
        if (d) set.push(d.replace(/^\./, '').toLowerCase());
      }
    }
  } catch (e) {}   // #46⑥ 有意吞：cookies.txt 缺失/解析失败 = 无登录态，走「游客态预警」路径而非报错
  _cookieDomainsCache = set;
  return set;
}
function resetCookieCache() { _cookieDomainsCache = null; }
// B站登录 uid（cookies.txt 里 DedeUserID）：稍后再看这类无 uid 的「我的清单」
// owner 绑定基准（批次③）。纯解析可单测；浏览器直读模式拿不到则返回 null，
// 靠清单 ownerId/空清单冻结兜底。只读 cookie 文件，不发任何请求。
function parseBiliCookieUid(text) {
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t || (t.startsWith('#') && !t.startsWith('#HttpOnly_'))) continue;
    const parts = (t.startsWith('#HttpOnly_') ? t.slice('#HttpOnly_'.length) : t).split('\t');
    if (parts.length >= 7 && /bilibili\.com$/i.test(parts[0].replace(/^\./, '')) && parts[5] === 'DedeUserID' && /^\d+$/.test(parts[6].trim()))
      return parts[6].trim();
  }
  return null;
}
function biliCookieUid() {
  // P1 浏览器模式读陈旧 cookies.txt：选了浏览器登录态时 cookies.txt 是
  // 旧账号残留，拿它绑 owner/判换号必然误判。浏览器模式拿不到 uid 就
  // 返回 null，靠清单 ownerId（可比形态）/空清单冻结兜底。
  if (COOKIE_BROWSER) return null;
  try { return (COOKIE && fs.existsSync(COOKIE)) ? parseBiliCookieUid(fs.readFileSync(COOKIE, 'utf-8')) : null; }
  catch (e) { return null; }
}

// URL 推导兜底名（添加时即刻命名，不等网络回合）：
//   instagram.com/nasa → Instagram · nasa；x.com/foo → @foo；pixiv.net/users/6373294 → Pixiv · 6373294
// 拿到真名后由 adoptName 替换（_auto 标记=自动名，可被覆盖）；拿不到真名就保持这个，远比「订阅 6」清晰
function fallbackName(url, kind, handle) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  const segs = u.pathname.split('/').filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch (e) { return s; } });
  if (kind === 'x') return handle ? '@' + handle : null;
  if (kind === 'zhihu-user') {
    // 知乎用户兜底名：people/{token} 取 urlToken（真名由隐藏窗页头昵称 adoptName 回填）
    const zh = u.pathname.match(/people\/([\w.-]+)/);
    return zh ? '知乎 · ' + zh[1] : null;
  }
  if (kind === 'rss') {
    // feed URL 兜底名：域名本身（首检拉到 feed 后会被 feed 标题替换，_auto 标记可覆盖）
    return u.hostname.replace(/^www\./i, '');
  }
  if (kind === 'youtube') {
    const at = segs.find(s => s.startsWith('@'));
    if (at) return at;
    if (segs[0] === 'channel' && segs[1]) return 'YouTube 频道 ' + segs[1].slice(0, 24);
    if (segs[0] === 'c' && segs[1]) return 'YouTube · ' + segs[1];
    return null;
  }
  if (kind === 'bili-favorites') return 'B站收藏夹 · ' + (u.searchParams.get('fid') || '');
  if (kind === 'bili-watchlater') return 'B站稍后再看';
  if (kind === 'youtube-playlist') {
    const listId = u.searchParams.get('list') || '';
    if (listId === 'WL') return 'YouTube 稍后再看';
    if (listId === 'LL') return 'YouTube 喜欢的视频';
    return 'YouTube 播放列表 · ' + listId.slice(0, 12);
  }
  if (kind === 'bili-collection') return 'B站合集';
  if (kind !== 'gdl') return null;
  const _pu = parseSubUrl(url);
  const gdlSite = _pu ? matchGdlSite(_pu, segsOf(_pu)) : null;
  const label = String((gdlSite && gdlSite.name) || u.hostname.replace(/^www\./i, '')).replace(/\s*(用户|相册|博客)$/, '');
  // 结构性段优先：/users/6373294/illustrations 取 users 后的 id，而不是尾段 illustrations
  let id = '';
  for (let i = 0; i < segs.length; i++) {
    if (/^(users?|u|member|members)$/i.test(segs[i]) && segs[i + 1]) { id = segs[i + 1]; break; }
  }
  if (!id) id = segs.find(s => /^\d{3,}$/.test(s)) || segs[segs.length - 1] || '';
  if (!id) return null;
  return label + ' · ' + String(id).slice(0, 30);
}

// 回溯条数上限档位（#42）：0=不限；可选 10/20/50/100
const MAX_BACKFILL_CHOICES = [0, 10, 20, 50, 100];
function normMaxBackfill(v) {
  const n = Math.floor(Number(v) || 0);
  return MAX_BACKFILL_CHOICES.includes(n) ? n : 0;
}

// 公众号文章链接兜底名：优先 /s/<短 token>，否则 __biz 前 12 位；_auto 让 adoptName 拿到真名后可覆盖。
// 2026-11 端点校准后贴链接即可直加，文章页风控抓不到昵称是常态，不能再因此拒加。
function wereadFallbackName(url) {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/\/s\/([A-Za-z0-9_~\-]{4,})/);   // 短链 token 实测含 ~（如 T9~acg...）
    const token = m ? m[1] : (u.searchParams.get('__biz') || '').slice(0, 12);
    return token ? '公众号 · ' + token : null;
  } catch (e) { return null; }
}

// M-A5 公众号专用入口（只经 weread:add IPC 创建，classify 不自动识别——防与 RSS/单篇语义混淆）。
// intervalMin 强制 30 起步（设计 §4.1）；不维护 gone/lastSeen（同 RSS：列表只保留最近窗口）
function addWeread({ mpId, biz, url, name } = {}) {
  // P3 weread 字段钳制（导入包是不可信输入）：mpId/biz 限字符集长度，
  // url 只收 https 公众号链接——超长/对象/危险 URL 不得落盘。
  const mpIdS = (typeof mpId === 'string' || typeof mpId === 'number') ? String(mpId).trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(mpIdS)) return { ok: false, reason: '公众号 mpId 非法' };
  const bizS = biz === undefined || biz === null || biz === '' ? null
    : (typeof biz === 'string' && /^[A-Za-z0-9_~=-]{1,64}$/.test(biz.trim()) ? biz.trim() : undefined);
  if (bizS === undefined) return { ok: false, reason: '公众号 biz 非法' };
  let urlS = null;
  if (url !== undefined && url !== null && url !== '') {
    try {
      const u = new URL(String(url));
      if (u.protocol !== 'https:' || u.hostname !== 'mp.weixin.qq.com') return { ok: false, reason: '公众号链接非法（只收 mp.weixin.qq.com 的 https 链接）' };
      u.username = ''; u.password = '';
      urlS = u.toString().slice(0, 2048);
    } catch (e) { return { ok: false, reason: '公众号链接非法' }; }
  }
  mpId = mpIdS; biz = bizS; url = urlS;
  if (subs.some(s => s.kind === 'weread' && s.mpId === String(mpId))) return { ok: false, reason: '该公众号已在订阅中' };
  const auto = !String(name || '').trim() && url ? wereadFallbackName(url) : null;
  const sub = {
    id: newSubId(), kind: 'weread',
    mpId: String(mpId), biz: biz || null, url: url || null,
    name: sanitizeSubName(name) || auto || ('公众号 ' + (subs.length + 1)),
    _auto: !!auto,
    lastCheck: 0, lastNew: 0, known: [], checked: 0, baselined: false,
    autoBackfill: false, group: '',
    intervalMin: 30,       // 强制下限 30 分钟（读书接口频率红线，设计 §6.1）
    userPaused: false, autoTranscribe: false,
    latestN: 0, maxBackfill: 0,
  };
  subs.push(sub);
  const sv = save(); if (!sv.ok) { subs.pop(); return { ok: false, reason: '保存失败: ' + sv.reason }; }
  return { ok: true, sub: { ...sub, known: undefined } };
}

function add(url, name, maxBackfill) {
  const c = classify(String(url || '').trim());
  if (c && c.needFid) return { ok: false, reason: '这是 B站收藏夹链接但缺少 fid（夹子 id）：请在浏览器打开该收藏夹，复制带 fid= 的完整链接再添加（不会把它误当 UP 主订阅）' };
  // watch?v=&list= 歧义（批次④）：后端标记 needChoice，不擅自建整列表订阅，
  // UI 让用户选「只下这个视频 / 订阅整列表」后以无歧义链接重走添加。
  if (c && c.ambiguous) return { ok: false, needChoice: 'youtube-watch-list',
    videoId: c.videoId, listId: c.listId, subtype: c.subtype,
    videoUrl: 'https://www.youtube.com/watch?v=' + c.videoId,
    playlistUrl: c.url,
    reason: '这个链接同时带单个视频和播放列表，请选择只下这个视频还是订阅整列表' };
  if (c && findByUrl(c.url)) return { ok: false, reason: '已在订阅中，未重复添加' };
  if (!c) return { ok: false, reason: '支持 B站UP主/合集/收藏夹/稍后再看/专栏、知乎用户、YouTube频道/播放列表、X用户、快手主页、Pixiv/微博/Reddit/Instagram/Danbooru 等用户页（部分站点需先导入 cookie）' };
  const auto = name ? null : (c.nameHint || fallbackName(c.url, c.kind, c.handle));   // 用户没起名 → 形态命名/URL 兜底名（_auto 可被真名替换）
  const sub = {
    id: newSubId(), url: c.url,   // P0#3 canonical 重构后落盘，不存用户原串
    kind: c.kind, uid: c.uid || null, handle: c.handle || null,
    fid: c.fid || null, subtype: c.subtype || null, listId: c.listId || null,
    gdlForm: c.gdlForm || null, manualOnly: !!c.manualOnly,   // gallery-dl 收藏形态/风险门控（批次⑤）
    listSemantics: COLLECTION_KINDS.has(c.kind) ? 'collection' : 'author',
    ownerId: COLLECTION_KINDS.has(c.kind) ? (c.uid || (c.kind === 'bili-watchlater' ? biliCookieUid() : null)) : null,   // 私有清单绑 owner，换号暂停（批次②③：稍后再看绑登录 uid）
    name: sanitizeSubName(name) || auto || ('订阅 ' + (subs.length + 1)),
    _auto: !!auto,                    // 自动兜底名标记：adoptName 见到就替换（区别于用户手起的名）
    lastCheck: 0, lastNew: 0, known: [], checked: 0, baselined: false,
    autoBackfill: false,   // 是否回溯历史由添加后的确认弹窗决定（用户拒绝必须生效，不许 10 分钟后偷跑）
    group: '',             // #70②：分组名（空=未分组）
    intervalMin: c.manualOnly ? -1   // X 书签/IG 已保存默认仅手动同步（保号，批次⑤）
      : (COLLECTION_KINDS.has(c.kind) || c.gdlForm) ? COLLECTION_DEFAULT_INTERVAL_MIN
      : (c.kind === 'xhs-user' || c.kind === 'kuaishou-user' || c.kind === 'zhihu-user') ? 30 : 0,   // #70②：检查频率档位（0=跟随全局 10 分钟；可选 10/30/60）。小红书/快手/知乎强制 30 起步：检查走隐藏窗加载页面，高频风控风险高
    userPaused: false,     // #70②：用户手动暂停（与连续失败自动暂停 paused 区分）
    autoTranscribe: false, // #70④：新下载自动转写出字幕（本地 whisper）
    autoSubs: false,       // U1b：新下载抓平台官方字幕（yt-dlp --write-subs，B站/YouTube 有字幕源才有效）
    autoAudio: false,      // 2026-12-13 用户规格：新下载仅音频（转存 mp3），与订阅添加处三选项对应
    latestN: 0,            // ★★#7：增量检查只入队最新 N 条（0=不限制；追更连载只留最新话的场景）
    maxBackfill: normMaxBackfill(maxBackfill),   // #42：回溯条数上限（0=不限；从最新往回数，超出部分跳过）
    keepLatestN: 0,        // V09-04：播客只保留最新 N 期（0=不限；超出的旧期音频进回收站）
  };
  subs.push(sub);
  const sv0 = save(); if (!sv0.ok) { subs.pop(); return { ok: false, reason: '保存失败: ' + sv0.reason }; }
  // 已知游客态必失败的站点：cookie 里没有该域名 → 添加时就提醒（检查只会 401/AuthenticationError）
  let warning = null;
  if ((c.kind === 'gdl' || c.kind === 'x') && !name) {
    let host = '';
    try { host = new URL(sub.url).hostname.toLowerCase(); } catch (e) {}
    if (host.includes('pixiv.net')) {
      // Pixiv 特殊：cookie 完全无效（官方接口只认 OAuth refresh-token），有 cookie 也要走授权
      if (!pixivAuthorized()) warning = 'Pixiv 无法用 cookie 下载（官方接口只认 OAuth refresh-token）：设置 → Cookie 管理 → Pixiv 授权（一次性，登录即完成）';
    } else if (!COOKIE_BROWSER && GUEST_HOSTILE.some(h => host.includes(h)) && !cookieDomains().some(d => host.includes(d))) {
      warning = '该站点需要登录 Cookie 才能检查更新：设置 → Cookie 管理，导入该站点的 cookies.txt 后再点订阅卡片的 ⟳';
    }
  }
  if (c.manualOnly) warning = (warning ? warning + '；' : '')
    + '该清单属高风险登录态（' + (c.nameHint || '收藏清单') + '），默认仅手动同步不自动轮询；想开自动请在订阅设置改间隔（最低 60 分钟）';
  // B 站：异步拿真实 UP 主昵称（card 公开接口）；x/gdl：猜主页名（oEmbed / -K 元数据）——拿到就替换占位名
  // B站清单登录态提示（批次③）：私密收藏夹/稍后再看无登录态拉不到，添加时就说清，
  // 不等检查失败三连。公开收藏夹游客可看，故收藏夹只提醒、稍后再看强提醒。
  const biliLoggedIn = !!COOKIE_BROWSER || cookieDomains().some(d => d.includes('bilibili.com'));
  if (c.kind === 'bili-watchlater' && !biliLoggedIn)
    warning = '稍后再看必须登录 B站 才能同步：设置 → Cookie 管理扫码登录 B站（或选已登录的浏览器）后再点订阅卡同步';
  else if (c.kind === 'bili-favorites' && !biliLoggedIn)
    warning = '未检测到 B站登录态：公开收藏夹可直接同步，私密收藏夹需先在设置 → Cookie 管理扫码登录 B站';
  if (c.kind === 'youtube-playlist' && (c.subtype === 'watchlater' || c.subtype === 'liked')
      && !COOKIE_BROWSER && !cookieDomains().some(d => d.includes('youtube.com')))
    warning = 'YouTube 稍后再看/喜欢的视频是私有清单，必须带该账号登录态：设置 → Cookie 管理导入 YouTube cookies.txt（或选已登录的浏览器），登录态失效时同步会暂停、不会误判整夹移除';
  if (c.kind === 'zhihu-user') {
    // 知乎游客态实测被拦（2026-12-03 headless/headed Chrome 均跳 unhuman 风控页）——登录态存 persist:zhihu 分区（app 内受控窗），不读 cookies.txt
    warning = '知乎订阅建议先在受控浏览器登录一次（游客态可能被风控拦截）：设置 → 本土平台受控浏览 → 打开知乎';
  }
  if ((c.kind === 'bilibili' || c.kind === 'bili-articles') && c.uid && !name) {
    biliName(c.uid).then(n => adoptName(sub.id, n)).catch(() => {});
  } else if ((c.kind === 'gdl' || c.kind === 'x') && !name && !c.gdlForm) {
    guessName(sub.id);   // 收藏形态已有形态命名，不猜作者名覆盖（批次⑤）
  }
  return { ok: true, sub: { ...sub, known: undefined }, warning };
}

// 占位名（"订阅 N"）或自动兜底名（_auto）→ 真名替换（仅当还没被用户认领过）；改名后广播回调（队列标题同步用）
let _onName = null;
function onNameChange(cb) { _onName = cb; }
function adoptName(id, n) {
  if (!n) return;
  const s = get(id);
  if (!s) return;
  if ((s.name || '').startsWith('订阅 ') || s._auto) {
    const clean = sanitizeSubName(n); if (!clean) return;
    s.name = clean; s._auto = false; save();   // 真名落定，清自动名标记
    if (_onName) { try { _onName(id, s.name); } catch (e) {} }
  }
}

// X 主页显示名：oEmbed 公开接口（免 cookie、UTF-8 干净）。
// 不用 gallery-dl -K 取名的原因：其管道输出按 GBK+errors=replace 重编码，韩/日文名会被写成字面 '???'，环境变量救不回
async function xName(url) {
  try {
    const j = await getJson('https://publish.twitter.com/oembed?url=' + encodeURIComponent(url),
      { Referer: 'https://publish.twitter.com/' });
    const m = /Posts by ([^<]+?)</.exec(j.html || '');
    return m ? m[1].trim() : null;
  } catch (e) { return null; }
}

// gallery-dl 型订阅猜主页名：-K 拉单条元数据（不下载）。
// 注意 -j 不行——时间线这类目录型 URL 只输出目录结构拿不到作者信息；-K 是「key行 + 两空格value行」文本
function gdlName(url) {
  return new Promise(resolve => {
    const args = [...gdlBaseArgs(), '-K', '--range', '1-1'];
    args.push(...cookieArgs());
    args.push(...gdlProxyArgs(PROXY, COOKIE ? path.dirname(COOKIE) : null));
    args.push(url);
    // #46⑤ gallery-dl -K 输出容错解码（中文环境旁路输出可能吐 GBK）
    const dec = new TolerantDecoder();
    const child = procreg.register(spawn(pickEngine(exe('gallery-dl')), args, { windowsHide: true }));
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    // P3 stdout 无上限：引擎异常狂吐输出不得把主进程内存打爆，超限杀进程
    child.stdout.on('data', d => { buf = Buffer.concat([buf, d]); if (buf.length > 4 * 1024 * 1024) child.kill('SIGKILL'); });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', () => { clearTimeout(timer); resolve(parseKeywordsName(dec.decode(buf))); });
  });
}

// -K 文本解析：author['nick']/author['name']（twitter）等，按显示名优先级取
function parseKeywordsName(text) {
  const map = {};
  const re = /^([\w$]+)(?:\['(\w+)'\])?\s*$/;
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const m = re.exec(raw);
    if (m) { cur = m[2] ? m[1] + '.' + m[2] : m[1]; continue; }
    if (cur !== null && /^ {2}\S/.test(raw) && !(cur in map)) {
      const v = raw.slice(2).trim();
      if (v && v.length <= 40 && !/^\d+$/.test(v) && !/https?:\/\//i.test(v)) map[cur] = v;
    }
  }
  // 显示名优先，其次 IG 的 fullname/full_name（display name），最后 username（handle 兜底）。
  // IG 字段缺失是「订阅 N」占位名永不更新的根因（实测实锤：IG -K 只有 fullname/user.*，
  // 旧优先级链全是 twitter 系字段，IG 永远取不到名）
  return map['author.nick'] || map['user.nick'] || map['author.name'] || map['user.name']
    || map['fullname'] || map['user.full_name'] || map['user.username']
    || map['screen_name'] || map['uploader'] || null;
}

// 统一取名入口：X 先 oEmbed（回落 -K），gdl 直接 -K；拿到就认领
function guessName(id) {
  const s = get(id);
  if (!s) return;
  const url = s.url;
  let p = s.kind === 'x' ? xName(url) : Promise.resolve(null);
  p.then(n => n || gdlName(url)).then(n => adoptName(id, n)).catch(() => {});
}

// B 站用户昵称（card 公开接口，轻量、一般不触发风控；失败静默回落占位名）
async function biliName(uid) {
  try {
    const j = await getJson(`https://api.bilibili.com/x/web-interface/card?mid=${uid}`);
    return (j.data && j.data.card && j.data.card.name) || null;
  } catch (e) { return null; }
}
function remove(id) {
  const i = subs.findIndex(s => s.id === id);
  if (i < 0) return false;
  const [gone] = subs.splice(i, 1); const sv = save(); if (!sv.ok) { subs.splice(i, 0, gone); return false; } return true;
}

// V08-E2 订阅级媒体类型过滤（视频/图片/文本）：空/未设置 = 全部接收。
// 归类与入队引擎同源：video→yt-dlp；article→article；gdl/默认→gallery-dl（image）；
// feed 条目按 engineForFeedItem 实际分流结果归类（由调用方传入 feedEngine）。
const MEDIA_TYPES = ['video', 'image', 'text'];
function normMediaTypes(v) {
  if (v == null) return { ok: true, list: [] };
  if (!Array.isArray(v)) return { ok: false, reason: '媒体类型须为数组（可选 ' + MEDIA_TYPES.join('/') + '）' };
  const raw = v.map(x => String(x == null ? '' : x).trim().toLowerCase()).filter(Boolean);
  const bad = raw.filter(x => !MEDIA_TYPES.includes(x));
  if (bad.length) return { ok: false, reason: '未知媒体类型：' + bad.slice(0, 5).join('/') + '（只支持 ' + MEDIA_TYPES.join('/') + '）' };
  const set = new Set(raw);
  return { ok: true, list: MEDIA_TYPES.filter(t => set.has(t)) };   // 规范顺序 + 去重
}
function itemMediaCat(it, feedEngine) {
  const t = it && it.type;
  // V09-04 播客条目（带音频 enclosure）：既不是 video 也不是 image/text——
  // 它下载的是音频。返回 null 表示「不属于任何显式档位」，调用方按此处理：
  // 未设媒体类型过滤 → 全收（照旧）；显式设了过滤 → 不收（用户只要了别的类型）。
  // 不能按 feed 文章链接归类，否则「只收文本」的订阅会错收播客音频。
  if (it && it.podcast && it.audioUrl) return null;
  if (t === 'video') return 'video';
  if (t === 'article' || t === 'text') return 'text';
  if (t === 'gdl') return 'image';
  if (t === 'feed') return feedEngine === 'yt-dlp' ? 'video' : feedEngine === 'article' ? 'text' : 'image';
  return 'image';
}
function mediaAllowed(sub, it, feedEngine) {
  const mt = sub && sub.mediaTypes;
  if (!Array.isArray(mt) || !mt.length) return true;   // 未设置 = 全部允许
  const cat = itemMediaCat(it, feedEngine);
  if (!cat) return false;                            // 播客音频：显式过滤时不匹配任一档
  return mt.includes(cat);
}

// #70② 订阅属性更新（白名单字段，防注入未知键）
const UPDATABLE = ['name', 'userPaused', 'group', 'intervalMin', 'autoTranscribe', 'autoSubs', 'autoAudio', 'latestN', 'maxBackfill', 'observe', 'acceptSwap', 'mediaTypes', 'keepLatestN'];   // observe=R4 观察档（全日冷却自动转/用户批准执行解除）；mediaTypes=V08-E2 媒体类型过滤；keepLatestN=V09-04 播客只保留最新 N 期（0=不限）
function update(id, patch) {
  const s = get(id);
  if (!s) return { ok: false, reason: '订阅不存在' };
  if (!patch || typeof patch !== 'object') return { ok: false, reason: '无效的更新内容' };
  // P3 intervalMin 静默：非法档位旧实现默默保留旧值/归 0，用户以为改了
  // 实际没改。整批拒绝并显形（sub 快照仍回，调用方能刷新 UI）。
  if (patch.intervalMin !== undefined) {
    const allowed = s.manualOnly ? [-1, 60]
      : (isCollectionSub(s) || s.gdlForm) ? [30, 60, -1]
      : ['weread', 'xhs-user', 'kuaishou-user', 'zhihu-user'].includes(s.kind) ? [30, 60]
      : [0, 10, 30, 60];
    if (!allowed.includes(Number(patch.intervalMin)))
      return { ok: false, reason: '检查间隔档位不合法（该订阅可选 ' + allowed.join('/') + ' 分钟，-1=仅手动）',
        sub: { ...s, known: undefined } };
  }
  const _before = JSON.parse(JSON.stringify(s));   // 保存失败回滚内存态
  let renamed = null;
  for (const k of UPDATABLE) {
    if (patch[k] === undefined) continue;
    if (k === 'acceptSwap') {
      // 用户确认换号接受新清单（批次④）：旧 known 作废、下轮首检重建基线只记不下，
      // doneIds/本地文件保留；存量想下走回溯三选一同款手动回溯。
      if (patch[k] && s.swapSuspect) {
        // P2 acceptSwap 残留：旧实现只清 known/baseline，removedEvents/
        // lastSeen/goneSeen/invalidIds/gap/baseline 残留会让新清单首检
        // 误判移出/删帖/断档。派生状态全清（doneIds/本地文件保留）。
        s.known = []; s.baselined = false; s.checked = 0; s.removedSeen = {};
        s.removedEvents = []; s.removedIds = []; s.removedCount = 0;
        s.lastSeen = []; s.goneSeen = {}; s.goneSuspected = {}; s.invalidIds = [];
        s.emptyStreak = 0; s.firstEmptyAt = 0;
        delete s.gapPending; delete s.gapAt; delete s.gapAnchorId;
        delete s.baselinePending; delete s.baselineAnchorId;
        delete s.baselineGapPending; delete s.baselinePendingSince;
        delete s.evidenceBlocked; delete s.windowHeadId;
        s.ownerId = null; delete s.swapSuspect; delete s.ownerMismatch;
      }
      continue;
    }
    if (k === 'observe') {
      const wasObserve = !!s.observe;
      s.observe = !!patch[k];
      if (s.observe && !wasObserve) { s.observeSeenIds = []; s.observeFreshCount = 0; s.observeSince = Date.now(); }   // P3：关→开是新观察期，导入/存量残留计数不清会虚高
      // P2：导入 observe 曾无 observeUntil 永久卡观察档——开启时无未来到期即重置到次日零点，关闭即清
      if (s.observe) { if (!s.observeUntil || s.observeUntil <= Date.now()) { const d = new Date(); d.setHours(24, 0, 0, 0); s.observeUntil = d.getTime(); } if (!s.observeSince) s.observeSince = Date.now(); }
      else { s.observeUntil = 0; s.observeSince = 0; s.observeFreshCount = 0; s.observeSeenIds = []; }
    }
    else if (k === 'userPaused' || k === 'autoTranscribe' || k === 'autoSubs' || k === 'autoAudio') s[k] = !!patch[k];
    else if (k === 'group') s[k] = String(patch[k] || '').trim().slice(0, 20);
    else if (k === 'name') {
      // 手动改名（用户反馈：订阅 N 挂着难看还没法改）。空名/全空白拒绝，不静默吞
      const n = sanitizeSubName(patch[k]);
      if (!n) { Object.assign(s, _before); return { ok: false, reason: '订阅名称不能为空' }; }
      if (n !== s.name) { s.name = n; s._auto = false; renamed = n; }   // 用户起名后自动认领永不再覆盖
    }
    else if (k === 'intervalMin') {
      if (s.manualOnly) {
        // 风险门控清单（X 书签/IG 已保存）：只许手动或 ≥60 分钟显式开启（批次⑤）
        s[k] = [-1, 60].includes(Number(patch[k])) ? Number(patch[k]) : s[k];
      } else if (isCollectionSub(s) || s.gdlForm) {
        // 清单默认 60 分钟，可调 30/60/手动（-1=只手动同步，intervalDue 永不到期）
        s[k] = [30, 60, -1].includes(Number(patch[k])) ? Number(patch[k]) : s[k];
      } else if (s.kind === 'weread' || s.kind === 'xhs-user' || s.kind === 'kuaishou-user' || s.kind === 'zhihu-user') {
        // M-A5：weread 频率白名单收紧为 {30,60}，10 分钟档拒绝（读书接口频率红线）；
        // 小红书/快手/知乎同红线待遇（隐藏窗检查风控风险高，2026-11-19 拍板）
        s[k] = [30, 60].includes(Number(patch[k])) ? Number(patch[k]) : s[k];
      } else {
        s[k] = [0, 10, 30, 60].includes(Number(patch[k])) ? Number(patch[k]) : 0;
      }
    }
    else if (k === 'latestN') {   // ★★#7：0=不限制；1-100 有效，越界归 0（宁可不限制也不静默吞更新）
      const n = Math.floor(Number(patch[k]));
      s[k] = Number.isFinite(n) && n >= 1 && n <= 100 ? n : 0;
    }
    else if (k === 'maxBackfill') {   // #42：回溯条数上限（0=不限；档位枚举外归 0）
      s[k] = normMaxBackfill(patch[k]);
    }
    else if (k === 'keepLatestN') {   // V09-04：播客只保留最新 N 期（0=不限；1-100 有效，越界归 0）
      const n = Math.floor(Number(patch[k]));
      s[k] = Number.isFinite(n) && n >= 1 && n <= 100 ? n : 0;
    }
    else if (k === 'mediaTypes') {   // V08-E2：媒体类型过滤（非法整批拒绝保旧值；[]=清除=全收）
      const mv = normMediaTypes(patch[k]);
      if (!mv.ok) { Object.assign(s, _before); return { ok: false, reason: mv.reason }; }
      if (mv.list.length) s.mediaTypes = mv.list; else delete s.mediaTypes;
    }
  }
  const sv = save(); if (!sv.ok) { for (const k of Object.keys(s)) delete s[k]; Object.assign(s, _before); return { ok: false, reason: '保存失败: ' + sv.reason }; }
  return { ok: true, renamed, sub: { ...s, known: undefined } };
}

// ★★#7（机制借鉴 VidBee 的 onlyDownloadLatest，clean-room 重写）：增量清单按「只下最新 N 条」截取。
// 纯函数便于单测。items 顺序 = 源站枚举顺序：图站/B站动态/YouTube 最新在前；合集按时间正序、最新在尾。
// 语义：被截掉的不是「下轮重试」而是「本轮直接记 known 跳过」——用户开了这档就是只要最新的，
// 老的增量若每轮都留作 fresh 会永久反复入队（去重闸只挡活跃任务，挡不住 done 后的重复入队）
function latestCut(items, latestN, newestAtTail) {
  const arr = Array.isArray(items) ? items : [];
  const n = Math.floor(Number(latestN) || 0);
  if (n < 1 || n >= arr.length) return { enqueue: arr, skipped: 0 };
  const enqueue = newestAtTail ? arr.slice(arr.length - n) : arr.slice(0, n);
  return { enqueue, skipped: arr.length - n };
}

// P2 最近50取错端：清单类（合集/收藏夹/稍后再看/播放列表）条目按加入
// 顺序排列、最新在尾部，「最近 N」须取尾端；旧实现只有 bili-collection
// 取尾，其余清单取头部=最旧 50 条。有 favTime（收藏/加入时间）时以
// 时间降序为准（源站排序不可信时时间戳是唯一事实）。
function newestAtTailOf(sub) { return isCollectionSub(sub); }
function recentCut(items, n, sub) {
  const arr = Array.isArray(items) ? items : [];
  const withTime = arr.filter(it => it && Number(it.favTime) > 0);
  if (isCollectionSub(sub) && withTime.length >= Math.max(1, arr.length * 0.8)) {
    const sorted = [...arr].sort((x, y) => (Number(y.favTime) || 0) - (Number(x.favTime) || 0));
    return latestCut(sorted, n, false);
  }
  return latestCut(arr, n, newestAtTailOf(sub));
}

// B站订阅检查：bili-probe.exe 探针（wbi 签名 + 每次刷新游客指纹）拉动态列表（投稿视频+图文动态）。
// 背景：直接 Node 调 API 被 TLS 指纹风控 -352；探针是 PyInstaller 独立 exe（Python 指纹可过），只读列表不下载。
// pages：翻页数。登录态下充电专属图文会占满动态列表前排，多翻页才能看到穿插其中的投稿视频。
// B站专栏清单（2026-12-03 图文源扩展）：公开接口未登录直连（实测 code 0），仿 biliName 走 getJson。
// pages='all' 回溯翻页（30 页上限 ~600 篇，每页 400ms 间隔防风控）；增量检查翻 2 页
async function fetchBiliArticles(uid, pages = 1, getJsonFn, pageDelayMs = 400) {
  const items = [];
  const seen = new Set();
  const maxPage = pages === 'all' ? 30 : Math.max(1, Number(pages) || 1);
  const fetchJson = typeof getJsonFn === 'function' ? getJsonFn : getJson;   // 注入点：单测离线验 partial 标记
  // P2（第五批）：部分清单不得当完整——中途页失败/风控、或回溯撞 30 页上限且末页仍满，
  // 都标 items.partial（checkSub 据此不建基线/冻结删帖证据，backfill 据此不算回溯完成）。
  // 增量检查只翻 2 页是设计窗口（最新在前），满页不算 partial。
  const markPartial = (reason) => { items.partial = true; items.partialReason = reason; };
  for (let pn = 1; pn <= maxPage; pn++) {
    let j;
    try { j = await fetchJson(`https://api.bilibili.com/x/space/article?mid=${uid}&pn=${pn}&ps=20&sort=publish_time`); }
    catch (e) {
      if (pn === 1) throw new Error('B站专栏接口请求失败: ' + e.message);
      markPartial(`B站专栏清单不完整：第 ${pn} 页请求失败，已拿到 ${items.length} 篇，未观察到的将在下轮补查`);
      break;
    }
    if (j.code !== 0) {
      if (pn === 1) throw new Error('B站专栏接口风控 code=' + j.code + '（稍后自动重试）');
      markPartial(`B站专栏清单不完整：第 ${pn} 页风控 code=${j.code}，已拿到 ${items.length} 篇，未观察到的将在下轮补查`);
      break;
    }
    const arts = (j.data && j.data.articles) || [];
    for (const a of arts) {
      const id = String(a.id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      items.push({
        id, type: 'article',
        time: Number(a.publish_time) || 0,
        text: String(a.title || '').replace(/\s+/g, ' ').trim().slice(0, 80) || ('B站专栏 cv' + id),
        url: 'https://www.bilibili.com/read/cv' + id,
      });
    }
    if (arts.length < 20) break;
    if (pn === maxPage && pages === 'all') {
      markPartial(`B站专栏回溯撞 ${maxPage} 页上限（已拿到 ${items.length} 篇），更早的专栏未拉完，不算回溯完成`);
    }
    if (maxPage > 1 && pn < maxPage) await new Promise(r => setTimeout(r, pageDelayMs));
  }
  return items;
}

// P2（v0.4.5 审查第三批④）：bili-probe 条目只有 title、没有 text，而消费端
// （main kwMatch/任务标题）统一读 it.text——设了关键词的 B站订阅条目 text
// 为 undefined，kwMatch 全判不匹配、整批记 known 跳过（关键词过滤全吞）。
// 探针源码已补 text 字段，但已分发二进制要随引擎构建更新才生效；消费端
// 在此归一化 title→text，旧二进制立即自愈、不等重打。
function normalizeBiliItems(items) {
  for (const it of (Array.isArray(items) ? items : [])) {
    if (it && !it.text && it.title) it.text = it.title;
  }
  return items;
}
function fetchBiliDynamic(uid, pages = 1) {
  return new Promise((resolve, reject) => {
    const timeoutMs = pages === 'all' ? 15 * 60000 : (pages > 1 ? 120000 : 40000);
    const args = [uid];
    if (!COOKIE_BROWSER && COOKIE && fs.existsSync(COOKIE)) args.push(COOKIE);   // P1 浏览器模式不喂陈旧 cookies.txt 给探针
    args.push(String(pages));
    // P3：探针重试预算必须小于调用方超时（旧探针 -352 睡眠总计 180s，
    // 增量 2 页调用方 120s 必杀，永远等不到重试成功）。预留 5s 给输出/收尾。
    args.push(String(Math.max(10, Math.floor((timeoutMs - 5000) / 1000))));
    // 探针内部已 reconfigure UTF-8 输出
    const dec = new TextDecoder('utf-8');
    const child = procreg.register(spawn(pickEngine(exe('bili-probe')), args, { windowsHide: true }));
    let out = '', err = '';
    // 全量翻页可能几百页（每页 1.5s 间隔+请求耗时），给足 15 分钟
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', d => { out += d; if (out.length > 32 * 1024 * 1024) child.kill('SIGKILL'); });   // P3 stdout 上限
    child.stderr.on('data', d => { err = (err + d).slice(-65536); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out.trim().split('\n').pop() || '{}');
        if (j.code !== 0) {
          // 探针 code 语义（bili_probe.py）：-1=HTTP/网络层请求失败（连接/超时/HTTPError 如 412），
          // -352=B 站接口风控，其余为 B 站 API code。旧行把所有非 0 都说成「探针风控…或登录账号解除」，
          // 文案含「登录」→ main.js 失败分类计入 auth、ui.js 误弹「登录已过期」大横幅（mac 网络层失败被当登录过期）。
          const msg = String(j.msg || j.message || '').replace(/\s+/g, ' ').trim().slice(0, 120);
          if (Number(j.code) === -1) return reject(new Error('探针网络请求失败（非风控、与登录无关）: ' + (msg || 'HTTP/网络层错误')));
          return reject(new Error('探针风控 code=' + j.code + (msg ? '：' + msg : '') + '（稍后自动重试）'));
        }
        const items = normalizeBiliItems(j.items || []);
        // P2（第五批）：探针明示 partial（has_more 但游标丢失等）透传，不当完整清单
        if (j.partial) { items.partial = true; items.partialReason = j.partialReason || 'B站动态清单不完整（部分返回），未观察到的内容将在下轮补查'; }
        resolve(items);
      } catch (e) { reject(new Error('探针输出异常: ' + (err || out).slice(0, 80))); }
    });
  });
}

// ---- RSS/Atom feed 拉取与轻量解析（RSS 订阅追更）----
// 决策：不引重依赖——主进程没有 DOMParser，feed 需要的字段就标题/链接/id 几个，正则切块逐字段
// 提取足够可靠（RSS 2.0 与 Atom 结构都高度规整）；引 xml 解析库反而多一份打包体积与供应链面
const FEED_TIMEOUT_MS = 30 * 1000;   // feed 拉取上限（RSS/Atom 是公开 XML，30s 足够慢站）
const FEED_MAX_BYTES = 20 * 1024 * 1024;   // 异常超大响应截断保护（正常 feed 很少超过 1MB）

// 拉 feed 原文（第二批 SSRF）：走 netguard.guardedFetchBuffer——每跳（含首跳与
// 每次重定向）https-only（http 公网升 https）/DNS 全地址公网/钉已校验 IP/
// 重定向复检，30s 总超时、20MB 流式上限。feed 链接可由订阅导入/分享污染，
// 302 到内网或 DNS 重绑定在连接前拒。opts 仅供单测注入 lookup/get。
async function fetchFeed(url, opts = {}) {
  try {
    const { buffer } = await netguard.guardedFetchBuffer(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
        'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
      },
      maxBytes: FEED_MAX_BYTES, timeoutMs: FEED_TIMEOUT_MS, maxRedirects: 6,
      lookupImpl: opts.lookupImpl, getImpl: opts.getImpl,
    });
    return buffer.toString('utf-8');
  } catch (e) {
    if (e && e.code === 'REDIRECTS') throw new Error('feed 跳转次数过多（检查订阅链接）');
    if (e && e.code === 'TOO_LARGE') throw new Error('feed 响应异常过大（>20MB），已中止');
    if (e && e.code === 'HTTP') throw new Error('feed 地址返回 HTTP ' + e.status + '（检查订阅链接是否还有效）');
    if (e && e.code === 'TIMEOUT') throw new Error('feed 拉取超时 ' + (FEED_TIMEOUT_MS / 1000) + 's');
    throw new Error('feed 拉取失败: ' + String((e && e.message) || e));
  }
}

// XML 实体解码（feed 标题/链接常见 &amp; &lt; 与数字/十六进制实体）
function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return m; } })
    .replace(/&#(\d+);/g, (m, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return m; } })
    .replace(/&(amp|lt|gt|quot|apos);/g, (m, n) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[n]));
}

// 取块内第一个 <tag> 的文本内容：CDATA 优先，非 CDATA 剥内嵌 HTML 标签（标题里 <b> 之类防串块），解实体
function xmlTagText(block, tag) {
  const m = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>', 'i').exec(block);
  if (!m) return '';
  let v = m[1].trim();
  const cd = /^<!\[CDATA\[([\s\S]*)\]\]>$/i.exec(v);
  if (cd) v = cd[1];
  v = v.replace(/<[^>]+>/g, ' ');
  return decodeXmlEntities(v).replace(/\s+/g, ' ').trim();
}

// Atom 的 <link> 是属性形态且可能有多个（rel=self/alternate/enclosure）：
// 优先 rel="alternate" 或无 rel 的第一个 href，其余（self/enclosure 等）退而求其次
function atomLink(block) {
  const re = /<link\b([^>]*)>/gi;
  let m, fallback = '';
  while ((m = re.exec(block))) {
    const hrefM = /\bhref=["']([^"']*)["']/i.exec(m[1]);
    if (!hrefM) continue;
    const relM = /\brel=["']([^"']*)["']/i.exec(m[1]);
    const rel = ((relM && relM[1]) || '').trim().toLowerCase();
    const href = decodeXmlEntities(hrefM[1]).trim();
    if (!href) continue;
    if (!rel || rel === 'alternate') return href;
    if (!fallback) fallback = href;
  }
  return fallback;
}

// feed XML → 条目数组 [{ id, type:'feed', text: 标题, url: 文章链接 }]，附带 feedTitle（频道标题，订阅命名用）
// RSS 2.0（<item><link><guid>）与 Atom（<entry><link href><id>）两种都支持；解析失败抛错走 failStreak 链路
// V09-04：enclosure（播客音频直链）按块解析——与条目同块同源，杜绝「整份 feed 一次性
// 解析再按下标合并」的下标错位（无文章链接的条目被跳过后两数组长度不同，
// 播客标记会挂到别的条目上）。
function parseFeed(xml) {
  const text = String(xml || '').replace(/^\uFEFF/, '');
  const rssItems = text.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  const atomEntries = text.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  if (!rssItems.length && !atomEntries.length) {
    throw new Error('不是有效的 RSS/Atom feed（页面上找不到文章条目，可能是普通网页或链接已失效）');
  }
  const useAtom = atomEntries.length > rssItems.length;
  const blocks = useAtom ? atomEntries : rssItems;
  const items = [];
  for (const b of blocks) {
    let id = xmlTagText(b, 'guid') || xmlTagText(b, 'id') || '';
    let link = useAtom ? atomLink(b) : xmlTagText(b, 'link');
    // RSS 的 guid 若是 permalink 形态（无独立 link 时）可直接当链接用
    if (!link && /^[a-z][a-z0-9+.-]*:\/\//i.test(id)) link = id;
    // enclosure（播客音频）先取：有些播客 RSS 条目只有音频没有文章链接，
    // 这种条目此前整条被跳过 → 那一期永远下不到。
    const enc = podcastMod.enclosureOfBlock(b, useAtom);
    if (!link && enc) link = enc.audioUrl;   // 无文章链接但有音频：以音频直链为条目链接
    if (!id) id = link;
    if (!link) continue;   // 没有文章链接的条目（纯聚合摘要等）无法下载，诚实跳过
    const item = { id, type: 'feed', text: xmlTagText(b, 'title') || '未命名文章', url: link };
    // 播客条目：带音频 enclosure 的直接给音频直链（上层走 direct 引擎下音频）
    if (enc) { item.podcast = true; item.audioUrl = enc.audioUrl; item.audioMime = enc.audioMime; }
    items.push(item);
  }
  // 同一篇文章在 feed 里重复出现（同 guid 多分类等）：按 id 去重，防止一次检查重复入队
  const seen = new Set();
  const uniq = items.filter(it => !seen.has(it.id) && seen.add(it.id));
  if (!uniq.length) throw new Error('feed 里没有可下载的文章条目（条目均缺文章链接）');
  // feed 标题：取第一个条目块之前的第一个 <title>（RSS=channel 标题 / Atom=feed 标题，用于订阅命名）
  const head = text.split(useAtom ? /<entry[\s>]/i : /<item[\s>]/i)[0];
  uniq.feedTitle = xmlTagText(head, 'title') || null;
  return uniq;
}

// feed 原文 → 统一条目数组。V09-04：先判 JSON Feed（jsonfeed.org，纯 JSON 无 XML 块），
// 再走 RSS/Atom 解析（enclosure 已在 parseFeed 内逐块合并，无需再按下标合并）。
// 两条路径产出同构条目，上层（订阅检查/入队）无需分支。
async function fetchFeedItems(url) {
  const raw = await fetchFeed(url);
  if (podcastMod.looksLikeJsonFeed(raw)) return podcastMod.parseJsonFeed(raw);
  return parseFeed(raw);
}

// yt-dlp 条目归一：无 id 条目旧实现拼出 watch?v=undefined / /video/undefined。
// 有合法 URL 时从 URL 提取稳定 id（YouTube v/shorts、B站 BV、X status），
// 提取不到则以完整 URL 作 id（known 去重仍稳定）；id 与 URL 皆无的条目丢弃。
function normalizeYtDlpItems(entries) {
  const out = [];
  for (const e of (Array.isArray(entries) ? entries : [])) {
    if (!e || typeof e !== 'object') continue;
    let id = e.id === undefined || e.id === null ? '' : String(e.id).trim();
    const url = typeof e.url === 'string' && /^https?:\/\//i.test(e.url.trim()) ? e.url.trim() : null;
    if (!id && url) {
      const m = url.match(/[?&]v=([\w-]{6,})/) || url.match(/\/(?:shorts|live|embed)\/([\w-]{6,})/)
        || url.match(/\/video\/(BV[\w]+)/i) || url.match(/\/status\/(\d+)/);
      id = m ? m[1] : 'url:' + url;
    }
    if (!id || id === 'undefined' || id === 'null') continue;
    // 失效占位识别（批次③④）：标题占位（已失效视频/Deleted video/Private video 等）
    // 或 availability 明示 private/unavailable——标 unavailable，清单层标死不反复重试。
    // 形态待真机验证（yt-dlp flat 对失效条目的呈现各提取器不一），识别不到时按普通条目走失败退避兜底。
    const title = String(e.title || '');
    // P2 unavailable 误伤收紧：无括号英文占位（Deleted video）可能是真
    // 标题、needs_auth 是年龄/登录门（带 cookie 可下）——都不标失效；
    // 只认提取器生成的括号占位、B站系统失效文案、availability 明示
    // private/unavailable。误标失效=条目永久不入队，比重试一次代价大。
    const unavailable = /^(已失效视频|失效视频|已删除视频|\[已删除\]|\[Private video\]|\[Deleted video\])$/i.test(title.trim())
      || /^(private|unavailable)$/i.test(String(e.availability || ''));
    const item = { id, type: 'video', text: title, url };
    if (unavailable) item.unavailable = true;
    // fav_time 若可得则保留（批次③）：收藏时间/加入时间字段各提取器命名不一，有哪个留哪个，
    // 供「最近 50 条」排序与显形；拿不到不编造（待真机验证字段形态）
    const favTime = Number(e.fav_time || e.favorite_time || e.added_at || e.timestamp || e.release_timestamp) || 0;
    if (favTime > 0) item.favTime = favTime;
    // 同 id 重复条目（YouTube PL 同一视频可加两次）：只留一条防 fresh 双入队；
    // 一条失效占位一条正常时以正常为准（位置保留首次出现处）
    const prevIdx = out.findIndex(x => x.id === id);
    if (prevIdx >= 0) { if (out[prevIdx].unavailable && !item.unavailable) out[prevIdx] = item; continue; }
    out.push(item);
  }
  return out;
}

// YouTube 频道检查：yt-dlp flat-playlist（maxItems=0 时拉全部视频）
function fetchViaYtDlp(url, maxItems = 5, opts = {}) {
  return new Promise((resolve, reject) => {
    // --ignore-config：不加载用户/便携/系统默认 yt-dlp 配置（可能带
    // --cookies 等登录态，游客态会漏、登录态会被污染）；显式
    // --config-location（代理凭据文件）不受影响、照常加载。
    const args = ['--ignore-config', '--dump-single-json', '--flat-playlist', '--no-warnings', '--skip-download', '--encoding', 'utf-8'];
    if (maxItems > 0) args.push('--playlist-items', `1-${maxItems}`);
    if (!opts.guest) {   // 游客态保号：不带登录 Cookie（公开收藏夹/播放列表）
      if (COOKIE_BROWSER) args.push('--cookies-from-browser', COOKIE_BROWSER);
      else if (fs.existsSync(COOKIE)) args.push('--cookies', COOKIE);
    }
    // B站 线路/CDN 手动选线（#15）：bilibili URL 透传 --extractor-args "bilibili:cdn=<线路>"（前向兼容钩子）
    if (BILI_LINE && /bilibili\.com/i.test(url)) args.push('--extractor-args', 'bilibili:cdn=' + BILI_LINE);
    args.push(...ytDlpProxyArgs(PROXY, COOKIE ? path.dirname(COOKIE) : null));
    args.push(url);
    // 编码：yt-dlp 已强制 --encoding utf-8，但 ffmpeg/OS 层中文报错可能吐 GBK → TolerantDecoder（#46⑤）；
    // 全量/大量条目清单超时放宽（X 时间线 200 条约需数分钟）
    const dec = new TolerantDecoder();
    const child = procreg.register(spawn(pickEngine(exe('yt-dlp')), args, { windowsHide: true }));
    let buf = Buffer.alloc(0), err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'),
      maxItems === 0 ? 10 * 60000 : (maxItems > 20 ? 5 * 60000 : 60000));
    // P3 stdout 上限：全量清单 JSON 给足 128MB，超限杀进程走失败重试，
    // 不让异常输出无限吃内存；stderr 只留尾部
    child.stdout.on('data', d => { buf = Buffer.concat([buf, d]); if (buf.length > 128 * 1024 * 1024) child.kill('SIGKILL'); });
    child.stderr.on('data', d => { err = (err + dec.decode(d, { stream: true })).slice(-65536); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      const out = dec.decode(buf);
      if (code !== 0) return reject(new Error((err.split('\n').find(l => l.includes('ERROR')) || ('yt-dlp exit ' + code)).slice(0, 120)));
      try {
        resolve(parseYtDlpPlaylist(JSON.parse(out), maxItems));
      } catch (e) { reject(new Error('bad json from yt-dlp')); }
    });
  });
}

// yt-dlp flat 清单解析（纯函数）：透传总数 playlist_count/n_entries 与 owner，
// 全量拉取时实际条数 < 总数 = 清单被截断（cookie 中途失效/分页中断）→ partial，
// 冻结清单移除判定（批次②；旧实现丢弃总数，截断无从察觉会误判整夹移除）。
function parseYtDlpPlaylist(j, maxItems = 0) {
  const entries = (j && j.entries) || [];
  const items = normalizeYtDlpItems(entries);
  items.channel = (j && (j.channel || j.uploader)) || null;
  items.playlistTitle = (j && j.title) || null;
  const total = Number(j && (j.playlist_count != null ? j.playlist_count : j.n_entries));
  if (Number.isFinite(total) && total >= 0) items.totalCount = total;
  const owner = j && (j.uploader_id || j.channel_id);
  if (owner != null && String(owner).trim()) items.ownerId = String(owner).trim();
  // 被丢弃的条目（null/无 id 无 URL 的占位形态）：身份不可知，若恰是 known
  // 条目变失效占位，静默丢弃会让它被判「移出清单」——全量拉取时标 partial
  // 冻结移除判定（fresh 照常），宁可不判不可误判
  const dropped = entries.filter(e => !e || typeof e !== 'object'
    || !((e.id !== undefined && e.id !== null && String(e.id).trim()) || (typeof e.url === 'string' && /^https?:\/\//i.test(e.url.trim())))).length;
  if (!(maxItems > 0) && ((items.totalCount != null && entries.length < items.totalCount) || dropped > 0)) {
    items.partial = true;
    items.partialReason = dropped > 0 && !(items.totalCount != null && entries.length < items.totalCount)
      ? `清单有 ${dropped} 条无法识别的占位条目，本轮不判移出`
      : `清单不完整：应有 ${items.totalCount} 条、只拿到 ${entries.length} 条（可能登录态失效或分页中断），本轮不判移出`;
  }
  return items;
}

// gallery-dl --simulate 输出解析（纯函数，录制样本 evals 用）：`# 文件名` 行
// 顺序=页面枚举顺序，seq 为原始位置（range 对账用，重复文件名跳过但不重排
// 后续 seq——同名文件只记一条 known，重复入队只会下同一文件）。
// 无内容+报错/非零退出 = 拉取失败抛错，绝不当「空清单」把存量全判删帖；
// 有内容但退出码非 0 = 残缺清单标 partial（judgeGone 冻结删帖判定）。
function parseGdlSimulate(out, code, err) {
  const items = [];
  const seen = new Set();
  let seq = 0;
  for (const raw of String(out || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('#')) continue;
    const fname = line.slice(1).trim();
    if (!fname) continue;
    seq++;
    if (seen.has(fname)) continue;
    seen.add(fname);
    items.push({ id: fname, type: 'gdl', seq, text: fname });
  }
  if (!items.length) {
    const em = (String(err || '').split('\n').find(l => /error/i.test(l)) || '').trim();
    if (em) throw new Error(em.slice(0, 120));
    if (code !== 0) throw new Error('gallery-dl 退出码 ' + code + '（网络波动或 cookie 失效，下轮重试）');
  }
  if (code !== 0) items.partial = true;
  return items;
}

// gallery-dl 通用订阅检查：--simulate 拉清单（`# 文件名` 行，顺序=页面枚举顺序），文件名作 known id
function fetchViaGdl(url, maxItems = 20, opts = {}) {
  return new Promise((resolve, reject) => {
    const args = [...gdlBaseArgs(!!opts.guest), '--simulate', '--range', `1-${maxItems}`];
    if (!opts.guest) args.push(...cookieArgs());   // 游客态保号：不带登录 Cookie/token
    args.push(...gdlProxyArgs(PROXY, COOKIE ? path.dirname(COOKIE) : null));
    args.push(url);
    const dec = new TolerantDecoder();   // 配置文件已强制 gallery-dl 输出 UTF-8；GBK 回退保险（#46⑤）
    const child = procreg.register(spawn(pickEngine(exe('gallery-dl')), args, { windowsHide: true }));
    let buf = Buffer.alloc(0), err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), maxItems > 20 ? 5 * 60000 : 120000);
    child.stdout.on('data', d => { buf = Buffer.concat([buf, d]); if (buf.length > 32 * 1024 * 1024) child.kill('SIGKILL'); });   // P3 stdout 上限
    child.stderr.on('data', d => { err = (err + dec.decode(d, { stream: true })).slice(-65536); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      try { resolve(parseGdlSimulate(dec.decode(buf), code, err)); }
      catch (e) { reject(e); }
    });
  });
}

// 老订阅补救：名字还是占位（如订阅时缺 cookie / API 瞬断）→ 每轮检查前后重试认领。
// _auto（URL 兜底名）同样要补救——真名到了就换掉「Instagram · nasa」这类临时名
// 返回 Promise（供入队前 await，标题才带真名）；非占位名/不支持的类型返回 null
function refreshName(id) {
  const s = get(id);
  if (!s) return null;
  if (!(s.name || '').startsWith('订阅 ') && !s._auto) return null;
  if (s.kind === 'bilibili' || s.kind === 'bili-articles') { if (s.uid) return biliName(s.uid).then(n => adoptName(id, n)).catch(() => {}); }
  if ((s.kind === 'gdl' || s.kind === 'x') && !s.gdlForm) return guessName(id);
  return null;
}

// P2（夜审计漏下⑦）：intervalMin 到期判定。旧实现只看 lastCheck（成功才更新），
// 失败订阅 lastCheck 不动 → 30/60 分钟档实际每轮（10 分钟）重试，风控面放大。
// 到期基准 = max(lastCheck, lastFailAt, lastAttemptAt)：失败/登录失效跳过也算
// 一次尝试，间隔从尝试时刻起算。globalMin=全局轮询间隔（分钟），档位不大于
// 全局间隔时恒到期（跟随全局轮）。
function intervalDue(sub, nowMs, globalMin) {
  const iv = Number(sub && sub.intervalMin) || 0;
  if (iv < 0) return false;   // 手动档（清单语义）：自动轮询永不到期，手动单查走 onlyId 不经此闸
  if (!(iv > (Number(globalMin) || 0))) return true;
  const last = Math.max(Number(sub.lastCheck) || 0, Number(sub.lastFailAt) || 0, Number(sub.lastAttemptAt) || 0);
  return (nowMs || Date.now()) - last >= iv * 60 * 1000;
}

// P2（夜审计漏下②）：增量窗口断档检测。停更/暂停/关机期间发帖超过检查窗口时，
// 本轮清单整窗都是 fresh、与 known 零重叠——窗口尾部与上轮头部之间可能还有
// 没观察到的中间篇，旧实现静默漏下且 lastSeen 被整窗覆盖、再无痕迹。
// 判定（纯函数）：已建基线、有 known、本轮非 partial、整窗 fresh（零重叠）、
// 且窗口已拉满（条数 ≥ 该 kind 检查窗口上限，或 weread articles 页拉满
// windowFull）→ 疑似断档。latestN>0 是用户主动只要最新 N 条，不报断档；
// bili-collection 拉全量无窗口，不报。cap 未知 kind（滚动窗口/feed）用 10
// 作下限：小作者删光旧帖+发 ≥10 新帖会误报疑似，补回溯锚点限定无害。
const CHECK_WINDOW_CAP = { x: 20, gdl: 20, youtube: 25, 'bili-articles': 40 };
function detectWindowGap(sub, items, freshCount) {
  if (!sub || !sub.baselined || !(sub.known || []).length) return false;
  if (isCollectionSub(sub) || (Number(sub.latestN) || 0) > 0) return false;   // 清单拉全量 diff，无窗口断档
  if (!items || items.partial || !items.length) return false;
  if (freshCount !== items.length) return false;   // 有重叠 = 连续性已证明
  if (items.windowFull) return true;
  const cap = CHECK_WINDOW_CAP[sub.kind] || 10;
  return items.length >= cap;
}
// 能靠更深回溯补断档的 kind（回溯窗口 > 检查窗口）；其余（rss/小红书/快手/
// 知乎回溯同窗）只能显形，补不了的诚实降级（手动回溯=用户确认后清除标记）。
const GAP_BACKFILL_KINDS = new Set(['bilibili', 'bili-articles', 'youtube', 'gdl', 'x', 'weread']);

// P0#3 检查/回溯前复检：存量/导入订阅的 url 必须过现行 classify 且
// kind 一致，fetch 用 canonical url——冒认 host 的存量订阅在此被拦，
// 绝不自动 GET。weread 无 url 形态（mpId 驱动）跳过。
function validatedFetchUrl(sub) {
  if (!sub || sub.kind === 'weread' || !sub.url) return sub && sub.url;
  const c = classify(sub.url);
  if (!c || c.needFid || c.ambiguous || c.kind !== sub.kind)
    throw new Error('订阅链接形态非法或与订阅类型不一致，已暂停自动检查（防冒认链接自动访问）：' + String(sub.url).slice(0, 120));
  return c.url;
}
// 检查一轮。回调 onNew(sub, item) 通知新内容
async function checkSub(sub, onNew, opts = {}) {   // opts.forceRetry：手动单查绕过失败退避/上限（用户明确要重试）
  const fetchUrl = validatedFetchUrl(sub);
  let items = null;
  if (sub.kind === 'bilibili') items = await fetchBiliDynamic(sub.uid, 2);   // 翻 2 页——充电专属图文会占满第一页，投稿视频常被推到第二页
  else if (sub.kind === 'x') {
    // X 走 gallery-dl：yt-dlp 根本没有用户时间线提取器（--list-extractors 只有单条推文），
    // flat-playlist 必报 Unsupported URL；gallery-dl 的 twitter 提取器原生支持主页时间线，图+视频一起下（需 x.com cookie）
    // P1 gdl 收藏 20 条窗口误报/尾部永不见：收藏形态（书签/喜欢/列表）
    // 窗口扩到 100——基线 known 覆盖更深，头部条目移出后尾部旧条目
    // 重新入窗时已在 known、不再误报 fresh；仍拉满窗口时 warning 显形
    // 「只观察最近 100 条」，不假装全量。普通时间线维持 20（风控面）。
    items = await fetchCollectionGuestFirst(sub, fetchUrl, sub.gdlForm ? 100 : 20, _gdlFetch || fetchViaGdl);
  }
  else if (sub.kind === 'gdl') items = await fetchCollectionGuestFirst(sub, fetchUrl, sub.gdlForm ? 100 : 20, _gdlFetch || fetchViaGdl);
  else if (sub.kind === 'youtube') items = await fetchViaYtDlp(fetchUrl, 25);
  // RSS/Atom：HTTP 直拉 XML（公开内容，不需要浏览器窗口/cookie），解析后与 known 比对增量
  else if (sub.kind === 'rss') items = await fetchFeedItems(fetchUrl);
  // M-A5 公众号：读书接口拉最近文章列表（60s 节流闸内串行；失效拋 e.wereadExpired 由 main 短路不计 failStreak）
  else if (sub.kind === 'weread') {
    if (!_wereadFetch) throw new Error('微信读书模块未就绪');
    items = await _wereadFetch(sub, 1);   // 增量检查只看首页窗口（~20 条）
  }
  // B 落地小红书主页：受控会话隐藏窗口抓 user_posted 清单（失效拋 e.xhsExpired 由 main 短路不计 failStreak）
  else if (sub.kind === 'xhs-user') {
    if (!_xhsFetch) throw new Error('小红书模块未就绪');
    const xr = await _xhsFetch(sub);
    items = xr.items;
    items.windowVariable = true;   // 滚动窗口深度浮动：judgeGone 收缩冻结（夜审计③）
    if (xr.partial) { items.partial = true; items.partialReason = xr.partialReason || '小红书主页清单不完整（首屏未解析到），本轮不判删帖'; }
    if (xr.mpName) items.mpName = xr.mpName;   // 作者昵称走 adoptName 通道（同 weread mpName）
  }
  // 快手主页：受控会话隐藏窗抓 visionProfilePhotoList 清单（游客态可看部分主页；被跳登录拋 e.ksExpired 由 main 短路）
  else if (sub.kind === 'kuaishou-user') {
    if (!_ksFetch) throw new Error('快手模块未就绪');
    const kr = await _ksFetch(sub);
    items = kr.items;
    items.windowVariable = true;
    if (kr.partial) { items.partial = true; items.partialReason = kr.partialReason || '快手主页清单不完整（首屏未解析到），本轮不判删帖'; }
    if (kr.mpName) items.mpName = kr.mpName;
  }
  // 知乎用户：受控会话隐藏窗真实渲染抓文章/回答链接（游客态可看最近窗口；被跳登录/风控页拋 e.zhihuExpired 由 main 短路）
  else if (sub.kind === 'zhihu-user') {
    if (!_zhihuFetch) throw new Error('知乎模块未就绪');
    const zr = await _zhihuFetch(sub);
    items = zr.items;
    items.windowVariable = true;
    if (zr.partial) { items.partial = true; items.partialReason = zr.partialReason || '知乎主页清单不完整（页面未完整渲染），本轮不判删帖'; }
    if (zr.mpName) items.mpName = zr.mpName;
  }
  // B站专栏：公开 API 直连（未登录实测可用 2026-12-03），无需浏览器窗口
  else if (sub.kind === 'bili-articles') items = await fetchBiliArticles(sub.uid, 2);
  // 合集订阅：flat-playlist 全量秒回（实测 119 项几秒），必须拉全量——合集按时间正序追加，
  // 只看前 N 条永远看不到新集（新内容在尾部）；known 集合本身有去重，全量不炸
  else if (sub.kind === 'bili-collection' || sub.kind === 'bili-favorites' || sub.kind === 'bili-watchlater' || sub.kind === 'youtube-playlist') {
    try { items = await fetchCollectionGuestFirst(sub, fetchUrl, 0, _collectionFetch || fetchViaYtDlp); }   // 清单全量 diff；公开夹游客态优先（保号），私密才回落登录态
    catch (e) {
      // YouTube 私有清单 cookie 失效文案（批次④）：明确报登录态、不判整夹移除
      if (sub.kind === 'youtube-playlist' && (sub.subtype === 'watchlater' || sub.subtype === 'liked'))
        throw new Error('YouTube 登录态失效或无权访问该私有清单，请重新导入 YouTube cookies.txt（或选已登录的浏览器）后重试；已暂停判定，不会误判整夹移除。原始错误：' + e.message);
      throw e;
    }
  }
  if (!items) return { ok: false, reason: '未知订阅类型' };
  // M-A5：fetchForSub 把 cover 拿到的公众号真名挂在 items.mpName 上（数组契约不变）。
  // 只在自动兜底名/占位名时认领，用户手起的名不动（adoptName 内部判 _auto）。
  if (sub.kind === 'weread' && items.mpName) adoptName(sub.id, items.mpName);
  if (sub.kind === 'xhs-user' && items.mpName) adoptName(sub.id, items.mpName);   // 小红书：主页昵称回填订阅名
  if (sub.kind === 'kuaishou-user' && items.mpName) adoptName(sub.id, items.mpName);   // 快手：主页昵称回填订阅名
  if (sub.kind === 'zhihu-user' && items.mpName) adoptName(sub.id, items.mpName);   // 知乎：主页昵称回填订阅名
  // 浏览器登录态预警：选了浏览器且（未安装/正在运行）→ 本次 gdl/yt-dlp 检查大概率按游客态跑
  // （gallery-dl 静默回落，结果看着正常实则没带登录态）或直接失败。塞进返回值的 warning
  // 字段透传（前端订阅卡片已会显示）；检查频率低（默认 10 分钟一轮），无需做去重
  const cbWarn = COOKIE_BROWSER ? cookieBrowserWarning(COOKIE_BROWSER) : null;

  const known = new Set(sub.known || []);
  if (sub.failAttempts) for (const fid of Object.keys(sub.failAttempts)) if (known.has(fid)) delete sub.failAttempts[fid];   // 已记 known 的失败账清掉，防显形计数陈旧
  // A1 删帖证据状态机（2026-12-10）：判定逻辑抽为纯函数 judgeGone（文件头部，单测覆盖）。
  // 三项结构修正：① 确认阈值 2 轮→3 轮（2 轮=疑似消失，橙）；② 部分返回轮证据冻结（原实现注释说
  //   跳过判定但观察循环仍累加）；③ 删除事件改 append-only 账本 goneEvents，sourceDeleted/gone/goneAt
  //   由账本派生，不再随轮整体替换（外部审计 P0-1：连续 2 轮只是降误报，不是证据分级）
  const collection = isCollectionSub(sub);
  if (collection) {
    // 稍后再看清单未必带 owner：用登录 cookie 的 uid 补（换号时 cookie uid 变 → mismatch 暂停）
    if (sub.kind === 'bili-watchlater' && !items.ownerId) { const cu = biliCookieUid(); if (cu) items.ownerId = cu; }
    // owner 绑定：首次拿到 owner 即绑定；之后对不上 = cookie 换号，整轮暂停
    // （绝不把整夹差异当增删执行）。无 owner 可取的清单靠空清单/partial 冻结兜底。
    const gate = ownerGate(sub, items);
    if (gate === 'bind') sub.ownerId = items.ownerId;
    if (gate === 'mismatch') {
      sub.ownerMismatch = { expected: String(sub.ownerId), actual: String(items.ownerId), at: Date.now() };
      const sv = save();
      return { ok: true, ownerMismatch: true, fresh: 0, enqueued: 0, newCount: 0, gone: 0, removed: 0,
        total: items.length, partial: true, saveOk: !!sv.ok,
        warning: '登录账号与订阅时不一致，已暂停该清单同步（防换号误判整夹增删）；切回原账号后自动恢复，或删除后重新添加'
          + (sv.ok ? '' : '；状态保存失败：' + (sv.reason || '未知')) };
    }
    if (sub.ownerMismatch) delete sub.ownerMismatch;
    // WL/LL 换号启发式暂停（批次④）：零重叠+条数剧变 → 整轮不入队不判移出，等用户确认
    if (detectListSwap(sub, items)) {
      sub.swapSuspect = { at: Date.now(), knownCount: (sub.known || []).length, newCount: items.length };
      const sv = save();
      return { ok: true, swapSuspect: true, fresh: 0, enqueued: 0, newCount: 0, gone: 0, removed: 0,
        total: items.length, partial: true, saveOk: !!sv.ok,
        warning: '清单与已知内容零重叠或近乎零重叠，疑似 YouTube 登录账号已更换，已暂停同步（防误判整夹增删）；确认换号请在订阅设置里「接受新清单」，切回原账号则自动恢复'
          + (sv.ok ? '' : '；状态保存失败：' + (sv.reason || '未知')) };
    }
    if (sub.swapSuspect) delete sub.swapSuspect;
  }
  // 判定分流：collection 走 judgeCollection（移除账本），author 走 judgeGone（删帖账本），互不污染
  const judgment = collection
    ? (() => { const j = judgeCollection(sub, items, Date.now());
        return { fresh: j.fresh, gone: [], goneAtNew: {}, rounds: {}, suspected: {}, gs: {},
          blocked: j.blocked, revived: [], removed: j.removed, readded: j.readded, invalid: j.invalid || [], rs: j.rs, blockReason: j.blockReason,
          emptyStreak: j.emptyStreak || 0, firstEmptyAt: j.firstEmptyAt || 0, emptied: !!j.emptied }; })()
    : judgeGone(sub, items, Date.now());
  const fresh = judgment.fresh;
  const gone = judgment.gone;
  sub.goneSeen = judgment.gs;
  sub.goneSuspected = judgment.suspected;   // UI：「疑似消失 N（M 轮未观察）」橙色徽章
  let pendingReadded = [];
  if (collection) {
    sub.removedSeen = judgment.rs;
    sub.emptyStreak = judgment.emptyStreak || 0;
    sub.firstEmptyAt = judgment.firstEmptyAt || 0;
    const ev = sub.removedEvents || (sub.removedEvents = []);
    // 2026-12-19 二轮性能：latestType 索引一次建好（原每个 id 扫全账本 → O(移除数×账本)）
    const latestRemoved = new Map();
    for (const e of ev) if (e && e.id) latestRemoved.set(e.id, e.type || null);
    const pushRemovedEv = (id, type) => { ev.push({ id, at: Date.now(), type }); latestRemoved.set(id, type); };
    for (const id of judgment.removed) if (latestRemoved.get(id) !== 'removed') pushRemovedEv(id, 'removed');
    // P1 readded 落账时序：加回事件旧实现入队前就落账——入队失败/被拒
    // 后最新事件已是 readded，条目又在 known 里，下轮不再 fresh，永久
    // 漏下。现延迟到入队处置确定后（见下方 settleReadded）：已下载过
    // （doneIds）的立即撤销标记，未下载的等本轮真入队/处置成功才落账，
    // 失败保持 removed 状态下轮继续 fresh 重试。
    const doneSet0 = new Set(sub.doneIds || []);
    for (const id of judgment.readded) {
      if (latestRemoved.get(id) !== 'removed') continue;
      if (doneSet0.has(id)) pushRemovedEv(id, 'readded');
      else pendingReadded.push(id);
    }
    const compacted = compactLedger(ev, 5000);
    if (compacted.dropped) sub.removedEventsDropped = (sub.removedEventsDropped || 0) + compacted.dropped;
    sub.removedEvents = compacted.events;
    deriveRemovedState(sub);   // 移出≠删帖：只记 removedEvents，goneEvents/sourceDeleted 不动、永不删本地
    sub.invalidIds = (judgment.invalid || []).slice(0, 500);   // 源头失效占位显形（不入队、不判移出）
  }
  sub.evidenceBlocked = (judgment.blocked || !!items.partial || judgment.shrinkFrozen > 0) || undefined;   // shrinkFrozen：窗口收缩尾部证据冻结（夜审计③）   // 本轮证据不可用（部分返回，含公众号 cover-only 降级），UI 可显形「暂时无法判断」
  {
    const ev = sub.goneEvents || [];
    const latestGone = new Map();
    for (const e of ev) if (e && e.id) latestGone.set(e.id, e.type || 'gone');
    const pushGoneEv = (obj) => { ev.push(obj); latestGone.set(obj.id, obj.type || 'gone'); };
    for (const id of judgment.gone) {
      if (latestGone.get(id) !== 'gone') pushGoneEv({ id, at: judgment.goneAtNew[id] || Date.now(), rounds: judgment.rounds[id] || GONE_CONFIRM_ROUNDS, type: 'gone' });
    }
    // 1.6 复活写撤销事件（账本可查、派生状态撤销），不删历史事件
    for (const id of (judgment.revived || [])) {
      if (latestGone.get(id) === 'gone') pushGoneEv({ id, at: Date.now(), type: 'retracted' });
    }
    // 账本压实（P2 截断丢账同 removedEvents）：每 id 最新事件必留，
    // 淘汰计数显形并抬 sourceDeleted 下限不回退
    const compacted = compactLedger(ev, 5000);
    if (compacted.dropped) {
      sub.goneEventsDropped = (sub.goneEventsDropped || 0) + compacted.dropped;
      const distinctGone = new Set(ev.filter(e => e && e.type !== 'retracted').map(e => e.id)).size;
      sub.goneCountFloor = Math.max(sub.goneCountFloor || 0, distinctGone);
    }
    sub.goneEvents = compacted.events;
  }
  // lastSeen = 最近观察窗口（gone 判定基准）：普通订阅列表最新在前取头部；
  // 合集按时间正序追加，新内容在尾部 → 取尾部 100，否则合集变长会误报「源头删帖」；
  // RSS 无 gone 判定，不维护 lastSeen（省内存，也避免误用）
  const seenIds = items.map(it => it.id);
  // 复审第二批 P2：清单不完整（引擎 partial/限流残缺，或 judgeGone 判定部分返回）
  const partialList = !!items.partial || !!judgment.blocked;
  // 1.6 部分返回轮不覆盖 lastSeen 基线（否则下一轮基线被残缺窗口污染）
  // 夜审计③：窗口型订阅本轮窗口收缩时不覆盖 lastSeen 基线——覆盖成小窗口后
  // 下轮基线变短、冻结的尾部条目再无从复核；保留大窗口等深度恢复轮再更新。
  const windowShrank = items.windowVariable && seenIds.length < (sub.lastSeen || []).length;
  if (!partialList && !windowShrank && sub.kind !== 'rss' && sub.kind !== 'weread') sub.lastSeen = (collection ? seenIds.slice(-100) : seenIds.slice(0, 100));
  // 夜审计②：断档检测须在 known 被本轮 fresh 并入前判定（fresh 已由 judgeGone
  // 按旧 known 算出）；锚点=上轮完整清单头部 id，补回溯只补锚点之前（更新）
  // 的条目，不把用户没要的历史整批拉进来。已 pending 时保留原锚点/时刻。
  const gapDetected = !partialList && detectWindowGap(sub, items, fresh.length);
  if (gapDetected && !sub.gapPending) {
    sub.gapPending = true;
    sub.gapAt = Date.now();
    sub.gapAnchorId = sub.windowHeadId || (sub.lastSeen || [])[0] || null;
    delete sub.gapNextAt; delete sub.gapFailStreak;
  }
  if (!partialList && items.length) sub.windowHeadId = items[0].id;   // 下轮断档锚点（完整轮才更新）

  // 基线判定（P1-6）：只认 baselined 标记。旧条件含 !known.length——订阅时作者 0 帖
  // 首检基线 known=[]，下轮首批新帖仍命中基线被全记 known 不下载，永久漏。
  // 复审第二批 P2：首检清单残缺（partial/限流只拿到前几条）不得建基线——旧实现
  // 照常置 baselined，下轮完整清单里残缺部分之外的旧内容整批当新内容下载。
  // 残缺轮只把已见条目并入 known（不下载、不置 baselined），下轮拿到完整清单
  // 再建基线；待基线状态用 baselinePending 显式标记，与「存量对象 known 非空
  // 且 checked>0 但 baselined 漏标」（应走增量）区分开。
  let observePendingIds = [];   // P3 观察档计数只计真正待批准入队的条目（见下方 recordObserveFresh）
  // 增量入队共用（正常增量 / partial 待基线推进 / 接口恢复补中间篇三路同一语义）：
  // latestN 截取、onNew 返回值记账（false 不记 known 下轮重查、'skip' 记 known、
  // 已入队等 markKnown 回写）与观察档计数口径不许三处漂移。
  let failSkipped = 0;
  let settledRecorded = new Set();   // 本轮已处置条目（readded 延迟落账判定）
  const enqueueFresh = async (list) => {
    let recorded = 0, enqueued = 0;   // recorded=已处置记账（含 skip）；enqueued=真入队（通知/lastNew 只认这个）
    const recordedIds = new Set();   // P1 readded 延迟落账判定用
    const cut = recentCut(list, sub.latestN, sub);   // P2 最近N清单取尾端/favTime 序
    const cutIds = new Set(cut.enqueue.map(i => i.id));
    observePendingIds = cut.enqueue.filter(i => i.type !== 'text' && itemRetryGate(sub, i.id, Date.now(), opts.forceRetry).ok).map(i => i.id);   // latestN 窗口外已记 known 跳过、纯文字/失败退避中不入队，都不算待批准
    for (const it of list) {
      if (!cutIds.has(it.id)) { known.add(it.id); recordedIds.add(it.id); continue; }   // latestN 跳过=用户处置，算已处置
      // P2（第三批⑦）：确定性失败条目退避/耗尽期间不入队、不记 known
      // （记 known 等于永久放弃）；显形计数走返回值 warning + 订阅卡徽章。
      if (!itemRetryGate(sub, it.id, Date.now(), opts.forceRetry).ok) { failSkipped++; continue; }
      let nr;
      if (onNew) {
        nr = onNew(sub, it);
        if (nr && typeof nr.then === 'function') nr = await nr.catch(() => false);
        if (nr === false) continue;
      }
      if (nr === 'skip' || !onNew) known.add(it.id);
      if (nr === true) enqueued++;   // 'skip'（纯文字/关键词）与 'pending'（gdl 待合并段）都不算已入队
      recorded++; recordedIds.add(it.id);
    }
    return { recorded, enqueued, skippedLatest: cut.skipped, recordedIds };
  };
  if (!sub.baselined && (sub.checked === 0 || !(sub.known || []).length || sub.baselinePending)) {
    // P1（v0.4.5 审查①）：partial 首检旧实现每轮只并 known 不入队——articles 接口
    // 长期不可用（风控常态）时基线永不建成、之后每篇新文都被基线分支吞掉；
    // 接口恢复那轮整窗又全记 known，中间篇永不补。现建「可推进的待基线」：
    // 首轮 partial 以最新一条为锚点（baselineAnchorId，订阅时刻的最新篇，只记
    // known 不下载，同正常基线语义）+ baselineGapPending 显形中间篇待补；
    // 后续 partial 轮的新条目是锚点之后的增量，照常入队不再吞；完整清单到达
    // 时以锚点在清单中的位置为界：锚点之前（更新，含中间篇）未 known 的补
    // 入队，锚点及之后（订阅前历史）只记 known 建基线。锚点已滑出窗口/被删
    // 时整窗都晚于锚点，全部未知条目补入队（窗口有界，宁可多下不漏中间篇）。
    // P0#4 partial 首检吞新条目泛化：旧实现仅 weread 走锚点推进，其余
    // kind partial 首检每轮只并 known——清单含失效占位恒 partial 时新
    // 条目每轮被并入 known 永不下载、基线永不建。现全部 kind 锚点推进：
    // 首轮 partial 记锚点+known（订阅时刻存量只记不下），后续 partial
    // 轮新出现条目走 fresh 入队，完整清单到达按锚点分界补中间篇建基线。
    // 方向：清单类最新在尾（锚点=尾条），其余最新在前（锚点=首条）。
    const anchorAdvance = true;
    const tailNewest = newestAtTailOf(sub);
    if (partialList) {
      sub.baselinePending = true;
      // 存量自愈：旧版已卡在待基线的订阅 known 里已有历轮 cover（插入序），
      // 最早一条即订阅时刻锚点，补上锚点后本轮起恢复增量推进/恢复补篇
      if (anchorAdvance && !sub.baselineAnchorId && sub.checked > 0 && (sub.known || []).length) {
        sub.baselineAnchorId = sub.known[0];
        sub.baselineGapPending = true;
      }
      if (anchorAdvance && !sub.baselineAnchorId) {
        if (items.length) sub.baselineAnchorId = tailNewest ? items[items.length - 1].id : items[0].id;
        sub.baselineGapPending = true;   // 中间篇待补显形（UI 标签 + warning），接口恢复补齐后清除
        sub.baselinePendingSince = sub.baselinePendingSince || Date.now();
        sub.known = [...new Set([...(sub.known || []), ...items.map(it => it.id)])];
        sub.lastNew = 0; sub.lastSkippedLatest = 0;
      } else if (anchorAdvance) {
        const r = await enqueueFresh(fresh);   // 锚点之后的新条目：增量入队，不再被基线分支吞
        settledRecorded = r.recordedIds;
        // 已入队未落 known（等任务完成 markKnown）：记 baselineEnqueuedIds，
        // 完整轮补中间篇时排除，防同一条目重复入队；基线建成后清除，
        // 任务失败条目后续增量轮仍 fresh 重试不被吞。
        sub.baselineEnqueuedIds = [...new Set([...(sub.baselineEnqueuedIds || []), ...r.recordedIds])].slice(-5000);
        sub.known = [...known];
        sub.lastNew = r.enqueued; sub.lastSkippedLatest = r.skippedLatest;
      } else {
        sub.known = [...new Set([...(sub.known || []), ...items.map(it => it.id)])];
        sub.lastNew = 0; sub.lastSkippedLatest = 0;
      }
    } else if (anchorAdvance && sub.baselinePending && (sub.baselineAnchorId || (sub.known || []).length)) {
      if (!sub.baselineAnchorId) sub.baselineAnchorId = sub.known[0];   // 存量自愈（同 partial 路径）
      // 接口恢复：锚点分界补中间篇 + 建基线，一次完成
      const idx = items.findIndex(it => it.id === sub.baselineAnchorId);
      let toEnqueue;
      const alreadyEnqueued = new Set(sub.baselineEnqueuedIds || []);
      if (tailNewest) {
        const boundary = idx >= 0 ? idx + 1 : 0;   // 锚点之后（更新）补下，锚点及之前只记
        toEnqueue = items.slice(boundary).filter(it => !known.has(it.id) && !alreadyEnqueued.has(it.id));
        for (const it of items.slice(0, boundary)) known.add(it.id);
      } else {
        const boundary = idx >= 0 ? idx : items.length;
        toEnqueue = items.slice(0, boundary).filter(it => !known.has(it.id) && !alreadyEnqueued.has(it.id));
        for (const it of items.slice(boundary)) known.add(it.id);   // 锚点及订阅前历史：基线只记不下
      }
      const r = await enqueueFresh(toEnqueue);
      settledRecorded = r.recordedIds;
      sub.known = [...known];
      sub.lastNew = r.enqueued; sub.lastSkippedLatest = r.skippedLatest;
      sub.baselined = true;
      delete sub.baselinePending; delete sub.baselineAnchorId;
      delete sub.baselineGapPending; delete sub.baselinePendingSince; delete sub.baselineEnqueuedIds;
    } else {
      sub.baselined = true; delete sub.baselinePending;   // 空清单（完整）基线也算建完：之后新内容一律走增量
      delete sub.baselineAnchorId; delete sub.baselineGapPending; delete sub.baselinePendingSince; delete sub.baselineEnqueuedIds;
      // 基线：只记录不下载；YouTube 用频道名，B 站由 card API 异步补，x/gdl 由元数据猜名
      sub.known = [...new Set([...(sub.known || []), ...items.map(it => it.id)])];
      sub.lastNew = 0; sub.lastSkippedLatest = 0;
    }
    if (sub.kind === 'rss' && items.feedTitle) { const _n = sanitizeSubName(items.feedTitle); if (_n) { sub.name = _n; sub._auto = false; } }   // RSS：feed 频道标题认领订阅名（剥分隔符防穿越）
    else if (collection && items.playlistTitle) { const _n = sanitizeSubName(String(items.playlistTitle).replace(/^合集·/, '')); if (_n) { sub.name = _n; sub._auto = false; } }
    else if (items.channel) { const _n = sanitizeSubName(items.channel); if (_n) { sub.name = _n; sub._auto = false; } }
    else if ((sub.kind === 'gdl' || sub.kind === 'x') && !sub.gdlForm) guessName(sub.id);   // 加订阅时没名字的（如当时缺 cookie），检查通了再补一次；收藏形态名不覆盖
  } else {
    const r = await enqueueFresh(fresh);
    settledRecorded = r.recordedIds;
    sub.known = [...known];   // 3.5 known 持久集合不截断（500 截断会让老条目复活成 fresh 重复入队）
    sub.lastNew = r.enqueued;
    sub.lastSkippedLatest = r.skippedLatest;   // UI 展示「本轮因只下最新 N 条跳过 K 条」；0/undefined=未启用或无跳过
  }
  // P3：旧实现按全部 fresh 计数——基线轮整窗历史、latestN 跳过项、纯文字都算进
  // 「待批准新内容」，批准后也不会入队，计数虚高且永不兑现。只计 observePendingIds。
  // P1 readded 延迟落账收尾：本轮已处置（入队/skip/latestN 跳过）或已
  // 在 doneIds 的加回条目才写 readded 事件；入队失败/退避中的保持
  // removed 状态，下轮仍 fresh 重试，不永久漏下。
  if (pendingReadded.length) {
    const ev = sub.removedEvents || (sub.removedEvents = []);
    const doneNow = new Set(sub.doneIds || []);
    for (const id of pendingReadded)
      if (settledRecorded.has(id) || doneNow.has(id)) ev.push({ id, at: Date.now(), type: 'readded' });
    sub.removedEvents = compactLedger(ev, 5000).events;
    deriveRemovedState(sub);
  }
  if (sub.observe && observePendingIds.length) recordObserveFresh(sub.id, observePendingIds);   // 按 id 去重，逐轮不虚增
  // V07-08a 清单改名识别：比对 titleMap → renameEvents 审计账本（改名不误删口径无关，只显形）
  const renamedCount = mergeRenames(sub, detectRenames(sub, items, Date.now()));
  sub.lastCheck = Date.now();
  // 复审第二批 P2：残缺清单轮不置 baselined（基线分支已处理完整清单；增量路径
  // 本就 baselined=true）。旧无条件置位会让 partial 首检冒充基线建成。
  if (!partialList && !sub.baselinePending) sub.baselined = true;
  sub.checked++;
  // A1：派生量从 append-only 账本得出——确认过的删除不随后续轮次消失
  deriveGoneState(sub);   // 账本派生（含 retracted 撤销）
  const saveRes = save();   // P2 checkSub 落盘失败被吞：结果必须显形（warning+saveOk），不假装已保存
  // P1：残缺清单显形——warning 透传 UI toast（公众号 cover-only 时明示中间篇待补，不静默当完整）
  const partialWarn = partialList ? (items.partialReason || '本轮清单不完整（部分返回），未观察到的内容将在下轮补查') : null;
  const failWarn = failSkipped ? `有 ${failSkipped} 条内容多次下载失败，已暂停自动重试（退避/达上限），可在订阅卡查看，手动同步可立即重试` : null;
  const gapWarn = sub.gapPending ? (GAP_BACKFILL_KINDS.has(sub.kind)
    ? '疑似增量断档：本轮窗口与已知内容零重叠，中间可能有漏下条目，已安排补回溯'
    : '疑似增量断档：本轮窗口与已知内容零重叠，中间可能有漏下条目（该平台回溯窗口与检查相同，无法自动补齐，可手动回溯确认）') : null;
  // 稍后再看移除静默（批次③）：看完移出是常态，只记 removedEvents 账本不弹提示骚扰
  const removedWarn = collection && sub.kind !== 'bili-watchlater' && judgment.removed && judgment.removed.length
    ? `${judgment.removed.length} 条已不在清单中（移出清单≠源头删帖），本地文件保留` : null;
  const emptyWarn = collection && judgment.blockReason === 'empty'
    ? (sub.kind === 'youtube-playlist'
      ? '本轮清单为空但此前非空，疑似 YouTube 登录态失效，请重新导入 cookies.txt；已冻结移出判定，不误判整夹移除'
      : '本轮清单为空但此前非空，疑似登录态失效，已冻结移出判定（不误报整夹移除）') : null;
  const invalidWarn = collection && (judgment.invalid || []).length
    ? `清单中有 ${judgment.invalid.length} 条源头已失效/转私有（占位条目不下载、不判移出）` : null;   // P2 invalidIds 显形
  const renamedWarn = renamedCount ? `${renamedCount} 条内容标题已改名（本地文件不受影响，已记入审计账本）` : null;   // V07-08a 改名显形
  const windowWarn = sub.gdlForm && items.length >= 100
    ? '收藏清单已拉满最近 100 条窗口，更早条目不在追更观察范围内' : null;   // P1 gdl 窗口边界显形
  const saveWarn = saveRes && !saveRes.ok
    ? '订阅状态保存失败（' + (saveRes.reason || '未知') + '），本轮结果重启后可能丢失，请检查磁盘' : null;
  const warning = [cbWarn, partialWarn, failWarn, gapWarn, removedWarn, emptyWarn, invalidWarn, renamedWarn, windowWarn, saveWarn].filter(Boolean).join('；') || undefined;
  return { ok: true, fresh: fresh.length, enqueued: sub.lastNew || 0, newCount: sub.lastNew || 0, total: items.length,
    totalCount: Math.max(items.length, Number(items.totalCount) || 0),   // P2 源站总数透出（首选确认不被去重后条数低估）
    invalidCount: collection ? (judgment.invalid || []).length : 0,
    invalidIds: collection ? (judgment.invalid || []).slice(0, 500) : undefined,
    saveOk: !!(saveRes && saveRes.ok), gone: gone.length,
    removed: collection ? (judgment.removed || []).length : 0, removedCount: collection ? (sub.removedCount || 0) : 0, renamedCount, skippedLatest: sub.lastSkippedLatest || 0, failSkipped, warning, partial: partialList || undefined, baselined: !!sub.baselined, baselineGapPending: !!sub.baselineGapPending || undefined, gapPending: !!sub.gapPending || undefined, gapAnchorId: sub.gapAnchorId || undefined, items: items.map(i => ({ id: i.id, type: i.type })) };
}

// 回溯下载（用户需求「订阅后立即下载」）：拉全部动态并逐条回调。
// P2（第三批⑤）：旧实现不管 known 全量回调、调用方只按活跃任务查重——
// 已下载条目每回溯一轮就全量重入队重打站点。现按 doneIds（已处置账）
// 跳过：基线见过没下过的不在 doneIds、照常回溯；失败退避/耗尽条目
// 自动回溯跳过、手动回溯（opts.force）照常重试。
// #42：maxBackfill>0 时从最新往回数只取 N 条（复用 latestCut 截取语义；合集是时间正序、
// 最新在尾，同参数兼容）；X/gdl 型回溯是单个整页任务（gallery-dl 全量拉取），不适用逐条截取
// P1（v0.4.5 审查①）：autoBackfill 只在本轮检查拿到完整清单时跑。旧实现
// partial 轮也跑回溯、partial 结果又不清标记 → articles 不可用期间每轮
// 检查都重跑一遍回溯（重复拉清单+重复入队 cover）。完整轮跑一次，成功
// 清标记；回溯自身 partial（翻页中途失败）不清标记，下个完整轮再补。
function shouldRunAutoBackfill(sub, checkResult) {
  return !!(sub && sub.autoBackfill && checkResult && checkResult.ok && !checkResult.partial
    && !checkResult.ownerMismatch && !checkResult.swapSuspect && !sub.swapSuspect && !sub.ownerMismatch);   // P1 换号暂停时自动回溯同样不跑
}
// P2（第三批⑤）：autoBackfill 入队即完成是假完成——任务失败/被取消后标记
// 已清，历史条目永不补。现标记保留到「回溯一轮零新增」为止：本函数按
// 队列里本订阅的自动回溯任务（_backfillAuto）判本轮动作——
//   wait：还有活跃任务，不重复拉清单（防每轮全量翻页打站点）；
//   clear-canceled：用户取消/忽略过自动回溯任务 = 明确不要，停自动回溯；
//   clear-done：gdl/x 整页型任务已 done（无逐条 doneIds 可查，整页完成即清）；
//   run：无活跃任务，跑一轮回溯，main 据 added/pendingActive 决定清不清标记
//        （added=0 且无活跃重复 = 全部已处置/已耗尽，真正完成才清）。
// P2（夜审计漏下①）：自动回溯失败退避 + 完成/取消证据持久化在订阅本体。
// 旧实现证据只活在队列任务里：gdl/X 整页任务失败 → 下轮检查 decision=run
// 立即整页重跑（X 敏感站每 10 分钟整页打站、无退避）；任务被终态淘汰
// （pruneFinished 上限 200/清终态/删记录）后 done/canceled 证据消失，
// 已完成/已取消的自动回溯复活重跑。现终态当刻由 main 调
// recordBackfillOutcome 写回 sub（随 subs.json 落盘），decision 先看
// sub 证据、任务列表只作存量兜底。失败退避 30m→2h→6h→12h→24h，
// 连续 5 次停自动回溯并显形（backfillFailedAt，手动回溯仍可重试）。
const BACKFILL_FAIL_MAX = 5;
const BACKFILL_BACKOFF_MS = [30, 120, 360, 720, 1440].map(m => m * 60 * 1000);
function recordBackfillOutcome(sub, status, nowMs, error) {
  if (!sub) return null;
  const now = nowMs || Date.now();
  if (status === 'done') {
    sub.autoBackfill = false;
    sub.backfillDoneAt = now;
    delete sub.backfillFailStreak; delete sub.backfillNextAt; delete sub.backfillFailedAt; delete sub.backfillLastError;
    return 'clear-done';
  }
  if (status === 'canceled' || status === 'ignored') {
    sub.autoBackfill = false;
    sub.backfillCanceledAt = now;
    delete sub.backfillNextAt;
    return 'clear-canceled';
  }
  if (status === 'error' || status === 'partial') {
    const n = (Number(sub.backfillFailStreak) || 0) + 1;
    sub.backfillFailStreak = n;
    sub.backfillLastError = String(error || '').slice(0, 160) || sub.backfillLastError || null;
    if (n >= BACKFILL_FAIL_MAX) {
      sub.autoBackfill = false;
      sub.backfillFailedAt = now;
      delete sub.backfillNextAt;
      return 'clear-failed';
    }
    sub.backfillNextAt = now + BACKFILL_BACKOFF_MS[Math.min(n - 1, BACKFILL_BACKOFF_MS.length - 1)];
    return 'wait';
  }
  return null;
}
function autoBackfillDecision(sub, tasks, nowMs) {
  if (!sub || !sub.autoBackfill) return 'none';
  const now = nowMs || Date.now();
  if ((Number(sub.backfillFailStreak) || 0) >= BACKFILL_FAIL_MAX) return 'clear-failed';
  if (sub.backfillNextAt && sub.backfillNextAt > now) return 'wait';   // 失败退避未到期（夜审计①）
  const mine = (Array.isArray(tasks) ? tasks : []).filter(t => t && t._subId === sub.id && t._backfillAuto);
  if (mine.some(t => ['queued', 'downloading', 'held'].includes(t.status))) return 'wait';
  // 失败条目退避未到期：等退避，不每轮重拉全量清单确认（退避到期后 run 补下）
  const fa = sub.failAttempts || {};
  if (Object.values(fa).some(f => f && (Number(f.n) || 0) < ITEM_FAIL_MAX && f.nextAt && f.nextAt > now)) return 'wait';
  if (mine.some(t => t.status === 'canceled' || t.status === 'ignored')) return 'clear-canceled';
  if ((sub.kind === 'gdl' || sub.kind === 'x') && mine.some(t => t.status === 'done')) return 'clear-done';
  return 'run';
}

async function backfill(id, onItem, opts = {}) {   // opts.force：手动回溯绕过失败退避/上限
  const sub = get(id);
  if (!sub) throw new Error('订阅不存在');
  const fetchUrl = validatedFetchUrl(sub);   // P0#3 回溯同样复检 canonical
  let items = null;
  // 回溯拉全量：B站一直翻到没有更多动态；YouTube 拉频道全部视频；X 时间线拉最近 200 条媒体推文
  // （X 全量易触发限流且混入大量转推，200 条是速度与覆盖的平衡点）
  if (sub.kind === 'bilibili') items = await fetchBiliDynamic(sub.uid, 'all');
  else if (sub.kind === 'bili-collection' || sub.kind === 'bili-favorites' || sub.kind === 'bili-watchlater' || sub.kind === 'youtube-playlist') items = await fetchCollectionGuestFirst(sub, fetchUrl, 0, _collectionFetch || fetchViaYtDlp);   // 清单回溯=全量清单；公开夹游客态优先（保号）
  else if (sub.kind === 'x') items = [];   // X 回溯由 main.js 的一个 gdl range 任务完成（yt-dlp 无时间线提取器，见 checkSub 注释）
  else if (sub.kind === 'youtube') items = await fetchViaYtDlp(fetchUrl, 0);
  else if (sub.kind === 'gdl') items = await fetchCollectionGuestFirst(sub, fetchUrl, 200, _gdlFetch || fetchViaGdl);   // gallery-dl 型回溯：最近 200 项清单；收藏形态游客态优先（保号）
  else if (sub.kind === 'rss') items = await fetchFeedItems(fetchUrl);   // feed 本身只保留最新若干条，「全部内容」= feed 现存全部条目（不猜历史归档，诚实边界）
  else if (sub.kind === 'xhs-user') {
    // 小红书回溯：与检查共用一页窗口（~10-20 条，诚实边界）
    if (!_xhsFetch) throw new Error('小红书模块未就绪');
    const _xr = await _xhsFetch(sub); items = _xr.items;
    if (_xr.partial) { items.partial = true; items.partialReason = _xr.partialReason || '小红书主页清单不完整（首屏未解析到）'; }
  }
  else if (sub.kind === 'kuaishou-user') {
    // 快手回溯：与检查共用一页窗口（~10-24 条，诚实边界）
    if (!_ksFetch) throw new Error('快手模块未就绪');
    const _kr = await _ksFetch(sub); items = _kr.items;
    if (_kr.partial) { items.partial = true; items.partialReason = _kr.partialReason || '快手主页清单不完整（首屏未解析到）'; }
  }
  else if (sub.kind === 'zhihu-user') {
    // 知乎回溯：与检查共用一页窗口（游客态可见范围，诚实边界）
    if (!_zhihuFetch) throw new Error('知乎模块未就绪');
    const _zr = await _zhihuFetch(sub); items = _zr.items;
    if (_zr.partial) { items.partial = true; items.partialReason = _zr.partialReason || '知乎主页清单不完整（页面未完整渲染）'; }
  }
  else if (sub.kind === 'bili-articles') items = await fetchBiliArticles(sub.uid, 'all');   // 专栏回溯：公开 API 翻页全量（30 页上限）
  else if (sub.kind === 'weread') {
    // 公众号回溯：限 5 页（~100 条窗口，设计 §3.1）——60s 节流闸下约 5 分钟完成，手动触发可接受
    if (!_wereadFetch) throw new Error('微信读书模块未就绪');
    items = await _wereadFetch(sub, 5);
  }
  if (!items) throw new Error('未知订阅类型');
  // P1 backfill 不过 owner/swap 闸：旧实现检查暂停换号清单，回溯却照样
  // 整表入队（手动回溯/自动回溯都绕过）。与 checkSub 同闸：owner 不符
  // 或疑似换号直接抛错显形，一条不入队；首次 owner 绑定在此同样生效。
  if (isCollectionSub(sub)) {
    if (sub.kind === 'bili-watchlater' && !items.ownerId) { const cu = biliCookieUid(); if (cu) items.ownerId = cu; }
    const gate = ownerGate(sub, items);
    if (gate === 'bind') { sub.ownerId = items.ownerId; save(); }
    if (gate === 'mismatch') {
      sub.ownerMismatch = { expected: String(sub.ownerId), actual: String(items.ownerId), at: Date.now() };
      save();
      throw new Error('登录账号与订阅时不一致，已暂停该清单回溯（防换号整表误下）；切回原账号后重试');
    }
    if (detectListSwap(sub, items)) {
      sub.swapSuspect = { at: Date.now(), knownCount: (sub.known || []).length, newCount: items.length };
      save();
      throw new Error('清单与已知内容零重叠或近乎零重叠，疑似登录账号已更换，已暂停回溯；确认换号请先在订阅设置里「接受新清单」');
    }
  }
  // P2（第五批）：gdl 回溯只拉最近 200 项，恰好拉满 = 更早的可能没拉完，标 partial 不算完成
  // （maxBackfill≤200 时用户本就只要这么多，不算残缺）
  if (sub.kind === 'gdl' && items.length >= 200 && !(sub.maxBackfill > 0 && sub.maxBackfill <= 200)) {
    items.partial = true;
    items.partialReason = items.partialReason || 'gallery-dl 回溯只拉最近 200 项且已拉满，更早内容未确认拉完';
  }
  // P2（夜审计漏下⑥）：weread 回溯拉满 5 页且末页仍有内容（windowFull）=
  // 更早历史可能没拉完，旧实现当完整清单、autoBackfill 假完成。标 partial
  // 不清标记；但每轮重拉 5 页（60s 节流约 5 分钟）同样是风控面——main 对
  // windowCapped 的处置是显形后停自动重试（backfillWindowCapped 落 sub），
  // 手动回溯仍可再拉。maxBackfill 已在窗口内时不算残缺（同 gdl 口径）。
  let windowCapped = false;
  if (sub.kind === 'weread' && items.windowFull && !items.partial
      && !(sub.maxBackfill > 0 && sub.maxBackfill <= items.length)) {
    items.partial = true;
    windowCapped = true;
    items.partialReason = items.partialReason || '公众号回溯已拉满 5 页（约 100 篇）且仍有更早文章，未确认拉完——更早历史请用公众平台后台回溯';
  }
  // 夜审计② 断档补回溯锚点限定：只补锚点（上轮窗口头部）之前更新的条目，
  // 锚点及更早历史不入队（用户没要全量回溯时不偷拉历史）。锚点不在清单里
  // （被删/超出回溯深度）→ 整表候选但标 partial 显形未证连续。
  let anchorFound = !opts.untilId;
  let scoped = items;
  if (opts.untilId) {
    const idx = items.findIndex(it => it.id === opts.untilId);
    if (idx >= 0) { anchorFound = true; scoped = items.slice(0, idx); }
    else { items.partial = true; items.partialReason = items.partialReason || '断档锚点未在回溯清单中出现（可能已删或超出回溯深度），中间篇未证补齐'; }
  }
  const media = scoped.filter(it => it.type !== 'text' && !it.unavailable);   // 失效占位不回溯入队（批次③④）
  // #42 回溯上限：从最新往回数 N 条，超出部分跳过（后续追新增量不受该限制影响——
  // 增量走 checkSub 的 fresh 通道与 known 记录，与本截取无关）
  const cut = recentCut(media, sub.maxBackfill, sub);   // P2 最近N清单取尾端/favTime 序（旧实现非合集清单取最旧端）
  // P2（第三批⑤⑦）：截取窗口内跳过已处置（doneIds）与失败退避/耗尽条目；
  // 先截取后过滤——maxBackfill 是「只要最新 N 条」的用户边界，不因已下过
  // 就向更早的历史扩张。跳过数显形返回，main 据此判 autoBackfill 真完成。
  const doneSet = new Set(sub.doneIds || []);
  let skippedDone = 0, skippedFailed = 0, skippedBackoff = 0;
  const todo = cut.enqueue.filter(it => {
    if (doneSet.has(it.id)) { skippedDone++; return false; }
    const gate = itemRetryGate(sub, it.id, Date.now(), opts.force);
    if (!gate.ok) { skippedFailed++; if (gate.backoff) skippedBackoff++; return false; }
    return true;
  });
  for (const it of todo) { if (onItem) await onItem(sub, it); }   // 回调可返回 Promise（小红书逐条解析入队），await 后计数才准
  return { total: items.length, media: todo.length, skipped: cut.skipped, skippedDone, skippedFailed, skippedBackoff, partial: !!items.partial, partialReason: items.partialReason || undefined, windowCapped: windowCapped || undefined, anchorFound };   // P1：残缺清单不算回溯完成（main 据此不清 autoBackfill）
}

function itemUrl(sub, it) {
  if (!it || typeof it !== 'object') return null;
  const id = it.id === undefined || it.id === null ? '' : String(it.id).trim();
  const hasId = !!id && id !== 'undefined' && id !== 'null' && !id.startsWith('url:');
  if (sub.kind === 'weread') return it.url || null;   // 公众号条目自带 mp.weixin 链接（走 article 引擎）
  if (sub.kind === 'xhs-user') return it.url || null;   // 小红书条目自带带 xsec_token 的笔记页链接
  if (sub.kind === 'kuaishou-user') return it.url || null;   // 快手条目自带单作品页链接（direct 引擎）
  if (sub.kind === 'zhihu-user') return it.url || null;   // 知乎条目自带 /p/ 文章或 /question/answer 回答链接（article 引擎）
  if (sub.kind === 'bili-articles') return it.url || null;   // B站专栏条目自带 read/cv 链接（article 引擎）
  if (sub.kind === 'bilibili') return hasId ? (it.type === 'video'
    ? `https://www.bilibili.com/video/${encodeURIComponent(id)}`
    : `https://www.bilibili.com/opus/${encodeURIComponent(id)}`) : (it.url || null);
  if (sub.kind === 'bili-collection' || sub.kind === 'bili-favorites' || sub.kind === 'bili-watchlater') return it.url || (hasId ? `https://www.bilibili.com/video/${encodeURIComponent(id)}` : null);
  if (sub.kind === 'x') return it.url || (hasId ? `https://x.com/i/web/status/${encodeURIComponent(id)}` : null);
  if (sub.kind === 'youtube' || sub.kind === 'youtube-playlist') return hasId ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : (it.url || null);
  if (sub.kind === 'rss') return it.url || null;   // feed 条目自带文章链接
  return null;
}

module.exports = { sanitizeSubName, configure, list, get, markKnown, add, addWeread, remove, update, restoreIncrement, checkSub, itemUrl, backfill, shouldRunAutoBackfill, autoBackfillDecision, recordBackfillOutcome, BACKFILL_FAIL_MAX, intervalDue, detectWindowGap, GAP_BACKFILL_KINDS, recordItemFailures, itemRetryGate, ITEM_FAIL_MAX, normalizeBiliItems, setProxy, setCookieBrowser, setBiliLine, setWereadFetcher, setXhsFetcher, setKsFetcher, setZhihuFetcher, setCollectionFetcher, setGdlFetcher, refreshName, onNameChange, save, classify, resetCookieCache, gdlBaseArgs, pixivAuthorized, latestCut, normMaxBackfill, MAX_BACKFILL_CHOICES, fetchFeed, parseFeed, fetchFeedItems, checkGapMs, checkGapHost, fetchBiliArticles, judgeGone, judgeCollection, detectRenames, mergeRenames, RENAME_EVENTS_CAP, deriveRemovedState, listSemanticsOf, isCollectionSub, COLLECTION_KINDS, COLLECTION_DEFAULT_INTERVAL_MIN, REMOVED_CONFIRM_ROUNDS, collectionFirstPlan, parseYtDlpPlaylist, ownerGate, parseBiliCookieUid, detectListSwap, ownerIdUsable, compactLedger, recentCut, newestAtTailOf, validatedFetchUrl, REMOVED_CONFIRM_SPAN_MS, EMPTY_CONVERGE_ROUNDS, GONE_CONFIRM_ROUNDS, GONE_CONFIRM_SPAN_MS, goneObserveMs, deriveGoneState, recordGone, setObserve, recordObserveFresh, approveObserve, expireObserve, findByUrl, newSubId, onSaveError, lastSaveError, getJson, fetchViaGdl, fetchViaYtDlp, parseGdlSimulate, normalizeYtDlpItems, beginBatch, endBatch, inBatch, collectionAccessPlan, fetchCollectionGuestFirst, shouldGuestDownload, classifyGuestFailure: guestFallback.classifyGuestFailure, _markAccessMode: markAccessMode, ACCESS_EMPTY_VERIFY_MS, flushJsonSnapshot, notePartialStale, PARTIAL_STALE_MAX, MEDIA_TYPES, normMediaTypes, itemMediaCat, mediaAllowed };
