'use strict';
// S1 存储层（审计结构重构②）：SQLite WAL 驱动（文件名避开既有 store.js——队列恢复持久化）。
// 选型 node:sqlite（零原生编译）：开发态 node≥22、打包态 Electron 45 内置 Node 24 均可用；
// 运行时探测，不可用即抛——上层驱动开关回落 JSON 路径（textindex 旧行为零影响）。
// 刻意不用 FTS5：现有 2-gram 倒排语义（中文相邻 2 字 + 英文词）必须逐字节复刻，
// FTS5 分词器是召回语义变更，另立实验任务；本层用 postings 倒排表拿到
// 「行级写入代替全量 JSON stringify」的全部收益，召回零变化。
// 回滚口径：SQLite 模式下 JSON 快照只读保留（迁移不删不改），删 .db 即完整回落。
const path = require('path');
const fs = require('fs');

let _ns = undefined;   // 惰性探测缓存
function sqliteAvailable() {
  if (_ns !== undefined) return _ns;
  try {
    const ns = require('node:sqlite');
    _ns = !!(ns && ns.DatabaseSync);
  } catch (e) { _ns = false; }
  return _ns;
}

function openDb(dbPath, { readOnly = false } = {}) {
  if (!sqliteAvailable()) throw new Error('node:sqlite 不可用（需 Node≥22 / Electron 45+）');
  const { DatabaseSync } = require('node:sqlite');
  if (!readOnly) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { readOnly });
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');   // WAL 下 NORMAL = 崩溃不丢已提交事务，fsync 减半
  }
  return db;
}

