#!/usr/bin/env node
'use strict';
// V09-03 同步引擎「找 bug」回归（unit / 阻断发布）。
// 本文件固化 V09-03 上线后自查发现的 8 个缺陷，每个用例对应一个真实 bug（含复现证据）：
//   ① 笔记时间戳锁死（数据丢失级）：tags.noteSet 每次写都盖 Date.now()，应用远端笔记后
//      本地 updated 被刷新成"现在" → 下一轮远端真正的新修改被判为更旧 → 远端修改永久拉不下来。
//   ② applySnapshot 非幂等：已指派/已收藏/同文本笔记仍被重复写入并重复计数。
//   ③ 同步污染 V08-06 自动标签 source：tags.assign() 无条件升级 source='manual'，
//      自动重建（只删 source='auto'）从此不再清理该标签。
//   ④ 未配置同步目标时 path.resolve('') 落到进程 CWD → 往程序目录写同步文件。
//   ⑤ WebDAV 密码明文落盘 settings.json（未纳入 enc:v1 密文落盘口径）。
//   ⑥ hasPlainSecret 未覆盖 sync.password → 残留文件（.bak/.tmp）明文密码不被 scrub。
//   ⑦ sync:configure 回传含明文密码的 target → 密码泄露到渲染层。
//   ⑧ settings.set 未对 sync 归一化 → 任意键/超长值可注入落盘。
// 与 test_v09_sync.js（纯内存 mock）互补：本文件用真 sqlite（node:sqlite）+ 真 settings 落盘。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
// 与 test_settings_secrets.js 同口径：裸 node 无 safeStorage，注入 fake provider 验证密文落盘路径
const secure = require(path.join(root, 'app/lib/secure'));
secure.configureProvider({
  isAvailable: () => true,
  encrypt: s => Buffer.from('ENC(' + Buffer.from(s).toString('base64') + ')'),
  decrypt: buf => { const s = buf.toString(); if (!s.startsWith('ENC(')) throw new Error('bad cipher'); return Buffer.from(s.slice(4, -1), 'base64').toString(); },
});
const tagsMod = require(path.join(root, 'app/lib/tags'));
const syncMod = require(path.join(root, 'app/lib/sync'));
const settingsMod = require(path.join(root, 'app/lib/settings'));

const results = [];
let nFail = 0;
async function t(name, fn) {
  try { await fn(); results.push('PASS | ' + name); }
  catch (e) { nFail++; results.push('FAIL | ' + name + ' :: ' + ((e && e.message) || e)); }
}

// 造一个真实的 tags.db 环境（真 sqlite，非 mock）
function makeEnv(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-sync-bf-' + tag + '-'));
  const remoteDir = path.join(dir, 'remote');
  fs.mkdirSync(remoteDir, { recursive: true });
  tagsMod.configure({ dbPath: path.join(dir, 'tags.db') });
  const settings = { sync: { kind: 'local', dir: remoteDir, conflictPolicy: 'merge' } };
  syncMod.configure({
    getSettings: () => settings,
    setSettings: (p) => { Object.assign(settings, p); return { _saveOk: true }; },
    log: () => {}, tags: tagsMod, ensure: () => {}, deviceId: 'dev-a',
  });
  return { dir, remoteDir, settings };
}
function writeRemote(remoteDir, snap) {
  fs.writeFileSync(path.join(remoteDir, 'keepsake-sync.json'), JSON.stringify(snap));
}
function readRemote(remoteDir) {
  return JSON.parse(fs.readFileSync(path.join(remoteDir, 'keepsake-sync.json'), 'utf8'));
}
function snapOf(entries, extra) {
  return Object.assign({ schema: 1, device: 'dev-b', updatedAt: Date.now(), entries, tags: [], collections: [], searches: [] }, extra || {});
}

