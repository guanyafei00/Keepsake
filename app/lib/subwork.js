// V08-02 字幕工作台核心（零依赖、纯函数为主，便于单测）：
//   解析 SRT（纯字幕/双语）→ cues [{start,end,src,dst}]；拆分/合并/搜索替换/术语表/字符 diff；
//   AI 润色与批量翻译只吃注入的 translator；草稿/术语表/导出全部本地原子写（tmp+rename）。
// 崩溃安全：每次编辑由渲染层调 saveDraft 写 userData/subwork/<sha1(srtPath)>.json；
//   resolveOpen 时草稿 savedAt >= srt mtime 才恢复，磁盘被外部改动后过期草稿自动作废。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const srt = require('./srt');
const subtitles = require('./subtitles');

const MIN_CUE_MS = 200;
const MAX_CUES = 5000;
const MAX_CUE_CHARS = 4000;
const MAX_GLOSSARY = 200;
const MAX_GLOSSARY_LEN = 50;
const BATCH_SIZE = 30;

// ===== 时间轴 =====
function parseTimeMs(s) {
  const m = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/.exec(String(s == null ? '' : s).trim());
  if (!m) return null;
  const h = m[1] ? parseInt(m[1], 10) : 0;
  const mi = parseInt(m[2], 10), se = parseInt(m[3], 10);
  const ms = m[4] ? parseInt(m[4].padEnd(3, '0'), 10) : 0;
  if (mi > 59 || se > 59) return null;
  return ((h * 60 + mi) * 60 + se) * 1000 + ms;
}
function fmtTimeMs(ms) {
  let v = Math.round(Number(ms) || 0);
  if (v < 0) v = 0;
  const h = Math.floor(v / 3600000); v -= h * 3600000;
  const m = Math.floor(v / 60000); v -= m * 60000;
  const s = Math.floor(v / 1000); const milli = v - s * 1000;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') + ',' + String(milli).padStart(3, '0');
}
function parseTimeRange(timeLine) {
  const parts = String(timeLine == null ? '' : timeLine).split('-->');
  if (parts.length !== 2) return null;
  const startMs = parseTimeMs(parts[0].trim());
  const endTok = parts[1].trim().split(/\s+/)[0] || '';
  const endMs = parseTimeMs(endTok);
  if (startMs == null || endMs == null || endMs < startMs) return null;
  return { startMs, endMs };
}
function fmtTimeRange(startMs, endMs) { return fmtTimeMs(startMs) + ' --> ' + fmtTimeMs(endMs); }

// ===== 解析 / 导出 =====
// opts.bilingual=true 时每块首行原文、其余行译文；否则多行正文整体作为原文
function parseCuesFromSrt(text, opts = {}) {
  const bilingual = !!(opts && opts.bilingual);
  const blocks = srt.parseSrt(String(text || ''));
  const out = [];
  for (const b of blocks) {
    const tr = parseTimeRange(b.time);
    if (!tr) continue;
    const lines = b.text.map(x => String(x));
    let src, dst;
    if (bilingual) { src = (lines[0] || '').trim(); dst = lines.slice(1).join('\n').trim(); }
    else { src = lines.join('\n').trim(); dst = ''; }
    if (!src && !dst) continue;
    out.push({ start: tr.startMs, end: tr.endMs, src, dst });
  }
  return out;
}

function cuesToSrt(cues, mode) {
  const m = mode === 'bilingual' ? 'bilingual' : mode === 'dst' ? 'dst' : 'src';
  const list = Array.isArray(cues) ? cues : [];
  const blocks = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i] || {};
    const start = Number(c.start) || 0, end = Math.max(start, Number(c.end) || 0);
    const s = String(c.src == null ? '' : c.src), d = String(c.dst == null ? '' : c.dst);
    let lines;
    if (m === 'dst') lines = d ? d.split(/\r?\n/) : [];
    else if (m === 'bilingual') lines = [...(s ? s.split(/\r?\n/) : []), ...(d ? d.split(/\r?\n/) : [])];
    else lines = s ? s.split(/\r?\n/) : [];
    blocks.push((i + 1) + '\n' + fmtTimeRange(start, end) + '\n' + lines.join('\n') + '\n');
  }
  return blocks.join('\n');
}

