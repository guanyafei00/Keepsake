// V08-05 续：存档文章（<文章目录>/article.md + meta.json + assets/）并入独立阅读页的纯逻辑层。
// 零 electron / 零网络：只做 Markdown 分块、本地图片路径白名单、文章问答 prompt。
'use strict';
const path = require('path');
const { questionTerms } = require('./outline');

const MAX_MD = 2 * 1024 * 1024;   // 单篇上限 2MB
const MAX_BLOCKS = 1500;
const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

function clean(v, max = 4000) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}
// 只放行相对 <文章目录> 内的本地位图：拒绝绝对/协议/UNC/目录外与 svg/html
function safeImgPath(dir, rel) {
  let r = clean(rel, 600).split(/\s+/)[0].replace(/^[(<]+|[)>]+$/g, '');
  if (!r || /^[a-z][a-z0-9+.-]*:/i.test(r) || /^\/\//.test(r) || r.startsWith('/') || r.startsWith('\\')) return '';
  try { r = decodeURIComponent(r); } catch (e) {}
  const root = path.resolve(String(dir || ''));
  const full = path.resolve(root, r);
  if (full !== root && !full.startsWith(root + path.sep)) return '';
  if (!IMG_EXT.test(full)) return '';
  return full;
}
function inlineText(s) {
  return String(s || '')
    .replace(/!\[[^\]]*\]\([^)\n]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)\n]+\)/g, '$1')
    .replace(/[*_`~]{1,3}/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
function parseArticleMd(md, dir) {
  const raw = String(md == null ? '' : md).slice(0, MAX_MD).replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  const blocks = [];
  let title = '', buf = [];
  const push = (kind, text, src) => {
    if (blocks.length >= MAX_BLOCKS) return;
    const b = { kind, text: clean(text, 4000), para: blocks.length };
    if (src) b.src = src;
    blocks.push(b);
  };
  const flush = () => {
    const lines0 = buf; buf = [];
    const body = lines0.join('\n').trim();
    if (!body) return;
    // 整块是单张图片
    if (lines0.length === 1) {
      const m = /^\s*!\[([^\]]*)\]\(([^)\n]+)\)\s*$/.exec(body);
      if (m) {
        const src = safeImgPath(dir, m[2]);
        if (src) push('img', clean(m[1], 120) || '图片', src);
        return;
      }
    }
    const head = /^(#{1,6})\s+(.+)$/.exec(body);
    if (head) {
      const t = inlineText(head[2]);
      if (!t) return;
      if (head[1].length === 1 && !title) title = t;
      push(head[1].length <= 3 ? 'h' + head[1].length : 'h3', t);
      return;
    }
    if (/^>\s?/.test(body)) {
      const t = inlineText(lines0.map(x => x.replace(/^\s*>\s?/, '')).join(' '));
      if (t) push('quote', t);
      return;
    }
    if (/^\s*(?:[-*+]\s+|\d+[.)]\s+)/.test(body)) {
      const t = inlineText(lines0.map(x => x.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/, '')).join('；'));
      if (t) push('list', t);
      return;
    }
    const t = inlineText(body);
    if (t) push('p', t);
  };
  for (const ln of lines) {
    if (!ln.trim()) { flush(); continue; }
    buf.push(ln);
  }
  flush();
  return { title, blocks };
}
function titleOf(meta, parsed, dir) {
  return clean(meta && meta.title, 160) || (parsed && parsed.title) || path.basename(String(dir || '')).replace(/\.[^.]+$/, '');
}
function metaOf(meta, md) {
  const m = meta && typeof meta === 'object' ? meta : {};
  let url = clean(m.url, 600);
  if (!url) {
    const hit = /^>\s*原文[：:]\s*(\S+)/m.exec(String(md || ''));
    if (hit) url = clean(hit[1], 600);
  }
  return {
    author: clean(m.author, 120),
    publishTime: clean(m.publishTime, 80),
    url: /^https?:\/\//i.test(url) ? url : '',
  };
}
// 文章问答：问题在前（ai.run 截断时问题永不丢），超预算按问题词命中挑段落+邻段
function buildArticleAskPrompt({ question, md, maxChars = 14000 } = {}) {
  const q = clean(question, 500);
  const budget = Math.max(1000, Number(maxChars) || 14000);
  const paras = parseArticleMd(String(md == null ? '' : md).slice(0, MAX_MD), '').blocks
    .filter(b => b.kind !== 'img')
    .map(b => (b.kind === 'h1' || b.kind === 'h2' || b.kind === 'h3' ? '## ' : '') + b.text);
  let picked = paras;
  const total = paras.reduce((s, x) => s + x.length + 2, 0);
  if (total > budget) {
    const terms = questionTerms(q);
    const scored = paras.map((p, i) => {
      const low = p.toLowerCase(); let s = 0;
      for (const t of terms) if (low.includes(t)) s += t.length >= 2 ? 2 : 1;
      return { i, s };
    });
    const top = scored.filter(x => x.s > 0).sort((a, b) => b.s - a.s || a.i - b.i).slice(0, 60).map(x => x.i);
    const keep = new Set();
    for (const i of top) for (let k = Math.max(0, i - 1); k <= Math.min(paras.length - 1, i + 1); k++) keep.add(k);
    if (!keep.size) for (let k = 0; k < Math.min(paras.length, 40); k++) keep.add(k);
    picked = [];
    let used = 0;
    for (const i of [...keep].sort((a, b) => a - b)) {
      if (used + paras[i].length + 2 > budget) continue;
      picked.push(paras[i]); used += paras[i].length + 2;
    }
  }
  return '问题：' + q + '\n\n文章正文：\n' + picked.join('\n\n');
}

module.exports = { MAX_MD, MAX_BLOCKS, clean, safeImgPath, parseArticleMd, titleOf, metaOf, buildArticleAskPrompt };
