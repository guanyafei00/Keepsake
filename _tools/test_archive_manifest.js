// A2 第二步：ArchiveItem 归档清单 + 来源索引 archiveId 化 单测
// 验收（立项 §A2）：任一档案可答「源头是什么、何时抓、应有几件、现有几件、最后验证时间」；
// 旧数据无清单显形「未记录」；重试补齐同 URL 合流同一档案；迁移包清单恢复合并。
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const source = require('../app/lib/source.js');

function tmpdir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-a2-' + tag + '-'));
  return d;
}

test('recordArchive 五问齐全：源头/何时抓/应有几件/现有几件/最后验证', () => {
  const d = tmpdir('five');
  source.configure({ file: path.join(d, 'idx.json'), manifestFile: path.join(d, 'mf.json'), outDir: d });
  const f1 = path.join(d, 'a.jpg');
  fs.writeFileSync(f1, 'x');
  const m = source.recordArchive([f1], { url: 'https://x.com/p/1', via: 'sub', subId: 's1', title: 'T', expectedFiles: 3 });
  assert.strictEqual(m.url, 'https://x.com/p/1');
  assert.ok(m.capturedAt > 0);
  assert.strictEqual(m.expectedFiles, 3);
  assert.strictEqual(m.actualFiles, 1);
  assert.strictEqual(m.files[0].rp, 'a.jpg');   // outDir 内 → 相对路径
  assert.ok(m.files[0].verifiedAt > 0);
  assert.strictEqual(m.files[0].size, 1);
  const g = source.archiveGet('https://x.com/p/1');
  assert.ok(g && g.actualFiles === 1 && g.expectedFiles === 3);
});

test('重试补齐同 URL 合流同一档案：actualFiles 涨、expectedFiles 取大、capturedAt 取早', () => {
  const d = tmpdir('merge');
  source.configure({ file: path.join(d, 'idx.json'), manifestFile: path.join(d, 'mf.json'), outDir: d });
  const f1 = path.join(d, 'a.jpg'), f2 = path.join(d, 'b.jpg');
  fs.writeFileSync(f1, 'x');
  const m1 = source.recordArchive([f1], { url: 'u1', expectedFiles: 2 });
  const t1 = m1.capturedAt;
  fs.writeFileSync(f2, 'yy');
  const m2 = source.recordArchive([f1, f2], { url: 'u1', expectedFiles: 2 });
  assert.strictEqual(m2.capturedAt, t1, 'capturedAt 必须取首次');
  assert.strictEqual(m2.actualFiles, 2);
  assert.strictEqual(m2.expectedFiles, 2);
  assert.strictEqual(m2.files.length, 2, 'rp 并集不重复');
  assert.strictEqual(source.archiveCount(), 1, '同 URL 一个档案');
});

test('partial 落账：缺的文件 rp 留名、核验留空（诚实不伪造）', () => {
  const d = tmpdir('partial');
  source.configure({ file: path.join(d, 'idx.json'), manifestFile: path.join(d, 'mf.json'), outDir: d });
  const f1 = path.join(d, 'ok.jpg'), ghost = path.join(d, 'gone.jpg');
  fs.writeFileSync(f1, 'x');
  const m = source.recordArchive([f1, ghost], { url: 'u2', expectedFiles: 2 });   // ghost 不存在
  assert.strictEqual(m.actualFiles, 1);
  assert.strictEqual(m.expectedFiles, 2);
  const g = m.files.find(f => f.rp === 'gone.jpg');
  assert.ok(g && g.verifiedAt === null, '缺失文件必须显形为未核验');
});

test('archiveByPath：无记录 → null（UI 显形未记录），有记录 → 清单', () => {
  const d = tmpdir('bypath');
  source.configure({ file: path.join(d, 'idx.json'), manifestFile: path.join(d, 'mf.json'), outDir: d });
  assert.strictEqual(source.archiveByPath(path.join(d, 'nope.jpg')), null);
  const f = path.join(d, 'v.mp4');
  fs.writeFileSync(f, 'x');
  source.record([f], { url: 'u3', via: 'task', title: 'V' });
  source.recordArchive([f], { url: 'u3' });
  const m = source.archiveByPath(f);
  assert.ok(m && m.url === 'u3');
});