// 迁移标记/元数据（P1 修复 2026-12-19：空表 ≠ 未迁移——清空后重启不得从旧 JSON 复活）：
// 每个库的 meta 表记录 imported=1，只迁移一次；旧库（无 meta 行）按「首次打开」处理。
function getMeta(db, key) {
  try { const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(String(key)); return r ? r.value : undefined; } catch (e) { return undefined; }
}
function setMeta(db, key, val) {
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(String(key), String(val));
}

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS docs (
      key      TEXT PRIMARY KEY,
      mtime    REAL    NOT NULL,
      size     INTEGER NOT NULL,
      title    TEXT    NOT NULL DEFAULT '',
      up       TEXT    NOT NULL DEFAULT '',
      tokens   INTEGER NOT NULL DEFAULT 0,
      src      TEXT,
      kind     TEXT,
      name_key TEXT
    );
    CREATE TABLE IF NOT EXISTS postings (
      token TEXT NOT NULL,
      key   TEXT NOT NULL,
      PRIMARY KEY (token, key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_postings_key ON postings(key);
  `);
}

// JSON 索引对象（{docs:{key:rec}, index:{token:[key,...]}}）→ DB 无损导入。
// 条目级清洗与自愈不在此做（那是 JSON configure 的语义）；非法条目如实报错，
// 让调用方决定（迁移前先在 JSON 侧跑一遍 configure 自愈再导入）。
function importJson(db, jsonObj) {
  ensureSchema(db);
  const docs = jsonObj && jsonObj.docs, index = jsonObj && jsonObj.index;
  if (!docs || !index) throw new Error('JSON 索引缺 docs/index');
  db.exec('BEGIN');
  try {
    const insDoc = db.prepare('INSERT OR REPLACE INTO docs (key, mtime, size, title, up, tokens, src, kind, name_key) VALUES (?,?,?,?,?,?,?,?,?)');
    const insPost = db.prepare('INSERT OR IGNORE INTO postings (token, key) VALUES (?,?)');
    let nDocs = 0, nPosts = 0;
    for (const [key, rec] of Object.entries(docs)) {
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new Error('docs 非法条目: ' + key);
      insDoc.run(key, Number(rec.mtime) || 0, Number(rec.size) || 0,
        String(rec.title || ''), String(rec.up || ''), Number(rec.tokens) || 0,
        rec.src != null ? String(rec.src) : null,
        rec.kind != null ? String(rec.kind) : null,
        rec.nameKey != null ? String(rec.nameKey) : null);
      nDocs++;
    }
    for (const [tk, arr] of Object.entries(index)) {
      if (!Array.isArray(arr)) throw new Error('index 非法条目: ' + tk);
      for (const key of arr) {
        if (typeof key !== 'string') throw new Error('posting 非法: ' + tk);
        if (!Object.hasOwn(docs, key)) throw new Error('posting 指向不存在 doc（幽灵引用）: ' + tk + ' → ' + key);
        insPost.run(String(tk), key); nPosts++;
      }
    }
    db.exec('COMMIT');
    return { docs: nDocs, postings: nPosts };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}

// DB → JSON 索引对象（回滚快照/导出包同构；null 原型对象）。
function exportJson(db) {
  const docs = Object.create(null), index = Object.create(null);
  ensureSchema(db);
  const qDocs = db.prepare('SELECT key, mtime, size, title, up, tokens, src, kind, name_key FROM docs');
  for (const r of qDocs.iterate()) {
    const rec = { mtime: r.mtime, size: r.size, title: r.title, up: r.up, tokens: r.tokens };
    if (r.src != null) rec.src = r.src;
    if (r.kind != null) rec.kind = r.kind;
    if (r.name_key != null) rec.nameKey = r.name_key;
    docs[r.key] = rec;
  }
  const qPosts = db.prepare('SELECT token, key FROM postings ORDER BY token, key');
  for (const r of qPosts.iterate()) {
    (index[r.token] || (index[r.token] = [])).push(r.key);
  }
  return { version: 1, docs, index };
}

// ---- 通用行级 JSON 存储（S1 第二增量：subs/source-index/manifests/tasks）----
// 表结构：k 业务主键（sub.id/source 键/task.id）、seq 序号（数组型数据的稳定顺序，加载 ORDER BY seq）、
// v = 记录整对象 JSON。行级 UPSERT 代替整文件 stringify+rename：写入代价 O(变更行) 而非 O(全量字节)。
// 写入口统一 reconcile（全量对账单事务）：语义是「DB 恒等于内存态」，正确性可全量对账证明；
// 千级行单事务毫秒级，先正确后极致（后续如需可加脏行增量写，接口不变）。
// 回滚口径与 textindex 一致：JSON 快照在显式 flush 点刷新（quit/备份前），删 .db 即回落最近快照。
function openRows(dbPath, { table, readOnly = false } = {}) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(table || ''))) throw new Error('rows 表名非法: ' + table);
  const db = openDb(dbPath, { readOnly });
  const T = '"' + table + '"';
  if (!readOnly) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${T} (k TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0, v TEXT NOT NULL)`);
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }
  const qAll = db.prepare(`SELECT k, v FROM ${T} ORDER BY seq, rowid`);
  const qCount = db.prepare(`SELECT COUNT(*) AS c FROM ${T}`);
  const qKeys = db.prepare(`SELECT k FROM ${T}`);
  const get1 = db.prepare(`SELECT v FROM ${T} WHERE k = ?`);
  const up1 = db.prepare(`INSERT OR REPLACE INTO ${T} (k, seq, v) VALUES (?, ?, ?)`);
  const del1 = db.prepare(`DELETE FROM ${T} WHERE k = ?`);
  const updV = db.prepare(`UPDATE ${T} SET v = ? WHERE k = ?`);
  const insAuto = db.prepare(`INSERT OR REPLACE INTO ${T} (k, seq, v) VALUES (?, (SELECT COALESCE(MAX(seq), -1) + 1 FROM ${T}), ?)`);

  // [k, obj] 有序数组（seq 序；坏行 JSON.parse 失败跳过——与 readJson 容错口径一致，不中断整体）
  function rowsOut() {
    const out = [];
    for (const r of qAll.iterate()) {
      try { out.push([r.k, JSON.parse(r.v)]); } catch (e) {}
    }
    return out;
  }
  function get(k) {
    const r = get1.get(String(k || ''));
    if (!r) return undefined;
    try { return JSON.parse(r.v); } catch (e) { return undefined; }
  }
  // 全量对账写入：entries = Array<[k, obj]>，顺序即 seq；不在 entries 里的存量行删除。
  function reconcile(entries) {
    if (readOnly) throw new Error('rows 只读模式不可写');
    db.exec('BEGIN');
    try {
      const keep = new Set();
      let i = 0;
      for (const [k, obj] of entries) {
        if (typeof k !== 'string' || !k) throw new Error('rows 键非法: ' + JSON.stringify(k));
        up1.run(k, i++, JSON.stringify(obj));
        keep.add(k);
      }
      // 先收集后删除：同一事务内边扫边删同表行为未定义，先取快照再删
      const stale = [];
      for (const r of qKeys.iterate()) if (!keep.has(r.k)) stale.push(r.k);
      for (const k of stale) del1.run(k);
      db.exec('COMMIT');
      return { rows: keep.size, removed: stale.length };
    } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
  }
  // 脏行增量写（100x 优化 2026-12-19）：只 UPSERT 变化的行、只删消失的行，单事务。
  // changed = Array<[k, obj, seq?]>：带 seq 用 INSERT OR REPLACE 保序；不带 seq 先 UPDATE 保原 seq，缺行再追加。
  // removed = 要删除的键数组。语义与全量 reconcile 一致（调用方负责给出完整变更集）。
  function reconcileDelta(changed, removed) {
    if (readOnly) throw new Error('rows 只读模式不可写');
    const ch = Array.isArray(changed) ? changed : [];
    const rm = Array.isArray(removed) ? removed : [];
    if (!ch.length && !rm.length) return { rows: 0, removed: 0, skipped: true };
    db.exec('BEGIN');
    try {
      let n = 0;
      for (const e of ch) {
        const k = e && e[0], obj = e && e[1];
        if (typeof k !== 'string' || !k) throw new Error('rows 键非法: ' + JSON.stringify(k));
        const js = JSON.stringify(obj);
        if (e.length >= 3 && Number.isFinite(Number(e[2]))) up1.run(k, Number(e[2]), js);
        else { const r = updV.run(js, k); if (!r || !r.changes) insAuto.run(k, js); }
        n++;
      }
      let d = 0;
      for (const k of rm) { if (typeof k === 'string' && k) { del1.run(k); d++; } }
      db.exec('COMMIT');
      return { rows: n, removed: d };
    } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
  }
  function count() { return qCount.get().c; }
  function keys() { const out = []; for (const r of qKeys.iterate()) out.push(r.k); return out; }
  function close() { try { db.close(); } catch (e) {} }
  return { db, rowsOut, keys, get, reconcile, reconcileDelta, count, close };
}

module.exports = { sqliteAvailable, openDb, ensureSchema, importJson, exportJson, openRows, getMeta, setMeta };