// ===== 编辑操作（全部返回新数组，不改入参）=====
const CJK_RE = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/;
function joinText(a, b) {
  const x = String(a == null ? '' : a), y = String(b == null ? '' : b);
  if (!x) return y;
  if (!y) return x;
  return (CJK_RE.test(x.slice(-1)) || CJK_RE.test(y[0])) ? x + y : x + ' ' + y;
}

function splitCue(cues, index, charPos) {
  if (!Array.isArray(cues) || index < 0 || index >= cues.length) return { ok: false, reason: '字幕序号越界' };
  const c = cues[index];
  const src = String(c.src == null ? '' : c.src);
  if (!Number.isInteger(charPos) || charPos <= 0 || charPos >= src.length) return { ok: false, reason: '拆分位置无效（把光标放在要拆开的字之间）' };
  const leftSrc = src.slice(0, charPos).trim(), rightSrc = src.slice(charPos).trim();
  if (!leftSrc || !rightSrc) return { ok: false, reason: '拆分位置落在空白处，切出了空句' };
  const dur = c.end - c.start;
  const splitMs = c.start + Math.round(dur * charPos / src.length);
  if (splitMs - c.start < MIN_CUE_MS || c.end - splitMs < MIN_CUE_MS) return { ok: false, reason: '这一句太短，无法再拆（每段至少 ' + MIN_CUE_MS + ' 毫秒）' };
  const dst = String(c.dst == null ? '' : c.dst);
  let leftDst = '', rightDst = '';
  if (dst) {
    const dp = Math.round(dst.length * charPos / src.length);
    leftDst = dst.slice(0, dp).trim();
    rightDst = dst.slice(dp).trim();
  }
  const next = cues.slice();
  next.splice(index, 1, { start: c.start, end: splitMs, src: leftSrc, dst: leftDst }, { start: splitMs, end: c.end, src: rightSrc, dst: rightDst });
  return { ok: true, cues: next };
}

function mergeNext(cues, index) {
  if (!Array.isArray(cues) || index < 0 || index + 1 >= cues.length) return { ok: false, reason: '最后一句没有可合并的下一句' };
  const a = cues[index], b = cues[index + 1];
  const merged = {
    start: a.start,
    end: Math.max(a.end, b.end),
    src: joinText(a.src, b.src),
    dst: joinText(a.dst, b.dst),
  };
  const next = cues.slice();
  next.splice(index, 2, merged);
  return { ok: true, cues: next };
}

function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function searchReplace(cues, opts = {}) {
  const query = String(opts.query == null ? '' : opts.query);
  if (!query) return { ok: false, reason: '搜索内容不能为空' };
  const replacement = String(opts.replacement == null ? '' : opts.replacement);
  const scope = opts.scope === 'src' || opts.scope === 'dst' ? opts.scope : 'both';
  const useRegex = !!opts.regex;
  const cs = !!opts.caseSensitive;
  let re;
  try {
    re = useRegex ? new RegExp(query, 'g' + (cs ? '' : 'i')) : new RegExp(escapeRegExp(query), 'g' + (cs ? '' : 'i'));
  } catch (e) { return { ok: false, reason: '正则表达式无效：' + (e && e.message || e) }; }
  let count = 0;
  const doReplace = s => String(s == null ? '' : s).replace(re, (...args) => {
    count++;
    if (useRegex) {
      // 正则模式允许 $1 捕获组：借 String.replace 的模板展开，再以回调计数
      const m = args[0];
      // 有命名捕获组时回调末尾多一个 groups 对象：tail 取 3，否则 2，避免把 offset 当成捕获组
      const tail = typeof args[args.length - 1] === 'object' ? 3 : 2;
      const groups = args.slice(1, args.length - tail);
      const tpl = replacement.replace(/\$(\$|&|\d{1,2})/g, (all, g) => g === '$' ? '$' : g === '&' ? m : (groups[Number(g) - 1] != null ? groups[Number(g) - 1] : all));
      return tpl;
    }
    return replacement;
  });
  const next = (Array.isArray(cues) ? cues : []).map(c => ({
    ...c,
    src: scope === 'dst' ? c.src : doReplace(c.src),
    dst: scope === 'src' ? c.dst : doReplace(c.dst),
  }));
  return { ok: true, cues: next, count };
}

