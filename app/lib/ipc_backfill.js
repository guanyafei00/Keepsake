// 回溯子系统（S3 B1 从 main.js 原样抽出，2026-12-16）：订阅回溯调度引擎
// （_runBackfillNow/drainBackfills/runBackfill/runGapBackfill）+ 公众号历史回溯
// （runMpBackfill + mpadmin:* IPC）。行为等价由 IPC 通道清单 diff 为空 + hermetic 回归保证。
// 依赖注入：main.js 在队列构造前 configure（传惰性箭头闭包，函数运行时才求值——
// 防声明位置 TDZ，见原 main.js 831-832 注释的实测事故）；函数体开头统一解构，
// 解构名与原闭包名一致，业务文本零改写。strategy/subs/settings/log/mpadmin 为纯模块
// 直 require；queue 实例与 win 引用、main.js 内部函数走 ctx。
'use strict';
const mpadmin = require('./mpadmin');
const subs = require('./subs');
const settings = require('./settings');
const strategy = require('./strategy');
const delmemo = require('./delmemo');   // V08-E1 删除记忆：回溯入队前命中即跳过
const log = require('./log');

let _getCtx = null;
function configure(getCtx) { _getCtx = getCtx; }
function ctx() {
  if (!_getCtx) throw new Error('ipc_backfill 未 configure（main.js 启动序错误）');
  return _getCtx();
}

// ===== 回溯补位状态（原 main.js 833-839；须在队列构造前 configure——queue.push() 启动恢复
// 会同步触发回调调 drainBackfills()，声明留在回溯段会 TDZ，实测 UnhandledPromiseRejection）=====
const _pendingBackfills = [];   // sub id FIFO（去重）
const _pendingBackfillAuto = new Set();   // P2（第三批⑤）：排队中的自动回溯 id（drain 时保留 auto 语义，不变手动 force）
// 回溯并发数（设置页可调，持久化到 settings；默认 3、范围 1-6）
const MAX_BACKFILL_PARALLEL = () => { const v = settings.get().backfillParallel; return Number.isInteger(v) && v >= 1 && v <= 6 ? v : 3; };
let _runningBackfills = 0;
const _activeBackfillIds = new Set();   // P2（第五批）：同订阅回溯重入闸（并发双跑+预算双扣）
let _pendingBackfillTimer = null;   // P3：被挡回溯的 60s 重试定时器单例——drainBackfills 被队列每次状态变化调用，旧实现每轮 blocked 都新设定时器，增殖后同刻齐发重复 drain

