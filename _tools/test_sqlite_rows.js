#!/usr/bin/env node
'use strict';
// S1 第二增量验收：行级 JSON 存储（openRows）+ tasks/source/subs 三模块双驱动接线。
// 覆盖：行级往返与顺序稳定、stale 行删除、JSON→DB 无损迁移、DB 优先（外部改 JSON 不生效）、
// flushJsonSnapshot 回滚锚点、删 .db 回落 JSON、驱动打开失败回落 JSON。
// 驱动要求 node:sqlite（node≥22 / Electron45）；不可用时全套件 fail 提示环境（登记表注明）。
const os = require('os');
const path = require('path');
const fs = require('fs');
const sstore = require('../app/lib/sqlite_store');

let pass = 0, fail = 0;
const T = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS |', name); }
  catch (e) { fail++; console.log('FAIL |', name, '-', e.message); }
};
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '不等') + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b)); };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-rows-'));

async function main() {
if (!sstore.sqliteAvailable()) {
  console.log('FAIL | node:sqlite 不可用（需 Node≥22 / Electron45）——环境不符，全套件无法运行');
  process.exit(1);
}

await T('① openRows：reconcile/rowsOut 往返 + seq 保序 + stale 删除 + 坏键拒绝', async () => {
  const dbPath = path.join(tmpRoot, 'rows.db');
  const rows = sstore.openRows(dbPath, { table: 't1' });
  eq(rows.count(), 0);
  rows.reconcile([['b', { n: 2 }], ['a', { n: 1 }], ['c', { n: 3 }]]);
  eq(rows.rowsOut().map(([k]) => k), ['b', 'a', 'c'], 'seq 保序（写入顺序）');
  rows.reconcile([['a', { n: 10 }], ['c', { n: 3 }]]);   // b 移除、a 更新
  eq(rows.rowsOut().map(([k, v]) => [k, v.n]), [['a', 10], ['c', 3]], 'stale 行删除 + 更新');
  eq(rows.get('a').n, 10, 'get 单键');
  eq(rows.get('missing'), undefined);
  let threw = false;
  try { rows.reconcile([['', {}]]); } catch (e) { threw = /键非法/.test(e.message); }
  if (!threw) throw new Error('空键应拒绝');
  rows.close();
});

await T('② tasks 双驱动：JSON→DB 迁移 + save/flushNow 行级 + 重载一致 + snapshot 回滚锚 + 删 .db 回落', async () => {
  const ud = path.join(tmpRoot, 'ud-tasks');
  fs.mkdirSync(ud, { recursive: true });
  const legacy = [{ id: 't1', url: 'https://a.example.com/1', status: 'done', progress: 100 }, { id: 't2', url: 'https://a.example.com/2', status: 'interrupted', progress: 30, _files: ['/x/1.mp4'] }];
  fs.writeFileSync(path.join(ud, 'tasks.json'), JSON.stringify(legacy));
  const store = require('../app/lib/store');
  store.configure({ userData: ud, driver: 'sqlite' });
  eq(store.load().map(t => t.id), ['t1', 't2'], '迁移后 load 一致');
  eq(store.load()[1]._files, undefined, '内部字段不落盘');
  const items = [{ id: 't3', url: 'https://a.example.com/3', status: 'queued', progress: 0 }];
  store.save(items);
  store.flushNow();
  const snapBefore = JSON.parse(fs.readFileSync(path.join(ud, 'tasks.json'), 'utf8'));
  eq(snapBefore.map(t => t.id), ['t1', 't2'], 'DB 模式下 JSON 快照未被 save 触碰（过期快照语义）');
  store.configure({ userData: ud, driver: 'sqlite' });
  eq(store.load().map(t => t.id), ['t3'], '重载=内存态（t1/t2 被对账删除）');
  const sr = store.snapshot(items);
  eq(sr.ok, true, 'snapshot 成功');
  eq(JSON.parse(fs.readFileSync(path.join(ud, 'tasks.json'), 'utf8')).map(t => t.id), ['t3'], 'snapshot 刷新 JSON 锚点');
  store.configure({ userData: ud });   // 切 JSON 模式（configure 关旧 DB 连接，Windows 才能删）
  fs.rmSync(path.join(ud, 'tasks.db'), { force: true });   // 回滚：删 .db
  store.configure({ userData: ud, driver: 'sqlite' });
  eq(store.load().map(t => t.id), ['t3'], '删 .db 后从 JSON 快照恢复');
});

await T('③ source 双驱动：两表迁移 + save 行级 + 重载一致 + flushJsonSnapshot + 回落', async () => {
  const ud = path.join(tmpRoot, 'ud-src');
  fs.mkdirSync(ud, { recursive: true });
  const idx = { 'D:/dl/a.mp4': { url: 'https://a.example.com/1', at: 1700000000000, via: 'task', files: [] }, 'D:/dl/b.mp4': { url: 'https://a.example.com/2', at: 1700000001000, via: 'sub', subId: 's1' } };
  const man = { arc1: { url: 'https://a.example.com/1', capturedAt: 1700000000000, files: [{ rp: 'a.mp4', size: 123, verifiedAt: 0 }] } };
  fs.writeFileSync(path.join(ud, 'source-index.json'), JSON.stringify(idx));
  fs.writeFileSync(path.join(ud, 'archive-manifest.json'), JSON.stringify(man));
  const source = require('../app/lib/source');
  source.configure({ file: path.join(ud, 'source-index.json'), manifestFile: path.join(ud, 'archive-manifest.json'), outDir: 'D:/dl', driver: 'sqlite' });
  let st = source.stats();
  eq([st.indexSize, st.archiveCount], [2, 1], '迁移后规模一致');
  source.save(); source.saveManifests();
  source.configure({ file: path.join(ud, 'source-index.json'), manifestFile: path.join(ud, 'archive-manifest.json'), outDir: 'D:/dl', driver: 'sqlite' });
  st = source.stats();
  eq([st.indexSize, st.archiveCount], [2, 1], '重载（DB 主存储）一致');
  const r = source.flushJsonSnapshot();
  eq(r.ok, true, 'flushJsonSnapshot 成功');
  eq(Object.keys(JSON.parse(fs.readFileSync(path.join(ud, 'source-index.json'), 'utf8'))).length, 2, 'JSON 锚点已刷新');
  source.configure({ file: path.join(ud, 'source-index.json'), manifestFile: path.join(ud, 'archive-manifest.json'), outDir: 'D:/dl' });   // 切 JSON 模式关连接
  fs.rmSync(path.join(ud, 'source-index.db'), { force: true });
  source.configure({ file: path.join(ud, 'source-index.json'), manifestFile: path.join(ud, 'archive-manifest.json'), outDir: 'D:/dl', driver: 'sqlite' });
  eq(source.stats().indexSize, 2, '删 .db 后从 JSON 恢复');
});

await T('④ subs 双驱动：JSON→DB 迁移保序 + save 行级 + 重载一致 + DB 优先于过期 JSON + 回落', async () => {
  const ud = path.join(tmpRoot, 'ud-subs');
  fs.mkdirSync(ud, { recursive: true });
  const subsList = [
    { id: 's1', kind: 'weread', url: 'https://weread.example.com/mp/1', name: '号一', known: ['k1'], intervalMin: 30 },
    { id: 's2', kind: 'weread', url: 'https://weread.example.com/mp/2', name: '号二', known: [], intervalMin: 30 },
    { id: 's3', kind: 'weread', url: 'https://weread.example.com/mp/3', name: '号三', known: ['k2', 'k3'], intervalMin: 30 },
  ];
  fs.writeFileSync(path.join(ud, 'subs.json'), JSON.stringify(subsList, null, 2));
  const subs = require('../app/lib/subs');
  subs.configure({ binDir: ud, cookiePath: null, file: path.join(ud, 'subs.json'), driver: 'sqlite' });
  eq(subs.list().map(s => s.id), ['s1', 's2', 's3'], '迁移后顺序稳定');
  const ur = subs.update('s2', { name: '号二改名' });   // list() 返回副本，必须走 update 改内存态
  if (!ur.ok) throw new Error('update 失败: ' + (ur.reason || ''));
  const sr = subs.save();
  eq(sr.ok, true, 'save（行级）成功');
  subs.configure({ binDir: ud, cookiePath: null, file: path.join(ud, 'subs.json'), driver: 'sqlite' });
  eq(subs.list().map(s => s.name), ['号一', '号二改名', '号三'], '重载=内存态');
  // DB 优先：外部篡改 JSON（过期快照）不生效
  const stale = JSON.parse(fs.readFileSync(path.join(ud, 'subs.json'), 'utf8'));
  stale[1].name = '被外部篡改';
  stale.push({ id: 's4-ghost', kind: 'weread', url: 'x', name: '幽灵', known: [] });
  fs.writeFileSync(path.join(ud, 'subs.json'), JSON.stringify(stale));
  subs.configure({ binDir: ud, cookiePath: null, file: path.join(ud, 'subs.json'), driver: 'sqlite' });
  eq(subs.list().map(s => s.id), ['s1', 's2', 's3'], 'DB 非空时 JSON 过期快照不读');
  eq(subs.list()[1].name, '号二改名', '篡改不生效');
  const fr = subs.flushJsonSnapshot();
  eq(fr.ok, true);
  eq(JSON.parse(fs.readFileSync(path.join(ud, 'subs.json'), 'utf8')).length, 3, '快照已刷新（幽灵被对账掉）');
  subs.configure({ binDir: ud, cookiePath: null, file: path.join(ud, 'subs.json') });   // 切 JSON 模式关连接
  fs.rmSync(path.join(ud, 'subs.db'), { force: true });
  subs.configure({ binDir: ud, cookiePath: null, file: path.join(ud, 'subs.json'), driver: 'sqlite' });
  eq(subs.list().map(s => s.id), ['s1', 's2', 's3'], '删 .db 后从 JSON 快照恢复');
});

await T('⑤ 驱动打开失败如实回落 JSON（保可用性）', async () => {
  const ud = path.join(tmpRoot, 'ud-fail');
  fs.mkdirSync(ud, { recursive: true });
  fs.writeFileSync(path.join(ud, 'tasks.json'), JSON.stringify([{ id: 't1', url: 'https://a.example.com/1', status: 'done', progress: 100 }]));
  fs.writeFileSync(path.join(ud, 'tasks.db'), 'not a sqlite file');   // 破坏 DB 文件
  const store = require('../app/lib/store');
  store.configure({ userData: ud, driver: 'sqlite' });
  const items = store.load();
  if (!items.length) throw new Error('打开失败应回落 JSON 读到任务');
  const r = store.save([{ id: 't2', url: 'https://a.example.com/2', status: 'queued', progress: 0 }]);
  store.flushNow();
  eq(store.load().map(t => t.id), ['t2'], '回落路径可写可读（JSON 主存储）');
});

console.log(`\n---- 通过 ${pass}/${pass + fail} ----`);
process.exit(fail ? 1 : 0);
}
main();
