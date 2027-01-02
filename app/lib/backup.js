// 数据安全包（#70 增长①）：设置/订阅一键导出导入（换机搬家）
// 迁移包 = JSON：settings（outDir/notify/AI 配置等）+ subs（含 known/lastSeen/goneSeen/goneEvents，
//   增量比对与删帖账本不丢）+ sourceIndex（来源索引，A3 起随包迁移）。
// 不含：cookies（风控指纹敏感，跨机应重登）、AI Key（A3 定稿安全迁移：密文跨机不可解，导出剔除，新机重填）、
//   转写模型（大文件，首次使用自动下载）、媒体文件本体。
// 导入策略：订阅按 URL 去重合并（已有的跳过），设置覆盖合并——绝不静默删除现有数据。
// A3（2026-12-10，外部审计 P0-4 收编）：导出带增量状态但导入不恢复的断点修复——
//   known/lastSeen/goneSeen 恢复防「换机误报删帖、重复下载」；来源索引随包防「来源对照断裂」。
const fs = require('fs');
const path = require('path');
const urlnorm = require('./urlnorm');
const { stripBom } = require('./jsonfile');   // P3：BOM JSON 不判损坏（与 jsonfile 同口径）

const BUNDLE_VERSION = 2;

// settings 恢复白名单（防导入包注入未知键）。P2 扩全：与 settings.PUBLIC_KEYS + closeAction/
// notifyRemote（脱敏）对齐——旧白名单仅 10 键，apply 里的校验代码大半成死代码，换机大半设置回默认。
// 仍不迁移：aiKey/notifyRemote.token（密文跨机不可解）、bridge 设备密钥/配对码（本机凭据）。
const SETTINGS_KEYS = ['outDir', 'notifyDone', 'notifyMode', 'aiUrl', 'aiModel', 'asrMirror', 'minFreeMB', 'maxConcurrent', 'rateLimitMB',
  'cookieBrowser', 'biliLine', 'backfillParallel', 'autoCbz', 'mediaLibMode', 'biliDanmaku', 'autoSubtitle', 'srtKeep', 'clipboardWatch', 'wereadEnabled', 'ocrOn', 'diarizeOn', 'pluginsBuiltinOnly',
  'ui', 'mcpOn', 'mcpTools', 'bridgeOn', 'bridgePort', 'mobileServerOn', 'mobileBind', 'mobilePort', 'engineAutoUpdate', 'downloadSource', 'updateUrl', 'proxy', 'autoStart', 'autoSummary',
  'closeAction', 'notifyRemote', 'appAutoUpdate', 'asrModel', 'appUpdateLastCheckAt', 'appUpdateLastResult',
  'backupDir', 'backupRetentionCount', 'backupIncludeMedia', 'backupIncludeAsr', 'backupIncludeThumbs',   // V07-01 W2：备份中心 5 键（backupDir 见 NO_MIGRATE_KEYS，不随迁移包跨机）
  'storageQuotaMB', 'storageProtected',   // V07-02 W3：存储治理 2 键（storageProtected 为本机文件路径清单，跨机迁移按路径过滤——apply 侧会剔除不存在的）
  'rkNightFrom', 'rkNightTo', 'rkHourCap',   // V07-08b：风控配置 3 键（时间窗与上限，跨机随包）
  'recycleRetainDays',   // V07-09：回收站保留期（0=永不自动清；0-3650 天）
  'readerAiOutline',   // V08-05：阅读器大纲 AI 写标题与摘要开关（默认关）
  'autoTagOn', 'autoTagPrompt', 'aiPriceIn', 'aiPriceOut',   // V08-06：自动标签/结构化笔记开关、自定义 Prompt、AI 单价（元/百万 tokens）
  'kbOutDir', 'asrModelsDir'];   // V07.1：知识库输出目录（本机绝对路径，见 NO_MIGRATE_KEYS 不跨机）；V08-01 遗留：模型下载目录（本机绝对路径，同样不跨机）
// A3：aiKey 永不随包（导出剔除 + 导入剔除双闸）。settings.json 里它是 safeStorage 密文，
// 跨机器解不开——导出只会得到一串废密文，导入还会被当明文 key 配给 AI（换机 AI 必坏的根因）
// W2：backupDir 是本机绝对路径，跨机随包会指向不存在的旧机目录 —— 同样不迁移，换机在设置里重选
const NO_MIGRATE_KEYS = ['aiKey', 'backupDir', 'kbOutDir', 'asrModelsDir'];
// 代理 URL 剥凭据（密码不随包明文迁移，换机重填）；解析失败返回原值由导入侧再钳
function stripProxyCreds(v) {
  if (typeof v !== 'string' || !v) return v;
  if (v.startsWith('enc:v1:')) return '';   // 落盘密文跨机不可解，绝不随包（导出读的是 settings.json 磁盘态）
  try {
    const u = new URL(v);
    // 无 scheme 的 user:pass@host 会被 URL 误解析成 scheme=user:——
    // 非代理 scheme 一律按疑似凭据形态处理（下方 @ 判定）
    if (!['http:', 'https:', 'socks5:', 'socks5h:', 'socks4:'].includes(u.protocol)) throw new Error('not a proxy url');
    let changed = !!(u.username || u.password || u.hash);
    u.username = ''; u.password = ''; u.hash = '';
    for (const k of [...u.searchParams.keys()]) if (isSensitiveParam(k)) { u.searchParams.delete(k); changed = true; }
    return changed ? u.toString() : v;   // 无可剥内容原样返回，不规范化改写用户填写形态
  } catch (e) {}
  // P3 夜审计持久化①：解析失败曾原样直通——无 scheme 的 user:pass@host
  // 等形态凭据随包明文迁移。含 @（疑似内嵌凭据）一律丢弃，换机重填。
  return v.includes('@') ? '' : v;
}
// notifyRemote 脱敏：token（密文）剔除，webhookUrl 可能含密钥路径同样不随包
function cleanNotifyRemote(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  // P3 夜审计持久化④：partial notifyRemote 不得填默认值覆盖本机——包内
  // 未带 enable/channel 时不下发（settings 局部 merge 保留本机值），
  // 旧实现缺省 enable=false/channel=serverchan 会静默关推送/换渠道。
  const out = {};
  if (v.enable !== undefined) out.enable = !!v.enable;
  if (['serverchan', 'pushplus', 'webhook'].includes(v.channel)) out.channel = v.channel;
  if (v.events && typeof v.events === 'object') {
    out.events = {};
    for (const k of ['gone', 'subNew', 'queueDone', 'subPaused', 'backupFailed']) if (v.events[k] !== undefined) out.events[k] = !!v.events[k];
  }
  return out;
}
function cleanSettingsForBundle(settings) {
  const out = {};
  for (const k of SETTINGS_KEYS) {
    if (!settings || settings[k] === undefined) continue;
    if (NO_MIGRATE_KEYS.includes(k)) continue;   // aiKey/backupDir 不随迁移包（导出即剔除；导入侧 apply 同样跳过）
    const v = settings[k];
    if (k === 'notifyRemote') { const nr = cleanNotifyRemote(v); if (nr && Object.keys(nr).length) out[k] = nr; }
    else if (k === 'proxy') out[k] = stripProxyCreds(v);
    // P3 夜审计持久化①：其余键曾原样直通——aiUrl/updateUrl 可带
    // user:pass@ 与 ?api_key= 随包；ui/mcpTools 任意嵌套对象直通。
    // URL 类过 cleanUrl（剥凭据/敏感参数/fragment），对象类白名单，
    // 标量类只收 string/number/boolean 并钳长。
    else if (k === 'aiUrl' || k === 'updateUrl') {
      const u = cleanUrl(v);
      if (u) {
        // 无可剥内容保留用户填写原样（cleanUrl 会规范化尾斜杠等形态）
        let dirty = true;
        try { const pu = new URL(v); dirty = !!(pu.username || pu.password || pu.hash) || [...pu.searchParams.keys()].some(isSensitiveParam); } catch (e) {}
        out[k] = dirty ? u : v;
      }
    }
    else if (k === 'ui') {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const ui = {};
        if (['light', 'dark', 'auto'].includes(v.theme)) ui.theme = v.theme;
        if (['brand', 'purple', 'green'].includes(v.accent)) ui.accent = v.accent;
        if (v.motionReduce !== undefined) ui.motionReduce = !!v.motionReduce;
        if (v.opacitySolid !== undefined) ui.opacitySolid = !!v.opacitySolid;
        if (Object.keys(ui).length) out[k] = ui;
      }
    } else if (k === 'mcpTools') {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        const mt = {};
        for (const tk of Object.keys(v).slice(0, 50)) if (/^[a-z0-9_]{1,40}$/i.test(tk)) mt[tk] = !!v[tk];
        if (Object.keys(mt).length) out[k] = mt;
      }
    } else if (typeof v === 'string') out[k] = v.slice(0, 2048);
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

