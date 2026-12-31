// V08-05 阅读器 IPC（9 条通道）：
//   reader:open（媒体/字幕 → 当前句列表 + <base>.notes.json 笔记）、reader:saveNotes（全量保存，如大纲分段截图回写）、
//   reader:genOutline（规则式时间戳大纲：30 分钟素材 8–15 段；设置 readerAiOutline 开且 AI 就绪时用 AI 写标题/摘要，失败回退）、
//   reader:hlSave / reader:hlDel（高亮批注增删改）、reader:ask（Side 问答：问题在前 + 时间戳字幕节选走 ai.run('readerAsk')，回答引用 [mm:ss] 解析，问答落 notes.qa）、
//   reader:shot（ffmpeg 按时间点抽帧到 <base>.shots/）、reader:exportHl（导出 <base>.highlights.md）、
//   reader:list（独立阅读页文档列表：下载目录内的字幕/转写文稿与存档文章 article.md）
// 存档文章（<目录>/article.md + meta.json + assets/）与字幕统一走阅读页：文章以正文段落号锚高亮，禁用大纲/截图，问答走文章正文。
// 全部限定下载目录内文件（insideOutDir）。高亮/批注保存时自动同步 <base>.highlights.md 到全文索引（prune:false，可被媒体库搜索到）。
// 纯 Node（不顶层 require electron），单测可直接 configure(ctx) + registerIpc(fake) 调 handler。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const outline = require('./outline');
const subwork = require('./subwork');
const readerArticle = require('./reader_article');
const ai = require('./ai');

let _getCtx = null;
function configure(getCtx) { _getCtx = getCtx; }
function ctx() {
  if (!_getCtx) throw new Error('ipc_reader 未 configure（main.js 启动序错误）');
  return _getCtx();
}

// V08-05 修：notes 名直接由 subwork.baseStem 拼出。旧写法先把 base 再丢给 notesPathFor，
// 后者会再剥一次「最后一个扩展名」——带点文件名（如 my.lecture.2024.srt）会被剥成 my.lecture.notes.json 串号。
function notesPathOf(ro) { return subwork.baseStem(ro.srtPath) + '.notes.json'; }
function highlightsMdPathOf(ro) { return subwork.baseStem(ro.srtPath) + '.highlights.md'; }
function titleOf(ro) { return ro.kind === 'article' ? (ro.title || path.basename(path.dirname(ro.srtPath))) : path.basename(ro.mediaPath || ro.srtPath).replace(/\.[^.]+$/, ''); }

