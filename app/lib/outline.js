// V08-05 阅读器核心（时间戳大纲 / 高亮批注 / Side 问答上下文 / 导出）：纯 Node（fs/path），零 electron、
// 零网络（AI 只吃注入的 prompt，由调用方走 ai.run）。数据文件：<媒体/字幕同名>.notes.json = {
//   v:1, at, outline:{at,durationMs,segments:[{startMs,endMs,title,summary,shot}]},
//   highlights:[{id,startMs,endMs,text,note,color,at}], qa:[{q,a,at}] }
'use strict';
const fs = require('fs');
const path = require('path');

const MAX_HIGHLIGHTS = 2000;
const MAX_SEGMENTS = 20;
const MAX_QA = 30;
const MAX_TEXT = 2000;
const COLORS = ['yellow', 'green', 'blue', 'pink'];
const SEG_TARGET_MS = 150000;   // 约 2.5 分钟一段：30 分钟素材 → 12 段（验收 8–15 段）
const SEG_MAX_DEFAULT = 15;

function notesPathFor(p) {
  const s = String(p || '');
  const base = /\.srt$/i.test(s) ? s.replace(/\.srt$/i, '') : s.replace(/\.[^./\\]+$/, '');
  return base + '.notes.json';
}
// 毫秒 → mm:ss（≥1 小时 h:mm:ss）
function formatTime(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
  return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
}
function emptyNotes() { return { v: 1, at: 0, outline: null, highlights: [], qa: [] }; }
function cleanStr(v, max) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}
function normalizeOutline(o) {
  if (!o || typeof o !== 'object' || !Array.isArray(o.segments)) return null;
  const segs = [];
  for (const s of o.segments) {
    if (!s || typeof s !== 'object') continue;
    const st = Number(s.startMs), ed = Number(s.endMs);
    if (!Number.isFinite(st) || !Number.isFinite(ed) || st < 0 || ed < st) continue;
    if (segs.length >= MAX_SEGMENTS) break;
    segs.push({
      startMs: Math.round(st), endMs: Math.round(ed),
      title: cleanStr(s.title, 80),
      summary: cleanStr(s.summary, 400),
      shot: cleanStr(s.shot, 600),
    });
  }
  if (!segs.length) return null;
  segs.sort((a, b) => a.startMs - b.startMs);
  segs.forEach((s, i) => { if (!s.title) s.title = '第 ' + (i + 1) + ' 段'; });
  const out = { at: Number(o.at) || 0, durationMs: Math.max(0, Math.round(Number(o.durationMs) || segs[segs.length - 1].endMs)), segments: segs };
  if (o.ai) out.ai = true;   // AI 写标题/摘要标记（未开或失败回退时无此字段）
  return out;
}
function normalizeNotes(data) {
  const d = (data && typeof data === 'object') ? data : {};
  const out = emptyNotes();
  out.at = Number(d.at) || 0;
  out.outline = normalizeOutline(d.outline);
  const seen = new Set();
  if (Array.isArray(d.highlights)) {
    for (const h of d.highlights) {
      if (!h || typeof h !== 'object') continue;
      const st = Number(h.startMs), ed = Number(h.endMs);
      if (!Number.isFinite(st) || !Number.isFinite(ed) || st < 0 || ed < st) continue;
      const text = cleanStr(h.text, MAX_TEXT);
      const note = cleanStr(h.note, MAX_TEXT);
      if (!text && !note) continue;
      let id = cleanStr(h.id, 40).replace(/[^\w-]/g, '');
      if (!id || seen.has(id)) { id = 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
      if (seen.has(id) || out.highlights.length >= MAX_HIGHLIGHTS) continue;
      seen.add(id);
      const para = Number.isFinite(Number(h.para)) && Number(h.para) >= 0 ? Math.round(Number(h.para)) : null;
      const item = {
        id, startMs: Math.round(st), endMs: Math.round(ed), text, note,
        color: COLORS.includes(h.color) ? h.color : 'yellow',
        at: Number(h.at) || 0,
      };
      if (para != null) item.para = para;   // 存档文章高亮锚到正文段落号
      out.highlights.push(item);
    }
    out.highlights.sort((a, b) => (a.para != null || b.para != null ? (a.para == null ? 0 : a.para) - (b.para == null ? 0 : b.para) : 0) || a.startMs - b.startMs || a.endMs - b.endMs);
  }
  if (Array.isArray(d.qa)) {
    for (const q of d.qa) {
      if (!q || typeof q !== 'object') continue;
      const qq = cleanStr(q.q, 500), aa = cleanStr(q.a, 8000);
      if (!qq || !aa) continue;
      if (out.qa.length >= MAX_QA) break;
      out.qa.push({ q: qq, a: aa, at: Number(q.at) || 0 });
    }
  }
  return out;
}
function loadNotes(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!d || d.v !== 1) return null;
    return normalizeNotes(d);
  } catch (e) { return null; }
}
function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  try { fs.writeFileSync(tmp, content, 'utf8'); fs.renameSync(tmp, file); }
  catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} throw e; }
}
function saveNotes(file, data) {
  try {
    const norm = normalizeNotes(data);
    norm.at = Date.now();
    writeAtomic(file, JSON.stringify(norm));
    return { ok: true, notes: norm };
  } catch (e) { return { ok: false, reason: '阅读器数据保存失败：' + String((e && e.message) || e) }; }
}

