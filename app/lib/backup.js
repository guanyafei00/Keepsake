// 数据安全包（#70 增长①）：设置/订阅一键导出导入（换机搬家）
// 迁移包 = JSON：settings（outDir/notify/AI 配置等）+ subs（含 known/lastSeen/goneSeen/goneEvents，
//   增量比对与删帖账本不丢）+ sourceIndex（来源索引，A3 起随包迁移）。
// 不含：cookies（风控指纹敏感，跨机应重登）、AI Key（A3 定稿安全迁移：密文跨机不可解，导出剔除，新机重填）、
//   转写模型（大文件，首次使用自动下载）、媒体文件本体。
// 导入策略：订阅按 URL 去重合并（已有的跳过），设置覆盖合并——绝不静默删除现有数据。
// A3（2026-12-10，外部审计 P0-4 收编）：导出带增量状态但导入不恢复的断点修复——
//   known/lastSeen/goneSeen 恢复防「换机误报删帖、重复下载」；来源索引随包防「来源对照断裂」。
const fs = require('fs');

const BUNDLE_VERSION = 2;

// settings 恢复白名单（防导入包注入未知键）。补 minFreeMB（#70① 新增设置项）
const SETTINGS_KEYS = ['outDir', 'notifyDone', 'notifyMode', 'aiUrl', 'aiKey', 'aiModel', 'asrMirror', 'minFreeMB', 'maxConcurrent', 'rateLimitMB'];
// A3：aiKey 永不随包（导出剔除 + 导入剔除双闸）。settings.json 里它是 safeStorage 密文，
// 跨机器解不开——导出只会得到一串废密文，导入还会被当明文 key 配给 AI（换机 AI 必坏的根因）
const NO_MIGRATE_KEYS = ['aiKey'];

function buildBundle({ settings, subs, sourceIndex, sourceManifest }) {
  const cleanSettings = Object.fromEntries(Object.entries(settings || {}).filter(([k]) => !NO_MIGRATE_KEYS.includes(k)));
  return {
    app: 'Keepsake', bundleVersion: BUNDLE_VERSION, at: new Date().toISOString(),
    // A3：AI Key 不随包迁移（原警告「含明文 Key」与实际不符——导出的一直是 DPAPI 密文）
    _warning: 'AI Key 不随迁移包迁移（新机器请到设置重填）；请妥善保管本文件，不要分享',
    settings: cleanSettings, subs,
    ...(sourceIndex ? { sourceIndex } : {}),
    ...(sourceManifest ? { sourceManifest } : {}),
  };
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
    out[k.slice(0, 300)] = { n: Math.round(n), t };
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
  for (const e of v.slice(-200)) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    if (typeof e.id !== 'string' || !e.id.length || e.id.length > 300) continue;
    const at = Number(e.at), rd = Number(e.rounds);
    out.push({ id: e.id, at: Number.isFinite(at) && at > 0 ? at : 0, rounds: Number.isFinite(rd) ? Math.min(9, Math.max(1, Math.round(rd))) : undefined });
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
  const known = cleanIdList(sub.known, 500);
  if (known) inc.known = known;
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
  const lastCheck = cleanInt(sub.lastCheck, 0, Date.now() + 86400000);
  if (lastCheck !== undefined) inc.lastCheck = lastCheck;
  return Object.keys(inc).length ? inc : null;
}
// 来源索引整包钳制（键=绝对路径字符串，值=记录对象）
function cleanSourceIndex(v, cap) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out = {};
  for (const k of Object.keys(v).slice(0, cap)) {
    if (typeof k !== 'string' || !k || k.length > 1024) continue;
    const r = v[k];
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    out[k] = r;
  }
  return Object.keys(out).length ? out : undefined;
}

// 导出：paths = { settingsFile, subsFile, sourceIndexFile? }；返回 { ok, bundle, counts } 或 { ok:false, reason }
function collect(paths) {
  try {
    const settings = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf-8'));
    let subs = [];
    try { subs = JSON.parse(fs.readFileSync(paths.subsFile, 'utf-8')); } catch (e) {}
    if (!Array.isArray(subs)) subs = [];
    let sourceIndex = null;
    if (paths.sourceIndexFile) {
      try { sourceIndex = cleanSourceIndex(JSON.parse(fs.readFileSync(paths.sourceIndexFile, 'utf-8')), 20000); } catch (e) {}
    }
    let sourceManifest = null;
    if (paths.manifestFile) {   // A2：归档清单随包（archiveId=URL 粒度）
      try {
        sourceManifest = JSON.parse(fs.readFileSync(paths.manifestFile, 'utf-8'));
        if (!sourceManifest || typeof sourceManifest !== 'object' || Array.isArray(sourceManifest)) sourceManifest = null;
      } catch (e) {}
    }
    const bundle = buildBundle({
      settings: Object.fromEntries(SETTINGS_KEYS.filter(k => settings[k] !== undefined).map(k => [k, settings[k]])),
      subs: subs.map(s => {
        // 轻量化：known/goneSeen/goneEvents 是增量比对与删帖账本核心要带上；瞬时失败计数不带
        const { failStreak, ...rest } = s;
        return rest;
      }),
      ...(sourceIndex ? { sourceIndex } : {}),
      ...(sourceManifest ? { sourceManifest } : {}),
    });
    return { ok: true, bundle, counts: { subs: bundle.subs.length, settings: Object.keys(bundle.settings).length, sourceIndex: sourceIndex ? Object.keys(sourceIndex).length : 0, sourceManifest: sourceManifest ? Object.keys(sourceManifest).length : 0 } };
  } catch (e) { return { ok: false, reason: '读取配置失败: ' + e.message }; }
}

