// 媒体库索引：递归扫描下载目录，按 {站点}/{UP主}/ 聚合统计
// 目录结构由两个引擎的输出模板天然对齐：
//   yt-dlp:    {outDir}/{site}/{uploader}/{title} [id].mp4
//   gallery-dl:{outDir}/{site}/{author}/...
// 只读不写、永不删除——本地媒体库是用户资产。

const fs = require('fs');
const fsp = fs.promises;   // #22：全量改用 Promise 版 fs，彻底避免同步 IO 阻塞 IPC 主线程
const path = require('path');
const subtitles = require('./subtitles');
const sstore = require('./sqlite_store');   // S2 增量扫描：目录签名缓存持久化（openRows）

let OUTDIR = null;
let SOURCE_GET = null;   // 来源索引 getter（main.js 注入）：path → { url, via, subId, title }，可空
// S2 目录签名缓存（审计 S2 增量扫描）：dirPath → { mtimeMs, sig, files: [条目...], articleDirs: [路径...], articleFp: {路径: meta指纹} }。
// sig = 子项「类型+名」签名；签名与目录 mtime 双重一致才复用（媒体产出=新建/改名/删除，均会动目录 mtime）。
// ⚠️ 已知边界（如实）：同目录内同名文件原地改写内容（size/mtime 变、目录 mtime 不变）本次不感知——
// 媒体文件落盘后不变更，属罕见路径；scan({force:true)} 可强制全量。complete=false 不持久化缓存。
// 持久化：library-cache.db（rows API，k=dirPath），扫描成功后单事务对账；DB 不可用退化为纯内存缓存。
let CACHE_FILE = null;
let _rows = null;
let _dirCache = new Map();
let _dirtyDirs = new Set();   // 2026-12-19：本次进程内新建/重算过的目录键——只增量写这些行（原每次 scan 全量 reconcile）
let _dbKeys = new Set();      // 库中现有行键（删除/改名目录的淘汰依据）

function configure({ outDir, sourceGet, cacheFile, driver }) {
  const outChanged = OUTDIR !== null && outDir !== undefined && outDir !== OUTDIR;
  OUTDIR = outDir;
  if (sourceGet !== undefined) SOURCE_GET = sourceGet;
  if (cacheFile !== undefined) CACHE_FILE = cacheFile;
  if (outChanged) { _dirCache = new Map(); _dirtyDirs = new Set(); }   // outDir 变了 → 旧路径键全部失配，清内存（DB 旧行由下次对账清掉）
  if (_rows) { try { _rows.close(); } catch (e) {} _rows = null; }
  if (driver === 'sqlite' && CACHE_FILE && sstore.sqliteAvailable()) {
    try {
      _rows = sstore.openRows(CACHE_FILE, { table: 'library_dirs' });
      _dbKeys = new Set(_rows.keys());
      if (!outChanged && _dirCache.size === 0 && _dbKeys.size) {
        for (const [k, v] of _rows.rowsOut()) {
          if (v && typeof v === 'object' && typeof v.sig === 'string' && Array.isArray(v.files)) _dirCache.set(k, v);
        }
      }
    } catch (e) { _rows = null; console.warn('[library] 缓存 DB 打开失败，仅内存缓存:', e.message); }
  }
}

const VIDEO_EXT = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.m4a', '.mp3']);
const IMG_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif']);
// V08-07：10 万条基准支持——原 50000 上限会让 10 万条库静默截断（complete=false + 后 5 万条不可见）。
// 提到 20 万并允许 scan({maxFiles}) 覆盖（测试/基准可注入小上限走截断路径）。
const MAX_SCAN_FILES = 200000;

function fileKind(ext) {
  const e = ext.toLowerCase();
  if (VIDEO_EXT.has(e)) return 'video';
  if (IMG_EXT.has(e)) return 'image';
  return 'other';
}

