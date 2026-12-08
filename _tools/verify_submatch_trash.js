// 功能实测（2026-12-08）：① 订阅下钻用 src.subId 权威匹配（目录名≠订阅名也能命中）
// ② lib:trashGroup 整组移入回收站（含负例闸门）
// 种子：outDir={站点}/{作者目录名与订阅名完全不同}/ + source-index.json 记录 subId + subs.json 订阅
const { _electron: electron } = require('playwright');
const fs = require('fs'), os = require('os'), path = require('path');
(async () => {
  const e2eDir = path.join(os.tmpdir(), 'keepsake-e2e-submatch-' + Date.now());
  const outDir = path.join(e2eDir, 'lib-out');
  const grpDir = path.join(outDir, 'testsite', 'folder-name-DIFFERENT-9x7');
  fs.mkdirSync(grpDir, { recursive: true });
  const f1 = path.join(grpDir, 'a001.jpg'), f2 = path.join(grpDir, 'a002.jpg');
  fs.writeFileSync(f1, Buffer.from('89504e470d0a1a0a', 'hex'));   // 假 jpg 内容无妨，扫描只看扩展名+stat
  fs.writeFileSync(f2, Buffer.from('89504e470d0a1a0b', 'hex'));
  fs.writeFileSync(path.join(e2eDir, 'settings.json'), JSON.stringify({ outDir, maxConcurrent: 2 }));
  fs.writeFileSync(path.join(e2eDir, 'source-index.json'), JSON.stringify({
    [f1]: { url: 'https://example.com/p/1', via: 'sub', subId: 'sub-test-1', title: 'p1', at: Date.now() },
    [f2]: { url: 'https://example.com/p/2', via: 'sub', subId: 'sub-test-1', title: 'p2', at: Date.now() },
  }));
  fs.writeFileSync(path.join(e2eDir, 'subs.json'), JSON.stringify([
    { id: 'sub-test-1', name: '강인경(卿卿)', kind: 'weibo', url: 'https://weibo.com/u/999', knownCount: 2, created: Date.now(), checkEveryMin: 30 }
  ]));

  const env = { ...process.env, KEEPSAKE_CAPTURE: '1', KEEPSAKE_E2E_DIR: e2eDir };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ executablePath: path.join(__dirname, '../app/node_modules/electron/dist/electron.exe'), args: [path.resolve(__dirname, '../app')], env });
  const win = await app.firstWindow();
  const errs = [];
  win.on('pageerror', e => errs.push(e.message));
  await win.waitForLoadState('domcontentloaded');

  const A = (c, msg) => { if (!c) { console.log('FAIL', msg); fail++; } else console.log('PASS', msg); };
  let fail = 0;

  // ① subId 权威匹配：订阅名与目录名完全不同也能命中
  const k1 = await win.evaluate(async () => { await loadLibrary(true); const g = findGroupForSub({ id: 'sub-test-1', name: '강인경(卿卿)' }); return g ? g.key : null; });
  A(k1 === 'testsite|folder-name-DIFFERENT-9x7', 'subId 匹配命中（目录名不同）→ ' + k1);
  // 名字兜底链路仍工作
  const k2 = await win.evaluate(() => { const g = findGroupForSub({ id: 'nope', name: 'folder-name-different-9x7' }); return g ? g.key : null; });
  A(k2 === 'testsite|folder-name-DIFFERENT-9x7', '名字兜底匹配仍工作');
  const k3 = await win.evaluate(() => { const g = findGroupForSub({ id: 'nope', name: '完全不存在的名字' }); return g ? g.key : null; });
  A(k3 === null, '无匹配返回 null（toast 路径保留）');
  // enterSubGroup 现在能进入下钻（不再弹「还没有归档内容」）
  const enterOk = await win.evaluate(async () => { try { enterSubGroup('sub-test-1'); } catch (e) { return 'ERR:' + e.message; } return libGroup; });
  A(enterOk === 'testsite|folder-name-DIFFERENT-9x7', 'enterSubGroup 下钻成功 → ' + enterOk);

  // ② 整组删除：正例
  const r1 = await win.evaluate(() => window.keepsake.libTrashGroup('testsite|folder-name-DIFFERENT-9x7'));
  A(r1 && r1.ok === true, 'libTrashGroup 整组移入回收站 ok');
  A(!fs.existsSync(grpDir), '磁盘上组目录已消失');
  // 负例闸门
  const r2 = await win.evaluate(() => window.keepsake.libTrashGroup('未分类|x'));
  A(r2 && r2.ok === false, '特殊分组拒删（未分类）');
  const r3 = await win.evaluate(() => window.keepsake.libTrashGroup('a|b|c'));
  A(r3 && r3.ok === false, '畸形 key 拒删');
  const r4 = await win.evaluate(() => window.keepsake.libTrashGroup('testsite|nonexist'));
  A(r4 && r4.ok === false, '不存在目录拒删');

  A(errs.length === 0, '无 pageerror' + (errs.length ? '：' + errs.join(';') : ''));
  console.log(fail === 0 ? 'ALL PASS' : fail + ' FAIL');
  await app.close();
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
