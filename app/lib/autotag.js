'use strict';
// V08-06 自动标签 + 结构化笔记（纯逻辑层，零 electron，单测直调）：
//  - 规则标签：站点/类型/关键词（离线可用，不耗 AI 调用）
//  - LLM 结构化笔记：标题+来源+自定义 Prompt+带引用锚点的原文（转写稿 [mm:ss] / 正文 [¶n]）
//  - 严格 JSON 解析：容忍代码块/首尾杂文；引用必须命中输入里真实存在的锚点，无效引用计数丢弃（引用可溯源）
//  - Markdown 渲染（写 <base>.struct.md 供全文检索与人读）、状态归一（失败可重试）
const outline = require('./outline');

const MAX_TAGS = 12;         // 单条目自动标签上限（规则 + AI 合并后）
const AI_TAGS_MAX = 8;       // AI 建议标签上限
const TAG_MAX = 12;          // 标签名最大字数
const MAX_SUMMARY = 200;
const MAX_POINT = 200;
const MAX_ENTITY = 60;
const MAX_POINTS = 8;
const MAX_ENTITIES = 8;
const MAX_PROMPT = 2000;
const MAX_SOURCE = 14000;

const RULE_KEYWORDS = [
  '教程', '课程', '访谈', '播客', '演讲', '讲座', '评测', '直播', '新闻', '游戏',
  '编程', '前端', '后端', '设计', '音乐', '电影', '纪录片', '财经', '健康', '科普',
  '复盘', '面试', '读书', '旅行', '美食', '摄影', '健身', 'AI', '副业',
  'tutorial', 'review', 'podcast', 'interview', 'vlog', 'coding', 'design', 'finance',
];
const SITE_LABEL = {
  bilibili: 'B站', xiaohongshu: '小红书', douyin: '抖音', kuaishou: '快手',
  youtube: 'YouTube', twitter: 'X', x: 'X', weixin: '公众号', zhihu: '知乎', weread: '微信读书',
};
const KIND_LABEL = { video: '视频', audio: '音频', image: '图片', article: '文章', text: '文稿' };