// 文章归档目录（文章引擎 4 件套）识别：目录里有 index.html + meta.json 且 meta.kind === 'keepsake-article'
// → 整目录算一个「article」条目（assets 里的图不再拆散进媒体库）。非文章目录返回 null（零成本跳过：
// 只有存在 index.html 的目录才读一次 meta.json）
// #22：全程 fs.promises，不阻塞事件循环
async function readArticleEntry(dir, rel) {
  // 返回：文章条目 | null（非文章目录）| { broken:true }（像文章但 meta 损坏/不可读）。
  // P2：损坏曾与非文章同为 null——walk 深入 assets 把图拆散进库、文章条目消失，
  // 上层却当扫全做索引对账，文章文稿被误摘索引。broken 必须让扫描标不完整。
  try {
    try { await fsp.access(path.join(dir, 'index.html')); }
    catch (e) { return e && e.code === 'ENOENT' ? null : { broken: true }; }
    let meta;
    try { meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf-8')); }
    catch (e) {
      // P3 夜审计持久化⑦：meta.json 根本不存在 ≠ 文章损坏——用户自存的
      // 网页目录/图组里有 index.html 很常见，旧实现一律 broken，扫描
      // 永久 incomplete、textindex 永不全量对账。只有 meta 在但解析
      // 失败（或 .bak 在但也坏）才是损坏文章；双双 ENOENT = 非文章。
      const metaMissing = e && e.code === 'ENOENT';
      try { meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json.bak'), 'utf-8')); }
      catch (e2) {
        if (metaMissing && e2 && e2.code === 'ENOENT') return null;
        return { broken: true };   // meta 在但双坏：损坏的文章存档
      }
    }
    if (!meta || meta.kind !== 'keepsake-article') return null;
    let size = 0;
    for (const f of ['index.html', 'article.md', 'meta.json']) {
      try { size += (await fsp.stat(path.join(dir, f))).size; } catch (e) {}
    }
    const assets = path.join(dir, 'assets');
    try {
      for (const a of await fsp.readdir(assets)) {
        try { const s = await fsp.stat(path.join(assets, a)); if (s.isFile()) size += s.size; } catch (e) {}
      }
    } catch (e) {}
    const st = await fsp.stat(dir);
    return {
      name: meta.title || path.basename(dir),
      path: dir,
      rel,
      size,
      mtime: st.mtimeMs,
      kind: 'article',
      // 删帖检测最小版的状态（recheck 写回 meta.json）：UI 显示「源头已删除 / 内容有编辑」徽标
      article: {
        author: meta.author || '',
        publishTime: meta.publishTime || '',
        imagesTotal: meta.imagesTotal || 0,
        imagesLocal: meta.imagesLocal || 0,
        imagesFailed: meta.imagesFailed || 0,
        status: meta.status || 'ok',
        editedAt: meta.editedAt || null,
        textLength: meta.textLength || null,
        lastCheckedAt: meta.lastCheckedAt || null,
      },
    };
  } catch (e) { return { broken: true }; }   // meta 已确认是文章、后续 stat 失败：不完整而非非文章
}

async function mapLimit(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; await fn(items[idx], idx); }
  });
  await Promise.all(workers);
}

function fmtSize(bytes) {
  if (bytes >= 1 << 30) return (bytes / (1 << 30)).toFixed(2) + ' GB';
  if (bytes >= 1 << 20) return (bytes / (1 << 20)).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return bytes + ' B';
}

