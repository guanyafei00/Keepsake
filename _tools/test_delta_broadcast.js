'use strict';
// S5b 验收：queue:delta 增量广播链路——
// ① queue 单元：setDeltaBroadcast 注册后 push 附发 {changed,removed}，removed 正确、未注册零开销；
// ② 源契约：main.js 注册广播 → send('queue:delta')；preload 桥 onQueueDelta；ui.js 消费 handler patch+render。
const path = require('path');
const { DownloadQueue, configure } = require('../app/lib/queue');
const os = require('os'), fs = require('fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-delta-'));
configure({ binDir: TMP, cookiePath: null, outDir: TMP, userDataDir: TMP, proxy: null });

const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
async function main() {
  const T = async (name, fn) => {
    try { await fn(); pass++; console.log('PASS |', name); }
    catch (e) { fail++; console.log('FAIL |', name, '-', e.message); }
  };
  const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '不等') + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b)); };

  function fakeChild() {
    const c = { stdout: { on() {}, destroy() {} }, stderr: { on() {}, destroy() {} }, on(ev, fn) { c._cbs[ev] = fn; }, kill() {}, pid: 12345, exitCode: null, _cbs: {} };
    return c;
  }

  await T('① delta 广播：注册后 push 首发为基线（无 changed/removed 或首推全量变更）', async () => {
    const q = new DownloadQueue(() => {});
    q._spawnImpl = () => fakeChild();
    const deltas = [];
    q.setDeltaBroadcast(d => deltas.push(d));
    q.addMany(['https://x.com/v/1']);
    // 首推建立基线：_lastSnapJson 从空 Map 起步，首条任务算 changed
    const first = deltas[0];
    if (!first || first.type !== 'queue-delta') throw new Error('delta 缺失或 type 错');
    if (!Array.isArray(first.changed) || !Array.isArray(first.removed)) throw new Error('delta 字段缺 changed/removed');
    if (first.changed.length !== 1) throw new Error('首推 changed 应含 1 条: ' + JSON.stringify(first.changed.length));
  });

  await T('② delta 变更：注册首推=基线重建（全量 changed，renderer 绑定即同步）；此后无变化零 delta，变更/删除/注销路径正确', async () => {
    const q = new DownloadQueue(() => {});
    q._spawnImpl = () => fakeChild();
    q.addMany(['https://x.com/v/2', 'https://x.com/v/3']);
    const deltas = [];
    q.setDeltaBroadcast(d => deltas.push(d));
    q.push();   // 注册后首推：setDeltaBroadcast 重置 _lastSnapJson → 基线重建，全部现有任务算 changed
    if (!(deltas.length === 1 && deltas[0].changed.length === 2)) throw new Error('注册首推应为 2 条基线 changed: ' + JSON.stringify(deltas.map(d => d.changed.length)));
    q.push();   // 无变化 → 不应发 delta
    if (deltas.length !== 1) throw new Error('无变化不应发 delta: ' + deltas.length);
    const it = [...q.items.values()][0];
    it.status = 'downloading';
    q.push();
    const d = deltas[deltas.length - 1];
    if (!d || d.changed.length !== 1 || d.changed[0].id !== it.id) throw new Error('changed 未含变更项');
    q.remove(it.id);
    const d2 = deltas[deltas.length - 1];
    if (!d2 || d2.removed.length !== 1 || d2.removed[0] !== it.id) throw new Error('removed 未含删除 id');
    // 未注册路径：注销后 push 不炸
    q.setDeltaBroadcast(null);
    q.push();
  });

  await T('③ 源契约：main 注册 setDeltaBroadcast→queue:delta；preload 桥 onQueueDelta；ui.js 消费 patch+render', async () => {
    const main = read('app/main.js'), pre = read('app/preload.js'), ui = read('app/ui.js');
    if (!/queue\.setDeltaBroadcast\(/.test(main) || !/send\('queue:delta'/.test(main)) throw new Error('main 未注册 queue:delta 广播');
    if (!/onQueueDelta: \(cb\) => evBind\('queue:delta', cb\)/.test(pre)) throw new Error('preload 缺 onQueueDelta 桥');
    if (!/offQueueDelta: \(cb\) => evUnbind\('queue:delta', cb\)/.test(pre)) throw new Error('preload 缺 offQueueDelta 桥');
    if (!/window\.keepsake\.onQueueDelta\(d =>/.test(ui)) throw new Error('ui.js 缺 delta 消费 handler');
    if (!/for \(const c of d\.changed\) map\.set\(c\.id, c\)/.test(ui) || !/for \(const id of d\.removed\) map\.delete\(id\)/.test(ui)) throw new Error('ui.js delta patch 语义缺失');
    if (!/d\.type !== 'queue-delta'/.test(ui)) throw new Error('ui.js 缺 delta type 守卫');
  });

  console.log(`\ndelta_broadcast: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error('FATAL', e); process.exit(2); });