// ===== 时间戳大纲（规则式：长停顿/句末标点切块 → 合并或拆分到目标段数；不联网、不依赖 AI）=====
const SENT_END_RE = /[。！？!?；;.…]["'”’）)】」』]*$/;
function makeTitle(block, idx) {
  let t = '';
  for (const c of block) {
    const s = String(c.src || '').replace(/\s+/g, ' ').trim();
    if (!s) continue;
    t = t ? (t + ' ' + s) : s;
    if (t.length >= 6) break;
  }
  t = t.replace(/^[，,。.、；;：:\s]+/, '').trim();
  if (!t) return '第 ' + (idx + 1) + ' 段';
  return t.length > 24 ? t.slice(0, 24) + '…' : t;
}
function makeSummary(block) {
  const parts = [];
  for (const c of block) {
    const s = String(c.src || '').replace(/\s+/g, ' ').trim();
    if (s) parts.push(s);
    if (parts.length >= 2 || parts.join(' ').length >= 60) break;
  }
  const t = parts.join(' ');
  return t.length > 80 ? t.slice(0, 80) + '…' : t;
}
function generateOutline(cues, opts = {}) {
  const list = (Array.isArray(cues) ? cues : [])
    .map(c => ({ start: Math.max(0, Number(c && c.start) || 0), end: Math.max(0, Number(c && c.end) || 0), src: String(c && c.src != null ? c.src : '').trim() }))
    .filter(c => c.src && c.end >= c.start)
    .sort((a, b) => a.start - b.start);
  const at = Number(opts.now) || Date.now();
  if (!list.length) return { at, durationMs: 0, segments: [] };
  const durMs = Math.max(Number(opts.durationMs) || 0, list[list.length - 1].end, 1);
  const maxSeg = Math.min(MAX_SEGMENTS, Math.max(1, Number(opts.maxSegments) || SEG_MAX_DEFAULT));
  let target = Math.min(maxSeg, Math.max(1, Math.round(durMs / SEG_TARGET_MS)));
  target = Math.min(target, list.length);
  // 1) 贪心切块：超过理想时长 1.15 倍必切；长停顿（≥0.9s）过半即切；句末标点过 0.8 倍即切
  const ideal = durMs / target;
  const blocks = [];
  let cur = [list[0]];
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1], c = list[i];
    const gap = c.start - prev.end;
    const elapsed = prev.end - cur[0].start;
    const endsSent = SENT_END_RE.test(String(prev.src).trim());
    const cut = elapsed >= ideal * 1.15 || (gap >= 900 && elapsed >= ideal * 0.45) || (endsSent && elapsed >= ideal * 0.8);
    if (cut && blocks.length < 80) { blocks.push(cur); cur = [c]; } else cur.push(c);
  }
  blocks.push(cur);
  // 2) 太多 → 合并相邻总时长最短的一对
  while (blocks.length > target) {
    let bi = 0, best = Infinity;
    for (let i = 0; i + 1 < blocks.length; i++) {
      const span = blocks[i + 1][blocks[i + 1].length - 1].end - blocks[i][0].start;
      if (span < best) { best = span; bi = i; }
    }
    blocks.splice(bi, 2, blocks[bi].concat(blocks[bi + 1]));
  }
  // 3) 不足 → 拆最长的可拆段（≥2 句）直到达到目标或无可拆
  while (blocks.length < target) {
    let bi = -1, bestSpan = -1;
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].length < 2) continue;
      const span = blocks[i][blocks[i].length - 1].end - blocks[i][0].start;
      if (span > bestSpan) { bestSpan = span; bi = i; }
    }
    if (bi < 0) break;
    const b = blocks[bi]; const mid = Math.ceil(b.length / 2);
    blocks.splice(bi, 1, b.slice(0, mid), b.slice(mid));
  }
  const segments = blocks.map((b, idx) => {
    const startMs = Math.max(0, Math.round(b[0].start));
    return { startMs, endMs: Math.max(startMs, Math.round(b[b.length - 1].end)), title: makeTitle(b, idx), summary: makeSummary(b), shot: '' };
  });
  return { at, durationMs: Math.round(durMs), segments };
}

