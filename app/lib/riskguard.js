// V07-08 风控执行器（W9）：夜间静默 + 小时上限 + 验证码停手 + 阶梯冷却 30min–24h。
// 定位：strategy.js 熔断（5min 瞬态、按 host）之上的**风控层**——对 captcha/403 这类
// 「撞风控」信号升级冷却，防止连坐触发账号风险预算超标。状态落 userData/risk-state.json
// （派生数据，可随时删除重建）。铁律：gate 只拦「检查」，绝不拦下载队列；resume 手动恢复
// 只清全局停手，不动站点自身冷却（避免用户误以为站点风控也解除）。
// 纯函数（inNightQuiet）与状态机（gate/noteRiskEvent）分离，全部可单测；时钟一律注入。
'use strict';
const fs = require('fs');
const path = require('path');
const { atomicWrite } = require('./jsonfile');

const LADDER_MS = [30 * 60000, 2 * 3600000, 8 * 3600000, 24 * 3600000];   // 阶梯：30min→2h→8h→24h
const NIGHT_DEFAULT = { from: '23:00', to: '07:00' };
const HOUR_BUCKETS_KEEP = 48;   // 状态文件最多留 48 个小时桶（2 天），防无限膨胀

let _ctx = { stateFile: null, log: null, hourlyCap: 0, night: NIGHT_DEFAULT, onSaveError: null };
let _state = null;