// ===== 术语表 =====
function validateGlossary(list) {
  if (!Array.isArray(list)) return { ok: false, reason: '术语表格式错误' };
  const seen = new Set(); const terms = [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const from = String(it.from == null ? '' : it.from).trim();
    const to = String(it.to == null ? '' : it.to).trim();
    if (!from) continue;
    if ([...from].length > MAX_GLOSSARY_LEN || [...to].length > MAX_GLOSSARY_LEN) continue;
    const key = from.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push({ from, to });
    if (terms.length >= MAX_GLOSSARY) break;
  }
  if (list.filter(x => x && typeof x === 'object' && String(x.from || '').trim()).length > MAX_GLOSSARY) return { ok: false, reason: '术语表最多 ' + MAX_GLOSSARY + ' 条' };
  return { ok: true, terms };
}

function applyGlossary(cues, terms, scope) {
  const valid = validateGlossary(Array.isArray(terms) ? terms : []);
  const list = valid.ok ? valid.terms.filter(t => t.from) : [];
  const sc = scope === 'src' || scope === 'dst' ? scope : 'both';
  if (!list.length) return { ok: true, cues: (Array.isArray(cues) ? cues : []).map(c => ({ ...c })), count: 0 };
  // 长词优先；单词替换一次性完成，替换结果不再二次命中（不做链式替换）
  const sorted = list.slice().sort((a, b) => b.from.length - a.from.length);
  const map = new Map(sorted.map(t => [t.from.toLowerCase(), t.to]));
  const re = new RegExp(sorted.map(t => escapeRegExp(t.from)).join('|'), 'gi');
  let count = 0;
  const doRep = s => String(s == null ? '' : s).replace(re, m => { count++; return map.get(m.toLowerCase()) != null ? map.get(m.toLowerCase()) : m; });
  const next = (Array.isArray(cues) ? cues : []).map(c => ({
    ...c,
    src: sc === 'dst' ? c.src : doRep(c.src),
    dst: sc === 'src' ? c.dst : doRep(c.dst),
  }));
  return { ok: true, cues: next, count };
}

// ===== 字符 diff（LCS）=====
function diffChars(before, after) {
  const a = String(before == null ? '' : before), b = String(after == null ? '' : after);
  if (a === b) return a ? [{ op: 'eq', text: a }] : [];
  const A = Array.from(a), B = Array.from(b);
  // 先剥公共前后缀，缩小 DP 规模
  let pre = 0; while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0; while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const ma = A.slice(pre, A.length - suf), mb = B.slice(pre, B.length - suf);
  const segs = [];
  const push = (op, ch) => { const last = segs[segs.length - 1]; if (last && last.op === op) last.text += ch; else segs.push({ op, text: ch }); };
  if (pre) push('eq', A.slice(0, pre).join(''));
  if (ma.length * mb.length <= 4_000_000 && ma.length && mb.length) {
    const n = ma.length, m = mb.length;
    const dp = new Uint16Array((n + 1) * (m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] = ma[i] === mb[j] ? dp[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (ma[i] === mb[j]) { push('eq', ma[i]); i++; j++; }
      else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) { push('del', ma[i]); i++; }
      else { push('add', mb[j]); j++; }
    }
    while (i < n) { push('del', ma[i++]); }
    while (j < m) { push('add', mb[j++]); }
  } else {
    if (ma.length) push('del', ma.join(''));
    if (mb.length) push('add', mb.join(''));
  }
  if (suf) push('eq', A.slice(A.length - suf).join(''));
  return segs;
}

// ===== AI 润色 / 批量翻译（translator(prompt) → "N|text" 多行）=====
function glossaryHint(terms) {
  const v = validateGlossary(Array.isArray(terms) ? terms : []);
  const list = v.ok ? v.terms : [];
  if (!list.length) return '';
  return '术语（请遵循）：' + list.map(t => t.from + '→' + t.to).join('；') + '\n';
}
function batchPrompt(srcs, hint) {
  return (hint || '') + srcs.map((s, i) => (i + 1) + '|' + String(s).replace(/\r?\n/g, ' ')).join('\n');
}