// P3 导出 subs 未清洗：字段白名单 + URL 清洗 + 增量钳制（复用导入侧
// extractIncrement 口径）。未知字段/瞬时失败账/URL 敏感参数不随包；
// known/gone 账本等换机连续性字段保留。
function cleanSubsForBundle(subs) {
  if (!Array.isArray(subs)) return [];
  const out = [];
  for (const sub of subs) {
    if (!sub || typeof sub !== 'object' || Array.isArray(sub)) continue;
    const rec = {};
    if (typeof sub.kind === 'string') rec.kind = sub.kind.slice(0, 40);
    const url = cleanUrl(sub.url);
    if (url) rec.url = url;
    if (typeof sub.name === 'string') rec.name = sub.name.slice(0, 100);
    if (sub.kind === 'weread') {
      if (typeof sub.mpId === 'string' || typeof sub.mpId === 'number') rec.mpId = String(sub.mpId).slice(0, 64);
      if (typeof sub.biz === 'string') rec.biz = sub.biz.slice(0, 64);
    }
    if (typeof sub.uid === 'string' || typeof sub.uid === 'number') rec.uid = String(sub.uid).slice(0, 100);
    if (typeof sub.handle === 'string') rec.handle = sub.handle.slice(0, 100);
    if (sub._auto === true) rec._auto = true;
    if (typeof sub.group === 'string') rec.group = sub.group.slice(0, 20);
    // P1 迁移包丢字段补全：autoAudio（仅音频）曾不在白名单，换机后订阅
    // 静默变回下视频；清单形态字段（fid/subtype/listId/gdlForm/manualOnly/
    // listSemantics）不随包则导入靠 URL 重分类、manualOnly 风险门控可能丢。
    for (const k of ['userPaused', 'autoTranscribe', 'autoSubs', 'autoAudio', 'observe', 'mpBackfillDone', 'manualOnly']) if (sub[k] !== undefined) rec[k] = !!sub[k];
    if (typeof sub.fid === 'string' || typeof sub.fid === 'number') rec.fid = String(sub.fid).slice(0, 100);
    if (['watchlater', 'liked', 'playlist'].includes(sub.subtype)) rec.subtype = sub.subtype;
    if (typeof sub.listId === 'string' && /^[\w-]{1,100}$/.test(sub.listId)) rec.listId = sub.listId;
    if (typeof sub.gdlForm === 'string' && /^[a-z0-9-]{1,60}$/i.test(sub.gdlForm)) rec.gdlForm = sub.gdlForm;
    if (sub.listSemantics === 'collection' || sub.listSemantics === 'author') rec.listSemantics = sub.listSemantics;
    for (const k of ['latestN', 'maxBackfill']) { const n = cleanInt(sub[k], 0, 100000); if (n !== undefined) rec[k] = n; }
    // V09-04：播客只保留最新 N 期随包迁移（换机后仍保留「只留最新 N 期」的清理口径）
    { const n = cleanInt(sub.keepLatestN, 0, 100); if (n !== undefined) rec.keepLatestN = n; }
    // P1 manual 间隔丢失：intervalMin=-1（仅手动）旧 cleanInt 下限 0 把它
    // 剔掉，换机后手动清单变自动轮询（X 书签/IG 已保存保号门控失效）。
    { const n = cleanInt(sub.intervalMin, -1, 100000); if (n !== undefined) rec.intervalMin = n; }
    if (typeof sub.mpFakeid === 'string' && sub.mpFakeid.length <= 100) rec.mpFakeid = sub.mpFakeid;
    for (const k of ['mpBackfillBegin', 'mpBackfillTotal', 'mpBackfillAdded', 'mpBackfillScanned', 'mpBackfillPageOffset']) {
      const n = cleanInt(sub[k], 0, 1000000); if (n !== undefined) rec[k] = n;
    }
    if (typeof sub.mpBackfillPageAnchor === 'string' && sub.mpBackfillPageAnchor.length <= 2048) rec.mpBackfillPageAnchor = cleanUrl(sub.mpBackfillPageAnchor) || sub.mpBackfillPageAnchor.slice(0, 200);
    const inc = extractIncrement(sub);
    if (inc) Object.assign(rec, inc);
    if (rec.url || rec.mpId) out.push(rec);
  }
  return out;
}
function buildBundle({ settings, subs, sourceIndex, sourceManifest, includeSourceIndex }) {
  // P3 夜审计持久化②：buildBundle 本身必须安全——旧实现 settings 只剔
  // aiKey、sourceIndex 原样直通，全靠调用方 collect 预清洗，任何新调用
  // 方直传原始 settings/索引即把凭据/敏感参数打包（潜伏陷阱）。现与
  // collect 同口径自清洗（重复清洗幂等）。
  const cleanSettings = cleanSettingsForBundle(settings);
  const cleanedIndex = (includeSourceIndex !== false && sourceIndex) ? cleanSourceIndex(sourceIndex, 20000) : undefined;
  const withIndex = !!cleanedIndex;
  // P1（2026-12-12 审查）：归档清单与来源索引同属来源历史——「不含来源索引」
  // 必须一并关掉 manifest，且导出前与导入侧同口径清洗（URL 敏感参数/fragment/
  // 内嵌凭据、绝对路径 rp、字段白名单），不得原样导出绕过清洗。
  const cleanedManifest = (includeSourceIndex !== false && sourceManifest) ? cleanSourceManifest(sourceManifest, 2000) : undefined;
  return {
    app: 'Keepsake', bundleVersion: BUNDLE_VERSION, at: new Date().toISOString(),
    // 3.2 明示包内容：订阅/路径/标题/原文案随包；来源索引可关（includeSourceIndex=false，含归档清单）
    includes: ['settings', 'subs', ...(withIndex ? ['sourceIndex'] : []), ...(cleanedManifest ? ['sourceManifest'] : [])],
    _warning: 'AI Key 不随迁移包迁移（新机器请到设置重填）；包内含订阅、本地路径、标题与原文案，请妥善保管，不要分享',
    settings: cleanSettings, subs: cleanSubsForBundle(subs),
    ...(withIndex ? { sourceIndex: cleanedIndex } : {}),
    ...(cleanedManifest ? { sourceManifest: cleanedManifest } : {}),
  };
}
// 导出落盘序列化单一来源（pretty 2 空格）：collect 体积估算与 main 写文件共用
function serializeBundle(bundle) { return JSON.stringify(bundle, null, 2); }
// 3.2 导入文件大小上限（解析前把关，防超大包打爆内存）
const MAX_BUNDLE_BYTES = 50 * 1024 * 1024;
function parseBundle(text, { maxBytes } = {}) {
  const cap = maxBytes || MAX_BUNDLE_BYTES;
  const bytes = Buffer.byteLength(String(text || ''), 'utf8');
  if (bytes > cap) return { ok: false, reason: '迁移包过大（' + bytes + ' > ' + cap + ' 字节），已拒绝' };
  try {
    const bundle = JSON.parse(stripBom(String(text || '')));
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) return { ok: false, reason: '迁移包不是 JSON 对象' };
    return { ok: true, bundle };
  } catch (e) { return { ok: false, reason: '迁移包 JSON 解析失败: ' + e.message }; }
}