// 递归扫描（异步分片让出主线程 + 文件数/深度上限 + 跳过符号链接防循环
// #22：readdir/stat/readFile 全部走 fs.promises；每 200 个文件 await setImmediate 让出事件循环，IPC 不冻结
async function walk(dir, base, out, ctx) {
  // P3 扫描完整性：截断/读失败必须标记 ctx.incomplete——旧实现静默返回残缺清单，
  // 上层拿残缺结果做 textindex 全量对账会把没扫到的文稿误摘索引。
  // 复审第三批 P3：深度截断与上限截断区分标记（truncatedBy），且深度达限
  // 不再无条件误标 incomplete——旧实现进入深层目录即标不完整，哪怕该目录
  // 为空/只有附属文件（并无媒体被漏扫），上层误以为扫描不完整、索引永不
  // 全量对账。现先读目录：深度达限时只看有无会被漏掉的媒体/子目录，
  // 有才标 depth 截断；空目录不标。
  if (ctx.files >= ctx.maxFiles) { ctx.incomplete = true; ctx.truncatedBy = ctx.truncatedBy || 'files'; return; }
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { ctx.incomplete = true; ctx.truncatedBy = ctx.truncatedBy || 'errors'; ctx.errors = (ctx.errors || 0) + 1; return; }
  if (ctx.visited) ctx.visited.add(dir);   // 本次扫描实际访问过的目录（用于淘汰缓存里的陈旧键）
  if (ctx.depth >= ctx.maxDepth) {
    const hasMedia = entries.some(e => e.isSymbolicLink() || e.isDirectory()
      || (e.isFile() && (VIDEO_EXT.has(path.extname(e.name).toLowerCase()) || IMG_EXT.has(path.extname(e.name).toLowerCase()))));
    if (hasMedia) { ctx.incomplete = true; ctx.truncatedBy = ctx.truncatedBy || 'depth'; }
    return;
  }
  // S2 增量：目录签名（子项类型+名）+ 目录 mtime 双重一致 → 整目录复用缓存条目，
  // 跳过逐文件 stat 与文章 meta 读（10k 文件热点路径 460ms → 预期 <40ms）。
  // 子目录仍须递归（父目录 mtime 不感知子孙目录变化），文章目录按缓存清单跳过。
  const dst = await fsp.stat(dir).catch(() => null);
  const sig = entries.map(e => (e.isDirectory() ? 'd' : e.isSymbolicLink() ? 'l' : 'f') + e.name).join('\u0000');
  const cached = ctx.incremental !== false && dst && _dirCache.get(dir);
  if (cached && cached.mtimeMs === dst.mtimeMs && cached.sig === sig) {
    ctx.cachedDirs = (ctx.cachedDirs || 0) + 1;
    // 2026-12-19 修复（P1 缺陷 1）：旧实现先把 cached.files（含旧文章条目）整份 out.push，
    // 再对 meta 指纹变化的文章目录重新 readArticleEntry 并再次 push → 旧+新并存、计数虚高。
    // 现：只回放非文章条目；文章条目统一在下面的子目录循环「指纹一致复用，否则重读」，每目录只产一条。
    const cachedArtByPath = new Map();
    const newFiles = []; const newArtDirs = []; const newArtFp = {};
    let artChanged = false;
    for (const f of (Array.isArray(cached.files) ? cached.files : [])) {
      if (f && f.kind === 'article') cachedArtByPath.set(f.path, f);
      else { out.push(f); ctx.files++; newFiles.push(f); }
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name === '.keepsake') continue;
      const full = path.join(dir, ent.name);
      const oldArt = cachedArtByPath.get(full);
      if (oldArt) {
        // recheck 会原地写回 meta.json（不改目录 mtime）——文章目录按 meta 指纹复验，
        // 指纹未变复用缓存条目；变了落到下方重读刷新（status/editedAt 等），旧条目不再回放
        let fp = null;
        try { const ms = await fsp.stat(path.join(full, 'meta.json')); fp = ms.mtimeMs + ':' + ms.size; } catch (e) {}
        if (fp !== null && (cached.articleFp || {})[full] === fp) {
          out.push(oldArt); ctx.files++; newFiles.push(oldArt); newArtDirs.push(full); newArtFp[full] = fp;
          continue;
        }
        artChanged = true;   // 指纹变化/缺失：旧条目作废，下面按最新 meta 重读
      }
      // 非文章子目录也要过一次文章识别：缓存建立后才出现的 index.html+meta.json
      // （用户自存网页/文章归档新落盘）靠这里检出；readArticleEntry 对无 index.html
      // 的目录是单次 access(ENOENT)，子目录数远小于文件数，增量收益不受影响
      const art = await readArticleEntry(full, path.relative(base, full));
      if (art && !art.broken) {
        out.push(art); ctx.files++; newFiles.push(art); newArtDirs.push(full);
        try { const ms = await fsp.stat(path.join(full, 'meta.json')); newArtFp[full] = ms.mtimeMs + ':' + ms.size; } catch (e) {}
        if (!oldArt) artChanged = true;
        ctx.rescannedArticles = (ctx.rescannedArticles || 0) + 1;
        continue;
      }
      if (art && art.broken) {
        ctx.incomplete = true; ctx.truncatedBy = ctx.truncatedBy || 'article'; ctx.errors = (ctx.errors || 0) + 1;
      }
      ctx.depth++;
      await walk(full, base, out, ctx);
      ctx.depth--;
    }
    // 对账缓存记录：有变化才回写并标脏（零变更增量扫描不产生任何 DB 写）
    if (artChanged || newArtDirs.length !== ((cached.articleDirs || []).length)) {
      _dirCache.set(dir, { mtimeMs: dst.mtimeMs, sig, files: newFiles, articleDirs: newArtDirs, articleFp: newArtFp });
      _dirtyDirs.add(dir);
    }
    return;
  }
  // U2：同目录文本源清单（note.md / 同名 .txt/.srt/.md），零额外 IO——复用这次 readdir 结果。
  // 渲染层据此给小红书笔记的图片条目也挂 ✨（否则 AI 按钮只挂视频，笔记图组没入口）。
  const textNames = new Set(entries.filter(e => e.isFile() && /\.(md|txt|srt)$/i.test(e.name)).map(e => e.name.toLowerCase()));
  // 2026-12-19 性能（60x+）：同目录「可作文本源的字幕」stem 集合预计算一次——
  // 原实现每个媒体文件都 `[...textNames].some(classifySubtitleName)` = O(媒体数×字幕数)。
  // 口径与 subtitles.classifySubtitleName 完全一致：去 .srt 后最多剥 0/1/2 段语言后缀，命中去重。
  const subStems = new Set();
  if (textNames.size) {
    for (const nm of textNames) {
      if (!nm.endsWith('.srt')) continue;
      const segs = nm.slice(0, -4).split('.');
      for (let cut = 0; cut <= 3 && cut < segs.length; cut++) {
        const cand = segs.slice(0, segs.length - cut).join('.');
        if (!cand) continue;
        const c = subtitles.classifySubtitleName(cand, nm);
        // 2026-12-20 三轮修复：cut=0 恒判 plain（cand 去 .srt 后即自身），旧写法命中即 break
        // 导致 cut=1（真正媒体 stem，如 视频A.zh-Hans.srt → 视频A）永不尝试 → 官方字幕视频 hasText 恒 false。
        // 现枚举并收下所有合法候选（plain/official/bilingual 等文本类），不提前 break。
        if (c && c.kind !== 'danmaku' && c.kind !== 'ass') subStems.add(cand);
      }
    }
  }
  const here = [];   // S2：本目录产出条目（成功走完后进缓存）
  const artDirs = [];
  const artFp = {};
  // 2026-12-19 二轮性能：同目录媒体文件 stat 并发（上限 24）替代逐个 await 串行（libuv 线程池并行，本机 ~2.5-3x）
  const mediaStat = new Map();
  const mediaEnts = entries.filter(e => e.isFile() && !e.isSymbolicLink()
    && (VIDEO_EXT.has(path.extname(e.name).toLowerCase()) || IMG_EXT.has(path.extname(e.name).toLowerCase()))
    && !/\.(part|tmp)$/i.test(path.extname(e.name)));
  await mapLimit(mediaEnts, 24, async ent => {
    try { mediaStat.set(ent.name, await fsp.stat(path.join(dir, ent.name))); } catch (e) { mediaStat.set(ent.name, null); }
  });
  for (const ent of entries) {
    // 复审第二批 P2：循环内达上限同样标 incomplete——旧实现静默 return，
    // 上层拿残缺清单做全量对账会误摘没扫到的文稿索引
    if (ctx.files >= ctx.maxFiles) { ctx.incomplete = true; ctx.truncatedBy = ctx.truncatedBy || 'files'; return; }
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) {
      // junction/symlink 不跟随（防目录循环与越界扫描），但 P2：静默跳过曾被当扫全，
      // 链接指向的媒体/文稿索引被全量对账误摘。只 stat 分类：指向目录或媒体文件、
      // 或目标不可达（断链，原索引可能在链接路径下）→ 标不完整不摘索引；
      // 指向非媒体普通文件则与扫描无关，不误标。
      let target = null;
      try { target = await fsp.stat(full); } catch (e) {}
      let ext = path.extname(ent.name).toLowerCase();
      if (target && target.isFile() && !VIDEO_EXT.has(ext) && !IMG_EXT.has(ext)) {
        try { ext = path.extname(await fsp.realpath(full)).toLowerCase(); } catch (e) {}
      }
      if (!target || target.isDirectory() || VIDEO_EXT.has(ext) || IMG_EXT.has(ext)) {
        ctx.incomplete = true; ctx.truncatedBy = ctx.truncatedBy || 'symlink'; ctx.errors = (ctx.errors || 0) + 1;
      }
      continue;
    }
    if (ent.isDirectory()) {
      if (ent.name === '.keepsake') continue;   // 封面缓存目录（.keepsake/covers）：不是归档内容，不进媒体库计数
      // 文章归档目录：整目录一个条目，不再深入（assets 图不拆散）
      const art = await readArticleEntry(full, path.relative(base, full));
      if (art && !art.broken) {
        out.push(art); here.push(art); artDirs.push(full);
        try { const ms = await fsp.stat(path.join(full, 'meta.json')); artFp[full] = ms.mtimeMs + ':' + ms.size; } catch (e) {}
        ctx.files++; continue;
      }
      if (art && art.broken) {   // 损坏文章目录：深入保可见性，但扫描不完整、不摘索引
        ctx.incomplete = true; ctx.truncatedBy = ctx.truncatedBy || 'article'; ctx.errors = (ctx.errors || 0) + 1;
      }
      ctx.depth++;
      await walk(full, base, out, ctx);
      ctx.depth--;
    } else if (ent.isFile()) {
      // 只收音视频图片（用户反馈：.srt/.txt 等附属文件不进媒体库）；.part 下载残留跳过
      const ext = path.extname(ent.name).toLowerCase();
      if (ext === '.part' || ext === '.tmp') continue;
      if (!VIDEO_EXT.has(ext) && !IMG_EXT.has(ext)) continue;
      const st = mediaStat.get(ent.name);
      if (!st) { ctx.incomplete = true; ctx.truncatedBy = ctx.truncatedBy || 'errors'; ctx.errors = (ctx.errors || 0) + 1; continue; }
      ctx.files++;
      if (ctx.files % 200 === 0) await new Promise(r => setImmediate(r));   // 每 200 个文件让出主线程，IPC 不冻结
      const rel = path.relative(base, full);
      const entry = {
        name: ent.name,
        path: full,
        rel,
        size: st.size,
        mtime: st.mtimeMs,
        kind: fileKind(path.extname(ent.name)),
        // U2：该媒体是否有可总结的文本源（同名 .txt/.srt/.md 或目录内 note.md）——给渲染层挂 ✨ 用
        hasText: (() => {
          const stemLower = ent.name.replace(/\.[^.]+$/, '').toLowerCase();
          // 官方字幕带语言后缀（.zh-Hans.srt/.en.srt）同样算文本源，与 subtitles 统一判定（预计算集合 O(1) 判定）
          return textNames.has('note.md') || textNames.has(stemLower + '.txt') || textNames.has(stemLower + '.md')
            || textNames.has(stemLower + '.comments.md')   // V09-08 评论区归档也算文本源
            || subStems.has(stemLower);
        })()
      };
      out.push(entry); here.push(entry);
    }
  }
  // S2：本目录完整走完（无上限截断中断）→ 写入目录缓存（ctx.incomplete 是全局标记，
  // 单目录条目本身仍有效；scan 末尾按全局 incomplete 决定是否持久化）
  if (dst) { _dirCache.set(dir, { mtimeMs: dst.mtimeMs, sig, files: here, articleDirs: artDirs, articleFp: artFp }); _dirtyDirs.add(dir); }
}

