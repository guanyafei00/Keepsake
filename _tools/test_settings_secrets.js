// settings 密钥加密 + gdl range 对账无产出子情形（残留批）阻断测试：无外网，fake safeStorage
'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-secrets-'));
let pass = 0;
function ok(name, fn) { try { fn(); pass++; console.log('PASS', name); } catch (e) { console.error('FAIL', name, '-', e.stack || e); process.exitCode = 1; throw e; } }

const secure = require('../app/lib/secure');
secure.configureProvider({
  isAvailable: () => true,
  encrypt: s => Buffer.from('ENC(' + Buffer.from(s).toString('base64') + ')'),
  decrypt: buf => { const s = buf.toString(); if (!s.startsWith('ENC(')) throw new Error('bad cipher'); return Buffer.from(s.slice(4, -1), 'base64').toString(); },
});
const settings = require('../app/lib/settings');
const backup = require('../app/lib/backup');
const queueMod = require('../app/lib/queue');

const PROXY = 'http://alice:s3cret-pw@127.0.0.1:7890';
const HOOK = 'https://hooks.example.com/services/T000/B000/hook-secret-token';
const TOKEN = 'notify-token-plain';

// ---------- 旧明文迁移 ----------
const f = path.join(tmp, 'settings.json');
fs.writeFileSync(f, JSON.stringify({
  outDir: tmp, proxy: PROXY,
  notifyRemote: { enable: true, channel: 'webhook', token: TOKEN, webhookUrl: HOOK, events: {} },
}));
fs.writeFileSync(f + '.bak', JSON.stringify({ proxy: PROXY, aiKey: 'plain-ai-key', notifyRemote: { token: TOKEN, webhookUrl: HOOK } }));
settings.configure({ file: f, defaultOutDir: tmp });

ok('迁移往返：内存明文可用', () => {
  assert.strictEqual(settings.get().proxy, PROXY);
  assert.strictEqual(settings.get().notifyRemote.webhookUrl, HOOK);
  assert.strictEqual(settings.get().notifyRemote.token, TOKEN);
});
ok('迁移后明文不落盘（主文件+.bak）', () => {
  const disk = fs.readFileSync(f, 'utf8');
  const bak = fs.readFileSync(f + '.bak', 'utf8');
  for (const secret of ['s3cret-pw', 'hook-secret-token', TOKEN, 'plain-ai-key']) {
    assert.ok(!disk.includes(secret), '主文件含明文 ' + secret);
    assert.ok(!bak.includes(secret), '.bak 含明文 ' + secret);
  }
  const dj = JSON.parse(disk);
  assert.ok(dj.proxy.startsWith('enc:v1:') && dj.notifyRemote.webhookUrl.startsWith('enc:v1:') && dj.notifyRemote.token.startsWith('enc:v1:'));
});
ok('DTO 不泄漏密钥', () => {
  const s = JSON.stringify(settings.publicGet());
  for (const secret of ['s3cret-pw', 'hook-secret-token', TOKEN, 'enc:v1']) assert.ok(!s.includes(secret), s);
  assert.strictEqual(settings.publicGet().hasProxyAuth, true);
  assert.strictEqual(settings.publicGet().notifyRemote.hasToken, true);
  assert.strictEqual(settings.publicGet().notifyRemote.hasWebhook, true);
});
ok('迁移包不带密钥（磁盘态密文也不随包）', () => {
  const disk = JSON.parse(fs.readFileSync(f, 'utf8'));
  const clean = backup.cleanSettingsForBundle(disk);
  const s = JSON.stringify(clean);
  for (const secret of ['s3cret-pw', 'hook-secret-token', TOKEN, 'enc:v1']) assert.ok(!s.includes(secret), s);
});
ok('set 新值落盘加密、重读往返', () => {
  settings.set({ proxy: 'socks5://bob:new-pw@127.0.0.1:1080' });
  const disk = fs.readFileSync(f, 'utf8');
  assert.ok(!disk.includes('new-pw') && JSON.parse(disk).proxy.startsWith('enc:v1:'));
  settings.configure({ file: f, defaultOutDir: tmp });
  assert.strictEqual(settings.get().proxy, 'socks5://bob:new-pw@127.0.0.1:1080');
  assert.strictEqual(settings.get().notifyRemote.webhookUrl, HOOK);
});