// ===== 公众号历史回溯（mpadmin:*）：公众平台后台路线，与 weread 增量互补 =====
// 回溯运行态（内存）：subId -> { paused, begin, total, added, skipped, scanned, running }
// 断点续传：begin/added/skipped/scanned 持久化到订阅字段 mpBackfill*，暂停/重启后从 begin 继续；
// 已处置条目靠 doneIds 比对跳过（planBackfillItems，P1②：known 含基线见过未下载，不得跳过），重复回溯安全。
const _mpBackfills = new Map();
function mpBackfillSnapshot(id) {
  const { subs } = ctx();
  const st = _mpBackfills.get(id);
  const real = subs.get(id);
  return {
    running: !!(st && st.running), paused: !!(st && st.paused),
    begin: st ? st.begin : (real && real.mpBackfillBegin) || 0,
    total: st ? st.total : (real && real.mpBackfillTotal) || 0,
    added: st ? st.added : (real && real.mpBackfillAdded) || 0,
    skipped: st ? st.skipped : (real && real.mpBackfillSkipped) || 0,
    scanned: st ? st.scanned : (real && real.mpBackfillScanned) || 0,
    done: !!(real && real.mpBackfillDone),
  };
}
function mpBackfillProgress(id) {
  const { win } = ctx();
  if (win && !win.isDestroyed()) win.webContents.send('mpadmin:progress', { id, ...mpBackfillSnapshot(id) });
}
function mpBackfillPersist(real, st) {
  const { subs } = ctx();
  real.mpBackfillBegin = st.begin; real.mpBackfillTotal = st.total;
  real.mpBackfillAdded = st.added; real.mpBackfillSkipped = st.skipped; real.mpBackfillScanned = st.scanned;
  real.mpBackfillPageOffset = st.pageOffset || 0;   // 复审第二批 P2：页内已扫偏移随断点持久化
  real.mpBackfillPageAnchor = st.pageAnchor || null;   // P3：页内锚点随断点持久化（防暂停期新篇平移跳篇）
  try { subs.save(); } catch (e) {}
}
async function runMpBackfill(real) {
  const { subs, queue, win } = ctx();
  const existing = _mpBackfills.get(real.id);
  if (existing && existing.running) return { ok: false, reason: '该公众号正在回溯中' };
  const st = {
    running: true, paused: false,
    begin: real.mpBackfillDone ? 0 : (real.mpBackfillBegin || 0),
    total: real.mpBackfillTotal || 0,
    added: real.mpBackfillDone ? 0 : (real.mpBackfillAdded || 0),
    skipped: real.mpBackfillDone ? 0 : (real.mpBackfillSkipped || 0),
    scanned: real.mpBackfillDone ? 0 : (real.mpBackfillScanned || 0),
    pageOffset: real.mpBackfillDone ? 0 : (real.mpBackfillPageOffset || 0),
    pageAnchor: real.mpBackfillDone ? null : (real.mpBackfillPageAnchor || null),
    reachedEnd: false,   // P2 显式末页标志：空页/短页/total 到顶的 break 才置位，完成判定以此为准
  };
  if (real.mpBackfillDone) { real.mpBackfillDone = false; }
  _mpBackfills.set(real.id, st);
  mpBackfillProgress(real.id);
  try {
    // ① 定位目标号：缓存 fakeid 优先；否则按订阅名 searchbiz 精确匹配，搜不到明确报错（关闭搜索）
    if (!real.mpFakeid) {
      if (real._auto || /^公众号 ·/.test(real.name || '')) return { ok: false, kind: 'search-closed', reason: '订阅名称尚未认领为公众号昵称，无法在后台定位该号。等一轮增量检查拿到真名后再回溯，或把订阅改名为公众号昵称' };
      const sr = await mpadmin.searchBiz(real.name);
      if (!sr.ok) return { ok: false, kind: sr.kind, reason: sr.reason };
      const cand = mpadmin.pickCandidate(sr.candidates, real.name);
      if (!cand) return { ok: false, kind: 'search-closed', reason: mpadmin.SEARCH_CLOSED_REASON };
      real.mpFakeid = cand.fakeid;
      try { subs.save(); } catch (e) {}
    }
    // ② 分页拉历史：节流/配额/熔断在 mpadmin 层；每页 doneIds 比对后逐篇入 article 队列（P1②）
    const cap = real.maxBackfill > 0 ? real.maxBackfill : Infinity;
    while (!st.paused) {
      if (st.scanned >= cap) break;
      const page = await mpadmin.fetchHistoryPage(real.mpFakeid, st.begin);
      if (!page.ok) return { ok: false, kind: page.kind, reason: page.reason, ...mpBackfillSnapshot(real.id) };
      if (page.total) st.total = page.total;
      if (!page.items.length) {
        // 整页无可解析条目（全删/形态异常）：按 rawCount 推进防断点卡死同页；rawCount=0 才是真末页
        if (!(page.rawCount > 0)) { st.reachedEnd = true; break; }   // 空页=末页（total 未到顶也算扫完，防永不完成）
        st.begin += page.rawCount; st.pageOffset = 0;
        mpBackfillPersist(real, st); mpBackfillProgress(real.id);
        if (st.total && st.begin >= st.total) { st.reachedEnd = true; break; }
        continue;
      }
      // P2：cap 入队前截断——单页多篇曾整页突破 maxBackfill。
      // 复审第二批 P2：scanned 只计新扫条目——旧语义截断时不推进 begin、
      // 续跑重扫整页且 scanned 重复计已扫前缀，提高 cap 也被重复计数吃掉、
      // 被截断篇目永远补不齐。现 pageOffset 记页内已处理条数，续跑只取
      // offset 之后的新条目，scanned 随新条目单调增长，提高 cap 可继续补齐。
      st.pageOffset = mpadmin.anchorOffset(page.items, st.pageOffset, st.pageAnchor);   // P3：先用锚点校正平移后的页内位置
      const win = mpadmin.capWindow(page.items, st.pageOffset, cap - st.scanned);
      const pageItems = win.items;
      const capTruncated = win.truncated;
      const plan = mpadmin.planBackfillItems(pageItems, {
        mpId: real.mpId, doneIds: real.doneIds || [],   // P1② 只跳已处置，基线见过未下载照常入队补下
        queuedUrls: [...queue.items.values()].filter(x => ['queued', 'downloading', 'held'].includes(x.status)).map(x => x.url),   // 只认活跃任务：error/canceled/done 旧任务不得永久挡住重入队
      });
      if (plan.deletedDone.length) subs.recordGone(real.id, plan.deletedDone);   // 源头已删且本地已处置存档：删帖账本记账（P1②）
      st.skipped += plan.skippedDone + plan.skippedQueued;
      if (plan.enqueue.length) queue.beginBatch();   // 2026-12-19 性能：整页入队包批，避免每条独立 tick+push
      try {
      for (const { item, knownId } of plan.enqueue) {
        const t = queue.add(item.link, {
          engine: 'article',
          title: `[公众号回溯] ${real.name} · ${(item.title || '文章').slice(0, 40)}`,
          _subId: real.id, _knownIds: knownId ? [knownId] : [],
        });
        if (t && t.duplicate) st.skipped++; else st.added++;
      }
      } finally { if (plan.enqueue.length) queue.endBatch(); }
      st.scanned += pageItems.length;   // 只计本轮新扫条目（capWindow 已跳过已扫前缀）
      st.pageOffset = win.pageDone ? 0 : win.nextOffset;
      st.pageAnchor = win.pageDone ? null : (mpadmin.itemAnchorKey(pageItems[pageItems.length - 1]) || st.pageAnchor);
      if (!capTruncated) st.begin += Math.max(page.rawCount || 0, 1);   // begin 是发布单元偏移（多图文一页多篇，按 rawCount 推进防漏页）；cap 截断不推进，续跑靠 pageOffset 接续本页
      // rawCount 是 publish_list 条数；begin 按发布单元推进，与社区实现一致（待实测校准）
      mpBackfillPersist(real, st);
      mpBackfillProgress(real.id);
      if (st.total && st.begin >= st.total) { st.reachedEnd = true; break; }
      if ((page.rawCount || 0) < mpadmin.PAGE_COUNT && !page.total) { st.reachedEnd = true; break; }   // 无 total 时短页即末页
    }
    // cap 截停不算完成，断点保留可续；恰好扫到末页且 cap 用满也算完成（旧条件 scanned<cap 恒假永不完成）
    const finished = !st.paused && !st.pageOffset && (st.reachedEnd || (st.total && st.begin >= st.total) || (st.scanned < cap && !st.total));
    if (finished) { real.mpBackfillDone = true; real.mpBackfillBegin = 0; real.mpBackfillPageOffset = 0; real.mpBackfillPageAnchor = null; try { subs.save(); } catch (e) {} }
    return { ok: true, paused: st.paused, finished, ...mpBackfillSnapshot(real.id) };
  } finally {
    st.running = false;
    mpBackfillPersist(real, st);
    mpBackfillProgress(real.id);
    if (win && !win.isDestroyed()) { win.webContents.send('queue:snapshot', queue.snapshot()); win.webContents.send('subs:changed', subs.list()); }
  }
}

