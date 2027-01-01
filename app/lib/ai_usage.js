'use strict';
// V08-06：AI 调用与用量账本（「成本/调用次数可见」）。
// 独立 JSON（userData/ai-usage.json），只记统计元数据（任务名/模型/耗时/token/成败/错误摘要），
// 绝不记录提示词、用户文本或 API Key。接口不回 usage 时按字符数粗估（≈4 字符/token）并在记录上标 est。
// 独立读写（不走 jsonfile 的 degraded 只读保护）：用量是派生统计，坏文件直接当空账本重新计数，
// 绝不因统计文件损坏而让后续调用记账永久失败。
const fs = require('fs');

const MAX_RECENT = 50;
const MAX_DAYS = 90;

let _file = '';
let _now = () => Date.now();
let _data = null;

function empty() {
  return { v: 1, totals: { calls: 0, ok: 0, fail: 0, promptTokens: 0, completionTokens: 0 }, days: {}, recent: [] };
}
function num(n) { n = Number(n); return Number.isFinite(n) && n > 0 ? Math.round(n) : 0; }
function dayKey(ts) {
  const d = new Date(Number(ts) || 0);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function normCounts(o) {
  const x = (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
  return { calls: num(x.calls), ok: num(x.ok), fail: num(x.fail), promptTokens: num(x.promptTokens), completionTokens: num(x.completionTokens) };
}
function norm(raw) {
  const out = empty();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  out.totals = normCounts(raw.totals);
  if (raw.days && typeof raw.days === 'object' && !Array.isArray(raw.days)) {
    for (const k of Object.keys(raw.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue;
      out.days[k] = normCounts(raw.days[k]);
    }
  }
  const keys = Object.keys(out.days).sort();
  if (keys.length > MAX_DAYS) for (const k of keys.slice(0, keys.length - MAX_DAYS)) delete out.days[k];
  if (Array.isArray(raw.recent)) {
    for (const r of raw.recent) {
      if (!r || typeof r !== 'object') continue;
      out.recent.push({
        at: num(r.at),
        task: String(r.task || '').slice(0, 40),
        ok: !!r.ok,
        model: String(r.model || '').slice(0, 80),
        promptTokens: num(r.promptTokens),
        completionTokens: num(r.completionTokens),
        ms: num(r.ms),
        est: !!r.est,
        error: String(r.error || '').slice(0, 200),
      });
      if (out.recent.length >= MAX_RECENT) break;
    }
  }
  return out;
}

function configure(inj) {
  inj = inj || {};
  _file = inj.file ? String(inj.file) : '';
  _now = typeof inj.now === 'function' ? inj.now : () => Date.now();
  _data = null;
  load();
}

function load() {
  if (_data) return _data;
  if (!_file) { _data = empty(); return _data; }
  let raw = null;
  try {
    const txt = fs.readFileSync(_file, 'utf-8');
    raw = JSON.parse(txt.replace(/^\uFEFF/, ''));
  } catch (e) { raw = null; }
  _data = norm(raw);
  return _data;
}

function save() {
  if (!_file) return { ok: false, reason: '未配置用量账本文件' };
  const tmp = _file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  try {
    fs.writeFileSync(tmp, JSON.stringify(_data));
    fs.renameSync(tmp, _file);
    return { ok: true };
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    return { ok: false, reason: String((e && e.message) || e) };
  }
}

function estimateTokens(text) {
  return Math.max(0, Math.ceil(String(text == null ? '' : text).length / 4));
}
// 单价（元 / 百万 tokens）；未配单价（均为 0）时成本为 0，由调用方按 priced 决定是否展示 ¥
function estimateCost(tokens, priceIn, priceOut) {
  const pi = Math.max(0, Number(priceIn) || 0);
  const po = Math.max(0, Number(priceOut) || 0);
  const t = tokens || {};
  return (num(t.promptTokens) * pi + num(t.completionTokens) * po) / 1e6;
}

function record(info) {
  const d = load();
  const inf = info && typeof info === 'object' ? info : {};
  const at = num(inf.at) || _now();
  const ok = inf.ok !== false;
  const promptTokens = num(inf.promptTokens);
  const completionTokens = num(inf.completionTokens);
  const rec = {
    at, task: String(inf.task || '').slice(0, 40), ok,
    model: String(inf.model || '').slice(0, 80),
    promptTokens, completionTokens, ms: num(inf.ms), est: !!inf.est,
    error: ok ? '' : String(inf.error || '').slice(0, 200),
  };
  d.totals.calls++; ok ? d.totals.ok++ : d.totals.fail++;
  d.totals.promptTokens += promptTokens;
  d.totals.completionTokens += completionTokens;
  const dk = dayKey(at);
  const day = d.days[dk] || (d.days[dk] = normCounts(null));
  day.calls++; ok ? day.ok++ : day.fail++;
  day.promptTokens += promptTokens;
  day.completionTokens += completionTokens;
  d.recent.unshift(rec);
  if (d.recent.length > MAX_RECENT) d.recent.length = MAX_RECENT;
  const keys = Object.keys(d.days).sort();
  if (keys.length > MAX_DAYS) for (const k of keys.slice(0, keys.length - MAX_DAYS)) delete d.days[k];
  save();
  return rec;
}

function summary(opts) {
  const o = opts || {};
  const d = load();
  const ts = o.now == null ? _now() : Number(o.now);
  const priceIn = Math.max(0, Number(o.priceIn) || 0);
  const priceOut = Math.max(0, Number(o.priceOut) || 0);
  const priced = priceIn > 0 || priceOut > 0;
  const today = normCounts(d.days[dayKey(ts)]);
  return {
    ok: true,
    totals: { ...d.totals, cost: estimateCost(d.totals, priceIn, priceOut) },
    today: { ...today, cost: estimateCost(today, priceIn, priceOut) },
    recent: d.recent.slice(0, 20).map(x => ({ ...x })),
    priced, priceIn, priceOut,
  };
}

function reset() {
  _data = empty();
  if (_file) {
    const r = save();
    if (r && r.ok === false) return { ok: false, reason: r.reason };
  }
  return { ok: true };
}

module.exports = { configure, load, record, summary, reset, estimateCost, estimateTokens, dayKey, empty, norm, MAX_RECENT };