function cleanStr(v, max) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}
function cleanTag(v) {
  return cleanStr(String(v == null ? '' : v).replace(/^#+/, ''), TAG_MAX).replace(/^#+/, '').trim();
}

// ---- 规则标签（离线）：站点 + 类型 + 文件名/标题/正文前 4000 字命中的关键词（≤2 个）----
function ruleTags(meta) {
  const m = meta || {};
  const out = [];
  const add = s => { const t = cleanTag(s); if (t && !out.includes(t)) out.push(t); };
  const site = String(m.site || '').toLowerCase();
  if (SITE_LABEL[site]) add(SITE_LABEL[site]);
  if (KIND_LABEL[String(m.kind || '').toLowerCase()]) add(KIND_LABEL[String(m.kind || '').toLowerCase()]);
  const hay = (String(m.name || '') + ' ' + String(m.title || '') + ' ' + String(m.text || '').slice(0, 4000)).toLowerCase();
  // 2027-01-01 自查修复：ASCII 关键词按词边界匹配（旧实现 'ai' 会命中 main/email/detail 等英文词）
  const hitKw = k => {
    const kl = k.toLowerCase();
    if (/^[a-z0-9]+$/.test(kl)) return new RegExp('(?:^|[^a-z0-9])' + kl + '(?:$|[^a-z0-9])').test(hay);
    return hay.includes(kl);
  };
  let kw = 0;
  for (const k of RULE_KEYWORDS) {
    if (kw >= 2) break;
    if (hitKw(k)) { add(k); kw++; }
  }
  return out.slice(0, 4);
}

function mergeTags(rules, aiTags, max) {
  const cap = Math.max(1, Number(max) || MAX_TAGS);
  const out = [];
  const push = arr => {
    for (const raw of (Array.isArray(arr) ? arr : [])) {
      const t = cleanTag(raw);
      if (!t || out.includes(t)) continue;
      out.push(t);
      if (out.length >= cap) return true;
    }
    return false;
  };
  if (push(rules)) return out;
  push(aiTags);
  return out;
}

// ---- 原文锚点化：转写稿每句 [mm:ss]；纯文本每段 [¶n] ----
function fmtRef(ms) { return '[' + outline.formatTime(ms) + ']'; }

function formatSource({ cues, text } = {}) {
  if (Array.isArray(cues) && cues.length) {
    const refs = [];
    const lines = [];
    for (const c of cues) {
      const s = cleanStr(c && c.src != null ? c.src : (c && (c.text || c.dst)), 400);
      if (!s) continue;
      const start = Math.max(0, Math.round(Number(c && c.start) || 0));
      const label = fmtRef(start);
      if (refs.includes(label)) continue;   // 同秒复用同一锚点，防重复引用
      refs.push(label);
      lines.push(label + ' ' + s);
    }
    return { kind: 'transcript', text: lines.join('\n'), refs };
  }
  const raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
  if (!raw) return { kind: 'plain', text: '', refs: [] };
  const paras = [];
  for (const block of raw.split(/\n{2,}/)) {
    const t = cleanStr(block.replace(/\n+/g, ' '), 100000);
    if (!t) continue;
    if (t.length <= 240) paras.push(t);
    else for (let i = 0; i < t.length; i += 200) paras.push(t.slice(i, i + 200));
  }
  const refs = paras.map((_, i) => '[¶' + (i + 1) + ']');
  return { kind: 'plain', text: paras.map((p, i) => refs[i] + ' ' + p).join('\n'), refs };
}

// 构造 AI 用户消息（标题/来源/自定义要求在前，原文在后；超预算按行截断并只保留实际装入行的有效锚点）
function buildPayload({ title, site, uploader, cues, text, customPrompt, maxChars } = {}) {
  const cap = Math.max(1000, Math.min(40000, Number(maxChars) || MAX_SOURCE));
  const src = formatSource({ cues, text });
  const head = [];
  head.push('标题：' + (cleanStr(title, 120) || '（未命名）'));
  if (site) head.push('来源：' + cleanStr(site, 40));
  if (uploader) head.push('作者：' + cleanStr(uploader, 60));
  const cp = cleanStr(customPrompt, MAX_PROMPT);
  if (cp) head.push('用户自定义要求（优先遵守，但仍须输出规定 JSON 结构）：' + cp);
  const headText = head.join('\n');
  const lines = src.text ? src.text.split('\n') : [];
  let budget = cap - headText.length - 120;
  const kept = [];
  const refs = [];
  let truncated = false;
  for (const line of lines) {
    if (budget <= 0 || line.length > budget) { truncated = true; break; }
    kept.push(line);
    budget -= line.length + 1;
    const m = /^(\[[^\]]+\])/.exec(line);
    if (m) refs.push(m[1]);
  }
  if (kept.length) {
    head.push('', src.kind === 'transcript' ? '带时间戳转写稿（引用只能使用行首 [mm:ss] 锚点）：' : '正文（引用只能使用行首 [¶n] 锚点）：', ...kept);
  }
  return {
    user: head.join('\n'),
    sourceKind: src.kind,
    validRefs: refs,
    truncated,
    totalLines: lines.length,
    keptLines: kept.length,
    hasSource: !!src.text,
  };
}

// ---- 严格 JSON 解析 + 引用校验 ----
function extractJson(raw) {
  let s = String(raw == null ? '' : raw).trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const i = s.indexOf('{');
  const j = s.lastIndexOf('}');
  if (i >= 0 && j > i) s = s.slice(i, j + 1);
  try { return JSON.parse(s); } catch (e) {}
  try { return JSON.parse(s.replace(/,\s*([}\]])/g, '$1')); } catch (e) {}
  return null;
}

