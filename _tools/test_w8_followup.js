// W8 收尾 + V07-07 复核修复单测（先红后绿）。
// 覆盖：①复核修复——renameTag 长度/存在性校验、collRename 存在性、assign/collAdd/collRemove
//   悬空引用拒绝（无孤儿行）；②W8——pruneAfterScan 自动挂钩口径、entryTagNames 标签列、
//   exporter 标签列（CSV/JSON 通用列 + MD 后缀）、ipc_export.flattenRows 标签注入。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

let pass = 0, fail = 0;
function t(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass++; console.log('  ✓', name); })
    .catch(e => { fail++; console.log('  ✗', name, '—', e.message); });
}

(async () => {
  const tagsMod = require('../app/lib/tags.js');
  const ipcTags = require('../app/lib/ipc_tags.js');
  const exporter = require('../app/lib/exporter.js');
  const ipcExport = require('../app/lib/ipc_export.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-w8-'));
  const dbPath = path.join(tmpDir, 'tags.db');
  tagsMod.configure({ dbPath, log: null });
  ipcTags.configure({ dbPathOf: () => dbPath, log: null });
  ipcExport.configure({ tagNamesOf: k => tagsMod.entryTagNames(k) });

  console.log('== 复核修复①：renameTag 口径补齐 ==');
  await t('renameTag：>40 字拒绝（与 createTag 同口径）', () => {
    const id = tagsMod.createTag('长度测试').id;
    const r = tagsMod.renameTag(id, 'x'.repeat(41));
    assert.strictEqual(r.ok, false, '41 字应拒绝');
    assert.ok(/40/.test(r.reason || ''), '原因提示 40 字上限');
    assert.ok(tagsMod.renameTag(id, 'x'.repeat(40)).ok, '恰好 40 字放行');
  });
  await t('renameTag：不存在的 id 拒绝（不再静默 ok）', () => {
    const r = tagsMod.renameTag(999999, '幽灵标签');
    assert.strictEqual(r.ok, false, '不存在 id 应拒绝');
    assert.ok(/不存在/.test(r.reason || ''), '原因=不存在');
  });
  await t('collRename：不存在的 id 拒绝', () => {
    const r = tagsMod.collRename(999999, '幽灵合集');
    assert.strictEqual(r.ok, false);
    assert.ok(/不存在/.test(r.reason || ''));
  });

  console.log('== 复核修复②：悬空引用拒绝（无孤儿行） ==');
  await t('assign：不存在 tagId 拒绝，不产生孤儿指派', () => {
    const r = tagsMod.assign(999999, ['C:\\x\\1.mp4'], true);
    assert.strictEqual(r.ok, false, '幽灵 tagId 拒绝');
    assert.deepStrictEqual(tagsMod.tagsOf('C:\\x\\1.mp4'), [], '无孤儿行');
    const d = tagsMod.data();
    assert.ok(!Object.prototype.hasOwnProperty.call(d.entryTags, 'C:\\x\\1.mp4'), 'data().entryTags 无幽灵键');
  });
  await t('collAdd / collRemove：不存在 collId 拒绝', () => {
    const a = tagsMod.collAdd(999999, ['C:\\x\\2.mp4']);
    assert.strictEqual(a.ok, false, 'collAdd 幽灵 collId 拒绝');
    const b = tagsMod.collRemove(999999, ['C:\\x\\2.mp4']);
    assert.strictEqual(b.ok, false, 'collRemove 幽灵 collId 拒绝');
    assert.ok(/不存在/.test(a.reason || ''), '原因=不存在');
  });
  await t('collDelete：不存在 id 也 ok（幂等删除），不抛错', () => {
    assert.ok(tagsMod.collDelete(999999).ok);
    assert.ok(tagsMod.deleteTag(999999).ok, 'deleteTag 幽灵 id 幂等');
  });

  console.log('== W8③：pruneAfterScan 自动挂钩（只在完整在线扫描后剪） ==');
  await t('pruneAfterScan：offline / complete=false 跳过不剪', () => {
    const id = tagsMod.createTag('挂钩测试').id;
    tagsMod.assign(id, ['C:\\scan\\gone.mp4', 'C:\\scan\\keep.mp4'], true);
    const r1 = ipcTags.pruneAfterScan({ offline: true, complete: true, groups: [{ files: [{ path: 'C:\\scan\\keep.mp4' }] }] });
    assert.strictEqual(r1.ok, true, '调用不抛错');
    assert.strictEqual(r1.skipped, true, 'offline 跳过');
    assert.ok(tagsMod.tagsOf('C:\\scan\\gone.mp4').length, 'offline 不剪（数据保留）');
    const r2 = ipcTags.pruneAfterScan({ offline: false, complete: false, groups: [{ files: [{ path: 'C:\\scan\\keep.mp4' }] }] });
    assert.strictEqual(r2.skipped, true, 'complete=false 跳过');
    assert.ok(tagsMod.tagsOf('C:\\scan\\gone.mp4').length, '不完整扫描不剪');
  });
  await t('pruneAfterScan：完整在线扫描 → 悬空键剪除', () => {
    const r = ipcTags.pruneAfterScan({ offline: false, complete: true, groups: [{ files: [{ path: 'C:\\scan\\keep.mp4' }] }] });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.removed >= 1, true, '至少剪掉 gone.mp4 的指派');
    assert.deepStrictEqual(tagsMod.tagsOf('C:\\scan\\gone.mp4'), [], '悬空指派已清');
    assert.deepStrictEqual(tagsMod.tagsOf('C:\\scan\\keep.mp4').length > 0, true, '有效保留');
  });

  console.log('== W8④：标签列（entryTagNames + exporter） ==');
  await t('entryTagNames：返回「名A;名B」形态，无指派=空串', () => {
    const tA = tagsMod.createTag('精选').id, tB = tagsMod.createTag('剪辑素材').id;
    tagsMod.assign(tA, ['C:\\exp\\1.mp4'], true);
    tagsMod.assign(tB, ['C:\\exp\\1.mp4'], true);
    const names = tagsMod.entryTagNames('C:\\exp\\1.mp4');
    assert.ok(names.includes('精选') && names.includes('剪辑素材'), '含两个标签名');
    assert.ok(names.includes(';'), '分号分隔');
    assert.strictEqual(tagsMod.entryTagNames('C:\\exp\\none.mp4'), '', '无指派=空串');
  });
  await t('exporter.groupMd：文件带 tags 时行尾输出「 · 标签: …」', () => {
    const md = exporter.groupMd({ site: 'demo', uploader: '甲', files: [{ name: 'a.mp4', size: 10, tags: '精选;剪辑素材' }] });
    assert.ok(/标签: 精选;剪辑素材/.test(md), 'MD 行带标签');
    const md2 = exporter.groupMd({ site: 'demo', uploader: '甲', files: [{ name: 'b.mp4', size: 10 }] });
    assert.ok(!/标签:/.test(md2), '无标签不带列');
  });
  await t('ipc_export.flattenRows：注入 tagNamesOf 后行带 tags 字段', () => {
    const rows = ipcExport.flattenRows({ groups: [{ site: 'demo', uploader: '甲', files: [{ name: '1.mp4', path: 'C:\\exp\\1.mp4', size: 1, mtime: 1, kind: 'video' }] }] });
    assert.ok(rows.length === 1 && rows[0].tags && rows[0].tags.includes('精选'), 'flattenRows 行带 tags');
    const csvPath = path.join(tmpDir, 'out.csv');
    return exporter.exportCsv(rows, csvPath, ['site', 'uploader', 'name', 'tags']).then(r => {
      assert.ok(r.ok && r.count === 1);
      const head = fs.readFileSync(csvPath, 'utf8').split('\n')[0];
      assert.strictEqual(head, 'site,uploader,name,tags', 'CSV 列含 tags');
    });
  });

  console.log('== 四心法复核修复 E1：导出拦截口径与 prune/health 对齐 ==');
  await t('exportBlockedReason：offline / complete=false / 正常 三态', () => {
    assert.ok(/不可达/.test(ipcExport.exportBlockedReason({ offline: true, complete: false }) || ''), 'offline → 拒绝原因');
    assert.ok(/不完整/.test(ipcExport.exportBlockedReason({ offline: false, complete: false }) || ''), 'complete=false 截断 → 拒绝原因（残缺清单不得当全库备份）');
    assert.strictEqual(ipcExport.exportBlockedReason({ offline: false, complete: true, groups: [] }), '', '完整在线 → 空串放行');
    assert.strictEqual(ipcExport.exportBlockedReason(null), '', '空结果当不拦（runExport 已有窗口前置）');
  });

  console.log('\n===== W8 收尾+复核修复 ' + pass + '/' + (pass + fail) + ' =====');
  try { tagsMod.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); console.log('===== W8 收尾+复核修复 0/1 (HARNESS FAIL) ====='); process.exit(1); });
