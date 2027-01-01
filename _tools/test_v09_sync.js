#!/usr/bin/env node
'use strict';
// V09-03 同步引擎单测（unit / 阻断发布；纯内存 mock，不碰 sqlite、不联网）。
// 覆盖：快照归一化与版本兼容；合并矩阵（仅本地/仅远端/标签并集/星标并集/笔记较新者胜/同时间冲突）；
// 冲突策略 merge|local|remote；收藏夹与搜索按名并集；应用增量幂等；本地目录目标往返；
// WebDAV 目标（mock HTTP：PUT 写入 / GET 读取 / Basic 认证 / 404 视为空远端）；远端不可达不丢本地数据。
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const sync = require('../app/lib/sync');

const results = [];
let nFail = 0;
async function t(name, fn) {
  try { await fn(); results.push('PASS | ' + name); }
  catch (e) { nFail++; results.push('FAIL | ' + name + ' :: ' + (e && e.message || e)); }
}

// ---- 内存 mock tags（对齐 app/lib/tags.js 的调用面）----
function mockTags() {
  const tags = []; const entryTags = {}; const stars = {}; const notes = {}; const colls = []; const searches = [];
  let seq = 1;
  const api = {
    listTags: () => tags.map(t => ({ id: t.id, name: t.name, color: t.color })),
    createTag: (name, color) => {
      const ex = tags.find(t => t.name === name);
      if (ex) return { ok: true, id: ex.id };
      const t = { id: seq++, name, color: color || '' }; tags.push(t); return { ok: true, id: t.id };
    },
    assign: (tagId, keys, on) => {
      for (const k of keys || []) {
        const arr = entryTags[k] || (entryTags[k] = []);
        const has = arr.includes(Number(tagId));
        if (on && !has) arr.push(Number(tagId));
        if (!on && has) arr.splice(arr.indexOf(Number(tagId)), 1);
      }
      return { ok: true };
    },
    star: (keys, on) => { for (const k of keys || []) { if (on) stars[k] = 1000; else delete stars[k]; } return { ok: true }; },
    noteSet: (key, text) => { notes[key] = { key, note: String(text || ''), updated: Date.now() }; return { ok: true }; },
    collList: () => colls.map(c => ({ id: c.id, name: c.name })),
    collCreate: (name) => { if (colls.find(c => c.name === name)) return { ok: true }; const c = { id: seq++, name }; colls.push(c); return { ok: true, id: c.id }; },
    searchList: () => searches.map(s => ({ id: s.id, name: s.name, filter: s.filter })),
    searchSave: (name, filter) => { if (!searches.find(s => s.name === name)) searches.push({ id: seq++, name, filter: filter || null }); return { ok: true }; },
    data: () => ({
      tags: api.listTags(),
      entryTags: Object.fromEntries(Object.entries(entryTags).map(([k, v]) => [k, v.slice()])),
      stars: Object.keys(stars),
      notes: Object.values(notes),
      collections: api.collList(),
      searches: api.searchList(),
    }),
    _state: { tags, entryTags, stars, notes, colls, searches },
  };
  return api;
}

