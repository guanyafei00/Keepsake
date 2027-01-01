// 文稿全文检索（#70 增长③）：转写出的 .txt 内容可搜
// 实现：2-gram 倒排索引（中文按相邻 2 字切分，英文/数字按词）。
// S1 双驱动（2026-12-16）：默认 JSON（userData/text-index.json，旧行为零变化）；
// configure({driver:'sqlite'}) 走 SQLite WAL（app/lib/sqlite_store.js，行级写入
// 代替全量 stringify），JSON 快照只读保留——删 .db 即完整回落。召回语义零变化。
// 刻意不引 SQLite/FTS5 于默认路径（索引文件按需增量重建，千篇量级毫秒级可搜。
const fs = require('fs');
const path = require('path');
const { atomicWrite, readJson } = require('./jsonfile');
const subtitles = require('./subtitles');
const { insideDir } = require('./main_helpers');   // bug hunt P2 安全②：文稿候选 realpath 闸
const sstore = require('./sqlite_store');

let FILE = null;
let READ_ONLY = false;   // P3 夜审计持久化⑤：MCP 只读工具以 readOnly 配置——不自愈落盘、不隔离损坏文件
// docs/index 必须是 null 原型对象——普通对象的原型链上有 constructor/toString/hasOwnProperty，
// 文稿内容含这些词时 reindex 写入会命中原型键、search 的 `data.index[tk]` 判断被原型污染
let data = { version: 1, docs: Object.create(null), index: Object.create(null) };   // docs: path → { mtime, title, up, size } ; index: token → [path,...]
let _revMap = null;   // doc → token[] 反向表（懒构建，见 removeDoc；仅 JSON 驱动用）
let _ocrTextOf = null;   // V08-03a：图片 OCR 文本解析器 (mediaPath) => 缓存txt路径|null（由 main 注入；ocrOn=false 时返回 null）
let _ocrDir = null;      // V08-03a：OCR 缓存目录（snippet 回显 OCR 文本时放行的唯一界外根）
const OCR_IMAGE_RE = /\.(png|jpe?g|webp|bmp|gif)$/i;

// ---- S1 驱动开关 ----
// driver: 'json'（默认，旧行为）| 'sqlite'（WAL；不可用时如实回落 JSON 并 warn）
let DRIVER = 'json';
let _db = null;   // sqlite_store.openDb 句柄（DRIVER==='sqlite' 时非 null）
let _stmts = null;      // 2026-12-19 性能：prepared statement 缓存（原每次查询/写入都重新 prepare）
let _statsCache = null; // 2026-12-19 性能：stats() 缓存（原每次搜索都 COUNT(DISTINCT token) 全表扫）

function dbPathOf(file) {
  const p = String(file || '');
  return p.replace(/\.[^.\\/]+$/, '') + '.db';
}
function st(sql) {
  if (!_stmts) _stmts = new Map();
  let s = _stmts.get(sql);
  if (!s) { s = _db.prepare(sql); _stmts.set(sql, s); }
  return s;
}
function dbGetDoc(key) {
  const r = st('SELECT key, mtime, size, title, up, tokens, src, kind, name_key FROM docs WHERE key = ?').get(key);
  if (!r) return null;
  const rec = { mtime: r.mtime, size: r.size, title: r.title, up: r.up, tokens: r.tokens };
  if (r.src != null) rec.src = r.src;
  if (r.kind != null) rec.kind = r.kind;
  if (r.name_key != null) rec.nameKey = r.name_key;
  return rec;
}
// V08-07 性能：reindexAsync 按分片（每 ~100 条）整片一个事务——旧实现每篇 doc 一次
// BEGIN/COMMIT（8000 条文件名语料首次索引实测 ~8s，10 万条 ~100s 且分片间把主进程拖住）。
// reindex()（同步版/单测）仍逐篇独立事务；事务由调用方控制时（_inTx）dbPutDoc 不再自开事务。
let _inTx = false;
function dbPutDoc(key, rec, tokens) {
  const own = !_inTx;
  if (own) _db.exec('BEGIN');
  try {
    st('DELETE FROM postings WHERE key = ?').run(key);
    st('INSERT OR REPLACE INTO docs (key, mtime, size, title, up, tokens, src, kind, name_key) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(key, Number(rec.mtime) || 0, Number(rec.size) || 0, String(rec.title || ''), String(rec.up || ''),
        tokens.length, rec.src != null ? String(rec.src) : null,
        rec.kind != null ? String(rec.kind) : null,
        rec.nameKey != null ? String(rec.nameKey) : null);
    const ins = st('INSERT OR IGNORE INTO postings (token, key) VALUES (?,?)');
    for (const tk of tokens) ins.run(tk, key);
    if (own) _db.exec('COMMIT');
    _statsCache = null;
  } catch (e) { if (own) { try { _db.exec('ROLLBACK'); } catch (e2) {} } throw e; }
}
function dbDelDoc(key) {
  st('DELETE FROM postings WHERE key = ?').run(key);
  st('DELETE FROM docs WHERE key = ?').run(key);
  _statsCache = null;
}
function dbDocKeys() {
  const out = [];
  for (const r of st('SELECT key FROM docs').iterate()) out.push(r.key);
  return out;
}
function dbPostingsFor(token) {
  const out = [];
  for (const r of st('SELECT key FROM postings WHERE token = ?').iterate(token)) out.push(r.key);
  return out;
}