// ===== 订阅回溯调度引擎（原 main.js 3583-3747 原样迁出）=====
async function _runBackfillNow(real, opts = {}) {
  const { subs, queue, win, toastMsg, subStillActive, kwMatch, engineForFeedItem, enqueueXhsNote, xhsDate } = ctx();
  if ((real.name || '').startsWith('订阅 ') || real._auto) { try { await subs.refreshName(real.id); } catch (e) {} }   // 回溯标题也别带「订阅 N」占位名/URL 兜底名
  let added = 0, skipped = 0, pendingActive = 0;   // pendingActive：已有活跃任务在下本条（autoBackfill 不得据 added=0 误判完成）
  // gdl 型订阅：所有项共享同一主页 URL（逐条入队会被同 URL 去重吞掉），整段一个任务即可
  // （gallery-dl 自动翻页拉完整列表全量下载；下载时自动跳过已存在的文件，重复回溯安全）
  if (real.kind === 'gdl') {
    if (!subStillActive(real.id)) return { ok: false, reason: '订阅已暂停或已删除，回溯中止', added: 0, skipped: 0, total: 0, media: 0 };
    // P2：回溯上限 maxBackfill 以 --range 1-N 落地（旧实现整页任务无视上限全量拉）
    const gt = queue.add(real.url, { engine: 'gallery-dl', _guestDownload: subs.shouldGuestDownload(real), _range: real.maxBackfill > 0 ? `1-${real.maxBackfill}` : null, title: `[订阅回溯] ${real.name} · ${real.maxBackfill > 0 ? '最近 ' + real.maxBackfill + ' 条' : '全量'}`, _subId: real.id, _backfill: true, _backfillAuto: !!opts.auto, _subs: !!real.autoSubs, _audio: !!real.autoAudio, _transcribe: !!real.autoTranscribe });
    if (win && !win.isDestroyed()) win.webContents.send('queue:snapshot', queue.snapshot());
    return { ok: true, added: gt && gt.duplicate ? 0 : 1, pendingActive: gt && gt.duplicate ? 1 : 0, skipped: 0, total: 0, media: 0 };
  }
  // X 订阅回溯：yt-dlp 无用户时间线提取器（Unsupported URL 根因），整个回溯就是一个 gdl 任务
  // （gallery-dl twitter 提取器图+视频一起下，全量翻页直到拉完；下载时自动跳过已存在文件）
  if (real.kind === 'x') {
    if (!subStillActive(real.id)) return { ok: false, reason: '订阅已暂停或已删除，回溯中止', added: 0, skipped: 0, total: 0, media: 0 };
    const xt = queue.add(real.url, { engine: 'gallery-dl', _guestDownload: subs.shouldGuestDownload(real), _range: real.maxBackfill > 0 ? `1-${real.maxBackfill}` : null, title: `[订阅回溯] ${real.name} · ${real.maxBackfill > 0 ? '最近 ' + real.maxBackfill + ' 条' : '全量'}`, _subId: real.id, _backfill: true, _backfillAuto: !!opts.auto });   // P2：同 gdl，maxBackfill → --range 1-N
    if (xt && xt.duplicate) pendingActive++; else added++;
    subs.refreshName(real.id);
  }
  const xhsBackfillQueue = [];   // 小红书回溯暂存：统一按发帖时间旧→新入队（下载顺序 = 发帖顺序）
  // 2026-12-19 性能修复（P1 缺陷 5）：整轮回溯包 beginBatch（批内索引 O(1) 查重、结束统一 tick+push）；
  // 活跃判定改 Set O(1)，替代每条的 [...queue.items.values()].some O(n)（3128ms → ~12ms 实测 265x）。
  const liveUrls = new Set();
  for (const x of queue.items.values()) if (x && ['queued', 'downloading', 'held'].includes(x.status)) liveUrls.add(x._pageUrl || x.url);
  queue.beginBatch();
  let r = null;
  try {
  r = await subs.backfill(real.id, async (s, it) => {
    if (!subStillActive(real.id)) { skipped++; return; }   // P2：拉清单/逐条入队期间暂停/删除，剩余条目不再入队
    const url = subs.itemUrl(s, it);
    if (!url) return;
    // V08-E1 删除记忆：用户选「不再下载」的内容链接，回溯也不重下
    if (delmemo.isBlocked(url)) { skipped++; return; }
    // V08-E2 订阅级媒体类型过滤（与增量检查同口径：feed 按分流引擎归类）
    if (!subs.mediaAllowed(real, it, it.type === 'feed' ? engineForFeedItem(url) : null)) { skipped++; return; }
    if (!kwMatch(real, it.text || it.title)) return;   // 关键词过滤（text||title 兜底同检查路径）
    // B 落地小红书回溯：暂存到 xhsBackfillQueue，循环结束后按发帖时间升序逐条解析入队
    if (s.kind === 'xhs-user') {
      xhsBackfillQueue.push({ url, it });
      return;
    }
    // P2：只认活跃任务跳过——失败/取消/已完成旧任务不得永久挡住回溯重入队
    if (liveUrls.has(url)) { skipped++; pendingActive++; return; }
    // RSS feed 条目回溯：同样按链接分流引擎（与增量检查同一套规则）；知乎/B站专栏文章 type=article → article 引擎；
    // 快手单作品走 direct（P1-3 第二处：旧分流 video→yt-dlp/normal→gallery-dl 均下不了）
    const engine = s.kind === 'kuaishou-user' ? 'direct'
      : it.type === 'feed' ? engineForFeedItem(url) : (it.type === 'video' ? 'yt-dlp' : (it.type === 'article' ? 'article' : 'gallery-dl'));
    // P2（第三批⑤）：回溯任务带 _knownIds——旧实现不带，下载完成不记
    // known/doneIds，下轮回溯全量重下、失败条目也无从记尝试账。
    const bt = queue.add(url, { engine, _guestDownload: subs.shouldGuestDownload(real), title: `[订阅回溯] ${s.name} · ${(it.text || it.type || '').slice(0, 30)}`, _subId: s.id, _knownIds: [it.id], _backfill: true, _backfillAuto: !!opts.auto , _subs: !!s.autoSubs, _audio: !!s.autoAudio, _transcribe: !!s.autoTranscribe });
    if (bt && bt.duplicate) { skipped++; pendingActive++; } else { added++; liveUrls.add(url); }
  }, { force: !opts.auto && !opts.gap, untilId: opts.untilId || null });   // 夜审计② gap 锚点限定
  // 小红书回溯统一入队：cut.enqueue 是最新在前，反转后旧→新逐条解析（标题带发帖日期）
  for (const { url, it } of xhsBackfillQueue.slice().reverse()) {
    if (!subStillActive(real.id)) { skipped++; continue; }   // P2：同上
    const code = await enqueueXhsNote(url, `[订阅回溯] ${real.name} · ${xhsDate(it)}${(it.text || '笔记').slice(0, 30)}`, real, it.id, { backfill: true, backfillAuto: !!opts.auto });
    if (code === 'ok') added++;
    else {
      skipped++;
      if (code === 'duplicate') pendingActive++;
      if (code === 'resolve-fail') { try { subs.recordItemFailures(real.id, [it.id], '小红书笔记解析失败'); } catch (e) {} }
    }
  }
  } finally { queue.endBatch(); }
  if (win && !win.isDestroyed()) win.webContents.send('queue:snapshot', queue.snapshot());
  return { ok: true, added, skipped, pendingActive, skippedDone: r.skippedDone || 0, skippedFailed: r.skippedFailed || 0, skippedBackoff: r.skippedBackoff || 0, total: r.total, media: r.media, partial: !!r.partial, partialReason: r.partialReason || undefined, windowCapped: !!r.windowCapped, anchorFound: r.anchorFound };   // P1：残缺清单显形（调用方据此不清 autoBackfill、UI 提示）；夜审计⑥ windowCapped 透传
}
async function drainBackfills() {
  const { subs, win, strategy, toastMsg } = ctx();
  const blocked = [];   // 本轮被挡 id：循环结束后放回，本轮不再处理，防同步死循环
  while (_pendingBackfills.length && _runningBackfills < MAX_BACKFILL_PARALLEL()) {
    const id = _pendingBackfills.shift();
    const real = subs.get(id);
    if (!real) continue;
    delete real._pendingBackfill;
    if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
    if (real.userPaused || real.paused || real.observe || strategy.isBreakered(real.url) || strategy.budgetExceeded(real.url, real.kind)) { real._pendingBackfill = true; try{subs.save();}catch(e){} if (!blocked.includes(id)) blocked.push(id); continue; }
    _runningBackfills++;
    _activeBackfillIds.add(id);
    (async () => {
      const wasAuto = _pendingBackfillAuto.has(id); _pendingBackfillAuto.delete(id);
      try { toastMsg('开始回溯：' + real.name + '（并发 ' + _runningBackfills + '/' + MAX_BACKFILL_PARALLEL() + '）'); await _runBackfillNow(real, { auto: wasAuto }); }
      catch (e) {
        toastMsg('回溯失败：' + real.name + ' — ' + String(e.message || e).slice(0, 80));
        if (wasAuto) { subs.recordBackfillOutcome(real, 'error', Date.now(), e.message); subs.save(); }   // 夜审计① 清单拉取失败退避，不每轮重拉
      }
      finally { _runningBackfills--; _activeBackfillIds.delete(id); drainBackfills(); }   // 腾出位子给排队的回溯
    })();
  }
  if (blocked.length) { for (const id of blocked) if (!_pendingBackfills.includes(id)) _pendingBackfills.push(id); if (!_pendingBackfillTimer) _pendingBackfillTimer = setTimeout(() => { _pendingBackfillTimer = null; drainBackfills(); }, 60000); }
}
async function runBackfill(real, opts = {}) {
  const { subs, strategy, win } = ctx();
  // P2（第五批）：同订阅回溯并发重入闸——旧实现只在排队路径去重，有空位时
  // 连点/自动+手动可同订阅双跑（清单双拉、预算双扣、条目靠队列去重硬扛）。
  // 重入直接返回 queued 形态（autoBackfill 不清标记，下轮再试），且不扣预算。
  if (_activeBackfillIds.has(real.id) || _pendingBackfills.includes(real.id)) {
    return { ok: false, queued: true, reason: '该订阅回溯进行中（或已排队），不重复启动', added: 0, skipped: 0, total: 0, media: 0 };
  }
  // R3：回溯吃熔断+每日回溯预算（双倍权重）——熔断触发时回溯立即挂起而非继续（§3.3-③）
  if (strategy.isBreakered(real.url)) return { ok: false, reason: '站点冷却中，回溯已挂起（防风控升级），冷却后自动重试或手动触发' };
  if (strategy.budgetExceeded(real.url, real.kind)) {
    const bu = strategy.budgetUsed(real.url, real.kind);
    return { ok: false, reason: `今日该平台预算已用完（${bu.used}/${bu.budget}），回溯暂缓，明日自动恢复` };
  }
  strategy.recordCheck(real.url, { backfill: true });   // 双倍权重计入同预算
  if (_runningBackfills < MAX_BACKFILL_PARALLEL()) {
    // 有空位即刻开跑（不再等下载队列全空——回溯只是拉清单入队，下载限速由队列管）
    _runningBackfills++;
    _activeBackfillIds.add(real.id);
    try { return await _runBackfillNow(real, opts); }
    catch (e) {
      // 夜审计①：自动回溯清单拉取失败记退避（旧实现 catch 吞掉、下轮整表重拉）
      if (opts.auto) { subs.recordBackfillOutcome(real, 'error', Date.now(), e.message); subs.save(); }
      throw e;
    }
    finally { _runningBackfills--; _activeBackfillIds.delete(real.id); drainBackfills(); }
  }
  if (!_pendingBackfills.includes(real.id)) {
    _pendingBackfills.push(real.id);
    if (opts.auto) _pendingBackfillAuto.add(real.id);
    real._pendingBackfill = true; try{subs.save();}catch(e){}
    if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
  }
  return { ok: false, queued: true, reason: '回溯已排队，完成后才清除自动回溯标记', added: 0, skipped: 0, total: 0, media: 0 };
}
// 夜审计②：断档补回溯。gdl/x 整页型先 simulate 拉深窗（200）定位锚点，
// 只下锚点之前的 range 段（不拉全历史）；锚点不在深窗内则下满 200 并
// 保持 gapPending 显形未证补齐。逐条型走 subs.backfill untilId 锚点限定。
async function runGapBackfill(real) {
  const { subs, queue, strategy, log, subStillActive } = ctx();
  const anchor = real.gapAnchorId || null;
  const gapFail = (msg) => {
    const n = (Number(real.gapFailStreak) || 0) + 1;
    real.gapFailStreak = n;
    real.gapNextAt = Date.now() + Math.min(24 * 3600e3, 30 * 60e3 * Math.pow(4, n - 1));
    subs.save();
    log.warn('subs', `断档补回溯失败（第 ${n} 次，退避中）: ${real.name} ${msg || ''}`);
  };
  if (real.kind === 'gdl' || real.kind === 'x') {
    let gapBusy = false;
    for (const t of queue.items.values()) {
      if (t._subId === real.id && t._gapBackfill && ['queued', 'downloading', 'held'].includes(t.status)) { gapBusy = true; break; }
    }
    if (gapBusy) return { ok: false, queued: true };
    if (strategy.isBreakered(real.url) || strategy.budgetExceeded(real.url, real.kind)) {
      real.gapNextAt = Date.now() + 30 * 60e3; subs.save(); return { ok: false, reason: '冷却/预算中，断档补回溯顺延' };
    }
    // 保号：断档补回溯与检查/回溯同走 guest-first 入口（公开收藏
    // 形态游客态拉清单、坐实私密才回落登录态），不得直调 fetchViaGdl
    // 绕过；URL 先过 validatedFetchUrl 复检（防冒认 host 存量订阅）。
    let fetchUrl;
    try { fetchUrl = subs.validatedFetchUrl(real); }
    catch (e) { gapFail(e.message); return { ok: false, reason: e.message }; }
    strategy.recordCheck(real.url, { backfill: true });
    let items;
    try { items = await subs.fetchCollectionGuestFirst(real, fetchUrl, 200, subs.fetchViaGdl); }
    catch (e) { gapFail(e.message); return { ok: false, reason: e.message }; }
    if (!subStillActive(real.id)) return { ok: false, reason: '订阅已暂停或已删除' };
    const idx = anchor ? items.findIndex(it => it.id === anchor) : -1;
    const rangeN = idx >= 0 ? idx : items.length;   // 锚点之前条数；锚点缺席下满深窗
    if (rangeN <= 0) {   // 锚点就在头部：无中间篇，断档解除
      delete real.gapPending; delete real.gapAt; delete real.gapAnchorId; delete real.gapNextAt; delete real.gapFailStreak;
      subs.save(); return { ok: true, added: 0 };
    }
    const gt = queue.add(fetchUrl, { engine: 'gallery-dl', _guestDownload: subs.shouldGuestDownload(real), _range: `1-${rangeN}`,
      title: `[断档补回溯] ${real.name} · 最近 ${rangeN} 条`, _subId: real.id, _backfill: true, _gapBackfill: true });
    if (gt && gt.duplicate) { real.gapNextAt = Date.now() + 30 * 60e3; subs.save(); return { ok: false, queued: true }; }
    if (idx < 0) log.warn('subs', `断档锚点不在 200 深窗内，下满深窗仍未证补齐: ${real.name}`);
    return { ok: true, added: 1, anchorFound: idx >= 0 };
  }
  let r2;
  try { r2 = await runBackfill(real, { gap: true, untilId: anchor }); }
  catch (e) { gapFail(e.message); return { ok: false, reason: e.message }; }
  if (r2 && r2.ok && !r2.partial && !(r2.pendingActive > 0)) {
    delete real.gapPending; delete real.gapAt; delete real.gapAnchorId; delete real.gapNextAt; delete real.gapFailStreak;
    subs.save();
    log.info('subs', `断档补回溯完成（新增 ${r2.added || 0}）: ${real.name}`);
  } else if (r2 && r2.ok && r2.partial) gapFail(r2.partialReason);
  else { real.gapNextAt = Date.now() + 30 * 60e3; subs.save(); }   // 排队/冷却/预算：顺延不每轮撞
  return r2;
}

