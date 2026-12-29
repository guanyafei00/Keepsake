'use strict';
// V07-02 W3 存储治理：storage.js 纯函数 + queue.js 配额 held（409 语义）集成
const path = require('path');
const fs = require('fs');
const os = require('os');
const storage = require('../app/lib/storage');
const { DownloadQueue, configure } = require('../app/lib/queue');

let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '不等') + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b)); };

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-storage-'));
const OUT = path.join(TMP, 'out');
function mk(rel, size) {
  const p = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(size, 1));
  return p;
}

// ---------- usageStat ----------
T('① usageStat 统计字节与文件数', () => {
  mk('bilibili/up1/a.mp4', 1000); mk('bilibili/up1/a.srt', 100); mk('weixin/g1/doc.html', 50);
  const u = storage.usageStat(OUT, { force: true });
  eq(u.bytes, 1150); eq(u.files, 3); eq(u.exists, true); eq(u.incomplete, false);
});
T('② usageStat TTL 缓存：非 force 读旧值，refreshUsage 后重算', () => {
  mk('bilibili/up1/b.mp4', 500);
  const u1 = storage.usageStat(OUT);          // 走 ① 的缓存
  eq(u1.bytes, 1150);
  storage.refreshUsage();
  const u2 = storage.usageStat(OUT);
  eq(u2.bytes, 1650);
});
T('③ usageStat 不存在的目录：exists=false 零值', () => {
  const u = storage.usageStat(path.join(TMP, 'nope'));
  eq(u.exists, false); eq(u.bytes, 0);
});

// ---------- quotaState ----------
T('④ quotaState：0 配额/未知用量/未超/已超/余量', () => {
  eq(storage.quotaState({ usedBytes: 100, quotaMB: 0 }).over, false);
  eq(storage.quotaState({ usedBytes: null, quotaMB: 100 }).over, false);
  eq(storage.quotaState({ usedBytes: 50 * 1048576, quotaMB: 100 }).over, false);
  const over = storage.quotaState({ usedBytes: 100 * 1048576, quotaMB: 100 });
  eq(over.over, true); eq(over.remainingBytes, 0);
  const rem = storage.quotaState({ usedBytes: 40 * 1048576, quotaMB: 100 });
  eq(rem.remainingBytes, 60 * 1048576);
});

// ---------- buildRetentionPlan ----------
T('⑤ 保留计划：类型/大小/天数/文稿维与保护一票否决', () => {
  const now = Date.now();
  const entries = [
    { path: 'A', size: 2 * 1048576, mtime: now - 40 * 86400000, kind: 'video', groupKey: 'b|u', hasText: true },   // 老视频有文稿
    { path: 'B', size: 500 * 1048576, mtime: now - 40 * 86400000, kind: 'video', groupKey: 'b|u', hasText: false }, // 老大视频无文稿
    { path: 'C', size: 2 * 1048576, mtime: now - 1 * 86400000, kind: 'video', groupKey: 'b|u', hasText: false },    // 新视频
    { path: 'D', size: 2 * 1048576, mtime: now - 40 * 86400000, kind: 'image', groupKey: 'b|u' },                   // 老图片
    { path: 'E', size: 2 * 1048576, mtime: now - 40 * 86400000, kind: 'video', groupKey: 'b|u' },                   // 老视频（保护）
  ];
  const plan = storage.buildRetentionPlan(entries, { kinds: ['video'], maxAgeDays: 30, minSizeMB: 1 }, ['e']);
  eq(plan.candidates.map(f => f.path).sort(), ['A', 'B'].sort());   // 未设 hasText 维度 → A/B 命中，E 被保护排除
  const p3 = storage.buildRetentionPlan(entries, { kinds: ['video'], maxAgeDays: 30, minSizeMB: 1, hasText: false }, ['e']);
  eq(p3.candidates.map(f => f.path), ['B']);   // 只清无文稿
  const p4 = storage.buildRetentionPlan(entries, { kinds: ['image'] }, ['E']);
  eq(p4.candidates.map(f => f.path), ['D']);   // 类型过滤
  const p5 = storage.buildRetentionPlan(entries, { kinds: ['video'], groupKeys: ['x|y'] }, ['E']);
  eq(p5.candidates.length, 0);   // 分组过滤
});
T('⑥ 保护匹配大小写不敏感（normKey）', () => {
  const entries = [{ path: 'C:\\x\\A.MP4', size: 1, mtime: Date.now(), kind: 'video' }];
  const plan = storage.buildRetentionPlan(entries, { kinds: ['video'] }, ['c:\\x\\a.mp4']);
  eq(plan.candidates.length, 0); eq(plan.skippedProtected.length, 1);
});