// JSON.parse（readJson 读回）产出普通对象，必须重建为 null 原型；非对象输入给空表
function toNullProto(obj) {
  return obj && typeof obj === 'object' && !Array.isArray(obj)
    ? Object.assign(Object.create(null), obj)
    : Object.create(null);
}

function configure({ file, readOnly, driver, ocrTextOf, ocrDir }) {
  FILE = file;
  READ_ONLY = !!readOnly;
  _ocrTextOf = typeof ocrTextOf === 'function' ? ocrTextOf : null;
  _ocrDir = ocrDir ? path.resolve(String(ocrDir)) : null;
  // 2026-12-19 修复（MCP 只读桥 + 迁移标记）：
//  - READ_ONLY 允许 sqlite 驱动：以只读连接（readOnly:true）查 text-index.db，绝不写盘；
//  - 迁移只做一次：meta.imported=1 标记，DB 合法为空（清空文稿）后重启不再从旧 JSON 复活；
//  - prepared statement 缓存随连接重建：_stmts 置空。
  _revMap = null;   // data 整体换新，反向表失效（懒重建，见 removeDoc）
  _saveDirty = false; _saveAttempts = 0;
  _statsCache = null;
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  // S1 驱动选择：显式 driver 优先；sqlite 不可用/损坏 DB 如实回落 JSON（保可用性）
  if (_db) { try { _db.close(); } catch (e) {} _db = null; }
  _stmts = null;
  DRIVER = 'json';
  if (driver === 'sqlite' && READ_ONLY) {
    try {
      const p = dbPathOf(file);
      if (fs.existsSync(p)) {
        _db = sstore.openDb(p, { readOnly: true });
        // 只读连接：不建表/不迁移/不写 meta——表不存在由后续查询兜底（search 外层 try 保护）
        _db.prepare('SELECT COUNT(*) c FROM docs').get();
        _db.prepare('SELECT token, key FROM postings WHERE token = ? LIMIT 0');
        DRIVER = 'sqlite';
      }
    } catch (e) { if (_db) { try { _db.close(); } catch (e2) {} _db = null; } _stmts = null; DRIVER = 'json'; }
  } else if (driver === 'sqlite' && !READ_ONLY) {
    if (!sstore.sqliteAvailable()) {
      console.warn('[textindex] driver=sqlite 但 node:sqlite 不可用，回落 JSON');
    } else {
      try {
        _db = sstore.openDb(dbPathOf(file));
        sstore.ensureSchema(_db);
        // 迁移标记：只有首次打开（无 imported 标记）且 DB 为空才导入旧 JSON；之后空库是合法态。
        if (sstore.getMeta(_db, 'imported') !== '1') {
          const n = _db.prepare('SELECT COUNT(*) c FROM docs').get().c;
          if (n === 0) {
            // 迁移：DB 空且 JSON 有货 → 无损导入（JSON 快照保留，删 .db 即回滚）
            const j = readJson(file, null, v => v && typeof v === 'object' && !Array.isArray(v)
              && v.docs && typeof v.docs === 'object' && !Array.isArray(v.docs)
              && v.index && typeof v.index === 'object' && !Array.isArray(v.index));
            if (j && Object.keys(j.docs).length) {
              const r = sstore.importJson(_db, j);
              console.log('[textindex] JSON → SQLite 迁移完成:', JSON.stringify(r));
            }
          }
          sstore.setMeta(_db, 'imported', '1');
        }
        DRIVER = 'sqlite';
      } catch (e) {
        if (_db) { try { _db.close(); } catch (e2) {} _db = null; }
        _stmts = null;
        console.warn('[textindex] SQLite 打开/迁移失败，回落 JSON:', e.message);
      }
    }
  }
  if (DRIVER === 'sqlite') { data = { version: 1, docs: Object.create(null), index: Object.create(null) }; return; }
  if (READ_ONLY) {
    // 只读：纯解析，损坏/缺失给空索引——绝不走 readJson 的隔离/degraded
    // 写路径（那是主进程的处置权，只读工具不得动用户数据文件）
    try {
      const v = JSON.parse(fs.readFileSync(FILE, 'utf-8').replace(/^\uFEFF/, ''));
      data = (v && typeof v === 'object' && !Array.isArray(v)
        && v.docs && typeof v.docs === 'object' && !Array.isArray(v.docs)
        && v.index && typeof v.index === 'object' && !Array.isArray(v.index))
        ? v : { version: 1, docs: {}, index: {} };
    } catch (e) { data = { version: 1, docs: {}, index: {} }; }
  } else {
    data = readJson(FILE, { version: 1, docs: {}, index: {} },
      v => v && typeof v === 'object' && !Array.isArray(v)
        && v.docs && typeof v.docs === 'object' && !Array.isArray(v.docs)
        && v.index && typeof v.index === 'object' && !Array.isArray(v.index));
  }
  data.docs = toNullProto(data.docs);
  data.index = toNullProto(data.index);
  // P3 条目级清洗：顶层类型对不代表条目合法——docs 值非对象、index 值非字符串数组
  // 会让 search/reindex 在 Set/includes 上崩。坏条目剔除，好条目原样保留。
  for (const k of Object.keys(data.docs)) {
    const d = data.docs[k];
    if (!d || typeof d !== 'object' || Array.isArray(d)) delete data.docs[k];
  }
  for (const k of Object.keys(data.index)) {
    const arr = data.index[k];
    if (!Array.isArray(arr)) { delete data.index[k]; continue; }
    const clean = arr.filter(x => typeof x === 'string');
    if (clean.length) data.index[k] = clean; else delete data.index[k];
  }
  // 复审第三批 P3 清洗后不一致不自愈：条目级清洗只删坏条目，docs 与 index
  // 互指不一致残留——①index 指向已删 doc（search 返回幽灵结果）；
  // ②doc 在但其 token 条目被清洗掉（reindex 见 mtime 未变跳过，永远搜不到）。
  // 自愈：剔除指向不存在 doc 的引用；有正文 token 数却无任何 index 引用的
  // doc 摘除（下轮 reindex 重新索引）；清洗/自愈有改动即落盘，不等下次增量。
  let healed = false;
  const referenced = new Set();
  for (const k of Object.keys(data.index)) {
    const clean = data.index[k].filter(p => data.docs[p]);
    if (clean.length !== data.index[k].length) healed = true;
    if (clean.length) { data.index[k] = clean; for (const p of clean) referenced.add(p); }
    else delete data.index[k];
  }
  for (const p of Object.keys(data.docs)) {
    const d = data.docs[p];
    if (!referenced.has(p) && d && Number(d.tokens) > 0) { delete data.docs[p]; healed = true; }
  }
  if (healed && FILE && !READ_ONLY) flush();   // 自愈落盘走 flush：失败进重试队列（见下）
}

