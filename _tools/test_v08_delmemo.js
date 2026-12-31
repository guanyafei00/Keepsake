// V08-E1 删除记忆（不再下载）先红后绿：
// ① URL 规整（空白/片段剥离/非 http 拒绝）；
// ② remember 去重 + isBlocked；
// ③ 落盘持久化（重配置重读仍在）；
// ④ cap 注入：超限拒绝新增并如实报 skipped；
// ⑤ forget 批量删 + 未知项不报错；
// ⑥ recycle.moveInto noRedownload：账本标记 + urls 来自 urlsOf 注入 + moved 透出；
// ⑦ recycle.setNoRedownload 开/关（开记录 urls、关返回 urls 供反查撤销）；
// ⑧ restore 返回 noRedownload/urls（供 main 撤记忆）；purge 后记忆独立保留（不再下载不受回收站清理影响）；
// ⑨ 源码契约：main/ipc_storage/preload/ui/baseline 接线。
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
const ROOT = path.join(__dirname, '..');

(async () => {
  const delmemo = require('../app/lib/delmemo.js');
  const recycle = require('../app/lib/recycle.js');

  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-delmemo-'));
  const OUT = path.join(TMP, 'out');
  const UDD = path.join(TMP, 'udd');
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(UDD, { recursive: true });
  const NOW = new Date(2026, 11, 31, 10, 0, 0).getTime();
  const trashed = [];
  const mk = (rel, bytes) => {
    const p = path.join(OUT, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.alloc(bytes || 8, 3));
    return p;
  };

  await t('① normUrl：空白/片段剥离、非 http(s) 归空', async () => {
    assert.strictEqual(delmemo.normUrl('  https://v.example.com/watch?v=1#t=3 '), 'https://v.example.com/watch?v=1');
    assert.strictEqual(delmemo.normUrl('http://a.cn/x'), 'http://a.cn/x');
    assert.strictEqual(delmemo.normUrl('ftp://a.cn/x'), '');
    assert.strictEqual(delmemo.normUrl(''), '');
    assert.strictEqual(delmemo.normUrl(null), '');
  });

  const F1 = path.join(TMP, 'dm1.json');
  await t('② remember 去重 + isBlocked（片段不敏感）', async () => {
    delmemo.configure({ file: F1, cap: 100 });
    const r = delmemo.remember(['https://v.example.com/w/1', 'https://v.example.com/w/1#t=2', 'https://v.example.com/w/2', '', 'javascript:alert(1)']);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.added, 2, '去重后新增 2（空与非 http 忽略）');
    assert.strictEqual(delmemo.isBlocked('https://v.example.com/w/1'), true);
    assert.strictEqual(delmemo.isBlocked('https://v.example.com/w/1#t=9'), true, '片段不敏感');
    assert.strictEqual(delmemo.isBlocked('https://v.example.com/w/9'), false);
    assert.strictEqual(delmemo.list().count, 2);
  });

  await t('③ 落盘持久化：重配置重读仍在', async () => {
    delmemo.configure({ file: F1 });
    assert.strictEqual(delmemo.isBlocked('https://v.example.com/w/2'), true, '重读后仍在');
    assert.ok(fs.existsSync(F1), '文件已落盘');
  });

  await t('④ cap 注入：超限拒绝新增并如实报 skipped', async () => {
    const F2 = path.join(TMP, 'dm2.json');
    delmemo.configure({ file: F2, cap: 2 });
    const r = delmemo.remember(['https://x.cn/1', 'https://x.cn/2', 'https://x.cn/3']);
    assert.strictEqual(r.added, 2, '只收 cap 内');
    assert.strictEqual(r.skipped, 1, '超出如实报 skipped');
    assert.strictEqual(delmemo.isBlocked('https://x.cn/3'), false);
  });

  await t('⑤ forget：批量删、未知项不报错', async () => {
    delmemo.configure({ file: F1 });
    const r = delmemo.forget(['https://v.example.com/w/1', 'https://not-there.cn/z', 'bogus']);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.removed, 1);
    assert.strictEqual(delmemo.isBlocked('https://v.example.com/w/1'), false);
    assert.strictEqual(delmemo.isBlocked('https://v.example.com/w/2'), true, '其他条不动');
  });

  // recycle 接线：urlsOf 按文件名注入 URL
  const urlMap = { 'a.mp4': ['https://v.example.com/w/a'], 'b.mp4': ['https://v.example.com/w/b'], 'c.mp4': ['https://v.example.com/w/c'] };
  recycle.configure({
    dirOf: () => UDD,
    trashImpl: async (p) => { trashed.push(p); },
    retainDaysOf: () => 30,
    nowFn: () => NOW,
    urlsOf: (p) => urlMap[path.basename(p)] || [],
  });

  await t('⑥ moveInto noRedownload：账本标记 + urlsOf 注入 + moved 透出', async () => {
    const p = mk('v/a.mp4', 16);
    const r = recycle.moveInto(OUT, [{ path: p, size: 16, kind: 'video' }], new Set(), { noRedownload: true });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.moved[0].urls, ['https://v.example.com/w/a'], 'moved 透出 urls');
    assert.strictEqual(r.moved[0].noRedownload, true);
    const it = recycle.list().items.find(x => x.id === r.moved[0].id);
    assert.strictEqual(it.noRedownload, true, '账本记 noRedownload');
    assert.deepStrictEqual(it.urls, ['https://v.example.com/w/a'], '账本记 urls');
    // 不传 opts：默认不标记
    const p2 = mk('v/plain.mp4', 8);
    const r2 = recycle.moveInto(OUT, [{ path: p2, size: 8, kind: 'video' }], new Set());
    const it2 = recycle.list().items.find(x => x.id === r2.moved[0].id);
    assert.strictEqual(!!it2.noRedownload, false, '默认不标记');
    assert.ok(!(it2.urls && it2.urls.length), '默认无 urls');
    await recycle.removeForever(r2.moved[0].id);
  });

  await t('⑦ setNoRedownload 开/关：开记 urls、关返回 urls 供撤记忆，未知 id 如实失败', async () => {
    const p = mk('v/b.mp4', 10);
    const r = recycle.moveInto(OUT, [{ path: p, size: 10, kind: 'video' }], new Set());
    const id = r.moved[0].id;
    const on = recycle.setNoRedownload(id, true);
    assert.strictEqual(on.ok, true);
    assert.strictEqual(on.noRedownload, true);
    assert.deepStrictEqual(on.urls, ['https://v.example.com/w/b'], '开启时按原路径查 urls');
    assert.strictEqual(recycle.list().items.find(x => x.id === id).noRedownload, true);
    const off = recycle.setNoRedownload(id, false);
    assert.strictEqual(off.ok, true);
    assert.strictEqual(off.noRedownload, false);
    assert.deepStrictEqual(off.urls, ['https://v.example.com/w/b'], '关闭返回 urls 供 forget');
    assert.strictEqual(!!recycle.list().items.find(x => x.id === id).noRedownload, false);
    assert.strictEqual(recycle.setNoRedownload('no-such-id', true).ok, false);
    await recycle.removeForever(id);
  });

  await t('⑧ restore 透出 noRedownload/urls；purge 后 delmemo 记忆独立保留', async () => {
    const p = mk('v/c.mp4', 12);
    const r = recycle.moveInto(OUT, [{ path: p, size: 12, kind: 'video' }], new Set(), { noRedownload: true });
    const rs = await recycle.restore(r.moved[0].id);
    assert.strictEqual(rs.ok, true);
    assert.strictEqual(rs.noRedownload, true);
    assert.deepStrictEqual(rs.urls, ['https://v.example.com/w/c'], 'restore 透出 urls');

    // purge 场景：记忆独立于回收站条目
    const F3 = path.join(TMP, 'dm3.json');
    delmemo.configure({ file: F3 });
    delmemo.remember(['https://v.example.com/w/a']);
    const p4 = mk('v/a.mp4', 14);
    const r4 = recycle.moveInto(OUT, [{ path: p4, size: 14, kind: 'video' }], new Set(), { noRedownload: true });
    const pg = await recycle.purgeExpired(NOW + 40 * 86400000);
    assert.strictEqual(pg.purged.length >= 1, true, '到期条目被清');
    assert.strictEqual(recycle.list().items.some(x => x.id === r4.moved[0].id), false, '回收站条目已出');
    assert.strictEqual(delmemo.isBlocked('https://v.example.com/w/a'), true, '彻底清后记忆仍在（不再下载）');
  });

  await t('⑨ 源码契约：main/ipc_storage/preload/ui/baseline 接线齐全', async () => {
    const mainSrc = fs.readFileSync(path.join(ROOT, 'app', 'main.js'), 'utf8');
    assert.ok(/require\('\.\/lib\/delmemo'\)/.test(mainSrc), 'main require delmemo');
    assert.ok(/delmemoMod\.isBlocked\(/.test(mainSrc), 'main 订阅检查用 delmemo.isBlocked');
    assert.ok(/delmemoMod\.forget\(/.test(mainSrc), 'main 恢复/关标记时 forget');
    assert.ok(mainSrc.includes("'recycle:setNoRedownload'"), 'main 注册 recycle:setNoRedownload');
    assert.ok(/urlsOf:/.test(mainSrc), 'recycle.configure 注入 urlsOf');
    const ipcStg = fs.readFileSync(path.join(ROOT, 'app', 'lib', 'ipc_storage.js'), 'utf8');
    assert.ok(/noRedownload/.test(ipcStg) && /delmemo/.test(ipcStg), 'ipc_storage 透传 noRedownload 并写 delmemo');
    const pre = fs.readFileSync(path.join(ROOT, 'app', 'preload.js'), 'utf8');
    assert.ok(pre.includes('recycleSetNoRedownload:'), 'preload 暴露 recycleSetNoRedownload');
    assert.ok(/storageCleanup:\s*\(rule, confirm, paths, opts\)/.test(pre) && /noRedownload/.test(pre), 'preload storageCleanup 透传 noRedownload');
    const bl = fs.readFileSync(path.join(ROOT, '_tools', 'ipc_channels_baseline.txt'), 'utf8');
    assert.ok(/recycle:setNoRedownload/.test(bl), '基线含 recycle:setNoRedownload');
    const uiSrc = fs.readFileSync(path.join(ROOT, 'app', 'ui.js'), 'utf8');
    assert.ok(/recycleSetNoRedownload/.test(uiSrc), 'UI 回收站条目标记开关');
    assert.ok(/stgNoRedownload/.test(uiSrc), 'UI 清理勾选不再下载');
  });

  console.log('\n===== V08-E1 删除记忆（不再下载） ' + pass + '/' + (pass + fail) + ' =====');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); console.log('===== V08-E1 删除记忆（不再下载） 0/1 (HARNESS FAIL) ====='); process.exit(1); });