// 独立阅读页文档列表：扫下载目录（深度≤5、最多 500 个目录/300 条）里的 *.srt 与存档文章 article.md；
// 字幕按 baseStem 去重（同一视频 zh/en 只留一条），文章按目录去重。
const MEDIA_EXTS = ['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.m4a', '.mp3', '.wav', '.flac', '.aac', '.ogg', '.opus'];
function readMeta(dir) {
  try { const m = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); return m && typeof m === 'object' ? m : {}; } catch (e) { return {}; }
}
function listDocs(root, kw) {
  const items = [];
  const seenBase = new Set();
  const seenPath = new Set();
  const stack = [{ dir: root, depth: 0 }];
  let visited = 0;
  const MAX_DIRS = 500, MAX_ITEMS = 300, MAX_DEPTH = 5;
  while (stack.length && visited < MAX_DIRS && items.length < MAX_ITEMS) {
    const cur = stack.pop();
    visited++;
    let ents = [];
    try { ents = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch (e) { continue; }
    const byLower = new Map();
    const srts = [], articles = [];
    for (const d of ents) {
      const name = String(d.name || '');
      const full = path.join(cur.dir, name);
      if (d.isDirectory()) {
        if (cur.depth < MAX_DEPTH && !name.startsWith('.') && name !== 'node_modules' && !/\.shots$/i.test(name)) stack.push({ dir: full, depth: cur.depth + 1 });
        continue;
      }
      if (!d.isFile()) continue;
      byLower.set(name.toLowerCase(), full);
      if (/\.srt$/i.test(name)) srts.push(full);
      else if (/^article\.md$/i.test(name)) articles.push(full);
    }
    for (const srt of srts) {
      if (items.length >= MAX_ITEMS) break;
      const base = subwork.baseStem(srt);
      const key = base.toLowerCase();
      if (seenBase.has(key)) continue;
      seenBase.add(key);
      let mediaPath = '';
      for (const ext of MEDIA_EXTS) {
        const hit = byLower.get((path.basename(base) + ext).toLowerCase());
        if (hit) { mediaPath = hit; break; }
      }
      const notesFile = base + '.notes.json';
      let at = 0, hlCount = 0, segCount = 0, hasNotes = false;
      try { if (fs.statSync(notesFile).isFile()) { hasNotes = true; const n = outline.loadNotes(notesFile); if (n) { at = n.at || 0; hlCount = n.highlights.length; segCount = n.outline ? n.outline.segments.length : 0; } } } catch (e) {}
      const title = path.basename(base);
      items.push({ kind: 'subtitle', srtPath: srt, mediaPath, title, hasNotes, at, hlCount, segCount });
    }
    for (const artMd of articles) {
      if (items.length >= MAX_ITEMS) break;
      const pk = artMd.toLowerCase();
      if (seenPath.has(pk)) continue;
      seenPath.add(pk);
      const artDir = path.dirname(artMd);
      const notesFile = subwork.baseStem(artMd) + '.notes.json';
      let at = 0, hlCount = 0, hasNotes = false;
      try { if (fs.statSync(notesFile).isFile()) { hasNotes = true; const n = outline.loadNotes(notesFile); if (n) { at = n.at || 0; hlCount = n.highlights.length; } } } catch (e) {}
      const title = readerArticle.titleOf(readMeta(artDir), null, artDir);
      items.push({ kind: 'article', srtPath: artMd, mediaPath: '', title, hasNotes, at, hlCount, segCount: 0 });
    }
  }
  const k = String(kw == null ? '' : kw).trim().toLowerCase();
  const filtered = k ? items.filter(x => x.title.toLowerCase().includes(k)) : items;
  filtered.sort((a, b) => (b.at || 0) - (a.at || 0) || a.title.localeCompare(b.title));
  return { items: filtered, capped: visited >= MAX_DIRS || items.length >= MAX_ITEMS };
}

function registerIpc(ipcMain) {
  // 解析下载目录内文件 → 字幕/音视频 resolveOpen 或存档文章结果（统一错误文案）
  function resolveTarget(filePath) {
    let resolved = ctx().insideOutDir(filePath);
    if (!resolved) return { err: '只允许操作下载目录内的文件' };
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      const artMd = path.join(resolved, 'article.md');
      if (!fs.existsSync(artMd)) return { err: '目录里没有可阅读的 article.md' };
      resolved = artMd;
    }
    if (!fs.existsSync(resolved)) return { err: '文件不存在（可能已被删除）' };
    if (/^article\.md$/i.test(path.basename(resolved))) {
      const artDir = path.dirname(resolved);
      let md = '';
      try { md = fs.readFileSync(resolved, 'utf8'); } catch (e) { return { err: '读取文章失败：' + String((e && e.message) || e) }; }
      const meta = readMeta(artDir);
      const parsed = readerArticle.parseArticleMd(md, artDir);
      const title = readerArticle.titleOf(meta, parsed, artDir);
      return { ro: {
        kind: 'article', srtPath: resolved, mediaPath: '', cues: [], title,
        article: { title, info: readerArticle.metaOf(meta, md), md: md.slice(0, readerArticle.MAX_MD), blocks: parsed.blocks },
      } };
    }
    const ro = subwork.resolveOpen({ filePath: resolved, userData: ctx().userData });
    if (!ro.ok) return { err: ro.reason || '无法打开' };
    return { ro: { ...ro, kind: 'subtitle' } };
  }
  // 高亮/批注 → 自动写 <base>.highlights.md 并同步全文索引（空高亮则清理）；任何索引异常不影响笔记保存
  function syncHighlightsIndex(ro, notes) {
    const mdPath = highlightsMdPathOf(ro);
    const title = titleOf(ro);
    const c = ctx();
    try {
      const md = outline.exportHighlightsMd(notes, { title, kind: ro.kind });
      if (md) {
        outline.writeAtomic(mdPath, md);
        if (c.textindex && typeof c.textindex.reindex === 'function') {
          c.textindex.reindex([{ path: mdPath, title: title + ' · 高亮与批注', src: mdPath, key: mdPath }], { prune: false });
        }
      } else {
        try { if (fs.existsSync(mdPath)) fs.unlinkSync(mdPath); } catch (e) {}
        if (c.textindex && typeof c.textindex.removeDoc === 'function') c.textindex.removeDoc(mdPath);
      }
    } catch (e) {}
  }
  function persist(ro, notes) {
    const file = notesPathOf(ro);
    const sv = outline.saveNotes(file, notes);
    if (!sv.ok) return sv;
    syncHighlightsIndex(ro, sv.notes);
    return { ok: true, notes: sv.notes, file };
  }

  ipcMain.handle('reader:open', (e, { filePath } = {}) => {
    const t = resolveTarget(filePath);
    if (t.err) return { ok: false, reason: t.err };
    const ro = t.ro;
    const notesFile = notesPathOf(ro);
    const notes = outline.loadNotes(notesFile) || outline.emptyNotes();
    return {
      ok: true, kind: ro.kind, srtPath: ro.srtPath, mediaPath: ro.mediaPath || '', cues: ro.cues,
      notesFile, notes, title: titleOf(ro), article: ro.article || null,
    };
  });

  ipcMain.handle('reader:list', (e, { kw } = {}) => {
    const c = ctx();
    let root = '';
    try { root = String((typeof c.outDir === 'function' ? c.outDir() : c.outDir) || ''); } catch (err) { root = ''; }
    if (!root) return { ok: false, reason: '未配置下载目录' };
    let resolved = '';
    try { resolved = ctx().insideOutDir(root) || ''; } catch (err) { resolved = ''; }
    if (!resolved || !fs.existsSync(resolved)) return { ok: false, reason: '下载目录不存在' };
    const r = listDocs(resolved, kw);
    return { ok: true, dir: resolved, items: r.items, count: r.items.length, capped: r.capped };
  });

  ipcMain.handle('reader:saveNotes', (e, { filePath, notes } = {}) => {
    const t = resolveTarget(filePath);
    if (t.err) return { ok: false, reason: t.err };
    return persist(t.ro, notes);
  });

  ipcMain.handle('reader:genOutline', async (e, { filePath, cues, maxSegments } = {}) => {
    const t = resolveTarget(filePath);
    if (t.err) return { ok: false, reason: t.err };
    const ro = t.ro;
    if (ro.kind === 'article') return { ok: false, reason: '存档文章没有时间轴，不支持时间戳大纲' };
    const src = (Array.isArray(cues) && cues.length) ? cues : ro.cues;
    const gen = outline.generateOutline(src, { maxSegments });
    if (!gen.segments.length) return { ok: false, reason: '没有可用字幕句，无法生成大纲' };
    const c = ctx();
    let wantAi = false;
    try { wantAi = !!(c.settings && typeof c.settings.get === 'function' && c.settings.get().readerAiOutline); } catch (err) { wantAi = false; }
    let aiUsed = false, aiNote = '';
    if (wantAi) {
      const runAi = typeof c.aiRun === 'function' ? c.aiRun : null;
      if (!runAi) aiNote = '已开启 AI 写标题摘要，但还没配置 AI 接口——本次用规则式标题与摘要';
      else {
        try {
          const reply = await runAi('readerOutline', outline.buildOutlineAiPrompt(gen.segments, src));
          const parsed = outline.parseOutlineAi(reply, gen.segments);
          if (parsed.applied > 0) { gen.segments = parsed.segments; gen.ai = true; aiUsed = true; }
          else aiNote = 'AI 返回格式无法解析——已保留规则式标题与摘要';
        } catch (err) {
          aiNote = 'AI 写标题摘要失败，已回退规则式：' + String((err && err.message) || err).slice(0, 120);
        }
      }
    }
    const notes = outline.loadNotes(notesPathOf(ro)) || outline.emptyNotes();
    notes.outline = gen;
    const sv = persist(ro, notes);
    if (!sv.ok) return sv;
    return { ok: true, outline: sv.notes.outline, notes: sv.notes, count: sv.notes.outline.segments.length, file: sv.file, ai: aiUsed, aiNote };
  });

  ipcMain.handle('reader:hlSave', (e, { filePath, highlight } = {}) => {
    const t = resolveTarget(filePath);
    if (t.err) return { ok: false, reason: t.err };
    const ro = t.ro;
    const notes = outline.loadNotes(notesPathOf(ro)) || outline.emptyNotes();
    const r = outline.upsertHighlight(notes, highlight);
    if (!r.ok) return r;
    const sv = persist(ro, r.notes);
    if (!sv.ok) return sv;
    return { ok: true, notes: sv.notes, highlight: r.highlight, file: sv.file };
  });

  ipcMain.handle('reader:hlDel', (e, { filePath, id } = {}) => {
    const t = resolveTarget(filePath);
    if (t.err) return { ok: false, reason: t.err };
    const ro = t.ro;
    const notes = outline.loadNotes(notesPathOf(ro)) || outline.emptyNotes();
    const r = outline.removeHighlight(notes, id);
    if (!r.ok) return r;
    const sv = persist(ro, r.notes);
    if (!sv.ok) return sv;
    return { ok: true, notes: sv.notes, file: sv.file };
  });

  ipcMain.handle('reader:ask', async (e, { filePath, question, cues, outline: outl } = {}) => {
    const t = resolveTarget(filePath);
    if (t.err) return { ok: false, reason: t.err };
    const ro = t.ro;
    const q = String(question == null ? '' : question).trim();
    if (!q) return { ok: false, reason: '请先输入问题' };
    const c = ctx();
    const runAi = typeof c.aiRun === 'function'
      ? c.aiRun
      : (ai.ready() ? ((task, prompt) => ai.run(task, prompt, { fetchImpl: c._engineFetchImpl || undefined })) : null);
    if (!runAi) return { ok: false, reason: '请先在设置页配置 AI 接口（Side 问答用）' };
    const notes = outline.loadNotes(notesPathOf(ro)) || outline.emptyNotes();
    const srcCues = (Array.isArray(cues) && cues.length) ? cues : ro.cues;
    const prompt = ro.kind === 'article'
      ? readerArticle.buildArticleAskPrompt({ question: q, md: ro.article.md, maxChars: 14000 })
      : outline.buildAskPrompt({ question: q, cues: srcCues, outline: outl || notes.outline, maxChars: 14000 });
    let answer;
    try { answer = await runAi('readerAsk', prompt); }
    catch (err) { return { ok: false, reason: 'Side 问答失败：' + String((err && err.message) || err).slice(0, 300) }; }
    answer = String(answer == null ? '' : answer).trim();
    if (!answer) return { ok: false, reason: 'AI 返回为空' };
    const citations = outline.parseCitations(answer);
    const next = outline.appendQa(notes, q, answer);
    const sv = persist(ro, next);
    return { ok: true, answer, citations, notes: sv.ok ? sv.notes : next, file: sv.ok ? sv.file : '' };
  });

  ipcMain.handle('reader:shot', (e, { filePath, ms } = {}) => {
    const t = resolveTarget(filePath);
    if (t.err) return { ok: false, reason: t.err };
    const ro = t.ro;
    if (ro.kind === 'article') return { ok: false, reason: '存档文章没有时间轴，无法截图' };
    const media = ro.mediaPath;
    if (!media || !fs.existsSync(media)) return { ok: false, reason: '这个条目没有对应的音视频文件，无法截图' };
    const at = Math.max(0, Math.min(24 * 3600 * 1000, Math.round(Number(ms) || 0)));
    const dir = path.join(path.dirname(media), String(media).replace(/\.[^./\\]+$/, '').split(/[\\/]/).pop() + '.shots');
    const outPath = path.join(dir, 'shot-' + outline.formatTime(at).replace(/:/g, '-') + '.png');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { return { ok: false, reason: '无法创建截图目录：' + String((err && err.message) || err) }; }
    const c = ctx();
    const run = typeof c.ffmpegRun === 'function'
      ? c.ffmpegRun
      : (ff, args) => spawnSync(ff, args, { timeout: 30000, windowsHide: true, encoding: 'utf8' });
    let ff = '';
    if (typeof c.ffmpegRun !== 'function') {
      try { ff = (typeof c.enginePick === 'function' ? c.enginePick('ffmpeg') : '') || ''; } catch (e2) { ff = ''; }
      if (!ff) return { ok: false, reason: '未找到 ffmpeg，请先在设置页/引擎管理安装依赖' };
    }
    const args = ['-ss', (at / 1000).toFixed(3), '-i', media, '-frames:v', '1', '-y', outPath];
    let r;
    try { r = run(ff, args); } catch (err) { return { ok: false, reason: '截图失败：' + String((err && err.message) || err).slice(0, 200) }; }
    const okFile = r && !r.error && r.status === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0;
    if (!okFile) {
      const tail = String((r && r.stderr) || (r && r.error && r.error.message) || '').trim().slice(-160);
      return { ok: false, reason: '截图失败：' + (tail || ('ffmpeg 退出码 ' + (r && r.status))) };
    }
    try { if (typeof c.toastMsg === 'function') c.toastMsg('截图已保存 ✓ ' + path.basename(outPath)); } catch (e3) {}
    return { ok: true, path: outPath, dir, at };
  });

  ipcMain.handle('reader:exportHl', (e, { filePath, title } = {}) => {
    const t = resolveTarget(filePath);
    if (t.err) return { ok: false, reason: t.err };
    const ro = t.ro;
    const notes = outline.loadNotes(notesPathOf(ro)) || outline.emptyNotes();
    const md = outline.exportHighlightsMd(notes, { title: title || titleOf(ro), kind: ro.kind });
    if (!md) return { ok: false, reason: '还没有高亮或批注可导出' };
    const mdPath = highlightsMdPathOf(ro);
    try { outline.writeAtomic(mdPath, md); } catch (err) { return { ok: false, reason: '导出失败：' + String((err && err.message) || err) }; }
    syncHighlightsIndex(ro, notes);
    try { const c = ctx(); if (typeof c.toastMsg === 'function') c.toastMsg('高亮与批注已导出 ✓ ' + path.basename(mdPath)); } catch (e2) {}
    return { ok: true, path: mdPath, count: notes.highlights.length };
  });
}

module.exports = { configure, registerIpc, _notesPathOf: notesPathOf, _highlightsMdPathOf: highlightsMdPathOf };
