'use strict';
/**
 * V07-00 夹具确定性离线单测（临时目录、自清理、零网络依赖）。
 * 运行：node _tools/test_fixture_v07.js
 * 覆盖：
 *   1. 1000 条生成成功且计数正确（视频/图文/文章/其它/订阅/任务/索引）
 *   2. 同 seed 两次生成：非 DB 文件 sha256 一致、DB 行数一致
 *   3. verify 通过
 *   4. 篡改（追加字节）后 verify 失败并能定位文件；删除文件后 verify 失败（missing）
 *   5. reset 后目录清空；重建后与首次一致
 *   6. 越界 root 被拒绝（空路径 / 用户主目录 / 仓库目录 / AppData-Roaming）
 *   7. SQLite 库可只读打开且行数与清单一致
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const fx = require('./fixture_v07.js');
const sstore = require('../app/lib/sqlite_store.js');

let passed = 0, fail = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { fail++; process.exitCode = 1; console.error('  FAIL ' + name); console.error('    ' + (e && e.message)); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-fixture-test-'));
const rootA = path.join(tmp, 'A');
const rootB = path.join(tmp, 'B');

function readManifest(root) {
  return JSON.parse(fs.readFileSync(path.join(root, fx.MANIFEST_NAME), 'utf-8'));
}
// 这三个文件内嵌 root 绝对路径（settings.outDir / 来源索引键 / 全文索引键），
// 属环境相关，字节哈希不参与同 seed 比对；改为归一化后比内容。
const ROOT_DEPENDENT = new Set(['settings.json', 'source-index.json', 'text-index.json']);
function regularHashes(manifest) {
  const out = Object.create(null);
  for (const f of manifest.files) {
    if (f.kind === 'db' || f.kind === 'manifest' || ROOT_DEPENDENT.has(f.rp)) continue;
    out[f.rp] = f.sha256;
  }
  return out;
}
function normalizeObj(root, rel) {
  const obj = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf-8'));
  const walk = v => {
    if (typeof v === 'string') return v.split(root).join('<root>');
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) out[walk(k)] = walk(x);
      return out;
    }
    return v;
  };
  return walk(obj);
}
function compareRootDependent(rootA, rootB) {
  for (const rel of ROOT_DEPENDENT) {
    assert.deepStrictEqual(normalizeObj(rootA, rel), normalizeObj(rootB, rel), rel + ' 归一化后应一致');
  }
}
function dbCount(root, rel, table) {
  const db = sstore.openDb(path.join(root, rel), { readOnly: true });
  try { return db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c; }
  finally { db.close(); }
}

console.log('== V07-00 测试夹具单测 ==');

const t0 = Date.now();
let summaryA;

test('1000 条生成成功，类型/订阅/任务计数正确', () => {
  summaryA = fx.generate(rootA, { count: 1000, seed: 42 });
  const c = summaryA.counts;
  assert.strictEqual(c.entries, 1000);
  assert.strictEqual(c.videos, 150);
  assert.strictEqual(c.images, 500);
  assert.strictEqual(c.articles, 250);
  assert.strictEqual(c.others, 100);
  assert.strictEqual(c.subs, 24);
  assert.strictEqual(c.tasks, 40);
  assert.strictEqual(c.archives, 1000);
  assert.ok(c.textDocs >= 900, '全文索引文稿数应 ≥900');
  assert.ok(summaryA.files > 3000, '落盘文件数应 >3000');
  assert.ok(summaryA.totalBytes > 1e6 && summaryA.totalBytes < 60e6, '总体积应在 1–60MB 内');
});

test('同 seed 两次生成：非 DB 文件哈希一致，DB 行数一致', () => {
  fx.generate(rootB, { count: 1000, seed: 42 });
  const mA = readManifest(rootA), mB = readManifest(rootB);
  assert.strictEqual(mB.seed, mA.seed);
  assert.deepStrictEqual(regularHashes(mB), regularHashes(mA));
  compareRootDependent(rootA, rootB);
  assert.strictEqual(mB.counts.dbSubs, mA.counts.dbSubs);
  assert.strictEqual(mB.counts.dbSourceIndex, mA.counts.dbSourceIndex);
  assert.strictEqual(mB.counts.dbManifests, mA.counts.dbManifests);
  assert.strictEqual(mB.counts.dbTasks, mA.counts.dbTasks);
  assert.strictEqual(mB.counts.dbTextDocs, mA.counts.dbTextDocs);
  assert.strictEqual(mB.counts.dbLibraryDirs, mA.counts.dbLibraryDirs);
});

test('verify 对完好夹具通过', () => {
  const r = fx.verify(rootA);
  assert.ok(r.ok, 'verify 应通过; errors=' + JSON.stringify(r.errors));
  assert.deepStrictEqual(r.errors, []);
});

test('篡改一个文件（追加字节）后 verify 失败并定位到路径', () => {
  const m = readManifest(rootA);
  const target = m.files.find(f => f.kind === 'media');
  assert.ok(target, '应存在媒体文件');
  const abs = path.join(rootA, target.rp);
  fs.appendFileSync(abs, Buffer.from([0x00, 0x01, 0x02]));
  const r = fx.verify(rootA);
  assert.ok(!r.ok, '篡改后 verify 应失败');
  const hit = r.errors.find(e => e.path === target.rp && (e.type === 'hash' || e.type === 'size'));
  assert.ok(hit, '错误应定位到被篡改文件: ' + target.rp);
});

test('删除一个文件后 verify 失败（missing）并定位', () => {
  const m = readManifest(rootA);
  const target = m.files.find(f => f.kind === 'json' && f.rp !== fx.MANIFEST_NAME);
  const abs = path.join(rootA, target.rp);
  fs.rmSync(abs, { force: true });
  const r = fx.verify(rootA);
  assert.ok(!r.ok);
  const hit = r.errors.find(e => e.type === 'missing' && e.path === target.rp);
  assert.ok(hit, '错误应定位到被删除文件: ' + target.rp);
});

test('reset 后目录清空；重建后与首次哈希一致', () => {
  fx.reset(rootA);
  const left = fs.readdirSync(rootA);
  assert.deepStrictEqual(left, [], 'reset 后目录应为空');
  fx.generate(rootA, { count: 1000, seed: 42 });
  const mA = readManifest(rootA), mB = readManifest(rootB);
  assert.deepStrictEqual(regularHashes(mA), regularHashes(mB));
  compareRootDependent(rootA, rootB);
  const r = fx.verify(rootA);
  assert.ok(r.ok, '重建后 verify 应通过');
});

test('越界 root 被拒绝（空路径 / 主目录 / 仓库 / Roaming）', () => {
  assert.throws(() => fx.generate('', {}), /root/);
  assert.throws(() => fx.generate(os.homedir(), {}), /主目录|受保护|AppData/);
  assert.throws(() => fx.reset(os.homedir()));
  assert.throws(() => fx.verify(os.homedir()));
  const repo = path.resolve(__dirname, '..');
  assert.throws(() => fx.generate(repo, {}), /仓库|AppData|受保护/);
});

test('SQLite 库只读可开且行数与清单一致', () => {
  assert.strictEqual(dbCount(rootA, 'subs.db', 'subs'), 24);
  assert.strictEqual(dbCount(rootA, 'source-index.db', 'source_index'), summaryA.counts.sourceIndex);
  assert.strictEqual(dbCount(rootA, 'source-index.db', 'manifests'), 1000);
  assert.strictEqual(dbCount(rootA, 'tasks.db', 'tasks'), 40);
  assert.strictEqual(dbCount(rootA, 'text-index.db', 'docs'), summaryA.counts.textDocs);
});

test('verify 只读校验不留副作用：不产生 -wal/-shm 侧车', () => {
  // 用全新 rootC，避免 rootA/rootB 前面已被其他测试打开过
  const rootC = path.join(tmp, 'C');
  fx.generate(rootC, { count: 30, seed: 7 });
  const before = fs.readdirSync(rootC).filter(n => /\.(db-wal|db-shm)$/.test(n));
  assert.deepStrictEqual(before, [], '生成后不应有侧车');
  const r = fx.verify(rootC);
  assert.ok(r.ok, 'verify 应通过; errors=' + JSON.stringify(r.errors));
  const after = fs.readdirSync(rootC).filter(n => /\.(db-wal|db-shm)$/.test(n));
  assert.deepStrictEqual(after, [], 'verify 后不应残留侧车: ' + after.join(','));
  // 再验一次仍通过且仍无侧车
  assert.ok(fx.verify(rootC).ok);
  assert.deepStrictEqual(fs.readdirSync(rootC).filter(n => /\.(db-wal|db-shm)$/.test(n)), []);
});

test('verify 检测多余文件（目录存在但清单未登记）与 DB 内容被改（行数不变）', () => {
  const rootD = path.join(tmp, 'D');
  fx.generate(rootD, { count: 30, seed: 9 });
  assert.ok(fx.verify(rootD).ok);

  // 多余文件
  fs.writeFileSync(path.join(rootD, 'stray-file.txt'), 'not in manifest');
  let r = fx.verify(rootD);
  assert.ok(!r.ok, '有清单外文件时 verify 应失败');
  assert.ok(r.errors.some(e => e.type === 'extra' && e.path === 'stray-file.txt'), '应报 extra: ' + JSON.stringify(r.errors.slice(0, 5)));
  fs.rmSync(path.join(rootD, 'stray-file.txt'), { force: true });
  assert.ok(fx.verify(rootD).ok, '删除多余文件后应恢复通过');

  // DB 行数不变、内容被改（subs 表结构：k / seq / v）
  const dbAbs = path.join(rootD, 'subs.db');
  const db = sstore.openDb(dbAbs);
  try {
    const first = db.prepare('SELECT k, v FROM "subs" LIMIT 1').get();
    assert.ok(first && first.k, 'subs 表应有数据行');
    db.prepare('UPDATE "subs" SET v = ? WHERE k = ?').run('{"tampered":true}', first.k);
  } finally { db.close(); }
  r = fx.verify(rootD);
  assert.ok(!r.ok, 'DB 内容被改（行数不变）时 verify 应失败');
  assert.ok(r.errors.some(e => e.type === 'db-digest' && e.path === 'subs.db'), '应报 db-digest: ' + JSON.stringify(r.errors.slice(0, 5)));
});

test('reset:false 遇已有夹具明确拒绝，避免旧文件残留', () => {
  const rootE = path.join(tmp, 'E');
  fx.generate(rootE, { count: 30, seed: 1 });
  assert.throws(() => fx.generate(rootE, { count: 10, seed: 2, reset: false }), /reset:false|已有夹具/);
  // 原夹具不受影响
  assert.ok(fx.verify(rootE).ok, '拒绝后原夹具应保持完好');
  // reset:true 正常重建
  fx.generate(rootE, { count: 10, seed: 2, reset: true });
  assert.ok(fx.verify(rootE).ok, 'reset:true 重建后 verify 应通过');
});

test('非法入参受控报错：count 非正整数 / root 是普通文件 / 盘符根 / AppData 其它应用目录', () => {
  const rootF = path.join(tmp, 'F');
  assert.throws(() => fx.generate(rootF, { count: 'abc' }), /count 必须为正整数/);
  assert.throws(() => fx.generate(rootF, { count: 0 }), /count 必须为正整数/);
  assert.throws(() => fx.generate(rootF, { count: -3 }), /count 必须为正整数/);
  assert.throws(() => fx.generate(rootF, { count: 1.5 }), /count 必须为正整数/);
  const fileRoot = path.join(tmp, 'not-a-dir.txt');
  fs.writeFileSync(fileRoot, 'x');
  assert.throws(() => fx.generate(fileRoot, { count: 5 }), /root 必须是目录/);
  const driveRoot = path.parse(process.cwd()).root;
  assert.throws(() => fx.assertSafeRoot(driveRoot), /盘符根目录/);
  assert.throws(() => fx.assertSafeRoot(path.join(driveRoot, 'Users', 'GG', 'AppData', 'Local', 'SomeOtherApp', 'data')), /AppData\/Local/);
});

test('CLI 缺参退出码 2（--count 后无值）', () => {
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'fixture_v07.js'), '--root', path.join(tmp, 'cli'), '--count'], { encoding: 'utf-8' });
  assert.strictEqual(r.status, 2, '缺参应退出 2，实际 ' + r.status + ' stderr=' + r.stderr);
  assert.ok(/count/.test(r.stderr || ''), 'stderr 应指明缺少 --count 参数值: ' + r.stderr);
});

const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
console.log(`\n== 结果: ${passed} 通过 / ${fail} 失败 · 耗时 ${elapsed}s ==`);

// 自清理临时目录
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
if (fail > 0) process.exit(1);
