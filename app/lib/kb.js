// 知识库（2026-12-27 主人拍板）：把已有管道串成 RAG 闭环——
//   检索：textindex.js 2-gram 倒排（已有，转写稿 .txt/.srt、note.md、article.md 均已索引）
//   生成：lib/ai.js BYOK（已有，kbqa/kbnote 任务见 TASKS）
//   产物：知识笔记 .md 存 userData/知识库/<博主>/<标题>.md（Obsidian vault 兼容，默认关、手动触发）
// 本模块保持可单测的纯函数 + 一个 ask() 编排（ai/textindex 依赖可注入）。
'use strict';
const fs = require('fs');
const path = require('path');
const ai = require('./ai');
const textindex = require('./textindex');

// ---- 问答编排（P1）----
const KB_TOP_K = 6;          // 最多召回 6 篇
const KB_CHUNK_CHARS = 3000; // 每篇最多送 3000 字符
const KB_TOTAL_CHARS = 20000; // 组装总预算 < 24k（run() 前截保留问题）

// 读召回文档的原文片段（复用 search 的 256KB 上限读法；超出按头部 + 命中窗截取）
function readChunk(srcFile, q) {
  const cap = 256 * 1024;
  const fd = fs.openSync(srcFile, 'r');
  let text = '';
  try {
    const buf = Buffer.alloc(cap);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    text = buf.toString('utf-8', 0, n);
  } finally { fs.closeSync(fd); }
  if (text.length <= KB_CHUNK_CHARS) return text;
  // 长文稿：优先取首个命中位置附近窗口，无命中取头部
  const lower = text.toLowerCase(), ql = String(q || '').toLowerCase();
  let pos = lower.indexOf(ql);
  if (pos < 0) {
    // 退化：按查询 2-gram 找首个命中
    for (let i = 0; i + 1 < ql.length; i++) { pos = lower.indexOf(ql.slice(i, i + 2)); if (pos >= 0) break; }
  }
  if (pos < 0) pos = 0;
  const start = Math.max(0, Math.min(pos - 800, text.length - KB_CHUNK_CHARS));
  return (start > 0 ? '（节选）' : '') + text.slice(start, start + KB_CHUNK_CHARS);
}

// 组装 prompt：问题在最前（run() 前 24k 截断永不截掉问题），资料带编号供引用
function assemblePrompt(q, chunks) {
  const parts = ['问题：' + String(q || '').trim(), '', '资料：'];
  let used = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const block = '[' + (i + 1) + '] 来源 ' + (c.up || '未知作者') + ' · ' + (c.title || '') + '\n' + c.text;
    if (used + block.length > KB_TOTAL_CHARS) break;   // 超预算少送几篇，绝不截问题
    parts.push(block);
    used += block.length;
  }
  parts.push('', '只依据以上资料回答；资料不足就如实说明。');
  return parts.join('\n');
}

// ask：检索 → 组装 → BYOK 生成；deps 可注入（单测离线）
async function ask(q, k, opts = {}) {
  const query = String(q || '').trim();
  if (!query) return { ok: false, reason: '问题为空' };
  const hits = textindex.search(query, Math.max(1, Math.min(KB_TOP_K, Number(k) || KB_TOP_K)));
  if (!hits.length) return { ok: false, reason: '知识库中还没有可检索的文稿——先在档案抽屉里转写，转写完成会自动出现在这里', needSource: true };
  const fetchImpl = opts.fetchImpl;
  const chunks = [];
  const cites = [];
  for (const h of hits) {
    if (chunks.map(c => c.text).join('').length >= KB_TOTAL_CHARS) break;
    const doc = textindex.docFor(h.path) || {};
    const src = doc.src || (h.kind === 'filename' ? null : h.path);
    let text = h.snippet || '';
    if (src) { try { text = readChunk(src, query); } catch (e) { /* 读不到就用 snippet */ } }
    if (!text) continue;
    chunks.push({ up: h.up || doc.up || '', title: h.title || '', text });
    cites.push({ path: h.path, title: h.title || path.basename(h.path), up: h.up || '', snippet: h.snippet || '' });
  }
  if (!chunks.length) return { ok: false, reason: '命中文稿均无法读取原文', needSource: true };
  const answer = await ai.run('kbqa', assemblePrompt(query, chunks), { fetchImpl });
  return { ok: true, answer, cites };
}

// ---- 知识笔记（P2，默认关）----
const KB_NOTE_MAX_CHARS = 20000;   // 送 AI 的文字稿截断（run 内部还有 24k 闸）

// 纯函数：由文字稿生成笔记 Markdown（YAML 头，Obsidian properties 兼容）
function noteMarkdown(meta, text, noteBody, nowIso) {
  const esc = s => String(s || '').replace(/[\r\n]+/g, ' ').trim();
  const front = [
    '---',
    'title: ' + JSON.stringify(esc(meta.title)),
    'uploader: ' + JSON.stringify(esc(meta.up)),
    'site: ' + JSON.stringify(esc(meta.site)),
    'source: ' + JSON.stringify(esc(meta.srcPath)),
    'archived: ' + JSON.stringify(esc(meta.archived || '')),
    'generated: ' + JSON.stringify(String(nowIso || new Date().toISOString())),
    'tool: keepsake-kb',
    '---',
    '',
  ].join('\n');
  return front + String(noteBody || '').trim() + '\n';
}

// 文件名安全化（Windows 保留字符 + 控制字符）；重名由调用方加序号
function safeName(s, fallback) {
  let n = String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!n) n = fallback || '未命名';
  return n;
}

module.exports = { ask, readChunk, assemblePrompt, noteMarkdown, safeName, KB_TOP_K, KB_CHUNK_CHARS, KB_TOTAL_CHARS, KB_NOTE_MAX_CHARS };
