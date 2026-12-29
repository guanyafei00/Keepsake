// V07-09 应用回收站（先红后绿）：
// ① 清理候选移入应用回收站（原位消失 + 账本落盘 + 内容字节一致）；
// ② restore 回原位（父目录重建 + 冲突加后缀不覆盖）；
// ③ removeForever 走 trashImpl（注入记账，真机=系统回收站兜底）；
// ④ purgeExpired 只清到期项（retainDays=0 永不自动清）；
// ⑤ 保护集/root 外复验拒绝（与 applyCleanup 同口径）；
// ⑥ 跨盘 EXDEV fallback（copy+unlink，注入 renameImpl 模拟）；
// ⑦ list 对账剔除已失踪文件（用户手清 recycle 目录容错）；
// ⑧ 契约：PUBLIC_KEYS + backup.SETTINGS_KEYS 含 recycleRetainDays；storage:cleanup 走回收站（源码断言）；
//    IPC 基线同步（recycle 四通道 + setRecycleRetain）；cleanup 返回体 recycle:true 且 deleted 同构。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' — ' + e.message); }
}

(async () => {
  const recycle = require('../app/lib/recycle.js');
  const storage = require('../app/lib/storage.js');

  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-recycle-'));
  const OUT = path.join(TMP, 'out');
  const UDD = path.join(TMP, 'udd');
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(UDD, { recursive: true });

  const NOW = new Date(2026, 11, 29, 12, 0, 0).getTime();
  const trashed = [];
  const mk = (rel, bytes) => {
    const p = path.join(OUT, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.alloc(bytes || 10, 7));
    return p;
  };

  const fresh = () => recycle.configure({
    dirOf: () => UDD,
    trashImpl: async (p) => { trashed.push(p); },
    retainDaysOf: () => 30,
    nowFn: () => NOW,
  });
  fresh();

  await t('① moveInto：移入回收站（原位消失/账本落盘/字节一致/expireAt=deletedAt+30d）', async () => {
    const p = mk('bili/a.mp4', 512);
    const r = recycle.moveInto(OUT, [{ path: p, size: 512, kind: 'video' }], new Set());
    assert.strictEqual(r.ok, true, 'moveInto ok');
    assert.strictEqual(r.moved.length, 1);
    assert.strictEqual(fs.existsSync(p), false, '原位消失');
    const lst = recycle.list();
    assert.strictEqual(lst.items.length, 1);
    const it = lst.items[0];
    assert.strictEqual(it.origPath.toLowerCase(), p.toLowerCase(), '账本记原路径');
    assert.strictEqual(fs.readFileSync(it.file).length, 512, '内容进回收站');
    assert.strictEqual(it.expireAt, NOW + 30 * 86400000, '到期=删除时+保留期');
    assert.ok(lst.bytes >= 512, 'bytes 统计');
    // 清掉供后续用例干净
    await recycle.removeForever(it.id);
  });

  await t('② restore：回原位（父目录重建），冲突加后缀不覆盖', async () => {
    const p = mk('bili/sub/a.mp4', 20);
    const r = recycle.moveInto(OUT, [{ path: p, size: 20, kind: 'video' }], new Set());
    const id = r.moved[0].id;
    fs.rmSync(path.join(OUT, 'bili'), { recursive: true, force: true });   // 父目录一起没了
    const rs = await recycle.restore(id);
    assert.strictEqual(rs.ok, true);
    assert.strictEqual(fs.existsSync(p), true, '父目录重建后回到原位');
    // 再删进回收站 → 原位重建同名文件 → 恢复必须不覆盖
    const r2 = recycle.moveInto(OUT, [{ path: p, size: 20, kind: 'video' }], new Set());
    fs.mkdirSync(path.dirname(p), { recursive: true });   // moveInto 的空父目录上清已删掉 bili 树
    fs.writeFileSync(p, Buffer.alloc(5, 9));
    const rs2 = await recycle.restore(r2.moved[0].id);
    assert.strictEqual(rs2.ok, true);
    assert.notStrictEqual(rs2.restoredPath.toLowerCase(), p.toLowerCase(), '冲突换名');
    assert.strictEqual(fs.readFileSync(p).length, 5, '原文件不被覆盖');
    assert.ok(fs.existsSync(rs2.restoredPath), '恢复文件存在');
    assert.strictEqual(recycle.list().items.length, 0, '恢复后账本清');
  });

  await t('③ removeForever：走注入 trashImpl（真机=shell.trashItem 系统回收站兜底）', async () => {
    const p = mk('x/y.mp4', 8);
    const r = recycle.moveInto(OUT, [{ path: p, size: 8, kind: 'video' }], new Set());
    const before = trashed.length;
    const rf = await recycle.removeForever(r.moved[0].id);
    assert.strictEqual(rf.ok, true);
    assert.strictEqual(trashed.length, before + 1, 'trashImpl 被调');
    assert.strictEqual(fs.existsSync(r.moved[0].file), false, '回收站内文件已出');
    assert.strictEqual(recycle.list().items.length, 0);
  });

  await t('④ purgeExpired：只清到期项；retainDays=0 永不自动清', async () => {
    const p1 = mk('old/1.mp4', 10), p2 = mk('new/2.mp4', 10);
    recycle.configure({ dirOf: () => UDD, trashImpl: async (p) => { trashed.push(p); }, retainDaysOf: () => 30, nowFn: () => NOW });
    recycle.moveInto(OUT, [{ path: p1, size: 10, kind: 'video' }], new Set());
    recycle.moveInto(OUT, [{ path: p2, size: 10, kind: 'video' }], new Set());
    const before = trashed.length;
    const pg = await recycle.purgeExpired(NOW + 31 * 86400000);   // 31 天后：两条都到期
    assert.strictEqual(pg.purged.length, 2, '到期全清');
    const pg2 = await recycle.purgeExpired(NOW);   // 没有新到期
    assert.strictEqual(pg2.purged.length, 0);
    recycle.configure({ dirOf: () => UDD, trashImpl: async (p) => { trashed.push(p); }, retainDaysOf: () => 0, nowFn: () => NOW });
    const p3 = mk('keep/3.mp4', 10);
    recycle.moveInto(OUT, [{ path: p3, size: 10, kind: 'video' }], new Set());
    const it3 = recycle.list().items[0];
    assert.strictEqual(it3.expireAt, null, 'retainDays=0 不设到期');
    const pg3 = await recycle.purgeExpired(NOW + 3650 * 86400000);
    assert.strictEqual(pg3.purged.length, 0, '永不自动清');
    await recycle.removeForever(it3.id);
  });

  await t('⑤ moveInto 复验：保护集跳过 / root 外拒绝（与 applyCleanup 同口径）', async () => {
    const prot = mk('p/keep.mp4', 10);
    const outside = path.join(TMP, 'else', 'o.mp4');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, Buffer.alloc(10, 1));
    const normal = mk('n/1.mp4', 10);
    const r = recycle.moveInto(OUT, [
      { path: prot, size: 10, kind: 'video' },
      { path: outside, size: 10, kind: 'video' },
      { path: normal, size: 10, kind: 'video' },
    ], new Set([storage.normKey(prot)]));
    assert.strictEqual(r.moved.length, 1, '只有普通文件进回收站');
    assert.strictEqual(r.skippedProtected.length, 1, '保护跳过');
    assert.strictEqual(r.failed.length, 1, 'root 外拒绝');
    assert.strictEqual(fs.existsSync(prot), true, '保护不删');
    assert.strictEqual(fs.existsSync(outside), true, 'root 外不动');
    await recycle.removeForever(r.moved[0].id);
  });

  await t('⑥ 跨盘 EXDEV fallback：rename 抛 EXDEV → copy+unlink（注入 renameImpl）', async () => {
    recycle.configure({
      dirOf: () => UDD, trashImpl: async (p) => { trashed.push(p); }, retainDaysOf: () => 30, nowFn: () => NOW,
      renameImpl: (a, b) => { const e = new Error('跨盘'); e.code = 'EXDEV'; throw e; },
    });
    const p = mk('cross/x.mp4', 12);
    const r = recycle.moveInto(OUT, [{ path: p, size: 12, kind: 'video' }], new Set());
    assert.strictEqual(r.ok, true, 'fallback 成功');
    assert.strictEqual(fs.existsSync(p), false);
    const it = recycle.list().items[0];
    assert.strictEqual(fs.readFileSync(it.file).length, 12, '内容完整');
    await recycle.removeForever(it.id);
    fresh();
  });

  await t('⑦ list 对账：回收站文件被手删 → 账本自动剔除不报错', async () => {
    const p = mk('gone/a.mp4', 10);
    const r = recycle.moveInto(OUT, [{ path: p, size: 10, kind: 'video' }], new Set());
    const it = recycle.list().items[0];
    fs.rmSync(it.file, { force: true });
    const lst = recycle.list();
    assert.strictEqual(lst.items.length, 0, '失踪条目剔除');
    assert.strictEqual((await recycle.restore(r.moved[0].id)).ok, false, '恢复失踪条目如实失败');
  });

  await t('⑧ 契约：PUBLIC_KEYS + backup.SETTINGS_KEYS 含 recycleRetainDays；cleanup 走回收站 + IPC 基线', () => {
    const settingsSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'lib', 'settings.js'), 'utf8');
    const backupSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'lib', 'backup.js'), 'utf8');
    assert.ok(settingsSrc.includes("'recycleRetainDays'"), 'PUBLIC_KEYS 含 recycleRetainDays');
    assert.ok(backupSrc.includes("'recycleRetainDays'"), 'backup.SETTINGS_KEYS 含 recycleRetainDays');
    const ipcSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'lib', 'ipc_storage.js'), 'utf8');
    assert.ok(/moveInto/.test(ipcSrc), 'storage:cleanup 走回收站 moveInto');
    assert.ok(/recycle: (true|!0)|recycle: true/.test(ipcSrc), 'cleanup 返回体标记 recycle:true');
    for (const ch of ['recycle:list', 'recycle:restore', 'recycle:removeForever', 'recycle:purgeExpired']) {
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'main.js'), 'utf8');
      assert.ok(mainSrc.includes("'" + ch + "'"), 'main 注册 ' + ch);
    }
    const setSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'lib', 'ipc_settings.js'), 'utf8');
    assert.ok(setSrc.includes("'settings:setRecycleRetain'"), 'ipc_settings 注册 setRecycleRetain');
    const bl = fs.readFileSync(path.join(__dirname, '..', '_tools', 'ipc_channels_baseline.txt'), 'utf8');
    assert.ok(/recycle:list/.test(bl) && /settings:setRecycleRetain/.test(bl), '基线含新通道');
    const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'preload.js'), 'utf8');
    for (const fn of ['recycleList', 'recycleRestore', 'recycleRemoveForever', 'recyclePurgeExpired', 'settingsSetRecycleRetain']) {
      assert.ok(preloadSrc.includes(fn + ':'), 'preload 暴露 ' + fn);
    }
    const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8');
    assert.ok(/function openRecycleModal/.test(uiSrc), 'UI 回收站弹层存在');
  });

  await t('⑨ restore 冲突名耗尽：如实失败，绝不覆盖被占用的原目标（POSIX rename 语义防线）', async () => {
    const r0 = recycle.moveInto(OUT, [{ path: mk('conf/a.mp4', 6), size: 6, kind: 'video' }], new Set());
    assert.strictEqual(r0.moved.length, 1);
    const orig = r0.moved[0].path;
    // 占住原目标 + 999 个换名位；注入 POSIX 语义 rename（目标存在则先 unlink——
    // macOS rename 覆盖开文件，Windows renameSync 报错；未修时 POSIX 上会静默毁掉用户新文件）
    fs.mkdirSync(path.dirname(orig), { recursive: true });   // moveInto 已把空父目录清掉
    fs.writeFileSync(orig, Buffer.alloc(3, 1));   // 用户重下的同名新文件
    const stem = orig.slice(0, orig.length - '.mp4'.length);
    for (let i = 1; i < 1000; i++) fs.writeFileSync(stem + '-恢复' + i + '.mp4', Buffer.alloc(1, 2));
    const guard = fs.readFileSync(orig);
    recycle.configure({ dirOf: () => UDD, trashImpl: async (p) => { trashed.push(p); }, retainDaysOf: () => 30, nowFn: () => NOW,
      renameImpl: (a, b) => { if (fs.existsSync(b)) fs.unlinkSync(b); fs.renameSync(a, b); } });
    const rr = await recycle.restore(r0.moved[0].id);
    recycle.configure({ renameImpl: null });
    assert.strictEqual(rr.ok, false, '冲突耗尽必须如实失败（' + JSON.stringify(rr) + '）');
    assert.ok(Buffer.compare(fs.readFileSync(orig), guard) === 0, '被占用的原目标内容一字节都不能动');
  });

  await t('⑩ moveInto 账本上限中途超限：超出部分如实 failed，不静默丢弃', async () => {
    const UDD2 = path.join(TMP, 'udd-cap');   // 独立目录：不受前面用例账本残留影响
    fs.mkdirSync(UDD2, { recursive: true });
    recycle.configure({ dirOf: () => UDD2, trashImpl: async (p) => { trashed.push(p); }, retainDaysOf: () => 30, nowFn: () => NOW, ledgerCap: 2 });
    const a = recycle.moveInto(OUT, [{ path: mk('cap/a.mp4', 2), size: 2, kind: 'video' }, { path: mk('cap/b.mp4', 2), size: 2, kind: 'video' }, { path: mk('cap/c.mp4', 2), size: 2, kind: 'video' }], new Set());
    assert.strictEqual(a.moved.length, 2, 'cap=2 只收 2 条');
    assert.strictEqual(a.failed.length, 1, '第 3 条如实报失败');
    assert.ok(/上限|已满/.test(a.failed[0].reason), '失败原因说明账本已满');
    assert.strictEqual(fs.existsSync(a.failed[0].path), true, '失败文件仍在原位');
  });

  console.log('\n===== V07-09 应用回收站 ' + pass + '/' + (pass + fail) + ' =====');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); console.log('===== V07-09 应用回收站 0/1 (HARNESS FAIL) ====='); process.exit(1); });
