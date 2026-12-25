'use strict';
/**
 * Keepsake v0.7 测试夹具（工单 V07-00）
 * ============================================================================
 * 一键生成 / 重置 / 校验一套与真实 userData + 归档目录同构的离线确定性夹具，
 * 供备份恢复、存储治理、导出、标签筛选、完整性巡检等后续工单复用。
 *
 * 磁盘布局（root = 夹具 userData 根目录；媒体归档根在 root/Keepsake）：
 *   root/
 *     fixture-v07-manifest.json   夹具清单（文件相对路径 / 字节数 / sha256 / 计数 / seed / 场景）
 *     settings.json               应用设置（无任何真实密钥）
 *     subs.json                   订阅数组（快照）
 *     subs.db                     订阅行级 SQLite（表 subs，node:sqlite）
 *     source-index.json           来源索引快照（绝对路径 → 记录）
 *     source-index.db             来源索引 + 归档清单行级 SQLite（表 source_index / manifests）
 *     archive-manifest.json       归档清单快照（archiveId → ArchiveItem）
 *     tasks.json                  队列任务数组（快照）
 *     tasks.db                    队列任务行级 SQLite（表 tasks）
 *     text-index.json             全文检索索引快照（docs / index）
 *     text-index.db               全文检索 SQLite（表 docs / postings / meta）
 *     library-cache.db            媒体库目录签名缓存（表 library_dirs）
 *     cookies.enc                 凭据占位（固定标记字节，非真实 DPAPI 密文）
 *     logs/keepsake.log           日志占位
 *     engines/                    引擎目录占位
 *     asr-models/                 转写模型目录占位
 *     thumbnails/                 封面缩略图占位
 *     Keepsake/                   归档媒体根（{site}/{uploader}/{title} [id].ext 同真实结构）
 *
 * API（全部同步；无网络、无 Electron 依赖）：
 *   generate(root, opts)  -> { ok, root, count, profile, counts, totalBytes, scenarios, files }
 *       opts: { count=1000, seed=42, reset=true, profile={video,image,article,other} }
 *       reset=true 且 root 已有夹具标记 → 先清掉自己生成的内容再重建；
 *       root 非空且无标记 → 拒绝覆盖（安全闸）。
 *   reset(root)           -> { ok: true }   仅在存在夹具标记时删除自己生成的内容。
 *   verify(root)          -> { ok, errors:[{type,path,reason}], counts }
 *       校验：清单存在、文件存在、大小一致、sha256 一致（DB 文件比对行数）、各 DB 行数与清单一致。
 *   readChecksums(root)   -> { files:[{rp,size,sha256,kind}], totalBytes, count, seed }（读清单，不重算）
 *
 * CLI：
 *   node _tools/fixture_v07.js --root <dir> [--count 1000] [--seed 42]
 *   node _tools/fixture_v07.js --root <dir> --verify
 *   node _tools/fixture_v07.js --root <dir> --reset
 *   退出码：0 成功 / 1 校验失败或生成失败 / 2 参数缺失。
 *
 * 确定性：内容字节由 seed 经 mulberry32 + sha256 派生，时间戳取固定基准日；
 * 唯一非确定字段是清单里的 generatedAt（墙钟时间），文件级哈希可复现。
 *
 * 安全：所有写入限制在 root 内；拒绝空路径、仓库目录、AppData / 用户主目录等真实数据路径。
 * ============================================================================
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const sstore = require('../app/lib/sqlite_store.js');
const medialib = require('../app/lib/medialib.js');

const MANIFEST_NAME = 'fixture-v07-manifest.json';
const FORMAT = 'keepsake-fixture-v07';
const BASE_DATE = Date.parse('2026-01-15T00:00:00.000Z');
const MEDIA_DIR = 'Keepsake';

// ---------------------------------------------------------------------------
// 确定性 PRNG（mulberry32）
// ---------------------------------------------------------------------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 内容词池（确定性生成标题 / UP主 / 站点）
// ---------------------------------------------------------------------------
const SITES = ['bilibili', 'youtube', 'xiaohongshu', 'zhihu', 'kuaishou', 'xhs'];
const UPLOADERS = ['UP主甲', '科技小站', '影视杂货铺', '知识漫步', 'DailyBytes', '手作日记', '历史长卷', '摄影随笔', '游戏解说', '财经观察'];
const TITLE_WORDS = ['归档', '复盘', '长读', '测评', '记录', '随想', '合集', '访谈', '教程', '随笔'];
const IMG_NAMES = ['img-001', 'img-002', 'img-003'];
const VIDEO_EXTS = ['.mp4', '.mp4', '.mkv', '.webm'];
const IMG_EXTS = ['.jpg', '.jpg', '.png', '.webp'];
const AUDIO_EXTS = ['.mp3', '.m4a'];

function pick(rng, arr) { return arr[Math.floor(rng() * arr.length) % arr.length]; }

// ---------------------------------------------------------------------------
// 安全闸
// ---------------------------------------------------------------------------
const FORBIDDEN_SEGMENTS = new Set([
  'roaming', 'local storage', 'keepsake', 'dgo', 'fetchie',
  'desktop', 'documents', 'downloads',
]);

function assertSafeRoot(root) {
  if (typeof root !== 'string' || !root.trim()) throw new Error('root 为空路径，拒绝执行');
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root) throw new Error('root 不能是盘符根目录: ' + resolved);
  const home = os.homedir();
  if (resolved === home) throw new Error('root 不能是用户主目录: ' + resolved);
  if (home.startsWith(resolved + path.sep)) throw new Error('root 不能是用户主目录的上级路径: ' + resolved);
  const lower = resolved.toLowerCase();
  // 真实应用 userData 位于 AppData/Roaming/<应用名>；AppData/Local/Temp 是允许的临时区，其余 AppData/Local 一律拒绝
  if (/appdata[\\/]roaming/.test(lower)) throw new Error('root 命中 AppData/Roaming 真实数据目录: ' + resolved);
  if (/appdata[\\/]local[\\/]/.test(lower) && !/appdata[\\/]local[\\/]temp([\\/]|$)/.test(lower)) {
    throw new Error('root 命中 AppData/Local 应用数据目录（仅允许 Temp）: ' + resolved);
  }
  if (lower.includes('keepsake-audit') || lower.includes('.dsh')) throw new Error('root 命中审计仓库目录: ' + resolved);
  const segs = resolved.split(path.sep).filter(Boolean).map(s => s.toLowerCase());
  for (const seg of segs) {
    if (FORBIDDEN_SEGMENTS.has(seg)) throw new Error('root 命中受保护目录段「' + seg + '」: ' + resolved);
  }
  return resolved;
}

function safeJoin(root, rel) {
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error('路径越界（在 root 之外）: ' + rel);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sha256FileSync(abs) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(abs, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 16);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

// 确定性 stub 字节：头部标记文本 + sha256 派生填充，size 字节
function stubBytes(seedKey, size) {
  const h = crypto.createHash('sha256').update(String(seedKey)).digest();
  const buf = Buffer.alloc(Math.max(1, size));
  for (let i = 0; i < buf.length; i++) buf[i] = h[i % 32];
  const header = '# Keepsake v0.7 fixture stub | ' + seedKey + ' | ' + size + ' bytes\n';
  buf.write(header, 0, Math.min(header.length, buf.length), 'utf-8');
  return buf;
}

// 极简 SRT（确定性）：cue 数 cues
function srtBytes(seedKey, cues) {
  const lines = [];
  for (let i = 1; i <= cues; i++) {
    const t = i * 4;
    const hh = String(Math.floor(t / 3600)).padStart(2, '0');
    const mm = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
    const ss = String(t % 60).padStart(2, '0');
    lines.push(String(i), `${hh}:${mm}:${ss},000 --> ${hh}:${mm}:${ss + 3},000`, `夹具字幕 ${seedKey} 第 ${i} 条`, '');
  }
  return Buffer.from(lines.join('\n'), 'utf-8');
}

// 2-gram 倒排分词（中文相邻 2 字 + 英文/数字词），与 textindex 语义同口径
function tokensOf(text) {
  const toks = [];
  const en = String(text || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  toks.push(...en);
  for (const seg of (String(text || '').match(/[一-鿿]+/g) || [])) {
    if (seg.length === 1) toks.push(seg);
    else for (let i = 0; i < seg.length - 1; i++) toks.push(seg.slice(i, i + 2));
  }
  return [...new Set(toks)];
}

function relOf(abs, root) { return path.relative(root, abs).split(path.sep).join('/'); }

function pruneEmptyDirs(root) {
  const walk = dir => {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    for (const n of names) {
      const abs = path.join(dir, n);
      if (fs.statSync(abs).isDirectory()) { walk(abs); try { if (!fs.readdirSync(abs).length) fs.rmdirSync(abs); } catch (e) {} }
    }
  };
  walk(root);
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
function profileFor(count, profile) {
  const p = Object.assign({ video: 150, image: 500, article: 250, other: 100 }, profile || {});
  const total = p.video + p.image + p.article + p.other;
  const out = {
    video: Math.round(count * p.video / total),
    image: Math.round(count * p.image / total),
    article: Math.round(count * p.article / total),
    other: 0,
  };
  out.other = Math.max(0, count - out.video - out.image - out.article);
  return out;
}

// ---------------------------------------------------------------------------
// 生成主流程
// ---------------------------------------------------------------------------
function generate(root, opts) {
  opts = opts || {};
  const seed = Number.isFinite(Number(opts.seed)) ? Number(opts.seed) : 42;
  let count = 1000;
  if (opts.count !== undefined) {
    const n = Number(opts.count);
    if (!Number.isFinite(n) || Math.floor(n) !== n || n <= 0) throw new Error('count 必须为正整数（收到: ' + String(opts.count) + '）');
    count = n;
  }
  const reset = opts.reset !== false;

  const resolved = assertSafeRoot(root);
  if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) throw new Error('root 必须是目录: ' + resolved);

  if (fs.existsSync(resolved)) {
    const marker = path.join(resolved, MANIFEST_NAME);
    if (fs.existsSync(marker)) {
      if (reset) _wipeMarked(resolved);
      else throw new Error('目标目录已有夹具（' + MANIFEST_NAME + '），reset:false 会残留旧夹具文件；请用 reset:true 或换新目录: ' + resolved);
    } else {
      const names = fs.readdirSync(resolved);
      if (names.length) throw new Error('目标目录非空且无夹具标记，拒绝覆盖: ' + resolved);
    }
  }
  fs.mkdirSync(resolved, { recursive: true });

  const rng = mulberry32(seed);
  const profile = profileFor(count, opts.profile);

  const ctx = {
    root: resolved,
    files: [],
    scenarios: { truncated: [], longText: [], unicode: [], caseCollision: [], duplicates: [] },
    counts: { entries: 0, videos: 0, images: 0, articles: 0, others: 0, subs: 0, tasks: 0,
      textDocs: 0, sourceIndex: 0, archives: 0, dbSubs: 0, dbSourceIndex: 0, dbManifests: 0,
      dbTasks: 0, dbTextDocs: 0, dbLibraryDirs: 0 },
    textDocs: Object.create(null),
    textIndex: Object.create(null),
    sourceIndex: Object.create(null),
    archives: Object.create(null),
    subs: [],
    tasks: [],
    videoFiles: [],
    articleEntries: [],
  };

  // ---- 类型序列与场景计划 ----
  const plan = buildPlan(count, profile);
  const unicodeSet = new Set(plan.unicode);
  const casePair = plan.caseCollision;
  const dupPairs = plan.duplicates;

  let seq = 0;
  for (const kind of plan.kinds) {
    const i = seq++;
    const seedKey = `fixture-${seed}-${i}`;
    const isUnicode = unicodeSet.has(i);
    if (kind === 'video') buildVideo(ctx, rng, i, seedKey, { isUnicode });
    else if (kind === 'image') buildImage(ctx, rng, i, seedKey, { isUnicode });
    else if (kind === 'article') buildArticle(ctx, rng, i, seedKey, { isUnicode });
    else buildOther(ctx, rng, i, seedKey, { isUnicode });
  }

  // 同名不同大小写（两个独立目录，避免 Windows 大小写不敏感撞名）
  if (casePair) buildCaseCollision(ctx, rng, casePair);

  // 重复字节对（不同目录、内容完全一致）
  for (const pair of dupPairs) buildDuplicatePair(ctx, pair);

  // ---- 边界场景落地（截断 / 长文本）----
  applyScenarios(ctx);

  // ---- 订阅 / 任务 ----
  buildSubs(ctx, rng);
  buildTasks(ctx, rng);

  // ---- 快照 JSON ----
  writeSettings(ctx);
  writeJsonSnapshot(ctx, 'subs.json', ctx.subs);
  writeJsonSnapshot(ctx, 'source-index.json', ctx.sourceIndex);
  writeJsonSnapshot(ctx, 'archive-manifest.json', ctx.archives);
  writeJsonSnapshot(ctx, 'tasks.json', ctx.tasks);
  writeJsonSnapshot(ctx, 'text-index.json', { version: 1, docs: ctx.textDocs, index: ctx.textIndex });

  // ---- SQLite 行级库 ----
  ctx.counts.dbSubs = writeRowsDb(ctx, 'subs.db', 'subs', ctx.subs.map(s => [s.id, s]));
  ctx.counts.dbSourceIndex = writeRowsDb(ctx, 'source-index.db', 'source_index', Object.entries(ctx.sourceIndex));
  ctx.counts.dbManifests = writeRowsDb(ctx, 'source-index.db', 'manifests', Object.entries(ctx.archives));
  ctx.counts.dbTasks = writeRowsDb(ctx, 'tasks.db', 'tasks', ctx.tasks.map(t => [t.id, t]));
  ctx.counts.dbTextDocs = writeTextIndexDb(ctx);
  ctx.counts.dbLibraryDirs = writeLibraryCacheDb(ctx);
  registerDbFiles(ctx, ['subs.db', 'source-index.db', 'tasks.db', 'text-index.db', 'library-cache.db']);
  // DB 内容摘要（行数之外的第二道对账）：只比行数会漏掉"行数不变、内容被改"
  ctx.dbDigests = {};
  for (const rel of ['subs.db', 'source-index.db', 'tasks.db', 'text-index.db', 'library-cache.db']) {
    ctx.dbDigests[rel] = _dbDigest(safeJoin(resolved, rel));
  }
  cleanupSidecars(resolved);

  // ---- 占位目录与文件 ----
  writePlaceholders(ctx);

  // ---- 清单 ----
  const totalBytes = ctx.files.reduce((s, f) => s + f.size, 0);
  const manifest = {
    format: FORMAT,
    version: 1,
    seed,
    count: ctx.counts.entries,
    profile,
    generatedAt: new Date().toISOString(),
    root: resolved,
    totalBytes,
    files: ctx.files.map(f => ({ rp: f.rp, size: f.size, sha256: f.sha256, kind: f.kind, scenario: f.scenario || null })),
    dbs: ctx.dbDigests,
    counts: ctx.counts,
    scenarios: ctx.scenarios,
    note: 'Keepsake v0.7 离线测试夹具；cookies.enc 为占位字节，不含真实凭据；媒体文件为确定性 stub。',
  };
  writeFile(ctx, MANIFEST_NAME, Buffer.from(JSON.stringify(manifest, null, 2), 'utf-8'), 'manifest');

  return {
    ok: true, root: resolved, count: ctx.counts.entries, profile, seed,
    counts: ctx.counts, totalBytes, scenarios: ctx.scenarios, files: ctx.files.length,
  };
}

// ---- 计划：类型序列 + 场景下标 ----
function buildPlan(count, profile) {
  const kinds = [];
  const push = (k, n) => { for (let i = 0; i < n; i++) kinds.push(k); };
  push('video', profile.video); push('image', profile.image);
  push('article', profile.article); push('other', profile.other);
  // 确定性打乱（不影响计数）
  const rng = mulberry32(99);
  for (let i = kinds.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [kinds[i], kinds[j]] = [kinds[j], kinds[i]];
  }
  const unicode = [5, 6, 7, 8, 9, 10].filter(i => i < count);
  const caseCollision = count >= 2 ? [count - 2, count - 1] : null;
  const duplicates = count >= 6 ? [[count - 6, count - 5], [count - 4, count - 3], [count - 2, count - 1]] : [];
  return { kinds, unicode, caseCollision, duplicates };
}

// ---- 各条目构建 ----
function titleOf(rng, i, opts) {
  const word = pick(rng, TITLE_WORDS);
  const base = `${word}记录 ${String(i).padStart(4, '0')}`;
  if (opts.isUnicode) return `合集 ${base}（测试）, 笔记 🎬 #${i}`;
  return base;
}

function buildVideo(ctx, rng, i, seedKey, opts) {
  const site = pick(rng, SITES);
  const up = pick(rng, UPLOADERS);
  const title = titleOf(rng, i, opts);
  const ext = opts.isUnicode ? '.mp4' : pick(rng, VIDEO_EXTS);
  const id = `BV1fixture${String(i).padStart(6, '0')}`;
  const stem = `${title} [${id}]`;
  const relDir = `${MEDIA_DIR}/${site}/${up}`;
  const rel = `${relDir}/${stem}${ext}`;

  const buf = stubBytes(seedKey, 2048);
  writeFile(ctx, rel, buf, 'media', opts.isTruncated ? 'truncated' : null);

  const url = `https://www.bilibili.com/video/${id}`;
  const abs = path.join(ctx.root, rel);

  // sidecar：nfo（复用真实 medialib 组装）、poster、字幕、info.json
  const nfo = medialib.buildNfo({
    title, description: `夹具视频简介 ${i}`, uploader: up,
    publishedAt: BASE_DATE + i * 60000, tags: ['夹具', '测试'],
    sourceUrl: url, sourceId: id, site: 'bilibili', dateAdded: BASE_DATE + i * 60000,
  });
  writeFile(ctx, `${relDir}/${stem}.nfo`, Buffer.from(nfo, 'utf-8'), 'media');
  writeFile(ctx, `${relDir}/${stem}-poster.jpg`, stubBytes(seedKey + '-poster', 1024), 'media');

  const cues = opts.isLong ? 500 : 12;
  const srt = srtBytes(seedKey, cues);
  writeFile(ctx, `${relDir}/${stem}.zh-Hans.srt`, srt, 'text', opts.isLong ? 'longText' : null);

  const info = { id, title, uploader: up, ext, url, fixture: true };
  writeFile(ctx, `${relDir}/${stem}.info.json`, Buffer.from(JSON.stringify(info, null, 2), 'utf-8'), 'json');

  // 索引 / 清单
  const files = [{ rp: relOf(abs, ctx.root), size: buf.length, verifiedAt: BASE_DATE + i * 60000, sha256: sha256Buf(buf), missing: false }];
  recordArchive(ctx, id, url, 'sub', null, title, files);
  recordSource(ctx, abs, { url, via: 'sub', archiveId: id, title, at: BASE_DATE + i * 60000 });
  indexTextDoc(ctx, abs, `${relDir}/${stem}.zh-Hans.srt`, title, up, 'subtitle');
  ctx.videoFiles.push({ rel, seedKey, title, stem, relDir });

  ctx.counts.videos++; ctx.counts.entries++;
  if (opts.isUnicode) ctx.scenarios.unicode.push(rel);
}

function buildImage(ctx, rng, i, seedKey, opts) {
  const site = pick(rng, SITES);
  const author = pick(rng, UPLOADERS);
  const title = titleOf(rng, i, opts);
  const relDir = `${MEDIA_DIR}/${site}/${author}/${title}`;
  const n = 1 + Math.floor(rng() * 3);
  const urls = [];
  const files = [];
  for (let k = 0; k < n; k++) {
    const ext = pick(rng, IMG_EXTS);
    const rel = `${relDir}/${IMG_NAMES[k]}${ext}`;
    const buf = stubBytes(seedKey + '-img' + k, 1024);
    writeFile(ctx, rel, buf, 'media');
    const abs = path.join(ctx.root, rel);
    urls.push(`https://example.com/${seedKey}-${k}`);
    files.push({ rp: relOf(abs, ctx.root), size: buf.length, verifiedAt: BASE_DATE + i * 60000, sha256: sha256Buf(buf), missing: false });
  }
  // note.md
  const note = `# ${title}\n\n作者：${author}\n夹具图集笔记 ${i}。\n`;
  const noteRel = `${relDir}/note.md`;
  writeFile(ctx, noteRel, Buffer.from(note, 'utf-8'), 'text');

  const archiveId = `gal-${seedKey}`;
  const url = urls[0];
  recordArchive(ctx, archiveId, url, 'task', null, title, files);
  for (const f of files) recordSource(ctx, path.join(ctx.root, f.rp), { url, via: 'task', archiveId, title, at: BASE_DATE + i * 60000 });
  indexTextDoc(ctx, path.join(ctx.root, noteRel), noteRel, title, author, 'note');

  ctx.counts.images++; ctx.counts.entries++;
  if (opts.isUnicode) ctx.scenarios.unicode.push(relDir);
}

function buildArticle(ctx, rng, i, seedKey, opts) {
  const author = pick(rng, UPLOADERS);
  const title = titleOf(rng, i, opts);
  const relDir = `${MEDIA_DIR}/article/${author}/${title}`;
  const url = `https://example.com/article/${seedKey}`;

  const para = `这是夹具文章《${title}》的正文段落，用于全文检索与归档完整性测试。`;
  const mdBody = opts.isLong ? (para + '\n\n').repeat(120) : para;
  const md = `# ${title}\n\n> ${author} · 2026-01-15\n> 原文：${url}\n\n${mdBody}\n`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${author}</p><article>${mdBody}</article></body></html>`;

  const meta = {
    kind: 'keepsake-article', engine: 'article', url, finalUrl: url, title, author,
    publishTime: '2026-01-15', site: 'article', archivedAt: new Date(BASE_DATE).toISOString(),
    contentHash: sha256Buf(Buffer.from(mdBody, 'utf-8')), textLength: mdBody.length,
    imagesTotal: 1, imagesLocal: 1, imagesFailed: 0, status: 'ok',
    lastCheckedAt: null, editedAt: null, deletedAt: null,
  };

  const relMd = `${relDir}/article.md`;
  const relHtml = `${relDir}/index.html`;
  const relMeta = `${relDir}/meta.json`;
  const relImg = `${relDir}/assets/img-001.png`;
  writeFile(ctx, relHtml, Buffer.from(html, 'utf-8'), 'text');
  writeFile(ctx, relMd, Buffer.from(md, 'utf-8'), 'text', opts.isLong ? 'longText' : null);
  writeFile(ctx, relMeta, Buffer.from(JSON.stringify(meta, null, 2), 'utf-8'), 'json');
  writeFile(ctx, relImg, stubBytes(seedKey + '-cover', 1024), 'media');

  const files = [relHtml, relMd, relMeta, relImg].map(rel => {
    const abs = path.join(ctx.root, rel);
    const st = fs.statSync(abs);
    return { rp: rel, size: st.size, verifiedAt: BASE_DATE + i * 60000, sha256: sha256FileSync(abs), missing: false };
  });
  recordArchive(ctx, `art-${seedKey}`, url, 'task', null, title, files);
  recordSource(ctx, path.join(ctx.root, relMd), { url, via: 'task', archiveId: `art-${seedKey}`, title, at: BASE_DATE + i * 60000 });
  indexTextDoc(ctx, path.join(ctx.root, relMd), relMd, title, author, 'article');
  ctx.articleEntries.push({ relMd, title, author, url });

  ctx.counts.articles++; ctx.counts.entries++;
  if (opts.isUnicode) ctx.scenarios.unicode.push(relDir);
}

function buildOther(ctx, rng, i, seedKey, opts) {
  const site = pick(rng, SITES);
  const up = pick(rng, UPLOADERS);
  const title = titleOf(rng, i, opts);
  const ext = pick(rng, AUDIO_EXTS);
  const rel = `${MEDIA_DIR}/${site}/${up}/${title}${ext}`;
  const buf = stubBytes(seedKey, 1536);
  writeFile(ctx, rel, buf, 'media');
  const url = `https://example.com/audio/${seedKey}`;
  recordArchive(ctx, `oth-${seedKey}`, url, 'task', null, title,
    [{ rp: relOf(path.join(ctx.root, rel), ctx.root), size: buf.length, verifiedAt: BASE_DATE + i * 60000, sha256: sha256Buf(buf), missing: false }]);
  recordSource(ctx, path.join(ctx.root, rel), { url, via: 'task', archiveId: `oth-${seedKey}`, title, at: BASE_DATE + i * 60000 });
  ctx.counts.others++; ctx.counts.entries++;
  if (opts.isUnicode) ctx.scenarios.unicode.push(rel);
}

function buildCaseCollision(ctx, rng, pair) {
  const [a, b] = pair;
  const dirA = `${MEDIA_DIR}/case-demo/Report Alpha`;
  const dirB = `${MEDIA_DIR}/case-demo-beta/report alpha`;
  writeFile(ctx, `${dirA}/Report.jpg`, stubBytes('case-A', 1024), 'media');
  writeFile(ctx, `${dirB}/report.jpg`, stubBytes('case-B', 1024), 'media');
  ctx.scenarios.caseCollision.push(`${dirA}/Report.jpg`, `${dirB}/report.jpg`);
}

function buildDuplicatePair(ctx, pair) {
  const [x, y] = pair;
  const shared = stubBytes('dup-' + x, 1024);
  const dirX = `${MEDIA_DIR}/duplicates/dup-${x}`;
  const dirY = `${MEDIA_DIR}/duplicates/dup-${y}`;
  writeFile(ctx, `${dirX}/shared.jpg`, shared, 'media');
  writeFile(ctx, `${dirY}/shared.jpg`, shared, 'media');
  ctx.scenarios.duplicates.push(`${dirX}/shared.jpg`, `${dirY}/shared.jpg`);
}

// ---- 边界场景落地：截断文件 / 长文稿 ----
function applyScenarios(ctx) {
  // 截断：前 3 个视频 stub 截半（供完整性巡检标记损坏场景）
  ctx.videoFiles.slice(0, 3).forEach(v => {
    const buf = stubBytes(v.seedKey, Math.floor(2048 / 2));
    rewriteFile(ctx, v.rel, buf);
    updateArchiveFile(ctx, v.rel, buf);
    ctx.scenarios.truncated.push(v.rel);
  });
  // 长文稿：前 2 篇文章 article.md 放大（供长文本 / 导出不 OOM 场景）
  ctx.articleEntries.slice(0, 2).forEach(a => {
    const para = `这是夹具文章《${a.title}》的长正文段落，用于全文检索与归档完整性测试。`;
    const md = `# ${a.title}\n\n> ${a.author} · 2026-01-15\n> 原文：${a.url}\n\n${(para + '\n\n').repeat(120)}\n`;
    const buf = Buffer.from(md, 'utf-8');
    rewriteFile(ctx, a.relMd, buf);
    updateArchiveFile(ctx, a.relMd, buf);
    ctx.scenarios.longText.push(a.relMd);
  });
}

function rewriteFile(ctx, rel, buf) {
  const abs = safeJoin(ctx.root, rel);
  fs.writeFileSync(abs, buf);
  const entry = ctx.files.find(f => f.rp === rel);
  if (entry) { entry.size = buf.length; entry.sha256 = sha256Buf(buf); }
  else ctx.files.push({ rp: rel, size: buf.length, sha256: sha256Buf(buf), kind: 'text', scenario: null });
}

function updateArchiveFile(ctx, rel, buf) {
  for (const arch of Object.values(ctx.archives)) {
    const f = (arch.files || []).find(x => x.rp === rel);
    if (f) { f.size = buf.length; f.sha256 = sha256Buf(buf); f.verifiedAt = BASE_DATE; }
  }
}

// ---- 索引 / 清单记录 ----
function recordArchive(ctx, archiveId, url, via, subId, title, files) {
  ctx.archives[archiveId] = {
    archiveId, url, via, subId: subId || null, title,
    capturedAt: BASE_DATE, expectedFiles: files.length, expectedKnown: true,
    actualFiles: files.filter(f => !f.missing).length, files,
  };
  ctx.counts.archives++;
}

function recordSource(ctx, abs, rec) {
  ctx.sourceIndex[abs] = rec;
  ctx.counts.sourceIndex++;
}

function indexTextDoc(ctx, abs, rel, title, up, kind) {
  const st = fs.statSync(abs);
  const toks = tokensOf(title + ' ' + up);
  ctx.textDocs[abs] = { mtime: BASE_DATE, size: st.size, title, up, tokens: toks.length, src: rel, kind, nameKey: title };
  for (const t of toks) (ctx.textIndex[t] || (ctx.textIndex[t] = [])).push(abs);
  ctx.counts.textDocs++;
}

// ---- 订阅 / 任务 ----
function buildSubs(ctx, rng) {
  const kinds = ['bilibili', 'youtube', 'xiaohongshu', 'zhihu', 'kuaishou', 'rss'];
  for (let i = 0; i < 24; i++) {
    const kind = pick(rng, kinds);
    const id = `sub-${String(i).padStart(4, '0')}`;
    const url = `https://example.com/sub/${id}`;
    ctx.subs.push({
      id, url, kind, uid: `uid-${i}`, handle: null, fid: null, subtype: null, listId: null,
      gdlForm: null, manualOnly: false, listSemantics: 'author', ownerId: null,
      name: `${pick(rng, UPLOADERS)} 订阅 ${i}`, _auto: true,
      lastCheck: BASE_DATE + i * 60000, lastNew: BASE_DATE, known: [], checked: i, baselined: true,
      autoBackfill: false, group: '', intervalMin: 0, userPaused: i % 7 === 0,
      autoTranscribe: false, autoSubs: false, autoAudio: false, latestN: 0, maxBackfill: 0,
      lastSeen: [], goneSeen: {}, goneSuspected: {}, invalidIds: [],
    });
  }
  ctx.counts.subs = ctx.subs.length;
}

function buildTasks(ctx, rng) {
  const statuses = ['done', 'done', 'done', 'queued', 'error', 'partial'];
  for (let i = 0; i < 40; i++) {
    const id = `task-${String(i).padStart(5, '0')}`;
    const status = pick(rng, statuses);
    ctx.tasks.push({
      id, url: `https://example.com/task/${id}`, engine: pick(rng, ['yt-dlp', 'gallery-dl', 'direct']),
      _intentEngine: 'yt-dlp', status, progress: status === 'done' ? 100 : Math.floor(rng() * 50),
      title: `任务 ${i}`, uploader: pick(rng, UPLOADERS), filePath: null, fileCount: 0,
      error: status === 'error' ? '夹具模拟失败' : null, addedAt: BASE_DATE + i * 60000,
      _subId: i % 3 === 0 ? `sub-${String(i % 24).padStart(4, '0')}` : null,
      _knownIds: [], _pageUrl: null, outputFiles: [], _doneAt: status === 'done' ? BASE_DATE + i * 60000 : null,
    });
  }
  ctx.counts.tasks = ctx.tasks.length;
}

// ---- 快照 / DB 写入 ----
function writeJsonSnapshot(ctx, rel, obj) {
  writeFile(ctx, rel, Buffer.from(JSON.stringify(obj, null, 2), 'utf-8'), 'json');
}

function writeFile(ctx, rel, buf, kind, scenario) {
  const abs = safeJoin(ctx.root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf);
  const entry = { rp: rel, size: buf.length, sha256: sha256Buf(buf), kind, scenario: scenario || null };
  ctx.files.push(entry);
  return abs;
}

function writeRowsDb(ctx, dbRel, table, entries) {
  const abs = safeJoin(ctx.root, dbRel);
  const rows = sstore.openRows(abs, { table });
  rows.reconcile(entries);
  const n = rows.count();
  rows.close();
  return n;
}

// DB 文件在同库所有表写完后统一登记（多次 reconcile 会改库大小/哈希）
function registerDbFiles(ctx, rels) {
  for (const rel of rels) {
    const abs = safeJoin(ctx.root, rel);
    const st = fs.statSync(abs);
    ctx.files.push({ rp: rel, size: st.size, sha256: sha256FileSync(abs), kind: 'db', scenario: null });
  }
}

function writeTextIndexDb(ctx) {
  const abs = safeJoin(ctx.root, 'text-index.db');
  const db = sstore.openDb(abs);
  sstore.ensureSchema(db);
  sstore.setMeta(db, 'imported', '1');
  const r = sstore.importJson(db, { docs: ctx.textDocs, index: ctx.textIndex });
  db.close();
  return r.docs;
}

function writeLibraryCacheDb(ctx) {
  const dirs = Object.create(null);
  for (const [abs, rec] of Object.entries(ctx.sourceIndex)) {
    const dir = path.dirname(abs);
    if (!dirs[dir]) dirs[dir] = { mtimeMs: BASE_DATE, sig: 'fixture', files: [], articleDirs: [], articleFp: {} };
  }
  const entries = Object.entries(dirs);
  const n = writeRowsDb(ctx, 'library-cache.db', 'library_dirs', entries);
  return n;
}

function writeSettings(ctx) {
  const settings = {
    outDir: path.join(ctx.root, MEDIA_DIR),
    notifyDone: true, notifyMode: 'each', minFreeMB: 1000, maxConcurrent: 2,
    rateLimitMB: 0, cookieBrowser: '', biliLine: '', backfillParallel: 3,
    autoCbz: false, mediaLibMode: true, biliDanmaku: true, autoSubtitle: false,
    srtKeep: 'all', clipboardWatch: false, wereadEnabled: true,
    ui: { theme: 'auto', accent: 'brand', layout: 'grid' },
    notifyRemote: { enable: false, channel: 'serverchan', token: '', webhookUrl: '',
      events: { gone: true, subNew: true, queueDone: true, subPaused: true } },
  };
  writeJsonSnapshot(ctx, 'settings.json', settings);
}

function writePlaceholders(ctx) {
  const log = [
    `[${new Date(BASE_DATE).toISOString()}] boot fixture v0.7 夹具生成（seed=${ctx.counts.entries}）`,
    `[${new Date(BASE_DATE).toISOString()}] info 占位日志，非真实运行记录`,
  ].join('\n');
  writeFile(ctx, 'logs/keepsake.log', Buffer.from(log, 'utf-8'), 'text');
  writeFile(ctx, 'engines/PLACEHOLDER.txt', Buffer.from('夹具占位目录：真实引擎按需下载到此。\n', 'utf-8'), 'text');
  writeFile(ctx, 'asr-models/PLACEHOLDER.txt', Buffer.from('夹具占位目录：真实转写模型按需下载到此。\n', 'utf-8'), 'text');
  writeFile(ctx, 'cookies.enc', Buffer.from('# Keepsake fixture placeholder — 非真实 DPAPI 密文，禁止复用\n', 'utf-8'), 'secret-placeholder');
  for (let i = 0; i < 6; i++) {
    const h = crypto.createHash('md5').update(`fixture-cover-${i}`).digest('hex').slice(0, 16);
    writeFile(ctx, `thumbnails/cover-${h}.jpg`, stubBytes(`cover-${i}`, 1024), 'media');
  }
}

// ---------------------------------------------------------------------------
// reset / verify / checksums
// ---------------------------------------------------------------------------
function _wipeMarked(resolved) {
  const manifestAbs = path.join(resolved, MANIFEST_NAME);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf-8')); } catch (e) { manifest = null; }
  if (manifest && Array.isArray(manifest.files)) {
    for (const f of manifest.files) {
      try { fs.rmSync(safeJoin(resolved, f.rp), { force: true }); } catch (e) {}
    }
  }
  try { fs.rmSync(manifestAbs, { force: true }); } catch (e) {}
  cleanupSidecars(resolved);
  pruneEmptyDirs(resolved);
}

// 清理 WAL 侧车（-wal/-shm）：提交内容已在主库，删除后重开可重建；
// 侧车含非确定元数据，不进夹具清单、不参与哈希比对。
function cleanupSidecars(root) {
  let names;
  try { names = fs.readdirSync(root); } catch (e) { return; }
  for (const n of names) {
    if (/\.(db-wal|db-shm)$/.test(n)) { try { fs.rmSync(path.join(root, n), { force: true }); } catch (e) {} }
  }
}

function reset(root) {
  const resolved = assertSafeRoot(root);
  if (!fs.existsSync(path.join(resolved, MANIFEST_NAME))) {
    throw new Error('无夹具标记清单，拒绝删除（reset 只清理自己生成的 root）: ' + resolved);
  }
  _wipeMarked(resolved);
  return { ok: true, root: resolved };
}

function _dbCount(dbRel, table) {
  const db = sstore.openDb(dbRel, { readOnly: true });
  try {
    const r = db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get();
    return r ? r.c : 0;
  } finally { db.close(); }
}

// 全表逐行序列化后排序哈希：行数不变但内容被改也能发现
function _dbDigest(absPath) {
  const db = sstore.openDb(absPath, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const h = crypto.createHash('sha256');
    const per = {};
    for (const t of tables) {
      const rows = db.prepare('SELECT * FROM "' + String(t.name).replace(/"/g, '""') + '"').all();
      const strs = rows.map(r => JSON.stringify(r, Object.keys(r || {}).sort())).sort();
      h.update(String(t.name) + '\u0000' + strs.length + '\u0000' + strs.join('\n') + '\u0000');
      per[t.name] = rows.length;
    }
    return { sha256: h.digest('hex'), tables: per };
  } finally { db.close(); }
}

function _sidecars(root) {
  try { return fs.readdirSync(root).filter(n => /\.(db-wal|db-shm)$/.test(n)); } catch (e) { return []; }
}

function _listAllFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) walk(path.join(dir, ent.name), r);
      else out.push(r);
    }
  };
  walk(root, '');
  return out;
}

function verify(root) {
  const resolved = assertSafeRoot(root);
  const errors = [];
  const manifestAbs = path.join(resolved, MANIFEST_NAME);
  if (!fs.existsSync(manifestAbs)) {
    return { ok: false, errors: [{ type: 'missing-manifest', path: MANIFEST_NAME, reason: '夹具标记清单不存在' }], counts: {} };
  }
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf-8')); }
  catch (e) { return { ok: false, errors: [{ type: 'manifest-parse', path: MANIFEST_NAME, reason: String(e && e.message) }], counts: {} }; }
  const preSidecars = new Set(_sidecars(resolved));

  for (const f of manifest.files || []) {
    const abs = safeJoin(resolved, f.rp);
    if (!fs.existsSync(abs)) { errors.push({ type: 'missing', path: f.rp, reason: '文件缺失' }); continue; }
    const st = fs.statSync(abs);
    if (st.size !== f.size) { errors.push({ type: 'size', path: f.rp, reason: `大小 ${st.size} ≠ 清单 ${f.size}` }); continue; }
    if (f.kind !== 'db') {
      const h = sha256FileSync(abs);
      if (h !== f.sha256) errors.push({ type: 'hash', path: f.rp, reason: 'sha256 不一致' });
    }
  }

  // 多余文件检查：目录里存在但清单未登记的文件（-wal/-shm 侧车与清单自身除外）
  try {
    const listed = new Set((manifest.files || []).map(f => f.rp));
    listed.add(MANIFEST_NAME);
    for (const rp of _listAllFiles(resolved)) {
      if (listed.has(rp) || /\.(db-wal|db-shm)$/.test(rp)) continue;
      errors.push({ type: 'extra', path: rp, reason: '目录中存在但清单未登记的文件' });
    }
  } catch (e) { errors.push({ type: 'extra-scan', path: '', reason: String(e && e.message) }); }

  // DB 行数 + 内容摘要对账（摘要仅在生成器写入了 dbs 节点时校验）
  const counts = manifest.counts || {};
  const dbChecks = [
    ['subs.db', 'subs', counts.dbSubs],
    ['source-index.db', 'source_index', counts.dbSourceIndex],
    ['source-index.db', 'manifests', counts.dbManifests],
    ['tasks.db', 'tasks', counts.dbTasks],
    ['text-index.db', 'docs', counts.dbTextDocs],
    ['library-cache.db', 'library_dirs', counts.dbLibraryDirs],
  ];
  try {
    for (const [rel, table, expected] of dbChecks) {
      const abs = safeJoin(resolved, rel);
      if (!fs.existsSync(abs)) { errors.push({ type: 'missing', path: rel, reason: 'DB 缺失' }); continue; }
      try {
        const n = _dbCount(abs, table);
        if (expected !== undefined && n !== expected) errors.push({ type: 'db-rows', path: rel, reason: `表 ${table} 行数 ${n} ≠ 清单 ${expected}` });
      } catch (e) { errors.push({ type: 'db-open', path: rel, reason: String(e && e.message) }); }
    }
    if (manifest.dbs && typeof manifest.dbs === 'object') {
      for (const [rel, exp] of Object.entries(manifest.dbs)) {
        const abs = safeJoin(resolved, rel);
        if (!fs.existsSync(abs)) continue; // 已报 missing
        try {
          const now = _dbDigest(abs);
          if (now.sha256 !== exp.sha256) errors.push({ type: 'db-digest', path: rel, reason: 'DB 内容摘要与清单不一致（行数可能未变但内容被改）' });
        } catch (e) { errors.push({ type: 'db-open', path: rel, reason: String(e && e.message) }); }
      }
    }
  } finally {
    // verify 只读校验不得在夹具目录留下副作用：清掉本次只读查询新生成的 -wal/-shm 侧车
    for (const n of _sidecars(resolved)) {
      if (!preSidecars.has(n)) { try { fs.rmSync(path.join(resolved, n), { force: true }); } catch (e) { /* 清理失败可忽略 */ } }
    }
  }

  return { ok: errors.length === 0, errors, counts };
}