function _oneRef(r0) {
  const r = String(r0 == null ? '' : r0).trim().replace(/\s+/g, '');
  if (!r) return null;
  let m = /^\[?(\d{1,2}):(\d{2})(?::(\d{2}))?\]?$/.exec(r);
  if (m) {
    let ms;
    if (m[3] !== undefined) ms = (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
    else ms = (Number(m[1]) * 60 + Number(m[2])) * 1000;
    return fmtRef(ms);
  }
  m = /^\[?¶\s*(\d{1,4})\]?$/.exec(r);
  if (m) return '[¶' + Number(m[1]) + ']';
  if (/^\[[^\[\]]{1,24}\]$/.test(r)) return r;
  return null;
}
function normRefList(refs, validSet) {
  const arr = Array.isArray(refs) ? refs : (refs == null ? [] : [refs]);
  const out = [];
  let dropped = 0;
  const push = raw => {
    const label = _oneRef(raw);
    if (!label) { dropped++; return; }
    if (validSet.has(label)) { if (!out.includes(label)) out.push(label); }
    else dropped++;
  };
  for (const r0 of arr) {
    const raw = String(r0 == null ? '' : r0).trim();
    if (!raw) continue;
    // 2027-01-01 自查修复：一个字符串里可能塞多个锚点（[00:05][00:12] / [00:05], [00:12] / 00:05,00:12）
    // 2027-01-01 四心法修：单次扫描同时识别方括号锚点与裸时间戳/段落号，保持原文出现顺序，
    // 且连接词不计为丢弃引用（如 '00:05, [00:12]' / '[00:05] 和 00:20'）
    const parts = raw.includes('[')
      ? (raw.match(/\[[^\[\]]{1,24}\]|\b\d{1,2}:\d{2}(?::\d{2})?\b|¶\s*\d{1,4}/g) || [])
      : raw.split(/[,，;；\s]+/).filter(Boolean);
    if (!parts.length) { dropped++; continue; }
    for (const p of parts) push(p);
  }
  return { refs: out, dropped };
}

function parseStructOutput(raw, validRefs) {
  const validSet = validRefs instanceof Set ? validRefs : new Set(Array.isArray(validRefs) ? validRefs : []);
  const j = extractJson(raw);
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, reason: 'AI 返回的不是合法 JSON 对象' };
  const arrOf = v => (Array.isArray(v) ? v : (typeof v === 'string' && v.trim() ? v.split(/[,，、\s]+/) : []));
  // 2027-01-01 自查修复：points 若给成字符串（多行/编号列表），按行拆而不是按空白切碎
  const arrOfLines = v => (Array.isArray(v) ? v : (typeof v === 'string' && v.trim()
    ? v.split(/\r?\n+/).map(s => s.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim()).filter(Boolean)
    : []));
  const tagSrc = j.tags !== undefined ? j.tags : j.keywords;
  const tags = [];
  for (const t of arrOf(tagSrc)) {
    const x = cleanTag(t);
    if (x && !tags.includes(x)) tags.push(x);
    if (tags.length >= AI_TAGS_MAX) break;
  }
  const summary = cleanStr(j.summary !== undefined ? j.summary : j.abstract, MAX_SUMMARY);
  let droppedRefs = 0;
  const normItem = (it, textMax) => {
    if (it == null) return null;
    if (typeof it === 'string') { const text = cleanStr(it, textMax); return text ? { text, refs: [] } : null; }
    if (typeof it !== 'object') return null;
    const text = cleanStr(it.text !== undefined ? it.text : (it.point !== undefined ? it.point : (it.content !== undefined ? it.content : it.name)), textMax);
    if (!text) return null;
    const rf = it.refs !== undefined ? it.refs : (it.ref !== undefined ? it.ref : (it.cite !== undefined ? it.cite : (it.citations !== undefined ? it.citations : it.source)));
    const nr = normRefList(rf, validSet);
    droppedRefs += nr.dropped;
    return { text, refs: nr.refs };
  };
  const points = [];
  for (const it of arrOfLines(j.points !== undefined ? j.points : j.keyPoints)) {
    const p = normItem(it, MAX_POINT);
    if (p) points.push(p);
    if (points.length >= MAX_POINTS) break;
  }
  const entities = [];
  for (const it of arrOf(j.entities)) {
    if (typeof it === 'string') {
      const name = cleanStr(it, MAX_ENTITY);
      if (name) entities.push({ name, kind: '其他', refs: [] });
    } else if (it && typeof it === 'object') {
      const name = cleanStr(it.name !== undefined ? it.name : it.text, MAX_ENTITY);
      if (!name) continue;
      const rf = it.refs !== undefined ? it.refs : (it.ref !== undefined ? it.ref : (it.cite !== undefined ? it.cite : it.citations));
      const nr = normRefList(rf, validSet);
      droppedRefs += nr.dropped;
      entities.push({ name, kind: cleanStr(it.kind || it.type || '其他', 12) || '其他', refs: nr.refs });
    }
    if (entities.length >= MAX_ENTITIES) break;
  }
  if (!tags.length && !summary && !points.length && !entities.length) return { ok: false, reason: 'AI 未返回可用的结构化内容（tags/summary/points/entities 全空）' };
  const refs = points.reduce((n, p) => n + p.refs.length, 0) + entities.reduce((n, e) => n + e.refs.length, 0);
  return {
    ok: true, tags, summary, points, entities, droppedRefs,
    stats: { points: points.length, entities: entities.length, refs, droppedRefs, unrefPoints: points.filter(p => !p.refs.length).length },
  };
}

