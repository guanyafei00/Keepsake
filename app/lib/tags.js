'use strict';
// V07-07 知识组织存储层：标签/合集/星标/备注/保存搜索——独立 tags.db（node:sqlite，WAL）。
// 旧库迁移无损口径：只新建/打开自己的 tags.db，绝不触碰 userData 里其他任何文件
// （textindex.db / store.json / settings…）；没有 tags 数据 = 全新空表，旧库行为零变化。
// entry_key = 媒体条目 path（库内稳定标识；文件移动/改名后悬空行无害——查询侧与
// 当前库交集，prune 显式清理，绝不因临时 offline 误删用户数据）。
const path = require('path');
const fs = require('fs');
const sstore = require('./sqlite_store');

let _db = null, _dbPath = '', _log = null;

function configure({ dbPath, log } = {}) {
  if (!dbPath) throw new Error('tags.configure 需要 dbPath');
  if (_db) { try { _db.close(); } catch (e) {} _db = null; }
  _dbPath = String(dbPath);
  _log = log || null;
  open();
}

function open() {
  if (_db) return _db;
  if (!sstore.sqliteAvailable()) throw new Error('node:sqlite 不可用（需 Node≥22 / Electron 45+）');
  _db = sstore.openDb(_dbPath);
  _db.exec(`
    CREATE TABLE IF NOT EXISTS tags (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      name    TEXT    NOT NULL UNIQUE,
      color   TEXT    NOT NULL DEFAULT '',
      created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS entry_tags (
      tag_id    INTEGER NOT NULL,
      entry_key TEXT    NOT NULL,
      PRIMARY KEY (tag_id, entry_key)
    );
    CREATE INDEX IF NOT EXISTS idx_et_key ON entry_tags(entry_key);
    CREATE TABLE IF NOT EXISTS stars (
      entry_key  TEXT PRIMARY KEY,
      starred_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notes (
      entry_key TEXT PRIMARY KEY,
      note      TEXT NOT NULL DEFAULT '',
      updated   INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS collections (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      name    TEXT    NOT NULL UNIQUE,
      created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS collection_items (
      coll_id   INTEGER NOT NULL,
      entry_key TEXT    NOT NULL,
      pos       INTEGER NOT NULL,
      PRIMARY KEY (coll_id, entry_key)
    );
    CREATE INDEX IF NOT EXISTS idx_ci_coll ON collection_items(coll_id, pos);
    CREATE TABLE IF NOT EXISTS saved_searches (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      name    TEXT    NOT NULL UNIQUE,
      filter  TEXT    NOT NULL,
      created INTEGER NOT NULL
    );
  `);
  // V08-06：自动标签来源隔离——tags/entry_tags 加 source 列（'manual' 手动 / 'auto' 自动）。
  // 旧库（已存在）原地 ALTER 补列，存量行默认 'manual'，零迁移零丢数据。
  // 自动重建只删 source='auto' 的指派行，绝不动手动标签与手动指派。
  try {
    const hasCol = (tbl, col) => _db.prepare('PRAGMA table_info(' + tbl + ')').all().some(c => c.name === col);
    if (!hasCol('tags', 'source')) _db.exec("ALTER TABLE tags ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
    if (!hasCol('entry_tags', 'source')) _db.exec("ALTER TABLE entry_tags ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'");
  } catch (e) { if (_log) _log.warn('tags', 'source 列迁移失败（旧库继续可用）: ' + e.message); }
  return _db;
}

function close() { if (_db) { try { _db.close(); } catch (e) {} _db = null; } }

// ---- 标签 ----
function createTag(name, color, source) {
  const n = String(name || '').trim();
  if (!n) return { ok: false, reason: '标签名不能为空' };
  if (n.length > 40) return { ok: false, reason: '标签名过长（≤40 字）' };
  const src = source === 'auto' ? 'auto' : 'manual';
  try {
    const r = open().prepare('INSERT INTO tags (name, color, created, source) VALUES (?, ?, ?, ?)').run(n, String(color || ''), Date.now(), src);
    return { ok: true, id: Number(r.lastInsertRowid) };
  } catch (e) {
    if (/UNIQUE/.test(String(e.message))) return { ok: false, reason: '标签「' + n + '」已存在' };
    throw e;
  }
}
function renameTag(id, name, color) {
  const n = String(name || '').trim();
  if (!n) return { ok: false, reason: '标签名不能为空' };
  if (n.length > 40) return { ok: false, reason: '标签名过长（≤40 字）' };   // 复核修复：与 createTag 同口径，原实现漏校验
  const db = open();
  // 复核修复：不存在 id 原来静默 ok——显式拒绝，UI 能提示而非假装成功
  if (!db.prepare('SELECT id FROM tags WHERE id = ?').get(Number(id))) return { ok: false, reason: '标签不存在（可能已被删除）' };
  try {
    db.prepare('UPDATE tags SET name = ?, color = COALESCE(?, color) WHERE id = ?')
      .run(n, color === undefined ? null : String(color || ''), Number(id));
    return { ok: true };
  } catch (e) {
    if (/UNIQUE/.test(String(e.message))) return { ok: false, reason: '标签「' + n + '」已存在' };
    throw e;
  }
}
function deleteTag(id) {
  const db = open();
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM entry_tags WHERE tag_id = ?').run(Number(id));   // 级联清指派
    db.prepare('DELETE FROM tags WHERE id = ?').run(Number(id));
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}
// 批量指派/取消：keys 单条字符串也接受。on=false 只删存在的行（幂等）。
// 复核修复：entry_tags 无外键——幽灵 tagId 原来会插孤儿行（data().entryTags 出现
// 没有名字的幽灵标签 id），指派前显式校验标签存在。
function assign(tagId, keys, on) {
  const db = open();
  const tid = Number(tagId);
  if (!db.prepare('SELECT id FROM tags WHERE id = ?').get(tid)) return { ok: false, reason: '标签不存在（可能已被删除）' };
  const arr = Array.isArray(keys) ? keys : [keys];
  db.exec('BEGIN');
  try {
    if (on) {
      // V08-06：手动指派显式升级为 source='manual'——同一标签先被自动打上、用户再手动指派时，
      // 后续自动重建不会把这条手动指派当自动标签删掉（不覆盖手动标签）。
      const ins = db.prepare("INSERT INTO entry_tags (tag_id, entry_key, source) VALUES (?, ?, 'manual') ON CONFLICT(tag_id, entry_key) DO UPDATE SET source = 'manual'");
      for (const k of arr) if (k) ins.run(Number(tagId), String(k));
      if (arr.some(k => k)) db.prepare("UPDATE tags SET source = 'manual' WHERE id = ?").run(Number(tagId));
    } else {
      const del = db.prepare('DELETE FROM entry_tags WHERE tag_id = ? AND entry_key = ?');
      for (const k of arr) if (k) del.run(Number(tagId), String(k));
    }
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}
function listTags() {
  return open().prepare(`
    SELECT t.id, t.name, t.color, t.source, t.created, COUNT(et.entry_key) AS count
    FROM tags t LEFT JOIN entry_tags et ON et.tag_id = t.id
    GROUP BY t.id ORDER BY t.created, t.id
  `).all().map(r => ({ id: r.id, name: r.name, color: r.color, source: r.source || 'manual', created: r.created, count: r.count }));
}

// V09-03 同步用：指派标签并按来源落库，不把既有指派降级。
// 普通 assign() 无条件把 source 升级为 'manual'——那是「用户手动指派」的语义。
// 同步场景下若沿用它：远端带来的自动标签（source='auto'）会被污染成手动，
// V08-06 自动重建（只删/只改 source='auto' 的行）从此不再清理它，标签越积越多。
// 本函数规则：
//   - 指派不存在 → 按传入 source 新建；
//   - 已存在且本地为 manual、远端为 auto → 保持 manual（手动优先，不降级）；
//   - 已存在且本地为 auto、远端为 manual → 升级为 manual（另一端的手动意图优先，
//     与 V08-06「手动指派升级自动标记」同口径）。
function assignSource(tagId, keys, on, source) {
  const db = open();
  const tid = Number(tagId);
  if (!db.prepare('SELECT id FROM tags WHERE id = ?').get(tid)) return { ok: false, reason: '标签不存在（可能已被删除）' };
  const src = source === 'auto' ? 'auto' : 'manual';
  const arr = Array.isArray(keys) ? keys : [keys];
  db.exec('BEGIN');
  try {
    if (on) {
      const ins = db.prepare('INSERT INTO entry_tags (tag_id, entry_key, source) VALUES (?, ?, ?) ON CONFLICT(tag_id, entry_key) DO NOTHING');
      const upd = db.prepare('UPDATE entry_tags SET source = ? WHERE tag_id = ? AND entry_key = ? AND source = ?');
      for (const k of arr) {
        if (!k) continue;
        const key = String(k);
        ins.run(tid, key, src);
        if (src === 'manual') upd.run('manual', tid, key, 'auto');   // 手动意图覆盖自动标记
      }
    } else {
      const del = db.prepare('DELETE FROM entry_tags WHERE tag_id = ? AND entry_key = ?');
      for (const k of arr) if (k) del.run(tid, String(k));
    }
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}

// V09-03 同步用：entry_key → { 标签名: source }（供快照携带指派来源）
function entryTagSources() {
  const out = {};
  const rows = open().prepare(`
    SELECT et.entry_key, t.name, et.source
    FROM entry_tags et JOIN tags t ON t.id = et.tag_id
    ORDER BY et.entry_key, t.id
  `).all();
  for (const r of rows) {
    if (!out[r.entry_key]) out[r.entry_key] = {};
    out[r.entry_key][r.name] = r.source || 'manual';
  }
  return out;
}
// ---- V08-06 自动标签（只替换 source='auto' 的指派；同名手动标签复用、不修改其颜色/来源）----
function _ensureTagRow(db, name, source) {
  const row = db.prepare('SELECT id FROM tags WHERE name = ?').get(name);
  if (row) return row.id;
  const r = db.prepare('INSERT INTO tags (name, color, source, created) VALUES (?, ?, ?, ?)').run(name, '', source, Date.now());
  return Number(r.lastInsertRowid);
}
function _cleanupAutoTags(db) {
  db.prepare("DELETE FROM tags WHERE source = 'auto' AND id NOT IN (SELECT DISTINCT tag_id FROM entry_tags)").run();
}
function _normAutoNames(names) {
  const out = [];
  for (const raw of (Array.isArray(names) ? names : [])) {
    const n = String(raw == null ? '' : raw).trim().replace(/^#+/, '').trim();
    if (!n || n.length > 40) continue;
    if (!out.includes(n)) out.push(n);
    if (out.length >= 24) break;
  }
  return out;
}
// 全量替换某条目的自动标签（事务）：手动指派行原样保留（同 tag_id+entry_key 已存在时 INSERT OR IGNORE
// 保留原行，手动指派行此前已被 assign 标为 manual；即使自动先建，手动 assign 也会升级为 manual）。
function setAutoTags(entryKey, names) {
  const key = String(entryKey || '');
  if (!key) return { ok: false, reason: 'entryKey 不能为空' };
  const list = _normAutoNames(names);
  const db = open();
  db.exec('BEGIN');
  try {
    db.prepare("DELETE FROM entry_tags WHERE entry_key = ? AND source = 'auto'").run(key);
    const ins = db.prepare("INSERT OR IGNORE INTO entry_tags (tag_id, entry_key, source) VALUES (?, ?, 'auto')");
    const ids = [];
    for (const n of list) {
      const id = _ensureTagRow(db, n, 'auto');
      ids.push(id);
      ins.run(id, key);
    }
    _cleanupAutoTags(db);
    db.exec('COMMIT');
    return { ok: true, tags: list, tagIds: ids };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}
function clearAutoTags(entryKey) {
  const db = open();
  db.exec('BEGIN');
  try {
    db.prepare("DELETE FROM entry_tags WHERE entry_key = ? AND source = 'auto'").run(String(entryKey || ''));
    _cleanupAutoTags(db);
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}
function tagsOf(entryKey) {
  return open().prepare('SELECT tag_id FROM entry_tags WHERE entry_key = ? ORDER BY tag_id').all(String(entryKey || '')).map(r => r.tag_id);
}
// W8 导出标签列：entry_key → 「名A;名B」（按 tag_id 稳定序；无指派=空串）
function entryTagNames(entryKey) {
  const names = open().prepare(`
    SELECT t.name FROM entry_tags et JOIN tags t ON t.id = et.tag_id
    WHERE et.entry_key = ? ORDER BY et.tag_id
  `).all(String(entryKey || '')).map(r => r.name);
  return names.join(';');
}

// ---- 星标 ----
function star(keys, on) {
  const db = open();
  const arr = Array.isArray(keys) ? keys : [keys];
  db.exec('BEGIN');
  try {
    if (on) {
      const ins = db.prepare('INSERT OR REPLACE INTO stars (entry_key, starred_at) VALUES (?, ?)');
      for (const k of arr) if (k) ins.run(String(k), Date.now());
    } else {
      const del = db.prepare('DELETE FROM stars WHERE entry_key = ?');
      for (const k of arr) if (k) del.run(String(k));
    }
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}
function starKeys() { return new Set(open().prepare('SELECT entry_key FROM stars').all().map(r => r.entry_key)); }

// ---- 备注 ----
// 写入备注。updated 可显式传入（V09-03 同步应用远端笔记时保留原时间戳）——
// 缺省用 Date.now()。旧口径「每次写都盖当前时间」在同步场景下会把「远端较新」
// 的笔记盖成本地时间戳，导致下一轮合并永远判本地较新、远端后续修改再也拉不下来。
function noteSet(entryKey, text, updated) {
  const k = String(entryKey || ''), v = String(text || '');
  if (!k) return { ok: false, reason: 'entryKey 不能为空' };
  if (!v) { open().prepare('DELETE FROM notes WHERE entry_key = ?').run(k); return { ok: true }; }   // 空串=清空
  const ts = (updated === undefined || updated === null) ? Date.now() : Number(updated);
  open().prepare('INSERT OR REPLACE INTO notes (entry_key, note, updated) VALUES (?, ?, ?)').run(k, v, Number.isFinite(ts) ? ts : Date.now());
  return { ok: true };
}
function noteGet(entryKey) {
  const r = open().prepare('SELECT note FROM notes WHERE entry_key = ?').get(String(entryKey || ''));
  return r ? r.note : undefined;
}
function allNotes() {
  const out = {};
  for (const r of open().prepare('SELECT entry_key, note FROM notes').all()) out[r.entry_key] = r.note;
  return out;
}
// V09-03 同步用：带更新时间戳的笔记列表（allNotes 只给文本，无法判定冲突新旧）
function allNotesFull() {
  return open().prepare('SELECT entry_key, note, updated FROM notes').all()
    .map(r => ({ key: r.entry_key, note: r.note, updated: Number(r.updated || 0) }));
}

// ---- 合集（有序条目组） ----
function collCreate(name) {
  const n = String(name || '').trim();
  if (!n) return { ok: false, reason: '合集名不能为空' };
  try {
    const r = open().prepare('INSERT INTO collections (name, created) VALUES (?, ?)').run(n, Date.now());
    return { ok: true, id: Number(r.lastInsertRowid) };
  } catch (e) {
    if (/UNIQUE/.test(String(e.message))) return { ok: false, reason: '合集「' + n + '」已存在' };
    throw e;
  }
}
function collRename(id, name) {
  const n = String(name || '').trim();
  if (!n) return { ok: false, reason: '合集名不能为空' };
  const db = open();
  if (!db.prepare('SELECT id FROM collections WHERE id = ?').get(Number(id))) return { ok: false, reason: '合集不存在（可能已被删除）' };   // 复核修复：不再静默 ok
  try { db.prepare('UPDATE collections SET name = ? WHERE id = ?').run(n, Number(id)); return { ok: true }; }
  catch (e) { if (/UNIQUE/.test(String(e.message))) return { ok: false, reason: '合集「' + n + '」已存在' }; throw e; }
}
function collDelete(id) {
  const db = open();
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM collection_items WHERE coll_id = ?').run(Number(id));
    db.prepare('DELETE FROM collections WHERE id = ?').run(Number(id));
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}
// 复核修复：幽灵 collId 原来会插孤儿条目（collList 出现键但合集名丢失），显式校验合集存在
function collAdd(collId, keys) {
  const db = open();
  const cid = Number(collId);
  if (!db.prepare('SELECT id FROM collections WHERE id = ?').get(cid)) return { ok: false, reason: '合集不存在（可能已被删除）' };
  const arr = Array.isArray(keys) ? keys : [keys];
  db.exec('BEGIN');
  try {
    const next = () => Number(db.prepare('SELECT COALESCE(MAX(pos), -1) + 1 AS p FROM collection_items WHERE coll_id = ?').get(cid).p);
    const ins = db.prepare('INSERT OR IGNORE INTO collection_items (coll_id, entry_key, pos) VALUES (?, ?, ?)');
    for (const k of arr) if (k) ins.run(cid, String(k), next());
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}
function collRemove(collId, keys) {
  const db = open();
  const cid = Number(collId);
  if (!db.prepare('SELECT id FROM collections WHERE id = ?').get(cid)) return { ok: false, reason: '合集不存在（可能已被删除）' };   // 复核修复：与 collAdd 同口径
  const arr = Array.isArray(keys) ? keys : [keys];
  db.exec('BEGIN');
  try {
    const del = db.prepare('DELETE FROM collection_items WHERE coll_id = ? AND entry_key = ?');
    for (const k of arr) if (k) del.run(cid, String(k));
    db.exec('COMMIT');
    return { ok: true };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}
function collList() {
  const items = open().prepare('SELECT coll_id, entry_key FROM collection_items ORDER BY coll_id, pos').all();
  const byColl = new Map();
  for (const r of items) { if (!byColl.has(r.coll_id)) byColl.set(r.coll_id, []); byColl.get(r.coll_id).push(r.entry_key); }
  return open().prepare('SELECT id, name, created FROM collections ORDER BY created, id').all()
    .map(r => ({ id: r.id, name: r.name, created: r.created, keys: byColl.get(r.id) || [] }));
}

// ---- 保存搜索 ----
function searchSave(name, filter) {
  const n = String(name || '').trim();
  if (!n) return { ok: false, reason: '搜索名不能为空' };
  let js;
  try { js = JSON.stringify(filter || {}); } catch (e) { return { ok: false, reason: 'filter 不可序列化' }; }
  try {
    const r = open().prepare('INSERT INTO saved_searches (name, filter, created) VALUES (?, ?, ?)').run(n, js, Date.now());
    return { ok: true, id: Number(r.lastInsertRowid) };
  } catch (e) {
    if (/UNIQUE/.test(String(e.message))) return { ok: false, reason: '搜索「' + n + '」已存在' };
    throw e;
  }
}
function searchList() {
  return open().prepare('SELECT id, name, filter, created FROM saved_searches ORDER BY created, id').all().map(r => {
    let f = {};
    try { f = JSON.parse(r.filter); } catch (e) {}
    return { id: r.id, name: r.name, filter: f, created: r.created };
  });
}
function searchDelete(id) { open().prepare('DELETE FROM saved_searches WHERE id = ?').run(Number(id)); return { ok: true }; }

// ---- 组合查询（2000+ 条 <200ms 验收） ----
// filter = { tagIds?: number[]（OR 语义）, starred?: bool, hasNote?: bool }
// 无条件（全空）→ 空数组：查询键永远该带上业务意图，不提供「扫全表」语义。
// 实现口径：各条件分别取键集后求交集——条件数 ≤3、每集走索引，集合运算 JS 毫秒级，
// 语义一目了然（比嵌套 IN 子查询更可读，实测同量级）。
function query(filter) {
  const f = filter || {};
  const tagIds = Array.isArray(f.tagIds) ? f.tagIds.filter(x => Number.isFinite(Number(x))).map(Number) : [];
  const sets = [];
  if (tagIds.length) {
    const ph = tagIds.map(() => '?').join(',');
    sets.push(new Set(open().prepare('SELECT DISTINCT entry_key FROM entry_tags WHERE tag_id IN (' + ph + ')').all(...tagIds).map(r => r.entry_key)));
  }
  if (f.starred) sets.push(starKeys());
  if (f.hasNote) sets.push(new Set(open().prepare("SELECT entry_key FROM notes WHERE note != ''").all().map(r => r.entry_key)));
  if (!sets.length) return [];   // 无条件=空结果（不扫全表）
  let acc = sets[0];
  for (let i = 1; i < sets.length; i++) {
    const nxt = new Set();
    for (const k of acc) if (sets[i].has(k)) nxt.add(k);
    acc = nxt;
  }
  return [...acc];
}

// ---- 悬空键清理：只删不在 valid 集内的行。调用方必须保证 valid 是
// 「完整在线扫描」的键全集（complete && !offline），绝不因 offline/截断扫描误删。
function prune(validKeys) {
  const valid = validKeys instanceof Set ? validKeys : new Set(validKeys || []);
  const db = open();
  db.exec('BEGIN');
  try {
    let removed = 0;
    for (const tbl of ['entry_tags', 'stars', 'notes', 'collection_items']) {
      const del = db.prepare('DELETE FROM ' + tbl + ' WHERE entry_key = ?');
      for (const r of db.prepare('SELECT DISTINCT entry_key FROM ' + tbl).all()) {
        if (!valid.has(r.entry_key)) { del.run(r.entry_key); removed++; }
      }
    }
    _cleanupAutoTags(db);
    db.exec('COMMIT');
    return { ok: true, removed };
  } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
}

// ---- 一次性全量数据（UI 初始化单往返） ----
function data() {
  const entryTags = {};
  for (const r of open().prepare('SELECT entry_key, tag_id FROM entry_tags ORDER BY entry_key').all()) {
    (entryTags[r.entry_key] || (entryTags[r.entry_key] = [])).push(r.tag_id);
  }
  return {
    tags: listTags(),
    entryTags,
    stars: [...starKeys()],
    notes: allNotes(),
    notesFull: allNotesFull(),
    collections: collList(),
    searches: searchList(),
  };
}

// ---- IPC mutate 派发（纯函数：ipc 层薄壳 + 单测直调） ----
// 返回 { ok, data? }——成功一律回带最新 data()，UI 单往返刷新。
function applyMutation(mod, op, args) {
  const a = args || {};
  let r;
  switch (op) {
    case 'createTag': r = mod.createTag(a.name, a.color); break;
    case 'renameTag': r = mod.renameTag(a.id, a.name, a.color); break;
    case 'deleteTag': r = mod.deleteTag(a.id); break;
    case 'assign': r = mod.assign(a.tagId, a.keys, a.on !== false); break;
    case 'star': r = mod.star(a.keys, a.on !== false); break;
    case 'note': r = mod.noteSet(a.key, a.text); break;
    case 'collCreate': r = mod.collCreate(a.name); break;
    case 'collRename': r = mod.collRename(a.id, a.name); break;
    case 'collDelete': r = mod.collDelete(a.id); break;
    case 'collAdd': r = mod.collAdd(a.id, a.keys); break;
    case 'collRemove': r = mod.collRemove(a.id, a.keys); break;
    case 'searchSave': r = mod.searchSave(a.name, a.filter); break;
    case 'searchDelete': r = mod.searchDelete(a.id); break;
    case 'prune': r = mod.prune(a.validKeys); break;
    case 'setAutoTags': r = mod.setAutoTags(a.key, a.names); break;
    case 'clearAutoTags': r = mod.clearAutoTags(a.key); break;
    default: return { ok: false, reason: '未知操作: ' + op };
  }
  if (r && r.ok === false) return r;
  return { ok: true, result: r, data: mod.data() };
}

module.exports = {
  configure, close, createTag, renameTag, deleteTag, assign, assignSource, listTags, tagsOf, entryTagNames, entryTagSources,
  star, starKeys, noteSet, noteGet, allNotes, allNotesFull,
  collCreate, collRename, collDelete, collAdd, collRemove, collList,
  searchSave, searchList, searchDelete, query, prune, data, applyMutation,
  setAutoTags, clearAutoTags,
};
