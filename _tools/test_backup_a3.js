// A3 迁移包连续性修复单测（2026-12-10，纯 Node 零依赖）
// 覆盖：aiKey 双闸剔除 / 增量状态随包恢复（extractIncrement 钳制）/ 来源索引随包+合并 /
//       bundleVersion 2 与 v1 旧包兼容 / subs.restoreIncrement / source.restoreAll
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const backup = require('../app/lib/backup.js');

let passed = 0, fail = 0, planned = 0;
function doneFail(name, e) {
  fail++;
  console.error('  FAIL ' + name);
  console.error('    ' + (e && e.message));
  process.exitCode = 1;
  finish();
}
function finish() {
  // 延迟一拍：planned 在同步注册阶段才累计齐，立即判定会提前退出
  setTimeout(() => {
    if (passed + fail === planned) {
      console.log(`\n=== 结果：${passed} PASS / ${fail} FAIL ===`);
      process.exit(fail ? 1 : 0);
    }
  }, 0);
}
function test(name, fn) {
  planned++;
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      r.then(() => { passed++; console.log('  PASS ' + name); finish(); })
       .catch(e => doneFail(name, e));
    } else { passed++; console.log('  PASS ' + name); finish(); }
  } catch (e) { doneFail(name, e); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-a3-'));
function wf(name, obj) { const p = path.join(tmp, name); fs.writeFileSync(p, JSON.stringify(obj)); return p; }

console.log('== A3 迁移包连续性 ==');

test('collect：aiKey（密文）剔除出迁移包，警告文案改为「不随迁移包」', () => {
  const sf = wf('settings.json', { outDir: 'D:/media', aiKey: 'ENCv1:deadbeef', aiUrl: 'https://api.example.com', minFreeMB: 5 });
  const suf = wf('subs.json', []);
  const r = backup.collect({ settingsFile: sf, subsFile: suf });
  assert.ok(r.ok);
  assert.strictEqual(r.bundle.settings.aiKey, undefined, 'aiKey 必须剔除');
  assert.strictEqual(r.bundle.settings.aiUrl, 'https://api.example.com', 'aiUrl 正常随包');
  assert.match(r.bundle._warning, /不随迁移包/);
  assert.match(r.bundle._warning, /不要分享/);
  assert.strictEqual(/明文 Key/.test(r.bundle._warning), false, '旧「明文」警告必须移除');
});

test('collect：sourceIndex 随包 + 非法条目钳制', () => {
  const sf = wf('s2.json', {});
  const suf = wf('subs2.json', []);
  const sif = wf('source-index.json', { 'D:/media/a.mp4': { url: 'https://x/1', via: 'task' }, bad: 42, ok2: { url: 'https://x/2' } });
  const r = backup.collect({ settingsFile: sf, subsFile: suf, sourceIndexFile: sif });
  assert.ok(r.ok && r.bundle.sourceIndex);
  assert.strictEqual(r.counts.sourceIndex, 2, 'bad:42 必须被钳掉');
  assert.strictEqual(r.bundle.sourceIndex.bad, undefined);
});

test('apply：包内 aiKey 双闸剔除（防篡改包注入）+ 明确报「不随包迁移」', () => {
  const bundle = { app: 'Keepsake', bundleVersion: 2, settings: { outDir: 'D:/x', aiKey: 'EVIL' }, subs: [] };
  let setterSeen = null;
  return backup.apply(bundle, { settingsSetter: p => { setterSeen = p; }, subsAdd: () => ({ ok: true }), subsUrls: [] }).then(out => {
    assert.strictEqual(setterSeen.aiKey, undefined);
    assert.ok(out.errors.some(e => e.includes('aiKey') && e.includes('不随迁移包')));
  });
});

test('apply：增量状态提取+钳制（known 截尾、goneSeen 非法剔除、账本透传）', () => {
  const bundle = {
    app: 'Keepsake', bundleVersion: 2, settings: {},
    subs: [{
      url: 'https://space.bilibili.com/42', name: '测试UP', group: '游戏',
      known: Array.from({ length: 520 }, (_, i) => 'id' + i).concat([42, null]),
      lastSeen: Array.from({ length: 130 }, (_, i) => 'lid' + i),
      goneSeen: { good: { n: 2, t: 1700000000000 }, bad: { n: 99, t: 1 }, worse: { n: 'x', t: 2 } },
      goneEvents: [{ id: 'gone1', at: 1700000000000, rounds: 3 }, { id: '' }, 'junk'],
      goneAt: { gone1: 1700000000000, junk: -5 },
      sourceDeleted: 1, checked: 37, lastCheck: 1700000000000,
    }],
  };
  let captured = null;
  backup.apply(bundle, { settingsSetter: () => {}, subsAdd: (url, name, extra, inc) => { captured = inc; return { ok: true }; }, subsUrls: [] });
  assert.ok(captured, 'increment 必须传给 subsAdd 第 4 参');
  assert.strictEqual(captured.known.length, 520, '3.5 known 不截断，仅过滤非字符串');
  assert.ok(!captured.known.includes(42) && !captured.known.includes(null));
  assert.strictEqual(captured.lastSeen.length, 100);
  assert.deepStrictEqual(captured.goneSeen, { good: { n: 2, t: 1700000000000 } }, 'n=99/非数字剔除');
  assert.deepStrictEqual(captured.goneEvents, [{ id: 'gone1', at: 1700000000000, rounds: 3 }]);
  assert.deepStrictEqual(captured.goneAt, { gone1: 1700000000000 });
  assert.strictEqual(captured.checked, 37);
});

test('apply：v1 旧包兼容（无 sourceIndex 不炸，extra 照常）', () => {
  const bundle = { app: 'Keepsake', bundleVersion: 1, settings: {}, subs: [{ url: 'https://x.com/a', name: 'A', group: 'g' }] };
  return backup.apply(bundle, { settingsSetter: () => {}, subsAdd: () => ({ ok: true }), subsUrls: [] }).then(out => {
    assert.ok(out.ok && out.subsAdded === 1);
    assert.strictEqual(out.sourceIndex, undefined);
  });
});

test('apply：来源索引随包出参（供 restoreAll 落盘）', () => {
  const bundle = { app: 'Keepsake', bundleVersion: 2, settings: {}, subs: [], sourceIndex: { 'D:/m/1.mp4': { url: 'https://example.com/u' } } };
  return backup.apply(bundle, { settingsSetter: () => {}, subsAdd: () => ({ ok: true }), subsUrls: [] }).then(out => {
    assert.strictEqual(out.sourceIndex['D:/m/1.mp4'].url, 'https://example.com/u');
  });
});

test('subs.restoreIncrement：恢复后 get 可见、save 落盘（增量路径生效）', () => {
  const subs = require('../app/lib/subs.js');
  subs.configure({ file: path.join(tmp, 'subs-live.json') });
  const a = subs.add('https://space.bilibili.com/42', '恢复测试');
  assert.ok(a.ok);
  const r = subs.restoreIncrement(a.sub.id, { known: ['k1', 'k2'], lastSeen: ['k1', 'k2'], checked: 9, sourceDeleted: 2, goneEvents: [{ id: 'g1', at: 1700000000000, rounds: 3 }], lastCheck: 1700000000000 });
  assert.ok(r.ok);
  const s = subs.get(a.sub.id);
  assert.deepStrictEqual(s.known, ['k1', 'k2']);
  assert.strictEqual(s.checked, 9);
  assert.strictEqual(s.sourceDeleted, 2);
  assert.strictEqual(s.goneEvents[0].id, 'g1');
  // 回读落盘文件验证 save 生效
  const disk = JSON.parse(fs.readFileSync(path.join(tmp, 'subs-live.json'), 'utf-8'));
  const sd = disk.find(x => x.id === a.sub.id);
  assert.strictEqual(sd.checked, 9, 'restoreIncrement 必须 save()');
});

test('subs.restoreIncrement：坏 patch 拒绝、未知字段不透传', () => {
  const subs = require('../app/lib/subs.js');
  const a = subs.add('https://space.bilibili.com/43', '防御测试');
  assert.strictEqual(subs.restoreIncrement(a.sub.id, null).ok, false);
  assert.strictEqual(subs.restoreIncrement('no-such-id', { checked: 1 }).ok, false);
  subs.restoreIncrement(a.sub.id, { checked: 5, evilHack: 'x', url: 'https://evil' });
  const s = subs.get(a.sub.id);
  assert.strictEqual(s.checked, 5);
  assert.strictEqual(s.evilHack, undefined, '白名单外字段不得透传');
  assert.notStrictEqual(s.url, 'https://evil');
});

test('source.restoreAll：合并语义——本机已有键保留，只补缺失', () => {
  const source = require('../app/lib/source.js');
  source.configure({ file: path.join(tmp, 'source-index-live.json') });
  source.record(['D:/local/keep.mp4'], { url: 'https://x/local', via: 'task' });
  const n = source.restoreAll({
    'D:/local/keep.mp4': { url: 'https://x/EVIL-OVERWRITE', via: 'task' },   // 本机已有 → 保留
    'D:/local/new.mp4': { url: 'https://x/new', via: 'sub', subId: 's1' },
  });
  assert.strictEqual(n, 1, '只补缺失键');
  assert.strictEqual(source.get('D:/local/keep.mp4').url, 'https://x/local', '本机记录不被覆盖');
  assert.strictEqual(source.get('D:/local/new.mp4').url, 'https://x/new');
  assert.strictEqual(source.restoreAll(null), 0);
  assert.strictEqual(source.restoreAll([1, 2]), 0);
});

// 汇总在 finish() 里输出（支持异步用例）