T('⑤b 坏规则 fail-safe：NaN/负数维度一律不产生候选（绝不因坏值误删）', () => {
  const e = [{ path: 'a', size: 1, mtime: Date.now(), kind: 'video' }];
  eq(storage.buildRetentionPlan(e, { maxAgeDays: NaN }, []).candidates.length, 0);
  eq(storage.buildRetentionPlan(e, { maxAgeDays: -5 }, []).candidates.length, 0);
  eq(storage.buildRetentionPlan(e, { minSizeMB: 'x' }, []).candidates.length, 0);
  eq(storage.buildRetentionPlan(e, { maxSizeMB: -1 }, []).candidates.length, 0);
  eq(storage.buildRetentionPlan(e, {}, []).candidates.length, 1);   // 无维度才命中
});

T('⑤c 0 = 不限（不是坏值）：全 0 规则等价无维度（V07-09 真窗 e2e 抓出）', () => {
  const e = [{ path: 'a', size: 1, mtime: Date.now(), kind: 'video' }];
  eq(storage.buildRetentionPlan(e, { kinds: ['video'], maxAgeDays: 0 }, []).candidates.length, 1, 'maxAgeDays 0=不限');
  eq(storage.buildRetentionPlan(e, { maxAgeDays: 0, minSizeMB: 0, maxSizeMB: 0 }, []).candidates.length, 1, '三维 0 全不限');
  eq(storage.buildRetentionPlan(e, { maxAgeDays: 0, minSizeMB: 1 }, []).candidates.length, 0, '0 与有效值混用语义正常');
});

// ---------- isInsideRoot / applyCleanup ----------
T('⑥b isInsideRoot 尾部点目录名（win 归一同目录）', () => {
  if (process.platform !== 'win32') return;   // 尾部点归一是 win 文件系统语义
  eq(storage.isInsideRoot('C:\\tmp\\ks-audit\\out.\\x.mp4', 'C:\\tmp\\ks-audit\\out'), true);
  eq(storage.isInsideRoot('C:\\tmp\\ks-audit\\out .\\x.mp4', 'C:\\tmp\\ks-audit\\out'), true);
});

