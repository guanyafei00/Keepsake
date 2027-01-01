'use strict';
// V08-06 自动标签 + 结构化笔记 IPC（+2 通道：autotag:status / autotag:run）。
// 设计口径：
//  - 规则标签离线必出；配置了 AI 接口再生成 LLM 结构化笔记（带 [mm:ss]/[¶n] 引用）与 AI 标签
//  - 自动标签只写 tags.db 的 source='auto' 行，绝不覆盖/删除手动标签与手动指派（见 tags.setAutoTags）
//  - 产物：<base>.struct.json（机读）+ <base>.struct.md（人读/全文索引）；失败保留旧产物，状态记 error 可重试
//  - 调用/成本：ai.run 通过 onUsage 记账到 ai_usage（userData/ai-usage.json），状态接口一并返回
//  - 所有路径先过 insideOutDir 闸；串行队列防并发写状态与重复扣费
const fs = require('fs');
const path = require('path');
const outline = require('./outline');
const autotag = require('./autotag');
const aiUsage = require('./ai_usage');
const jf = require('./jsonfile');
const ai = require('./ai');
const asr = require('./asr');
const subwork = require('./subwork');
const tagsLib = require('./tags');

let _ctx = null;
let _getCtx = null;
function ctx() { return _ctx || (_ctx = _getCtx()); }
function configure(get) { _getCtx = get; }

let _chain = Promise.resolve();
function enqueue(fn) {
  const p = _chain.then(fn, fn);
  _chain = p.then(() => {}, () => {});
  return p;
}

function stateFile() { return path.join(ctx().userData, 'auto-tags-state.json'); }
function loadState() {
  let raw = null;
  try { raw = jf.readJson(stateFile(), () => autotag.emptyState(), v => v && typeof v === 'object'); } catch (e) { raw = null; }
  return autotag.normState(raw);
}
function saveState(st) {
  try { jf.writeJson(stateFile(), st); }
  catch (e) { const c = ctx(); if (c.log) c.log.warn('autotag', '状态保存失败: ' + e.message); }
}

function guessKind(p) {
  const ext = path.extname(String(p || '')).toLowerCase();
  if (/^\.(mp4|mkv|webm|mov|avi|flv|m4v|ts)$/.test(ext)) return 'video';
  if (/^\.(mp3|wav|flac|m4a|aac|ogg|opus)$/.test(ext)) return 'audio';
  if (/^\.(jpe?g|png|webp|gif|bmp|avif|heic)$/.test(ext)) return 'image';
  return '';
}
function noteBaseOf(resolved, isDir) {
  if (isDir) return path.join(resolved, 'article');
  const c = ctx();
  return typeof c.stripFileExt === 'function' ? c.stripFileExt(resolved) : resolved.replace(/\.[^./\\]+$/, '');
}
function applyRuleTags(key, names, c) {
  try {
    if (typeof c.ensureTags === 'function') c.ensureTags();
    tagsLib.setAutoTags(key, names);
    return true;
  } catch (e) { if (c.log) c.log.warn('autotag', '写自动标签失败: ' + e.message); return false; }
}