// —— 增量状态类型钳制（导入防注入：字段逐个校验，坏数据剔除不中断）——
function cleanIdList(v, cap) {
  if (!Array.isArray(v)) return undefined;
  return v.filter(x => typeof x === 'string' && x.length > 0 && x.length <= 300).slice(-cap);
}
function cleanRoundMap(v, cap) {   // goneSeen / goneSuspected：{ id: {n,t} }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const k of Object.keys(v).slice(0, cap)) {
    const e = v[k];
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const n = Number(e.n), t = Number(e.t);
    if (!Number.isFinite(n) || n < 1 || n > 9) continue;
    if (!Number.isFinite(t) || t <= 0) continue;
    const entry = { n: Math.round(n), t };
    const fm = Number(e.firstMissingAt), lm = Number(e.lastMissingAt);
    if (Number.isFinite(fm) && fm > 0) entry.firstMissingAt = fm;
    if (Number.isFinite(lm) && lm > 0) entry.lastMissingAt = lm;
    out[k.slice(0, 300)] = entry;
  }
  return Object.keys(out).length ? out : undefined;
}
function cleanGoneAt(v, cap) {   // { id: timestamp }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const k of Object.keys(v).slice(0, cap)) {
    const t = Number(v[k]);
    if (!Number.isFinite(t) || t <= 0) continue;
    out[k.slice(0, 300)] = t;
  }
  return Object.keys(out).length ? out : undefined;
}
function cleanGoneEvents(v) {
  if (!Array.isArray(v)) return undefined;
  const out = [];
  for (const e of v.slice(-5000)) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    if (typeof e.id !== 'string' || !e.id.length || e.id.length > 300) continue;
    const at = Number(e.at), rd = Number(e.rounds);
    out.push({ id: e.id, at: Number.isFinite(at) && at > 0 ? at : 0, rounds: Number.isFinite(rd) ? Math.min(99, Math.max(1, Math.round(rd))) : undefined, ...(e.type === 'retracted' ? { type: 'retracted' } : {}) });
  }
  return out.length ? out : undefined;
}
function cleanInt(v, lo, hi) {
  const n = Number(v);
  return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n) : undefined;
}
// 从包内单条订阅提取增量恢复字段（A3：known/lastSeen/goneSeen/账本/计数）
function extractIncrement(sub) {
  const inc = {};
  const known = cleanIdList(sub.known, 100000);   // 3.5 known 不截断（仅防注入上限）
  if (known) inc.known = known;
  // P2（第三批⑤⑦）：已处置账/失败尝试账随包走——否则换机后回溯全量重下、
  // 确定性失败条目在新机重新每轮打站点。字段钳制同 known 口径。
  const doneIds = cleanIdList(sub.doneIds, 100000);
  if (doneIds) inc.doneIds = doneIds;
  if (sub.failAttempts && typeof sub.failAttempts === 'object' && !Array.isArray(sub.failAttempts)) {
    const fa = {};
    for (const fid of Object.keys(sub.failAttempts).slice(0, 500)) {
      const f = sub.failAttempts[fid];
      if (!f || typeof f !== 'object' || !fid || fid.length > 300) continue;
      const n = cleanInt(f.n, 1, 99);
      if (n === undefined) continue;
      fa[fid] = { n, lastAt: cleanInt(f.lastAt, 0, Date.now() + 86400000) || 0,
        nextAt: cleanInt(f.nextAt, 0, Date.now() + 30 * 86400000) || null,
        error: typeof f.error === 'string' ? f.error.slice(0, 160) : null };
    }
    if (Object.keys(fa).length) inc.failAttempts = fa;
  }
  const lastSeen = cleanIdList(sub.lastSeen, 100);
  if (lastSeen) inc.lastSeen = lastSeen;
  const goneSeen = cleanRoundMap(sub.goneSeen, 500);
  if (goneSeen) inc.goneSeen = goneSeen;
  const goneSuspected = cleanRoundMap(sub.goneSuspected, 500);
  if (goneSuspected) inc.goneSuspected = goneSuspected;
  const goneAt = cleanGoneAt(sub.goneAt, 500);
  if (goneAt) inc.goneAt = goneAt;
  const goneEvents = cleanGoneEvents(sub.goneEvents);
  if (goneEvents) inc.goneEvents = goneEvents;
  const sourceDeleted = cleanInt(sub.sourceDeleted, 0, 500);
  if (sourceDeleted !== undefined) inc.sourceDeleted = sourceDeleted;
  const checked = cleanInt(sub.checked, 0, 1e6);
  if (checked !== undefined) inc.checked = checked;
  if (typeof sub.baselined === 'boolean') inc.baselined = sub.baselined;   // P1-6 基线标记随迁移包走
  if (sub.baselinePending === true) inc.baselinePending = true;   // 复审第二批 P2：残缺清单待基线状态随包走
  // P1：待基线锚点/中间篇待补随包走——换机后仍能按锚点补中间篇，不退回整窗吞
  if (typeof sub.baselineAnchorId === 'string' && sub.baselineAnchorId) inc.baselineAnchorId = sub.baselineAnchorId.slice(0, 200);
  if (sub.baselineGapPending === true) inc.baselineGapPending = true;
  const lastCheck = cleanInt(sub.lastCheck, 0, Date.now() + 86400000);
  if (lastCheck !== undefined) inc.lastCheck = lastCheck;
  // P3 迁移丢状态：关键词过滤/待回溯标记/自动暂停/观察档全状态/删帖计数下限
  // 曾不随包恢复——换机后 kw 丢失导致全量下载、观察档计数清零、删帖数回退。
  const kw = cleanIdList(sub.kw, 20);
  if (kw) inc.kw = kw.map(x => x.slice(0, 50));
  if (sub.autoBackfill === true) inc.autoBackfill = true;
  if (sub.paused === true) inc.paused = true;
  if (sub.observe === true) {
    inc.observe = true;
    const until = cleanInt(sub.observeUntil, 0, Date.now() + 7 * 86400000);
    if (until !== undefined) inc.observeUntil = until;
    const since = cleanInt(sub.observeSince, 0, Date.now() + 86400000);
    if (since !== undefined) inc.observeSince = since;
    const seen = cleanIdList(sub.observeSeenIds, 5000);
    if (seen) inc.observeSeenIds = seen;
    const fresh = cleanInt(sub.observeFreshCount, 0, 100000);
    if (fresh !== undefined) inc.observeFreshCount = fresh;
  }
  const floor = cleanInt(sub.goneCountFloor, 0, 100000);
  if (floor !== undefined) inc.goneCountFloor = floor;
  const dropped = cleanInt(sub.goneEventsDropped, 0, 1000000);
  if (dropped !== undefined) inc.goneEventsDropped = dropped;
  // P1 迁移包丢清单账本/owner：removedEvents（移出账）与 ownerId（换号闸
  // 绑定）曾不随包——换机后移出条目被当新条目重下、owner 重新绑定当前
  // 登录号（换号保护形同虚设）。removedSeen/invalidIds 同属清单状态一并走。
  if (Array.isArray(sub.removedEvents)) {
    const ev = [];
    for (const e of sub.removedEvents.slice(-5000)) {
      if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
      if (typeof e.id !== 'string' || !e.id.length || e.id.length > 300) continue;
      if (e.type !== 'removed' && e.type !== 'readded') continue;
      const at = Number(e.at);
      ev.push({ id: e.id, at: Number.isFinite(at) && at > 0 ? at : 0, type: e.type });
    }
    if (ev.length) inc.removedEvents = ev;
  }
  if (sub.removedSeen && typeof sub.removedSeen === 'object' && !Array.isArray(sub.removedSeen)) {
    const rs = {};
    for (const k of Object.keys(sub.removedSeen).slice(0, 500)) {
      const e = sub.removedSeen[k];
      if (!e || typeof e !== 'object' || Array.isArray(e) || !k || k.length > 300) continue;
      const n = cleanInt(e.n, 1, 9);
      if (n === undefined) continue;
      const entry = { n };
      const fm = Number(e.firstMissingAt), lm = Number(e.lastMissingAt);
      if (Number.isFinite(fm) && fm > 0) entry.firstMissingAt = fm;
      if (Number.isFinite(lm) && lm > 0) entry.lastMissingAt = lm;
      rs[k] = entry;
    }
    if (Object.keys(rs).length) inc.removedSeen = rs;
  }
  const rdropped = cleanInt(sub.removedEventsDropped, 0, 1000000);
  if (rdropped !== undefined) inc.removedEventsDropped = rdropped;
  if (typeof sub.ownerId === 'string' || typeof sub.ownerId === 'number') {
    const oid = String(sub.ownerId).trim();
    if (oid && oid.length <= 100) inc.ownerId = oid;
  }
  if (sub.listSemantics === 'collection' || sub.listSemantics === 'author') inc.listSemantics = sub.listSemantics;
  const invalidIds = cleanIdList(sub.invalidIds, 500);
  if (invalidIds && invalidIds.length) inc.invalidIds = invalidIds;
  return Object.keys(inc).length ? inc : null;
}
// 3.2 来源索引字段白名单+类型长度钳制；URL 只收 http(s) 并剥敏感/跟踪 query
// P3：敏感参数精确名匹配（仅 utm_ 真前缀族走前缀）——旧全前缀正则误删 author/keynote/signal
// 等内容参数；且旧实现保留 URL 内嵌凭据（user:pass@）随包迁移、fragment 里的 token 也不剥。
const SENSITIVE_EXACT = new Set(['token', 'access_token', 'refresh_token', 'id_token', 'auth', 'authorization',
  'sign', 'signature', 'expires', 'expiry', 'key', 'api_key', 'apikey', 'secret', 'client_secret',
  'password', 'passwd', 'session', 'sessionid', 'session_id', 'cookie', 'xsec_token']);