// ===== mpadmin:* IPC（原 main.js 3545-3574 原样迁出）=====
function registerIpc(ipcMain) {
  const { subs, _wereadGate } = ctx();
  ipcMain.handle('mpadmin:state', async () => {
    const g = _wereadGate(); if (g) return { ...g, loggedIn: false, expired: false };
    return mpadmin.mpState();
  });
  ipcMain.handle('mpadmin:login', async () => {
    const g = _wereadGate(); if (g) return g;
    return mpadmin.openLoginWindow();
  });
  ipcMain.handle('mpadmin:logout', async () => {
    const g = _wereadGate(); if (g) return g;
    return mpadmin.logout();
  });
  ipcMain.handle('mpadmin:backfillState', (e, { id }) => mpBackfillSnapshot(String(id || '')));
  ipcMain.handle('mpadmin:backfillPause', (e, { id, paused }) => {
    const g = _wereadGate(); if (g) return g;
    const st = _mpBackfills.get(String(id || ''));
    if (st) st.paused = !!paused;
    mpBackfillProgress(String(id || ''));
    return { ok: true, ...mpBackfillSnapshot(String(id || '')) };
  });
  ipcMain.handle('mpadmin:backfill', async (e, { id }) => {
    const g = _wereadGate(); if (g) return g;
    const real = subs.get(String(id || ''));
    if (!real) return { ok: false, reason: '订阅不存在' };
    if (real.kind !== 'weread') return { ok: false, reason: '历史回溯仅适用于公众号订阅' };
    const ms = await mpadmin.mpState();
    // expired 标记可能已自愈（外部重登录），不预拦，放行由 probe/接口实判
    if (!ms.loggedIn) return { ok: false, kind: 'need-login', reason: '尚未登录公众平台后台：点「扫码登录公众平台」用自己的公众号扫码一次' };
    return runMpBackfill(real);
  });
}

module.exports = { configure, registerIpc, drainBackfills, runBackfill, runGapBackfill };
