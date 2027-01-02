// V08-03b 说话人分离（可选引擎：FunASR paraformer-zh + cam++ 插件）+ 说话人标注/改名数据模型。
// 数据文件：<mediaBase>.speakers.json = { v:1, engine, at, spks:['SPK0','SPK1'], names:{SPK0:'说话人1',...},
//   cues:[{start,end,spk}] }——cues 以时间锚定（字幕拆分/合并/重排后仍可按重叠对齐），names 存用户改名。
// 分离只在开关 settings.diarizeOn 打开且 python+funasr 可用时由转写完成回调触发；失败不影响转写产物。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const procreg = require('./procregistry');

const PLUGIN_NAME = 'asr_plugin_diarize.py';
const MAX_SPKS = 12;
const MAX_NAME_LEN = 30;
const MAX_TURNS = 20000;
const PROBE_TTL_MS = 30 * 1000;
let _probeCache = null;   // { key, at, ok, reason }

// 分离结果落点：媒体（或 .srt）同目录同名 <base>.speakers.json（与 .srt/.txt/.ai.md 并列）
function speakersPathFor(p) {
  const s = String(p || '');
  const base = /\.srt$/i.test(s) ? s.replace(/\.srt$/i, '') : s.replace(/\.[^./\\]+$/, '');
  return base + '.speakers.json';
}
// V10-03：插件脚本定位与引擎脚本同口径——用户目录（userData/asr-plugins）可覆盖，回退随包
// resources/asr_plugins；realpath 包含检查（指向目录外的符号链接/junction 候选拒收）+
// builtinOnly（「仅随包插件」开关）强制回退官方脚本。
function findPlugin(dirs = {}) {
  const eng = require('./asr_engines');
  const builtinOnly = !!(dirs && dirs.builtinOnly);
  const list = builtinOnly ? [dirs.bundledPluginsDir] : [dirs.userPluginsDir, dirs.bundledPluginsDir];
  for (const d of list.filter(Boolean)) {
    const r = eng.resolveInDir(String(d), PLUGIN_NAME);
    if (r.ok) return r.path;
  }
  return null;
}

function defaultSpkName(id) {
  const m = /^SPK(\d+)$/.exec(String(id || ''));
  const n = m ? Number(m[1]) : 0;
  return '说话人' + (n + 1);
}
// 说话人编号排序键：SPK<n> 按数字；空串（显式「未标注」）排最前；其他未知编号排最后
function spkRank(s) {
  const str = String(s == null ? '' : s);
  if (str === '') return -1;
  const m = /^SPK(\d+)$/.exec(str);
  return m ? Number(m[1]) : 100000;
}
function spkSort(a, b) {
  const ra = spkRank(a), rb = spkRank(b);
  return (ra - rb) || String(a).localeCompare(String(b));
}
function cleanName(s) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_NAME_LEN);
}

// 归一化任何来路的 speakers 数据（插件输出/用户保存/磁盘读回）；坏条目丢弃，不抛
function normalizeSpeakers(data) {
  const d = (data && typeof data === 'object') ? data : {};
  const spks = [];
  const addSpk = id => {
    const s = String(id || '').trim();
    if (!s || s.length > 24) return false;
    if (spks.includes(s)) return true;
    if (spks.length >= MAX_SPKS) return false;
    spks.push(s); return true;
  };
  if (Array.isArray(d.spks)) for (const s of d.spks) addSpk(s);
  const cues = [];
  if (Array.isArray(d.cues)) {
    for (const c of d.cues) {
      if (!c || typeof c !== 'object') continue;
      const start = Number(c.start), end = Number(c.end); const spk = String(c.spk == null ? '' : c.spk).trim();
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue;
      if (spk.length > 24) continue;
      if (cues.length >= MAX_TURNS) break;
      // spk='' 是显式「未标注」段：清除某句说话人后写入它，避免该句回退到最近段又显示出原来的说话人
      if (spk && !addSpk(spk)) continue;
      cues.push({ start: Math.round(start), end: Math.round(end), spk });
    }
    cues.sort((a, b) => a.start - b.start);
  }
  spks.sort(spkSort);
  const names = {};
  const srcNames = (d.names && typeof d.names === 'object') ? d.names : {};
  for (const id of spks) {
    const nm = cleanName(srcNames[id]);
    names[id] = nm || defaultSpkName(id);
  }
  return { v: 1, engine: String(d.engine || ''), at: Number(d.at) || 0, spks, names, cues };
}

