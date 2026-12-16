#!/usr/bin/env node
'use strict';
// S1 SQLite 存储层验收（审计硬约束：无损迁移且可回滚、召回语义零变化）：
// ① 探测/WAL ② JSON→DB 导入→导出 往返一致 ③ 幽灵 posting 拒导入
// ④ 双驱动行为对齐（索引/搜索/单字/文件名语料/prune/越界拒）⑤ 迁移演练 ⑥ 回滚
// ⑦ readOnly 落 JSON
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sstore = require('../app/lib/sqlite_store');
const ti = require('../app/lib/textindex');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-sqlstore-'));
let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };

// 语料构造：多文件多形态（正文 txt / 字幕 srt / filename-only / 越界 src 不做——那需要 symlink，另行覆盖）
function mkCorpus(dir) {
  const lib = path.join(dir, 'lib');
  const mk = (rel, content) => {
    const f = path.join(lib, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
    return f;
  };
  const entries = [];
  for (let i = 0; i < 60; i++) {
    const media = mk('bilibili/upA/视频' + i + ' [BV1s' + i + '].mp4', 'x');
    mk('bilibili/upA/视频' + i + ' [BV1s' + i + '].txt', '第' + i + '篇转写。深海鱼类的洄游路线研究 alpha 检索' + (i % 7) + '。');
    entries.push({ path: media, title: '视频' + i + ' [BV1s' + i + ']', up: 'upA' });
  }
  const media2 = mk('bilibili/upB/仅文件名 [BV1f1].mp4', 'x');
  entries.push({ path: media2, title: '仅文件名 [BV1f1]', up: 'upB', nameCorpus: '深海鱼类名称语料 独特标记词xyz' });
  const media3 = mk('weixin/号A/文章1/index.html', 'x');
  mk('weixin/号A/文章1/article.md', '公众号正文：微信公众号文章内容语料 lambda。');
  entries.push({ path: media3, key: 'weixin/号A/文章1', src: path.join(lib, 'weixin', '号A', '文章1', 'article.md'), title: '文章1', up: '号A' });
  return { lib, entries };
}

(async () => {
  T('① node:sqlite 可用 + WAL 开启', () => {
    assert.ok(sstore.sqliteAvailable(), 'node:sqlite 不可用（需 Node≥22）');
    const db = sstore.openDb(path.join(tmp, 'w.db'));
    const mode = db.prepare('PRAGMA journal_mode').get();
    assert.strictEqual(String(mode.journal_mode).toLowerCase(), 'wal', 'journal_mode=' + mode.journal_mode);
    db.close();
  });

  T('② JSON→DB 导入→导出 往返一致（docs 深等 + postings 集合等）', () => {
    const j = { version: 1, docs: { '/a.txt': { mtime: 1, size: 2, title: 'A', up: 'u', tokens: 2 }, '/b.md': { mtime: 3, size: 4, title: 'B', up: '', tokens: 1, src: '/b.md', kind: 'filename', nameKey: 'k' } },
      index: { al: ['/a.txt', '/b.md'], ph: ['/a.txt'], be: ['/b.md'] } };
    const db = sstore.openDb(path.join(tmp, 'rt.db'));
    const imp = sstore.importJson(db, j);
    assert.strictEqual(imp.docs, 2);
    const out = sstore.exportJson(db);
    assert.deepStrictEqual(Object.keys(out.docs).sort(), Object.keys(j.docs).sort());
    for (const [k, rec] of Object.entries(j.docs)) {
      const r = out.docs[k];
      assert.strictEqual(r.mtime, rec.mtime); assert.strictEqual(r.size, rec.size);
      assert.strictEqual(r.title, rec.title); assert.strictEqual(r.up, rec.up);
      assert.strictEqual(r.tokens, rec.tokens);
      assert.strictEqual(r.src || undefined, rec.src || undefined);
      assert.strictEqual(r.kind || undefined, rec.kind || undefined);
      assert.strictEqual(r.nameKey || undefined, rec.nameKey || undefined);
    }
    for (const [tk, arr] of Object.entries(j.index)) assert.deepStrictEqual([...out.index[tk]].sort(), [...arr].sort(), 'token ' + tk);
    db.close();
  });

  T('③ 幽灵 posting 拒导入且回滚（不半写）', () => {
    const db = sstore.openDb(path.join(tmp, 'ghost.db'));
    const bad = { docs: { '/a.txt': { mtime: 1, size: 1, title: 'A', up: '', tokens: 1 } }, index: { zz: ['/missing.txt'] } };
    assert.throws(() => sstore.importJson(db, bad), /幽灵引用/);
    const n = Number(db.prepare('SELECT COUNT(*) c FROM docs').get().c);
    assert.strictEqual(n, 0, '回滚后无半写');
    db.close();
  });

  // ④ 双驱动行为对齐
  const cJ = mkCorpus(path.join(tmp, 'mode-json'));
  const cS = mkCorpus(path.join(tmp, 'mode-sql'));
  const fileJ = path.join(tmp, 'mode-json', 'text-index.json');
  const fileS = path.join(tmp, 'mode-sql', 'text-index.json');
  ti.configure({ file: fileJ });                        // 默认 JSON
  assert.strictEqual(ti._driver(), 'json');
  const rJ = ti.reindex(cJ.entries);
  const outJ = JSON.parse(JSON.stringify(ti.exportIndexJson()));
  ti.configure({ file: fileS, driver: 'sqlite' });      // SQLite
  assert.strictEqual(ti._driver(), 'sqlite', 'driver 应为 sqlite');
  const rS = ti.reindex(cS.entries);
  const outS = ti.exportIndexJson();

  await aT('④a 索引结果对齐：docs 记录逐字段等、postings 集合等、stats 等', async () => {
    assert.deepStrictEqual({ ...rJ, save: null }, { ...rS, save: null }, 'reindex 返回对齐');
    assert.deepStrictEqual(Object.keys(outJ.docs).map(k => k.replace(/mode-json/, 'MODE')).sort(),
      Object.keys(outS.docs).map(k => k.replace(/mode-sql/, 'MODE')).sort(), 'doc 键集对齐');
    for (const k of Object.keys(outJ.docs)) {
      const a = outJ.docs[k], b = outS.docs[k.replace(/mode-json/, 'mode-sql')];
      assert.ok(b, 'sqlite 缺 doc: ' + k);
      for (const f of ['mtime', 'size', 'title', 'up', 'tokens', 'src', 'kind', 'nameKey']) {
        if (f === 'mtime') { assert.ok(a[f] > 0 && b[f] > 0, 'mtime 两侧均为正 @' + k); continue; }   // 两套 corpus 建档时刻天然不同
        assert.strictEqual((b[f] === undefined ? null : b[f]), (a[f] === undefined ? null : a[f]), f + ' 不一致 @' + k);
      }
    }
    const tkJ = Object.keys(outJ.index), tkS = Object.keys(outS.index);
    assert.deepStrictEqual(new Set(tkJ), new Set(tkS), 'token 集对齐');
    for (const tk of tkJ) {
      assert.deepStrictEqual([...outJ.index[tk]].map(k => k.replace(/mode-json/, 'MODE')).sort(),
        [...outS.index[tk]].map(k => k.replace(/mode-sql/, 'MODE')).sort(), 'posting 对齐 @' + tk);
    }
    assert.deepStrictEqual(ti.stats(), { docs: Object.keys(outJ.docs).length, tokens: tkJ.length });
  });

  await aT('④b 搜索对齐：多词 AND / 单字 / 文件名语料 / 零结果', async () => {
    ti.configure({ file: fileJ });
    const hitsJ1 = ti.search('深海鱼类');
    const hitsJ2 = ti.search('鱼');
    const hitsJ3 = ti.search('xyz');
    const hitsJ4 = ti.search('不存在的词组q');
    ti.configure({ file: fileS, driver: 'sqlite' });
    const hitsS1 = ti.search('深海鱼类');
    const hitsS2 = ti.search('鱼');
    const hitsS3 = ti.search('xyz');
    const hitsS4 = ti.search('不存在的词组q');
    const norm = arr => arr.map(h => ({ title: h.title, up: h.up, kind: h.kind, hits: h.hits })).sort((a, b) => a.title < b.title ? -1 : 1);
    assert.deepStrictEqual(norm(hitsS1), norm(hitsJ1).map(h => ({ ...h })), '多词 AND 结果对齐');
    assert.strictEqual(hitsJ1.length, 30, 'search 默认 limit=30（双驱动同口径）');
    assert.strictEqual(hitsS1.length, 30, 'sqlite 同 limit');
    assert.deepStrictEqual(norm(hitsS2), norm(hitsJ2), '单字退化并集对齐');
    assert.deepStrictEqual(norm(hitsS3), norm(hitsJ3), '文件名语料命中对齐');
    assert.deepStrictEqual(hitsS4, hitsJ4, '零结果对齐');
  });

  await aT('④c 增量与 prune 对齐：删文稿后 reindex 摘除、改内容后重索引', async () => {
    ti.configure({ file: fileJ }); const delJ = path.join(tmp, 'mode-json', 'lib', 'bilibili', 'upA', '视频7 [BV1s7].txt');
    ti.configure({ file: fileS, driver: 'sqlite' }); const delS = path.join(tmp, 'mode-sql', 'lib', 'bilibili', 'upA', '视频7 [BV1s7].txt');
    fs.unlinkSync(delJ); fs.unlinkSync(delS);
    ti.configure({ file: fileJ });
    const p1 = ti.reindex(cJ.entries);
    ti.configure({ file: fileS, driver: 'sqlite' });
    const p2 = ti.reindex(cS.entries);
    assert.strictEqual(p1.removed, p2.removed, 'prune 摘除数对齐: ' + p1.removed + ' vs ' + p2.removed);
    assert.ok(p1.removed >= 1, '至少摘除 1');
    ti.configure({ file: fileJ }); const s1 = ti.stats();
    ti.configure({ file: fileS, driver: 'sqlite' }); const s2 = ti.stats();
    assert.strictEqual(s1.docs, s2.docs, 'prune 后 docs 数对齐');
    // 内容变更：mtime 推移后重索引可搜新词
    const chJ = path.join(tmp, 'mode-json', 'lib', 'bilibili', 'upA', '视频3 [BV1s3].txt');
    const chS = path.join(tmp, 'mode-sql', 'lib', 'bilibili', 'upA', '视频3 [BV1s3].txt');
    fs.writeFileSync(chJ, '全新检索词 unicorn-zeta 出现了。'); fs.utimesSync(chJ, new Date(Date.now() + 60000), new Date(Date.now() + 60000));
    fs.writeFileSync(chS, '全新检索词 unicorn-zeta 出现了。'); fs.utimesSync(chS, new Date(Date.now() + 60000), new Date(Date.now() + 60000));
    ti.configure({ file: fileJ }); const rj = ti.reindex(cJ.entries);
    ti.configure({ file: fileS, driver: 'sqlite' }); const rs = ti.reindex(cS.entries);
    assert.strictEqual(rj.indexed, rs.indexed, '增量重索引数对齐');
    ti.configure({ file: fileJ }); const hJ = ti.search('unicorn');
    ti.configure({ file: fileS, driver: 'sqlite' }); const hS = ti.search('unicorn');
    assert.strictEqual(hS.length, hJ.length, '改后命中对齐');
  });

  await aT('⑤ 迁移演练：有货 JSON → configure(sqlite) 自动导入 → 导出与 JSON 语义等', async () => {
    const d = path.join(tmp, 'mig');
    const { lib, entries } = mkCorpus(d);
    const f = path.join(d, 'text-index.json');
    ti.configure({ file: f }); ti.reindex(entries);
    const jsonSnapshot = JSON.parse(JSON.stringify(ti.exportIndexJson()));
    ti.configure({ file: f, driver: 'sqlite' });   // 自动迁移（DB 空 + JSON 有货）
    assert.strictEqual(ti._driver(), 'sqlite');
    const st = ti.stats();
    assert.strictEqual(st.docs, Object.keys(jsonSnapshot.docs).length, '迁移 docs 数一致');
    // 迁移后再 reindex：60 个有正文的 doc 全 skip；filename/article 两 entry
    // 的 key 指向不存在文件（瞬态建后即摘，JSON 模式每轮同样如此）——
    // indexed === removed 且终态不变即迁移无损
    const r = ti.reindex(entries);
    assert.strictEqual(r.indexed, r.removed, '瞬态 entry 建后即摘（与 JSON 模式同口径）');
    assert.strictEqual(ti.stats().docs, Object.keys(jsonSnapshot.docs).length, '终态 docs 不变');
    const outDb = ti.exportIndexJson();
    assert.deepStrictEqual(new Set(Object.keys(outDb.docs)), new Set(Object.keys(jsonSnapshot.docs)));
    assert.ok(fs.existsSync(f), 'JSON 快照保留（回滚锚点）');
  });

  await aT('⑥ 回滚：删 .db → JSON 驱动索引完好', () => {
    const d = path.join(tmp, 'mig');
    ti.configure({ file: path.join(d, 'text-index.json') });   // 先切回 JSON（关 DB 句柄，Windows 才能删）
    fs.rmSync(path.join(d, 'text-index.db'), { force: true });
    fs.rmSync(path.join(d, 'text-index.db-wal'), { force: true });
    fs.rmSync(path.join(d, 'text-index.db-shm'), { force: true });
    ti.configure({ file: path.join(d, 'text-index.json') });
    const st = ti.stats();
    assert.ok(st.docs > 0, 'JSON 回滚仍有 ' + st.docs + ' docs');
    assert.strictEqual(ti._driver(), 'json');
  });

  T('⑦ readOnly 下 driver=sqlite 落 JSON（只读工具不动 DB）', () => {
    ti.configure({ file: path.join(tmp, 'mode-json', 'text-index.json'), readOnly: true, driver: 'sqlite' });
    assert.strictEqual(ti._driver(), 'json');
    ti.configure({ file: path.join(tmp, 'mode-json', 'text-index.json') });   // 恢复可写态
  });

  console.log(`----\nsqlite-store: ${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('CRASH:', e); process.exit(1); });