function snapOf(entries, extra) {
  return Object.assign({ schema: 1, device: 'dev-a', updatedAt: Date.now(), entries, tags: [], collections: [], searches: [] }, extra || {});
}
const ent = (o) => Object.assign({ key: 'k', tags: [], star: false, note: null, updated: 0 }, o);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-sync-ut-'));

  await t('① normSnap：版本不符返回 null，正常快照归一化', () => {
    assert.strictEqual(sync.normSnap({ schema: 999, entries: {} }), null);
    const n = sync.normSnap({ schema: 1, entries: { a: { tags: ['x'], star: true, note: { text: 't', updated: 5 } } } });
    assert.ok(n && n.entries.a && n.entries.a.tags[0] === 'x' && n.entries.a.star === true);
    assert.strictEqual(n.entries.a.note.updated, 5);
    assert.strictEqual(sync.normSnap(null), null);
  });

  await t('② 合并：仅本地/仅远端条目各自保留', () => {
    const { merged } = sync.mergeSnapshots(snapOf({ L: ent({ key: 'L' }) }), snapOf({ R: ent({ key: 'R' }) }), 'merge');
    assert.ok(merged.entries.L && merged.entries.R, '两侧条目都在');
  });

  await t('③ 合并：标签并集、星标并集（任一端收藏即收藏）', () => {
    const { merged } = sync.mergeSnapshots(
      snapOf({ K: ent({ key: 'K', tags: ['a'], star: false }) }),
      snapOf({ K: ent({ key: 'K', tags: ['b'], star: true }) }), 'merge');
    assert.deepStrictEqual(merged.entries.K.tags.sort(), ['a', 'b'], '标签取并集');
    assert.strictEqual(merged.entries.K.star, true, '星标取并集');
  });

  await t('④ 合并：笔记按更新时间较新者胜（双向各测一次）', () => {
    const a = sync.mergeSnapshots(
      snapOf({ K: ent({ key: 'K', note: { text: '新', updated: 200 } }) }),
      snapOf({ K: ent({ key: 'K', note: { text: '旧', updated: 100 } }) }), 'merge');
    assert.strictEqual(a.merged.entries.K.note.text, '新');
    assert.strictEqual(a.conflicts.length, 1, '要记冲突');
    assert.ok(a.conflicts[0].reason.includes('本地'), '冲突原因要说清取哪边: ' + a.conflicts[0].reason);
    const b = sync.mergeSnapshots(
      snapOf({ K: ent({ key: 'K', note: { text: '旧', updated: 100 } }) }),
      snapOf({ K: ent({ key: 'K', note: { text: '新', updated: 200 } }) }), 'merge');
    assert.strictEqual(b.merged.entries.K.note.text, '新');
    assert.ok(b.conflicts[0].reason.includes('远端'), '冲突原因要说清取哪边');
  });

  await t('⑤ 合并：笔记同时间不同内容 → 记冲突且策略可控（merge/local/remote）', () => {
    const l = snapOf({ K: ent({ key: 'K', note: { text: '我的', updated: 100 } }) });
    const r = snapOf({ K: ent({ key: 'K', note: { text: '他的', updated: 100 } }) });
    const pm = sync.mergeSnapshots(l, r, 'merge');
    assert.ok(pm.conflicts[0].reason.includes('无法判定'), 'merge 同时间要说明无法判定: ' + pm.conflicts[0].reason);
    assert.strictEqual(pm.conflicts.length, 1);
    const pl = sync.mergeSnapshots(l, r, 'local');
    assert.strictEqual(pl.merged.entries.K.note.text, '我的');
    assert.ok(pl.conflicts[0].reason.includes('策略'), 'local 策略原因要说明按策略: ' + pl.conflicts[0].reason);
    const pr = sync.mergeSnapshots(l, r, 'remote');
    assert.strictEqual(pr.merged.entries.K.note.text, '他的');
    assert.strictEqual(pr.conflicts.length, 1);
  });

  await t('⑥ 合并：收藏夹与搜索按名称并集', () => {
    const { merged } = sync.mergeSnapshots(
      snapOf({}, { collections: [{ name: 'A' }], searches: [{ name: 'S1' }] }),
      snapOf({}, { collections: [{ name: 'B' }], searches: [{ name: 'S1' }] }), 'merge');
    assert.deepStrictEqual(merged.collections.map(c => c.name).sort(), ['A', 'B']);
    assert.strictEqual(merged.searches.length, 1, '同名搜索只留一个');
  });

  await t('⑦ applySnapshot 幂等：重复应用不产生重复标签/收藏夹', async () => {
    const m = mockTags();
    sync.configure({ tags: m, getSettings: () => ({}), setSettings: () => ({ _saveOk: true }), deviceId: 'dev-a' });
    const snap = snapOf({
      K: ent({ key: 'K', tags: ['影视', '科普'], star: true, note: { text: '笔记', updated: 10 } }),
    }, { collections: [{ name: '片单' }], searches: [{ name: '最近' }] });
    sync.applySnapshot(snap);
    const once = m.data();
    sync.applySnapshot(snap);
    const twice = m.data();
    assert.strictEqual(twice.tags.length, once.tags.length, '标签数不重复增加');
    assert.strictEqual(twice.entryTags.K.length, 2, '该条目标签仍是 2 个');
    assert.strictEqual(twice.collections.length, 1, '收藏夹不重复');
    assert.strictEqual((twice.notes.find(n => n.key === 'K') || {}).note, '笔记');
  });

  await t('⑧ 本地目录目标：往返写入 + 再跑幂等（远端已是最新）', async () => {
    const dir = path.join(tmp, 'local-target');
    const m = mockTags();
    const settings = { sync: { kind: 'local', dir } };
    sync.configure({ tags: m, getSettings: () => settings, setSettings: (p) => { Object.assign(settings, p); return { _saveOk: true }; }, deviceId: 'dev-a' });
    m.createTag('影视', '');
    m.assign(1, ['K1'], true);
    m.noteSet('K1', '我的笔记');
    const r1 = await sync.run({});
    assert.strictEqual(r1.ok, true, '首次同步成功: ' + r1.reason);
    assert.ok(fs.existsSync(path.join(dir, 'keepsake-sync.json')), '同步文件已写入');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'keepsake-sync.json'), 'utf8'));
    assert.strictEqual(saved.schema, 1);
    assert.ok(saved.entries.K1, '条目已进同步文件');
    const r2 = await sync.run({});
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.conflicts.length, 0, '第二次同步无冲突');
    assert.strictEqual(r2.applied.tags >= 0, true);
  });

  await t('⑨ 远端已有更新 → 拉取并应用到本地', async () => {
    const dir = path.join(tmp, 'pull-target');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'keepsake-sync.json'), JSON.stringify(snapOf({
      K9: ent({ key: 'K9', tags: ['远端标签'], star: true, note: { text: '远端笔记', updated: 999 } }),
    }, { device: 'dev-b', tags: [{ name: '远端标签', color: '' }] })));
    const m = mockTags();
    const settings = { sync: { kind: 'local', dir } };
    sync.configure({ tags: m, getSettings: () => settings, setSettings: (p) => { Object.assign(settings, p); return { _saveOk: true }; }, deviceId: 'dev-a' });
    const r = await sync.run({});
    assert.strictEqual(r.ok, true, '同步成功: ' + r.reason);
    const d = m.data();
    assert.ok(d.entryTags.K9, '远端条目已应用到本地');
    assert.strictEqual(d.stars.includes('K9'), true, '远端星标已应用');
    assert.strictEqual((d.notes.find(n => n.key === 'K9') || {}).note, '远端笔记');
    assert.ok(d.tags.find(t => t.name === '远端标签'), '远端标签已建');
  });

  await t('⑩ WebDAV 目标：PUT 写入 + GET 读取 + Basic 认证 + 404 视为空', async () => {
    const store = {};
    let sawAuth = '';
    const srv = http.createServer((req, res) => {
      sawAuth = req.headers.authorization || '';
      if (req.method === 'PUT') {
        let body = '';
        req.on('data', d => body += d);
        req.on('end', () => { store[req.url] = body; res.writeHead(201); res.end(); });
        return;
      }
      if (req.method === 'GET') {
        if (!store[req.url]) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(store[req.url]);
        return;
      }
      res.writeHead(405); res.end();
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      const m = mockTags();
      const settings = { sync: { kind: 'webdav', url: 'http://127.0.0.1:' + port + '/dav', username: 'u', password: 'p' } };
      sync.configure({ tags: m, getSettings: () => settings, setSettings: (p) => { Object.assign(settings, p); return { _saveOk: true }; }, deviceId: 'dev-a' });
      m.noteSet('W1', 'webdav 笔记');
      const r = await sync.run({});
      assert.strictEqual(r.ok, true, 'WebDAV 同步成功: ' + r.reason);
      assert.ok(sawAuth.startsWith('Basic '), '带 Basic 认证: ' + sawAuth);
      const put = Object.keys(store)[0];
      assert.ok(put.indexOf('keepsake-sync.json') > 0, 'PUT 目标文件名正确: ' + put);
      const saved = JSON.parse(store[put]);
      assert.ok(saved.entries.W1, '远端已存条目');
      // 再跑一次：GET 能读回，冲突 0
      const r2 = await sync.run({});
      assert.strictEqual(r2.ok, true);
      assert.strictEqual(r2.conflicts.length, 0);
    } finally { srv.close(); }
  });

  await t('⑪ 远端不可达：返回失败原因且不动本地数据', async () => {
    const m = mockTags();
    const settings = { sync: { kind: 'webdav', url: 'http://127.0.0.1:1/dav' } };
    sync.configure({ tags: m, getSettings: () => settings, setSettings: () => ({ _saveOk: true }), deviceId: 'dev-a' });
    m.noteSet('X1', '本地独有');
    const before = JSON.stringify(m.data());
    const r = await sync.run({});
    assert.strictEqual(r.ok, false, '不可达应失败');
    assert.ok(/连接|解析|超时|拒绝/.test(r.reason), '原因可行动: ' + r.reason);
    assert.strictEqual(JSON.stringify(m.data()), before, '失败时本地数据未变');
  });

  await t('⑫ configureTarget：缺参数给出可行动错误；合法目标保存成功', () => {
    sync.configure({ tags: mockTags(), getSettings: () => ({}), setSettings: () => ({ _saveOk: true }) });
    const a = sync.configureTarget({ kind: 'local', dir: '' });
    assert.strictEqual(a.ok, false);
    assert.ok(a.reason.includes('目录'), '提示要指明目录: ' + a.reason);
    const b = sync.configureTarget({ kind: 'webdav', url: '' });
    assert.strictEqual(b.ok, false);
    const c = sync.configureTarget({ kind: 'local', dir: 'C:/tmp' });
    assert.strictEqual(c.ok, true);
    const st = sync.state();
    assert.strictEqual(st.kind, 'local');
  });

  for (const line of results) console.log(line);
  console.log(nFail === 0 ? `\nPASS | test_v09_sync ${results.length}/${results.length}` : `\nFAIL | ${nFail} 项失败`);
  process.exitCode = nFail === 0 ? 0 : 1;
})().catch(e => { console.error('FATAL', e); process.exit(1); });
