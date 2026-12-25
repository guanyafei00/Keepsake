#!/usr/bin/env node
'use strict';
// V07-01 备份中心 W1 验收（先红后绿）：离线、临时目录、自测清理。
// 覆盖：① 备份→删副本→恢复一致（文件数+逐文件 sha256）② WAL 在线备份一致性
// ③ 篡改/截断校验定位 ④ 轮转 keepN 与最后一份保护 ⑤ 失败通知不静默
// ⑥ 路径穿越/绝对路径拒绝 ⑦ 默认排除凭据/AI Key ⑧ listBackups 倒序与坏包标记
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-backup-center-'));
let pass = 0, fail = 0;
const T = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS |', name); }
  catch (e) { fail++; console.log('FAIL |', name, '-', e.message); }
};

const sha256buf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha256file = (p) => sha256buf(fs.readFileSync(p));

// ---- 夹具：与真实 userData 布局一致的小型目录 ----
function buildFixture(base) {
  const userData = path.join(base, 'userData');
  const outDir = path.join(base, 'outDir');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const write = (rel, content) => {
    const p = path.join(userData, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return p;
  };
  const writeOut = (rel, content) => {
    const p = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return p;
  };

  // 设置：含敏感键（aiKey/密文代理/通知 token），备份必须剥离
  write('settings.json', JSON.stringify({
    outDir, ui: { theme: 'dark' }, notifyDone: true,
    aiKey: 'enc:v1:super-secret-key', proxy: 'enc:v1:cipher-proxy',
    notifyRemote: { enable: true, channel: 'webhook', token: 't-secret', webhookUrl: 'https://example.com/hook?token=z' },
  }, null, 2));
  write('subs.json', JSON.stringify([{ kind: 'bili', url: 'https://www.bilibili.com/1', name: '订阅一' }]));
  write('source-index.json', JSON.stringify({ 'bili/1': { url: 'https://www.bilibili.com/1', title: '条目一' } }));
  write('archive-manifest.json', JSON.stringify({ 'bili/1': { url: 'https://www.bilibili.com/1', files: [{ rp: '视频一.mp4' }] } }));
  write('tasks.json', JSON.stringify([{ id: 't1', status: 'done' }]));
  write('site-state.json', JSON.stringify({ bili: { cooled: true } }));
  write('weread-state.json', JSON.stringify({ mp: { name: '号A' } }));
  write('mpadmin-state.json', JSON.stringify({ count: 3 }));
  write('remote-rules.json', JSON.stringify({ rules: [] }));
  write('text-index.json', JSON.stringify({ docs: {}, index: {} }));

  // 凭据密文（默认排除）
  write('cookies.enc', Buffer.from('machine-bound-credential-bytes'));
  write('pixiv-auth.enc', Buffer.from('pixiv-cred-bytes'));

  // 缩略图（可选纳入）
  write('thumbnails/cover-1.jpg', Buffer.alloc(512, 7));

  // 媒体 + 转写（可选纳入）
  writeOut('siteA/up1/视频一 [BV1a1].mp4', Buffer.alloc(2048, 3));
  writeOut('siteA/up1/视频一 [BV1a1].srt', '1\n00:00:01,000 --> 00:00:04,000\n转写台词一。\n');
  writeOut('siteA/up2/文章一/article.md', '# 文章一\n正文语料。\n');

  return { userData, outDir };
}

// 递归收集目录下相对路径 → Buffer
function collectFiles(dir) {
  const map = new Map();
  if (!fs.existsSync(dir)) return map;
  const walk = (cur, relBase) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const rel = relBase ? relBase + '/' + ent.name : ent.name;
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(p, rel);
      else map.set(rel, fs.readFileSync(p));
    }
  };
  walk(dir, '');
  return map;
}