// 分词：中英文混排通用。中文 → 相邻 2 字组（覆盖绝大多数短语查询）；英文/数字 → 小写词（≥2 字符）。
// cap：每篇最多取 20000 字符处理（超长文稿尾部不索引——转写文稿尾部通常是闲聊）
function tokenize(text) {
  const t = String(text || '').slice(0, 20000).toLowerCase();
  const out = new Set();
  const cjk = t.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) || [];
  for (const seg of cjk) for (let i = 0; i + 1 < seg.length; i++) out.add(seg.slice(i, i + 2));
  for (const w of (t.match(/[a-z0-9]{2,}/g) || [])) out.add(w);
  return [...out];
}

// 增量索引：entries = [{ path, title, up, src?, key? }]；默认文稿 = path 去扩展名 + .txt，mtime 没变跳过。
// 文章引擎接入（M-A3）：传 src = article.md 路径 + key = 文章目录路径——
// key 用目录是为了渲染层按媒体条目 path 直接命中搜索徽标；docs 里记 src 供 snippet 读原文
// 返回 { indexed, skipped, removed }
// 文稿源越界闸（bug hunt P2 安全②）：候选路径（同名 .txt/.srt、note.md、
// article.md）是下载目录内的符号链接/联接点时，stat/readFileSync 会跟随
// 到界外任意文件并把内容索引进全文检索（snippet 还会回显原文）。源文件
// realpath 必须落在条目媒体文件所在目录（文章条目为其目录本身）之内；
// 下载目录本身是链接时 insideDir 双边 realpath 不误拒。
function srcAllowed(src, anchorPath) {
  if (!src || !anchorPath) return false;
  // 快路径（启动卡顿修复）：文稿与媒体同目录（.txt/.srt/note.md）或在文章
  // 目录内（article.md）是绝大多数情形——src 是根目录的直接子文件且本身
  // 不是符号链接时，realpath 必然落在根内，无需 insideDir 的两次
  // realpathSync+lstatSync（每文件 3 次同步系统调用 × 万级文件 = 主进程冻结）。
  // src 是符号链接/不在同目录时仍走完整 insideDir 闸，安全口径不变。
  const srcDir = path.dirname(String(src));
  if (srcDir === path.dirname(String(anchorPath)) || srcDir === String(anchorPath)) {
    try { if (!fs.lstatSync(src).isSymbolicLink()) return true; } catch (e) { /* 落完整闸 */ }
  }
  const roots = [path.dirname(String(anchorPath)), String(anchorPath)];
  return roots.some(r => insideDir(src, r));
}