function readChecksums(root) {
  const resolved = assertSafeRoot(root);
  const manifestAbs = path.join(resolved, MANIFEST_NAME);
  if (!fs.existsSync(manifestAbs)) throw new Error('夹具清单不存在: ' + resolved);
  const manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf-8'));
  return {
    files: manifest.files || [],
    totalBytes: manifest.totalBytes || 0,
    count: manifest.count ? manifest.count : (manifest.files || []).length,
    seed: manifest.seed,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { root: null, count: undefined, seed: undefined, verify: false, reset: false, error: null };
  const needVal = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) { out.error = flag + ' 缺少参数值'; return undefined; }
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--verify') out.verify = true;
    else if (a === '--reset') out.reset = true;
    else if (a === '--root') { const v = needVal(i, '--root'); if (v !== undefined) { out.root = v; i++; } }
    else if (a === '--count') { const v = needVal(i, '--count'); if (v !== undefined) { out.count = Number(v); i++; } }
    else if (a === '--seed') { const v = needVal(i, '--seed'); if (v !== undefined) { out.seed = Number(v); i++; } }
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) { console.error(args.error); process.exit(2); }
  if (!args.root) { console.error('缺少 --root <dir>'); process.exit(2); }
  try {
    if (args.verify) {
      const r = verify(args.root);
      if (r.ok) { console.log(`verify OK · ${r.counts.entries || 0} 条目 · 文件 ${(readChecksums(args.root).files).length} 个`); process.exit(0); }
      console.error('verify 失败：');
      for (const e of r.errors) console.error(`  [${e.type}] ${e.path} — ${e.reason}`);
      process.exit(1);
    }
    if (args.reset) {
      reset(args.root);
      console.log('reset OK · 已清理夹具 root: ' + args.root);
      process.exit(0);
    }
    const r = generate(args.root, { count: args.count, seed: args.seed, reset: true });
    console.log(`generate OK · 条目 ${r.counts.entries} · 文件 ${r.files} · ${(r.totalBytes / 1024).toFixed(1)} KB · seed=${r.seed}`);
    process.exit(0);
  } catch (e) {
    console.error('fixture 失败: ' + (e && e.message ? e.message : e));
    process.exit(1);
  }
}

module.exports = { generate, reset, verify, readChecksums, MANIFEST_NAME, assertSafeRoot };
if (require.main === module) main();
