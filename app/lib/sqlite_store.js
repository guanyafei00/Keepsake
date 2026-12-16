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

function ensureSchema(db) {
  db.exec(`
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

module.exports = { sqliteAvailable, openDb, ensureSchema, importJson, exportJson };