// ===== AI 写大纲标题/摘要（设置开关 readerAiOutline；默认关→规则式。prompt 只给每段带时间戳的文本节选，要求只回 JSON）=====
function sortedCues(cues) {
  return (Array.isArray(cues) ? cues : [])
    .map(c => ({ start: Math.max(0, Number(c && c.start) || 0), end: Math.max(0, Number(c && c.end) || 0), src: String(c && c.src != null ? c.src : '').replace(/\s+/g, ' ').trim() }))
    .filter(c => c.src)
    .sort((a, b) => a.start - b.start);
}
function segmentTextForAi(seg, cues, maxLen = 420) {
  const list = sortedCues(cues);
  const parts = [];
  let used = 0;
  const last = list.length ? list[list.length - 1].start : 0;
  for (const c of list) {
    if (c.start < seg.startMs) continue;
    const inSeg = c.start < seg.endMs || (seg.endMs >= last && c.start <= seg.endMs);
    if (!inSeg) break;
    if (used + c.src.length > maxLen) break;
    parts.push(c.src); used += c.src.length + 1;
  }
  return parts.join(' ');
}
function buildOutlineAiPrompt(segments, cues) {
  const segs = Array.isArray(segments) ? segments : [];
  const lines = [
    '请为下面视频大纲的每个分段改写「标题」与「摘要」。要求：标题不超过 18 个字、点出本段主题；摘要不超过 60 个字、1–2 句说明本段讲了什么；只依据给定文本，不要编造；全部用简体中文。',
    '',
    '分段文本：',
  ];
  segs.forEach((s, i) => {
    const txt = segmentTextForAi(s, cues) || String(s.title || '');
    lines.push((i + 1) + '. [' + formatTime(s.startMs) + '–' + formatTime(s.endMs) + '] ' + txt);
  });
  lines.push('', '只输出严格 JSON（不要 markdown 代码块、不要解释）：{"items":[{"i":1,"title":"…","summary":"…"}]}');
  return lines.join('\n');
}
function parseOutlineAi(reply, segments) {
  const segs = Array.isArray(segments) ? segments.map(s => ({ ...s })) : [];
  const none = { segments: segs, applied: 0 };
  if (!segs.length) return none;
  let raw = String(reply == null ? '' : reply).trim();
  if (!raw) return none;
  raw = raw.replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '').trim();
  const cands = [raw];
  const iObj = raw.indexOf('{'), iArr = raw.indexOf('[');
  if (iObj >= 0 && raw.lastIndexOf('}') > iObj) cands.push(raw.slice(iObj, raw.lastIndexOf('}') + 1));
  if (iArr >= 0 && raw.lastIndexOf(']') > iArr) cands.push(raw.slice(iArr, raw.lastIndexOf(']') + 1));
  let data = null;
  for (const c of cands) { try { data = JSON.parse(c); break; } catch (e) {} }
  if (!data) return none;
  const items = Array.isArray(data) ? data : (Array.isArray(data.items) ? data.items : (Array.isArray(data.segments) ? data.segments : null));
  if (!items) return none;
  const used = new Set();
  let applied = 0;
  items.forEach((it, k) => {
    if (!it || typeof it !== 'object') return;
    let idx = Number(it.i != null ? it.i : (it.index != null ? it.index : NaN));
    if (!Number.isFinite(idx)) { if (items.length === segs.length) idx = k + 1; else return; }
    if (idx >= 1 && idx <= segs.length) idx -= 1;
    else if (idx === 0) idx = 0;   // 0 基 index 兼容
    else return;
    if (used.has(idx)) return;
    used.add(idx);
    const title = cleanStr(it.title, 80);
    const summary = cleanStr(it.summary, 400);
    if (title) { segs[idx].title = title; applied++; }
    if (summary) segs[idx].summary = summary;
  });
  return { segments: segs, applied };
}