(async () => {
  // ① 笔记时间戳锁死
  await t('① 应用远端笔记不得刷新本地 updated（否则远端后续修改永久拉不下来）', async () => {
    const env = makeEnv('t1');
    const KEY = '/media/a.mp4';
    const old = Date.now() - 100000;
    writeRemote(env.remoteDir, snapOf({
      [KEY]: { key: KEY, tags: [], star: false, note: { text: '远端旧笔记', updated: old }, updated: old },
    }));
    tagsMod.noteSet(KEY, '本地新笔记');
    const before = tagsMod.allNotesFull().find(n => n.key === KEY).updated;

    const r = await syncMod.run({});
    assert.strictEqual(r.ok, true, '同步应成功: ' + JSON.stringify(r));
    const after = tagsMod.allNotesFull().find(n => n.key === KEY);
    assert.strictEqual(after.note, '本地新笔记', 'merge 应保留更新时间较新的本地笔记，实际=' + after.note);
    assert.ok(after.updated <= before, '本地 updated 被刷新了：before=' + before + ' after=' + after.updated);
    tagsMod.close();
  });

  // ①b 远端后续修改必须能拉回来（锁死的端到端验证）
  await t('①b 远端第二版修改必须能拉下来（时间戳锁死回归）', async () => {
    const env = makeEnv('t1b');
    const KEY = '/media/c.mp4';
    const t1v = Date.now() - 50000;
    writeRemote(env.remoteDir, snapOf({
      [KEY]: { key: KEY, tags: [], star: false, note: { text: 'v1', updated: t1v }, updated: t1v },
    }));
    const r1 = await syncMod.run({});
    assert.strictEqual(r1.ok, true, JSON.stringify(r1));
    assert.strictEqual(tagsMod.noteGet(KEY), 'v1', '第一轮应拉到远端 v1');

    const t2v = t1v + 1000;
    const snap = readRemote(env.remoteDir);
    snap.entries[KEY].note = { text: 'v2', updated: t2v };
    snap.entries[KEY].updated = t2v;
    writeRemote(env.remoteDir, snap);

    const r2 = await syncMod.run({});
    assert.strictEqual(r2.ok, true, JSON.stringify(r2));
    assert.strictEqual(tagsMod.noteGet(KEY), 'v2', '远端第二版被本地旧值压过（锁死）：实际=' + tagsMod.noteGet(KEY));
    tagsMod.close();
  });

  // ② 幂等
  await t('② 连续两次同步第二轮应零增量（标签/星标/笔记/合集）', async () => {
    const env = makeEnv('t2');
    const KEY = '/media/b.mp4';
    const tid = tagsMod.createTag('归档', '#f00').id;
    tagsMod.assign(tid, [KEY], true);
    tagsMod.noteSet(KEY, '笔记');
    tagsMod.star([KEY], true);
    tagsMod.collCreate('片单');

    const r1 = await syncMod.run({});
    assert.strictEqual(r1.ok, true);
    const r2 = await syncMod.run({});
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.applied.tags, 0, '第二轮 tags 增量应为 0，实际=' + r2.applied.tags);
    assert.strictEqual(r2.applied.notes, 0, '第二轮 notes 增量应为 0，实际=' + r2.applied.notes);
    assert.strictEqual(r2.applied.stars, 0, '第二轮 stars 增量应为 0，实际=' + r2.applied.stars);
    assert.strictEqual(r2.applied.collections, 0, '第二轮 collections 增量应为 0，实际=' + r2.applied.collections);
    assert.strictEqual(tagsMod.listTags().filter(x => x.name === '归档').length, 1, '标签不应重复创建');
    tagsMod.close();
  });

  // ③ 自动标签 source 污染
  await t('③ 同步应用标签不得把自动标签 source 改成 manual', async () => {
    const env = makeEnv('t3');
    const KEY = '/media/auto.mp4';
    tagsMod.setAutoTags(KEY, ['自动标签']);
    assert.strictEqual(tagsMod.listTags().find(x => x.name === '自动标签').source, 'auto', '前置：应为 auto');
    writeRemote(env.remoteDir, snapOf({
      [KEY]: { key: KEY, tags: ['自动标签'], star: false, note: null, updated: 0 },
    }, { tags: [{ name: '自动标签', color: '' }] }));

    const r = await syncMod.run({});
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const after = tagsMod.listTags().find(x => x.name === '自动标签');
    assert.strictEqual(after.source, 'auto', '同步把标签来源改成 ' + after.source + ' → 自动标签重建不再清理它');
    tagsMod.close();
  });

  // ③b 远端手动标签同步过来后，自动重建仍能替换它（auto 语义保持）
  await t('③b 远端带来源的标签同步后来源语义正确保留', async () => {
    const env = makeEnv('t3b');
    const KEY = '/media/src.mp4';
    writeRemote(env.remoteDir, snapOf({
      [KEY]: { key: KEY, tags: ['远端自动'], tagSources: { '远端自动': 'auto' }, star: false, note: null, updated: 0 },
    }, { tags: [{ name: '远端自动', color: '', source: 'auto' }] }));
    const r = await syncMod.run({});
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const t = tagsMod.listTags().find(x => x.name === '远端自动');
    assert.ok(t, '远端标签应被建出');
    assert.strictEqual(t.source, 'auto', '远端 auto 标签应保持 auto，实际=' + t.source);
    tagsMod.close();
  });

  // ④ 未配置目标 → CWD 写文件
  await t('④ 未配置同步目标不得往进程工作目录写文件', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-sync-bf-cwd-'));
    const cwd = path.join(dir, 'cwd');
    fs.mkdirSync(cwd, { recursive: true });
    const prevCwd = process.cwd();
    process.chdir(cwd);
    try {
      tagsMod.configure({ dbPath: path.join(dir, 'tags.db') });
      syncMod.configure({ getSettings: () => ({ sync: {} }), setSettings: () => ({ _saveOk: true }), log: () => {}, tags: tagsMod, ensure: () => {}, deviceId: 'dev-a' });
      const r = await syncMod.run({});
      assert.ok(!fs.existsSync(path.join(cwd, 'keepsake-sync.json')), '未配置目标却往工作目录写了同步文件：' + fs.readdirSync(cwd).join(','));
      assert.strictEqual(r.ok, false, '未配置目标应失败，实际 ok=' + r.ok);
      assert.ok(/未配置|目标/.test(r.reason || ''), '错误文案应可行动，实际=' + (r.reason || ''));
    } finally { process.chdir(prevCwd); tagsMod.close(); }
  });

  // ⑤ WebDAV 密码密文落盘
  await t('⑤ WebDAV 密码不得明文落盘 settings.json', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-sync-bf-cred-'));
    const file = path.join(dir, 'settings.json');
    settingsMod.configure({ file, log: { warn: () => {} } });
    settingsMod.set({ sync: { kind: 'webdav', url: 'https://dav.example.com/dav', username: 'u', password: 'SUPER_SECRET_PW' } });
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('SUPER_SECRET_PW'), 'settings.json 出现明文 WebDAV 密码');
    assert.ok(raw.includes('enc:v1:'), '密码未按 enc:v1 密文落盘');
  });

  // ⑥ hasPlainSecret 覆盖 sync.password
  await t('⑥ hasPlainSecret 必须覆盖 sync.password（残留文件明文要被 scrub）', async () => {
    assert.strictEqual(settingsMod.hasPlainSecret({ sync: { password: 'pw' } }), true,
      'hasPlainSecret 未覆盖 sync.password → 残留文件里的明文密码不会被 scrub');
  });

  // ⑦ configureTarget 回传不得含明文密码
  await t('⑦ configureTarget 返回不得含明文密码（不得泄露到渲染层）', async () => {
    const env = makeEnv('t7');
    const r = syncMod.configureTarget({ kind: 'webdav', url: 'https://dav.example.com/dav', username: 'u', password: 'PW123' });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const j = JSON.stringify(r);
    assert.ok(!j.includes('PW123'), 'configureTarget 返回值含明文密码：' + j);
    assert.ok(r.target && r.target.hasPassword === true, '应只回 hasPassword 标志');
    tagsMod.close();
  });

  // ⑦b sync:state 不得回显明文密码
  await t('⑦b sync:state 不得回显明文密码', async () => {
    const env = makeEnv('t7b');
    env.settings.sync = { kind: 'webdav', url: 'https://dav.example.com/dav', username: 'u', password: 'PW456' };
    const j = JSON.stringify(syncMod.state());
    assert.ok(!j.includes('PW456'), 'state() 含明文密码：' + j);
    assert.strictEqual(syncMod.state().hasPassword, true);
    tagsMod.close();
  });

  // ⑧ settings.set 对 sync 归一化
  await t('⑧ settings.set 必须归一化 sync（白名单键 + 长度钳制 + 策略枚举）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-sync-bf-norm-'));
    const file = path.join(dir, 'settings.json');
    settingsMod.configure({ file, log: { warn: () => {} } });
    settingsMod.set({ sync: { kind: 'webdav', url: 'https://dav.example.com/dav', conflictPolicy: '__bad__', evilKey: 'x', url2: 'y' } });
    const sy = settingsMod.get().sync;
    assert.strictEqual(sy.conflictPolicy, 'merge', '非法策略应洗回 merge，实际=' + sy.conflictPolicy);
    assert.strictEqual(sy.evilKey, undefined, '未白名单键被写入落盘');
    assert.strictEqual(sy.url2, undefined, '未白名单键被写入落盘');
    settingsMod.set({ sync: { kind: 'webdav', url: 'https://dav.example.com/dav', password: 'P1' } });
    settingsMod.set({ sync: { kind: 'webdav', url: 'https://dav.example.com/dav' } });   // 密码未传 = 不改
    assert.strictEqual(settingsMod.get().sync.password, 'P1', '未传密码时不应把密码抹掉');
  });

  console.log(results.join('\n'));
  console.log('\nPASS: test_v09_sync_bugfix ' + (results.length - nFail) + '/' + results.length);
  process.exit(nFail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
