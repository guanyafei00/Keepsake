// V09-04 播客「只保留最新 N 期」清理编排层。
// 设计口径：
//   - 候选来源 = 来源索引（source index）里归属于该订阅的已下载文件，按 subId 查，
//     再只取播客站点目录（outDir/podcast/…）下的音频文件——避免误伤同订阅的其他媒体。
//   - 分期 = 同一目录 + 同 stem（不含扩展名）的一组文件：音频本体 + 同名 .srt/.vtt/.nfo/封面。
//     只删音频会留下孤儿字幕与元数据（文稿索引仍指向已删音频，属数据不一致）。
//   - 超出 N 期的整期文件移入应用回收站（recycle.moveInto，可恢复），绝不直接 rm 用户文件。
//   - 依赖注入（listBySub / moveToRecycle）→ 纯离线可单测，不碰 electron。
'use strict';
const fs = require('fs');
const path = require('path');
const podcast = require('./podcast');

// 播客产出的站点目录名（direct 引擎 directOutPath 的 site='podcast' 落盘段）
const PODCAST_SITE_DIR = 'podcast';

// 列出某订阅已下载的播客音频文件（含同名附属文件）。
// listBySub(subId) → [{path, at}]（来源索引）；outDir 用于限定站点目录与做越界防护。
function listSubPodcastFiles(listBySub, subId, { outDir, siteDir = PODCAST_SITE_DIR } = {}) {
  let rows = [];
  try { rows = (typeof listBySub === 'function' ? listBySub(subId) : []) || []; } catch (e) { return []; }
  const root = outDir ? path.resolve(String(outDir)) : '';
  const prefix = siteDir + path.sep;
  const seen = new Map();   // path → {path,size,mtime}
  const add = (p, st) => {
    if (!p) return;
    const abs = path.resolve(String(p));
    if (root) {
      // 只认下载目录内的站点子目录：既防越界，也把「订阅视频转存的 mp3」排除在外
      const rel = path.relative(root, abs);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
      if (!rel.startsWith(prefix)) return;
    }
    if (seen.has(abs)) return;
    seen.set(abs, { path: abs, size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 });
  };
  for (const r of rows) {
    const p = typeof r === 'string' ? r : (r && r.path);
    if (!p) continue;
    if (!podcast.AUDIO_EXTS.has(path.extname(String(p)).toLowerCase())) continue;   // 只认音频本体
    let st = null;
    try { st = fs.statSync(p); } catch (e) { continue; }   // 文件已不在（用户删了/移走）→ 跳过
    if (!st.isFile()) continue;
    add(p, st);
  }
  // 带上同 stem 的附属文件（字幕/nfo/封面）：删期不留孤儿
  for (const f of [...seen.values()]) {
    const dir = path.dirname(f.path);
    const base = path.basename(f.path);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { continue; }
    for (const nm of names) {
      const dot2 = nm.lastIndexOf('.');
      const st2 = dot2 > 0 ? nm.slice(0, dot2) : nm;
      if (st2 !== stem) continue;
      const full = path.join(dir, nm);
      if (seen.has(full)) continue;
      let st = null;
      try { st = fs.statSync(full); } catch (e) { continue; }
      if (!st.isFile()) continue;
      add(full, st);
    }
  }
  return [...seen.values()];
}

// 规划：保留最新 N 期，其余整期待移入回收站。
function planKeepLatest({ files, keepLatestN }) {
  const eps = podcast.groupEpisodes(files);
  return podcast.selectKeepLatestEpisodes({ episodes: eps, keepLatestN });
}

// 执行清理：超出 N 期的整期文件 moveToRecycle（回收站，可恢复）。
// moveToRecycle(candidates[{path,size,kind}]) → { ok, moved[], failed[] }
function pruneKeepLatest({ files, keepLatestN, moveToRecycle }) {
  const plan = planKeepLatest({ files, keepLatestN });
  const base = { keepLatestN: plan.keepLatestN, kept: plan.keep.length, removed: 0, failed: [], skipped: !!plan.skipped };
  if (!plan.remove.length) return { ok: true, ...base };
  const candidates = [];
  for (const g of plan.remove) for (const f of g.files) candidates.push({ path: f.path, size: f.size, kind: 'audio' });
  let r = null;
  try { r = (typeof moveToRecycle === 'function' ? moveToRecycle(candidates) : null); }
  catch (e) { return { ok: false, ...base, failed: base.failed.concat(candidates.map(c => ({ path: c.path, reason: String((e && e.message) || e) }))) }; }
  const moved = (r && Array.isArray(r.moved)) ? r.moved : [];
  const failed = (r && Array.isArray(r.failed)) ? r.failed : [];
  const failedPaths = new Set(failed.map(f => path.resolve(String((f && f.path) || ''))));
  return {
    ok: !(r && r.ok === false),
    ...base,
    removed: moved.length,
    kept: plan.keep.length + moved.length,
    failed: failed.map(f => ({ path: (f && f.path) || '', reason: (f && f.reason) || '移入回收站失败' })),
    failedPaths: [...failedPaths],
  };
}

module.exports = { listSubPodcastFiles, planKeepLatest, pruneKeepLatest, PODCAST_SITE_DIR };