// ===== 高亮 / 批注 =====
function upsertHighlight(notes, hl) {
  const base = normalizeNotes(notes);
  const p = (hl && typeof hl === 'object') ? hl : {};
  const st = Number(p.startMs), ed = Number(p.endMs);
  if (!Number.isFinite(st) || !Number.isFinite(ed) || st < 0 || ed < st) return { ok: false, reason: '高亮时间范围非法' };
  const text = cleanStr(p.text, MAX_TEXT), note = cleanStr(p.note, MAX_TEXT);
  if (!text && !note) return { ok: false, reason: '高亮文本与批注不能都为空' };
  const color = COLORS.includes(p.color) ? p.color : 'yellow';
  const para = Number.isFinite(Number(p.para)) && Number(p.para) >= 0 ? Math.round(Number(p.para)) : null;
  const id = cleanStr(p.id, 40).replace(/[^\w-]/g, '');
  if (id) {
    const i = base.highlights.findIndex(h => h.id === id);
    if (i < 0) return { ok: false, reason: '高亮不存在（可能已被删除）' };
    const item = { ...base.highlights[i], startMs: Math.round(st), endMs: Math.round(ed), text, note, color, at: Date.now() };
    if (para != null) item.para = para; else delete item.para;
    base.highlights[i] = item;
    base.highlights.sort((a, b) => (a.para != null || b.para != null ? (a.para == null ? 0 : a.para) - (b.para == null ? 0 : b.para) : 0) || a.startMs - b.startMs || a.endMs - b.endMs);
    return { ok: true, notes: base, highlight: item };
  }
  if (base.highlights.length >= MAX_HIGHLIGHTS) return { ok: false, reason: '高亮数量已达上限（' + MAX_HIGHLIGHTS + '）' };
  let nid = 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  while (base.highlights.some(h => h.id === nid)) nid += Math.random().toString(36).slice(2, 4);
  const item = { id: nid, startMs: Math.round(st), endMs: Math.round(ed), text, note, color, at: Date.now() };
  if (para != null) item.para = para;
  base.highlights.push(item);
  base.highlights.sort((a, b) => (a.para != null || b.para != null ? (a.para == null ? 0 : a.para) - (b.para == null ? 0 : b.para) : 0) || a.startMs - b.startMs || a.endMs - b.endMs);
  return { ok: true, notes: base, highlight: item };
}
function removeHighlight(notes, id) {
  const base = normalizeNotes(notes);
  const key = String(id || '');
  const before = base.highlights.length;
  base.highlights = base.highlights.filter(h => h.id !== key);
  if (base.highlights.length === before) return { ok: false, reason: '高亮不存在' };
  return { ok: true, notes: base };
}
function searchHighlights(notes, q) {
  const base = normalizeNotes(notes);
  const kw = String(q == null ? '' : q).trim().toLowerCase();
  if (!kw) return base.highlights;
  return base.highlights.filter(h => (h.text || '').toLowerCase().includes(kw) || (h.note || '').toLowerCase().includes(kw));
}
function exportHighlightsMd(notes, opts = {}) {
  const base = normalizeNotes(notes);
  const title = cleanStr(opts.title, 120) || '阅读笔记';
  if (!base.highlights.length) return '';
  const out = ['# 高亮与批注 · ' + title, ''];
  for (const h of base.highlights) {
    const loc = opts.kind === 'article'
      ? (h.para != null ? '第 ' + (h.para + 1) + ' 段' : '▸')
      : '[' + formatTime(h.startMs) + ' – ' + formatTime(h.endMs) + ']';
    out.push('- **' + loc + '** ' + (h.text || '').replace(/\n+/g, ' '));
    if (h.note) out.push('  - 批注：' + h.note.replace(/\n+/g, ' '));
  }
  out.push('');
  return out.join('\n');
}