// 复审第三批 P3 漏敏感参数变体：accessToken / api-key / x-api-key /
// auth_token / csrf_token / clientSecret / private_key / sessionToken 等
// 写法曾绕过精确名匹配随包迁移。归一化（小写+去 -_.) 后精确集 + 敏感
// 后缀（…token/…secret/…apikey/…password）判定；author/keynote/signal
// 等内容参数不命中（归一化后不以敏感后缀结尾）。
const SENSITIVE_NORM = new Set(['token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'sessiontoken',
  'csrftoken', 'xsrftoken', 'xsectoken', 'auth', 'authorization', 'bearer', 'sign', 'signature', 'sig',
  'expires', 'expiry', 'expire', 'expiresat', 'key', 'apikey', 'xapikey', 'secret', 'clientsecret', 'appsecret',
  'privatekey', 'accesskey', 'secretkey', 'password', 'passwd', 'pwd', 'session', 'sessionid', 'cookie',
  'credential', 'credentials']);
const isSensitiveParam = k => {
  const l = String(k).toLowerCase();
  if (SENSITIVE_EXACT.has(l) || l.startsWith('utm_')) return true;
  const n = l.replace(/[-_.]/g, '');
  return SENSITIVE_NORM.has(n) || /(?:token|secret|apikey|password)$/.test(n);
};
function cleanUrl(v) {
  if (typeof v !== 'string' || v.length > 2048) return null;
  try {
    const u = new URL(v);
    if (!['https:', 'http:'].includes(u.protocol)) return null;
    u.username = ''; u.password = '';   // 内嵌凭据不随包
    u.hash = '';                          // fragment 可能带 token
    for (const k of [...u.searchParams.keys()]) if (isSensitiveParam(k)) u.searchParams.delete(k);
    return u.toString();
  } catch (e) { return null; }
}
function cleanSourceIndex(v, cap) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const k of Object.keys(v).slice(0, cap)) {
    if (typeof k !== 'string' || !k || k.length > 1024) continue;
    const r = v[k];
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    const url = cleanUrl(r.url);
    if (!url) continue;
    const rec = { url, via: r.via === 'sub' ? 'sub' : 'task',
      subId: typeof r.subId === 'string' ? r.subId.slice(0, 100) : null,
      title: typeof r.title === 'string' ? r.title.slice(0, 300) : '',
      at: Number.isFinite(Number(r.at)) ? Number(r.at) : 0 };
    // P3 夜审计持久化①：archiveId/snap.cover/索引键曾原样直通——三者
    // 都可能是带 xsec_token/签名/fragment 的 URL，清洗口径与 url 一致。
    if (typeof r.archiveId === 'string' && r.archiveId.length <= 2048) rec.archiveId = cleanManifestId(r.archiveId, url);
    if (r.snap && typeof r.snap === 'object' && !Array.isArray(r.snap)) {
      const snap = {};
      if (typeof r.snap.cover === 'string') { const cv = cleanUrl(r.snap.cover); if (cv) snap.cover = cv; }
      for (const sk of ['text', 'date', 'uploadDate']) if (typeof r.snap[sk] === 'string') snap[sk] = r.snap[sk].slice(0, sk === 'text' ? 4000 : 1024);
      for (const sk of ['dur', 'count', 'size']) if (Number.isFinite(Number(r.snap[sk]))) snap[sk] = Number(r.snap[sk]);
      if (Object.keys(snap).length) rec.snap = snap;
    }
    // 索引键是文件路径（正常形态）或 URL 形态 id——URL 键过 cleanUrl，
    // 带 ?/# 的非 URL 键可能藏敏感参数，回落已清洗 url 作键
    const cleanKey = /^https?:\/\//i.test(k) ? (cleanUrl(k) || url) : k;   // 文件路径键（含 # 的文件名）原样保留
    out[cleanKey] = rec;
  }
  return Object.keys(out).length ? out : undefined;
}
// 相对路径安全：拒绝绝对路径与 .. 穿越（P3 夜审计安全①与 source.isSafeRp
// 同口径收紧：UNC/盘符相对 C:foo/前导分隔符/NUL 一并拒，防跨平台导入绕过）
function safeRp(rp) {
  if (typeof rp !== 'string' || !rp || rp.length > 1024 || rp.includes('\0')) return false;
  if (path.isAbsolute(rp) || /^[a-zA-Z]:/.test(rp) || /^[\\/]/.test(rp)) return false;
  return !rp.split(/[\\/]/).includes('..');
}

// P1：归档清单清洗（导出/导入共用单一口径）——字段白名单+类型钳制，
// url/archiveId 过 cleanUrl（剥 xsec_token/签名/fragment/内嵌凭据），
// files 只收安全相对路径。archiveId 是规范化 URL 形态时同样清洗；
// 带 query/fragment 的非 URL id 可能藏敏感参数，回落已清洗 url 作 id。
function cleanManifestId(rawId, cleanedUrl) {
  const raw = typeof rawId === 'string' ? rawId.slice(0, 2048) : '';
  const asUrl = cleanUrl(raw);
  if (asUrl) return asUrl;
  if (!raw || /[?#]/.test(raw)) return cleanedUrl;
  return raw;
}
function cleanSourceManifest(v, cap) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const id of Object.keys(v).slice(0, cap)) {
    const m = v[id];
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.url !== 'string' || !Array.isArray(m.files)) continue;
    const url = cleanUrl(m.url);
    if (!url) continue;
    const archiveId = cleanManifestId(typeof m.archiveId === 'string' && m.archiveId ? m.archiveId : id, url);
    const rec = { archiveId, url, via: m.via === 'sub' ? 'sub' : 'task',
      subId: typeof m.subId === 'string' ? m.subId.slice(0, 100) : null,
      title: typeof m.title === 'string' ? m.title.slice(0, 300) : '',
      capturedAt: Math.min(Math.max(Number(m.capturedAt) || 0, 0), Date.now() + 86400000),
      expectedKnown: m.expectedFiles ? true : !!m.expectedKnown,
      expectedFiles: Math.min(Math.max(Number(m.expectedFiles) || 0, 0), 100000) || null,
      actualFiles: Math.min(Math.max(Number(m.actualFiles) || 0, 0), 100000),
      files: m.files.filter(f => f && typeof f === 'object' && safeRp(f.rp)).slice(0, 5000)
        .map(f => ({ rp: f.rp, size: Math.min(Math.max(Number(f.size) || 0, 0), 1e13) || null,
          verifiedAt: Math.min(Math.max(Number(f.verifiedAt) || 0, 0), Date.now() + 86400000) || null,
          sha256: typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(f.sha256) ? f.sha256 : null,
          ...(f.missing ? { missing: true } : {}) })) };
    if (Number.isFinite(Number(m.missingFiles))) rec.missingFiles = Math.min(Math.max(Number(m.missingFiles), 0), 100000);
    if (Number.isFinite(Number(m.lastVerifiedAt)) && Number(m.lastVerifiedAt) > 0) rec.lastVerifiedAt = Math.min(Number(m.lastVerifiedAt), Date.now() + 86400000);
    const prev = out[archiveId];
    if (prev) {   // 清洗后同 id（仅敏感参数不同）= 同一档案：文件清单并集，不互相覆盖
      const byRp = new Map(prev.files.map(f => [f.rp, f]));
      for (const f of rec.files) if (!byRp.has(f.rp)) byRp.set(f.rp, f);
      prev.files = [...byRp.values()].slice(0, 5000);
      prev.capturedAt = Math.min(prev.capturedAt || rec.capturedAt, rec.capturedAt || prev.capturedAt);
    } else out[archiveId] = rec;
  }
  return Object.keys(out).length ? out : undefined;
}

