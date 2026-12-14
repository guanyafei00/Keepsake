// 站点策略层：风控参数做成「数据」，可热更、可学习，不发版就能调
// 设计：
//   DEFAULTS  内置兜底策略（发版更新）
//   site-state.json  运行时学习到的档位（自适应退避的结果），持久化
//   未来：远程 rules.json 拉取后合并进运行时策略（远程 > 学习 > 内置）
const path = require('path');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const { atomicWrite, readJson } = require('./jsonfile');

let statePath = null;
let state = { _hosts: {} };          // host -> { level, failures, breakerUntil }
let _rulesPubkeyOverride = null;   // 测试注入公钥（生产用内置）
let _lastSaveError = null;
let _onSaveError = null;
function onSaveError(cb) { _onSaveError = typeof cb === 'function' ? cb : null; }
function lastSaveError() { return _lastSaveError; }

function configure({ stateFile, rulesPubkeyDerHex }) {
  statePath = stateFile;
  if (rulesPubkeyDerHex !== undefined) _rulesPubkeyOverride = rulesPubkeyDerHex || null;
  state = readJson(stateFile, {}, v => v && typeof v === 'object' && !Array.isArray(v));
  if (!state._hosts) state._hosts = {};
  loadPersistedRemote();   // 启动即恢复上次远程规则（远程 > 学习 > 内置 的「远程」层）
}

function save() {
  if (!statePath) return { ok: false, reason: '未配置 stateFile' };
  try { atomicWrite(statePath, JSON.stringify(state, null, 2)); _lastSaveError = null; return { ok: true }; }
  catch (e) {
    _lastSaveError = e;
    console.warn('[strategy] save fail:', e.message);
    if (_onSaveError) { try { _onSaveError(e); } catch (e2) {} }
    return { ok: false, error: e, reason: e.message };
  }
}

