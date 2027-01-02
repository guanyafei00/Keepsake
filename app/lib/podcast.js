// V09-04 通用订阅增强：JSON Feed 解析 + 播客（enclosure 音频）识别 + 「只保留最新 N 期」清理。
// 设计口径：
//   - RSS 2.0 与 Atom 的基础解析仍以 subs.parseFeed 为准（单一事实源），本模块只补「通用订阅」新增的三块：
//       ① JSON Feed（jsonfeed.org v1.1）：纯 JSON，无 XML 块可正则切——需结构化解析。
//       ② 播客识别：条目带音频直链（RSS <enclosure> / Atom <link rel="enclosure"> / JSON Feed attachments）。
//       ③ 保留 N 期：播客订阅只留最新 N 期音频，超出的进回收站（绝不 rm 用户文件）。
//   - 条目统一结构：{ id, type:'feed', text, url, podcast?, audioUrl?, audioMime?, publishedAt? }，
//     与 subs.parseFeed 的产出同构——上层（订阅检查/入队）无需分支。
//   - 纯函数、无 IO、无 electron 依赖：解析与清理决策都可离线单测。
'use strict';
const path = require('path');

// ---------- 通用：XML 实体与标签文本 ----------

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return m; } })
    .replace(/&#(\d+);/g, (m, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return m; } })
    .replace(/&(amp|lt|gt|quot|apos);/g, (m, n) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[n]));
}

function xmlTagText(block, tag) {
  const m = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)<\\/' + tag + '>', 'i').exec(block);
  if (!m) return '';
  let v = m[1].trim();
  const cd = /^<!\[CDATA\[([\s\S]*)\]\]>$/i.exec(v);
  if (cd) v = cd[1];
  v = v.replace(/<[^>]+>/g, ' ');
  return decodeXmlEntities(v).replace(/\s+/g, ' ').trim();
}

// Atom 的 <link> 是属性形态且可能多个（rel=self/alternate/enclosure）：
// 取指定 rel 的 href；无 rel 的按 alternate 优先。
function atomLinkHref(block, wantRel) {
  const re = /<link\b([^>]*)>/gi;
  let m, fallback = '';
  while ((m = re.exec(block))) {
    const hrefM = /\bhref=["']([^"']*)["']/i.exec(m[1]);
    if (!hrefM) continue;
    const relM = /\brel=["']([^"']*)["']/i.exec(m[1]);
    const rel = ((relM && relM[1]) || '').trim().toLowerCase();
    const href = decodeXmlEntities(hrefM[1]).trim();
    if (!href) continue;
    if (wantRel) { if (rel === wantRel) return href; continue; }
    if (!rel || rel === 'alternate') return href;
    if (!fallback) fallback = href;
  }
  return fallback;
}

// ---------- 播客判定 ----------

// 只有 audio/* 才是播客（video/mpeg、application/pdf 等一律不算）
function isAudioMime(mime) {
  const m = String(mime || '').trim().toLowerCase().split(';')[0];
  return m.startsWith('audio/');
}

// ---------- JSON Feed（jsonfeed.org v1.1） ----------

// 看起来像 JSON Feed 吗：解析成功且带 version/items 或 items 数组
function looksLikeJsonFeed(text) {
  const s = String(text || '').trim().replace(/^\uFEFF/, '');
  if (!s.startsWith('{')) return false;
  try {
    const j = JSON.parse(s);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return false;
    if (Array.isArray(j.items)) return true;
    return typeof j.version === 'string' && /jsonfeed/i.test(j.version);
  } catch (e) { return false; }
}