async function polishCues(cues, opts = {}) {
  const list = Array.isArray(cues) ? cues : [];
  const ids = Array.isArray(opts.ids) ? opts.ids.filter(i => Number.isInteger(i) && i >= 0 && i < list.length) : list.map((_, i) => i);
  if (!ids.length) return { ok: false, reason: '没有可润色的字幕' };
  const translator = opts.translator;
  if (typeof translator !== 'function') return { ok: false, reason: '缺少翻译器' };
  const hint = glossaryHint(opts.glossary);
  const items = []; let failed = 0;
  for (let off = 0; off < ids.length; off += BATCH_SIZE) {
    const batch = ids.slice(off, off + BATCH_SIZE);
    let out;
    try { out = await translator(batchPrompt(batch.map(i => list[i].src), hint)); }
    catch (e) { if (!items.length) return { ok: false, reason: String((e && e.message) || e) }; failed += batch.length; continue; }
    const map = srt.parseReplies(out, batch.length);
    batch.forEach((id, k) => {
      const after = map.get(k + 1);
      if (after == null) { failed++; return; }
      const before = String(list[id].src == null ? '' : list[id].src);
      items.push({ id, before, after: String(after), diff: diffChars(before, after) });
    });
  }
  if (!items.length) return { ok: false, reason: 'AI 润色没有返回可用结果，请重试或换模型' };
  return { ok: true, items, failed };
}

async function translateMissing(cues, opts = {}) {
  const list = Array.isArray(cues) ? cues : [];
  const translator = opts.translator;
  if (typeof translator !== 'function') return { ok: false, reason: '缺少翻译器' };
  let ids = Array.isArray(opts.ids) ? opts.ids.filter(i => Number.isInteger(i) && i >= 0 && i < list.length) : list.map((_, i) => i).filter(i => !String(list[i].dst || '').trim());
  if (!ids.length) return { ok: false, reason: '没有待翻译的句子（都有译文了）' };
  const next = list.map(c => ({ ...c }));
  let translated = 0, failed = 0;
  for (let off = 0; off < ids.length; off += BATCH_SIZE) {
    const batch = ids.slice(off, off + BATCH_SIZE);
    let out;
    try { out = await translator(batchPrompt(batch.map(i => next[i].src), '')); }
    catch (e) { if (!translated) return { ok: false, reason: String((e && e.message) || e) }; failed += batch.length; continue; }
    const map = srt.parseReplies(out, batch.length);
    batch.forEach((id, k) => {
      const t = map.get(k + 1);
      if (t == null) { failed++; return; }
      next[id] = { ...next[id], dst: String(t) };
      translated++;
    });
  }
  if (!translated) return { ok: false, reason: 'AI 翻译没有返回可用结果，请重试或换模型' };
  return { ok: true, cues: next, translated, failed };
}

// ===== 草稿 / 术语表持久化（原子写）=====
function draftDir(userData) { return path.join(String(userData || ''), 'subwork'); }
function draftKey(srtPath) { return crypto.createHash('sha1').update(path.resolve(String(srtPath || ''))).digest('hex').slice(0, 20); }
function draftFile(userData, srtPath) { return path.join(draftDir(userData), draftKey(srtPath) + '.json'); }
function glossaryFile(userData) { return path.join(draftDir(userData), 'glossary.json'); }

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(tmp, content, 'utf-8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) {}
    throw e;
  }
}

function validateCues(cues) {
  if (!Array.isArray(cues)) return { ok: false, reason: '字幕数据格式错误' };
  if (cues.length > MAX_CUES) return { ok: false, reason: '字幕条数超过上限（' + MAX_CUES + '）' };
  const out = [];
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (!c || typeof c !== 'object') return { ok: false, reason: '第 ' + (i + 1) + ' 条字幕格式错误' };
    const start = Number(c.start), end = Number(c.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return { ok: false, reason: '第 ' + (i + 1) + ' 条时间轴非法' };
    const src = String(c.src == null ? '' : c.src), dst = String(c.dst == null ? '' : c.dst);
    if (src.length > MAX_CUE_CHARS || dst.length > MAX_CUE_CHARS) return { ok: false, reason: '第 ' + (i + 1) + ' 条文本过长' };
    out.push({ start: Math.round(start), end: Math.round(end), src, dst });
  }
  return { ok: true, cues: out };
}