// 导出：paths = { settingsFile, subsFile, sourceIndexFile?, liveSettings? }；
// 返回 { ok, bundle, counts } 或 { ok:false, reason }
// P2：liveSettings = 内存态设置（proxy/notifyRemote 为明文）。settings.json
// 落盘态 proxy 是 enc:v1: 密文，旧实现只读磁盘 → stripProxyCreds 把密文剥成
// 空串，迁移包 proxy 恒空、换机静默丢代理。现内存明文覆盖磁盘态后再 strip
// （凭据仍剥除不随包）；无 liveSettings 时磁盘密文剥空必须 warning 明示。
function collect(paths) {
  try {
    if (typeof paths.flushBefore === 'function') { try { paths.flushBefore(); } catch (e) {} }
    let settings = {};
    try { settings = JSON.parse(stripBom(fs.readFileSync(paths.settingsFile, 'utf-8'))); }
    catch (e) { if (!e || e.code !== 'ENOENT') throw new Error('设置文件读取失败: ' + e.message); }
    const diskProxyCipher = typeof settings.proxy === 'string' && settings.proxy.startsWith('enc:v1:');
    const live = (typeof paths.liveSettings === 'function' ? paths.liveSettings() : paths.liveSettings);
    if (live && typeof live === 'object' && !Array.isArray(live)) settings = { ...settings, ...live };
    // 3.2 导出读失败如实报错，不静默导空（ENOENT=尚无数据可空，损坏/权限=报错）
    const readOptional = (file, label) => {
      try { return JSON.parse(stripBom(fs.readFileSync(file, 'utf-8'))); }
      catch (e) {
        if (e && e.code === 'ENOENT') return null;
        throw new Error(label + '读取失败: ' + e.message);
      }
    };
    let subs = readOptional(paths.subsFile, '订阅文件');
    if (subs === null) subs = [];
    if (!Array.isArray(subs)) return { ok: false, reason: '订阅文件格式非法（应为数组），已中止导出' };
    let sourceIndex = null, sourceIndexRawCount = 0;
    if (paths.sourceIndexFile && paths.includeSourceIndex !== false) {
      const raw = readOptional(paths.sourceIndexFile, '来源索引');
      if (raw !== null) {
        sourceIndexRawCount = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? Object.keys(raw).length : 0;
        sourceIndex = cleanSourceIndex(raw, 20000);
      }
    }
    let sourceManifest = null;
    // P1：「不含来源索引」时归档清单同样不读不导（同属来源历史）
    if (paths.manifestFile && paths.includeSourceIndex !== false) {
      sourceManifest = readOptional(paths.manifestFile, '归档清单');
      if (sourceManifest !== null && (typeof sourceManifest !== 'object' || Array.isArray(sourceManifest))) {
        return { ok: false, reason: '归档清单格式非法，已中止导出' };
      }
    }
    const bundle = buildBundle({
      settings: cleanSettingsForBundle(settings),
      // P3：null/非对象条目逐条剔除并计数显形——旧实现解构 null 直接抛，整包导出失败
      subs,   // buildBundle 内 cleanSubsForBundle 白名单清洗（P3）
      ...(sourceIndex ? { sourceIndex } : {}),
      ...(sourceManifest ? { sourceManifest } : {}),
      includeSourceIndex: paths.includeSourceIndex,
    });
    // P2：导出体积与导入上限统一（MAX_BUNDLE_BYTES）——超限明示警告，自家包不再被自家导入拒绝而无提示
    // 复审第三批 P3：实际落盘是 pretty JSON（main JSON.stringify(bundle,null,2)），
    // 旧实现按紧凑 JSON 算体积，临界包紧凑未超限、pretty 超限，警告漏报后
    // 被自家导入拒绝。按实际导出序列化口径估算（serializeBundle 单一来源）。
    const bundleBytes = Buffer.byteLength(serializeBundle(bundle), 'utf8');
    const warnings = [];
    if (diskProxyCipher && !(live && typeof live.proxy === 'string' && live.proxy && !live.proxy.startsWith('enc:v1:')))
      warnings.push('代理在磁盘上是加密存储、本次导出未拿到内存明文，迁移包内 proxy 为空——换机后请到设置页重填代理');
    else if (typeof settings.proxy === 'string' && settings.proxy) {
      try { const pu = new URL(settings.proxy); if (pu.username || pu.password) warnings.push('代理地址已随包迁移，但代理账号密码不随包（安全剥除）——换机后请补填代理凭据'); } catch (e) {}
    }
    if (bundleBytes > MAX_BUNDLE_BYTES)
      warnings.push('迁移包体积 ' + Math.round(bundleBytes / 1048576) + 'MB 超过导入上限 ' + Math.round(MAX_BUNDLE_BYTES / 1048576) + 'MB，导入时将被拒绝——建议导出时不含来源索引，或先清理订阅增量账本');
    const subsSkippedInvalid = subs.filter(s => !s || typeof s !== 'object' || Array.isArray(s)).length;
    if (subsSkippedInvalid) warnings.push('订阅文件里有 ' + subsSkippedInvalid + ' 条损坏记录（非对象）已剔除，其余正常导出');
    // P3 夜审计持久化③：截断必须显形——旧实现 known/sourceIndex 超上限
    // 静默 slice，换机后账本/索引少一截无从知晓（可能重复下载/误报删帖）。
    if (sourceIndexRawCount > 20000)
      warnings.push('来源索引共 ' + sourceIndexRawCount + ' 条超过迁移上限 20000，已截断导出——超出部分换机后来源对照会缺失');
    const truncSubs = subs.filter(x => x && typeof x === 'object'
      && ((Array.isArray(x.known) && x.known.length > 100000) || (Array.isArray(x.doneIds) && x.doneIds.length > 100000)));
    if (truncSubs.length)
      warnings.push('有 ' + truncSubs.length + ' 个订阅的已见/已处置账本超过 100000 条上限，已截断导出（保留最近部分）——换机后极旧条目可能被当新内容');
    const manifestKept = bundle.sourceManifest ? Object.keys(bundle.sourceManifest).length : 0;
    if (sourceManifest && Object.keys(sourceManifest).length > manifestKept)
      warnings.push('归档清单有 ' + (Object.keys(sourceManifest).length - manifestKept) + ' 个档案因 URL 非法或清洗后合并未原样导出（敏感参数已剥除，其余正常）');
    const warning = warnings.length ? warnings.join('；') : undefined;
    return { ok: true, bundle, bundleBytes, ...(warning ? { warning } : {}), counts: { subs: bundle.subs.length, subsSkippedInvalid, settings: Object.keys(bundle.settings).length, sourceIndex: sourceIndex ? Object.keys(sourceIndex).length : 0, sourceManifest: bundle.sourceManifest ? Object.keys(bundle.sourceManifest).length : 0 } };
  } catch (e) { return { ok: false, reason: '读取配置失败: ' + e.message }; }
}