// 启动卡顿修复（2026-12-15）：reindex 原为全同步长循环，library:scan 在
// 渲染层首屏即触发——万级媒体库稳态（全 skip）也要逐文件 existsSync+
// readdirSync 全目录+realpathSync，主进程事件循环连续冻结数秒至十余秒
// （本机模拟 1 万文件/集中目录：同步段 6.2s，Windows 杀软下更久），窗口
// 打开即卡。现改为生成器分片：reindex() 同步排干（兼容 autotest/旧调用，
// 语义不变），reindexAsync() 每片让出事件循环供启动后台增量；同时同目录
// 清单每轮只读一次（消平方级 readdirSync），removeDoc 走懒构建反向表
// （旧实现每摘一篇扫全部 token 表）。
// doc 记录构造（原 reindexGen 内联逻辑抽出，双驱动共用；src 为当前值——
// 越界闸可能已置 null，与旧语义一致）
function rec0(key, e, st, tokens, src, isName, text) {
  const rec = { mtime: st.mtimeMs, title: e.title || path.basename(key), up: e.up || '', size: st.size, tokens: tokens.length, src: (key === src || isName) ? undefined : src };
  if (isName) { rec.kind = 'filename'; rec.nameKey = text.slice(0, 500); }   // UI 标"仅文件名"；nameKey 供指纹比对语料变更
  return rec;
}