function saveDraft(userData, srtPath, cues) {
  const v = validateCues(cues);
  if (!v.ok) return v;
  const savedAt = Date.now();
  const file = draftFile(userData, srtPath);
  try {
    writeAtomic(file, JSON.stringify({ v: 1, srtPath: path.resolve(String(srtPath)), savedAt, cues: v.cues }));
    return { ok: true, savedAt };
  } catch (e) { return { ok: false, reason: '草稿保存失败：' + String((e && e.message) || e) }; }
}

function loadDraft(userData, srtPath) {
  const file = draftFile(userData, srtPath);
  let raw; try { raw = fs.readFileSync(file, 'utf-8'); } catch (e) { return null; }
  let j; try { j = JSON.parse(raw); } catch (e) { return null; }
  if (!j || j.v !== 1 || !Number.isFinite(j.savedAt)) return null;
  if (String(j.srtPath || '') !== path.resolve(String(srtPath))) return null;
  const v = validateCues(j.cues);
  if (!v.ok) return null;
  return { cues: v.cues, savedAt: j.savedAt };
}

function clearDraft(userData, srtPath) {
  try { fs.unlinkSync(draftFile(userData, srtPath)); } catch (e) {}
  return { ok: true };
}

function loadGlossary(userData) {
  try {
    const j = JSON.parse(fs.readFileSync(glossaryFile(userData), 'utf-8'));
    const v = validateGlossary(j && j.terms);
    return v.ok ? v.terms : [];
  } catch (e) { return []; }
}
function saveGlossary(userData, terms) {
  const v = validateGlossary(terms);
  if (!v.ok) return v;
  try { writeAtomic(glossaryFile(userData), JSON.stringify({ v: 1, terms: v.terms })); return { ok: true, terms: v.terms }; }
  catch (e) { return { ok: false, reason: '术语表保存失败：' + String((e && e.message) || e) }; }
}

// ===== 路径与打开 =====
const MEDIA_EXT_RE = /\.(mp4|mkv|webm|mov|avi|flv|m4a|mp3|wav)$/i;
const MEDIA_EXTS = ['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.m4a', '.mp3', '.wav'];

function baseStem(srtPath) {
  let b = String(srtPath || '').replace(/\.srt$/i, '');
  b = b.replace(/\.(zh-only|zh)$/i, '');
  b = b.replace(/\.[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, '');
  return b;
}
function bilingualPath(srtPath) { return baseStem(srtPath) + '.zh.srt'; }

// V08-03b 词级时间戳：<媒体名>.words.json（faster-whisper 插件产出，与 <媒体名>.srt 同 base）
function wordsPathFor(mediaPath) {
  const s = String(mediaPath || '');
  if (!s) return '';
  return s.replace(/\.[^./\\]+$/, '') + '.words.json';
}
// 读词级时间戳（缺失/坏文件/空 → null；不抛，不影响打开工作台）
function loadWords(mediaPath) {
  const f = wordsPathFor(mediaPath);
  if (!f) return null;
  let j; try { j = JSON.parse(fs.readFileSync(f, 'utf-8')); } catch (e) { return null; }
  if (!j || j.v !== 1 || !Array.isArray(j.words)) return null;
  const out = [];
  for (const w of j.words) {
    if (!Array.isArray(w) || w.length < 3) continue;
    const s = Number(w[0]), e = Number(w[1]);
    const t = String(w[2] == null ? '' : w[2]).trim();
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e < s || !t) continue;
    if (out.length >= 60000) break;
    out.push({ start: Math.round(s), end: Math.round(e), word: t.slice(0, 60) });
  }
  if (!out.length) return null;
  out.sort((a, b) => a.start - b.start);
  return out;
}

function findSiblingMedia(srtPath) {
  const dir = path.dirname(srtPath);
  const base = baseStem(srtPath);
  for (const ext of MEDIA_EXTS) {
    const cand = base + ext;
    try { if (fs.statSync(cand).isFile()) return cand; } catch (e) {}
  }
  return null;
}

