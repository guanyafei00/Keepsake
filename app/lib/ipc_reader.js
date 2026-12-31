// V08-05 阅读器 IPC（8 条通道）：
//   reader:open（媒体/字幕 → 当前句列表 + <base>.notes.json 笔记）、reader:saveNotes（全量保存，如大纲分段截图回写）、
//   reader:genOutline（规则式时间戳大纲：30 分钟素材 8–15 段）、reader:hlSave / reader:hlDel（高亮批注增删改）、
//   reader:ask（Side 问答：问题在前 + 时间戳字幕节选走 ai.run('readerAsk')，回答引用 [mm:ss] 解析，问答落 notes.qa）、
//   reader:shot（ffmpeg 按时间点抽帧到 <base>.shots/）、reader:exportHl（导出 <base>.highlights.md）
// 全部限定下载目录内文件（insideOutDir）。高亮/批注保存时自动同步 <base>.highlights.md 到全文索引（prune:false，可被媒体库搜索到）。
// 纯 Node（不顶层 require electron），单测可直接 configure(ctx) + registerIpc(fake) 调 handler。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const outline = require('./outline');
const subwork = require('./subwork');
const ai = require('./ai');

let _getCtx = null;
function configure(getCtx) { _getCtx = getCtx; }
function ctx() {
  if (!_getCtx) throw new Error('ipc_reader 未 configure（main.js 启动序错误）');
  return _getCtx();
}

function notesPathOf(ro) { return outline.notesPathFor(subwork.baseStem(ro.srtPath)); }
function highlightsMdPathOf(ro) { return subwork.baseStem(ro.srtPath) + '.highlights.md'; }
function titleOf(ro) { return path.basename(ro.mediaPath || ro.srtPath).replace(/\.[^.]+$/, ''); }

function registerIpc(ipcMain) {
  // 解析下载目录内文件 → resolveOpen 结果（统一错误文案）
  function resolveTarget(filePath) {
    const resolved = ctx().insideOutDir(filePath);
    if (!resolved) return { err: '只允许操作下载目录内的文件' };
    if (!fs.existsSync(resolved)) return { err: '文件不存在（可能已被删除）' };
    const ro = subwork.resolveOpen({ filePath: resolved, userData: ctx().userData });
    if (!ro.ok) return { err: ro.reason || '无法打开' };
    return { ro };
  }
  // 高亮/批注 → 自动写 <base>.highlights.md 并同步全文索引（空高亮则清理）；任何索引异常不影响笔记保存
  function syncHighlightsIndex(ro, notes) {
    const mdPath = highlightsMdPathOf(ro);
    const title = titleOf(ro);
    const c = ctx();
    try {
      const md = outline.exportHighlightsMd(notes, { title });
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
      ok: true, srtPath: ro.srtPath, mediaPath: ro.mediaPath || '', cues: ro.cues,
      notesFile, notes, title: titleOf(ro),
    };
  });

  ipcMain.handle('reader:saveNotes', (e, { filePath, notes } = {}) => {
    const t = resolveTarget(filePath);
    if (t.err) return { ok: false, reason: t.err };
    return persist(t.ro, notes);
  });

  ipcMain.handle('reader:genOutline', (e, { filePath, cues, maxSegments } = {}) => {
    const t = resolveTarget(filePath);
    if (t.err) return { ok: false, reason: t.err };
    const ro = t.ro;
    const src = (Array.isArray(cues) && cues.length) ? cues : ro.cues;
    const gen = outline.generateOutline(src, { maxSegments });
    if (!gen.segments.length) return { ok: false, reason: '没有可用字幕句，无法生成大纲' };
    const notes = outline.loadNotes(notesPathOf(ro)) || outline.emptyNotes();
    notes.outline = gen;
    const sv = persist(ro, notes);
    if (!sv.ok) return sv;
    return { ok: true, outline: sv.notes.outline, notes: sv.notes, count: sv.notes.outline.segments.length, file: sv.file };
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
    const prompt = outline.buildAskPrompt({ question: q, cues: srcCues, outline: outl || notes.outline, maxChars: 14000 });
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
    const md = outline.exportHighlightsMd(notes, { title: title || titleOf(ro) });
    if (!md) return { ok: false, reason: '还没有高亮或批注可导出' };
    const mdPath = highlightsMdPathOf(ro);
    try { outline.writeAtomic(mdPath, md); } catch (err) { return { ok: false, reason: '导出失败：' + String((err && err.message) || err) }; }
    syncHighlightsIndex(ro, notes);
    try { const c = ctx(); if (typeof c.toastMsg === 'function') c.toastMsg('高亮与批注已导出 ✓ ' + path.basename(mdPath)); } catch (e2) {}
    return { ok: true, path: mdPath, count: notes.highlights.length };
  });
}

module.exports = { configure, registerIpc, _notesPathOf: notesPathOf, _highlightsMdPathOf: highlightsMdPathOf };