// 内置兜底策略：按 host 后缀匹配（子域自动命中，如 space.bilibili.com → bilibili.com）
const DEFAULTS = [
  { host: 'bilibili.com', sleep: 3, breakerThreshold: 3, breakerCooldownMs: 10 * 60 * 1000,
    backoffLevels: [3, 6, 15, 40], note: 'B站：请求失败后退避重试' },
  { host: 'pixiv.net', sleep: 1, breakerThreshold: 4, breakerCooldownMs: 15 * 60 * 1000,
    backoffLevels: [1, 3, 8, 20] },
  { host: 'x.com', sleep: 2, breakerThreshold: 3, breakerCooldownMs: 15 * 60 * 1000,
    backoffLevels: [2, 5, 12, 30] },
  { host: 'twitter.com', sleep: 2, breakerThreshold: 3, breakerCooldownMs: 15 * 60 * 1000,
    backoffLevels: [2, 5, 12, 30] },
  { host: 'instagram.com', sleep: 2, breakerThreshold: 3, breakerCooldownMs: 20 * 60 * 1000,
    backoffLevels: [2, 6, 15, 40] },
  { host: 'weibo.com', sleep: 2, breakerThreshold: 3, breakerCooldownMs: 10 * 60 * 1000,
    backoffLevels: [2, 5, 12, 30] },
  // 2026-12-02 平台扩展：Reddit/Pinterest/Tumblr/Lofter（温和起步，出错自适应退避会自动收紧）
  { host: 'reddit.com', sleep: 2, breakerThreshold: 4, breakerCooldownMs: 10 * 60 * 1000,
    backoffLevels: [2, 5, 12, 30], note: 'Reddit：429 限流常见，退避宜保守' },
  { host: 'redd.it', sleep: 2, breakerThreshold: 4, breakerCooldownMs: 10 * 60 * 1000,
    backoffLevels: [2, 5, 12, 30] },
  { host: 'pinterest.com', sleep: 2, breakerThreshold: 4, breakerCooldownMs: 10 * 60 * 1000,
    backoffLevels: [2, 5, 12, 30] },
  { host: 'tumblr.com', sleep: 1, breakerThreshold: 4, breakerCooldownMs: 10 * 60 * 1000,
    backoffLevels: [1, 3, 8, 20] },
  { host: 'lofter.com', sleep: 1, breakerThreshold: 4, breakerCooldownMs: 10 * 60 * 1000,
    backoffLevels: [1, 3, 8, 20] },
];
const FALLBACK = { sleep: 1, breakerThreshold: 5, breakerCooldownMs: 5 * 60 * 1000, backoffLevels: [1, 3, 8, 20] };

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
}
function matchHost(url) {
  const h = hostOf(url);
  if (!h) return null;
  return DEFAULTS.find(d => h === d.host || h.endsWith('.' + d.host)) || null;
}
function stateKey(url) {
  const m = matchHost(url);
  return m ? m.host : (hostOf(url) || '_direct');
}
// 1.5 host key 契约：UI 传裸 host key（如 bilibili.com）与传 URL 等价。
// 裸 key 先按 DEFAULTS/RISK 后缀归一到 canonical key，未知裸 host 原样作 key。
function hostKeyOf(urlOrKey) {
  const v = String(urlOrKey || '').trim();
  if (!v) return '_direct';
  if (/^https?:\/\//i.test(v)) return stateKey(v);
  const h = v.toLowerCase();
  const m = DEFAULTS.find(d => h === d.host || h.endsWith('.' + d.host));
  return m ? m.host : h;
}
function _hostState(urlOrKey) { return (state._hosts || {})[hostKeyOf(urlOrKey)]; }

// 取当前生效策略：档位决定 sleep（自适应退避的核心）
function forUrl(url) {
  const m = matchHost(url);
  const base = m ? { sleep: m.sleep, breakerThreshold: m.breakerThreshold, breakerCooldownMs: m.breakerCooldownMs, backoffLevels: m.backoffLevels } : { ...FALLBACK };
  const key = stateKey(url);
  const st = state._hosts[key] || { level: 0, failures: 0, breakerUntil: 0 };
  const level = Math.min(st.level || 0, (base.backoffLevels || FALLBACK.backoffLevels).length - 1);
  return { key, ...base, sleep: (base.backoffLevels || FALLBACK.backoffLevels)[level], level, failures: st.failures || 0, breakerUntil: st.breakerUntil || 0 };
}

function isBreakered(url) {
  const st = _hostState(url);
  return !!(st && ((st.breakerUntil && Date.now() < st.breakerUntil) || (st.dayCoolUntil && Date.now() < st.dayCoolUntil)));
}
// 1.5 剩余时间取 max(breakerUntil, dayCoolUntil)：全日冷却时不再显示 0 分钟
function breakerRemainMs(url) {
  const st = _hostState(url);
  if (!st) return 0;
  return Math.max(0, Math.max(st.breakerUntil || 0, st.dayCoolUntil || 0) - Date.now());
}

// R1 风控调度：检查侧错峰时刻持久化（并入 site-state.json，重启不清零）——
// 防止「重启 → 全量轮立即对同站连查」绕过错峰闸。key=hostname，与 main.js 检查闸同粒度
function siteCheckAt(host) {
  return (state._checkAt || {})[host] || 0;
}
function setSiteCheckAt(host, at) {
  if (!host) return;
  if (!state._checkAt) state._checkAt = {};
  state._checkAt[host] = at;
  save();
}

// ===== R3 平台风险分级（立项 §3.1 静态表）=====
// 依据：公开 feed 无账号风险（低）；匿名可读、风控以限流为主（中）；隐藏窗+登录态/cookie 必备、
// 封号成本最高（高）。RSS/weread 按 kind 判低（feed host 千差万别无法枚举）；未知 host 归中（保守默认）。
// dailyBudget=每日检查访问预算（0=不限）；回溯每次按 2 倍权重计数（§3.3-③：回溯一次翻页=多次访问）
const RISK_TIERS = [
  { host: 'weread.qq.com', tier: 'low', dailyBudget: 0 },
  { host: 'bilibili.com', tier: 'mid', dailyBudget: 300 },
  { host: 'weibo.com', tier: 'mid', dailyBudget: 300 },
  { host: 'reddit.com', tier: 'mid', dailyBudget: 300 },
  { host: 'redd.it', tier: 'mid', dailyBudget: 300 },
  { host: 'pinterest.com', tier: 'mid', dailyBudget: 300 },
  { host: 'tumblr.com', tier: 'mid', dailyBudget: 300 },
  { host: 'lofter.com', tier: 'mid', dailyBudget: 300 },
  { host: 'xiaohongshu.com', tier: 'high', dailyBudget: 100 },
  { host: 'xhslink.com', tier: 'high', dailyBudget: 100 },
  { host: 'kuaishou.com', tier: 'high', dailyBudget: 100 },
  { host: 'zhihu.com', tier: 'high', dailyBudget: 100 },
  { host: 'x.com', tier: 'high', dailyBudget: 100 },
  { host: 'twitter.com', tier: 'high', dailyBudget: 100 },
  { host: 'instagram.com', tier: 'high', dailyBudget: 100 },
  { host: 'pixiv.net', tier: 'high', dailyBudget: 100 },
];
function riskTierOf(url, kind) {
  if (kind === 'rss' || kind === 'weread') return { tier: 'low', dailyBudget: 0 };
  const h = hostOf(url);
  const m = h && RISK_TIERS.find(d => h === d.host || h.endsWith('.' + d.host));
  return m ? { tier: m.tier, dailyBudget: m.dailyBudget } : { tier: 'mid', dailyBudget: 300 };
}

// ===== R3 每日预算 + R4 观测计数（state._daily，随 site-state 持久化，跨日自动滚动）=====
function _today() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function _daily() {
  if (!state._daily || state._daily.day !== _today()) state._daily = { day: _today(), hosts: {} };
  return state._daily;
}
function _dayHost(url) {
  const d = _daily();
  const key = stateKey(url);
  if (!d.hosts[key]) d.hosts[key] = { checks: 0, backfillChecks: 0, trips: 0, fails: {} };
  return d.hosts[key];
}
// 每次实际发起检查/回溯访问时计数；backfill=true 按双倍权重（回溯翻页一次≈普通检查两次访问）
function recordCheck(url, { backfill } = {}) {
  const h = _dayHost(url);
  if (backfill) h.backfillChecks += 2; else h.checks += 1;
  save();
}
function recordFailType(url, failType) {
  const h = _dayHost(url);
  const k = ['rateLimit', 'forbidden', 'auth'].includes(failType) ? failType : 'other';
  h.fails[k] = (h.fails[k] || 0) + 1;
  save();
}
// 预算判定：预算 0=不限；回溯消耗计入同一预算（权重已在 recordCheck 体现）
function budgetExceeded(url, kind) {
  const { dailyBudget } = riskTierOf(url, kind);
  if (!dailyBudget) return false;
  const h = _daily().hosts[stateKey(url)];
  const used = h ? (h.checks + h.backfillChecks) : 0;
  return used >= dailyBudget;
}
function budgetUsed(url, kind) {
  const { tier, dailyBudget } = riskTierOf(url, kind);
  const h = _daily().hosts[stateKey(url)];
  return { tier, budget: dailyBudget, used: h ? (h.checks + h.backfillChecks) : 0 };
}

// ===== R2 手动覆盖审计日志（本地留痕，不遥测；进「账号风险」面板可查）=====
function auditLog(entry) {
  if (!state._audit) state._audit = [];
  state._audit.push({ t: Date.now(), ...entry });
  state._audit = state._audit.slice(-200);   // 环形上限防膨胀
  save();
}
function getAudit(n = 50) { return (state._audit || []).slice(-n); }

// ===== R4 全日冷却（降级阶梯最高级：熔断 ≥3 次/日 → host 全日冷却）=====
function _nextMidnight() { const d = new Date(); d.setHours(24, 0, 0, 0); return d.getTime(); }
function isDayCooled(url) {
  const st = _hostState(url);
  return !!(st && st.dayCoolUntil && Date.now() < st.dayCoolUntil);
}
function dayCoolUntilOf(urlOrKey) {
  const st = _hostState(urlOrKey);
  return (st && st.dayCoolUntil) || 0;
}
// 用户确认解除（次日到期自动解除，无需手动）；接受 URL 或裸 host key（1.5 契约）
function clearDayCool(urlOrKey) {
  const st = _hostState(urlOrKey);
  if (st && st.dayCoolUntil) { st.dayCoolUntil = 0; save(); return true; }
  return false;
}
// 1.5 观察档恢复后端事务：仍全日冷却且未 force → 拒绝并给恢复时间；
// force（用户二次确认）→ 同时解除全日冷却并审计。订阅侧 observe 清理由调用方
// 在 ok 后执行 subs.approveObserve（或 expireObserve 到期自动清）。
function approveRecovery(urlOrKey, { force } = {}) {
  const key = hostKeyOf(urlOrKey);
  const remainMs = breakerRemainMs(key);
  const dayCooled = isDayCooled(key);
  if (dayCooled && !force) {
    return { ok: false, reason: '仍处于全日冷却，批准观察档不会恢复入库', key, remainMs, recoverAt: dayCoolUntilOf(key), needsConfirm: true };
  }
  let clearedDayCool = false;
  if (dayCooled && force) clearedDayCool = clearDayCool(key);
  auditLog({ action: 'approveRecovery', key, force: !!force, clearedDayCool });
  return { ok: true, key, clearedDayCool, remainMs: breakerRemainMs(key) };
}
// 1.5 检查失败喂策略层：风控类（限流/拒绝）计熔断，登录失效等非风控豁免
function reportCheckFailure(url, failType) {
  const k = ['rateLimit', 'forbidden', 'auth'].includes(failType) ? failType : 'other';
  recordFailType(url, k);
  if (k === 'auth' || k === 'other') return { fed: false, failType: k, reason: '非风控失败不计熔断' };
  const st = reportFailure(url, k === 'rateLimit');
  return { fed: true, failType: k, breakered: isBreakered(url), dayCooled: isDayCooled(url), level: st.level };
}
// R4 账号风险摘要（巡检页待处置区）：各平台今日预算/冷却/全日冷却/降级档位
function accountSummary(kindOf) {
  const d = _daily();
  const out = [];
  for (const key of Object.keys(d.hosts)) {
    const h = d.hosts[key];
    const m = RISK_TIERS.find(x => key === x.host || key.endsWith('.' + x.host));
    const tier = m ? m.tier : (key === '_direct' ? 'low' : 'mid');
    const budget = m ? m.dailyBudget : 300;
    const st = state._hosts[key] || {};
    out.push({
      key, tier, budget,
      used: h.checks + h.backfillChecks,
      breaker: !!(st.breakerUntil && Date.now() < st.breakerUntil),
      breakerRemainMin: Math.ceil(breakerRemainMs(key) / 60000),
      dayCool: !!(st.dayCoolUntil && Date.now() < st.dayCoolUntil),
      trips: h.trips || 0,
      level: st.level || 0,
      fails: h.fails || {},
    });
  }
  return out;
}

let _successStreak = {};
// 失败：failures++；连续超阈值 → 熔断 + 档位升级
function reportFailure(url, isRateLimit) {
  const key = stateKey(url);
  const m = matchHost(url);
  // validRule 只校验已存在的字段，远程规则可整体省略这三项——
  // 缺失时必须回落 FALLBACK，否则 Date.now()+undefined=NaN → isBreakered 恒 false，熔断静默失效；
  // backoffLevels 缺失更会在档位升级时直接 TypeError
  const threshold = (m && m.breakerThreshold !== undefined) ? m.breakerThreshold : FALLBACK.breakerThreshold;
  const cooldown = (m && m.breakerCooldownMs !== undefined) ? m.breakerCooldownMs : FALLBACK.breakerCooldownMs;
  const levels = (m && m.backoffLevels) ? m.backoffLevels : FALLBACK.backoffLevels;
  const st = state._hosts[key] || (state._hosts[key] = { level: 0, failures: 0, breakerUntil: 0 });
  st.failures = (st.failures || 0) + 1;
  _successStreak[key] = 0;   // P3：失败必须打断成功连击——旧实现连击不清零，成功成功失败成功即降档，退避被虚假连击提前解除
  if (isRateLimit) st.level = Math.min((st.level || 0) + 1, levels.length - 1);
  if (st.failures >= threshold) {
    st.breakerUntil = Date.now() + cooldown;
    st.failures = 0;
    // R4 降级阶梯：熔断触发计数（当日口径），≥3 次/日 → host 全日冷却（次日自动解除，或用户确认解除）
    const dh = _dayHost(url);
    dh.trips = (dh.trips || 0) + 1;
    if (dh.trips >= 3 && !(st.dayCoolUntil && Date.now() < st.dayCoolUntil)) {   // 1.5 当前不在冷却期才触发（旧值过期后可再触发）
      st.dayCoolUntil = _nextMidnight();
    }
  }
  save();
  return st;
}

// 成功：failures 清零；连续成功缓降档位（_successStreak 声明在 reportFailure 之前，失败清零用）
function reportSuccess(url) {
  const key = stateKey(url);
  const st = state._hosts[key];
  if (st) {
    st.failures = 0;
    _successStreak[key] = (_successStreak[key] || 0) + 1;
    if (_successStreak[key] >= 3 && (st.level || 0) > 0) {
      st.level--;
      _successStreak[key] = 0;
    }
    save();
  }
}

// ===== 远程热更（风控策略变化的「数据层」防线）=====
// 规则来源优先级：远程 rules.json > 持久化的上次远程规则 > 内置 DEFAULTS
// 规则文件格式：{ "version": "2026-10-05", "rules": [ { "host": "bilibili.com", "sleep": 5, ... } ] }

function remoteFile() {
  return statePath ? path.join(path.dirname(statePath), 'remote-rules.json') : null;
}

// 规则结构校验：host 必填且形如域名；数值参数限界（防远程脏数据搞炸策略层）；
// 字段白名单（未知字段不透传）；sleep 下限 1s（防规则服务器被劫持后关闭限速硬撞风控）
const RULE_FIELDS = ['host', 'sleep', 'backoffLevels', 'breakerThreshold', 'breakerCooldownMs', 'note'];
function validRule(r) {
  if (!r || typeof r.host !== 'string' || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(r.host)) return false;
  if (typeof r.sleep !== 'number' || r.sleep < 1 || r.sleep > 600) return false;
  // 3.3 安全地板：退避/冷却不得为 0（远程规则不得关闭风控防线）
  if (r.backoffLevels !== undefined &&
      (!Array.isArray(r.backoffLevels) || !r.backoffLevels.length ||
       !r.backoffLevels.every(n => typeof n === 'number' && n >= 1 && n <= 3600))) return false;
  if (r.breakerThreshold !== undefined && (typeof r.breakerThreshold !== 'number' || r.breakerThreshold < 1 || r.breakerThreshold > 100)) return false;
  if (r.breakerCooldownMs !== undefined && (typeof r.breakerCooldownMs !== 'number' || r.breakerCooldownMs < 60 * 1000 || r.breakerCooldownMs > 24 * 3600 * 1000)) return false;
  if (r.note !== undefined && typeof r.note !== 'string') return false;
  return true;
}

function compareRulesVersion(a, b) {
  const sa = String(a == null ? '' : a), sb = String(b == null ? '' : b);
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}
// 应用远程规则并持久化（meta.persist=false 时不落盘，供测试）
// 3.3：meta 带 version/issuedAt/expiresAt/sig 时做版本单调+过期校验，
// 持久化原始签名对象 {version,rules,sig,issuedAt,expiresAt} 供重启验签恢复；
// 无 sig 的规则只内存应用、不落盘（落盘的无签名缓存重启必被拒，写了也白写）。
function applyRemoteRules(rules, meta = {}) {
  if (!Array.isArray(rules)) return { applied: 0, total: 0, error: 'rules 必须是数组' };
  if (meta.expiresAt && Date.now() > Number(meta.expiresAt)) return { applied: 0, total: rules.length, error: '规则已过期，拒绝应用' };
  if (meta.version && state._rulesVersion && compareRulesVersion(meta.version, state._rulesVersion) < 0) {
    return { applied: 0, total: rules.length, error: '规则版本回退（' + meta.version + ' < ' + state._rulesVersion + '），拒绝应用' };
  }
  const valid = rules.filter(validRule);
  for (const raw of valid) {
    // 字段白名单：未知字段不进策略层（
    const r = {};
    for (const k of RULE_FIELDS) if (raw[k] !== undefined) r[k] = raw[k];
    // forUrl 的 sleep 取自 backoffLevels[level]：远程只给 sleep 时，把它写进退避序列 0 档（其余档位沿用现有），否则改动不生效
    if (typeof r.sleep === 'number' && !Array.isArray(r.backoffLevels)) {
      const existing = DEFAULTS.find(d => d.host === r.host);
      const levels = (existing && existing.backoffLevels) || FALLBACK.backoffLevels;
      r.backoffLevels = [r.sleep, ...levels.slice(1)];
    }
    const i = DEFAULTS.findIndex(d => d.host === r.host);
    if (i >= 0) DEFAULTS[i] = { ...DEFAULTS[i], ...r, _src: 'remote' };
    else DEFAULTS.push({ note: '', ...r, _src: 'remote' });
  }
  if (meta.version && valid.length) { state._rulesVersion = meta.version; save(); }
  if (meta.persist !== false && valid.length && remoteFile() && meta.sig) {
    try {
      atomicWrite(remoteFile(), JSON.stringify({
        version: meta.version || null, rules: valid, sig: meta.sig,
        issuedAt: meta.issuedAt || null, expiresAt: meta.expiresAt || null, appliedAt: Date.now(),
      }, null, 2));
    } catch (e) { console.error('[strategy] remote rules persist fail:', e.message); }
  }
  return { applied: valid.length, total: rules.length };
}

// 启动时恢复上次应用的远程规则（远程服务不可达也不丢策略）
// R1.5：本地缓存同样验签——缓存文件在 userData，可被本机恶意软件/误编辑改动
function loadPersistedRemote() {
  const f = remoteFile();
  if (!f) return;
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf-8'));
    const v = verifyRulesSig(j, _rulesPubkeyOverride || undefined);
    if (!v.ok) { console.warn('[strategy] 本地远程规则缓存验签失败，忽略缓存（用内置策略兜底）:', v.reason); return; }
    if (j.expiresAt && Date.now() > Number(j.expiresAt)) { console.warn('[strategy] 本地远程规则缓存已过期，忽略（用内置策略兜底）'); return; }
    if (Array.isArray(j.rules)) applyRemoteRules(j.rules, { version: j.version, issuedAt: j.issuedAt, expiresAt: j.expiresAt, sig: j.sig, persist: false });
  } catch (e) { console.warn('[strategy] 远程规则本地缓存读取失败（忽略，用内置策略兜底）:', e.message); }   // #46⑥
}

