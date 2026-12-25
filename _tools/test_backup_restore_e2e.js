#!/usr/bin/env node
'use strict';
// V07-00/V07-01 联合验收（W1 红线）：1000 条夹具 → 备份 → 删除源数据目录（模拟删安装/数据目录）
// → 恢复到全新目录 → 数量 / 逐文件 sha256 / DB 行数一致。离线、临时目录、自清理。
// 依赖并行交付件：_tools/fixture_v07.js（V07-00 夹具）+ app/lib/backup_center.js（V07-01 备份中心）。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const fx = require('./fixture_v07.js');
const bc = require(path.join(ROOT, 'app', 'lib', 'backup_center.js'));

const sha256file = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v07-e2e-'));
let pass = 0, fail = 0;
const T = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS |', name); }
  catch (e) { fail++; console.log('FAIL |', name, '-', e.message); }
};

// SQLite 只读对账：各表行数 + integrity_check
function dbRowCounts(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const tablesOut = {};
    for (const t of tables) tablesOut[t.name] = db.prepare('SELECT COUNT(*) AS n FROM "' + t.name.replace(/"/g, '""') + '"').get().n;
    const ic = db.prepare('PRAGMA integrity_check').get();
    return { tables: tablesOut, integrity: Object.values(ic)[0] };
  } finally { db.close(); }
}

const SRC = path.join(tmpRoot, 'source');          // 夹具根（userData 根；媒体归档根 SRC/Keepsake）
const OUT = path.join(SRC, 'Keepsake');
const BACKUPS = path.join(tmpRoot, 'backups');
const RESTORED = path.join(tmpRoot, 'restored');   // 恢复目标（全新目录，与源完全无关）
const RESTORED_OUT = path.join(RESTORED, 'Keepsake');

let backupDir = null;
let manifest = null;
let origChecksums = null;   // fixture rp -> {size, sha256, kind}
let origDbStats = null;     // db 名 -> dbRowCounts

(async () => {
  // ① 1000 条夹具生成
  await T('① 夹具生成 1000 条', async () => {
    const t0 = Date.now();
    const g = fx.generate(SRC, { count: 1000, seed: 42, reset: true });
    assert.strictEqual(g.ok, true);
    assert.strictEqual(g.count, 1000);
    const chk = fx.readChecksums(SRC);
    origChecksums = new Map();
    for (const f of chk.files) origChecksums.set(f.rp, f);
    assert.ok(origChecksums.size > 1000, '夹具文件数应 > 1000，实际 ' + origChecksums.size);
    console.log('  夹具文件数=' + origChecksums.size + ' 体积=' + (g.totalBytes / 1048576).toFixed(1) + 'MB 生成耗时=' + (Date.now() - t0) + 'ms');
  });

  // ② 全量备份（含媒体/转写/缩略图）
  await T('② 全量备份（含媒体/转写/缩略图）+ 自检通过', async () => {
    const t0 = Date.now();
    const r = await bc.createBackup({
      userDataDir: SRC, outDir: OUT, destRoot: BACKUPS, label: 'w1-e2e-1000',
      include: { media: true, transcripts: true, thumbnails: true }, keepN: 3,
    });
    assert.strictEqual(r.ok, true, '备份失败: ' + (r.reason || '') + ' ' + JSON.stringify(r.warnings || []));
    backupDir = r.backupDir;
    manifest = r.manifest;
    const v = bc.verifyBackup(backupDir);
    assert.strictEqual(v.ok, true, '备份校验失败: ' + JSON.stringify(v.errors.slice(0, 3)));
    assert.ok(manifest.totals.files > 1000, '备份文件数应 > 1000，实际 ' + manifest.totals.files);
    assert.strictEqual(manifest.dbs.length, 5, '应含 5 个 DB 快照，实际 ' + manifest.dbs.length);
    // 媒体 sidecar（.nfo / .info.json / meta.json / index.html）随 media 一并纳入，保证恢复后归档目录与源一致
    const sidecars = manifest.files.filter(f => /^media\/.*\.(nfo|html|json)$/.test(f.path));
    assert.ok(sidecars.length > 0, '备份应包含媒体 sidecar（.nfo/.json/.html）');
    console.log('  备份文件数=' + manifest.totals.files + ' 体积=' + (manifest.totals.bytes / 1048576).toFixed(1) + 'MB DB=' + manifest.dbs.length + ' sidecar=' + sidecars.length + ' 耗时=' + (Date.now() - t0) + 'ms');
  });

  // ③ 排除项：凭据不进备份且 excluded 有记录
  await T('③ 凭据 cookies.enc 不进备份；excluded 有记录', async () => {
    assert.ok(!manifest.files.some(f => /cookies\.enc$/.test(f.path)), 'cookies.enc 不应在备份条目里');
    assert.ok(manifest.excluded.some(x => x.path === 'cookies.enc'), 'excluded 应记录 cookies.enc');
    assert.ok(!fs.existsSync(path.join(backupDir, 'files', 'cookies.enc')), '备份目录不应存在 cookies.enc');
  });

  // ④ 记录原始 DB 行数后，删除整个源数据目录（模拟删安装/数据目录）
  await T('④ 记录原始 DB 行数并删除源目录（模拟删安装/数据目录）', async () => {
    origDbStats = {};
    for (const d of manifest.dbs) {
      const p = path.join(SRC, d.name);
      assert.ok(fs.existsSync(p), '源 DB 应存在: ' + d.name);
      origDbStats[d.name] = dbRowCounts(p);
    }
    fs.rmSync(SRC, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(SRC), false, '源目录应已被删除');
    assert.strictEqual(fs.existsSync(OUT), false, '媒体归档根应已被删除');
  });

  // ⑤ 恢复到全新目录
  await T('⑤ restoreBackup 恢复到全新目录成功', async () => {
    const t0 = Date.now();
    const r = await bc.restoreBackup(backupDir, { targetUserDataDir: RESTORED, targetOutDir: RESTORED_OUT });
    assert.strictEqual(r.ok, true, '恢复失败: ' + (r.reason || ''));
    assert.strictEqual(r.restored.files, manifest.totals.files, '恢复文件数=' + r.restored.files + ' 应等于备份清单 ' + manifest.totals.files);
    assert.strictEqual(r.restored.bytes, manifest.totals.bytes, '恢复字节数应等于备份清单');
    console.log('  恢复文件数=' + r.restored.files + ' 耗时=' + (Date.now() - t0) + 'ms；警告=' + JSON.stringify(r.warnings));
  });

  // ⑥ 逐文件存在 + sha256 一致（相对备份清单），并与夹具原始校验值交叉比对
  await T('⑥ 恢复后逐文件存在 + sha256 与备份清单/夹具原始值一致', async () => {
    let restoredChecked = 0, crossChecked = 0;
    const missing = [], badHash = [], badCross = [];
    for (const entry of manifest.files) {
      const rel = entry.path;
      let target, origRp = null;
      if (rel.startsWith('files/dbs/')) { target = path.join(RESTORED, rel.slice('files/dbs/'.length)); origRp = rel.slice('files/dbs/'.length); }
      else if (rel.startsWith('files/')) { target = path.join(RESTORED, rel.slice('files/'.length)); origRp = rel.slice('files/'.length); }
      else if (rel.startsWith('thumbnails/')) { target = path.join(RESTORED, rel); origRp = rel; }
      else if (rel.startsWith('media/') || rel.startsWith('transcripts/')) { target = path.join(RESTORED_OUT, rel.slice(rel.indexOf('/') + 1)); origRp = 'Keepsake/' + rel.slice(rel.indexOf('/') + 1); }
      else { missing.push('unknown-entry:' + rel); continue; }
      if (!fs.existsSync(target)) { missing.push(rel); continue; }
      const h = sha256file(target);
      if (h !== entry.sha256) badHash.push(rel);
      restoredChecked++;
      // 交叉比对：DB 走行数（见⑦）、settings 可能被脱敏；其余文件应与夹具原始哈希一致
      if (origRp && origRp !== 'settings.json' && !rel.startsWith('files/dbs/')) {
        const orig = origChecksums.get(origRp);
        if (!orig) badCross.push('no-orig:' + origRp);
        else if (orig.sha256 !== h) badCross.push(origRp);
        else crossChecked++;
      }
    }
    assert.deepStrictEqual(missing.slice(0, 5), [], '缺失文件 ' + missing.length + ' 个');
    assert.deepStrictEqual(badHash.slice(0, 5), [], '哈希不符 ' + badHash.length + ' 个');
    assert.deepStrictEqual(badCross.slice(0, 5), [], '与夹具原始哈希不一致 ' + badCross.length + ' 个');
    assert.ok(crossChecked > 900, '交叉比对文件数应 > 900，实际 ' + crossChecked);
    console.log('  逐文件哈希复核=' + restoredChecked + ' 交叉比对夹具原始哈希=' + crossChecked);
  });

  // ⑦ DB 恢复到 userData 根（不是 dbs/ 子目录），行数与 integrity_check 一致
  await T('⑦ 恢复后的 5 个 DB 在 userData 根、行数一致、integrity_check=ok', async () => {
    assert.ok(!fs.existsSync(path.join(RESTORED, 'dbs')), '恢复后不应出现 dbs/ 子目录');
    for (const d of manifest.dbs) {
      const p = path.join(RESTORED, d.name);
      assert.ok(fs.existsSync(p), '恢复后缺 DB: ' + d.name);
      const now = dbRowCounts(p);
      assert.deepStrictEqual(now.tables, origDbStats[d.name].tables, d.name + ' 行数不一致');
      assert.strictEqual(now.integrity, 'ok', d.name + ' integrity_check=' + now.integrity);
    }
    // 全文索引 DB 可用：抽查 docs 行数与夹具清单一致
    const ti = dbRowCounts(path.join(RESTORED, 'text-index.db'));
    assert.ok(ti.tables.docs > 0 && ti.tables.postings > 0, 'text-index.db 应有 docs/postings 行');
  });

  // ⑧ 恢复产物不包含被排除项；settings 为合法 JSON 且不含明文 AI Key
  await T('⑧ 恢复产物不含 cookies.enc / logs / engines；settings.json 合法且无明文密钥', async () => {
    assert.ok(!fs.existsSync(path.join(RESTORED, 'cookies.enc')), '恢复后不应有 cookies.enc');
    assert.ok(!fs.existsSync(path.join(RESTORED, 'logs')), '恢复后不应有 logs/');
    assert.ok(!fs.existsSync(path.join(RESTORED, 'engines')), '恢复后不应有 engines/');
    const s = JSON.parse(fs.readFileSync(path.join(RESTORED, 'settings.json'), 'utf-8'));
    assert.ok(typeof s === 'object' && s !== null);
    assert.ok(!Object.prototype.hasOwnProperty.call(s, 'aiKey'), 'settings 不应含 aiKey');
    assert.ok(s.outDir, 'settings.outDir 应存在');
  });

  // ⑨ 列表：1 份有效备份；暂存区无残留
  await T('⑨ listBackups 识别 1 份有效备份，且无 .restore-* 暂存残留', async () => {
    const list = bc.listBackups(BACKUPS);
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].manifestOk, true);
    assert.strictEqual(list[0].dir, backupDir);
    const residue = fs.readdirSync(tmpRoot).filter(n => n.startsWith('.restore-'));
    assert.deepStrictEqual(residue, [], '恢复成功后不得残留暂存目录: ' + residue.join(','));
  });

  await T('⑩ 清理临时目录', async () => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(tmpRoot), false);
  });

  console.log('----\nv07-backup-restore-e2e: ' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.log('FAIL | 未捕获异常 - ' + (e && e.message));
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e2) {}
  process.exit(1);
});