// ===== Side 问答：拼 prompt（问题在前，ai.run 截断时问题永不被截掉）+ 解析回答引用 =====
function questionTerms(q) {
  const s = String(q || '').toLowerCase();
  const terms = new Set();
  for (const w of s.match(/[a-z0-9_]{2,}/g) || []) terms.add(w);
  const cjk = (s.match(/[\u3400-\u9fff]+/g) || []).join('|');
  for (const seg of cjk.split('|')) {
    if (seg.length === 1) continue;
    for (let i = 0; i + 1 < seg.length; i++) terms.add(seg.slice(i, i + 2));
    if (seg.length >= 2) terms.add(seg);
  }
  return [...terms].slice(0, 60);
}
function buildAskPrompt({ question, cues, outline, maxChars = 14000 }) {
  const q = cleanStr(question, 500);
  const list = (Array.isArray(cues) ? cues : [])
    .map(c => ({ start: Math.max(0, Number(c && c.start) || 0), src: String(c && c.src != null ? c.src : '').replace(/\s+/g, ' ').trim() }))
    .filter(c => c.src);
  const lines = list.map(c => '[' + formatTime(c.start) + '] ' + c.src);
  const budget = Math.max(1000, Number(maxChars) || 14000);
  let picked;
  const totalLen = lines.reduce((s, x) => s + x.length + 1, 0);
  if (totalLen <= budget) picked = lines;
  else {
    const terms = questionTerms(q);
    const scored = lines.map((ln, i) => {
      const low = ln.toLowerCase();
      let s = 0;
      for (const t of terms) if (low.includes(t)) s += t.length >= 2 ? 2 : 1;
      return { i, s };
    });
    const top = scored.filter(x => x.s > 0).sort((a, b) => b.s - a.s || a.i - b.i).slice(0, 60).map(x => x.i);
    const keep = new Set();
    for (const i of top) for (let k = Math.max(0, i - 1); k <= Math.min(lines.length - 1, i + 1); k++) keep.add(k);
    if (!keep.size) for (let k = 0; k < Math.min(lines.length, 40); k++) keep.add(k);
    picked = [];
    let used = 0;
    for (const i of [...keep].sort((a, b) => a - b)) {
      if (used + lines[i].length + 1 > budget) continue;
      picked.push(lines[i]); used += lines[i].length + 1;
    }
  }
  const segs = (outline && Array.isArray(outline.segments)) ? outline.segments : [];
  const outl = segs.length ? '视频大纲（仅供参考）：\n' + segs.map((s, i) => (i + 1) + '. [' + formatTime(s.startMs) + '] ' + (s.title || '')).join('\n') + '\n\n' : '';
  return '问题：' + q + '\n\n' + outl + '带时间戳字幕：\n' + picked.join('\n');
}
function parseCitations(text) {
  const out = []; const seen = new Set();
  const re = /\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/g; let m;
  while ((m = re.exec(String(text || '')))) {
    const label = m[0].slice(1, -1);
    if (seen.has(label)) continue;
    seen.add(label);
    let ms;
    if (m[3] != null) {
      if (Number(m[2]) >= 60) continue;
      ms = ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000;
    } else {
      if (Number(m[2]) >= 60) continue;
      ms = (Number(m[1]) * 60 + Number(m[2])) * 1000;
    }
    out.push({ label, startMs: ms });
  }
  return out;
}
function appendQa(notes, q, a) {
  const base = normalizeNotes(notes);
  const qq = cleanStr(q, 500), aa = cleanStr(a, 8000);
  if (!qq || !aa) return base;
  base.qa.push({ q: qq, a: aa, at: Date.now() });
  while (base.qa.length > MAX_QA) base.qa.shift();
  return base;
}

module.exports = {
  MAX_HIGHLIGHTS, MAX_SEGMENTS, MAX_QA, COLORS, SEG_TARGET_MS,
  notesPathFor, formatTime, emptyNotes, normalizeNotes, loadNotes, saveNotes, writeAtomic,
  generateOutline, upsertHighlight, removeHighlight, searchHighlights, exportHighlightsMd,
  questionTerms, buildAskPrompt, parseCitations, appendQa,
  buildOutlineAiPrompt, parseOutlineAi,
};