async function runOne(item, st) {
  const c = ctx();
  const it = (item && typeof item === 'object') ? item : { path: item };
  const rawPath = String(it.path || '');
  const resolved = c.insideOutDir(rawPath);
  if (!resolved) return { path: rawPath, ok: false, reason: '只允许处理下载目录内的文件' };
  let stt = null;
  try { stt = fs.statSync(resolved); } catch (e) {}
  if (!stt) return { path: resolved, ok: false, reason: '文件不存在（可能已被删除）' };
  const isDir = stt.isDirectory();
  const base = noteBaseOf(resolved, isDir);
  const key = resolved;   // 状态与笔记落盘键：insideOutDir canonical 路径
  // 2027-01-01 四心法修：自动标签 entry_key 必须与媒体库 f.path（原始拼接路径）同口径。
  // resolved 已经过 insideOutDir 安全闸（同一文件、在下载目录内），这里将原始路径 resolve
  // 作为标签键；旧版直接用 canonical 导致 outDir 为 junction/符号链接或大小写不一时，
  // 标签写进 tags.db 却在媒体库/标签栏不可见。
  const tagKey = path.resolve(String(rawPath || resolved));
  const title = autotag.cleanStr(it.title, 120) || path.basename(isDir ? resolved : base);
  const site = autotag.cleanStr(it.site, 40);
  const uploader = autotag.cleanStr(it.uploader, 60);
  const kind = autotag.cleanStr(it.kind, 20) || (isDir ? 'article' : guessKind(resolved));
  const prev = (st.entries && st.entries[key]) || null;
  const attempts = (Number(prev && prev.attempts) || 0) + 1;
  const commit = rec => {
    st.entries = st.entries && typeof st.entries === 'object' ? st.entries : {};
    st.entries[key] = { ...rec, attempts };
    saveState(st);
  };
  // 文本源（与 ai:run 同口径：同名 .txt/.srt/note.md/article.md）；过界校验
  let src = null;
  try { const s0 = typeof c.aiTextSource === 'function' ? c.aiTextSource(resolved) : null; src = s0 ? c.insideOutDir(s0) : null; } catch (e) { src = null; }
  let hasSrc = false, text = '';
  if (src && fs.existsSync(src)) {
    try { const s2 = fs.statSync(src); if (s2.isFile() && s2.size > 0) { hasSrc = true; text = fs.readFileSync(src, 'utf-8').slice(0, 60000); } } catch (e) { hasSrc = false; }
  }
  let cues = null;
  if (hasSrc) {
    try {
      const sub = asr.findSubtitle(resolved);
      if (sub && sub.path) {
        const sp = c.insideOutDir(sub.path);
        if (sp && fs.existsSync(sp)) cues = subwork.parseCuesFromSrt(fs.readFileSync(sp, 'utf-8'));
      }
    } catch (e) { cues = null; }
  }
  const rules = autotag.ruleTags({ site, kind, name: path.basename(resolved), title, text: hasSrc ? text : '' });
  const tagNote = ok => (ok === false ? ' · 自动标签写入失败（详见日志）' : '');
  if (!hasSrc) {
    const tagOk = applyRuleTags(tagKey, rules, c);
    const rec = { status: 'ok', at: Date.now(), error: '', tags: rules, ai: false, model: '', refs: 0, droppedRefs: 0, tagsOk: tagOk !== false, note: '无文本源：仅生成规则标签' + tagNote(tagOk) };
    commit(rec);
    return { path: resolved, ok: true, ...rec };
  }
  const cfg = c.settings.get();
  if (!ai.ready()) {
    const tagOk = applyRuleTags(tagKey, rules, c);
    const rec = { status: 'ok', at: Date.now(), error: '', tags: rules, ai: false, model: '', refs: 0, droppedRefs: 0, tagsOk: tagOk !== false, note: '未配置 AI 接口：仅生成规则标签' + tagNote(tagOk) };
    commit(rec);
    return { path: resolved, ok: true, ...rec };
  }
  try {
    const payload = autotag.buildPayload({ title, site, uploader, cues, text, customPrompt: cfg.autoTagPrompt || '' });
    // 2027-01-01 自查修复：文件存在但正文全空白时不要白发一次 AI 调用（无原文无法给引用），回退规则标签
    if (!payload.hasSource) {
      const tagOk = applyRuleTags(tagKey, rules, c);
      const rec = { status: 'ok', at: Date.now(), error: '', tags: rules, ai: false, model: '', refs: 0, droppedRefs: 0, tagsOk: tagOk !== false, note: '文本源为空：仅生成规则标签' + tagNote(tagOk) };
      commit(rec);
      return { path: resolved, ok: true, ...rec };
    }
    const out = await ai.run('autoStruct', payload.user, { fetchImpl: c._engineFetchImpl || undefined, timeoutMs: 120000 });
    const parsed = autotag.parseStructOutput(out, payload.validRefs);
    if (!parsed.ok) throw new Error(parsed.reason || 'AI 返回无法解析');
    const merged = autotag.mergeTags(rules, parsed.tags, autotag.MAX_TAGS);
    const note = {
      v: 1, at: Date.now(), title, model: (typeof ai.getModel === 'function' ? ai.getModel() : String(cfg.aiModel || '')).slice(0, 80),
      sourceKind: payload.sourceKind, sourceLines: payload.keptLines, truncated: payload.truncated,
      summary: parsed.summary, points: parsed.points, entities: parsed.entities,
      tags: parsed.tags, ruleTags: rules, refs: parsed.stats.refs, droppedRefs: parsed.droppedRefs,
      customPrompt: !!String(cfg.autoTagPrompt || '').trim(),
    };
    outline.writeAtomic(base + '.struct.json', JSON.stringify(note, null, 2));
    const md = autotag.toMarkdown(note, { title, uploader, site });
    outline.writeAtomic(base + '.struct.md', md);
    const tagOk = applyRuleTags(tagKey, merged, c);   // 2027-01-01 四心法修：标签写入失败不再静默报纯成功
    // 全文索引同步（prune:false，绝不触发全量摘除）；失败不影响笔记与标签
    try {
      if (c.textindex && typeof c.textindex.reindex === 'function') {
        const mdPath = base + '.struct.md';
        c.textindex.reindex([{ path: mdPath, src: mdPath, key: mdPath, title: title + ' · AI 结构化笔记', up: uploader }], { prune: false });
      }
    } catch (e) { if (c.log) c.log.warn('autotag', '结构化笔记进全文索引失败: ' + e.message); }
    const rec = {
      status: 'ok', at: Date.now(), error: '', tags: merged, ai: true, model: note.model,
      refs: parsed.stats.refs, droppedRefs: parsed.droppedRefs, tagsOk: tagOk !== false,
      note: (payload.truncated ? '原文较长已截断，引用仅覆盖前 ' + payload.keptLines + '/' + payload.totalLines + ' 行' : '') + tagNote(tagOk),
    };
    commit(rec);
    return { path: resolved, ok: true, ...rec, summary: note.summary, points: note.points.length, entities: note.entities.length };
  } catch (err) {
    const reason = String((err && err.message) || err).slice(0, 300);
    // 失败保留旧结构化笔记与旧自动标签（若有成功记录）；从未成功过才先落规则标签兜底，状态记 error 可重试
    let recTags = rules;
    if (prev && prev.status === 'ok') {
      recTags = prev.tags || rules;
    } else {
      applyRuleTags(tagKey, rules, c);
    }
    const rec = { status: 'error', at: Date.now(), error: reason, tags: recTags, ai: !!(prev && prev.ai), model: (typeof ai.getModel === 'function' ? ai.getModel() : String(cfg.aiModel || '')).slice(0, 80), refs: (prev && prev.refs) || 0, droppedRefs: (prev && prev.droppedRefs) || 0, note: '生成失败，可点「重试」' };
    commit(rec);
    return { path: resolved, ok: false, reason, ...rec };
  }
}