// 拉取远程规则（Node https 直连规则服务器，非 B 站域名，无 TLS 指纹问题）
function fetchRemoteRules(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { req.destroy(new Error('timeout')); }, timeoutMs);
    let req;
    try {
      req = https.get(url, { headers: { 'User-Agent': 'Keepsake/0.1 (+rules)' } }, res => {
        clearTimeout(timer);
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
        let d = '';
        // P3 响应上限：规则文件是小 JSON，2MB 封顶防被劫持源灌爆内存
        res.on('data', c => { d += c; if (d.length > 2 * 1024 * 1024) { try { req.destroy(); } catch (e) {} reject(new Error('规则文件过大（>2MB），已拒绝')); } });
        res.on('end', () => {
          try {
            const j = JSON.parse(d);
            const v = verifyRulesSig(j);   // R1.5：签名坏/无 sig = 整体拒收，绝不把可疑参数放进策略层
            if (!v.ok) return reject(new Error('规则文件验签失败，已拒绝应用: ' + v.reason));
            if (j.expiresAt && Date.now() > Number(j.expiresAt)) return reject(new Error('规则文件已过期，已拒绝应用'));
            if (!Array.isArray(j.rules)) return reject(new Error('rules 字段缺失'));
            resolve(j);
          } catch (e) { reject(new Error('bad json')); }
        });
      });
      req.on('error', e => { clearTimeout(timer); reject(e); });
    } catch (e) { clearTimeout(timer); reject(e); }
  });
}