// 扫描并聚合：rel 第一段=站点、第二段=UP主；不足两段的归入「未分类」（async：IPC 层自动等待）
// S2：opts.force=true 强制全量（忽略目录缓存，仍会重建缓存）；返回值新增 cachedDirs（可观测性）
async function scan(opts = {}) {
  // complete=false 表示本次扫描不完整（目录不可达/读失败/超上限截断）：调用方不得据此做全量摘除对账
  if (!OUTDIR) return { groups: [], totalFiles: 0, totalSize: 0, scannedAt: Date.now(), complete: false };
  // V07-03 掉盘保护：下载目录不可达（拔盘/盘符变更）→ offline=true + complete=false。
  // 调用方（UI loadLibrary）据此保留上次快照显形，绝不拿空结果当「库已清空」渲染；
  // textindex prune 已由 complete=false 拦住，不会误摘任何文稿索引。
  try { await fsp.access(OUTDIR); }
  catch (e) {
    return { groups: [], totalFiles: 0, totalSize: 0, scannedAt: Date.now(), complete: false, offline: true, offlineReason: '下载目录不可达（' + ((e && e.code) || '未知') + '）——可能已拔出或盘符变更，恢复接入后自动重扫' };
  }
  const files = [];
  const maxFilesOpt = opts && Number(opts.maxFiles) > 0 ? Math.floor(Number(opts.maxFiles)) : MAX_SCAN_FILES;
  const ctx = { files: 0, depth: 0, maxFiles: maxFilesOpt, maxDepth: 12, incomplete: false, errors: 0, incremental: !(opts && opts.force), visited: new Set() };
  await walk(OUTDIR, OUTDIR, files, ctx);
  // 恰好达上限也无法证明扫全（上限外可能还有文件）→ 一律 incomplete，不摘索引
  if (ctx.files >= ctx.maxFiles) { ctx.incomplete = true; ctx.truncatedBy = ctx.truncatedBy || 'files'; }
  // S2：扫描完整才持久化目录缓存——残缺扫描缓存会给下次增量埋误摘雷。
  // 2026-12-19（热 D：原每次 scan 全量 reconcile 3.9MB/88ms）→ 只写本次新建/重算的脏目录，
  // 并淘汰本次未访问到的陈旧键（已删除/改名的目录不再永久回写）。
  if (!ctx.incomplete) {
    // 2026-12-19 二轮修复（陈旧缓存键淘汰）：完整扫描后内存缓存只保留本次实际访问过的目录——
    // 旧实现 _dirCache 只增不删，已删除/改名目录永远留在内存与 DB（F 缺陷原修复漏了内存淘汰）。
    for (const k of [..._dirCache.keys()]) if (!ctx.visited.has(k)) _dirCache.delete(k);
  }
  // S2：扫描完整才持久化目录缓存——残缺扫描缓存会给下次增量埋误摘雷。
  // 2026-12-19（热 D：原每次 scan 全量 reconcile 3.9MB/88ms）→ 只写本次新建/重算的脏目录，
  // 并淘汰本次未访问到的陈旧键（已删除/改名的目录不再永久回写）。
  if (!ctx.incomplete && _rows) {
    try {
      const changed = [];
      for (const k of _dirtyDirs) { const v = _dirCache.get(k); if (v) changed.push([k, v]); }
      // 淘汰：DB 里有、本次完整扫描没访问到的键（已删除/改名的目录；outDir 变更后旧路径同此清理）
      const stale = [];
      for (const k of _dbKeys) if (!_dirCache.has(k)) { stale.push(k); _dbKeys.delete(k); }
      const r = _rows.reconcileDelta(changed, stale);
      for (const [k] of changed) _dbKeys.add(k);
      _dirtyDirs.clear();
      ctx.persisted = { upserts: changed.length, removed: stale.length };
    } catch (e) { console.warn('[library] 缓存持久化失败:', e.message); }
  }

  const map = new Map(); // key: site|uploader
  for (const f of files) {
    const parts = f.rel.split(path.sep);
    // 规则目录：{站点}/{UP主}/文件；早期版本平铺在根目录的文件统一归入「未分类 / （根目录）」
    const site = parts.length >= 2 ? parts[0] : '未分类';
    // P3：两段路径 {站点}/文件 的第二段是文件名不是 UP主——旧实现把每个文件自成一个「UP主」组
    const uploader = parts.length >= 3 ? parts[1] : (parts.length === 2 ? '（站点根目录文件）' : '（根目录文件）');
    const key = site + '|' + uploader;
    if (!map.has(key)) map.set(key, { site, uploader, files: [], totalSize: 0, lastMtime: 0 });
    const g = map.get(key);
    g.files.push(f);
    g.totalSize += f.size;
    if (f.mtime > g.lastMtime) g.lastMtime = f.mtime;
  }

  const groups = [...map.values()]
    .map(g => ({
      site: g.site,
      uploader: g.uploader,
      key: g.site + '|' + g.uploader,
      fileCount: g.files.length,
      videoCount: g.files.filter(f => f.kind === 'video').length,
      imageCount: g.files.filter(f => f.kind === 'image').length,
      articleCount: g.files.filter(f => f.kind === 'article').length,   // 文章归档条目数（渲染层 📄 角标）
      totalSize: g.totalSize,
      sizeText: fmtSize(g.totalSize),
      lastMtime: g.lastMtime,
      // 实测两引擎的文件 mtime 都≈帖子发布时间：gallery-dl 会把文件时间设为发帖日期（2022 老帖 mtime 停在当天），
      // yt-dlp 加 --mtime 后用 HTTP Last-Modified（≈视频上传时间）→ 降序 = 最新帖子在前（用户需求）
      files: g.files.sort((a, b) => b.mtime - a.mtime).map(f => ({
        name: f.name, path: f.path, size: f.size, sizeText: fmtSize(f.size),
        mtime: f.mtime, kind: f.kind, hasText: !!f.hasText,
        // 文章条目状态（QA Bug 修复：map 重建对象时曾把 article 字段丢掉，
        // UI 的「源头已删除/内容有编辑」徽标因此永不显示）
        article: f.article || null,
        src: SOURCE_GET ? SOURCE_GET(f.path) : null   // 来源链接/订阅标记（老文件无记录 → null，UI 不显示）
      }))
    }))
    .sort((a, b) => b.lastMtime - a.lastMtime);

  return {
    groups,
    totalFiles: groups.reduce((s, g) => s + g.fileCount, 0),
    totalSize: groups.reduce((s, g) => s + g.totalSize, 0),
    scannedAt: Date.now(),
    complete: !ctx.incomplete,
    truncatedBy: ctx.truncatedBy || null,   // 'files'|'depth'|'errors'|null：UI 提示扫描不完整的原因
    scanErrors: ctx.errors,
    cachedDirs: ctx.cachedDirs || 0   // S2：本次复用缓存的目录数（0 = 全量扫描）
  };
}

module.exports = { configure, scan, fmtSize, _walk: walk, MAX_SCAN_FILES };   // _walk 供上限标记单测（小 maxFiles 注入）