function* reindexGen(entries, opts = {}) {
  // P3：opts.prune=false（上游扫描不完整时）只增量更新、不做全量摘除——
  // 残缺 entries 会把没扫到但仍存在的文稿误摘；完整扫描时才 prune 清僵尸。
  let indexed = 0, skipped = 0, removed = 0;
  const want = new Set();
  // P3 同 key 多标题永不 skip：图组每张图一条 entry 共用目录 key、标题
  // 各异，旧实现同轮内反复 remove/reindex、下一轮首条标题与上轮末条
  // 不同永不 skip。入口先按 key 合并：标题/作者确定性取排序首个，
  // nameCorpus 并集，src 取排序首个——指纹跨轮稳定。
  const merged = new Map();
  for (const e of (entries || [])) {
    if (!e || typeof e !== 'object') continue;
    const k = e.key || e.src || e.path;
    if (!k) continue;
    const prev = merged.get(k);
    if (!prev) { merged.set(k, { ...e, _titles: e.title ? [e.title] : [], _ups: e.up ? [e.up] : [] }); continue; }
    if (e.title && !prev._titles.includes(e.title)) prev._titles.push(e.title);
    if (e.up && !prev._ups.includes(e.up)) prev._ups.push(e.up);
    if (e.nameCorpus && !(prev.nameCorpus || '').includes(e.nameCorpus)) prev.nameCorpus = ((prev.nameCorpus || '') + ' ' + e.nameCorpus).trim();
    if (!prev.src && e.src) prev.src = e.src;
  }
  const deduped = [...merged.values()].map(e => {
    e.title = e._titles.slice().sort()[0] || e.title;
    e.up = e._ups.slice().sort()[0] || e.up;
    delete e._titles; delete e._ups;
    return e;
  });
  // 同目录清单缓存：每目录每轮只 readdirSync 一次，同名 .txt 存在性与
  // 字幕发现都查缓存（旧实现每文件全目录重读，目录越大越平方级慢）
  const dirCache = new Map();   // dir -> { names, byLower, sortedLower, actualByLowerSorted }
  const dirListing = (dir) => {
    let hit = dirCache.get(dir);
    if (!hit) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch (e2) { names = []; }
      const byLower = new Map();
      for (const n of names) if (!byLower.has(n.toLowerCase())) byLower.set(n.toLowerCase(), n);
      // 字幕发现按 stem 前缀二分定位：旧 listSubtitles 每文件对全目录名逐个
      // classify，集中目录（千级文件/作者）下是平方级字符串扫描
      const sorted = names.slice().sort((a, b) => {
        const la = a.toLowerCase(), lb = b.toLowerCase();
        return la < lb ? -1 : la > lb ? 1 : 0;
      });
      hit = { names, byLower, sorted, sortedLower: sorted.map(n => n.toLowerCase()) };
      dirCache.set(dir, hit);
    }
    return hit;
  };
  // 同目录中以「stem.」开头的文件名（字幕候选全集，与 listSubtitles 的
  // classify 前缀判定同口径），二分取前缀区间，不扫全目录
  const stemSiblings = (listing, mediaPath) => {
    const stem = path.basename(mediaPath).replace(/\.[^.]+$/, '').toLowerCase() + '.';
    const arr = listing.sortedLower;
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < stem) lo = mid + 1; else hi = mid; }
    const out = [];
    for (let i = lo; i < arr.length && arr[i].startsWith(stem); i++) out.push(listing.sorted[i]);
    return out;
  };
  let _slice = 0;
  for (const e of deduped) {
    if (++_slice % 100 === 0) yield;   // 分片让出（reindexAsync 用；同步版排干无感）
    // 文稿源：同名 .txt 转写稿优先；无则认字幕（官方语言后缀/原始 .srt，中文优先），
    // 使只有官方字幕的视频也能进全文检索与 MCP library_query。
    let src = e.src;
    if (!src) {
      const txt = e.path.replace(/\.[^.\\/]+$/, '') + '.txt';
      const listing = dirListing(path.dirname(e.path));
      const actual = listing.byLower.get(path.basename(txt).toLowerCase());
      if (actual) src = path.join(path.dirname(e.path), actual);
      else { const sub = subtitles.findSubtitle(e.path, { names: stemSiblings(listing, e.path) }); src = sub ? sub.path : txt; }
    }
    // V08-03a：图片无同名文稿/字幕时，用 OCR 缓存文本作正文（截图关键词可搜）；OCR 关闭时 _ocrTextOf 返回 null
    let ocrSrc = null;
    if (!fs.existsSync(src) && _ocrTextOf && OCR_IMAGE_RE.test(e.path || '') && e.kind !== 'article') {
      try {
        const cand = _ocrTextOf(e.path);
        if (cand && typeof cand === 'string' && fs.existsSync(cand)) { ocrSrc = cand; src = cand; }
      } catch (e3) {}
    }
    const key = e.key || src;
    // P2 安全②：候选源 realpath 越界（符号链接指向界外）→ 不读正文；
    // 有文件名语料则退化语料 doc，无则摘除旧 doc（不留界外内容索引）
    if (src && fs.existsSync(src) && !(ocrSrc && src === ocrSrc) && !srcAllowed(src, e.path || key)) {
      if (!e.nameCorpus) {
        const had = DRIVER === 'sqlite' ? !!dbGetDoc(key) : !!data.docs[key];
        if (had) { removeDoc(key); removed++; }
        continue;
      }
      src = null;
    }
    want.add(key);
    // 正文优先：同名 .txt/.srt/... 存在就用正文。都不存在时，S1 文件名语料兜底。
    let st = null, text = '', isName = false;
    try { if (!src) throw new Error('no src'); st = fs.statSync(src); } catch (e2) {
      if (e.nameCorpus) { isName = true; text = e.nameCorpus; st = { mtimeMs: 0, size: 0 }; }
      else { want.delete(key); continue; }   // P2：正文已删——移出 want，下方清理摘除僵尸条目（key 为目录时 existsSync 挡不住）
    }
    const doc = DRIVER === 'sqlite' ? dbGetDoc(key) : data.docs[key];
    // P3 索引只比 mtime：同 mtime 内容被替换（备份还原/工具回写保留时间戳）、
    // 正文源切换（txt↔srt）、标题/作者变更、文件名语料变更都曾被跳过，索引
    // 长期指向旧内容。指纹 = mtime+size+src+title+up+kind（文件名语料另比语料本身）。
    const wantSrc = (key === src || isName) ? undefined : src;
    const wantKind = isName ? 'filename' : undefined;
    if (doc && doc.mtime === st.mtimeMs && doc.size === st.size
      && (doc.src || undefined) === wantSrc && (doc.kind || undefined) === wantKind
      && doc.title === (e.title || path.basename(key)) && (doc.up || '') === (e.up || '')
      && (!isName || doc.nameKey === text.slice(0, 500))) { skipped++; continue; }
    if (!isName) {
      try { text = fs.readFileSync(src, 'utf-8'); } catch (e2) {
        // 正文读取失败也允许文件名兜底（读取竞态/权限），但不用正文的 mtime
        if (e.nameCorpus) { isName = true; text = e.nameCorpus; st = { mtimeMs: 0, size: 0 }; }
        else { want.delete(key); continue; }   // P2：同上，读失败无兜底不留僵尸
      }
    }
    removeDoc(key);   // 先摘除旧 token
    const tokens = tokenize(text);
    if (DRIVER === 'sqlite') {
      dbPutDoc(key, rec0(key, e, st, tokens, src, isName, text), tokens);   // 行级事务：delete postings + upsert docs + 批量 insert
    } else {
      for (const tk of tokens) {
        const arr = data.index[tk] || (data.index[tk] = []);
        // 不做 includes 全表扫：removeDoc 已摘除该 key 的全部旧 posting，
        // 新 token 的 posting 里不可能已有 key（索引不变量；外部改坏索引
        // 至多产生重复 posting，search 的 Set 交集与 removeDoc 均可容忍）
        arr.push(key);
      }
      if (_revMap) _revMap.set(key, tokens.slice());
      data.docs[key] = rec0(key, e, st, tokens, src, isName, text);
    }
    indexed++;
  }
  // 媒体已删除/移动的文稿：从索引摘除（仅完整扫描 prune 时）
  if (opts.prune !== false) {
    const allKeys = DRIVER === 'sqlite' ? dbDocKeys() : Object.keys(data.docs);
    let _pslice = 0;
    for (const p of allKeys) {
      if (++_pslice % 500 === 0) yield;
      if (!want.has(p) || !fs.existsSync(p)) { removeDoc(p); removed++; }
    }
  }
  yield;   // flush（整索引 stringify+落盘）自成一片，不与上一片连成大冻结
  const needSave = !!(indexed || removed || _saveDirty);
  if (opts.deferSave) return { indexed, skipped, removed, save: null, needSave };
  const save = needSave ? flush() : { ok: true };
  return { indexed, skipped, removed, save };
}

// 同步版：排干生成器，语义/返回与旧 reindex 完全一致（autotest/小批量调用）
function reindex(entries, opts = {}) {
  const gen = reindexGen(entries, opts);
  let step = gen.next();
  while (!step.done) step = gen.next();
  return step.value;
}