test('清单持久化往返：重启（重新 configure）不清零', () => {
  const d = tmpdir('persist');
  const idx = path.join(d, 'idx.json'), mf = path.join(d, 'mf.json');
  source.configure({ file: idx, manifestFile: mf, outDir: d });
  const f = path.join(d, 'a.jpg');
  fs.writeFileSync(f, 'x');
  source.recordArchive([f], { url: 'u4', expectedFiles: 1 });
  source.configure({ file: idx, manifestFile: mf, outDir: d });   // 模拟重启
  assert.ok(source.archiveGet('u4'), '重启后清单仍在');
  assert.strictEqual(source.archiveGet('u4').actualFiles, 1);
});

test('restoreManifests：合并语义（本机核验更新保留、capturedAt 取早、rp 并集）', () => {
  const d = tmpdir('restore');
  source.configure({ file: path.join(d, 'idx.json'), manifestFile: path.join(d, 'mf.json'), outDir: d });
  const f = path.join(d, 'a.jpg');
  fs.writeFileSync(f, 'x');
  const t0 = Date.now() - 99999;
  source.recordArchive([f], { url: 'u5' });
  const inc = { u5: { url: 'u5', via: 'task', subId: null, title: 'INC', capturedAt: t0, expectedFiles: 5, actualFiles: 1, files: [{ rp: 'a.jpg', size: 9, verifiedAt: Date.now() + 1 }, { rp: 'new.jpg', size: 1, verifiedAt: Date.now() }] } };
  const n = source.restoreManifests(inc);
  assert.strictEqual(n, 1);
  const m = source.archiveGet('u5');
  assert.strictEqual(m.capturedAt, t0, '合并后取更早的抓取时间');
  assert.strictEqual(m.expectedFiles, 5);
  assert.strictEqual(m.files.length, 2);
  assert.strictEqual(m.files.find(x => x.rp === 'a.jpg').size, 9, '更新核验时间取新');
  // 防御：坏结构不计入
  assert.strictEqual(source.restoreManifests({ bad: { nope: 1 }, arr: [1, 2], ok2: null }), 0);
});

test('迁移包 apply：sourceManifest 类型钳制后随出参（坏档剔除）', async () => {
  const backup = require('../app/lib/backup.js');
  const bundle = { app: 'Keepsake', bundleVersion: 2, settings: {}, subs: [], sourceManifest: { good: { url: 'https://example.com/u6', via: 'sub', subId: null, title: '', capturedAt: 1, expectedFiles: 1, actualFiles: 1, files: [{ rp: 'a.jpg', size: 1, verifiedAt: 1, sha256: null }] }, bad: { junk: true }, 'semi': { url: 42, files: 'x' } } };
  const out = await backup.apply(bundle, { settingsSetter: () => {}, subsAdd: () => ({ ok: true }), subsUrls: [] });
  assert.ok(out.sourceManifest, '好档必须随出参');
  assert.ok(out.sourceManifest.good);
  assert.strictEqual(out.sourceManifest.bad, undefined, '坏档必须剔除');
  assert.strictEqual(out.sourceManifest.semi, undefined, 'url 非字符串必须剔除');
});

test('backup.collect：manifestFile 随包出、counts 报档案数', () => {
  const backup = require('../app/lib/backup.js');
  const d = tmpdir('collect');
  fs.writeFileSync(path.join(d, 'settings.json'), '{}');
  const mf = path.join(d, 'mf.json');
  fs.writeFileSync(mf, JSON.stringify({ u7: { url: 'https://example.com/u7?xsec_token=SECRET', via: 'task', files: [{ rp: 'x', size: 1, verifiedAt: 1 }] } }));   // P1：导出清洗敏感参数后随包出（旧夹具非 URL 原样导出正是 bug）
  const r2 = backup.collect({ settingsFile: path.join(d, 'settings.json'), subsFile: path.join(d, 'subs.json'), manifestFile: mf });
  assert.ok(r2.ok && r2.bundle.sourceManifest && r2.bundle.sourceManifest.u7);
  assert.ok(!JSON.stringify(r2.bundle).includes('SECRET'), 'xsec_token 不得随包');
  assert.strictEqual(r2.counts.sourceManifest, 1);
  const r3 = backup.collect({ settingsFile: path.join(d, 'settings.json'), subsFile: path.join(d, 'subs.json') });   // 无 manifestFile
  assert.strictEqual(r3.counts.sourceManifest, 0);
});