// 导入：settingsSetter(patch) 写设置；subsAdd(url, name, extra, increment) 走正常添加流程（复用分类/命名），
//   extra = 包内订阅的 group/intervalMin/userPaused/autoTranscribe（调用方自行恢复）；
//   increment = 增量状态（known/lastSeen/goneSeen/goneEvents/账本/计数，backup 已钳制类型，A3 新参，旧调用方忽略）；
// 返回摘要（含 out.sourceIndex 供调用方经 source.restoreAll 落盘）。全程逐条防御：单个坏元素只记 errors，绝不中断整体
async function apply(bundle, { settingsSetter, subsAdd, subsUrls }) {
  if (!bundle || !['Keepsake', 'DGO'].includes(bundle.app) || !bundle.bundleVersion) return { ok: false, reason: '不是有效的 Keepsake 迁移包（兼容旧版 DGO 包）' };
  const out = { settingsApplied: 0, subsAdded: 0, subsSkipped: 0, errors: [] };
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
  if (Object.keys(patch).length) { settingsSetter(patch); out.settingsApplied = Object.keys(patch).length; }
  // 2) 订阅按 URL 合并（URL 已存在的跳过；导入包里的 URL 必须能被当前版本分类，失败的记 errors 不中断）
  // subs 非数组按空清单处理并报错
  let subsIn = bundle.subs;
  if (!Array.isArray(subsIn)) {
    if (subsIn !== undefined && subsIn !== null) out.errors.push('subs 字段类型非法（应为数组），已按空清单处理');
    subsIn = [];
  }
  const existing = new Set((subsUrls || []).map(u => String(u).trim()));
  for (const sub of subsIn) {
    try {
      if (!sub || typeof sub !== 'object' || Array.isArray(sub)) { out.errors.push('订阅条目格式非法，已跳过'); continue; }
      const url = String(sub.url || '').trim();
      if (!url) { out.errors.push(String(sub.name || '（无名订阅）') + ': URL 为空，已跳过'); continue; }
      if (existing.has(url)) { out.subsSkipped++; continue; }
      // 分组/频率/暂停/自动转写随包恢复（未带字段的旧包不受影响）
      const extra = {};
      if (sub.group !== undefined) extra.group = sub.group;
      if (sub.intervalMin !== undefined) extra.intervalMin = sub.intervalMin;
      if (sub.userPaused !== undefined) extra.userPaused = sub.userPaused;
      if (sub.autoTranscribe !== undefined) extra.autoTranscribe = sub.autoTranscribe;
      // A3：增量状态（known/lastSeen/goneSeen/删帖账本）单独走第 4 参——update 白名单不管这些内部字段
      const increment = extractIncrement(sub);
      const r = subsAdd(url, sub.name || undefined, extra, increment);
      if (r && r.ok) { out.subsAdded++; existing.add(url); }
      else out.errors.push((sub.name || url) + ': ' + ((r && r.reason) || '添加失败').slice(0, 60));
    } catch (e) { out.errors.push('订阅导入异常: ' + String(e.message || e).slice(0, 60)); }
  }
  // 3) 来源索引随包恢复（A3）：合并语义由调用方 source.restoreAll 决定（本机已有键保留）
  const sourceIndex = cleanSourceIndex(bundle.sourceIndex, 20000);
  if (sourceIndex) out.sourceIndex = sourceIndex;
  // 4) 归档清单随包恢复（A2）：结构校验后原样出参，合并语义由 source.restoreManifests 决定
  const sm = bundle.sourceManifest;
  if (sm && typeof sm === 'object' && !Array.isArray(sm)) {
    const clean = {};
    for (const id of Object.keys(sm)) {
      const m = sm[id];
      if (!m || typeof m !== 'object' || typeof m.url !== 'string' || !Array.isArray(m.files)) continue;
      clean[id] = { url: m.url, via: m.via === 'sub' ? 'sub' : 'task', subId: typeof m.subId === 'string' ? m.subId : null, title: typeof m.title === 'string' ? m.title.slice(0, 300) : '', capturedAt: Number(m.capturedAt) || 0, expectedFiles: Number(m.expectedFiles) || 0, actualFiles: Number(m.actualFiles) || 0, files: m.files.filter(f => f && typeof f === 'object' && typeof f.rp === 'string').slice(0, 5000).map(f => ({ rp: f.rp, size: Number(f.size) || null, verifiedAt: Number(f.verifiedAt) || null, sha256: typeof f.sha256 === 'string' ? f.sha256 : null })) };
    }
    if (Object.keys(clean).length) out.sourceManifest = clean;
  }
  return { ok: true, ...out };
}

module.exports = { collect, apply, SETTINGS_KEYS, NO_MIGRATE_KEYS };