// 异步分片版：每片（100 条）让出事件循环，启动期后台增量索引用，
// 主进程 IPC/窗口控制不再被索引冻结；结果与同步版一致。
// V08-07：SQLite 下每片整片包一个事务（见 _inTx 注释）；异常时回滚本片并抛出。
async function reindexAsync(entries, opts = {}) {
  const gen = reindexGen(entries, { ...opts, deferSave: true });
  let step;
  while (true) {
    if (DRIVER === 'sqlite') {
      _db.exec('BEGIN'); _inTx = true;
      try { step = gen.next(); }
      catch (e) { _inTx = false; try { _db.exec('ROLLBACK'); } catch (e2) {} throw e; }
      _inTx = false;
      try { _db.exec('COMMIT'); }
      catch (e) { try { _db.exec('ROLLBACK'); } catch (e2) {} throw e; }
    } else {
      step = gen.next();
    }
    if (step.done) break;
    await new Promise(r => setImmediate(r));
  }
  const out = step.value;
  // 落盘也分片：整索引 JSON.stringify 万级 doc 时单片可达数百 ms
  out.save = out.needSave ? await flushAsync() : { ok: true };
  delete out.needSave;
  return out;
}

// 分片 stringify + atomicWrite 落盘（.bak/只读保护语义与 flush 完全一致，
// 只把 stringify 拆片让出事件循环；atomicWrite 本身自成一片）
async function flushAsync() {
  if (READ_ONLY) return { ok: false, reason: '只读模式不落盘', readOnly: true };
  if (DRIVER === 'sqlite') return flush();   // SQLite：写即持久（WAL），checkpoint 尽力而为
  if (!FILE) return { ok: false, reason: '索引未配置' };
  try {
    const parts = ['{"version":' + JSON.stringify(data.version == null ? 1 : data.version) + ',"docs":{'];
    const docKeys = Object.keys(data.docs);
    for (let i = 0; i < docKeys.length; i++) {
      if (i) parts.push(',');
      parts.push(JSON.stringify(docKeys[i]) + ':' + JSON.stringify(data.docs[docKeys[i]]));
      if (i % 500 === 499) await new Promise(r => setImmediate(r));
    }
    parts.push('},"index":{');
    const tkKeys = Object.keys(data.index);
    for (let i = 0; i < tkKeys.length; i++) {
      if (i) parts.push(',');
      parts.push(JSON.stringify(tkKeys[i]) + ':' + JSON.stringify(data.index[tkKeys[i]]));
      if (i % 200 === 199) await new Promise(r => setImmediate(r));
    }
    parts.push('}}');
    await new Promise(r => setImmediate(r));
    atomicWrite(FILE, parts.join(''));
    _lastSaveError = null; _saveDirty = false; _saveAttempts = 0;
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
    return { ok: true };
  } catch (e) {
    _lastSaveError = e; _saveDirty = true; _saveAttempts++;
    console.warn('[textindex] 索引落盘失败（将自动重试）:', e.message);
    if (_onSaveError) { try { _onSaveError(e); } catch (e2) {} }
    scheduleSaveRetry();
    return { ok: false, reason: e.message, retrying: _saveAttempts < 8 };
  }
}

// doc → token[] 反向表（懒构建）：旧 removeDoc 每摘一篇扫全部 token 键并
// filter 每条 posting，200 篇变更 × 万级 token = 同步冻结数秒。现首次摘除
// 时建一次表（稳态全 skip 永不建），之后摘除只碰该 doc 自己的 token；
// reindex 新增同步维护，configure 换 data 时失效。
function removeDoc(p) {
  if (DRIVER === 'sqlite') {
    // postings 有 key 反向索引，无需 _revMap：单事务删干净
    if (!dbGetDoc(p)) return;
    dbDelDoc(p);
    return;
  }
  if (!data.docs[p]) return;
  if (!_revMap) {
    _revMap = new Map();
    for (const tk of Object.keys(data.index)) {
      const arr = data.index[tk];
      if (!Array.isArray(arr)) { delete data.index[tk]; continue; }
      for (const key of arr) {
        let toks = _revMap.get(key);
        if (!toks) { toks = []; _revMap.set(key, toks); }
        toks.push(tk);
      }
    }
  }
  for (const tk of (_revMap.get(p) || [])) {
    const arr = data.index[tk];
    if (!Array.isArray(arr)) continue;
    // swap-remove：posting 顺序无语义（search 结果另排序），免 filter 整表复制；
    // 循环删净可能的重复 posting（外部改坏索引时）
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i] === p) { arr[i] = arr[arr.length - 1]; arr.pop(); }
    }
    if (!arr.length) delete data.index[tk];
  }
  _revMap.delete(p);
  delete data.docs[p];
}