function resolveOpen({ filePath, userData }) {
  const p = String(filePath || '');
  if (!p) return { ok: false, reason: '缺少文件路径' };
  let srtPath, mediaPath, bilingual = false;
  if (/\.srt$/i.test(p)) {
    srtPath = p;
    bilingual = /\.(zh)\.srt$/i.test(path.basename(p)) || (path.basename(p).toLowerCase().endsWith('.zh-only.srt'));
    if (/\.zh-only\.srt$/i.test(p)) bilingual = false;
    mediaPath = findSiblingMedia(p);
  } else if (MEDIA_EXT_RE.test(p)) {
    mediaPath = p;
    const subs = subtitles.listSubtitles(p);
    const pick = subs.find(x => x.kind === 'official' || x.kind === 'plain') || subs.find(x => x.kind === 'zh') || subs.find(x => x.kind === 'bilingual');
    if (!pick) return { ok: false, reason: '这个文件还没有字幕——先「转写」生成字幕后，再来字幕工作台校对' };
    srtPath = pick.path;
    bilingual = pick.kind === 'bilingual';
  } else {
    return { ok: false, reason: '字幕工作台只支持音视频与其 .srt 字幕' };
  }
  if (!fs.existsSync(srtPath)) return { ok: false, reason: '字幕文件不存在：' + path.basename(srtPath) };
  let text; try { text = fs.readFileSync(srtPath, 'utf-8'); } catch (e) { return { ok: false, reason: '读取字幕失败：' + (e && e.message || e) }; }
  let mtime = 0; try { mtime = fs.statSync(srtPath).mtimeMs; } catch (e) {}
  const fromDisk = parseCuesFromSrt(text, { bilingual });
  if (!fromDisk.length) return { ok: false, reason: '字幕文件里没有有效时间轴' };
  const draft = loadDraft(userData, srtPath);
  let cues = fromDisk, recovered = false, savedAt = null, staleDraft = false;
  if (draft) {
    if (draft.savedAt >= mtime) { cues = draft.cues; recovered = true; savedAt = draft.savedAt; }
    else { staleDraft = true; clearDraft(userData, srtPath); }   // 过期草稿清掉，避免每次打开都提示
  }
  return { ok: true, srtPath, mediaPath, bilingual, cues, recovered, savedAt, staleDraft };
}

function backupOnce(file) {
  const bak = file + '.bak';
  try { if (fs.existsSync(file) && !fs.existsSync(bak)) fs.copyFileSync(file, bak); } catch (e) {}
}

function exportWorkbook({ srtPath, cues, mode, userData }) {
  const m = mode === 'bilingual' ? 'bilingual' : mode === 'txt' ? 'txt' : mode === 'src' ? 'src' : null;
  if (!m) return { ok: false, reason: '未知导出格式' };
  const v = validateCues(cues);
  if (!v.ok) return v;
  if (!v.cues.length) return { ok: false, reason: '没有字幕可导出' };
  let out;
  if (m === 'bilingual') {
    if (!v.cues.some(c => String(c.dst || '').trim())) return { ok: false, reason: '还没有译文——先用 AI 批量翻译或手动填写译文，再导出双语' };
    out = bilingualPath(srtPath);
  } else if (m === 'txt') {
    out = baseStem(srtPath) + '.txt';
  } else {
    out = srtPath;
  }
  try {
    backupOnce(out);
    const content = m === 'txt' ? v.cues.map(c => c.src).join('\n') + '\n' : cuesToSrt(v.cues, m);
    writeAtomic(out, content);
  } catch (e) { return { ok: false, reason: '导出失败：' + String((e && e.message) || e) }; }
  if (userData) clearDraft(userData, srtPath);
  return { ok: true, mode: m, files: [out] };
}

module.exports = {
  MIN_CUE_MS, MAX_CUES, MAX_CUE_CHARS, MAX_GLOSSARY,
  parseTimeMs, fmtTimeMs, parseTimeRange, fmtTimeRange,
  parseCuesFromSrt, cuesToSrt,
  joinText, splitCue, mergeNext, searchReplace,
  validateGlossary, applyGlossary,
  diffChars, polishCues, translateMissing,
  draftDir, draftFile, glossaryFile, saveDraft, loadDraft, clearDraft, loadGlossary, saveGlossary,
  baseStem, bilingualPath, findSiblingMedia, resolveOpen, exportWorkbook,
  wordsPathFor, loadWords,
};
