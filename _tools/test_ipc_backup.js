#!/usr/bin/env node
'use strict';
// V07-01 W2 验收（先红后绿）：ipc_backup 六通道 + 备份设置键 + 恢复授权闸 + 进度事件 + 失败通知（B-05）。
// 离线、纯临时目录、测试结束自清理。不依赖 Electron：ipc_backup 只 require 纯 Node 模块。
// 覆盖（对 W2 spec §4）：G1–G4 设置键 / C1–C6 backup:setConfig / B1–B4 backup:create /
// L1–L2 单飞锁 / T1–T4 backup:list / V1–V4 backup:verify / R1–R11 backup:restore 授权与闭环 /
// P1–P3 进度事件 / N1–N7 失败通知与事件开关 / M1 迁移包互通（backupDir 不随包）。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const settings = require(path.join(ROOT, 'app/lib/settings'));
const ipcBackup = require(path.join(ROOT, 'app/lib/ipc_backup'));

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ipc-backup-'));
let pass = 0, fail = 0;
const T = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS |', name); }
  catch (e) { fail++; console.log('FAIL |', name, '-', (e && e.stack || String(e)).split('\n').slice(0, 3).join(' | ')); }
};

function makeDb(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(a TEXT); INSERT INTO t VALUES ('x'),('y');");
  db.close();
}

// 小型夹具：userData（settings/subs/凭据密文/tasks.db）+ outDir（媒体/sidecar/转写/明文凭据/未知文件）
function buildFixture(base) {
  const userData = path.join(base, 'userData');
  const outDir = path.join(base, 'outDir');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ outDir, ui: { theme: 'light' } }));
  fs.writeFileSync(path.join(userData, 'subs.json'), JSON.stringify({ subs: [] }));
  fs.writeFileSync(path.join(userData, 'cookies.enc'), 'SECRET-ENC-SHOULD-NOT-BACKUP');
  makeDb(path.join(userData, 'tasks.db'));
  fs.writeFileSync(path.join(outDir, 'a.mp4'), 'VIDEO-1');
  fs.writeFileSync(path.join(outDir, 'a.nfo'), '<movie/>');
  fs.writeFileSync(path.join(outDir, 'a.srt'), '1\n00:00:01 --> 00:00:02\nhi\n');
  fs.writeFileSync(path.join(outDir, 'cookies.txt'), 'SECRET-COOKIE');
  fs.writeFileSync(path.join(outDir, 'notes.bin'), 'x');
  return { userData, outDir };
}

function makeCtx({ userData, notifyThrows, destroyed } = {}) {
  const calls = { toast: [], tray: [], push: [], log: [], sends: [], dialog: [] };
  const dialogQueue = [];
  let isDestroyed = !!destroyed;
  const win = {
    isDestroyed: () => isDestroyed,
    isVisible: () => true,
    isMinimized: () => false,
    show() {}, focus() {},
    webContents: { send: (ch, payload) => { calls.sends.push({ ch, payload }); } },
  };
  const ctx = {
    win,
    userData,
    dialog: { showOpenDialog: async (o) => { calls.dialog.push(o); const nx = dialogQueue.shift(); return nx || { canceled: true, filePaths: [] }; } },
    toastMsg: (m) => { calls.toast.push(m); if (notifyThrows && notifyThrows.toast) throw new Error('toast boom'); },
    notifyTray: (title, body) => { calls.tray.push({ title, body }); if (notifyThrows && notifyThrows.tray) throw new Error('tray boom'); },
    pushEvent: (ev, title, body) => { calls.push.push({ ev, title, body }); if (notifyThrows && notifyThrows.push) return Promise.reject(new Error('push boom')); return Promise.resolve({ ok: true }); },
    log: { warn: (...a) => { calls.log.push(a.join(' ')); if (notifyThrows && notifyThrows.log) throw new Error('log boom'); }, info() {}, error() {} },
  };
  return { ctx, calls, win, dialogQueue, setDestroyed: (v) => { isDestroyed = !!v; } };
}

function makeIpc() {
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => { if (handlers.has(ch)) throw new Error('duplicate handler: ' + ch); handlers.set(ch, fn); } };
  const call = (ch, arg) => { const h = handlers.get(ch); if (!h) throw new Error('no handler: ' + ch); return h({ sender: {} }, arg); };
  return { ipcMain, handlers, call };
}

// 每个用例独立：新夹具 + 重新 configure settings + registerIpc（闭包状态全新）
function setup(name, opts = {}) {
  const base = path.join(tmpRoot, name);
  const fx = buildFixture(base);
  settings.configure({ file: path.join(fx.userData, 'settings.json'), defaultOutDir: fx.outDir });
  if (opts.before) opts.before(settings, fx, base);
  const m = makeCtx({ userData: fx.userData, ...opts });
  ipcBackup.configure(() => m.ctx);
  const { ipcMain, handlers, call } = makeIpc();
  ipcBackup.registerIpc(ipcMain);
  return { base, fx, call, handlers, ...m };
}

const B = path.join(tmpRoot, 'bkdir-placeholder');