function snapshot() { return { defaults: DEFAULTS, learned: state._hosts }; }

// ===== R1.5 远程规则验签（Ed25519）：rules.json 顶层可选 sig 字段 =====
// 签名对象 v2 = { version, rules, issuedAt, expiresAt }（bug hunt P3：旧
// 签名只覆盖 version+rules，issuedAt/expiresAt 未入签——拿到旧签名规则
// 的人可任意延长 expiresAt 让过期规则永生）。迁移口径：带日期字段的文
// 件必须 v2 签名覆盖日期才认；无日期字段的存量文件仍认旧签名（无日期
// 可篡改），但签名工具重签时自动补 issuedAt/expiresAt 切 v2。
// 无 sig → 拒绝（2026-12-02 收紧：签名版已在线上 rules.json 生效，老用户本地缓存的无 sig 旧规则
//          会验签失败自动回落内置策略，下次拉取即更新为签名版，无断供风险）。
// 有 sig 但验签失败 → 整体拒绝：规则源被劫持/挂马时改 sleep/breaker 参数就是改请求行为，
//          必须挡在 applyRemoteRules 之前。
const RULES_PUBKEY_SPKI_DER_HEX = '302a300506032b65700321004e69b18a8ea96ef5fe577d407fde9c1363db4d24b34c62852d514600eeb365ff';
let _rulesPubkey = null;
function rulesPubkey() {
  if (!_rulesPubkey) _rulesPubkey = crypto.createPublicKey({ key: Buffer.from(RULES_PUBKEY_SPKI_DER_HEX, 'hex'), format: 'der', type: 'spki' });
  return _rulesPubkey;
}
const RULES_MAX_VALIDITY_MS = 366 * 24 * 3600 * 1000;   // 有效期跨度封顶（误签超长不永生）
function rulesSigPayload(j) {
  return Buffer.from(JSON.stringify({
    version: j.version, rules: j.rules,
    issuedAt: j.issuedAt != null ? j.issuedAt : null,
    expiresAt: j.expiresAt != null ? j.expiresAt : null,
  }), 'utf8');
}
function verifyRulesSig(j, pubDerHex) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, reason: '规则文件不是对象' };
  if (j.sig === undefined) return { ok: false, reason: '规则文件未签名（签名版已上线，无 sig 一律拒绝）' };
  if (typeof j.sig !== 'string' || !j.sig.length) return { ok: false, reason: 'sig 字段非法' };
  const hasDates = j.issuedAt != null || j.expiresAt != null;
  if (hasDates) {
    // 日期必须成对、合法、跨度封顶、签发不超前（时钟偏移容忍 7 天）
    const issued = Number(j.issuedAt), expires = Number(j.expiresAt);
    if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued
      || expires - issued > RULES_MAX_VALIDITY_MS || issued > Date.now() + 7 * 24 * 3600 * 1000) {
      return { ok: false, reason: '规则 issuedAt/expiresAt 不合法（须成对、跨度≤366天），已拒绝' };
    }
  }
  try {
    const pub = pubDerHex
      ? crypto.createPublicKey({ key: Buffer.from(pubDerHex, 'hex'), format: 'der', type: 'spki' })
      : rulesPubkey();
    const sig = Buffer.from(j.sig, 'base64');
    if (crypto.verify(null, rulesSigPayload(j), pub, sig)) return { ok: true };
    // 存量兼容：无日期字段才认旧签名对象；带日期而 v2 验不过 = 日期未入签/被篡改，拒
    if (!hasDates) {
      const legacy = Buffer.from(JSON.stringify({ version: j.version, rules: j.rules }), 'utf8');
      if (crypto.verify(null, legacy, pub, sig)) return { ok: true, legacy: true };
    }
    return { ok: false, reason: hasDates
      ? 'Ed25519 验签失败：有效期未被签名覆盖或被篡改（须用新版签名工具重签）'
      : 'Ed25519 验签失败：规则文件被篡改或签名不匹配' };
  } catch (e) {
    return { ok: false, reason: '验签异常: ' + e.message };
  }
}

module.exports = { configure, forUrl, isBreakered, breakerRemainMs, reportFailure, reportSuccess, applyRemoteRules, loadPersistedRemote, fetchRemoteRules, snapshot, verifyRulesSig, rulesSigPayload, RULES_MAX_VALIDITY_MS, siteCheckAt, setSiteCheckAt, riskTierOf, recordCheck, recordFailType, budgetExceeded, budgetUsed, auditLog, getAudit, isDayCooled, clearDayCool, accountSummary, hostKeyOf, dayCoolUntilOf, approveRecovery, reportCheckFailure, save, onSaveError, lastSaveError, compareRulesVersion };