(async () => {
  let backupCenter;
  try {
    backupCenter = require('../app/lib/backup_center');
  } catch (e) {
    // 红阶段：模块尚未实现，全部用例失败并退出 1
    console.log('模块加载失败（红阶段预期）:', e.message);
    for (const name of ['T1 闭环备份恢复一致', 'T2 WAL 在线备份一致性', 'T3 篡改校验定位', 'T4 轮转保留与最后一份保护',
      'T5 失败通知不静默', 'T6 路径穿越拒绝', 'T7 默认排除凭据/Key', 'T8 listBackups 倒序与坏包标记']) {
      fail++; console.log('FAIL |', name, '- 模块不可用');
    }
    console.log(`\n---- 通过 ${pass}/${pass + fail} ----`);
    process.exit(1);
  }

  const { createBackup, verifyBackup, restoreBackup, listBackups, rotateBackups } = backupCenter;

  // T1：闭环备份 → 删副本 → 恢复一致
  await T('T1 闭环备份恢复一致（数量+逐文件 sha256）', async () => {
    const base = path.join(tmpRoot, 't1');
    const fx = buildFixture(base);
    const before = {
      userData: collectFiles(fx.userData),
      outDir: collectFiles(fx.outDir),
    };
    const destRoot = path.join(base, 'backups');
    const r = await createBackup({
      userDataDir: fx.userData, outDir: fx.outDir, destRoot,
      include: { media: true, transcripts: true, thumbnails: true }, keepN: 5,
    });
    assert.strictEqual(r.ok, true, '备份应成功: ' + (r.reason || ''));
    assert.ok(r.backupDir && fs.existsSync(r.backupDir), '备份目录存在');
    const v = verifyBackup(r.backupDir);
    assert.strictEqual(v.ok, true, '备份自检应通过: ' + JSON.stringify(v.errors));

    // 删除源副本（模拟安装目录/数据目录丢失）
    fs.rmSync(fx.userData, { recursive: true, force: true });
    fs.rmSync(fx.outDir, { recursive: true, force: true });

    const targetUserData = path.join(base, 'restored-userData');
    const targetOut = path.join(base, 'restored-outDir');
    const rr = await restoreBackup(r.backupDir, { targetUserDataDir: targetUserData, targetOutDir: targetOut });
    assert.strictEqual(rr.ok, true, '恢复应成功: ' + (rr.reason || ''));

    // 非排除文件与备份前逐字节一致（settings 已被剥离敏感键，单独核对）
    const restoredUd = collectFiles(targetUserData);
    const restoredOut = collectFiles(targetOut);
    const excludedCreds = ['cookies.enc', 'pixiv-auth.enc', 'gdl-pixiv.enc', 'cookies.txt', 'pixiv-auth.json', 'gdl-pixiv.json'];
    for (const [rel, buf] of before.userData) {
      if (rel === 'settings.json' || rel.startsWith('thumbnails/') || excludedCreds.includes(rel)) continue;
      assert.ok(restoredUd.has(rel), '恢复缺 userData 文件: ' + rel);
      assert.strictEqual(sha256buf(restoredUd.get(rel)), sha256buf(buf), 'userData 文件哈希不一致: ' + rel);
    }
    for (const [rel, buf] of before.outDir) {
      assert.ok(restoredOut.has(rel), '恢复缺 outDir 文件: ' + rel);
      assert.strictEqual(sha256buf(restoredOut.get(rel)), sha256buf(buf), 'outDir 文件哈希不一致: ' + rel);
    }
    // 缩略图恢复到 userData/thumbnails
    assert.ok(restoredUd.has('thumbnails/cover-1.jpg'), '缩略图未恢复');
    assert.strictEqual(sha256buf(restoredUd.get('thumbnails/cover-1.jpg')), sha256buf(before.userData.get('thumbnails/cover-1.jpg')));
    // 清单条目数与恢复条目数对齐
    assert.ok(rr.restored.files >= before.userData.size + before.outDir.size - 2, '恢复文件数偏少');
  });

  // T2：WAL 打开态在线备份，恢复后含已提交数据且完整性通过
  await T('T2 WAL 在线备份一致性（含已提交数据 + integrity_check）', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const base = path.join(tmpRoot, 't2');
    const fx = buildFixture(base);
    const dbPath = path.join(fx.userData, 'tasks.db');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE t(x INTEGER)');
    db.prepare('INSERT INTO t VALUES (?)').run(1);
    // 另一连接提交第二行（模拟应用运行中写入）
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('INSERT INTO t VALUES (?)').run(2);
    db2.close();

    const destRoot = path.join(base, 'backups');
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, keepN: 5 });
    assert.strictEqual(r.ok, true, '备份应成功: ' + (r.reason || ''));

    db.close();

    const target = path.join(base, 'restored');
    const rr = await restoreBackup(r.backupDir, { targetUserDataDir: target });
    assert.strictEqual(rr.ok, true, '恢复应成功: ' + (rr.reason || ''));
    const restoredDb = new DatabaseSync(path.join(target, 'tasks.db'), { readOnly: true });
    const cnt = restoredDb.prepare('SELECT count(*) c FROM t').get().c;
    assert.strictEqual(cnt, 2, '恢复 DB 应含 2 条已提交记录');
    const integ = restoredDb.prepare('PRAGMA integrity_check').get().integrity_check;
    assert.strictEqual(String(integ).toLowerCase(), 'ok', '完整性检查应 ok: ' + integ);
    restoredDb.close();
  });

  // T3：篡改/截断备份文件 → verifyBackup 报错并定位
  await T('T3 篡改备份文件校验定位（hash/size 错误）', async () => {
    const base = path.join(tmpRoot, 't3');
    const fx = buildFixture(base);
    const destRoot = path.join(base, 'backups');
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, keepN: 5 });
    assert.strictEqual(r.ok, true, '备份应成功: ' + (r.reason || ''));

    // 挑 subs.json 截断并追加垃圾字节
    const target = path.join(r.backupDir, 'files', 'subs.json');
    const orig = fs.readFileSync(target);
    fs.writeFileSync(target, orig.slice(0, Math.floor(orig.length / 2)));
    const v = verifyBackup(r.backupDir);
    assert.strictEqual(v.ok, false, '篡改后校验应失败');
    assert.ok(v.errors.some(e => e.path.includes('subs.json')), '错误应定位到 subs.json: ' + JSON.stringify(v.errors));

    // 另一份：追加篡改字节
    const base2 = path.join(tmpRoot, 't3b');
    const fx2 = buildFixture(base2);
    const r2 = await createBackup({ userDataDir: fx2.userData, outDir: fx2.outDir, destRoot: path.join(base2, 'backups'), keepN: 5 });
    const t2 = path.join(r2.backupDir, 'files', 'archive-manifest.json');
    fs.appendFileSync(t2, '{"tampered":true}');
    const v2 = verifyBackup(r2.backupDir);
    assert.strictEqual(v2.ok, false);
    assert.ok(v2.errors.some(e => e.path.includes('archive-manifest.json')));
  });

  // T4：轮转 keepN=2 连做 3 次保留最新 2 份；最后一份不删
  await T('T4 轮转保留最新 N 份 + 最后一份硬保护', async () => {
    const base = path.join(tmpRoot, 't4');
    const fx = buildFixture(base);
    const destRoot = path.join(base, 'backups');
    for (let i = 0; i < 3; i++) {
      const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, keepN: 2 });
      assert.strictEqual(r.ok, true, '第 ' + (i + 1) + ' 次备份应成功');
      await new Promise(res => setTimeout(res, 15));   // 保证时间戳可分序
    }
    const list = listBackups(destRoot);
    assert.strictEqual(list.length, 2, 'keepN=2 应保留 2 份，实际 ' + list.length);
    // 时间倒序
    assert.ok(list[0].createdAt >= list[1].createdAt, '应按 createdAt 倒序');

    // 最后一份保护：单独轮转，keepN=5 也不得删除唯一有效备份
    const only = path.join(base, 'one');
    const fxOnly = buildFixture(only);
    const destOnly = path.join(only, 'backups');
    const r0 = await createBackup({ userDataDir: fxOnly.userData, outDir: fxOnly.outDir, destRoot: destOnly, keepN: 5 });
    assert.strictEqual(r0.ok, true);
    const rot = rotateBackups(destOnly, { keepN: 5 });
    assert.strictEqual(rot.ok, true);
    assert.strictEqual(rot.kept.length, 1, '最后一份有效备份必须保留');
    assert.strictEqual(rot.removed.length, 0);
  });

  // T5：源缺失 / 目标不可写 → 失败 + onNotify error（不静默）
  await T('T5 备份失败返回 ok:false 且触发 error 通知', async () => {
    const base = path.join(tmpRoot, 't5');
    const events = [];
    const onNotify = (ev) => events.push(ev);

    // 源目录缺失
    const r1 = await createBackup({
      userDataDir: path.join(base, 'no-such-userData'), destRoot: path.join(base, 'bk1'), onNotify,
    });
    assert.strictEqual(r1.ok, false, '源缺失应失败');
    assert.ok(events.some(e => e.level === 'error' && /backup:failed/.test(e.event)), '应收到 error 失败通知');

    // 目标父路径是普通文件 → 不可写
    const fx = buildFixture(path.join(base, 'fx'));
    const blocker = path.join(base, 'blocker-file');
    fs.writeFileSync(blocker, 'x');
    const events2 = [];
    const r2 = await createBackup({
      userDataDir: fx.userData, outDir: fx.outDir, destRoot: path.join(blocker, 'backups'),
      onNotify: (ev) => events2.push(ev),
    });
    assert.strictEqual(r2.ok, false, '目标不可写应失败');
    assert.ok(events2.some(e => e.level === 'error'), '不可写场景应收到 error 通知');
  });

  // T6：恶意 manifest（../ 穿越 / 绝对路径 / UNC）拒绝恢复，不写目标
  await T('T6 路径穿越与绝对路径条目拒绝恢复', async () => {
    const base = path.join(tmpRoot, 't6');
    const fx = buildFixture(base);
    const destRoot = path.join(base, 'backups');
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, keepN: 5 });
    assert.strictEqual(r.ok, true);

    const manifestPath = path.join(r.backupDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    manifest.files.push(
      { path: '../evil-traverse.txt', bytes: 1, sha256: '0'.repeat(64), mtime: 0 },
      { path: 'C:/Windows/evil-abs.txt', bytes: 1, sha256: '0'.repeat(64), mtime: 0 },
      { path: '\\\\srv\\share\\evil.txt', bytes: 1, sha256: '0'.repeat(64), mtime: 0 },
    );
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const target = path.join(base, 'restored');
    const rr = await restoreBackup(r.backupDir, { targetUserDataDir: target });
    assert.strictEqual(rr.ok, false, '含穿越条目应拒绝恢复');
    assert.ok(!fs.existsSync(target) || collectFiles(target).size === 0, '目标目录不应被写入');
  });

  // T7：默认排除凭据/AI Key，manifest.excluded 有记录
  await T('T7 默认排除 cookies.enc / aiKey，excluded 可审计', async () => {
    const base = path.join(tmpRoot, 't7');
    const fx = buildFixture(base);
    const destRoot = path.join(base, 'backups');
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, keepN: 5 });
    assert.strictEqual(r.ok, true);

    const allFiles = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else allFiles.push(p); } };
    walk(r.backupDir);
    assert.ok(!allFiles.some(p => p.endsWith('cookies.enc') || p.endsWith('pixiv-auth.enc')), '凭据密文不得进备份');

    const manifest = r.manifest;
    const excl = JSON.stringify(manifest.excluded);
    assert.ok(/cookies\.enc/.test(excl), 'excluded 应记录 cookies.enc');
    assert.ok(/aiKey/.test(excl), 'excluded 应记录 settings.aiKey');

    const backedSettings = JSON.parse(fs.readFileSync(path.join(r.backupDir, 'files', 'settings.json'), 'utf-8'));
    assert.ok(!('aiKey' in backedSettings), '备份 settings 不得含 aiKey');
    assert.ok(!('token' in (backedSettings.notifyRemote || {})), '通知 token 不得进备份');
    assert.ok(!('webhookUrl' in (backedSettings.notifyRemote || {})), 'webhookUrl 不得进备份');
    assert.ok(backedSettings.ui && backedSettings.ui.theme === 'dark', '非敏感设置应保留');
  });

  // T8：listBackups 倒序 + 坏包标记 manifestOk:false
  await T('T8 listBackups 倒序、坏包标记不抛异常', async () => {
    const base = path.join(tmpRoot, 't8');
    const fx = buildFixture(base);
    const destRoot = path.join(base, 'backups');
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, keepN: 5 });
    assert.strictEqual(r.ok, true);
    const list = listBackups(destRoot);
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].manifestOk, true);

    // 再造一个 manifest 损坏的备份目录
    const badDir = path.join(destRoot, 'backup-bad-000000');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, 'manifest.json'), '{not json');
    const list2 = listBackups(destRoot);
    assert.strictEqual(list2.length, 2);
    const bad = list2.find(x => x.dir === badDir);
    assert.ok(bad && bad.manifestOk === false, '坏包应标 manifestOk:false');
  });

  console.log(`\n---- 通过 ${pass}/${pass + fail} ----`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