let _lastSaveError = null, _onSaveError = null;
let _saveDirty = false, _saveAttempts = 0, _saveTimer = null;
function onSaveError(cb) { _onSaveError = typeof cb === 'function' ? cb : null; }
function lastSaveError() { return _lastSaveError; }
function savePending() { return _saveDirty; }
// P3 夜审计持久化⑥：落盘失败曾只 warn 不重试——内存索引与磁盘分叉，
// 重启后本轮索引成果全丢且无声。现失败标 dirty 并退避重试（0.3s 起
// 翻倍、上限 30s、最多 8 次），期间任何 reindex/flush 也顺带重试；
// 重试耗尽仍 dirty，下轮 reindex 再试，lastSaveError 持续显形。
function scheduleSaveRetry() {
  if (_saveTimer || READ_ONLY || _saveAttempts >= 8) return;
  const delay = Math.min(300 * Math.pow(2, _saveAttempts), 30000);
  _saveTimer = setTimeout(() => { _saveTimer = null; if (_saveDirty) flush(); }, delay);
  if (_saveTimer.unref) _saveTimer.unref();
}
function flush() {   // #46⑥/P3：索引持久化失败显形（warn + onSaveError 回调 + 结构化返回）
  if (READ_ONLY) return { ok: false, reason: '只读模式不落盘', readOnly: true };
  if (DRIVER === 'sqlite') {
    // 行级事务已持久（WAL + synchronous NORMAL，崩溃不丢已提交事务）；
    // flush 语义 = 尽力 checkpoint 收拢 WAL，失败不影响数据安全
    try { _db.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch (e) {}
    _lastSaveError = null; _saveDirty = false; _saveAttempts = 0;
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
    return { ok: true };
  }
  if (!FILE) return { ok: false, reason: '索引未配置' };
  try {
    atomicWrite(FILE, JSON.stringify(data));
    _lastSaveError = null; _saveDirty = false; _saveAttempts = 0;
    if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
    return { ok: true };
  } catch (e) {
    _lastSaveError = e; _saveDirty = true; _saveAttempts++;
    console.warn('[textindex] 索引落盘失败（将自动重试）:', e.message);
    if (_onSaveError) { try { _onSaveError(e); } catch (e2) {} }
    scheduleSaveRetry();
    return { ok: false, reason: e.message, retrying: _saveAttempts < 8 };
  }
}

// 查询：所有查询词的 2-gram/词都命中的文档（AND）；按命中 token 数排序。
// 返回 [{ path, title, up, snippet, hits }]
function search(q, limit = 30) {
  const query = String(q || '').trim();
  if (!query) return [];
  const tokens = tokenize(query);
  let candidates = null;
  if (!tokens.length) {
    // P3 单字搜索静默失效：2-gram/词分词对单字查询产出零 token，旧实现直接
    // 返回空，用户搜「猫」永远无结果且无提示。退化为包含匹配：含该字的
    // 2-gram/词条目并集 + 标题/作者包含；多单字（空格分隔）取交集。
    const chars = [...new Set(query.toLowerCase().replace(/\s+/g, '').split(''))];
    if (!chars.length) return [];
    for (const ch of chars) {
      const set = new Set();
      if (DRIVER === 'sqlite') {
        for (const r of st('SELECT DISTINCT key FROM postings WHERE instr(token, ?) > 0').iterate(ch)) set.add(r.key);
        for (const r of st('SELECT key, title, up FROM docs').iterate()) {
          if (String(r.title || '').toLowerCase().includes(ch) || String(r.up || '').toLowerCase().includes(ch)) set.add(r.key);
        }
      } else {
        for (const tk of Object.keys(data.index)) if (tk.includes(ch)) for (const p of data.index[tk]) set.add(p);
        for (const p of Object.keys(data.docs)) {
          const d = data.docs[p];
          if (String(d.title || '').toLowerCase().includes(ch) || String(d.up || '').toLowerCase().includes(ch)) set.add(p);
        }
      }
      candidates = candidates === null ? set : new Set([...candidates].filter(p => set.has(p)));
      if (!candidates.size) return [];
    }
  }
  for (const tk of tokens) {
    const arr = DRIVER === 'sqlite' ? dbPostingsFor(tk) : data.index[tk];
    if (!arr || !arr.length) return [];   // 任一 token 无文档 → AND 必空
    // 交集改 Set 成员判断——原 `arr.includes(p)` 是 O(C×L) 线性扫，
    // 数万文档 × 常用 2-gram 会在主进程同步执行时卡死 IPC；改后每轮 O(C+L)。
    // 始终迭代较短一侧、对较长一侧建 Set：
    if (candidates === null) candidates = new Set(arr);
    else if (candidates.size <= arr.length) {
      const big = new Set(arr);
      const next = new Set();
      for (const p of candidates) if (big.has(p)) next.add(p);
      candidates = next;
    } else {
      const next = new Set();
      for (const p of arr) if (candidates.has(p)) next.add(p);
      candidates = next;
    }
    if (!candidates.size) return [];
  }
  const qlower = query.toLowerCase();
  const getDocP = p => (DRIVER === 'sqlite' ? dbGetDoc(p) : data.docs[p]);
  // 2026-12-19 性能：每条候选只取一次 doc 记录（原 filter/map/snippet 三处重复查 = 每候选 2~3 次 prepare+SELECT）
  const docByPath = new Map();
  const results = [];
  for (const p of candidates) {
    const d = getDocP(p);
    if (!d) continue;   // 幽灵引用不返回（自愈兜底）
    docByPath.set(p, d);
    results.push({ path: p, title: d.title || path.basename(p), up: d.up || '', hits: Math.max(1, tokens.length), snippet: '', kind: d.kind || 'text' });
  }
  // snippet：文件名 doc 直接回显文件名；正文读文件找首个命中位置（cap 30 篇，防大结果集读盘）
  for (const r of results.slice(0, limit)) {
    if (r.kind === 'filename') { r.snippet = '仅文件名匹配：' + r.title; continue; }
    try {
      const d = docByPath.get(r.path) || {};
      const srcFile = d.src || r.path;   // 文章条目：key 是目录路径，正文实际在 article.md（docs.src 指路）
      if (!srcAllowed(srcFile, r.path) && !(_ocrDir && path.dirname(path.resolve(srcFile)) === _ocrDir)) continue;   // P2 安全②：存量索引里的越界 src 不回显原文（OCR 缓存目录放行）
      // openSync/readSync 只读前 256KB——转写文稿可达数百 KB，整篇同步读会拖慢 IPC；
      // 尾部截断最多损失一个多字节字符（解码替换），snippet 足够
      const fd = fs.openSync(srcFile, 'r');
      let text = '';
      try {
        const buf = Buffer.alloc(256 * 1024);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        text = buf.toString('utf-8', 0, n);
      } finally { fs.closeSync(fd); }
      const lower = text.toLowerCase();
      // 优先整词位置，退化到首个查询 token 位置
      let pos = lower.indexOf(qlower);
      if (pos < 0) for (const tk of tokens) { pos = lower.indexOf(tk); if (pos >= 0) break; }
      if (pos >= 0) r.snippet = '…' + text.slice(Math.max(0, pos - 30), pos + 80).replace(/\s+/g, ' ').trim() + '…';
    } catch (e) {}
  }
  results.sort((a, b) => (b.hits - a.hits) || (a.title < b.title ? -1 : 1));
  return results.slice(0, limit);
}

function stats() {
  if (DRIVER === 'sqlite') {
    // 2026-12-19 性能：缓存（原每次 text:search 都 COUNT(DISTINCT token) 全表扫，实测 17ms/次）
    if (!_statsCache) {
      _statsCache = { docs: Number(_db.prepare('SELECT COUNT(*) c FROM docs').get().c), tokens: Number(_db.prepare('SELECT COUNT(DISTINCT token) c FROM postings').get().c) };
    }
    return { docs: _statsCache.docs, tokens: _statsCache.tokens };
  }
  return { docs: Object.keys(data.docs).length, tokens: Object.keys(data.index).length };
}

// S1 迁移演练：DB → JSON 同构导出（回滚快照/导出包用；JSON 驱动下返回当前内存态）
function exportIndexJson() {
  if (DRIVER === 'sqlite') return sstore.exportJson(_db);
  return { version: 1, docs: Object.assign(Object.create(null), data.docs), index: Object.assign(Object.create(null), data.index) };
}

// 知识库问答/笔记（2026-12-27）：按 path 取单条 doc 元数据（含 src 原文指路）；
// 越界 src 一律不回显（与 search 的 srcAllowed 闸同一口径），不存在返回 null
function docFor(p) {
  const key = String(p || '');
  const d = DRIVER === 'sqlite' ? dbGetDoc(key) : data.docs[key];
  if (!d) return null;
  const out = { path: key, title: d.title || path.basename(key), up: d.up || '', mtime: d.mtime || 0, kind: d.kind || 'text' };
  if (d.src && srcAllowed(d.src, key)) out.src = d.src;
  return out;
}

// 知识库「笔记」tab 清单：全部已索引文稿（转写完成即自动出现在知识库——主人拍板）
function listDocs(limit = 500) {
  const lim = Math.max(1, Math.min(2000, Number(limit) || 500));
  const out = [];
  if (DRIVER === 'sqlite') {
    for (const r of st('SELECT key, mtime, size, title, up, src, kind FROM docs ORDER BY mtime DESC').iterate()) {
      const rec = { path: r.key, title: r.title || path.basename(r.key), up: r.up || '', mtime: r.mtime || 0, kind: r.kind || 'text' };
      if (r.src && srcAllowed(r.src, r.key)) rec.src = r.src;
      out.push(rec);
      if (out.length >= lim) break;
    }
  } else {
    for (const p of Object.keys(data.docs)) {
      const d = data.docs[p];
      const rec = { path: p, title: d.title || path.basename(p), up: d.up || '', mtime: d.mtime || 0, kind: d.kind || 'text' };
      if (d.src && srcAllowed(d.src, p)) rec.src = d.src;
      out.push(rec);
      if (out.length >= lim) break;
    }
  }
  out.sort((a, b) => (b.mtime || 0) - (a.mtime || 0));
  return out.slice(0, lim);
}

module.exports = { onSaveError, lastSaveError, savePending, flush, configure, reindex, reindexAsync, removeDoc, search, stats, docFor, listDocs, _srcAllowed: srcAllowed, exportIndexJson, _driver: () => DRIVER };
