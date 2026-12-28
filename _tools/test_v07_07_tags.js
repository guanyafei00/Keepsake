// V07-07 知识组织单测：标签/合集/星标/备注/保存搜索（SQLite tags.db）。
// 先红后绿：实现前运行应红（模块不存在）。
// 验收对齐排期：2000+ 条筛选 <200ms；重启保留（close→reopen）；旧库迁移无损（不碰既有文件）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

let pass = 0, fail = 0;
function t(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass++; console.log('  ✓', name); })
    .catch(e => { fail++; console.log('  ✗', name, '—', e.message); });
}

(async () => {
  const tagsMod = require('../app/lib/tags.js');   // 先红：不存在则整文件挂

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0707-'));
  const dbPath = path.join(tmpDir, 'tags.db');
  const M = tagsMod;   // 模块直接持configure/open 语义
  M.configure({ dbPath, log: null });

  console.log('== 标签 CRUD 与批量指派 ==');
  await t('create：建标签返回 id，重名拒绝', () => {
    const r1 = M.createTag('精选', '#f59e0b');
    assert.ok(r1.ok && r1.id > 0, '返回 id');
    const r2 = M.createTag('精选', '');
    assert.strictEqual(r2.ok, false, '重名拒绝');
  });
  await t('assign：批量指派/取消，counts 正确', () => {
    const id = M.listTags()[0].id;
    const keys = ['C:\\a\\1.mp4', 'C:\\a\\2.mp4', 'C:\\a\\3.mp4'];
    M.assign(id, keys, true);
    const tg = M.listTags().find(x => x.id === id);
    assert.strictEqual(tg.count, 3, 'count=3');
    M.assign(id, ['C:\\a\\2.mp4'], false);
    assert.strictEqual(M.listTags().find(x => x.id === id).count, 2, '取消后 count=2');
    assert.deepStrictEqual(M.tagsOf('C:\\a\\1.mp4'), [id]);
    assert.deepStrictEqual(M.tagsOf('C:\\a\\2.mp4'), [], '取消后为空');
  });
  await t('rename / delete（级联清 entry_tags）', () => {
    const id = M.listTags()[0].id;
    assert.ok(M.renameTag(id, '必看').ok);
    assert.ok(M.listTags().some(x => x.name === '必看'));
    M.assign(id, ['C:\\b\\9.mp4'], true);
    assert.ok(M.deleteTag(id).ok);
    assert.strictEqual(M.listTags().length, 0);
    assert.deepStrictEqual(M.tagsOf('C:\\b\\9.mp4'), [], '级联清指派');
  });

  console.log('== 星标 / 备注 ==');
  await t('star：批量设/取消 + starKeys', () => {
    M.star(['C:\\s\\1.mp4', 'C:\\s\\2.mp4'], true);
    M.star(['C:\\s\\2.mp4'], false);
    const ks = M.starKeys();
    assert.ok(ks.has('C:\\s\\1.mp4') && !ks.has('C:\\s\\2.mp4'));
    M.star(['C:\\s\\1.mp4'], false);
    assert.strictEqual(M.starKeys().size, 0);
  });
  await t('note：写/读/清空', () => {
    M.noteSet('C:\\n\\1.mp4', '这条要剪辑用');
    assert.strictEqual(M.noteGet('C:\\n\\1.mp4'), '这条要剪辑用');
    M.noteSet('C:\\n\\1.mp4', '');
    assert.strictEqual(M.noteGet('C:\\n\\1.mp4'), undefined, '空串=清空（无记录返回 undefined）');
  });

  console.log('== 合集 ==');
  await t('合集：建/加/删/重命名/删除级联', () => {
    const c1 = M.collCreate('2026 精选合集');
    assert.ok(c1.ok && c1.id > 0);
    M.collAdd(c1.id, ['C:\\c\\1.mp4', 'C:\\c\\2.mp4', 'C:\\c\\3.mp4']);
    M.collAdd(c1.id, 'C:\\c\\4.mp4');   // 单条也接受
    let cols = M.collList();
    assert.strictEqual(cols[0].keys.length, 4);
    assert.deepStrictEqual(cols[0].keys, ['C:\\c\\1.mp4', 'C:\\c\\2.mp4', 'C:\\c\\3.mp4', 'C:\\c\\4.mp4'], '追加保序');
    M.collRemove(c1.id, ['C:\\c\\2.mp4']);
    assert.strictEqual(M.collList()[0].keys.length, 3);
    assert.ok(M.collRename(c1.id, '改名合集').ok);
    assert.ok(M.collList().some(c => c.name === '改名合集'));
    assert.ok(M.collDelete(c1.id).ok);
    assert.strictEqual(M.collList().length, 0);
  });

  console.log('== 保存搜索 ==');
  await t('searchSave/searchList/searchDelete 往返', () => {
    const filter = { kw: '教程', tagIds: [3, 5], starred: true, kind: 'video' };
    const r = M.searchSave('教程视频', filter);
    assert.ok(r.ok);
    const list = M.searchList();
    assert.strictEqual(list.length, 1);
    assert.deepStrictEqual(list[0].filter, filter, 'filter 对象无损往返');
    assert.ok(M.searchDelete(list[0].id).ok);
    assert.strictEqual(M.searchList().length, 0);
  });

  console.log('== query 组合筛选 + 性能（2000+ 条 <200ms 验收） ==');
  await t('query：标签 ∩ 星标 ∩ 有备注组合', () => {
    const tA = M.createTag('A').id, tB = M.createTag('B').id;
    const N = 2000;
    const keys = [];
    for (let i = 0; i < N; i++) keys.push('C:\\perf\\f' + i + '.mp4');
    M.assign(tA, keys, true);
    M.assign(tB, keys.filter((k, i) => i % 3 === 0), true);   // 667 条
    M.star(keys.filter((k, i) => i % 5 === 0), true);          // 400 条
    for (let i = 0; i < 50; i++) M.noteSet(keys[i], '备注' + i);
    const t0 = Date.now();
    const r1 = M.query({ tagIds: [tA], starred: true });
    const r2 = M.query({ tagIds: [tA, tB], starred: false, hasNote: true });
    const ms = Date.now() - t0;
    assert.strictEqual(r1.length, 400, 'tagA ∩ star = 400');
    assert.strictEqual(r2.length, 50, 'tagA∪B ∩ note = 50');
    assert.ok(ms < 200, '2000+ 条组合筛选 <200ms（实测 ' + ms + 'ms）');
  });
  await t('query：无条件返回空数组（不扫全表）', () => {
    assert.deepStrictEqual(M.query({}), []);
  });

  console.log('== 重启保留（close→reopen） ==');
  await t('重启后标签/星标/合集/搜索全保留', () => {
    M.createTag('持久标签').id;
    const id = M.listTags().find(x => x.name === '持久标签').id;
    M.assign(id, ['C:\\keep\\1.mp4'], true);
    M.star(['C:\\keep\\1.mp4'], true);
    const c = M.collCreate('持久合集'); M.collAdd(c.id, ['C:\\keep\\1.mp4']);
    M.searchSave('持久搜索', { starred: true });
    M.close();
    M.configure({ dbPath, log: null });   // 模拟重启
    assert.ok(M.listTags().some(x => x.name === '持久标签' && x.count === 1));
    assert.ok(M.starKeys().has('C:\\keep\\1.mp4'));
    assert.strictEqual(M.collList()[0].keys[0], 'C:\\keep\\1.mp4');
    assert.strictEqual(M.searchList().length, 1);
  });

  console.log('== 旧库迁移无损（不碰 userData 既有文件） ==');
  await t('同目录既有其他 .db（模拟 textindex.db）字节不动，tags.db 全新建', () => {
    const dir2 = path.join(tmpDir, 'user2');
    fs.mkdirSync(dir2, { recursive: true });
    const oldDb = path.join(dir2, 'textindex.db');
    fs.writeFileSync(oldDb, Buffer.from('OLDSNAPSHOT-BYTES'));
    const before = crypto.createHash('sha256').update(fs.readFileSync(oldDb)).digest('hex');
    M.configure({ dbPath: path.join(dir2, 'tags.db'), log: null });
    M.createTag('迁移测试');
    const after = crypto.createHash('sha256').update(fs.readFileSync(oldDb)).digest('hex');
    assert.strictEqual(before, after, '旧库文件字节级不动');
    assert.ok(fs.existsSync(path.join(dir2, 'tags.db')), 'tags.db 建立');
    M.close();
    M.configure({ dbPath, log: null });   // 切回主测试库
  });

  console.log('== prune：悬空键清理 ==');
  await t('prune 只删不在 valid 集内的指派/星标/备注/合集项', () => {
    const id = M.createTag('prune测试').id;
    M.assign(id, ['C:\\p\\keep.mp4', 'C:\\p\\gone.mp4'], true);
    M.star(['C:\\p\\keep.mp4', 'C:\\p\\gone.mp4'], true);
    M.noteSet('C:\\p\\gone.mp4', 'x');
    const c = M.collCreate('p合集'); M.collAdd(c.id, ['C:\\p\\gone.mp4']);
    M.prune(new Set(['C:\\p\\keep.mp4']));
    assert.deepStrictEqual(M.tagsOf('C:\\p\\gone.mp4'), [], '悬空指派清掉');
    assert.deepStrictEqual(M.tagsOf('C:\\p\\keep.mp4'), [id], '有效保留');
    assert.ok(!M.starKeys().has('C:\\p\\gone.mp4'), '悬空星标清掉');
    assert.strictEqual(M.noteGet('C:\\p\\gone.mp4'), undefined);
    assert.strictEqual(M.collList().find(x => x.id === c.id).keys.length, 0);
  });

  console.log('== IPC mutate 派发（纯函数层） ==');
  await t('applyMutation：op 派发 + 未知 op 拒绝', () => {
    const r1 = tagsMod.applyMutation(M, 'createTag', { name: '派发标签', color: '' });
    assert.ok(r1.ok);
    const r2 = tagsMod.applyMutation(M, 'star', { keys: ['C:\\d\\1.mp4'], on: true });
    assert.ok(r2.ok && r2.data, '返回最新 data');
    assert.ok(r2.data.tags.some(x => x.name === '派发标签'));
    const r3 = tagsMod.applyMutation(M, 'noSuchOp', {});
    assert.strictEqual(r3.ok, false, '未知 op 拒绝');
  });

  console.log('\n===== V07-07 知识组织 ' + pass + '/' + (pass + fail) + ' =====');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); console.log('===== V07-07 知识组织 0/1 (HARNESS FAIL) ====='); process.exit(1); });