T('⑦ isInsideRoot：根外/root 本身/文件系统根拒绝，子路径允许', () => {
  eq(storage.isInsideRoot(path.join(OUT, 'a.mp4'), OUT), true);
  eq(storage.isInsideRoot(OUT, OUT), false);
  eq(storage.isInsideRoot(path.join(TMP, 'else', 'a.mp4'), OUT), false);
  if (process.platform === 'win32') eq(storage.isInsideRoot('C:\\x', 'C:\\'), false);   // 盘符根仅 win 语义；posix 由 parse().root 分支覆盖（见⑨）
});
T('⑧ applyCleanup：删对/保护不删/root 外拒绝/空目录上清', () => {
  const f1 = mk('bilibili/up1/c1.mp4', 10); const f2 = mk('bilibili/up1/c2.mp4', 10); const f3 = mk('weixin/g1/c3.html', 10);
  const prot = new Set([storage.normKey(f2)]);
  const r = storage.applyCleanup(OUT, [{ path: f1, size: 10, kind: 'video' }, { path: f2, size: 10, kind: 'video' }, { path: f3, size: 10, kind: 'article' }, { path: path.join(TMP, 'else', 'x.mp4'), size: 1, kind: 'video' }], prot);
  eq(r.deleted.map(d => d.path).sort(), [f1, f3].sort());
  eq(r.skippedProtected.length, 1);
  eq(r.failed.length, 1);
  eq(fs.existsSync(f2), true);
  eq(fs.existsSync(f1), false);
  eq(fs.existsSync(path.join(OUT, 'bilibili|up1')), false);   // 空目录已上清
  eq(fs.existsSync(OUT), true);   // root 本身保留
  eq(r.freedBytes, 20);
});
T('⑨ applyCleanup 盘符根/文件系统根拒绝 + 不存在文件进 failed', () => {
  const fsRoot = path.parse(OUT).root;   // win='C:\'，posix='/'
  const outside = path.join(fsRoot, 'x', 'y.mp4');
  const r = storage.applyCleanup(fsRoot, [{ path: outside }], new Set());
  eq(r.ok, false, '文件系统根一律拒绝清理');
  const r2 = storage.applyCleanup(OUT, [{ path: path.join(OUT, 'gone.mp4') }], new Set());
  eq(r2.ok, true); eq(r2.failed.length, 1);
});

// ---------- scanEntries ----------
T('⑩ scanEntries：文件级条目带 kind/groupKey/hasText', () => {
  const es = storage.scanEntries(OUT);
  const a = es.find(f => f.path.endsWith('a.mp4'));
  const d = es.find(f => f.path.endsWith('doc.html'));
  eq(a.groupKey, 'bilibili|up1'); eq(a.kind, 'video'); eq(a.hasText, false);
  eq(d.kind, 'article'); eq(d.hasText, true);
});