async function runList(items) {
  const c = ctx();
  const list = (Array.isArray(items) ? items : []).slice(0, 50);
  const st = loadState();
  const results = [];
  let okCount = 0, errorCount = 0;
  for (const it of list) {
    let r;
    try { r = await runOne(it, st); }
    catch (e) { r = { path: String(it && it.path || ''), ok: false, reason: String((e && e.message) || e).slice(0, 300) }; }
    if (r.ok) okCount++; else errorCount++;
    results.push(r);
  }
  const cfg = c.settings.get();
  return {
    ok: results.length > 0, done: results.length, okCount, errorCount, results,
    usage: aiUsage.summary({ priceIn: cfg.aiPriceIn, priceOut: cfg.aiPriceOut }),
  };
}

// 主进程自动触发入口（下载完成 / 转写完成 / 仅规则标签阶段也串行落状态）
function autoRun(filePath, meta) {
  return enqueue(async () => {
    const st = loadState();
    try { return await runOne({ ...(meta || {}), path: filePath }, st); }
    catch (e) { return { path: String(filePath || ''), ok: false, reason: String((e && e.message) || e) }; }
  });
}

function statusFor(p) {
  const c = ctx();
  const st = loadState();
  const keys = Object.keys(st.entries || {});
  let entries = keys.map(k => ({ key: k, ...st.entries[k] }));
  let note = null;
  if (p) {
    const ins = c.insideOutDir(String(p || ''));
    const res = ins || String(p || '');
    entries = entries.filter(x => x.key === res);
    // 读结构化笔记 JSON（仅下载目录内路径；限制 512KB，坏文件按无笔记处理，不影响状态显示）
    try {
      if (ins && fs.existsSync(ins)) {
        const isDir = fs.statSync(ins).isDirectory();
        const nf = noteBaseOf(ins, isDir) + '.struct.json';
        if (fs.existsSync(nf) && fs.statSync(nf).size <= 512 * 1024) {
          const raw = JSON.parse(fs.readFileSync(nf, 'utf-8'));
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) note = raw;
        }
      }
    } catch (e) { note = null; }
  }
  const okN = keys.filter(k => st.entries[k].status === 'ok').length;
  const errN = keys.filter(k => st.entries[k].status === 'error').length;
  const s = c.settings.get();
  return {
    ok: true,
    enabled: !!s.autoTagOn,
    aiReady: ai.ready(),
    prompt: s.autoTagPrompt || '',
    priceIn: s.aiPriceIn || 0,
    priceOut: s.aiPriceOut || 0,
    summary: { total: keys.length, ok: okN, error: errN },
    entries,
    note,
    usage: aiUsage.summary({ priceIn: s.aiPriceIn, priceOut: s.aiPriceOut }),
  };
}

function registerIpc(ipcMain) {
  ipcMain.handle('autotag:status', (e, { path: p } = {}) => {
    try { return statusFor(p); }
    catch (err) { return { ok: false, reason: String((err && err.message) || err) }; }
  });
  ipcMain.handle('autotag:run', async (e, { items, paths, meta } = {}) => {
    try {
      let list = [];
      if (Array.isArray(items)) list = items;
      else if (Array.isArray(paths)) {
        list = paths.map(p => {
          const m = (meta && typeof meta === 'object' && meta[p]) ? meta[p] : (meta && typeof meta === 'object' && !Array.isArray(meta) && (meta.title || meta.site || meta.uploader || meta.kind) ? meta : null);
          return { ...(m || {}), path: p };
        });
      }
      return await enqueue(() => runList(list));
    } catch (err) { return { ok: false, reason: String((err && err.message) || err) }; }
  });
}

module.exports = { configure, registerIpc, statusFor, autoRun, runList, runOne, loadState, noteBaseOf };