(async () => {
  // ================= G：设置键默认值与归一化 =================
  await T('G1 备份设置默认值：backupDir="" / 保留 5 / 三项 false；publicGet 公开 5 键', async () => {
    const { fx } = setup('g1');
    const s = settings.get();
    assert.strictEqual(s.backupDir, '', '默认 backupDir 应为空串');
    assert.strictEqual(s.backupRetentionCount, 5, '默认保留份数 5');
    assert.strictEqual(s.backupIncludeMedia, false);
    assert.strictEqual(s.backupIncludeAsr, false);
    assert.strictEqual(s.backupIncludeThumbs, false);
    const pub = settings.publicGet();
    for (const k of ['backupDir', 'backupRetentionCount', 'backupIncludeMedia', 'backupIncludeAsr', 'backupIncludeThumbs']) {
      assert.ok(k in pub, 'publicGet 应公开 ' + k);
    }
    const nr = settings.get().notifyRemote;
    assert.strictEqual(nr.events.backupFailed, true, 'notifyRemote.events.backupFailed 默认应为 true');
    assert.ok(fs.existsSync(fx.userData));
  });

  await T('G2 归一化：保留份数钳 1–30、非数字→5；backupDir 控制字符/超长/非字符串→""；bool 归一', async () => {
    settings.set({ backupRetentionCount: 0 }); assert.strictEqual(settings.get().backupRetentionCount, 1);
    settings.set({ backupRetentionCount: 99 }); assert.strictEqual(settings.get().backupRetentionCount, 30);
    settings.set({ backupRetentionCount: 'abc' }); assert.strictEqual(settings.get().backupRetentionCount, 5);
    settings.set({ backupRetentionCount: 3.6 }); assert.strictEqual(settings.get().backupRetentionCount, 4);
    settings.set({ backupDir: '  /tmp/ok-dir  ' }); assert.strictEqual(settings.get().backupDir, '/tmp/ok-dir');
    settings.set({ backupDir: '/tmp/a\u0000b' }); assert.strictEqual(settings.get().backupDir, '', 'NUL 应拒绝为空');
    settings.set({ backupDir: '/tmp/a\nb' }); assert.strictEqual(settings.get().backupDir, '', '控制字符应拒绝为空');
    settings.set({ backupDir: '/tmp/' + 'x'.repeat(420) }); assert.strictEqual(settings.get().backupDir, '', '超长应拒绝为空');
    settings.set({ backupDir: 12345 }); assert.strictEqual(settings.get().backupDir, '', '非字符串→空串');
    settings.set({ backupIncludeMedia: 'yes', backupIncludeAsr: 0, backupIncludeThumbs: 1 });
    assert.strictEqual(settings.get().backupIncludeMedia, true);
    assert.strictEqual(settings.get().backupIncludeAsr, false);
    assert.strictEqual(settings.get().backupIncludeThumbs, true);
  });

  await T('G3 落盘重读：set 后重新 configure 从同一 settings.json 读回归一化值', async () => {
    const { fx } = setup('g3');
    const dir = path.join(tmpRoot, 'g3-backups');
    settings.set({ backupDir: dir, backupRetentionCount: 7, backupIncludeMedia: true, backupIncludeAsr: true, backupIncludeThumbs: true });
    settings.configure({ file: path.join(fx.userData, 'settings.json'), defaultOutDir: fx.outDir });
    const s = settings.get();
    assert.strictEqual(s.backupDir, dir);
    assert.strictEqual(s.backupRetentionCount, 7);
    assert.strictEqual(s.backupIncludeMedia, true);
    assert.strictEqual(s.backupIncludeAsr, true);
    assert.strictEqual(s.backupIncludeThumbs, true);
  });

  await T('G4 损坏备份键：settings.json 预置坏值（keepN=-3、dir 含 \\u0001、bool 字符串）→ configure 归一', async () => {
    const base = path.join(tmpRoot, 'g4');
    const fx = buildFixture(base);
    const raw = JSON.parse(fs.readFileSync(path.join(fx.userData, 'settings.json'), 'utf-8'));
    raw.backupRetentionCount = -3; raw.backupDir = '/x/\u0001y'; raw.backupIncludeMedia = 'true';
    fs.writeFileSync(path.join(fx.userData, 'settings.json'), JSON.stringify(raw));
    settings.configure({ file: path.join(fx.userData, 'settings.json'), defaultOutDir: fx.outDir });
    const s = settings.get();
    assert.strictEqual(s.backupRetentionCount, 1);
    assert.strictEqual(s.backupDir, '');
    assert.strictEqual(s.backupIncludeMedia, true);
  });

  await T('G5 notifyRemote.events.backupFailed 可关：settings.set 写 false 落盘读回 false', async () => {
    const { fx } = setup('g5');
    const cur = settings.get().notifyRemote;
    settings.set({ notifyRemote: { ...cur, events: { ...cur.events, backupFailed: false } } });
    settings.configure({ file: path.join(fx.userData, 'settings.json'), defaultOutDir: fx.outDir });
    assert.strictEqual(settings.get().notifyRemote.events.backupFailed, false);
    assert.strictEqual(settings.get().notifyRemote.events.gone, true, '其他事件不受影响');
  });

  // ================= C：backup:setConfig =================
  await T('C1 合法目录保存：ok + effectiveDir=所选目录 + 值落 settings', async () => {
    const { base, call } = setup('c1');
    const dir = path.join(base, 'my-backups');
    const r = await call('backup:setConfig', { dir, keepN: 4, includeMedia: true, includeAsr: false, includeThumbs: true });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.backupDir, dir);
    assert.strictEqual(r.effectiveDir, path.resolve(dir));
    assert.strictEqual(r.backupRetentionCount, 4);
    assert.strictEqual(r.backupIncludeMedia, true);
    assert.strictEqual(r.backupIncludeThumbs, true);
    assert.strictEqual(settings.get().backupDir, dir);
  });

  await T('C2 目录校验：相对路径、与 userData/outDir 重叠（四向）、不可写 → 拒绝且不改已存值', async () => {
    const { base, fx, call } = setup('c2');
    const okDir = path.join(base, 'good-backups');
    let r = await call('backup:setConfig', { dir: okDir, keepN: 3, includeMedia: false, includeAsr: false, includeThumbs: false });
    assert.strictEqual(r.ok, true);
    const bad = [
      'relative/backups',
      fx.userData,
      path.join(fx.userData, 'inner'),
      base,
      fx.outDir,
      path.join(fx.outDir, 'inner'),
      path.join(base, 'plain-file'),
    ];
    fs.writeFileSync(path.join(base, 'plain-file'), 'i am a file');
    for (const dir of bad) {
      r = await call('backup:setConfig', { dir, keepN: 9, includeMedia: true, includeAsr: true, includeThumbs: true });
      assert.strictEqual(r.ok, false, '应拒绝: ' + dir);
      assert.ok(typeof r.reason === 'string' && r.reason.length, '应带原因: ' + dir);
      assert.strictEqual(settings.get().backupDir, okDir, '拒绝时不得改已存 backupDir: ' + dir);
      assert.strictEqual(settings.get().backupRetentionCount, 3, '拒绝时不得改已存 keepN: ' + dir);
    }
  });

  await T('C3 空目录=默认：dir="" 保存成功，effectiveDir=<userData 同级>/Keepsake-backups', async () => {
    const { fx, call } = setup('c3');
    const r = await call('backup:setConfig', { dir: '', keepN: 99, includeMedia: false, includeAsr: false, includeThumbs: false });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.backupDir, '');
    assert.strictEqual(r.backupRetentionCount, 30, 'keepN 钳到 30');
    assert.strictEqual(r.effectiveDir, path.join(path.dirname(fx.userData), 'Keepsake-backups'));
  });

  await T('C4 目录含控制字符 → 拒绝（不当成空串静默回默认）', async () => {
    const { call } = setup('c4');
    const r = await call('backup:setConfig', { dir: path.join(tmpRoot, 'c4', 'a\u0007b'), keepN: 5, includeMedia: false, includeAsr: false, includeThumbs: false });
    assert.strictEqual(r.ok, false);
    assert.ok(/控制字符|非法/.test(r.reason), r.reason);
  });

  // ================= B：backup:create =================
  await T('B1 默认根目录创建成功：裁剪 DTO（无 manifest.files）+ 落盘可校验', async () => {
    const { fx, call } = setup('b1');
    const r = await call('backup:create', {});
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const expectRoot = path.join(path.dirname(fx.userData), 'Keepsake-backups');
    assert.ok(r.backupDir.startsWith(expectRoot + path.sep), '应落在默认根: ' + r.backupDir);
    assert.ok(!('manifest' in r), '不应回传 manifest 全量');
    assert.ok(r.createdAt && !Number.isNaN(Date.parse(r.createdAt)));
    assert.ok(r.totals && typeof r.totals.files === 'number' && r.totals.files > 0, JSON.stringify(r.totals));
    assert.ok(r.totals.dbFiles === 1, '应有 1 个 DB 快照: ' + JSON.stringify(r.totals));
    assert.ok(Array.isArray(r.warnings));
    const backupCenter = require(path.join(ROOT, 'app/lib/backup_center'));
    const v = backupCenter.verifyBackup(r.backupDir);
    assert.strictEqual(v.ok, true, '落盘备份应可校验: ' + JSON.stringify(v.errors));
  });

  await T('B2 include 默认取 settings（全关→不含媒体）；payload 覆盖生效（含媒体→带 video+sidecar+转写）且排除凭据/未知文件', async () => {
    const { call } = setup('b2');
    const r1 = await call('backup:create', {});
    assert.strictEqual(r1.ok, true);
    const m1 = JSON.parse(fs.readFileSync(path.join(r1.backupDir, 'manifest.json'), 'utf-8'));
    assert.deepStrictEqual(m1.include, { media: false, transcripts: false, thumbnails: false });
    assert.ok(!m1.files.some(f => f.path.startsWith('media/')), '全关时不得带媒体');
    assert.ok(!m1.files.some(f => /cookies/.test(f.path)), '凭据不得进备份');

    const r2 = await call('backup:create', { include: { media: true, transcripts: true, thumbnails: false } });
    assert.strictEqual(r2.ok, true);
    const m2 = JSON.parse(fs.readFileSync(path.join(r2.backupDir, 'manifest.json'), 'utf-8'));
    assert.deepStrictEqual(m2.include, { media: true, transcripts: true, thumbnails: false });
    const paths = m2.files.map(f => f.path);
    assert.ok(paths.includes('media/a.mp4'), '应含媒体: ' + JSON.stringify(paths));
    assert.ok(paths.includes('media/a.nfo'), 'sidecar 随 media 纳入');
    assert.ok(paths.includes('transcripts/a.srt'), '应含转写');
    assert.ok(!paths.some(p => /cookies|notes\.bin/.test(p)), '凭据/未知文件不得进备份: ' + JSON.stringify(paths));
    assert.ok(!paths.includes('files/cookies.enc'), '根层凭据密文不得进备份');
  });

  await T('B3 keepN 轮转：settings 保留 2 份，连做 3 次只剩 2 份', async () => {
    const { base, call } = setup('b3');
    const dir = path.join(base, 'rot');
    let r = await call('backup:setConfig', { dir, keepN: 2, includeMedia: false, includeAsr: false, includeThumbs: false });
    assert.strictEqual(r.ok, true);
    for (let i = 0; i < 3; i++) { const x = await call('backup:create', {}); assert.strictEqual(x.ok, true, '第 ' + (i + 1) + ' 次: ' + JSON.stringify(x)); }
    const list = await call('backup:list', {});
    assert.strictEqual(list.ok, true);
    assert.strictEqual(list.backups.length, 2, '应只保留 2 份: ' + list.backups.length);
    assert.strictEqual(list.destRoot, path.resolve(dir));
  });

  await T('B4 标签：payload.label 控制字符清洗后进 DTO 与 manifest', async () => {
    const { call } = setup('b4');
    const r = await call('backup:create', { label: '手动\n备份\tA\u0000' });
    assert.strictEqual(r.ok, true);
    assert.ok(!/[\u0000-\u001f\u007f]/.test(r.label || ''), 'label 不得含控制字符: ' + JSON.stringify(r.label));
    assert.ok((r.label || '').includes('手动') && (r.label || '').includes('备份'));
  });

  // ================= L：单飞锁 =================
  await T('L1 单飞锁：create 进行中再 create / restore 均被拒（reason 含"进行中"）且不触发失败通知', async () => {
    const { call, calls } = setup('l1');
    const p1 = call('backup:create', {});
    const r2 = await call('backup:create', {});
    const r3 = await call('backup:restore', { backupDir: path.join(tmpRoot, 'nope'), targetUserDataDir: path.join(tmpRoot, 'l1-out') });
    const r1 = await p1;
    assert.strictEqual(r1.ok, true, '首个应成功: ' + JSON.stringify(r1));
    assert.strictEqual(r2.ok, false);
    assert.ok(/进行中/.test(r2.reason), r2.reason);
    assert.strictEqual(r3.ok, false);
    assert.ok(/进行中/.test(r3.reason), r3.reason);
    assert.deepStrictEqual(calls.toast, [], 'busy 拒绝不应发 toast 通知');
    assert.deepStrictEqual(calls.tray, [], 'busy 拒绝不应发托盘通知');
    assert.deepStrictEqual(calls.push, [], 'busy 拒绝不应发远程推送');
    assert.deepStrictEqual(calls.log, [], 'busy 拒绝不应写失败日志');
  });

  await T('L2 单飞锁释放：首个完成后再次 create 成功', async () => {
    const { call } = setup('l2');
    const r1 = await call('backup:create', {});
    assert.strictEqual(r1.ok, true);
    const r2 = await call('backup:create', {});
    assert.strictEqual(r2.ok, true, '锁应已释放: ' + JSON.stringify(r2));
  });

  // ================= T：backup:list =================
  await T('T1 列表：返回 destRoot/倒序/字段齐全；克隆更晚备份排最前', async () => {
    const { call } = setup('t1');
    const r1 = await call('backup:create', { label: 'first' });
    assert.strictEqual(r1.ok, true);
    const root = path.dirname(r1.backupDir);
    // 克隆一份并改 createdAt 到未来，验证倒序与 manifestOk 读取
    const clone = path.join(root, 'backup-29990101-000000-abcdef');
    fs.cpSync(r1.backupDir, clone, { recursive: true });
    const mf = JSON.parse(fs.readFileSync(path.join(clone, 'manifest.json'), 'utf-8'));
    mf.createdAt = '2999-01-01T00:00:00.000Z'; mf.label = 'future';
    fs.writeFileSync(path.join(clone, 'manifest.json'), JSON.stringify(mf));
    const r = await call('backup:list', {});
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.destRoot, path.resolve(root));
    assert.ok(r.backups.length === 2, '应 2 项: ' + r.backups.length);
    assert.strictEqual(r.backups[0].label, 'future', '应按 createdAt 倒序');
    assert.strictEqual(r.backups[0].manifestOk, true);
    for (const k of ['dir', 'label', 'createdAt', 'totals', 'manifestOk']) assert.ok(k in r.backups[0], '缺字段 ' + k);
  });

  await T('T2 目录不存在：空列表 + warning，且不主动创建目录', async () => {
    const { base, call } = setup('t2');
    const dir = path.join(base, 'never-made');
    // 模拟"配置过目录但目录随后被删除/尚未创建"：直接写 settings（绕开 setConfig 的 validateDir 建目录）→ list 不得主动 mkdir
    settings.set({ backupDir: dir });
    const r = await call('backup:list', {});
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.backups, []);
    assert.ok(r.warnings.some(w => /尚未创建/.test(w)), JSON.stringify(r.warnings));
    assert.strictEqual(fs.existsSync(dir), false, 'list 不应创建备份目录');
  });

  await T('T3 未授权 destRoot 拒绝；经 pickDir(restoreSource) 授权后可列出外部备份', async () => {
    const { base, fx, call, dialogQueue } = setup('t3');
    const r0 = await call('backup:list', { destRoot: path.join(tmpRoot, 'elsewhere-unapproved') });
    assert.strictEqual(r0.ok, false);
    assert.ok(/未授权/.test(r0.reason), r0.reason);
    // 造一个外部备份目录（从默认根复制）
    const r1 = await call('backup:create', {});
    assert.strictEqual(r1.ok, true);
    const ext = path.join(base, 'external-backups');
    fs.mkdirSync(ext, { recursive: true });
    fs.cpSync(r1.backupDir, path.join(ext, path.basename(r1.backupDir)), { recursive: true });
    dialogQueue.push({ canceled: false, filePaths: [ext] });
    const p = await call('backup:pickDir', { purpose: 'restoreSource' });
    assert.strictEqual(p.ok, true, JSON.stringify(p));
    assert.strictEqual(p.path, ext);
    const r2 = await call('backup:list', { destRoot: ext });
    assert.strictEqual(r2.ok, true, JSON.stringify(r2));
    assert.strictEqual(r2.backups.length, 1);
    assert.strictEqual(r2.backups[0].manifestOk, true);
  });

  // ================= V：backup:verify =================
  await T('V1 授权包校验：ok + 裁剪 manifest（无 files 全量）', async () => {
    const { call } = setup('v1');
    const r1 = await call('backup:create', { label: 'v1', include: { media: true, transcripts: false, thumbnails: false } });
    const v = await call('backup:verify', { backupDir: r1.backupDir });
    assert.strictEqual(v.ok, true, JSON.stringify(v));
    assert.deepStrictEqual(v.errors, []);
    assert.ok(v.manifest && typeof v.manifest === 'object');
    for (const k of ['schemaVersion', 'createdAt', 'appVersion', 'label', 'totals', 'include']) assert.ok(k in v.manifest, '裁剪 manifest 应含 ' + k);
    assert.ok(!('files' in v.manifest), 'verify 不得回传 files 全量');
    assert.strictEqual(v.manifest.label, 'v1');
    assert.ok(v.manifest.totals.files > 0);
  });

  await T('V2 篡改文件：ok=false + errors 非空 + manifest=null', async () => {
    const { call } = setup('v2');
    const r1 = await call('backup:create', { include: { media: true, transcripts: false, thumbnails: false } });
    fs.appendFileSync(path.join(r1.backupDir, 'files', 'subs.json'), 'tampered');
    const v = await call('backup:verify', { backupDir: r1.backupDir });
    assert.strictEqual(v.ok, false);
    assert.ok(Array.isArray(v.errors) && v.errors.length >= 1, JSON.stringify(v.errors));
    assert.ok(v.errors.some(e => /mismatch/.test(e.reason)), JSON.stringify(v.errors));
    assert.strictEqual(v.manifest, null);
    assert.ok(v.reason && v.reason.length);
  });

  await T('V3 未授权目录 / 空入参：ok=false 不抛错；不存在目录也不抛', async () => {
    const { base, call } = setup('v3');
    for (const arg of [undefined, null, {}, { backupDir: '/no/such/dir' }, { backupDir: path.join(base, 'outside') }, { backupDir: 123 }]) {
      const v = await call('backup:verify', arg);
      assert.strictEqual(v && v.ok, false, '应失败: ' + JSON.stringify(arg));
      assert.ok(v.reason || (v.errors && v.errors.length), '应有原因: ' + JSON.stringify(v));
    }
  });

  await T('V4 外部包经 pickDir(restoreSource) 授权后可校验', async () => {
    const { base, call, dialogQueue } = setup('v4');
    const r1 = await call('backup:create', {});
    const ext = path.join(base, 'ext', path.basename(r1.backupDir));
    fs.mkdirSync(path.dirname(ext), { recursive: true });
    fs.cpSync(r1.backupDir, ext, { recursive: true });
    const before = await call('backup:verify', { backupDir: ext });
    assert.strictEqual(before.ok, false, '未授权前应拒绝');
    dialogQueue.push({ canceled: false, filePaths: [ext] });
    const p = await call('backup:pickDir', { purpose: 'restoreSource' });
    assert.strictEqual(p.ok, true);
    const after = await call('backup:verify', { backupDir: ext });
    assert.strictEqual(after.ok, true, JSON.stringify(after));
  });

  // ================= R：backup:restore =================
  await T('R1 未授权目标拒绝 + 恢复失败通知', async () => {
    const { base, call, calls } = setup('r1');
    const r1 = await call('backup:create', {});
    const target = path.join(base, 'not-approved');
    const r = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: target });
    assert.strictEqual(r.ok, false);
    assert.ok(/选择恢复位置/.test(r.reason), r.reason);
    assert.strictEqual(fs.existsSync(target), false, '拒绝时不得创建/改动目标');
    assert.ok(calls.toast.some(m => /恢复失败/.test(m)), '应发前台通知: ' + JSON.stringify(calls.toast));
    assert.ok(calls.tray.some(x => /恢复失败/.test(x.title)), '应发托盘通知');
    assert.ok(calls.push.some(x => x.ev === 'backupFailed' && /恢复失败/.test(x.title)), '应发远程推送');
  });

  await T('R2 授权空目标恢复闭环：pickDir→restore 成功、文件与源一致、rollback 为 null', async () => {
    const { base, fx, call, dialogQueue, calls } = setup('r2');
    const r1 = await call('backup:create', { include: { media: true, transcripts: true, thumbnails: false } });
    assert.strictEqual(r1.ok, true);
    const target = path.join(base, 'restored-new');
    dialogQueue.push({ canceled: false, filePaths: [target] });
    const p = await call('backup:pickDir', { purpose: 'restoreTarget' });
    assert.strictEqual(p.ok, true, JSON.stringify(p));
    assert.strictEqual(p.path, target);
    const r = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: target, overwrite: false });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.restored.files, r1.totals.files, '恢复文件数应等于备份文件数');
    assert.ok(r.rollback && r.rollback.userDataDir === null, '空目标不应建回滚点: ' + JSON.stringify(r.rollback));
    assert.ok(fs.existsSync(path.join(target, 'settings.json')));
    assert.ok(fs.existsSync(path.join(target, 'tasks.db')));
    assert.ok(fs.existsSync(path.join(target, 'Keepsake', 'a.mp4')), '媒体应恢复到 target/Keepsake');
    assert.ok(fs.existsSync(path.join(target, 'Keepsake', 'a.srt')));
    assert.ok(!fs.existsSync(path.join(target, 'Keepsake', 'cookies.txt')), '凭据不得恢复出来');
    assert.deepStrictEqual(calls.toast.filter(m => /失败/.test(m)), [], '成功不应有失败通知');
    assert.strictEqual(fs.existsSync(path.join(fx.userData, 'settings.json')), true, '运行中 userData 不得被动过');
  });

  await T('R3 pickDir(restoreTarget) 拒绝运行中 userData 及其父/子目录，且不记账', async () => {
    const { base, fx, call, dialogQueue } = setup('r3');
    for (const bad of [fx.userData, path.join(fx.userData, 'inner'), base, fx.outDir]) {
      dialogQueue.push({ canceled: false, filePaths: [bad] });
      const p = await call('backup:pickDir', { purpose: 'restoreTarget' });
      assert.strictEqual(p.ok, false, '应拒绝目标: ' + bad);
      assert.ok(p.reason && p.reason.length);
    }
    // 被拒的路径不得进入授权集：直接拿它去 restore 仍须被拒
    const r1 = await call('backup:create', {});
    const r = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: fx.userData });
    assert.strictEqual(r.ok, false);
    assert.ok(/选择恢复位置/.test(r.reason), r.reason);
    assert.strictEqual(fs.existsSync(path.join(fx.userData, 'settings.json')), true);
  });

  await T('R4 取消选择：pickDir 返回 ok=false/cancel=true；未知 purpose 拒绝', async () => {
    const { call } = setup('r4');
    const p = await call('backup:pickDir', { purpose: 'restoreTarget' });
    assert.strictEqual(p.ok, false);
    assert.strictEqual(p.cancel, true);
    const p2 = await call('backup:pickDir', { purpose: 'evil' });
    assert.strictEqual(p2.ok, false);
    const p3 = await call('backup:pickDir', {});
    assert.strictEqual(p3.ok, false);
  });

  await T('R5 targetOutDir 越界或与运行中 userData 重叠 → 拒绝', async () => {
    const { base, fx, call, dialogQueue } = setup('r5');
    const r1 = await call('backup:create', {});
    const target = path.join(base, 'rt5');
    dialogQueue.push({ canceled: false, filePaths: [target] });
    await call('backup:pickDir', { purpose: 'restoreTarget' });
    for (const od of [path.join(base, 'other-out'), path.join(fx.userData, 'Keepsake'), fx.outDir]) {
      const r = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: target, targetOutDir: od, overwrite: true });
      assert.strictEqual(r.ok, false, '应拒绝 targetOutDir: ' + od);
      assert.ok(r.reason && r.reason.length);
      assert.strictEqual(fs.existsSync(target), false, '拒绝时不得创建目标');
    }
  });

  await T('R6 非空目标 overwrite:false → 前置拒绝无残留无通知? （恢复失败通知+原内容保留）', async () => {
    const { base, call, dialogQueue, calls } = setup('r6');
    const r1 = await call('backup:create', {});
    const target = path.join(base, 'rt6');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'existing.txt'), 'KEEP-ME');
    dialogQueue.push({ canceled: false, filePaths: [target] });
    await call('backup:pickDir', { purpose: 'restoreTarget' });
    const r = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: target, overwrite: false });
    assert.strictEqual(r.ok, false);
    assert.ok(/非空/.test(r.reason), r.reason);
    assert.strictEqual(fs.readFileSync(path.join(target, 'existing.txt'), 'utf-8'), 'KEEP-ME', '原内容不得被动');
    assert.ok(!fs.readdirSync(base).some(n => n.startsWith('.restore-')), '不得残留暂存区');
    assert.ok(calls.toast.some(m => /恢复失败/.test(m)));
  });

  await T('R7 非空目标 overwrite:true → 成功 + 回滚点保留旧文件 + 恢复内容一致', async () => {
    const { base, call, dialogQueue } = setup('r7');
    const r1 = await call('backup:create', { include: { media: true, transcripts: false, thumbnails: false } });
    const target = path.join(base, 'rt7');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'existing.txt'), 'OLD-DATA');
    dialogQueue.push({ canceled: false, filePaths: [target] });
    await call('backup:pickDir', { purpose: 'restoreTarget' });
    const r = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: target, overwrite: true });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.ok(r.rollback && r.rollback.userDataDir, '非空目标应建回滚点');
    assert.strictEqual(fs.readFileSync(path.join(r.rollback.userDataDir, 'existing.txt'), 'utf-8'), 'OLD-DATA', '回滚点应保留旧内容');
    assert.strictEqual(fs.existsSync(path.join(target, 'existing.txt')), false, '目标不应残留旧文件');
    assert.ok(fs.existsSync(path.join(target, 'settings.json')));
    assert.ok(fs.existsSync(path.join(target, 'Keepsake', 'a.mp4')));
  });

  await T('R8 未授权备份源拒绝；pickDir(restoreSource) 授权后可恢复', async () => {
    const { base, call, dialogQueue, calls } = setup('r8');
    const r1 = await call('backup:create', {});
    const extPkg = path.join(base, 'external-pkg', path.basename(r1.backupDir));
    fs.mkdirSync(path.dirname(extPkg), { recursive: true });
    fs.cpSync(r1.backupDir, extPkg, { recursive: true });
    const target = path.join(base, 'rt8');
    dialogQueue.push({ canceled: false, filePaths: [target] });
    await call('backup:pickDir', { purpose: 'restoreTarget' });
    const bad = await call('backup:restore', { backupDir: extPkg, targetUserDataDir: target, overwrite: true });
    assert.strictEqual(bad.ok, false);
    assert.ok(/未授权/.test(bad.reason), bad.reason);
    assert.ok(calls.toast.some(m => /恢复失败/.test(m)));
    dialogQueue.push({ canceled: false, filePaths: [extPkg] });
    const p = await call('backup:pickDir', { purpose: 'restoreSource' });
    assert.strictEqual(p.ok, true);
    const ok = await call('backup:restore', { backupDir: extPkg, targetUserDataDir: target, overwrite: true });
    assert.strictEqual(ok.ok, true, JSON.stringify(ok));
    assert.ok(fs.existsSync(path.join(target, 'settings.json')));
  });

  await T('R9 损坏包恢复：校验未通过中止、目标不被创建、发恢复失败通知', async () => {
    const { base, call, dialogQueue, calls } = setup('r9');
    const r1 = await call('backup:create', {});
    fs.appendFileSync(path.join(r1.backupDir, 'files', 'subs.json'), 'BROKEN');
    const target = path.join(base, 'rt9');
    dialogQueue.push({ canceled: false, filePaths: [target] });
    await call('backup:pickDir', { purpose: 'restoreTarget' });
    const r = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: target, overwrite: true });
    assert.strictEqual(r.ok, false);
    assert.ok(/校验未通过/.test(r.reason), r.reason);
    assert.strictEqual(fs.existsSync(target), false);
    assert.ok(calls.toast.some(m => /恢复失败/.test(m)));
  });

  await T('R10 恢复目标落在备份包内：被拒且备份包完好', async () => {
    const { call, dialogQueue } = setup('r10');
    const r1 = await call('backup:create', {});
    const inside = path.join(r1.backupDir, 'restore-target-inside');
    dialogQueue.push({ canceled: false, filePaths: [inside] });
    const p = await call('backup:pickDir', { purpose: 'restoreTarget' });
    assert.strictEqual(p.ok, true, 'pickDir 阶段不识别备份包（非运行 userData）');
    const r = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: inside, overwrite: true });
    assert.strictEqual(r.ok, false);
    assert.ok(/重叠/.test(r.reason), r.reason);
    const v = await call('backup:verify', { backupDir: r1.backupDir });
    assert.strictEqual(v.ok, true, '备份包应保持完好');
  });

  await T('R11 同一目标连续恢复两次：第二次 overwrite:true 建新的回滚点不撞名', async () => {
    const { base, call, dialogQueue } = setup('r11');
    const r1 = await call('backup:create', {});
    const target = path.join(base, 'rt11');
    dialogQueue.push({ canceled: false, filePaths: [target] });
    await call('backup:pickDir', { purpose: 'restoreTarget' });
    const a = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: target, overwrite: true });
    assert.strictEqual(a.ok, true, JSON.stringify(a));
    const b = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: target, overwrite: true });
    assert.strictEqual(b.ok, true, JSON.stringify(b));
    assert.ok(b.rollback.userDataDir, '第二次应建回滚点');
    assert.notStrictEqual(a.rollback.userDataDir, b.rollback.userDataDir);
  });

  // ================= P：进度事件 =================
  await T('P1 create 期间发出 backup:progress：op=backup、首条 prepare、末条 done 且 current=total、字段齐全', async () => {
    const { call, calls } = setup('p1');
    const r = await call('backup:create', { include: { media: true, transcripts: true, thumbnails: false } });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const evs = calls.sends.filter(x => x.ch === 'backup:progress').map(x => x.payload);
    assert.ok(evs.length >= 4, '应有多条进度: ' + evs.length);
    for (const p of evs) {
      assert.strictEqual(p.op, 'backup');
      for (const k of ['phase', 'current', 'total', 'path']) assert.ok(k in p, '进度缺字段 ' + k);
      assert.ok(!/[A-Za-z]:[\\/]/.test(p.path) && !p.path.startsWith('/'), 'path 应为相对路径: ' + p.path);
    }
    assert.strictEqual(evs[0].phase, 'prepare');
    const last = evs[evs.length - 1];
    assert.strictEqual(last.phase, 'done');
    assert.strictEqual(last.current, last.total);
    assert.ok(last.total >= r.totals.files, 'done.total 应覆盖全部文件: ' + last.total + ' vs ' + r.totals.files);
    assert.ok(evs.some(p => p.phase === 'copy'), '应有 copy 阶段');
    assert.ok(evs.some(p => p.phase === 'verify'), '应有 verify 阶段');
  });

  await T('P2 restore 期间发出 backup:progress：op=restore、首条 verify、末条 done', async () => {
    const { base, call, calls, dialogQueue } = setup('p2');
    const r1 = await call('backup:create', {});
    calls.sends.length = 0;
    const target = path.join(base, 'rt-p2');
    dialogQueue.push({ canceled: false, filePaths: [target] });
    await call('backup:pickDir', { purpose: 'restoreTarget' });
    const r = await call('backup:restore', { backupDir: r1.backupDir, targetUserDataDir: target, overwrite: false });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const evs = calls.sends.filter(x => x.ch === 'backup:progress').map(x => x.payload);
    assert.ok(evs.length >= 3, '应有多条恢复进度: ' + evs.length);
    assert.ok(evs.every(p => p.op === 'restore'), 'op 应全为 restore');
    assert.strictEqual(evs[0].phase, 'verify');
    const last = evs[evs.length - 1];
    assert.strictEqual(last.phase, 'done');
    assert.strictEqual(last.current, last.total);
    assert.ok(evs.some(p => p.phase === 'stage'));
    assert.ok(evs.some(p => p.phase === 'recheck'));
  });

  await T('P3 窗口已销毁：不发送进度事件，备份仍成功', async () => {
    const { call, calls, setDestroyed } = setup('p3');
    setDestroyed(true);
    const r = await call('backup:create', { include: { media: true, transcripts: false, thumbnails: false } });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(calls.sends.length, 0, '已销毁窗口不得收到 send');
  });

  // ================= N：失败通知（B-05） =================
  await T('N1 备份失败（根目录与 userData 重叠）：toast/tray/push/log 四通道均被调用含"备份失败"', async () => {
    const { fx, call, calls } = setup('n1');
    settings.set({ backupDir: fx.userData });   // 绕过 setConfig 校验，模拟坏配置
    const r = await call('backup:create', {});
    assert.strictEqual(r.ok, false);
    assert.ok(/重叠/.test(r.reason), r.reason);
    assert.ok(calls.toast.length === 1 && /^备份失败：/.test(calls.toast[0]), JSON.stringify(calls.toast));
    assert.strictEqual(calls.tray.length, 1);
    assert.ok(/备份失败/.test(calls.tray[0].title), calls.tray[0].title);
    assert.ok(calls.tray[0].body && r.reason.includes(calls.tray[0].body.slice(0, 8)));
    assert.strictEqual(calls.push.length, 1);
    assert.strictEqual(calls.push[0].ev, 'backupFailed');
    assert.ok(/备份失败/.test(calls.push[0].title));
    assert.ok(calls.log.length >= 1 && /备份失败/.test(calls.log[0]), JSON.stringify(calls.log));
  });

  await T('N2 备份失败（备份根不可写：路径是文件）：同样四通道通知，返回 ok=false', async () => {
    const { base, call, calls } = setup('n2');
    const f = path.join(base, 'iam-a-file');
    fs.writeFileSync(f, 'x');
    settings.set({ backupDir: f });
    const r = await call('backup:create', {});
    assert.strictEqual(r.ok, false);
    assert.ok(calls.toast.some(m => /^备份失败：/.test(m)), JSON.stringify(calls.toast));
    assert.ok(calls.tray.length === 1 && calls.push.length === 1 && calls.log.length >= 1);
  });

  await T('N3 通知函数自身全部抛错：不得影响返回结果/不向外抛', async () => {
    const { fx, call } = setup('n3', { notifyThrows: { toast: true, tray: true, push: true, log: true } });
    settings.set({ backupDir: fx.userData });
    const r = await call('backup:create', {});
    assert.strictEqual(r.ok, false);
    assert.ok(r.reason && r.reason.length, '仍应返回失败原因');
    // 恢复失败同样不崩
    const rr = await call('backup:restore', { backupDir: path.join(tmpRoot, 'n3-none'), targetUserDataDir: path.join(tmpRoot, 'n3-target') });
    assert.strictEqual(rr.ok, false);
    assert.ok(rr.reason && rr.reason.length);
  });

  await T('N4 成功路径不触发失败通知；N5 正常失败仅触发一次（不重复）', async () => {
    const { fx, call, calls } = setup('n4');
    const ok = await call('backup:create', {});
    assert.strictEqual(ok.ok, true);
    assert.deepStrictEqual(calls.toast, []);
    assert.deepStrictEqual(calls.tray, []);
    assert.deepStrictEqual(calls.push, []);
    assert.deepStrictEqual(calls.log, []);
    // 触发一次失败
    settings.set({ backupDir: fx.userData });
    await call('backup:create', {});
    assert.strictEqual(calls.toast.filter(m => /备份失败/.test(m)).length, 1, '每次失败只应通知一次: ' + JSON.stringify(calls.toast));
    assert.strictEqual(calls.tray.length, 1);
    assert.strictEqual(calls.push.length, 1);
  });

  // M1（W2 回归修复 test_p2_batch4「设置白名单扩全」）：迁移包互通 —— backupDir 不随包跨机，其余备份键随包，events.backupFailed 保留
  await T('M1 迁移包：backupDir 不入包、keepN/包含开关随包、events.backupFailed 保留', async () => {
    const backup = require(path.join(ROOT, 'app/lib/backup'));
    const sf = path.join(tmpRoot, 'm1-settings.json'), suf = path.join(tmpRoot, 'm1-subs.json');
    fs.writeFileSync(sf, JSON.stringify({ outDir: path.join(tmpRoot, 'm1-out'), backupDir: path.join(tmpRoot, 'abs-backup-root'), backupRetentionCount: 7, backupIncludeMedia: true, backupIncludeAsr: false, backupIncludeThumbs: true, notifyRemote: { enable: true, channel: 'serverchan', events: { gone: true, backupFailed: false } } }));
    fs.writeFileSync(suf, JSON.stringify([]));
    const col = backup.collect({ settingsFile: sf, subsFile: suf });
    assert.strictEqual(col.ok, true);
    const s = col.bundle.settings;
    assert.strictEqual(s.backupDir, undefined, 'backupDir 不得随迁移包跨机');
    assert.strictEqual(s.backupRetentionCount, 7);
    assert.strictEqual(s.backupIncludeMedia, true);
    assert.strictEqual(s.backupIncludeAsr, false);
    assert.strictEqual(s.backupIncludeThumbs, true);
    assert.strictEqual(s.notifyRemote && s.notifyRemote.events && s.notifyRemote.events.backupFailed, false, 'backupFailed 事件开关应随包保留');
  });

  // ================= X：W2 审核 axis2 探针回归（大小写绕闸 / 通知泄露路径） =================
  // X1（axis2 A-01）：setConfig 目录与 userData 仅大小写不同 → 必须被重叠闸拒绝（Windows/macOS 大小写不敏感 FS）
  await T('X1 setConfig 大小写变体：与 userData 仅大小写不同的目录必须拒绝且不落盘', async () => {
    const { fx, call } = setup('x1');
    const variant = (fx.userData === fx.userData.toUpperCase()) ? fx.userData.toLowerCase() : fx.userData.toUpperCase();
    const r = await call('backup:setConfig', { dir: variant, keepN: 5 });
    if (process.platform === 'win32' || process.platform === 'darwin') {
      // 大小写不敏感 FS：变体与 userData 同目录 → 重叠拒绝
      assert.strictEqual(r.ok, false, JSON.stringify(r));
      assert.ok(/重叠/.test(r.reason), '应提示重叠: ' + r.reason);
    } else {
      // Linux 大小写敏感：变体是不同目录（常不可创建）——无论何种原因都不得成功保存
      assert.strictEqual(r.ok, false, JSON.stringify(r));
    }
    assert.strictEqual(settings.get().backupDir, '', '坏目录不得落盘');
  });

  // X2（axis2 A-02）：isSameOrInside 在大小写不敏感平台须判变体为重叠——backup_center 层闸（create/restore 共用）
  await T('X2 isSameOrInside：win32/darwin 大小写变体判重叠；Linux 行为不回归', async () => {
    const bc = require(path.join(ROOT, 'app/lib/backup_center'));
    const a = path.join(tmpRoot, 'x2', 'UserData');
    const b = path.join(tmpRoot, 'x2', 'userdata');
    const bSub = path.join(tmpRoot, 'x2', 'userdata', 'sub');
    if (process.platform === 'win32' || process.platform === 'darwin') {
      assert.strictEqual(bc.isSameOrInside(b, a), true, '仅大小写不同应判相等');
      assert.strictEqual(bc.isSameOrInside(bSub, a), true, '变体目录内部应判在内');
    }
    assert.strictEqual(bc.isSameOrInside(path.join(tmpRoot, 'x2a'), path.join(tmpRoot, 'x2b')), false, '无关目录不误判');
    assert.strictEqual(bc.isSameOrInside(path.join(tmpRoot, 'x2a'), path.join(tmpRoot, 'x2a', 'sub')), false, '父不应在子内');
  });

  // X3（axis2 D-01）：失败通知正文不得泄露备份根绝对路径（toast/tray/push 脱敏；log 保留全量供排查）
  await T('X3 失败通知脱敏：toast/tray/push 不含备份根绝对路径，log 保留全量', async () => {
    const { base, call, calls } = setup('x3');
    const f = path.join(base, 'file-root');
    fs.writeFileSync(f, 'x');
    settings.set({ backupDir: f });
    const r = await call('backup:create', {});
    assert.strictEqual(r.ok, false);
    assert.ok(!calls.toast.some(m => m.includes(base)), 'toast 泄露绝对路径: ' + JSON.stringify(calls.toast));
    assert.ok(!calls.tray.some(m => (m.title + m.body).includes(base)), 'tray 泄露绝对路径: ' + JSON.stringify(calls.tray));
    assert.ok(!calls.push.some(m => (m.title + m.body).includes(base)), 'push 泄露绝对路径: ' + JSON.stringify(calls.push));
    assert.ok(calls.log.some(m => m.includes(base)), 'log 应保留全量路径供排查: ' + JSON.stringify(calls.log));
    // 脱敏后仍可读：失败前缀与占位符保留（根路径整段替换为 <备份目录>）
    assert.ok(calls.toast.some(m => /^备份失败：/.test(m) && m.length > '备份失败：'.length), '脱敏不得把原因清空: ' + JSON.stringify(calls.toast));
    assert.ok(calls.toast.some(m => m.includes('<备份目录>')), '备份根应替换为占位符: ' + JSON.stringify(calls.toast));
  });

  // X4（对抗探针二轮）：UNC 一律拒；尾部点/空格变体（Win32 剥除后指向同一目录）必须判重叠
  await T('X4 setConfig UNC/尾部点空格：UNC 拒绝；userData 尾部点/空格变体判重叠拒绝', async () => {
    if (process.platform !== 'win32') return;   // UNC/尾部点归一均为 win 文件系统语义，posix 无此形态
    const { fx, call } = setup('x4');
    const rUnc = await call('backup:setConfig', { dir: '\\\\localhost\\c$\\tmp\\bk', keepN: 5 });
    assert.strictEqual(rUnc.ok, false, JSON.stringify(rUnc));
    assert.ok(/UNC|网络/.test(rUnc.reason), rUnc.reason);
    const rDot = await call('backup:setConfig', { dir: fx.userData + '.', keepN: 5 });
    assert.strictEqual(rDot.ok, false, '尾部点变体应判重叠: ' + JSON.stringify(rDot));
    const rSp = await call('backup:setConfig', { dir: fx.userData + ' ', keepN: 5 });
    assert.strictEqual(rSp.ok, false, '尾部空格变体应判重叠: ' + JSON.stringify(rSp));
  });

  // X5（对抗探针二轮）：对话框选 UNC 作恢复目标必须拒（overlapsLive 对 UNC 与盘符无法等价）
  await T('X5 pickDir restoreTarget UNC：拒绝且不入授权集合', async () => {
    if (process.platform !== 'win32') return;   // UNC 仅 win 语义
    const { call, dialogQueue } = setup('x5');
    dialogQueue.push({ canceled: false, filePaths: ['\\\\localhost\\c$\\restore-target'] });
    const r = await call('backup:pickDir', { purpose: 'restoreTarget' });
    assert.strictEqual(r.ok, false, JSON.stringify(r));
    assert.ok(/UNC|网络/.test(r.reason), r.reason);
    const rr = await call('backup:restore', { backupDir: path.join(tmpRoot, 'x5-none'), targetUserDataDir: '\\\\localhost\\c$\\restore-target' });
    assert.strictEqual(rr.ok, false, '未授权目标不得恢复');
  });

  // 清理
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* 清理失败可忽略 */ }
  console.log(`\n---- 通过 ${pass}/${pass + fail} ----`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e2) {} process.exit(1); });