// 导入：settingsSetter(patch) 写设置；subsAdd(url, name, extra, increment) 走正常添加流程（复用分类/命名），
//   extra = 包内订阅的 group/intervalMin/userPaused/autoTranscribe（调用方自行恢复）；
//   increment = 增量状态（known/lastSeen/goneSeen/goneEvents/账本/计数，backup 已钳制类型，A3 新参，旧调用方忽略）；
// 返回摘要（含 out.sourceIndex 供调用方经 source.restoreAll 落盘）。全程逐条防御：单个坏元素只记 errors，绝不中断整体
async function apply(bundle, { settingsSetter, subsAdd, subsAddWeread, subsUrls, subsMerge, currentSettings } = {}) {
  if (!bundle || !['Keepsake', 'DGO'].includes(bundle.app) || ![1, 2, 3].includes(Number(bundle.bundleVersion))) return { ok: false, reason: '不是有效的 Keepsake 迁移包（兼容旧版 DGO 包）' };
  const out = { settingsApplied: 0, subsAdded: 0, subsSkipped: 0, subsMerged: 0, errors: [] };
  // 1) 设置覆盖合并（只动白名单键；aiKey 双闸剔除——旧包/篡改包带进来的密文或明文一律不落盘）
  const s = bundle.settings || {};
  const patch = {};
  for (const k of SETTINGS_KEYS) if (s[k] !== undefined && s[k] !== null && s[k] !== '' && !NO_MIGRATE_KEYS.includes(k)) patch[k] = s[k];
  if (s.aiKey !== undefined) out.errors.push('aiKey: 不随迁移包迁移（安全迁移定稿），已忽略——请在新机器重填');
  // outDir 必须是字符串，非字符串剔出 patch（目录合法性由调用方 settingsSetter 校验）
  if (patch.outDir !== undefined && typeof patch.outDir !== 'string') {
    delete patch.outDir;
    out.errors.push('outDir: 类型非法（应为字符串路径），已跳过');
  }
  // 3.2 aiUrl 只收 https（http 仅 localhost），防迁移包把 AI 请求改道到测试/恶意服务器
  if (patch.aiUrl !== undefined) {
    let okUrl = false;
    try {
      const u = new URL(String(patch.aiUrl));
      okUrl = u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(u.hostname));
    } catch (e) {}
    if (!okUrl) { delete patch.aiUrl; out.errors.push('aiUrl: 非 https（http 仅限 localhost），已拒绝导入该项'); }
  }
  // P2：updateUrl 同 aiUrl 口径只收 https（http 仅 localhost）——迁移包不得把
  // 更新源改道到明文/恶意服务器（更新包虽有签名闸，改道本身即供应链风险面）
  if (patch.updateUrl !== undefined) {
    let okUrl = false;
    try {
      const u = new URL(String(patch.updateUrl));
      okUrl = u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(u.hostname));
    } catch (e) {}
    if (!okUrl) { delete patch.updateUrl; out.errors.push('updateUrl: 非 https（http 仅限 localhost），已拒绝导入该项'); }
  }
  for (const k of ['minFreeMB', 'maxConcurrent', 'rateLimitMB', 'backfillParallel', 'bridgePort']) {
    if (patch[k] !== undefined && !Number.isFinite(Number(patch[k]))) { delete patch[k]; out.errors.push(k + ': 类型非法，已跳过'); }
  }
  for (const k of ['notifyDone', 'autoCbz', 'autoSubtitle', 'clipboardWatch', 'wereadEnabled', 'autoStart', 'autoSummary', 'readerAiOutline', 'autoTagOn', 'ocrOn', 'diarizeOn', 'pluginsBuiltinOnly', 'mcpOn', 'bridgeOn', 'mobileServerOn', 'engineAutoUpdate', 'appAutoUpdate']) if (patch[k] !== undefined) patch[k] = !!patch[k];
  // V08-06：AI 单价数值钳制（防篡改包注入字符串/对象/负数）
  for (const k of ['aiPriceIn', 'aiPriceOut']) if (patch[k] !== undefined) {
    const n = Number(patch[k]);
    if (!Number.isFinite(n) || n < 0) { delete patch[k]; out.errors.push(k + ': 类型非法（应为非负数字），已跳过'); }
    else patch[k] = Math.min(100000, n);
  }
  // W2 审核 axis2 E-02：备份中心 4 键随迁移包——类型钳制（与 settings.js 归一口径一致），
  // 防篡改包把 {"evil":true}/数组/字符串写进 settings（settingsSetter 若非 settings.set 则无第二道闸）
  for (const k of ['backupIncludeMedia', 'backupIncludeAsr', 'backupIncludeThumbs']) if (patch[k] !== undefined) patch[k] = !!patch[k];
  if (patch.backupRetentionCount !== undefined) {
    const n = Math.round(Number(patch.backupRetentionCount));
    if (!Number.isFinite(n)) { delete patch.backupRetentionCount; out.errors.push('backupRetentionCount: 类型非法（应为 1–30 的数字），已跳过'); }
    else patch.backupRetentionCount = Math.min(30, Math.max(1, n));
  }
  if (patch.asrModel !== undefined) { if (typeof patch.asrModel === 'string' && patch.asrModel.length <= 100) patch.asrModel = patch.asrModel.trim(); else delete patch.asrModel; }
  for (const k of ['cookieBrowser', 'biliLine', 'notifyMode', 'aiModel', 'updateUrl', 'asrMirror', 'downloadSource', 'srtKeep', 'closeAction', 'autoTagPrompt']) if (patch[k] !== undefined && typeof patch[k] !== 'string') { delete patch[k]; out.errors.push(k + ': 类型非法，已跳过'); }
  // P2 扩白名单配套钳制：枚举/对象型设置逐个校验，坏值剔除不落盘
  if (patch.notifyMode !== undefined && !['each', 'batch'].includes(patch.notifyMode)) delete patch.notifyMode;
  if (patch.srtKeep !== undefined && !['all', 'bilingual', 'zh', 'original'].includes(patch.srtKeep)) delete patch.srtKeep;
  if (patch.closeAction !== undefined && !['minimize', 'exit'].includes(patch.closeAction)) delete patch.closeAction;
  if (patch.asrMirror !== undefined && !['mirror', 'hf'].includes(patch.asrMirror)) delete patch.asrMirror;
  if (patch.downloadSource !== undefined && !['auto', 'direct', 'mirror'].includes(patch.downloadSource)) delete patch.downloadSource;
  if (patch.cookieBrowser !== undefined && !['', 'chrome', 'edge', 'firefox', 'brave'].includes(patch.cookieBrowser)) delete patch.cookieBrowser;
  if (patch.biliLine !== undefined && !['', 'baidu', 'tencent', 'aliyun', 'wscloud', 'huawei'].includes(patch.biliLine)) delete patch.biliLine;
  if (patch.ui !== undefined) {
    const ui = (patch.ui && typeof patch.ui === 'object' && !Array.isArray(patch.ui)) ? patch.ui : null;
    if (!ui) delete patch.ui;
    else {
      // 复审第三批 P3：partial ui 不覆盖本机外观——旧实现缺字段填默认值
      // （theme=light/accent=brand/开关=false），导入只带 theme 的包会把
      // 本机强调色与动效设置一并冲掉。只透传包内实际提供且合法的字段，
      // settings.set 的局部 merge 保留本机其余外观；全无合法字段则不下发。
      const cleanUi = {};
      if (['light', 'dark', 'auto'].includes(ui.theme)) cleanUi.theme = ui.theme;
      if (['brand', 'purple', 'green'].includes(ui.accent)) cleanUi.accent = ui.accent;
      if (ui.motionReduce !== undefined) cleanUi.motionReduce = !!ui.motionReduce;
      if (ui.opacitySolid !== undefined) cleanUi.opacitySolid = !!ui.opacitySolid;
      if (Object.keys(cleanUi).length) patch.ui = cleanUi; else delete patch.ui;
    }
  }
  if (patch.mcpTools !== undefined) {
    if (!patch.mcpTools || typeof patch.mcpTools !== 'object' || Array.isArray(patch.mcpTools)) delete patch.mcpTools;
    else {
      // P2 部分 mcpTools 静默重启用已禁用写工具：mcpTools 语义是「缺省=
      // 启用、false=禁用」，旧实现整表覆盖——包里只带部分工具（或空表）
      // 就把本机 trigger_check:false 冲掉，写工具被静默重启用。改为
      // 保守合并：本机已禁用者保持禁用（导入只能关、不能开），包未提及
      // 的工具保留本机状态；被拦下的重启用逐项显形，用户要开去设置页
      // 手动开（显式动作）。新机无本机状态时包内开关原样恢复。
      const cur = (currentSettings && currentSettings.mcpTools && typeof currentSettings.mcpTools === 'object' && !Array.isArray(currentSettings.mcpTools))
        ? currentSettings.mcpTools : {};
      const mt = {};
      for (const k of Object.keys(cur).slice(0, 50)) if (/^[a-z0-9_]{1,40}$/i.test(k)) mt[k] = cur[k] !== false;
      for (const k of Object.keys(patch.mcpTools).slice(0, 50)) {
        if (!/^[a-z0-9_]{1,40}$/i.test(k)) continue;
        if (patch.mcpTools[k] && cur[k] === false) {
          mt[k] = false;
          out.errors.push('mcpTools.' + k + ': 本机已禁用，导入未静默重启用（保持禁用，如需开启请到设置页手动打开）');
        } else mt[k] = !!patch.mcpTools[k];
      }
      if (Object.keys(mt).length) patch.mcpTools = mt; else delete patch.mcpTools;
    }
  }
  if (patch.notifyRemote !== undefined) {
    const nr = cleanNotifyRemote(patch.notifyRemote);
    if (!nr || !Object.keys(nr).length) delete patch.notifyRemote;
    else {
      // P3 夜审计持久化④：partial events 重启用已禁用事件——events 语义
      // 是「缺省=启用、false=禁用」，包内只带部分事件整表覆盖会把本机
      // subNew:false 冲掉。与 mcpTools 同口径保守合并：本机已禁用保持
      // 禁用（导入只能关、不能开），包未提及的事件保留本机状态。
      const curNr = (currentSettings && currentSettings.notifyRemote && typeof currentSettings.notifyRemote === 'object')
        ? currentSettings.notifyRemote : {};
      const curEv = (curNr.events && typeof curNr.events === 'object') ? curNr.events : {};
      if (nr.events || Object.keys(curEv).length) {
        const ev = {};
        for (const k of ['gone', 'subNew', 'queueDone', 'subPaused']) if (curEv[k] !== undefined) ev[k] = !!curEv[k];
        for (const k of Object.keys(nr.events || {})) {
          if (nr.events[k] && curEv[k] === false) {
            ev[k] = false;
            out.errors.push('notifyRemote.events.' + k + ': 本机已禁用，导入未静默重启用（保持禁用，如需开启请到设置页手动打开）');
          } else ev[k] = nr.events[k];
        }
        if (Object.keys(ev).length) nr.events = ev; else delete nr.events;
      }
      patch.notifyRemote = nr;
    }
  }
  if (patch.proxy !== undefined && typeof patch.proxy !== 'string') delete patch.proxy;
  else if (patch.proxy && String(patch.proxy).startsWith('enc:v1:')) { delete patch.proxy; out.errors.push('proxy: 密文不随迁移包迁移，已忽略——请在新机器重填代理'); }
  else if (patch.proxy) patch.proxy = stripProxyCreds(patch.proxy);
  if (Object.keys(patch).length) {
    let sr;
    try { sr = await settingsSetter(patch); }   // 复审第二批 P2：导入热生效含 bridge 启停等异步 apply，等其完成再报结果
    catch (e) {
      // P2 setter 抛错曾整包半导入且无结构化结果：异常穿透 apply，
      // 调用方只拿到笼统失败，订阅/索引状态不明、重试语义不清。现
      // 在订阅导入前中止并显形可重试（导入本身幂等：订阅按 URL 去重、
      // 设置覆盖合并，重跑同一包安全）；设置可能已部分生效如实说明。
      return { ok: false, retryable: true, reason: '设置导入失败，导入已中止（订阅与索引未动，设置可能已部分生效；修复后可重新导入同一迁移包）: ' + String((e && e.message) || e).slice(0, 160), ...out, settingsApplied: 0 };
    }
    // P2：settings 保存失败中止导入——旧实现忽略失败继续重映射索引，索引与设置分叉
    if (sr && (sr._saveOk === false || sr.ok === false)) {
      return { ok: false, reason: '设置保存失败，导入已中止（订阅与索引未动）: ' + (sr._saveError || sr.reason || '未知'), ...out, settingsApplied: 0 };
    }
    out.settingsApplied = Object.keys(patch).length;
  }
  // 2) 订阅按 URL 合并（URL 已存在的跳过；导入包里的 URL 必须能被当前版本分类，失败的记 errors 不中断）
  // subs 非数组按空清单处理并报错
  let subsIn = bundle.subs;
  if (!Array.isArray(subsIn)) {
    if (subsIn !== undefined && subsIn !== null) out.errors.push('subs 字段类型非法（应为数组），已按空清单处理');
    subsIn = [];
  }
  const existing = new Set((subsUrls || []).map(u => urlnorm.normalize(u)).filter(Boolean));   // P3 与 subs.findByUrl 同口径归一去重
  // P2：公众号与普通订阅共用同一套属性恢复（旧实现 weread 只带 3 字段，autoSubs/latestN/
  // maxBackfill/intervalMin/observe 全丢）；mp 回溯断点字段一并钳制透传
  const buildExtra = sub => {
    const extra = {};
    if (sub.autoTranscribe !== undefined) extra.autoTranscribe = !!sub.autoTranscribe;
    if (sub.autoSubs !== undefined) extra.autoSubs = !!sub.autoSubs;
    if (sub.autoAudio !== undefined) extra.autoAudio = !!sub.autoAudio;   // P1：仅音频随包恢复
    if (sub.observe !== undefined) extra.observe = !!sub.observe;
    if (sub.latestN !== undefined) { const n = cleanInt(sub.latestN, 0, 100); if (n !== undefined) extra.latestN = n; }
    if (sub.maxBackfill !== undefined && [0, 10, 20, 50, 100].includes(Number(sub.maxBackfill))) extra.maxBackfill = Number(sub.maxBackfill);
    // V09-04：播客「只保留最新 N 期」随包恢复（0=不限）
    if (sub.keepLatestN !== undefined) { const n = cleanInt(sub.keepLatestN, 0, 100); if (n !== undefined) extra.keepLatestN = n; }
    if (typeof sub.group === 'string') extra.group = sub.group.slice(0, 20);
    // P1 manual 间隔：-1 曾被 [0,10,30,60] 白名单剔除。按订阅形态给合法
    // 档位（与 subs.update 同口径），非法档不下发（避免 update 整批拒绝
    // 连带 group/autoAudio 等一起丢）。
    if (sub.intervalMin !== undefined) {
      const iv = Number(sub.intervalMin);
      const collKinds = ['bili-collection', 'bili-favorites', 'bili-watchlater', 'youtube-playlist'];
      const allowed = sub.manualOnly ? [-1, 60]
        : (collKinds.includes(sub.kind) || sub.gdlForm || sub.listSemantics === 'collection') ? [30, 60, -1]
        : ['weread', 'xhs-user', 'kuaishou-user', 'zhihu-user'].includes(sub.kind) ? [30, 60]
        : [0, 10, 30, 60];
      if (allowed.includes(iv)) extra.intervalMin = iv;
    }
    if (sub.userPaused !== undefined) extra.userPaused = !!sub.userPaused;
    if (typeof sub.mpFakeid === 'string' && sub.mpFakeid.length <= 100) extra.mpFakeid = sub.mpFakeid;
    for (const k of ['mpBackfillBegin', 'mpBackfillTotal', 'mpBackfillAdded', 'mpBackfillSkipped', 'mpBackfillScanned', 'mpBackfillPageOffset']) {
      const n = cleanInt(sub[k], 0, 1000000); if (n !== undefined) extra[k] = n;
    }
    if (sub.mpBackfillDone !== undefined) extra.mpBackfillDone = !!sub.mpBackfillDone;
    if (typeof sub.mpBackfillPageAnchor === 'string' && sub.mpBackfillPageAnchor.length <= 2048) extra.mpBackfillPageAnchor = sub.mpBackfillPageAnchor;   // P3 断点锚点随包
    return extra;
  };
  if (subsIn.length > 5000) { out.errors.push('订阅条数超上限 5000，已截断'); subsIn = subsIn.slice(0, 5000); }
  // P3 夜审计持久化③：导入侧截断同样显形（known/doneIds 超 100000 只留最近部分）
  const truncIn = subsIn.filter(x => x && typeof x === 'object'
    && ((Array.isArray(x.known) && x.known.length > 100000) || (Array.isArray(x.doneIds) && x.doneIds.length > 100000)));
  if (truncIn.length) out.errors.push('有 ' + truncIn.length + ' 个订阅的已见/已处置账本超过 100000 条上限，已截断导入（保留最近部分）');
  let _subIdx = 0;
  for (const sub of subsIn) {
    // P2 第四批⑨：分片让出主进程——大包导入逐条同步处理曾整段冻结
    // IPC/UI；每 100 条让一拍（落盘已由调用方批量合并为单次）。
    if (++_subIdx % 100 === 0) await new Promise(r => setImmediate(r));
    try {
      if (!sub || typeof sub !== 'object' || Array.isArray(sub)) { out.errors.push('订阅条目格式非法，已跳过'); continue; }
      const url = String(sub.url || '').trim().slice(0, 2048);
      if (typeof sub.name === 'string') sub.name = sub.name.slice(0, 100);
      if (sub.kind === 'weread' && sub.mpId && typeof subsAddWeread === 'function') {
        const rw = subsAddWeread(sub, buildExtra(sub), extractIncrement(sub));
        if (rw && rw.ok) out.subsAdded++;
        else if (rw && rw.merged) out.subsMerged++;   // P2：已有公众号合并增量，不再跳过丢连续性
        else if (rw && /已在订阅/.test(rw.reason || '')) out.subsSkipped++;
        else out.errors.push((sub.name || '公众号') + ': ' + ((rw && rw.reason) || '添加失败').slice(0, 60));
        continue;
      }
      if (!url) { out.errors.push(String(sub.name || '（无名订阅）') + ': URL 为空，已跳过'); continue; }
      if (existing.has(urlnorm.normalize(url))) {
        // 1.4 已有订阅合并增量状态（subsMerge 回调），不再直接跳过丢连续性
        const inc0 = extractIncrement(sub);
        if (typeof subsMerge === 'function' && inc0) {
          const mr = subsMerge(url, inc0, sub);
          if (mr && mr.ok) out.subsMerged++; else out.subsSkipped++;
        } else out.subsSkipped++;
        continue;
      }
      // 分组/频率/暂停/自动转写随包恢复（未带字段的旧包不受影响；与 weread 共用 buildExtra）
      const extra = buildExtra(sub);
      // A3：增量状态（known/lastSeen/goneSeen/删帖账本）单独走第 4 参——update 白名单不管这些内部字段
      const increment = extractIncrement(sub);
      const r = subsAdd(url, sub.name || undefined, extra, increment);
      if (r && r.ok) { out.subsAdded++; existing.add(urlnorm.normalize(url)); if (r.sub && r.sub.url) existing.add(urlnorm.normalize(r.sub.url)); }
      else if (r && /已在订阅/.test(r.reason || '')) { out.subsSkipped++; existing.add(urlnorm.normalize(url)); }
      else out.errors.push((sub.name || url) + ': ' + ((r && r.reason) || '添加失败').slice(0, 60));
    } catch (e) { out.errors.push('订阅导入异常: ' + String(e.message || e).slice(0, 60)); }
  }
  // 3) 来源索引随包恢复（A3）：合并语义由调用方 source.restoreAll 决定（本机已有键保留）
  if (bundle.sourceIndex && typeof bundle.sourceIndex === 'object' && !Array.isArray(bundle.sourceIndex)
    && Object.keys(bundle.sourceIndex).length > 20000)
    out.errors.push('来源索引共 ' + Object.keys(bundle.sourceIndex).length + ' 条超过导入上限 20000，已截断导入——超出部分来源对照会缺失');
  const sourceIndex = cleanSourceIndex(bundle.sourceIndex, 20000);
  if (sourceIndex) out.sourceIndex = sourceIndex;
  // 4) 归档清单随包恢复（A2）：结构校验后原样出参，合并语义由 source.restoreManifests 决定
  const sm = bundle.sourceManifest;
  if (sm && typeof sm === 'object' && !Array.isArray(sm)) {
    if (Object.keys(sm).length > 2000)
      out.errors.push('归档清单共 ' + Object.keys(sm).length + ' 个档案超过导入上限 2000，已截断导入');
    const clean = cleanSourceManifest(sm, 2000) || {};   // 3.2 manifest 档案数上限；与导出侧同口径清洗（P1）
    // P3：绝对路径/穿越 rp 被 safeRp 剔除必须显形——旧实现注释写「计入 errors」但代码没计，
    // 用户换机后清单文件静默少一截无从知晓。
    let droppedRp = 0;
    for (const id of Object.keys(sm).slice(0, 2000)) {
      const m = sm[id];
      if (!m || typeof m !== 'object' || typeof m.url !== 'string' || !Array.isArray(m.files) || !cleanUrl(m.url)) continue;
      droppedRp += m.files.filter(f => !(f && typeof f === 'object' && safeRp(f.rp))).length;
    }
    if (droppedRp) out.errors.push('归档清单有 ' + droppedRp + ' 个文件路径为绝对路径或不安全相对路径，已跳过（清单其余部分正常恢复，媒体文件本体不在迁移包内）');
    if (Object.keys(clean).length) out.sourceManifest = clean;
  }
  return { ok: true, ...out };
}