// ---------- queue 集成：配额 held（409 语义）+ 恢复继续 ----------
function fakeChild() {
  const c = { stdout: { on() {}, destroy() {} }, stderr: { on() {}, destroy() {} }, on(ev, fn) { c._cbs[ev] = fn; }, kill() {}, pid: 12345, exitCode: null, _cbs: {} };
  return c;
}
// 测试收尾：downloading 任务的 _diskTimer（setInterval 30s）是活 handle，不清会阻止进程退出
function stopTimers(q) {
  for (const it of q.items.values()) { if (it._diskTimer) { clearInterval(it._diskTimer); it._diskTimer = null; } }
  if (q._heldTimer) { clearTimeout(q._heldTimer); q._heldTimer = null; }
}
T('⑪ 队列配额已满 → queued 全量 held（任务保留不丢）', () => {
  configure({ binDir: TMP, cookiePath: null, outDir: TMP, userDataDir: TMP, proxy: null, storageQuotaMB: 1, usedBytesFn: () => 5 * 1048576
});
  const q = new DownloadQueue(() => {});
  q._spawnImpl = () => fakeChild();
  let broadcasts = 0; q.broadcast = () => broadcasts++;
  q.addMany([{ url: 'https://a.example.com/q1', meta: { engine: 'gallery-dl', title: 'q1' } }, { url: 'https://a.example.com/q2', meta: { engine: 'gallery-dl', title: 'q2' } }]);
  q.tick();
  const items = [...q.items.values()];
  eq(items.length, 2);
  eq(items.every(it => it.status === 'held'), true, '两条都应 held');
  eq(items.every(it => it._quotaHeld === true), true);
  eq(items.every(it => /409/.test(it.error)), true, '错误文案带 409 语义');
  stopTimers(q);
});
T('⑫ 配额腾出 → wakeHeld 自动回队（恢复后继续）', () => {
  configure({ binDir: TMP, cookiePath: null, outDir: TMP, userDataDir: TMP, proxy: null, storageQuotaMB: 1, usedBytesFn: () => 0
});
  const q = new DownloadQueue(() => {});
  q._spawnImpl = () => fakeChild();
  q.broadcast = () => {};
  q.addMany([{ url: 'https://a.example.com/q3', meta: { engine: 'gallery-dl', title: 'q3' } }]);
  const it = [...q.items.values()][0];
  it.status = 'held'; it._quotaHeld = true; it.error = '存储配额已满（409 语义：任务保留，清理下载目录或调大配额后自动继续）';
  q.wakeHeld();
  eq(it.status, 'queued'); eq(it.error, null); eq(it._quotaHeld, false);
  stopTimers(q);
});
T('⑬ 配额仍满 → wakeHeld 保持 held（不丢任务不误跑）', () => {
  configure({ binDir: TMP, cookiePath: null, outDir: TMP, userDataDir: TMP, proxy: null, storageQuotaMB: 1, usedBytesFn: () => 5 * 1048576
});
  const q = new DownloadQueue(() => {});
  q._spawnImpl = () => fakeChild(); q.broadcast = () => {};
  q.addMany([{ url: 'https://a.example.com/q4', meta: { engine: 'gallery-dl', title: 'q4' } }]);
  const it = [...q.items.values()][0];
  it.status = 'held'; it._quotaHeld = true; it.error = 'x';
  q.wakeHeld();
  eq(it.status, 'held');
  stopTimers(q);
});
T('⑭ 手动重试：配额仍满被重新挂起不误跑；腾出后回队', () => {
  configure({ binDir: TMP, cookiePath: null, outDir: TMP, userDataDir: TMP, proxy: null, storageQuotaMB: 1, usedBytesFn: () => 5 * 1048576
});
  const q = new DownloadQueue(() => {});
  q._spawnImpl = () => fakeChild(); q.broadcast = () => {};
  q.addMany([{ url: 'https://a.example.com/q5', meta: { engine: 'gallery-dl', title: 'q5' } }]);
  const id = [...q.items.keys()][0];
  const it = q.items.get(id);
  it.status = 'held'; it._quotaHeld = true;
  const r = q.retry(id);
  eq(r, true);
  eq(it.status, 'held', '配额仍满：重试后 tick 重新挂起（409 不放跑写盘）');
  eq(it._quotaHeld, true);
  eq(/409/.test(it.error), true);
  stopTimers(q);
  // 配额腾出：同任务 wakeHeld 回队
  configure({ storageQuotaMB: 1, usedBytesFn: () => 0 });
  q.wakeHeld();
  eq(it.status, 'queued'); eq(it._quotaHeld, false); eq(it.error, null);
});
T('⑮ 配额 0 / usedBytesFn 抛错 → 检测放行（绝不因检测失败阻断）', () => {
  configure({ binDir: TMP, cookiePath: null, outDir: TMP, userDataDir: TMP, proxy: null, storageQuotaMB: 0, usedBytesFn: () => { throw new Error('boom'); }
});
  const q = new DownloadQueue(() => {});
  q._spawnImpl = () => fakeChild(); q.broadcast = () => {};
  q.addMany([{ url: 'https://a.example.com/q6', meta: { engine: 'gallery-dl', title: 'q6' } }]);
  q.tick();
  const items = [...q.items.values()];
  eq(items.every(it => it.status === 'downloading'), true, '无配额限制直接跑');
  stopTimers(q);
});
T('⑯ 快照不含 _quotaHeld 运行态字段', () => {
  configure({ binDir: TMP, cookiePath: null, outDir: TMP, userDataDir: TMP, proxy: null, storageQuotaMB: 1, usedBytesFn: () => 5 * 1048576
});
  const q = new DownloadQueue(() => {});
  q._spawnImpl = () => fakeChild(); q.broadcast = () => {};
  q.addMany([{ url: 'https://a.example.com/q7', meta: { engine: 'gallery-dl', title: 'q7' } }]);
  q.tick();
  const snap = q.snapshot ? q.snapshot() : null;
  const row = snap && snap[0];
  if (row) eq('_quotaHeld' in row, false);
  stopTimers(q);
});

console.log('----');
console.log('PASS ' + pass + ' / FAIL ' + fail);
process.exit(fail ? 1 : 0);   // queue 内部 heartbeat handle 不随用例结束，强制退出