function _emptyState() { return { v: 1, _sites: {}, _hours: {}, stop: { level: 0, until: 0, lastAt: 0 } }; }
function state() { if (!_state) _load(); return _state; }
function _clampLevel(v) { const n = Math.floor(Number(v) || 0); return Math.min(Math.max(n, 0), LADDER_MS.length); }
function _numOr0(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function _load() {
  _state = _emptyState();
  const f = _ctx.stateFile;
  if (!f) return;
  try {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (d && typeof d === 'object') {
      if (d._sites && typeof d._sites === 'object') {
        for (const k of Object.keys(d._sites)) {   // 消毒：手编/损坏 JSON 不得造出超档位/千年停手/NaN 比较异常
          const s = d._sites[k] || {};
          _state._sites[k] = { level: _clampLevel(s.level), coolUntil: _numOr0(s.coolUntil), lastAt: _numOr0(s.lastAt), kind: String(s.kind || '') };
        }
      }
      if (d._hours && typeof d._hours === 'object') {
        for (const k of Object.keys(d._hours)) { const n = Number(d._hours[k]); if (Number.isFinite(n) && n > 0) _state._hours[k] = Math.floor(n); }
      }
      const sp = (d.stop && typeof d.stop === 'object') ? d.stop : {};
      _state.stop = { level: _clampLevel(sp.level), until: _numOr0(sp.until), lastAt: _numOr0(sp.lastAt) };
    }
  } catch (e) {
    if (e.code !== 'ENOENT' && _ctx.onSaveError) { try { _ctx.onSaveError({ ok: false, reason: '风控状态读取失败: ' + e.message }); } catch (e2) {} }
  }
}
function _save() {
  const f = _ctx.stateFile;
  if (!f) return;
  try { atomicWrite(f, JSON.stringify(_state)); } catch (e) {
    if (_ctx.onSaveError) { try { _ctx.onSaveError({ ok: false, reason: '风控状态保存失败: ' + e.message }); } catch (e2) {} }
  }
}
function configure(next = {}) {
  if (next.stateFile !== undefined) {
    if (_ctx.stateFile !== next.stateFile) _state = null;   // 仅 stateFile 实际变化才重读——检查循环每 sub 都 configure 刷活值，无条件重置会把内存态反复打回磁盘重读
    _ctx.stateFile = next.stateFile;
  }
  if (next.log !== undefined) _ctx.log = next.log;
  if (next.hourlyCap !== undefined) _ctx.hourlyCap = Math.max(0, Number(next.hourlyCap) || 0);   // 0=不限
  if (next.night !== undefined) _ctx.night = next.night || null;   // null=禁用夜间静默
  if (next.onSaveError !== undefined) _ctx.onSaveError = typeof next.onSaveError === 'function' ? next.onSaveError : null;
}

// ---- 纯函数：夜间静默窗口（左闭右开 [from, to)，跨零点支持）----
// 与 notify.inQuietHours 同口径：无效配置/相等=禁用（绝不能把检查全静默掉）。
function _hm(d) { return d.getHours() * 60 + d.getMinutes(); }
function inNightQuiet(now, cfg) {
  const c = cfg !== undefined ? cfg : _ctx.night;
  const from = String((c && c.from) || ''), to = String((c && c.to) || '');
  if (!_HM_RE.test(from) || !_HM_RE.test(to)) return false;
  const [fh, fm] = from.split(':').map(Number); const [th, tm] = to.split(':').map(Number);
  if (fh > 23 || fm > 59 || th > 23 || tm > 59) return false;   // 无效=禁用（validateCfg 只护面板路径，手编 settings 由此兜底，防误入跨零点分支变全天静默）
  const f = fh * 60 + fm, t = th * 60 + tm, n = _hm(now);
  if (f === t) return false;
  return f < t ? (n >= f && n < t) : (n >= f || n < t);
}

function _siteKey(url) {
  try { return new URL(String(url)).host || String(url); } catch (e) { return String(url || ''); }
}
function _hourKey(now) {
  const d = now, p = x => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '-' + p(d.getHours());
}

// ---- 事件记账 ----
// kind: 'captcha'（全局停手 + 站点阶梯）| 'forbidden'（仅站点阶梯）| 其他忽略
function noteRiskEvent(url, kind, now) {
  const n = now instanceof Date ? now : new Date(now || Date.now());
  const st = state();
  const key = _siteKey(url);
  if (key) {
    const s = st._sites[key] || { level: 0, coolUntil: 0, lastAt: 0 };
    const level = Math.min(s.level + 1, LADDER_MS.length);   // 封顶 24h 档
    const coolMs = LADDER_MS[Math.min(level - 1, LADDER_MS.length - 1)];
    st._sites[key] = { level, coolUntil: n.getTime() + coolMs, lastAt: n.getTime(), kind: String(kind || '') };
  }
  if (kind === 'captcha') {
    const sp = st.stop;
    const level = Math.min((Number(sp.level) || 0) + 1, LADDER_MS.length);
    sp.level = level; sp.until = n.getTime() + LADDER_MS[Math.min(level - 1, LADDER_MS.length - 1)]; sp.lastAt = n.getTime();
  }
  _save();
  if (_ctx.log) _ctx.log.warn('risk', '风控事件 ' + kind + ' ' + key + (kind === 'captcha' ? '（全局停手 ' + Math.round(LADDER_MS[Math.min(st.stop.level, LADDER_MS.length) - 1] / 60000) + 'min）' : '（站点冷却）'));
}

// ---- 小时桶 ----
function hourTick(now) {
  const n = now instanceof Date ? now : new Date(now || Date.now());
  const st = state();
  const k = _hourKey(n);
  st._hours[k] = (Number(st._hours[k]) || 0) + 1;
  // 旧桶清理：只留最近 HOUR_BUCKETS_KEEP 个（键名排序=时间序）
  const keys = Object.keys(st._hours).sort();
  while (keys.length > HOUR_BUCKETS_KEEP) { delete st._hours[keys.shift()]; }
  _save();
  return st._hours[k];
}
function hourCount(now) {
  const st = state();
  return Number(st._hours[_hourKey(now instanceof Date ? now : new Date(now || Date.now()))]) || 0;
}

// ---- 手动恢复：清全局停手（不动站点冷却）----
function resume() {
  const st = state();
  st.stop = { level: 0, until: 0, lastAt: st.stop.lastAt || 0 };
  _save();
}

// ---- 闸门：优先级 停手 > 夜间 > 小时上限 > 站点冷却 ----
// 返回 { allowed: true } 或 { allowed: false, reason }。只拦检查，不拦下载。
// opts.bypassNight：手动单查（用户点 ⟳）绕过夜间静默，但停手/小时上限/站点冷却照拦。
function gate(url, now, opts = {}) {
  const n = now instanceof Date ? now : new Date(now || Date.now());
  const st = state();
  const t = n.getTime();
  if (st.stop.until > t) return { allowed: false, reason: '验证码停手中（检测到人机验证，全站暂停检查 ' + Math.ceil((st.stop.until - t) / 60000) + ' 分钟；可在设置手动恢复）' };
  if (!opts.bypassNight && inNightQuiet(n)) return { allowed: false, reason: '夜间静默（' + ((_ctx.night && _ctx.night.from) || '23:00') + '–' + ((_ctx.night && _ctx.night.to) || '07:00') + '）暂停检查' };
  if (_ctx.hourlyCap > 0 && hourCount(n) >= _ctx.hourlyCap) return { allowed: false, reason: '已达小时检查上限（' + _ctx.hourlyCap + '/h），本小时暂停' };
  const s = st._sites[_siteKey(url)];
  if (s && s.coolUntil > t) return { allowed: false, reason: '站点风控冷却中（' + Math.ceil((s.coolUntil - t) / 60000) + ' 分钟后恢复；第 ' + s.level + ' 档）' };
  return { allowed: true };
}

// ---- 状态摘要（IPC/UI 用）----
function summary(now) {
  const n = now instanceof Date ? now : new Date(now || Date.now());
  const st = state();
  const t = n.getTime();
  return {
    stop: st.stop.until > t ? { until: st.stop.until, level: st.stop.level, remainMs: st.stop.until - t } : null,
    night: _ctx.night || null, hourlyCap: _ctx.hourlyCap, hourCount: hourCount(n),
    sites: Object.keys(st._sites).map(k => ({ host: k, ...st._sites[k], cooling: st._sites[k].coolUntil > t })),
  };
}

// ---- 设置面板配置校验（V07-08b 纯函数，单测与 IPC 同源）----
// 时间合法（H:MM/HH:MM）才入 patch（非法=保留旧值）；上限任意值归一为非负整数（0=不限）。
const _HM_RE = /^\d{1,2}:\d{2}$/;
function _normHM(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  if (!_HM_RE.test(s)) return null;
  const [h, m] = s.split(':').map(Number);
  if (h > 23 || m > 59) return null;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}
function validateCfg(body) {
  const b = (body && typeof body === 'object') ? body : {};
  const patch = {};
  const f = _normHM(b.rkNightFrom); if (f !== null) patch.rkNightFrom = f;
  const t = _normHM(b.rkNightTo); if (t !== null) patch.rkNightTo = t;
  if (b.rkHourCap !== undefined) patch.rkHourCap = Math.max(0, Math.floor(Number(b.rkHourCap) || 0));
  if (!Object.keys(patch).length) return { ok: false, reason: '没有可写入的风控配置键（rkNightFrom/rkNightTo/rkHourCap）' };
  return { ok: true, patch };
}

// 检查失败文案 → 风控信号分类（main.js 失败块与单测同源，防正则漂移）。
// 返回 'captcha' | 'forbidden' | ''（空串=普通失败，不记账）。
function classifyError(msg) {
  const s = String(msg || '');
  if (/captcha|验证码|challenge|滑动|slider/i.test(s)) return 'captcha';
  if (/403|forbidden/i.test(s)) return 'forbidden';
  return '';
}

// settings 键 → 活值刷入执行器（settings:setRiskCfg 保存后即时生效 + main.js 检查循环每轮
// 刷活值，两处共用本函数防口径漂移）。时间经 _normHM 归一（与 validateCfg 同源），非法回落默认。
function applySettingsCfg(s) {
  const o = (s && typeof s === 'object') ? s : {};
  const f = _normHM(o.rkNightFrom), t = _normHM(o.rkNightTo);
  configure({
    hourlyCap: Math.max(0, Number(o.rkHourCap) || 0),
    night: { from: f || '23:00', to: t || '07:00' },
  });
}

module.exports = { configure, inNightQuiet, noteRiskEvent, hourTick, hourCount, gate, resume, summary, validateCfg, classifyError, applySettingsCfg, LADDER_MS };