// P2 导入确认披露：敏感设置（改道/开服务/读登录态类）逐项列新旧值，
// 确认框明示后才执行——旧确认框只报项数，恶意/误导迁移包可静默开
// bridge/mcp、改代理与更新源、开自启与剪贴板监听。proxy 只露剥凭据后
// 的地址（密文只标已设置），绝不把凭据打进确认框/日志。
const SENSITIVE_IMPORT_KEYS = [
  ['proxy', '代理'], ['updateUrl', '更新源'], ['bridgeOn', '浏览器桥 bridge'], ['mobileServerOn', '手机访问 mobile'],
  ['bridgePort', '浏览器桥端口'], ['mcpOn', 'MCP 服务'], ['autoStart', '开机自启'],
  ['clipboardWatch', '剪贴板监听'], ['cookieBrowser', 'Cookie 浏览器'],
  // P3 披露缺口：AI 模型/远程通知/公众号/自动更新同样改行为面，逐项披露
  ['aiModel', 'AI 模型'], ['wereadEnabled', '公众号追更'],
  ['engineAutoUpdate', '引擎自动更新'], ['appAutoUpdate', '应用自动更新'],
];
const fmtMcpTools = v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return '(未设置)';
  const off = Object.keys(v).filter(k => v[k] === false);
  return off.length ? '禁用: ' + off.slice(0, 10).join(', ') : '全部启用（含写工具 trigger_check）';
};
function fmtSensitiveValue(k, v) {
  if (v === undefined || v === null || v === '') return '(未设置)';
  if (k === 'proxy') return String(v).startsWith('enc:v1:') ? '(已设置，加密存储)' : stripProxyCreds(String(v));
  if (typeof v === 'boolean') return v ? '开' : '关';
  return String(v).slice(0, 200);
}
function sensitiveImportPreview(bundleSettings, currentSettings) {
  const bs = bundleSettings || {}, cur = currentSettings || {};
  const lines = [];
  for (const [k, label] of SENSITIVE_IMPORT_KEYS) {
    if (bs[k] === undefined || bs[k] === null || bs[k] === '') continue;   // 包内未带=不覆盖，不披露
    lines.push({ key: k, label, from: fmtSensitiveValue(k, cur[k]), to: fmtSensitiveValue(k, bs[k]) });
  }
  // P2 mcpTools 披露：包内开关与本机禁用状态一并明示（导入保守合并，
  // 本机已禁用者保持禁用——确认框先讲清，不静默重启用写工具）
  if (bs.notifyRemote !== undefined && bs.notifyRemote !== null) {
    const fmtNr = v => {
      const nr = cleanNotifyRemote(v);
      if (!nr) return '(未设置)';
      return (nr.enable === undefined ? '（未带开关）' : nr.enable ? '开' : '关') + ' · ' + (nr.channel || '（未带渠道）') + '（凭据不随包/不展示）';
    };
    lines.push({ key: 'notifyRemote', label: '远程通知', from: fmtNr(cur.notifyRemote), to: fmtNr(bs.notifyRemote) });
  }
  if (bs.mcpTools && typeof bs.mcpTools === 'object' && !Array.isArray(bs.mcpTools)) {
    const curTools = (cur.mcpTools && typeof cur.mcpTools === 'object') ? cur.mcpTools : {};
    const keptOff = Object.keys(bs.mcpTools).filter(k => bs.mcpTools[k] && curTools[k] === false);
    lines.push({ key: 'mcpTools', label: 'MCP 工具开关', from: fmtMcpTools(cur.mcpTools),
      to: fmtMcpTools(bs.mcpTools) + (keptOff.length ? '（本机已禁用的 ' + keptOff.join(', ') + ' 保持禁用，不随导入重启用）' : '') });
  }
  return lines;
}

module.exports = { collect, apply, buildBundle, serializeBundle, parseBundle, cleanSourceIndex, cleanSourceManifest, cleanUrl, safeRp, extractIncrement, cleanSettingsForBundle, cleanSubsForBundle, stripProxyCreds, cleanNotifyRemote, sensitiveImportPreview, SENSITIVE_IMPORT_KEYS, SETTINGS_KEYS, NO_MIGRATE_KEYS, MAX_BUNDLE_BYTES };