// JSON Feed → 统一条目结构
function parseJsonFeed(text) {
  const s = String(text || '').trim().replace(/^\uFEFF/, '');
  let j;
  try { j = JSON.parse(s); }
  catch (e) { throw new Error('JSON Feed 解析失败：文件不是合法 JSON（' + String((e && e.message) || e).slice(0, 60) + '）'); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('JSON Feed 解析失败：顶层不是对象');
  if (!Array.isArray(j.items)) throw new Error('JSON Feed 解析失败：缺少 items 条目数组（可能不是 JSON Feed）');
  const items = [];
  for (const it of (j.items || [])) {
    if (!it || typeof it !== 'object') continue;
    // 播客附件先取：与 RSS/Atom 逐块口径一致——有些播客条目只有音频直链、没有文章链接，
    // 这类条目以音频直链为 url，不能整条跳过（否则该期永远下不到）。
    let audioUrl = '', audioMime = '';
    const atts = Array.isArray(it.attachments) ? it.attachments : [];
    for (const a of atts) {
      if (!a || typeof a !== 'object') continue;
      if (!isAudioMime(a.mime_type)) continue;
      const au = typeof a.url === 'string' ? a.url.trim() : '';
      if (!au) continue;
      audioUrl = au;
      audioMime = String(a.mime_type || 'audio/mpeg');
      break;
    }
    // 条目链接：url 优先；无 url 时音频直链兜底，再不行 id 是 URL 形态时当链接用
    let url = typeof it.url === 'string' ? it.url.trim() : '';
    let id = typeof it.id === 'string' ? it.id.trim() : '';
    if (!url && audioUrl) url = audioUrl;
    if (!url && id && /^[a-z][a-z0-9+.-]*:\/\//i.test(id)) url = id;
    if (!id) id = url;
    if (!url) continue;   // 无链接也无音频的条目无法下载，诚实跳过
    const item = {
      id,
      type: 'feed',
      text: (typeof it.title === 'string' && it.title.trim()) || '未命名文章',
      url,
      podcast: !!audioUrl,   // 显式布尔：非播客条目也带该字段，避免调用方判 undefined
    };
    if (it.date_published) item.publishedAt = String(it.date_published);
    else if (it.date_modified) item.publishedAt = String(it.date_modified);
    if (audioUrl) { item.audioUrl = audioUrl; item.audioMime = audioMime; }
    items.push(item);
  }
  if (!items.length) throw new Error('JSON Feed 里没有可下载的条目（条目均缺链接）');
  // 同 id 去重（与 XML feed 同口径：同文章多分类只入队一次）
  const seen = new Set();
  const uniq = items.filter(it => !seen.has(it.id) && seen.add(it.id));
  uniq.feedTitle = (typeof j.title === 'string' && j.title.trim()) || null;
  return uniq;
}

// ---------- RSS / Atom 的 enclosure 识别 ----------

// 单个条目块里的音频 enclosure（只认 audio/*）。
// useAtom：Atom 走 <link rel="enclosure" href type>；RSS 走 <enclosure url type>。
// 返回 { podcast:true, audioUrl, audioMime } 或 null（非播客条目）。
// 逐块解析的意义：调用方按块解析条目时能 1:1 对上——整份 feed 一次性解析再按下标
// 合并会错位（无文章链接的条目被跳过 → 两数组长度不同 → 播客标记挂到别的条目上）。
function enclosureOfBlock(block, useAtom) {
  const b = String(block || '');
  let audioUrl = '', audioMime = '';
  if (useAtom) {
    // Atom：<link rel="enclosure" type="audio/mpeg" href="..."/>
    const re = /<link\b([^>]*)>/gi;
    let m;
    while ((m = re.exec(b))) {
      const attrs = m[1];
      const relM = /\brel=["']([^"']*)["']/i.exec(attrs);
      const rel = ((relM && relM[1]) || '').trim().toLowerCase();
      if (rel !== 'enclosure') continue;
      const hrefM = /\bhref=["']([^"']*)["']/i.exec(attrs);
      if (!hrefM) continue;
      const typeM = /\btype=["']([^"']*)["']/i.exec(attrs);
      const mime = typeM ? String(typeM[1]) : '';
      // 无 type 属性时按扩展名兜底判断（.mp3/.m4a/.ogg/.opus/.wav）
      const guessed = mime || guessAudioMime(hrefM[1]);
      if (!isAudioMime(guessed)) continue;
      audioUrl = decodeXmlEntities(hrefM[1]).trim();
      audioMime = guessed;
      break;
    }
  } else {
    // RSS：<enclosure url="..." type="audio/mpeg" length="..."/>
    const m = /<enclosure\b([^>]*)>/i.exec(b);
    if (m) {
      const attrs = m[1];
      const urlM = /\burl=["']([^"']*)["']/i.exec(attrs);
      const typeM = /\btype=["']([^"']*)["']/i.exec(attrs);
      const mime = typeM ? String(typeM[1]) : '';
      const guessed = mime || (urlM ? guessAudioMime(urlM[1]) : '');
      if (urlM && isAudioMime(guessed)) {
        audioUrl = decodeXmlEntities(urlM[1]).trim();
        audioMime = guessed;
      }
    }
  }
  return audioUrl ? { podcast: true, audioUrl, audioMime } : null;
}

// 在 XML feed 文本里找出各条目块的音频 enclosure（只认 audio/*）。
// 返回与条目块一一对应的数组：非播客条目为 null（保留位置以便按下标合并回条目）。
// 注意：按下标合并的前提是调用方的条目数组长度与此一致；解析方跳过条目时
// 请改用逐块口径（enclosureOfBlock），避免下标错位。
function parseFeedEnclosure(xml) {
  const text = String(xml || '').replace(/^\uFEFF/, '');
  const rssItems = text.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  const atomEntries = text.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  const useAtom = atomEntries.length > rssItems.length;
  const blocks = useAtom ? atomEntries : rssItems;
  const out = [];
  for (const b of blocks) out.push(enclosureOfBlock(b, useAtom));
  return out;
}

// 无 MIME 时的扩展名兜底（保守：只认明确音频扩展名）
function guessAudioMime(u) {
  const s = String(u || '').split(/[?#]/)[0].toLowerCase();
  if (/\.mp3$/.test(s)) return 'audio/mpeg';
  if (/\.m4a$|\.mp4a$/.test(s)) return 'audio/mp4';
  if (/\.aac$/.test(s)) return 'audio/aac';
  if (/\.ogg$|\.oga$/.test(s)) return 'audio/ogg';
  if (/\.opus$/.test(s)) return 'audio/opus';
  if (/\.wav$/.test(s)) return 'audio/wav';
  if (/\.flac$/.test(s)) return 'audio/flac';
  return '';
}

// 把 enclosure 结果按条目顺序合并回条目数组（顺序对齐：parseFeed 产出的条目序）
function mergeEnclosure(items, enclosures) {
  const out = (items || []).map(it => Object.assign({}, it));
  for (let i = 0; i < out.length; i++) {
    const e = (enclosures || [])[i];
    if (!e) continue;
    out[i].podcast = true;
    out[i].audioUrl = e.audioUrl;
    out[i].audioMime = e.audioMime;
  }
  return out;
}

// ---------- 保留最新 N 期 ----------

// 音频扩展名（与 storage.kindOf 的 audio 口径一致）：播客音频本体
const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.opus']);

// 「期」的分组：同一目录下同 stem（不含扩展名）的文件属同一期——
// 音频本体 + 同名 .srt/.vtt 字幕 + .nfo + 封面图。只删音频会留下孤儿字幕/元数据。
// files 需为 [{path, mtime, size}]；isAudio 可注入（单测用假数据）。
function groupEpisodes(files, { isAudio } = {}) {
  const audioTest = typeof isAudio === 'function' ? isAudio : (p => AUDIO_EXTS.has(path.extname(String(p || '')).toLowerCase()));
  const groups = new Map();
  for (const f of (Array.isArray(files) ? files : [])) {
    if (!f || !f.path) continue;
    const dir = path.dirname(String(f.path));
    const base = path.basename(String(f.path));
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const key = dir + ' ' + stem;
    let g = groups.get(key);
    if (!g) { g = { key, dir, stem, files: [], audio: null, mtime: 0 }; groups.set(key, g); }
    g.files.push(f);
    const mtime = Number(f.mtime) || 0;
    if (mtime > g.mtime) g.mtime = mtime;
    if (!g.audio && audioTest(f.path)) g.audio = f;
  }
  const out = [...groups.values()];
  // 只有含音频的才算「一期」（纯字幕/元数据残片不算，避免把无关文件算进期数）
  return out.filter(g => !!g.audio).sort((a, b) => b.mtime - a.mtime);
}

// 保留最新 N 期：episodes 按「新→旧」排序（groupEpisodes 已排好序）。
// N=0 或非法 → 不限制（remove 为空）；期数不足 N → 不清。
function selectKeepLatestEpisodes({ episodes, keepLatestN }) {
  const n = Math.floor(Number(keepLatestN));
  const eff = Number.isFinite(n) && n > 0 ? n : 0;
  const list = Array.isArray(episodes) ? episodes.filter(Boolean) : [];
  if (!eff) return { keepLatestN: 0, keep: list, remove: [], skipped: true };
  if (list.length <= eff) return { keepLatestN: eff, keep: list, remove: [], skipped: true };
  return { keepLatestN: eff, keep: list.slice(0, eff), remove: list.slice(eff), skipped: false };
}

// 只保留最新 N 期：超出部分走回收站（trash 回调），绝不直接 rm 用户文件。
// files 需按「从新到旧」排序（调用方按文件时间排）。
// keepLatestN：0 = 不限制；非法值（负数/非数字）按 0（不限制）处理。
function pruneKeepLatest({ files, keepLatestN, trash }) {
  const n = Math.floor(Number(keepLatestN));
  const eff = Number.isFinite(n) && n > 0 ? n : 0;
  const list = Array.isArray(files) ? files.filter(Boolean) : [];
  const out = { keepLatestN: eff, removed: 0, kept: list.length, failed: [], skipped: true };
  if (!eff) return out;               // 不限制 → 不做任何清理
  if (list.length <= eff) return out; // 不足 N 期 → 不清理
  const victims = list.slice(eff);
  for (const f of victims) {
    let ok = false;
    try {
      if (typeof trash === 'function') ok = trash(f) !== false;
      else ok = false;
    } catch (e) { ok = false; }
    if (ok) out.removed++;
    else out.failed.push(f);
  }
  out.kept = list.length - out.removed;
  out.skipped = false;
  return out;
}

module.exports = {
  parseJsonFeed, looksLikeJsonFeed, parseFeedEnclosure, enclosureOfBlock, mergeEnclosure,
  pruneKeepLatest, isAudioMime, guessAudioMime, decodeXmlEntities, xmlTagText, atomLinkHref,
  groupEpisodes, selectKeepLatestEpisodes, AUDIO_EXTS,
};
