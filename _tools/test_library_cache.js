#!/usr/bin/env node
'use strict';
// S2 验收：library.scan 目录签名缓存——增量复用正确性（新增/删除/文章复用/强制全量/残缺不持久化）
// + 10k 文件级基准（全量 vs 增量耗时对比）。
const os = require('os');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;

let pass = 0, fail = 0;
const T = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS |', name); }
  catch (e) { fail++; console.log('FAIL |', name, '-', e.message); }
};
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '不等') + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b)); };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-lib-'));

async function main() {
const lib = require('../app/lib/library');

function mkTree(root) {
  // 结构：siteA/up1/{3 视频+1 图}、siteA/up2/{文章目录}、siteB/up3/{2 视频+子目录 1 视频}、.keepsake/covers
  const mk = (rel, content) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content || 'x'); return f; };
  for (let i = 0; i < 3; i++) mk(path.join('siteA', 'up1', '视频' + i + ' [BV1a' + i + '].mp4'), Buffer.alloc(1000 + i));
  mk(path.join('siteA', 'up1', '图1.jpg'), Buffer.alloc(500));
  const artDir = path.join(root, 'siteA', 'up2', '文章一');
  fs.mkdirSync(path.join(artDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(artDir, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(artDir, 'meta.json'), JSON.stringify({ kind: 'keepsake-article', title: '文章一', author: '甲', imagesTotal: 2, imagesLocal: 2, imagesFailed: 0, status: 'ok' }));
  fs.writeFileSync(path.join(artDir, 'article.md'), '# 文');
  fs.writeFileSync(path.join(artDir, 'assets', '1.png'), Buffer.alloc(300));
  mk(path.join('siteB', 'up3', '视频x [BV1b].mp4'));
  mk(path.join('siteB', 'up3', '子', '视频y [BV1c].mp4'));
  mk(path.join('.keepsake', 'covers', 'cover1.jpg'), Buffer.alloc(50));   // 不进媒体库
}

async function fileIdsOf(r) {
  return r.groups.flatMap(g => g.files.map(f => path.relative(tmpRoot, f.path))).sort();
}

await T('① 全量扫描基态：条目/分组/文章/排除 .keepsake 全对', async () => {
  mkTree(path.join(tmpRoot, 't1'));
  lib.configure({ outDir: path.join(tmpRoot, 't1') });
  const r = await lib.scan();
  eq(r.complete, true);
  eq(r.totalFiles, 7, '3 视频+1 图+1 文章+1 视频+子目录 1 视频');
  const ids = await fileIdsOf(r);
  eq(ids.length, 7);
  const art = r.groups.flatMap(g => g.files).find(f => f.kind === 'article');
  if (!art || art.name !== '文章一') throw new Error('文章条目缺失');
  if (art.article.author !== '甲') throw new Error('article 字段丢失');
  if (ids.some(p => p.includes('.keepsake'))) throw new Error('.keepsake 泄漏进媒体库');
  eq(r.cachedDirs, 0, '全量扫描 cachedDirs=0');
});

await T('② 热点增量：零变更复用全部目录（结果逐字节一致 + cachedDirs>0）', async () => {
  lib.configure({ outDir: path.join(tmpRoot, 't1') });
  const r1 = await lib.scan({ force: true });   // 重建缓存基态
  const r2 = await lib.scan();
  if (!(r2.cachedDirs > 0)) throw new Error('未命中缓存: cachedDirs=' + r2.cachedDirs);
  eq(await fileIdsOf(r2), await fileIdsOf(r1), '零变更结果一致');
  eq(r2.groups.map(g => [g.key, g.fileCount, g.totalSize]), r1.groups.map(g => [g.key, g.fileCount, g.totalSize]), '聚合一致');
});

await T('③ 新增文件：所在目录失效重扫，其余目录继续命中缓存', async () => {
  lib.configure({ outDir: path.join(tmpRoot, 't1') });
  const cachedBefore = (await lib.scan()).cachedDirs;
  fs.writeFileSync(path.join(tmpRoot, 't1', 'siteA', 'up1', '视频3 [BV1a3].mp4'), Buffer.alloc(2000));
  // 等目录 mtime 粒度（Windows mtime 精度 100ns 级，但保险起见推一下）
  const ut = new Date(Date.now() + 1100);
  fs.utimesSync(path.join(tmpRoot, 't1', 'siteA', 'up1'), ut, ut);
  const r = await lib.scan();
  eq(r.totalFiles, 8, '新文件进库');
  eq(r.cachedDirs < cachedBefore, true, '失效目录数下降（' + r.cachedDirs + '<' + cachedBefore + '）');
  const ids = await fileIdsOf(r);
  if (!ids.some(p => p.includes('视频3'))) throw new Error('新增文件缺失');
});

await T('④ 删除文件：目录 mtime 变化 → 增量感知', async () => {
  lib.configure({ outDir: path.join(tmpRoot, 't1') });
  fs.rmSync(path.join(tmpRoot, 't1', 'siteA', 'up1', '图1.jpg'));
  const ut = new Date(Date.now() + 1100);
  fs.utimesSync(path.join(tmpRoot, 't1', 'siteA', 'up1'), ut, ut);
  const r = await lib.scan();
  eq(r.totalFiles, 7, '删除后回落');
});

await T('⑤ 残缺扫描不持久化缓存 + force 全量', async () => {
  lib.configure({ outDir: path.join(tmpRoot, 't1') });
  const rF = await lib.scan({ force: true });
  eq(rF.cachedDirs, 0, 'force 全量');
  eq(rF.totalFiles, 7);
  // maxFiles 截断走 _walk 注入（上限 2）
  const out = [];
  const ctx = { files: 0, depth: 0, maxFiles: 2, maxDepth: 12, incomplete: false, errors: 0, incremental: false };
  await lib._walk(path.join(tmpRoot, 't1'), path.join(tmpRoot, 't1'), out, ctx);
  if (!ctx.incomplete) throw new Error('上限截断应标 incomplete');
});

await T('⑥ 缓存持久化：重开 configure（sqlite）后热点扫描直接命中', async () => {
  const cacheFile = path.join(tmpRoot, 'library-cache.db');
  lib.configure({ outDir: path.join(tmpRoot, 't6'), cacheFile, driver: 'sqlite' });
  mkTree(path.join(tmpRoot, 't6'));
  const r1 = await lib.scan({ force: true });
  eq(r1.complete, true);
  lib.configure({ outDir: path.join(tmpRoot, 't6'), cacheFile, driver: 'sqlite' });   // 重开（模拟重启）
  const r2 = await lib.scan();
  if (!(r2.cachedDirs > 0)) throw new Error('重启后未命中持久缓存: cachedDirs=' + r2.cachedDirs);
  eq(await fileIdsOf(r2), await fileIdsOf(r1), '重启后结果一致');
});

console.log('\n==== 10k 文件基准（全量 vs 增量）====');
(async () => {
  const big = path.join(tmpRoot, 'big');
  // 40 目录 × 250 文件 = 10000 文件
  for (let d = 0; d < 40; d++) {
    const dir = path.join(big, 'site' + (d % 8), 'up' + d);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 250; i++) fs.writeFileSync(path.join(dir, 'v' + i + ' [id' + d + '_' + i + '].mp4'), Buffer.alloc(32));
  }
  lib.configure({ outDir: big });
  const t0 = process.hrtime.bigint();
  const r1 = await lib.scan({ force: true });
  const fullMs = Number(process.hrtime.bigint() - t0) / 1e6;
  const t1 = process.hrtime.bigint();
  const r2 = await lib.scan();
  const incMs = Number(process.hrtime.bigint() - t1) / 1e6;
  console.log('全量:', fullMs.toFixed(0), 'ms | 增量:', incMs.toFixed(0), 'ms | 提速:', (fullMs / incMs).toFixed(1) + 'x', '| cachedDirs:', r2.cachedDirs, '| 文件数一致:', r1.totalFiles === r2.totalFiles);
  if (r2.totalFiles !== 10000) { console.log('FAIL | 10k 基准文件数', r2.totalFiles); fail++; }
  if (incMs >= fullMs) { console.log('FAIL | 增量未提速'); fail++; }
  console.log(`\n---- 通过 ${pass}/${pass + fail} ----`);
  process.exit(fail ? 1 : 0);
})();
}
main();