// 插件输出：{v:1, engine, turns:[[startMs,endMs,'SPK0'], ...]} → 归一 turns
function parseTurns(data) {
  const d = (data && typeof data === 'object') ? data : {};
  const raw = Array.isArray(d.turns) ? d.turns : [];
  const out = [];
  for (const t of raw) {
    if (!Array.isArray(t) || t.length < 3) continue;
    const start = Number(t[0]), end = Number(t[1]), spk = String(t[2] || '').trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || !spk) continue;
    if (!/^SPK\d+$/.test(spk)) continue;
    out.push({ start: Math.round(start), end: Math.round(end), spk });
    if (out.length >= MAX_TURNS) break;
  }
  out.sort((a, b) => a.start - b.start);
  return { engine: String(d.engine || ''), turns: out };
}

// 区间重叠最大者的 spk；完全没有重叠时取最近的一段（避免句间静音/时间微漂造成空标注）。
// 空串 spk 段（显式「未标注」）同样参与比较：它覆盖范围内不会被邻居说话人吸走。
function assignSpkForRange(turns, start, end) {
  if (!Array.isArray(turns) || !turns.length) return '';
  const s = Number(start) || 0, e = Math.max(s, Number(end) || 0);
  const sum = new Map();
  for (const t of turns) {
    const ov = Math.min(e, t.end) - Math.max(s, t.start);
    if (ov > 0) sum.set(t.spk, (sum.get(t.spk) || 0) + ov);
  }
  if (sum.size) {
    let best = null, bestOv = -1;
    for (const [spk, ov] of sum) {
      if (best === null || ov > bestOv || (ov === bestOv && spkSort(spk, best) < 0)) { best = spk; bestOv = ov; }
    }
    return String(best || '');
  }
  // 无重叠：取时间上最近的一段
  let best = null, bestDist = Infinity;
  const mid = (s + e) / 2;
  for (const t of turns) {
    const tmid = (t.start + t.end) / 2;
    const dist = t.end <= s ? (s - t.end) : (t.start >= e ? (t.start - e) : Math.abs(tmid - mid));
    if (best === null || dist < bestDist || (dist === bestDist && spkSort(t.spk, best) < 0)) { best = t.spk; bestDist = dist; }
  }
  return String(best || '');
}
function assignSpksForCues(cues, turns) {
  return (Array.isArray(cues) ? cues : []).map(c => assignSpkForRange(turns, c.start, c.end));
}

// 手工给某句指定/清除说话人：把 speakers.cues 里与该句时间重叠的段裁掉，再插入 {start,end,spk}
function setCueSpk(speakers, cue, spk) {
  const base = normalizeSpeakers(speakers);
  const s = Number(cue && cue.start) || 0, e = Math.max(s, Number(cue && cue.end) || 0);
  const id = String(spk || '').trim();
  const out = [];
  for (const seg of base.cues) {
    if (seg.end <= s || seg.start >= e) { out.push(seg); continue; }
    if (seg.start < s) out.push({ start: seg.start, end: s, spk: seg.spk });
    if (seg.end > e) out.push({ start: e, end: seg.end, spk: seg.spk });
  }
  if (id) out.push({ start: s, end: e, spk: id });
  else out.push({ start: s, end: e, spk: '' });   // 显式「未标注」段：清空这句后不会被相邻说话人接管
  out.sort((a, b) => a.start - b.start);
  return normalizeSpeakers({ ...base, spks: id ? [...base.spks, id] : base.spks, names: base.names, cues: out });
}

// 手工标注：spk='__new__' 时分配未占用的最小编号 SPK{n}（上限 MAX_SPKS）；空串=清除该句标注
function nextSpkId(speakers) {
  const base = normalizeSpeakers(speakers);
  for (let i = 0; i < MAX_SPKS; i++) {
    const id = 'SPK' + i;
    if (!base.spks.includes(id)) return id;
  }
  return '';
}
function applyCueSpk(speakers, cue, spk) {
  let id = String(spk == null ? '' : spk).trim();
  if (id === '__new__') {
    id = nextSpkId(speakers);
    if (!id) return { ok: false, reason: '说话人数量已达上限（' + MAX_SPKS + '）' };
  }
  return { ok: true, speakers: setCueSpk(speakers, cue, id) };
}

function renameSpk(speakers, id, name) {
  const base = normalizeSpeakers(speakers);
  const key = String(id || '').trim();
  if (!key || !base.spks.includes(key)) return base;
  const nm = cleanName(name);
  const names = { ...base.names }; names[key] = nm || defaultSpkName(key);
  return { ...base, names };
}

