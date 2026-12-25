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

const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
console.log(`\n== 结果: ${passed} 通过 / ${fail} 失败 · 耗时 ${elapsed}s ==`);

// 自清理临时目录
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
if (fail > 0) process.exit(1);