// ---------- 解密失败显形不砖 ----------
ok('解密失败：显形+保留密文+保存不覆盖', () => {
  const f2 = path.join(tmp, 'settings2.json');
  const badCipher = 'enc:v1:' + Buffer.from('GARBAGE').toString('base64');
  fs.writeFileSync(f2, JSON.stringify({ outDir: tmp, proxy: badCipher, notifyRemote: { enable: true, channel: 'webhook', token: '', webhookUrl: badCipher, events: {} } }));
  settings.configure({ file: f2, defaultOutDir: tmp });
  assert.strictEqual(settings.get().proxy, '');
  assert.ok(settings.secretErrors().length >= 2, JSON.stringify(settings.secretErrors()));
  assert.ok(settings.publicGet().secretErrors.length >= 2);
  assert.strictEqual(settings.publicGet().notifyRemote.hasWebhook, true, '保留密文仍报 hasWebhook');
  settings.set({ notifyDone: false });   // 无关保存不得把保留密文冲掉
  const dj = JSON.parse(fs.readFileSync(f2, 'utf8'));
  assert.strictEqual(dj.proxy, badCipher);
  assert.strictEqual(dj.notifyRemote.webhookUrl, badCipher);
  settings.set({ proxy: PROXY });        // 填新值替换保留密文
  assert.strictEqual(settings.get().proxy, PROXY);
  assert.ok(!fs.readFileSync(f2, 'utf8').includes('s3cret-pw'));
});

// ---------- gdl range 对账无产出子情形 ----------
ok('gdl 对账：无产出不记 known（下轮重试）', () => {
  assert.deepStrictEqual(queueMod.reconcileKnownIds(['a.jpg', 'b.jpg'], []), []);
  assert.deepStrictEqual(queueMod.reconcileKnownIds(['a.jpg'], null, []), []);
});
ok('gdl 对账：产出映射记录命中才记', () => {
  const it = { _knownIds: ['alice/1.jpg', 'alice/2.jpg'], _knownExtra: [{ subId: 's2', ids: ['alice/3.jpg'] }] };
  queueMod.recordProduced(it, '/out/alice/2.jpg');
  queueMod.recordProduced(it, '# /out/alice/3.jpg'.slice(2));
  queueMod.recordProduced(it, '/out/alice/99.jpg');   // 漂移实物不误记
  assert.deepStrictEqual([...it._producedIds].sort(), ['alice/2.jpg', 'alice/3.jpg']);
  assert.strictEqual(it._outputMap['alice/2.jpg'], '/out/alice/2.jpg');
  // 产出文件捕获丢失时，映射记录仍是对账据
  assert.deepStrictEqual(queueMod.reconcileKnownIds(it._knownIds, [], it._producedIds), ['alice/2.jpg']);
});
ok('gdl parseOutput 即时记录映射且随快照落盘', () => {
  queueMod.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), outDir: tmp, userDataDir: tmp });
  const q = new queueMod.DownloadQueue(() => {});
  q.setGracefulStop(true);   // 只测入队/解析/快照，不真跑引擎
  const item = q.add('https://example.com/alice', { engine: 'gallery-dl', _range: '1-2', _subId: 's1', _knownIds: ['alice/1.jpg', 'alice/2.jpg'] });
  const body = q.items.get(item.id);
  body.status = 'downloading';
  q.parseOutput(body, '/out/alice/1.jpg\n# /out/alice/2.jpg\n');
  assert.deepStrictEqual([...body._producedIds].sort(), ['alice/1.jpg', 'alice/2.jpg']);
  const snap = q.snapshot().find(x => x.id === item.id);
  assert.deepStrictEqual([...snap._producedIds].sort(), ['alice/1.jpg', 'alice/2.jpg']);
  assert.strictEqual(snap._outputMap['alice/1.jpg'], '/out/alice/1.jpg');
  assert.ok(snap.outputFiles.includes('/out/alice/1.jpg'));
});

console.log('settings-secrets: ' + pass + ' PASS');
process.exit(process.exitCode || 0);   // queue 定时器会挂住进程，显式退出（同 test_sub_leak_batch1）