function loadSpeakers(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!d || d.v !== 1) return null;
    return normalizeSpeakers(d);
  } catch (e) { return null; }
}
function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  try { fs.writeFileSync(tmp, content, 'utf8'); fs.renameSync(tmp, file); }
  catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} throw e; }
}
function saveSpeakers(file, data) {
  try {
    const norm = normalizeSpeakers(data);
    norm.at = Date.now();
    writeAtomic(file, JSON.stringify(norm));
    return { ok: true, speakers: norm };
  } catch (e) { return { ok: false, reason: '说话人数据保存失败：' + String((e && e.message) || e) }; }
}

// ---- python 探测（funasr 可导入）与插件运行 ----
function defaultRunPython({ cmd, args, timeoutMs = 20000, env }) {
  return new Promise(resolve => {
    let child; let out = ''; let err = ''; let settled = false;
    const done = r => { if (settled) return; settled = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { try { child && child.kill('SIGKILL'); } catch (e) {} done({ code: -1, stdout: out, stderr: '超时' }); }, Math.max(1000, timeoutMs));
    try { child = procreg.register(spawn(cmd, args, { windowsHide: true, env: env || process.env })); }
    catch (e) { return done({ code: -1, stdout: '', stderr: String(e.message || e) }); }
    child.stdout.on('data', d => { out = (out + d.toString()).slice(-4096); });
    child.stderr.on('data', d => { err = (err + d.toString()).slice(-4096); });
    child.on('error', e => done({ code: -1, stdout: out, stderr: String(e.message || e) }));
    child.on('close', code => done({ code, stdout: out, stderr: err }));
  });
}
async function probe(opts = {}) {
  const python = String(opts.pythonCmd || 'python');
  const key = python;
  if (!opts.fresh && _probeCache && _probeCache.key === key && Date.now() - _probeCache.at < PROBE_TTL_MS) return _probeCache.result;
  const run = opts.runPython || defaultRunPython;
  let result;
  try {
    const r = await run({ cmd: python, args: ['-c', 'import funasr; print("ok")'], timeoutMs: opts.timeoutMs || 20000 });
    if (r && r.code === 0 && /ok/.test(String(r.stdout || ''))) result = { ok: true, reason: '', python };
    else result = { ok: false, reason: '未安装 FunASR 或 Python 不可用（pip install funasr）' + (r && r.stderr ? '：' + String(r.stderr).split(/\r?\n/).filter(Boolean).pop().slice(0, 120) : ''), python };
  } catch (e) {
    result = { ok: false, reason: 'Python 探测失败：' + String((e && e.message) || e), python };
  }
  _probeCache = { key, at: Date.now(), result };
  return result;
}
function clearProbeCache() { _probeCache = null; }

function buildPluginArgs({ pluginPath, wavPath, srtPath, outBase, modelsDir }) {
  return [String(pluginPath || ''), '--input', String(wavPath || ''), '--output-base', String(outBase || ''), '--srt', String(srtPath || ''), '--models-dir', String(modelsDir || '')];
}

// 运行分离插件（协议同 ASR 插件：stdout KS_PROGRESS n / KS_ERROR msg，写到临时区，成功才由调用方保存）
async function runDiarize(opts = {}) {
  const args = buildPluginArgs(opts);
  const run = opts.runPython || defaultRunPython;
  const r = await run({ cmd: opts.pythonCmd || 'python', args, timeoutMs: opts.timeoutMs || 20 * 60 * 1000, env: opts.env });
  const out = String((r && r.stdout) || '');
  const errLine = (/KS_ERROR\s+([^\r\n]*)/.exec(out) || [])[1];
  if (errLine) return { ok: false, reason: '说话人分离失败：' + errLine.trim().slice(0, 200) };
  if (!r || r.code !== 0) {
    const tail = String((r && r.stderr) || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop() || ('退出码 ' + (r && r.code));
    return { ok: false, reason: '说话人分离失败：' + tail.slice(0, 200) };
  }
  const jf = String(opts.outBase || '') + '.speakers.json';
  let data;
  try { data = JSON.parse(fs.readFileSync(jf, 'utf8')); } catch (e) { return { ok: false, reason: '说话人分离未产出结果文件' }; }
  const parsed = parseTurns(data);
  if (!parsed.turns.length) return { ok: false, reason: '说话人分离结果为空（无人声或模型未识别到说话人）' };
  return { ok: true, turns: parsed.turns, engine: parsed.engine || 'funasr-campplus' };
}

module.exports = {
  MAX_SPKS, MAX_NAME_LEN, PLUGIN_NAME,
  defaultSpkName, spkRank, spkSort, normalizeSpeakers, parseTurns,
  speakersPathFor, findPlugin, nextSpkId, applyCueSpk,
  assignSpkForRange, assignSpksForCues, setCueSpk, renameSpk,
  loadSpeakers, saveSpeakers, probe, clearProbeCache, runDiarize, buildPluginArgs,
};