// ---- Markdown 渲染（落盘供全文检索 + 人读）----
function fmtDate(ts) {
  const d = new Date(Number(ts) || 0);
  if (isNaN(d.getTime()) || !ts) return '';
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function toMarkdown(note, meta) {
  const n = note && typeof note === 'object' ? note : {};
  const m = meta || {};
  const out = [];
  out.push('# ' + (cleanStr(m.title || n.title, 120) || '（未命名）') + ' · AI 结构化笔记');
  const info = [];
  if (m.uploader) info.push('作者：' + cleanStr(m.uploader, 60));
  if (m.site) info.push('来源：' + cleanStr(m.site, 40));
  if (n.model) info.push('模型：' + cleanStr(n.model, 80));
  if (n.at) info.push('生成于 ' + fmtDate(n.at));
  if (n.tags && n.tags.length) info.push('AI 标签：' + n.tags.join('、'));
  if (info.length) out.push('', '> ' + info.join(' · '));
  if (n.summary) out.push('', '## 摘要', '', cleanStr(n.summary, MAX_SUMMARY));
  if (n.points && n.points.length) {
    out.push('', '## 要点', '');
    for (const p of n.points) {
      const refs = (p.refs || []).join(' ');
      out.push('- ' + cleanStr(p.text, MAX_POINT) + (refs ? ' ' + refs : ''));
    }
  }
  if (n.entities && n.entities.length) {
    out.push('', '## 实体', '');
    for (const e of n.entities) {
      const refs = (e.refs || []).join(' ');
      out.push('- **' + cleanStr(e.name, MAX_ENTITY) + '**（' + cleanStr(e.kind || '其他', 12) + '）' + (refs ? ' ' + refs : ''));
    }
  }
  out.push('');
  return out.join('\n');
}

// ---- 自动标签/笔记状态（userData/auto-tags-state.json）----
function emptyState() { return { v: 1, entries: {} }; }
function normState(raw) {
  const out = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const src = (raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries)) ? raw.entries : {};
  for (const k of Object.keys(src)) {
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;   // 2027-01-01 自查：防状态文件原型键污染
    const r = src[k];
    if (!r || typeof r !== 'object') continue;
    out.entries[k] = {
      status: r.status === 'error' ? 'error' : 'ok',
      at: Number(r.at) || 0,
      error: cleanStr(r.error, 300),
      tags: Array.isArray(r.tags) ? r.tags.map(cleanTag).filter(Boolean).slice(0, MAX_TAGS) : [],
      ai: !!r.ai,
      model: cleanStr(r.model, 80),
      refs: Math.max(0, Math.floor(Number(r.refs) || 0)),
      droppedRefs: Math.max(0, Math.floor(Number(r.droppedRefs) || 0)),
      attempts: Math.max(0, Math.floor(Number(r.attempts) || 0)),
      note: cleanStr(r.note, 200),
    };
  }
  return out;
}

module.exports = {
  MAX_TAGS, AI_TAGS_MAX, TAG_MAX, MAX_SUMMARY, MAX_POINT, MAX_ENTITY, MAX_POINTS, MAX_ENTITIES, MAX_PROMPT, MAX_SOURCE,
  RULE_KEYWORDS, cleanStr, cleanTag, ruleTags, mergeTags, fmtRef, formatSource, buildPayload, extractJson,
  normRefList, parseStructOutput, toMarkdown, fmtDate, emptyState, normState,
};
