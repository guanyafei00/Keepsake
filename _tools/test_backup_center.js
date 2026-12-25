#!/usr/bin/env node
'use strict';
// V07-01 备份中心 W1 验收（先红后绿）：离线、临时目录、测试结束自清理。
// 覆盖：① 备份→删副本→恢复一致（文件数+逐文件 sha256）② WAL 在线备份一致性
// ③ 篡改/截断校验定位（含 reason 类型）④ 轮转 keepN 与最后一份保护 ⑤ 失败通知不静默
// ⑥ 路径穿越/绝对路径拒绝 ⑦ 默认排除凭据/AI Key（含明文凭据形态与代理脱敏）⑧ listBackups 倒序与坏包标记
// ⑨ 目标目录与源目录重叠拒绝 ⑩ outDir 扫描复用凭据/排除口径 ⑪ 恢复目标与备份包重叠拒绝
// ⑫ overwrite:false 前置拒绝且无暂存残留 ⑬ 坏包轮转报告与 opt-in 清理 ⑭ 归档目录存量建回滚点
// ⑮ verify 复检 DB 完整性 + dbs/files 交叉一致 ⑯ 0 字节源库判损坏 ⑰ settings 非对象原样备份+告警
// ⑱ BOM settings 可解析 + 无 scheme/query 代理凭据剥离 ⑲ 回滚点同秒不撞名 + label 控制字符清洗
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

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

  // 凭据密文/明文（默认排除）
  write('cookies.enc', Buffer.from('machine-bound-credential-bytes'));
  write('pixiv-auth.enc', Buffer.from('pixiv-cred-bytes'));
  write('gdl-pixiv.enc', Buffer.from('gdl-pixiv-cred-bytes'));
  write('cookies.txt', '# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tTRUE\t0\tsess\tabc\n');
  write('pixiv-auth.json', JSON.stringify({ token: 'plain-pixiv-token' }));
  write('gdl-pixiv.json', JSON.stringify({ cookie: 'plain-gdl-cookie' }));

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
    // 清单条目数与恢复条目数对齐：恢复数 == 备份清单 totals.files == 源文件数 − 被排除的凭据数
    assert.strictEqual(rr.restored.files, r.manifest.totals.files, '恢复文件数应等于备份清单 totals.files');
    assert.strictEqual(rr.restored.files, before.userData.size - excludedCreds.length + before.outDir.size, '恢复文件数应等于源文件数减去排除的凭据数');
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
    assert.ok(v.errors.some(e => e.path.includes('subs.json') && /^size-mismatch/.test(e.reason)), '截断应报 size-mismatch: ' + JSON.stringify(v.errors));

    // 另一份：等长改写（不改字节数）→ 应报 hash-mismatch
    const base2 = path.join(tmpRoot, 't3b');
    const fx2 = buildFixture(base2);
    const r2 = await createBackup({ userDataDir: fx2.userData, outDir: fx2.outDir, destRoot: path.join(base2, 'backups'), keepN: 5 });
    const t2 = path.join(r2.backupDir, 'files', 'archive-manifest.json');
    const buf2 = Buffer.from(fs.readFileSync(t2));
    const idx = buf2.indexOf(Buffer.from('bili/1'));
    assert.ok(idx >= 0, '测试数据应含 bili/1 字样');
    buf2[idx] = 'z'.charCodeAt(0); // 等长篡改：bili -> zili
    fs.writeFileSync(t2, buf2);
    const v2 = verifyBackup(r2.backupDir);
    assert.strictEqual(v2.ok, false);
    assert.ok(v2.errors.some(e => e.path.includes('archive-manifest.json') && e.reason === 'hash-mismatch'), '等长篡改应报 hash-mismatch: ' + JSON.stringify(v2.errors));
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
    assert.ok(!allFiles.some(p => /(cookies\.enc|pixiv-auth\.enc|gdl-pixiv\.enc|cookies\.txt|pixiv-auth\.json|gdl-pixiv\.json)$/.test(p)), '凭据密文/明文均不得进备份');

    const manifest = r.manifest;
    const excl = JSON.stringify(manifest.excluded);
    assert.ok(/cookies\.enc/.test(excl), 'excluded 应记录 cookies.enc');
    assert.ok(/cookies\.txt/.test(excl), 'excluded 应记录明文 cookies.txt');
    assert.ok(/aiKey/.test(excl), 'excluded 应记录 settings.aiKey');
    assert.ok(/proxy/.test(excl), 'excluded 应记录 settings.proxy（密文代理被剥离）');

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

  // T9：备份目标与源目录重叠 → 拒绝（防自包含递归把历史备份卷进新备份）
  await T('T9 目标目录与 userData/outDir 重叠时拒绝备份', async () => {
    const base = path.join(tmpRoot, 't9');
    const fx = buildFixture(base);
    const r1 = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot: fx.outDir, include: { media: true } });
    assert.strictEqual(r1.ok, false, 'destRoot == outDir 应拒绝');
    const r2 = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot: path.join(fx.outDir, 'backups'), include: { media: true } });
    assert.strictEqual(r2.ok, false, 'destRoot 位于 outDir 内应拒绝');
    const r3 = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot: path.join(fx.userData, 'backups') });
    assert.strictEqual(r3.ok, false, 'destRoot 位于 userData 内应拒绝');
    const r4 = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot: base });
    assert.strictEqual(r4.ok, false, 'destRoot 为源目录祖先应拒绝');
    assert.ok(!fs.existsSync(path.join(fx.outDir, 'backups')), '被拒绝时不得创建备份目录');
  });

  // T10：outDir 扫描复用凭据/排除目录/运行态/备份目录口径
  await T('T10 outDir 内的凭据文件、excluded 目录、运行态文件不进备份', async () => {
    const base = path.join(tmpRoot, 't10');
    const userData = path.join(base, 'userData');
    fs.mkdirSync(path.join(userData, 'siteA', 'up1'), { recursive: true });
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ outDir: userData, ok: 1 }));
    fs.writeFileSync(path.join(userData, 'cookies.txt'), 'plain-cookie-secret');
    fs.writeFileSync(path.join(userData, 'note.txt'), '普通转写文本');
    fs.writeFileSync(path.join(userData, 'photo.jpg'), Buffer.alloc(64, 1));
    fs.mkdirSync(path.join(userData, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(userData, 'logs', 'keepsake.log'), 'log');
    fs.mkdirSync(path.join(userData, 'engines'), { recursive: true });
    fs.writeFileSync(path.join(userData, 'engines', 'ffmpeg.txt'), 'bin');
    fs.writeFileSync(path.join(userData, 'settings.json.tmp-6224-abcdef'), '{}');
    const r = await createBackup({
      userDataDir: userData, outDir: userData, destRoot: path.join(base, 'backups'),
      include: { media: true, transcripts: true, thumbnails: true },
    });
    assert.strictEqual(r.ok, true, '备份应成功: ' + (r.reason || ''));
    const paths = r.manifest.files.map(f => f.path);
    assert.ok(!paths.some(p => /cookies\.txt$/.test(p)), 'cookies.txt 不得进备份（即便扩展名是 .txt）: ' + paths.filter(p => /cookies/.test(p)).join(','));
    assert.ok(!paths.some(p => /\.tmp-/.test(p)), '运行态临时文件不得进备份');
    assert.ok(!paths.some(p => /^media\/engines\//.test(p) || /^transcripts\/logs\//.test(p)), 'excluded 目录不得被 outDir 扫描纳入');
    assert.ok(paths.some(p => /note\.txt$/.test(p)), '普通转写文本应纳入');
    assert.ok(paths.some(p => /photo\.jpg$/.test(p)), '媒体应纳入');
    assert.ok(/cookies\.txt/.test(JSON.stringify(r.manifest.excluded)), 'excluded 应记录 cookies.txt');
  });

  // T11：恢复目标与备份包重叠 → 拒绝，且备份包不被破坏
  await T('T11 恢复目标等于/位于备份包内时拒绝，备份包保持完好', async () => {
    const base = path.join(tmpRoot, 't11');
    const fx = buildFixture(base);
    const destRoot = path.join(base, 'backups');
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, keepN: 5 });
    assert.strictEqual(r.ok, true);

    const keepBefore = fs.readFileSync(path.join(r.backupDir, 'manifest.json'));
    const rr1 = await restoreBackup(r.backupDir, { targetUserDataDir: r.backupDir });
    assert.strictEqual(rr1.ok, false, '目标=备份包自身应拒绝');
    const rr2 = await restoreBackup(r.backupDir, { targetUserDataDir: path.join(r.backupDir, 'nested') });
    assert.strictEqual(rr2.ok, false, '目标位于备份包内应拒绝');
    const rr3 = await restoreBackup(r.backupDir, { targetUserDataDir: path.join(base, 'ok-target'), targetOutDir: path.join(r.backupDir, 'out') });
    assert.strictEqual(rr3.ok, false, '归档目标位于备份包内应拒绝');
    const rr4 = await restoreBackup(r.backupDir, { targetUserDataDir: destRoot });
    assert.strictEqual(rr4.ok, false, '目标为备份包祖先（含备份包）应拒绝');
    assert.ok(keepBefore.equals(fs.readFileSync(path.join(r.backupDir, 'manifest.json'))), '备份包 manifest 不应被改动');
    assert.strictEqual(verifyBackup(r.backupDir).ok, true, '备份包应仍可校验');
    assert.ok(!fs.existsSync(path.join(r.backupDir, 'nested')), '备份包内不应出现恢复内容');
  });

  // T12：overwrite:false 非空目标前置拒绝、无暂存残留；坏 manifest 包恢复中止不写目标
  await T('T12 overwrite:false 拒绝时零残留；坏 manifest 不写目标', async () => {
    const base = path.join(tmpRoot, 't12');
    const fx = buildFixture(base);
    const destRoot = path.join(base, 'backups');
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, keepN: 5 });
    assert.strictEqual(r.ok, true);

    const target = path.join(base, 'nonempty');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'original.txt'), 'keep-me');
    const rr = await restoreBackup(r.backupDir, { targetUserDataDir: target, overwrite: false });
    assert.strictEqual(rr.ok, false, '非空目标 + overwrite:false 应拒绝');
    const parentEntries = fs.readdirSync(base).filter(n => n.startsWith('.restore-'));
    assert.deepStrictEqual(parentEntries, [], '拒绝后不得残留暂存目录: ' + parentEntries.join(','));
    assert.deepStrictEqual(fs.readdirSync(target), ['original.txt'], '目标目录不得被改动');

    // 坏 manifest：改坏一份副本，恢复应中止且不写目标
    const badCopy = path.join(base, 'bad-backup');
    fs.cpSync(r.backupDir, badCopy, { recursive: true });
    fs.writeFileSync(path.join(badCopy, 'manifest.json'), '{broken-json');
    const target2 = path.join(base, 'target2');
    const rr2 = await restoreBackup(badCopy, { targetUserDataDir: target2 });
    assert.strictEqual(rr2.ok, false, '坏 manifest 应中止恢复');
    assert.ok(!fs.existsSync(target2), '坏包恢复不得创建目标目录');
  });

  // T13：坏包轮转：默认保留并报告，opt-in pruneBroken 才清理；有效备份轮转不受影响
  await T('T13 坏 manifest 包默认保留并报告占用，pruneBroken:true 才清理', async () => {
    const base = path.join(tmpRoot, 't13');
    const fx = buildFixture(base);
    const destRoot = path.join(base, 'backups');
    for (let i = 0; i < 3; i++) {
      const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, keepN: 5 });
      assert.strictEqual(r.ok, true);
      await new Promise(res => setTimeout(res, 15));
    }
    const bad1 = path.join(destRoot, 'backup-bad1-000000');
    const bad2 = path.join(destRoot, 'backup-bad2-000000');
    fs.mkdirSync(bad1, { recursive: true });
    fs.writeFileSync(path.join(bad1, 'manifest.json'), '{broken');
    fs.writeFileSync(path.join(bad1, 'junk.bin'), Buffer.alloc(300, 1));
    fs.mkdirSync(bad2, { recursive: true });
    fs.writeFileSync(path.join(bad2, 'junk.bin'), Buffer.alloc(100, 2));

    const rot = rotateBackups(destRoot, { keepN: 2 });
    assert.strictEqual(rot.ok, true);
    assert.strictEqual(rot.kept.length, 2, '应保留 2 份有效备份');
    assert.strictEqual(rot.removed.length, 1, '应删除 1 份最旧有效备份');
    assert.strictEqual(rot.broken.length, 2, '应报告 2 个坏包');
    assert.ok(rot.broken.every(b => typeof b.bytes === 'number' && b.bytes > 0), '坏包应带占用字节数');
    assert.ok(fs.existsSync(bad1) && fs.existsSync(bad2), '默认不得自动删除坏包');

    const rot2 = rotateBackups(destRoot, { keepN: 2, pruneBroken: true });
    assert.strictEqual(rot2.prunedBroken.length, 2, 'pruneBroken:true 应清理 2 个坏包');
    assert.ok(!fs.existsSync(bad1) && !fs.existsSync(bad2), '坏包应已被清理');
    assert.strictEqual(listBackups(destRoot).filter(x => x.manifestOk).length, 2, '有效备份仍为 2 份');
  });

  // T14：targetOutDir 已有存量文件 → 建回滚点，恢复后归档目录与备份一致无残留
  await T('T14 归档目录存量文件建回滚点、恢复后无旧文件残留', async () => {
    const base = path.join(tmpRoot, 't14');
    const fx = buildFixture(base);
    const destRoot = path.join(base, 'backups');
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, include: { media: true, transcripts: true }, keepN: 5 });
    assert.strictEqual(r.ok, true, '备份应成功: ' + (r.reason || ''));

    const targetUd = path.join(base, 'restored-ud');
    const targetOut = path.join(base, 'restored-out');
    fs.mkdirSync(targetOut, { recursive: true });
    fs.writeFileSync(path.join(targetOut, 'stale-old.mp4'), 'old');

    const rr = await restoreBackup(r.backupDir, { targetUserDataDir: targetUd, targetOutDir: targetOut });
    assert.strictEqual(rr.ok, true, '恢复应成功: ' + (rr.reason || ''));
    assert.ok(!fs.existsSync(path.join(targetOut, 'stale-old.mp4')), '恢复后归档目录不得残留旧文件');
    assert.ok(rr.rollback && rr.rollback.outDir && fs.existsSync(path.join(rr.rollback.outDir, 'stale-old.mp4')), '存量归档目录应完整保留在回滚点');
    assert.ok(rr.warnings.some(w => /归档目录/.test(w)), 'warnings 应提示归档目录回滚点');
  });

  // T15：verifyBackup 复检 DB 完整性 + dbs/files 交叉一致
  await T('T15 verify 复检 DB 完整性（db-integrity-failed）与 dbs/files 交叉一致（db-mismatch）', async () => {
    const { DatabaseSync } = require('node:sqlite');
    const base = path.join(tmpRoot, 't15');
    const fx = buildFixture(base);
    // buildFixture 默认无 DB，这里造一个真实 SQLite 库（WAL）
    const db = new DatabaseSync(path.join(fx.userData, 'tasks.db'));
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t(x INTEGER)');
    db.prepare('INSERT INTO t VALUES (?)').run(1);
    db.prepare('INSERT INTO t VALUES (?)').run(2);
    db.close();
    const destRoot = path.join(base, 'backups');
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, keepN: 5 });
    assert.strictEqual(r.ok, true, '备份应成功: ' + (r.reason || ''));
    const manifestPath = path.join(r.backupDir, 'manifest.json');
    assert.ok(r.manifest.dbs.length >= 1, '应快照到至少一个 DB');
    assert.strictEqual(verifyBackup(r.backupDir).ok, true, '未篡改时应通过');

    // (a) 交叉不一致：只改 dbs[].sha256
    const m0 = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    m0.dbs[0].sha256 = 'f'.repeat(64);
    fs.writeFileSync(manifestPath, JSON.stringify(m0, null, 2));
    const v1 = verifyBackup(r.backupDir);
    assert.strictEqual(v1.ok, false);
    assert.ok(v1.errors.some(e => e.reason === 'db-mismatch'), '应报 db-mismatch: ' + JSON.stringify(v1.errors));

    // (b) 完整性失败：把 DB 快照内容改成垃圾并同步 manifest 的哈希与字节数（模拟"哈希自洽但库已坏"）
    const dbEntry = m0.dbs[0].path;
    const dbAbs = path.join(r.backupDir, dbEntry);
    const garbage = Buffer.alloc(fs.statSync(dbAbs).size, 0x5a);
    fs.writeFileSync(dbAbs, garbage);
    const m1 = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    const h = sha256buf(garbage);
    for (const f of m1.files) if (f.path === dbEntry) { f.sha256 = h; f.bytes = garbage.length; }
    m1.dbs[0].sha256 = h; m1.dbs[0].bytes = garbage.length;
    fs.writeFileSync(manifestPath, JSON.stringify(m1, null, 2));
    const v2 = verifyBackup(r.backupDir);
    assert.strictEqual(v2.ok, false, 'DB 损坏应被 verify 发现');
    assert.ok(v2.errors.some(e => e.path === dbEntry && /^db-integrity-failed/.test(e.reason)), '应报 db-integrity-failed: ' + JSON.stringify(v2.errors));
  });

  // T16：0 字节源库 → 备份失败 + 通知 + 清理半成品
  await T('T16 0 字节源 DB 判损坏：备份失败、通知、无半成品', async () => {
    const base = path.join(tmpRoot, 't16');
    const fx = buildFixture(base);
    fs.writeFileSync(path.join(fx.userData, 'tasks.db'), Buffer.alloc(0));
    const destRoot = path.join(base, 'backups');
    const events = [];
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot, onNotify: (ev) => events.push(ev) });
    assert.strictEqual(r.ok, false, '0 字节 DB 应使备份失败');
    assert.ok(/损坏|为空|文件头/.test(r.reason || ''), '失败原因应指向损坏: ' + r.reason);
    assert.ok(events.some(e => e.level === 'error' && e.event === 'backup:failed'), '应触发 error 通知');
    const leftovers = fs.existsSync(destRoot) ? fs.readdirSync(destRoot).filter(n => n.startsWith('backup-')) : [];
    assert.deepStrictEqual(leftovers, [], '失败的备份不得残留 backup-* 目录');
  });

  // T17：settings 非对象 → 原样备份 + 告警（不静默清空）
  await T('T17 settings.json 非对象形态：原样备份并告警', async () => {
    const base = path.join(tmpRoot, 't17');
    const fx = buildFixture(base);
    const rawText = JSON.stringify([1, 2, 3]);
    fs.writeFileSync(path.join(fx.userData, 'settings.json'), rawText);
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot: path.join(base, 'backups') });
    assert.strictEqual(r.ok, true, '备份应成功: ' + (r.reason || ''));
    assert.ok(r.warnings.some(w => /settings\.json/.test(w)), '应有 settings 形态告警: ' + JSON.stringify(r.warnings));
    assert.strictEqual(fs.readFileSync(path.join(r.backupDir, 'files', 'settings.json'), 'utf-8'), rawText, '非对象 settings 应原样备份而非清空成 {}');
  });

  // T18：BOM settings 可解析；无 scheme / query 形态代理凭据被剥离；无凭据代理保留
  await T('T18 BOM settings 可解析；代理凭据（无 scheme/query）剥离、无凭据保留', async () => {
    const { sanitizeSettings } = backupCenter;
    const s = sanitizeSettings({ proxy: 'user:pass@1.2.3.4:8080', outDir: 'D:/x' });
    assert.ok(!('proxy' in s.clean), '无 scheme 的 user:pass@host 应剥离');
    const s2 = sanitizeSettings({ proxy: 'http://user:pass@127.0.0.1:7890' });
    assert.ok(!('proxy' in s2.clean), '带 scheme 凭据代理应剥离');
    const s3 = sanitizeSettings({ proxy: 'http://127.0.0.1:7890?token=abc' });
    assert.ok(!('proxy' in s3.clean), '含敏感 query 参数的代理应剥离');
    const s4 = sanitizeSettings({ proxy: 'http://127.0.0.1:7890' });
    assert.strictEqual(s4.clean.proxy, 'http://127.0.0.1:7890', '无凭据代理应保留');
    const s5 = sanitizeSettings({ proxy: { host: 'x', pass: 'y' } });
    assert.ok(!('proxy' in s5.clean), '非字符串形态代理应保守剥离');

    const base = path.join(tmpRoot, 't18');
    const fx = buildFixture(base);
    fs.writeFileSync(path.join(fx.userData, 'settings.json'), '\uFEFF' + JSON.stringify({ outDir: fx.outDir, ui: { theme: 'light' } }));
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot: path.join(base, 'backups') });
    assert.strictEqual(r.ok, true, '带 BOM 的 settings.json 应可备份: ' + (r.reason || ''));
    const backed = JSON.parse(fs.readFileSync(path.join(r.backupDir, 'files', 'settings.json'), 'utf-8'));
    assert.strictEqual(backed.ui.theme, 'light', 'BOM settings 内容应保留');
  });

  // T19：回滚点同秒不撞名；label 控制字符清洗；appVersion 取 package.json
  await T('T19 回滚点同名防撞 + label 控制字符清洗 + appVersion 读包版本', async () => {
    const base = path.join(tmpRoot, 't19');
    const fx = buildFixture(base);
    const destRoot = path.join(base, 'backups');
    const r = await createBackup({
      userDataDir: fx.userData, outDir: fx.outDir, destRoot,
      label: 'line1\nline2\t制表\u0000NUL' + 'x'.repeat(300),
    });
    assert.strictEqual(r.ok, true, '备份应成功: ' + (r.reason || ''));
    assert.ok(!/[\u0000-\u001f\u007f]/.test(r.manifest.label), 'label 不得含控制字符: ' + JSON.stringify(r.manifest.label));
    assert.ok(r.manifest.label.length <= 200, 'label 应截断到 200');
    const pkgVer = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'package.json'), 'utf-8')).version;
    assert.strictEqual(r.manifest.appVersion, pkgVer, 'appVersion 应取 app/package.json 版本');

    // 同一目标连续两次恢复（v1 → v2），应产出 2 个互不覆盖的回滚点
    const target = path.join(base, 'rollback-target');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'v1.txt'), 'v1');
    const rr1 = await restoreBackup(r.backupDir, { targetUserDataDir: target });
    assert.strictEqual(rr1.ok, true, '第一次恢复应成功: ' + (rr1.reason || ''));
    fs.writeFileSync(path.join(target, 'v2.txt'), 'v2');
    const rr2 = await restoreBackup(r.backupDir, { targetUserDataDir: target });
    assert.strictEqual(rr2.ok, true, '第二次恢复应成功: ' + (rr2.reason || ''));
    assert.ok(rr1.rollback.userDataDir && rr2.rollback.userDataDir, '两次都应建回滚点');
    assert.notStrictEqual(rr1.rollback.userDataDir, rr2.rollback.userDataDir, '两次回滚点目录不得同名');
    assert.ok(fs.existsSync(path.join(rr1.rollback.userDataDir, 'v1.txt')), '首份回滚点应保留 v1.txt');
    assert.ok(fs.existsSync(path.join(rr2.rollback.userDataDir, 'v2.txt')), '第二份回滚点应保留 v2.txt');
  });

  // T20：createBackup onProgress——阶段单调、首条 prepare、末条 done 且 current=total、节流、回调抛错不阻断
  await T('T20 createBackup onProgress 阶段单调 + 节流 + done 收尾 + 回调抛错不阻断', async () => {
    const base = path.join(tmpRoot, 't20');
    const fx = buildFixture(base);
    const evs = [];
    const r = await createBackup({
      userDataDir: fx.userData, outDir: fx.outDir, destRoot: path.join(base, 'backups'),
      include: { media: true, transcripts: true, thumbnails: true },
      onProgress: (p) => evs.push(p),
    });
    assert.strictEqual(r.ok, true, '带 onProgress 的备份应成功: ' + (r.reason || ''));
    assert.ok(evs.length >= 4, '应有多条进度事件: ' + evs.length);
    assert.ok(evs.length < 60, '进度事件应被节流，不得逐文件上报: ' + evs.length);
    assert.strictEqual(evs[0].phase, 'prepare', '首条应为 prepare: ' + JSON.stringify(evs[0]));
    const order = ['prepare', 'copy', 'db', 'verify', 'rotate', 'done'];
    let last = -1;
    for (const p of evs) {
      const idx = order.indexOf(p.phase);
      assert.ok(idx >= last, '阶段应单调不回退: ' + p.phase + ' after ' + order[last]);
      last = idx;
      assert.strictEqual(typeof p.current, 'number');
      assert.strictEqual(typeof p.total, 'number');
      assert.strictEqual(typeof p.path, 'string');
      assert.ok(!/[A-Za-z]:[\\/]/.test(p.path) && !p.path.startsWith('/'), 'path 应为相对路径或空: ' + p.path);
    }
    const done = evs[evs.length - 1];
    assert.strictEqual(done.phase, 'done', '末条应为 done');
    assert.strictEqual(done.current, done.total, 'done 时 current 应等于 total');
    assert.ok(done.total > 0, 'done 的 total 应大于 0');
    assert.strictEqual(done.path, '', 'done 的 path 应为空');
    // 回调抛错：任务仍须成功
    const base2 = path.join(tmpRoot, 't20b');
    const fx2 = buildFixture(base2);
    let called = 0;
    const r2 = await createBackup({
      userDataDir: fx2.userData, outDir: fx2.outDir, destRoot: path.join(base2, 'backups'),
      onProgress: () => { called++; throw new Error('boom'); },
    });
    assert.strictEqual(r2.ok, true, 'onProgress 抛错不应影响备份成功: ' + (r2.reason || ''));
    assert.ok(called >= 1, '抛错的回调也应被调用过');
  });

  // T21：restoreBackup onProgress——verify 起、done 收尾；isSameOrInside 已导出
  await T('T21 restoreBackup onProgress + isSameOrInside 导出', async () => {
    const base = path.join(tmpRoot, 't21');
    const fx = buildFixture(base);
    const r = await createBackup({ userDataDir: fx.userData, outDir: fx.outDir, destRoot: path.join(base, 'backups') });
    assert.strictEqual(r.ok, true, 'prep 备份: ' + (r.reason || ''));
    const evs = [];
    const target = path.join(base, 'restored');
    const rr = await restoreBackup(r.backupDir, { targetUserDataDir: target, onProgress: (p) => evs.push(p) });
    assert.strictEqual(rr.ok, true, '带 onProgress 的恢复应成功: ' + (rr.reason || ''));
    assert.ok(evs.length >= 3, '恢复应有多条进度事件: ' + evs.length);
    assert.strictEqual(evs[0].phase, 'verify', '恢复首条应为 verify: ' + JSON.stringify(evs[0]));
    const order = ['verify', 'stage', 'rollback', 'switch', 'recheck', 'done'];
    let last = -1;
    for (const p of evs) {
      const idx = order.indexOf(p.phase);
      assert.ok(idx >= last, '恢复阶段应单调: ' + p.phase);
      last = idx;
    }
    const done = evs[evs.length - 1];
    assert.strictEqual(done.phase, 'done');
    assert.strictEqual(done.current, done.total);
    assert.ok(done.total >= 1);
    // 回调抛错不阻断恢复
    const target2 = path.join(base, 'restored2');
    const rr2 = await restoreBackup(r.backupDir, { targetUserDataDir: target2, onProgress: () => { throw new Error('x'); } });
    assert.strictEqual(rr2.ok, true, 'onProgress 抛错不应影响恢复成功: ' + (rr2.reason || ''));
    // 辅助导出
    assert.strictEqual(typeof backupCenter.isSameOrInside, 'function', '应导出 isSameOrInside');
    assert.strictEqual(backupCenter.isSameOrInside('/a/b', '/a/b'), true);
    assert.strictEqual(backupCenter.isSameOrInside('/a/b/c', '/a/b'), true);
    assert.strictEqual(backupCenter.isSameOrInside('/a/b', '/a/b/c'), false);
    assert.strictEqual(backupCenter.isSameOrInside('/a/bc', '/a/b'), false);
  });

  // 清理临时目录
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* 清理失败可忽略 */ }
  console.log(`\n---- 通过 ${pass}/${pass + fail} ----`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e2) {} process.exit(1); });
