'use strict';
// V07-02 W3 存储治理 IPC：storage:usage / cleanupPreview / cleanup / setProtected
// 铁律验证：preview 不物理删；cleanup 无 confirm 拒绝；cleanup 只删确认 paths；保护不删；TOCTOU 防
const path = require('path');
const fs = require('fs');
const os = require('os');
const storageMod = require('../app/lib/ipc_storage');

let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '不等') + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b)); };

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-stg-ipc-'));
const OUT = path.join(TMP, 'out');
function mk(rel, size) {
  const p = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(size, 1));
  return p;
}
const A = mk('bilibili/up1/a.mp4', 1000);
const B = mk('bilibili/up1/b.mp4', 2000);
const C = mk('weixin/g1/c.md', 300);

// 假 ipcMain：收集 handler，同步调用
function fakeIpc() {
  const h = {};
  return { handle(ch, fn) { h[ch] = fn; }, _h: h };
}
// 内存 settings
function fakeSettings() {
  const data = { storageQuotaMB: 0, storageProtected: [] };
  return {
    get: () => ({ ...data }),
    set(v) { Object.assign(data, v); return { ...v, _saveOk: true }; },
    _data: data,
  };
}
const ipc = fakeIpc();
const settings = fakeSettings();
const recycleMod = require('../app/lib/recycle');
recycleMod.configure({ dirOf: () => path.join(TMP, 'udd'), retainDaysOf: () => 30, trashImpl: async () => {}, nowFn: () => Date.now() });   // V07-09：cleanup 移入应用回收站
storageMod.configure(() => ({ getOutDir: () => OUT, settings, log: { info() {} } }));
storageMod.registerIpc(ipc);
const call = (ch, arg) => ipc._h[ch]({}, arg);

T('① storage:usage 统计与配额字段', () => {
  const r = call('storage:usage');
  eq(r.ok, true); eq(r.bytes, 3300); eq(r.files, 3);
  eq(r.quotaMB, 0); eq(r.over, false);
  mk('bilibili/up1/big.mp4', 2 * 1048576);   // 2MB 大文件
  settings._data.storageQuotaMB = 1;
  const r2 = call('storage:usage');
  eq(r2.over, true, '2MB > 1MB 配额 → over');
  eq(r2.remainingBytes, 0);
  settings._data.storageQuotaMB = 100 * 1048576;
  const r3 = call('storage:usage');
  eq(r3.over, false);
  settings._data.storageQuotaMB = 0;
});
T('② cleanupPreview：候选齐全但绝不物理删', () => {
  const r = call('storage:cleanupPreview', { kinds: ['video'] });
  eq(r.ok, true);
  eq(r.candidateCount, 3);   // a.mp4 + b.mp4 + big.mp4（c.md 是 article）
  eq(r.totalBytes, 3000 + 2 * 1048576);
  eq(r.skippedProtectedCount, 0);
  eq(fs.existsSync(A) && fs.existsSync(B) && fs.existsSync(C), true);
});
T('③ cleanup 无 confirm → 拒绝；文件原样', () => {
  const r = call('storage:cleanup', { rule: { kinds: ['video'] } });
  eq(r.ok, false); eq(/confirm/.test(r.reason), true);
  eq(fs.existsSync(A), true);
});
T('④ cleanup 显式 paths（TOCTOU 防）：只移入回收站确认的，未确认/保护不动', () => {
  settings._data.storageProtected = [B];   // B 受保护
  const r = call('storage:cleanup', { rule: { kinds: ['video'] }, confirm: true, paths: [A, B] });
  eq(r.ok, true);
  eq(r.recycle, true, 'V07-09：移入应用回收站标记');
  eq(r.deleted.length, 1);
  eq(r.deleted[0].path, A);
  eq(fs.existsSync(A), false, '原位消失（进了应用回收站，可恢复）');
  eq(fs.existsSync(B), true, '保护文件即使被点名也不动');
  eq(fs.existsSync(C), true);
  eq(fs.existsSync(path.join(OUT, 'bilibili', 'up1')), true, '还有未删文件时目录保留');
  // 回收站账本里能找到 A 并可恢复回原位
  const lst = recycleMod.list();
  const it = lst.items.find(x => x.origPath.toLowerCase() === A.toLowerCase());
  eq(!!it, true, 'A 在回收站账本');
  const rs = recycleMod.restore(it.id);
  eq(rs.ok, true);
  eq(fs.existsSync(A), true, '恢复回原位');
});
T('⑤ setProtected 增删与去重', () => {
  settings._data.storageProtected = [];   // 清掉 ④ 留下的保护
  const r1 = call('storage:setProtected', { add: [B, B], remove: [] });
  eq(r1.ok, true); eq(r1.added, 1); eq(r1.total, 1);
  const r2 = call('storage:setProtected', { add: [], remove: [B] });
  eq(r2.ok, true); eq(r2.removed, 1); eq(r2.total, 0);
  const r3 = call('storage:setProtected', { add: [''], remove: [] });
  eq(r3.added, 0);
});
T('⑥ setProtected 落盘失败不静默（_saveOk=false 如实报错）', () => {
  const bad = { get: () => settings.get(), set() { return { _saveOk: false }; } };
  storageMod.configure(() => ({ getOutDir: () => OUT, settings: bad }));
  const r = call('storage:setProtected', { add: ['x.mp4'], remove: [] });
  eq(r.ok, false); eq(/落盘失败/.test(r.reason), true);
  storageMod.configure(() => ({ getOutDir: () => OUT, settings }));
});
T('⑦ 未配置下载目录：四通道如实报错', () => {
  storageMod.configure(() => ({ getOutDir: () => '', settings }));
  eq(call('storage:usage').ok, false);
  eq(call('storage:cleanupPreview', {}).ok, false);
  eq(call('storage:cleanup', { confirm: true }).ok, false);
  storageMod.configure(() => ({ getOutDir: () => OUT, settings }));
});

console.log('----');
console.log('PASS ' + pass + ' / FAIL ' + fail);
process.exit(fail ? 1 : 0);
