'use strict';
// V07-01 备份中心（W1 最小闭环）：整库快照备份 / 校验 / 恢复 / 轮转。
// 与 ./backup.js（迁移包：settings/subs/sourceIndex JSON 导出导入）语义不同，互不复用。
// 纯 Node 可测：不依赖 Electron；SQLite 走 node:sqlite 在线备份 API。
//
// 核心 API：
//   createBackup({ userDataDir, outDir, destRoot, label, include, keepN, onNotify })
//   verifyBackup(backupDir) -> { ok, errors, manifest }
//   restoreBackup(backupDir, { targetUserDataDir, targetOutDir, overwrite })
//   listBackups(destRoot)
//   rotateBackups(destRoot, { keepN })
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { stripBom } = require('./jsonfile');
const { stripProxyCreds } = require('./backup');

const SCHEMA_VERSION = 1;

// userData 根默认纳入的 JSON 快照（SQLite 驱动下的回滚快照）
const JSON_FILES = [
  'settings.json', 'subs.json', 'source-index.json', 'archive-manifest.json', 'tasks.json',
  'site-state.json', 'weread-state.json', 'mpadmin-state.json', 'remote-rules.json', 'text-index.json',
];
// SQLite 数据库（WAL）；存在才快照，缺失按 JSON 驱动/空库处理
const DB_FILES = ['tasks.db', 'subs.db', 'source-index.db', 'text-index.db', 'library-cache.db'];
// 凭据密文/明文：任何开关下都不进备份
const CREDENTIAL_FILES = ['cookies.enc', 'pixiv-auth.enc', 'gdl-pixiv.enc', 'cookies.txt', 'pixiv-auth.json', 'gdl-pixiv.json'];
// 整子树排除：引擎/模型二进制、运行临时区、日志、浏览器本地存储
const EXCLUDED_DIRS = ['engines', 'asr-models', 'work', 'logs', 'Local Storage'];
const MEDIA_EXT = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.mp3', '.m4a', '.opus', '.wav', '.flac', '.jpg', '.jpeg', '.png', '.gif', '.webp'];
const TRANSCRIPT_EXT = ['.srt', '.txt', '.md'];
// 媒体/图文条目的 sidecar（.nfo、.info.json、meta.json、index.html）随 media 一并纳入，保证恢复后归档目录与源一致
const SIDECAR_EXT = ['.nfo', '.json', '.html'];
const MAX_REL_PATH = 1024;
const TMP_TAIL_RE = /\.tmp-/; // jsonfile 原子写临时件命名：<file>.tmp-<pid>-<hex>

// ---- 基础工具 ----

function sha256File(p) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

function rand6() { return crypto.randomBytes(4).toString('hex').slice(0, 6); }

function timestampTag(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

// 路径安全闸：拒绝绝对路径、盘符、UNC、.. 段、NUL、超长。返回 true=安全相对路径。
function safeRelPath(rp) {
  if (typeof rp !== 'string' || !rp || rp.length > MAX_REL_PATH) return false;
  if (rp.includes('\0')) return false;
  if (path.isAbsolute(rp) || /^[a-zA-Z]:/.test(rp) || /^[\\/]/.test(rp)) return false;
  if (/^\\\\/.test(rp)) return false;
  const segs = rp.split(/[\\/]/);
  return !segs.includes('..');
}

function normalizeRel(rp) { return rp.split(path.sep).join('/'); }

// child 与 parent 相等或位于其内（均 path.resolve 后按段比较）
// W2 审核 axis2 A-01/A-02：win32/darwin 默认文件系统大小写不敏感，仅大小写不同的
// 两个路径指向同一目录——折叠大小写后再比较，防「C:\USERS\X」绕过重叠闸。
// darwin（APFS 默认不敏感）同口径；误折叠只会在大小写敏感 FS 上过严拒绝（fail-safe 方向）。
// 对抗探针第二轮：仅折叠大小写仍可被绕过——Windows 把「尾部点/空格」「8.3 短名
// （APPA~1）」「\\?\ 设备前缀」都指到同一目录。canon 用 fs.realpathSync.native
// （GetFinalPathNameByHandle：展开 8.3/剥 \\?\ 前缀）+ 最深存在祖先回退（备份根常
// 尚未创建）；不存在段逐段剥尾部点/空格（Win32 创建时本来就会剥）。UNC（\\server\…）
// 与本地盘符的等价映射不展开，由调用方 validateBackupDirInput 显式拒绝 UNC。
const PATH_CASE_FOLD = process.platform === 'win32' || process.platform === 'darwin';
function canonPath(p) {
  let x = path.resolve(String(p));
  try {
    x = fs.realpathSync.native(x);
  } catch (e) {
    // 目标不存在（备份根首次使用是常态）：对最深的存在祖先 realpath，失败的段逐段记下再拼回
    const tail = [];
    let cur = x;
    for (;;) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.push(path.basename(cur));   // 先记当前失败段，再对父级试探 realpath
      try { cur = fs.realpathSync.native(parent); break; }
      catch (e2) { cur = parent; }
    }
    x = path.resolve(cur, ...tail.reverse().map(s => s.replace(/[. ]+$/, '')));
  }
  if (/^\\\\\?\\/.test(x)) x = x.slice(4);   // 剥 \\?\ 设备前缀（realpath 输出可能带）
  return PATH_CASE_FOLD ? x.toLowerCase() : x;
}
function isSameOrInside(child, parent) {
  const c = canonPath(child);
  const p = canonPath(parent);
  if (c === p) return true;
  const rel = path.relative(p, c);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isRuntimeArtifact(name) {
  return name.endsWith('.db-wal') || name.endsWith('.db-shm') || TMP_TAIL_RE.test(name) || name.endsWith('.bak');
}

// 复用 jsonfile 口径先剥 BOM 再解析
function readJsonSafe(p) {
  return JSON.parse(stripBom(fs.readFileSync(p, 'utf-8')));
}

function pkgVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8')).version || ''; } catch (e) { return ''; }
}

function dirBytes(dir) {
  let total = 0;
  try {
    for (const f of collectDirFiles(dir, '')) { try { total += fs.statSync(f.abs).size; } catch (e) { /* 并发删除则跳过 */ } }
  } catch (e) { /* 目录不可读按 0 计 */ }
  return total;
}

function notify(onNotify, ev) {
  try {
    if (typeof onNotify === 'function') onNotify(ev);
    else console.warn('[backup_center]', ev.event, ev.message);
  } catch (e) { /* 通知回调自身不得打断主流程 */ }
}

// 进度上报（W2）：同一阶段内节流 ≥100ms，阶段切换/prepare/done 必发；回调抛错不影响任务；
// path 只传相对路径或空串（不把绝对路径送进 UI 事件）。
const PROGRESS_MIN_MS = 100;
function makeProgress(onProgress) {
  if (typeof onProgress !== 'function') return () => {};
  let lastAt = 0, lastPhase = '';
  return (phase, current, total, relPath) => {
    const now = Date.now();
    const must = phase === 'prepare' || phase === 'done' || phase !== lastPhase;
    if (!must && now - lastAt < PROGRESS_MIN_MS) return;
    lastAt = now; lastPhase = phase;
    try {
      onProgress({ phase, current: current || 0, total: total || 0, path: typeof relPath === 'string' ? relPath : '' });
    } catch (e) { /* 进度回调抛错不得影响任务 */ }
  };
}

// 设置敏感键剥离：aiKey / 密文或带凭据的代理 / 通知 token 与 webhookUrl。
// 与 ./backup.js 的脱敏口径对齐；被剥离键逐条进 manifest.excluded。
function sanitizeSettings(raw) {
  const excluded = [];
  const clean = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? { ...raw } : {};
  const drop = (key, kind, reason) => { delete clean[key]; excluded.push({ path: 'settings.' + key, kind, reason }); };

  if (clean.aiKey !== undefined) drop('aiKey', 'secret-key', 'AI Key 密文跨机不可解，剥离不备份');
  if (clean.proxy !== undefined) {
    // 与 ./backup.js stripProxyCreds 同口径：密文 / scheme 内嵌 user:pass / 无 scheme 含 @ / 敏感 query 参数都视为带凭据；非字符串形态保守丢弃
    const rawProxy = clean.proxy;
    let hasCred = typeof rawProxy !== 'string';
    if (!hasCred && rawProxy) {
      if (rawProxy.startsWith('enc:v1:')) hasCred = true;
      else if (/:\/\/[^/@]+:[^/@]+@/.test(rawProxy)) hasCred = true;
      else { try { hasCred = stripProxyCreds(rawProxy) !== rawProxy; } catch (e) { hasCred = rawProxy.includes('@'); } }
    }
    if (hasCred) drop('proxy', 'secret-key', '代理为密文或含内嵌凭据，剥离不备份');
  }
  if (clean.notifyRemote && typeof clean.notifyRemote === 'object' && !Array.isArray(clean.notifyRemote)) {
    const nr = { ...clean.notifyRemote };
    if (nr.token !== undefined) { delete nr.token; excluded.push({ path: 'settings.notifyRemote.token', kind: 'secret-key', reason: '通知渠道凭据不随备份带走' }); }
    if (nr.webhookUrl !== undefined) { delete nr.webhookUrl; excluded.push({ path: 'settings.notifyRemote.webhookUrl', kind: 'secret-key', reason: 'Webhook 地址可能含密钥路径，剥离不备份' }); }
    clean.notifyRemote = nr;
  }
  return { clean, excluded };
}

// ---- SQLite 在线备份 ----

function sqliteNs() {
  try { return require('node:sqlite'); } catch (e) { return null; }
}

// 在线备份：源库只读第二连接 → 产物单文件 .db；WAL 已提交事务进入快照。
// 产物落盘后跑 integrity_check；非 ok 视为该库备份失败。
// 源库先验头：0 字节 / 非 SQLite 头（崩溃残留典型损坏态）按损坏失败，避免把空壳当有效库带走。
async function snapshotDb(srcDb, destDb) {
  const ns = sqliteNs();
  if (!ns || !ns.DatabaseSync) throw new Error('node:sqlite 不可用（需 Node≥22）');
  let st;
  try { st = fs.statSync(srcDb); } catch (e) { throw new Error('源库不可读: ' + e.message); }
  if (!st.size || st.size < 16) throw new Error('源库为空或损坏（' + st.size + ' 字节，缺 SQLite 文件头）');
  const head = Buffer.alloc(16);
  const hfd = fs.openSync(srcDb, 'r');
  let hn = 0;
  try { hn = fs.readSync(hfd, head, 0, 16, 0); } finally { fs.closeSync(hfd); }
  if (hn < 16 || head.toString('latin1') !== 'SQLite format 3\0') throw new Error('源库缺 SQLite 文件头，视为损坏');
  fs.mkdirSync(path.dirname(destDb), { recursive: true });
  let src;
  try {
    src = new ns.DatabaseSync(srcDb, { readOnly: true });
  } catch (e) { throw new Error('打开源库失败: ' + e.message); }
  try {
    if (typeof ns.backup === 'function') {
      await ns.backup(src, destDb);
    } else {
      // 回落：VACUUM INTO（文件名不能参数绑定，字符串内嵌并转义）
      const q = "VACUUM INTO '" + destDb.replace(/'/g, "''") + "'";
      src.exec(q);
    }
  } finally { src.close(); }
  let chk;
  try { chk = new ns.DatabaseSync(destDb, { readOnly: true }); }
  catch (e) { throw new Error('打开备份产物失败: ' + e.message); }
  try {
    const row = chk.prepare('PRAGMA integrity_check').get();
    const integ = String((row && row.integrity_check) || '').toLowerCase();
    if (integ !== 'ok') throw new Error('数据库 integrity_check 未通过: ' + integ);
  } finally { chk.close(); }
}

// ---- 备份 ----

function classifyOutFile(name) {
  const ext = path.extname(name).toLowerCase();
  if (MEDIA_EXT.includes(ext)) return 'media';
  if (SIDECAR_EXT.includes(ext)) return 'media'; // sidecar（.nfo/.info.json/meta.json/index.html）随 media 一起纳入
  if (TRANSCRIPT_EXT.includes(ext)) return 'transcripts';
  return null;
}

// skip(ent, rel)：返回 true 的条目跳过不遍历（用于 outDir 的凭据/排除目录/备份目录过滤）；符号链接一律不跟随
function collectDirFiles(dir, relBase, skip) {
  const out = [];
  const walk = (cur, rel) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const r = rel ? rel + '/' + ent.name : ent.name;
      const p = path.join(cur, ent.name);
      if (skip && skip(ent, r)) continue;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) walk(p, r);
      else out.push({ rel: r, abs: p });
    }
  };
  walk(dir, relBase || '');
  return out;
}

async function createBackup(opts = {}) {
  const onNotify = opts.onNotify;
  const fail = (reason) => {
    notify(onNotify, { level: 'error', event: 'backup:failed', message: reason, detail: { stage: 'createBackup' } });
    return { ok: false, reason, warnings: [] };
  };

  const userDataDir = opts.userDataDir;
  const destRoot = opts.destRoot;
  if (typeof userDataDir !== 'string' || !userDataDir) return fail('缺少 userDataDir 参数');
  if (typeof destRoot !== 'string' || !destRoot) return fail('缺少 destRoot 参数');

  const rawInc = (opts.include && typeof opts.include === 'object') ? opts.include : {};
  const include = { media: !!rawInc.media, transcripts: !!rawInc.transcripts, thumbnails: !!rawInc.thumbnails };
  const keepN = Math.max(1, Math.min(100, Math.round(Number(opts.keepN) || 5)));
  const warnings = [];

  // 源目录存在性/可读性
  if (!fs.existsSync(userDataDir) || !fs.statSync(userDataDir).isDirectory()) {
    return fail('源 userData 目录不存在或不可读: ' + path.basename(userDataDir));
  }
  // 路径关系闸：备份目标不得与源目录/归档目录重叠（相等或互为祖先/后代），否则会把历史备份卷进新备份或互相污染
  if (isSameOrInside(destRoot, userDataDir) || isSameOrInside(userDataDir, destRoot)) {
    return fail('备份目标目录不能与 userData 目录重叠（相等/包含），请换一个独立的备份目录');
  }
  if (opts.outDir && (isSameOrInside(destRoot, opts.outDir) || isSameOrInside(opts.outDir, destRoot))) {
    return fail('备份目标目录不能与归档输出目录(outDir)重叠（相等/包含），请换一个独立的备份目录');
  }
  // 目标根目录可写性：创建后落一个探针文件
  try {
    fs.mkdirSync(destRoot, { recursive: true });
    const probe = path.join(destRoot, '.write-probe-' + rand6());
    fs.writeFileSync(probe, 'x');
    fs.unlinkSync(probe);
  } catch (e) {
    return fail('备份目标目录不可写: ' + String(e.message || e).slice(0, 120));
  }

  const backupDir = path.join(destRoot, 'backup-' + timestampTag(new Date()) + '-' + rand6());
  const filesRoot = path.join(backupDir, 'files');
  const excluded = [];
  const files = [];
  const dbs = [];
  const progress = makeProgress(opts.onProgress);
  progress('prepare', 0, 0, '');

  // 进度总数预估（只用于显示 current/total）：白名单 JSON + 缩略图 + outDir 可纳入文件 + DB 快照
  let copyTotal = 0, copyDone = 0, dbTotal = 0, dbDone = 0;
  for (const n of JSON_FILES) if (fs.existsSync(path.join(userDataDir, n))) copyTotal++;
  if (include.thumbnails) { const th = path.join(userDataDir, 'thumbnails'); if (fs.existsSync(th)) { try { copyTotal += collectDirFiles(th, '').length; } catch (e) { /* 计数失败不影响主流程 */ } } }
  if ((include.media || include.transcripts) && opts.outDir && fs.existsSync(opts.outDir)) {
    try {
      copyTotal += collectDirFiles(opts.outDir, '', (ent) => {
        if (CREDENTIAL_FILES.includes(ent.name)) return true;
        if (ent.isDirectory() && (EXCLUDED_DIRS.includes(ent.name) || ent.name.startsWith('backup-'))) return true;
        if (!ent.isDirectory() && isRuntimeArtifact(ent.name)) return true;
        return false;
      }).length;
    } catch (e) { /* 计数失败不影响主流程 */ }
  }
  dbTotal = DB_FILES.filter(n => fs.existsSync(path.join(userDataDir, n))).length;

  const recordExcluded = (p, kind, reason) => excluded.push({ path: normalizeRel(p), kind, reason });

  const addFileEntry = (absPath, relPath, stat) => {
    const bytes = stat.size;
    const entry = { path: normalizeRel(relPath), bytes, sha256: sha256File(absPath), mtime: Math.round(stat.mtimeMs) };
    files.push(entry);
    return entry;
  };

  try {
    // 1) userData 根：JSON 快照 + 数据库 + 凭据/目录排除
    let rootSkipped = 0;
    for (const ent of fs.readdirSync(userDataDir, { withFileTypes: true })) {
      const name = ent.name;
      const abs = path.join(userDataDir, name);
      if (ent.isDirectory()) {
        if (EXCLUDED_DIRS.includes(name)) { recordExcluded(name + '/', 'binary-dir', '运行态/二进制目录默认排除: ' + name); continue; }
        if (include.thumbnails && name === 'thumbnails') {
          for (const f of collectDirFiles(abs, 'thumbnails')) {
            const dest = path.join(backupDir, f.rel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(f.abs, dest);
            addFileEntry(f.abs, f.rel, fs.statSync(f.abs));
            progress('copy', ++copyDone, copyTotal, f.rel);
          }
        } else {
          recordExcluded(name + '/', 'unlisted-dir', '未列入备份白名单的目录，默认排除: ' + name);
          rootSkipped++;
        }
        continue;
      }
      if (CREDENTIAL_FILES.includes(name)) { recordExcluded(name, 'credential', '机器绑定凭据密文/明文，备份默认不带出'); continue; }
      if (isRuntimeArtifact(name)) {
        recordExcluded(name, 'runtime-artifact', '运行态/回滚临时文件，不进备份'); continue;
      }
      if (DB_FILES.includes(name)) continue; // 数据库单独快照
      if (JSON_FILES.includes(name)) continue; // 白名单 JSON 下方处理
      recordExcluded(name, 'unlisted-file', '未列入备份白名单的根文件，默认排除');
      rootSkipped++;
    }
    if (rootSkipped) warnings.push('userData 根有 ' + rootSkipped + ' 个未列入白名单的条目，未纳入备份（见 manifest.excluded）');

    // 1a) JSON 快照（settings 剥离敏感键）
    for (const name of JSON_FILES) {
      const abs = path.join(userDataDir, name);
      if (!fs.existsSync(abs)) continue;
      const dest = path.join(filesRoot, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (name === 'settings.json') {
        let raw;
        try { raw = readJsonSafe(abs); } catch (e) { throw new Error('settings.json 解析失败: ' + e.message); }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          // 源设置已是异常形态：不清空成 {}，原样备份并告警（其中不存在可剥离的键）
          warnings.push('settings.json 不是对象形态，已原样备份未做脱敏剥离');
          fs.copyFileSync(abs, dest);
        } else {
          const { clean, excluded: ex } = sanitizeSettings(raw);
          for (const x of ex) excluded.push(x);
          fs.writeFileSync(dest, JSON.stringify(clean, null, 2));
        }
      } else {
        fs.copyFileSync(abs, dest);
      }
      addFileEntry(dest, 'files/' + name, fs.statSync(dest));
      progress('copy', ++copyDone, copyTotal, 'files/' + name);
    }

    // 1b) SQLite 在线快照
    for (const name of DB_FILES) {
      const abs = path.join(userDataDir, name);
      if (!fs.existsSync(abs)) continue;
      const dest = path.join(filesRoot, 'dbs', name);
      await snapshotDb(abs, dest);
      const stat = fs.statSync(dest);
      const entry = { name, path: normalizeRel(path.join('files', 'dbs', name)), snapshotMethod: 'sqlite-online-backup', bytes: stat.size, sha256: sha256File(dest), mtime: Math.round(stat.mtimeMs), integrityCheck: 'ok' };
      dbs.push(entry);
      files.push({ path: entry.path, bytes: entry.bytes, sha256: entry.sha256, mtime: entry.mtime });
      progress('db', ++dbDone, dbTotal, 'files/dbs/' + name);
    }

    // 2) outDir：媒体 / 转写 / sidecar 按开关分类纳入；复用根层排除口径（凭据、排除目录、运行态文件、备份目录、符号链接一律不跟随）
    const outDir = opts.outDir;
    if ((include.media || include.transcripts) && outDir) {
      if (!fs.existsSync(outDir)) {
        warnings.push('outDir 不存在，媒体/转写未纳入备份: ' + path.basename(outDir));
      } else {
        let skipped = 0, outCredSkipped = 0;
        const outSkip = (ent, rel) => {
          if (CREDENTIAL_FILES.includes(ent.name)) { recordExcluded('outDir/' + rel, 'credential', '归档目录中的凭据文件，备份默认不带出'); outCredSkipped++; return true; }
          if (ent.isDirectory() && (EXCLUDED_DIRS.includes(ent.name) || ent.name.startsWith('backup-'))) return true;
          if (!ent.isDirectory() && isRuntimeArtifact(ent.name)) return true;
          return false;
        };
        for (const f of collectDirFiles(outDir, '', outSkip)) {
          const kind = classifyOutFile(path.basename(f.rel));
          if (!kind) { skipped++; continue; }
          if (kind === 'media' && !include.media) continue;
          if (kind === 'transcripts' && !include.transcripts) continue;
          const dest = path.join(backupDir, kind, f.rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(f.abs, dest);
          addFileEntry(f.abs, kind + '/' + f.rel, fs.statSync(f.abs));
          progress('copy', ++copyDone, copyTotal, kind + '/' + f.rel);
        }
        if (skipped) warnings.push('outDir 有 ' + skipped + ' 个文件既非媒体也非转写/sidecar，未纳入备份');
        if (outCredSkipped) warnings.push('outDir 有 ' + outCredSkipped + ' 个凭据文件已排除，未纳入备份');
      }
    }

    // 3) manifest 原子落盘
    const safeLabel = typeof opts.label === 'string' ? opts.label.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200) : '';
    const manifest = {
      schemaVersion: SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      appVersion: opts.appVersion || pkgVersion(),
      label: safeLabel,
      machine: { platform: process.platform, arch: process.arch },
      source: { userDataDir: normalizeRel(userDataDir), outDir: outDir ? normalizeRel(outDir) : null },
      include,
      files,
      dbs,
      totals: { files: files.length, bytes: files.reduce((s, f) => s + f.bytes, 0), dbFiles: dbs.length, dbBytes: dbs.reduce((s, d) => s + d.bytes, 0) },
      excluded,
      warnings,
    };
    const manifestPath = path.join(backupDir, 'manifest.json');
    const tmp = manifestPath + '.tmp-' + rand6();
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
    fs.renameSync(tmp, manifestPath);

    // 4) 自检：不过则清理半成品，按失败处理
    progress('verify', 0, 1, '');
    const v = verifyBackup(backupDir);
    if (!v.ok) {
      fs.rmSync(backupDir, { recursive: true, force: true });
      return fail('备份自检未通过: ' + v.errors.map(e => e.path + ' ' + e.reason).slice(0, 3).join('; '));
    }

    // 5) 成功后轮转
    progress('rotate', 0, 1, '');
    try { rotateBackups(destRoot, { keepN }); } catch (e) { warnings.push('轮转清理失败: ' + String(e.message || e).slice(0, 100)); }

    const totalEntries = files.length;
    progress('done', totalEntries, totalEntries, '');
    return { ok: true, backupDir, manifest, warnings };
  } catch (e) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch (e2) {}
    return fail('备份过程异常: ' + String(e.message || e).slice(0, 160));
  }
}

// ---- 校验 ----

function verifyBackup(backupDir) {
  const errors = [];
  let manifest = null;
  if (typeof backupDir !== 'string' || !fs.existsSync(backupDir)) {
    return { ok: false, errors: [{ path: '', reason: 'missing' }], manifest: null };
  }
  const manifestPath = path.join(backupDir, 'manifest.json');
  try {
    manifest = readJsonSafe(manifestPath);
  } catch (e) {
    return { ok: false, errors: [{ path: 'manifest.json', reason: 'manifest-unparseable: ' + String(e.message || e).slice(0, 80) }], manifest: null };
  }
  if (!manifest || manifest.schemaVersion !== SCHEMA_VERSION) {
    errors.push({ path: 'manifest.json', reason: 'schema-unsupported' });
    return { ok: false, errors, manifest };
  }
  for (const entry of manifest.files || []) {
    if (!safeRelPath(entry.path)) { errors.push({ path: entry.path, reason: 'unsafe-path' }); continue; }
    const abs = path.join(backupDir, entry.path);
    if (!fs.existsSync(abs)) { errors.push({ path: entry.path, reason: 'missing' }); continue; }
    const stat = fs.statSync(abs);
    if (entry.bytes !== stat.size) { errors.push({ path: entry.path, reason: 'size-mismatch: ' + stat.size + ' != ' + entry.bytes }); continue; }
    const actual = sha256File(abs);
    if (actual !== entry.sha256) errors.push({ path: entry.path, reason: 'hash-mismatch' });
  }
  // DB 交叉一致 + 完整性复检：dbs[] 需与 files[] 同哈希，且产物库能过 integrity_check（防"哈希一致但库已坏"漏检）
  const fileByPath = new Map((manifest.files || []).map(f => [f.path, f]));
  for (const d of manifest.dbs || []) {
    const f = d && fileByPath.get(d.path);
    if (!d || !safeRelPath(d.path)) { errors.push({ path: (d && d.path) || '', reason: 'unsafe-path' }); continue; }
    if (!f) { errors.push({ path: d.path, reason: 'db-missing-in-files' }); continue; }
    if (f.bytes !== d.bytes || f.sha256 !== d.sha256) { errors.push({ path: d.path, reason: 'db-mismatch' }); continue; }
    const abs = path.join(backupDir, d.path);
    if (!fs.existsSync(abs)) continue; // 已在 files 循环报 missing
    const integ = integrityCheckCopy(abs);
    if (integ !== 'ok') errors.push({ path: d.path, reason: 'db-integrity-failed: ' + integ });
  }
  return { ok: errors.length === 0, errors, manifest };
}

// 副本上跑 PRAGMA integrity_check（避免在备份目录里打开 WAL 库产生 -wal/-shm 侧车）
function integrityCheckCopy(dbPath) {
  const ns = sqliteNs();
  if (!ns || !ns.DatabaseSync) return 'sqlite-unavailable';
  const tmp = path.join(os.tmpdir(), 'ks-bc-chk-' + process.pid + '-' + rand6() + '.db');
  try {
    fs.copyFileSync(dbPath, tmp);
    const db = new ns.DatabaseSync(tmp, { readOnly: true });
    try {
      const row = db.prepare('PRAGMA integrity_check').get();
      const v = String((row && row.integrity_check) || '').toLowerCase();
      return v || 'unknown';
    } finally { db.close(); }
  } catch (e) {
    return 'error: ' + String((e && e.message) || e).slice(0, 80);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch (e) { /* 清理失败可忽略 */ }
    try { fs.rmSync(tmp + '-wal', { force: true }); } catch (e) { /* 清理失败可忽略 */ }
    try { fs.rmSync(tmp + '-shm', { force: true }); } catch (e) { /* 清理失败可忽略 */ }
  }
}

// ---- 恢复 ----

// 备份内相对路径 → 恢复目标内相对路径（DB 从 files/dbs/ 还原到 userData 根）
function restoreRel(rel) {
  if (rel.startsWith('files/dbs/')) return rel.slice('files/dbs/'.length);
  if (rel.startsWith('files/')) return rel.slice('files/'.length);
  return rel;
}

function entryTarget(entry, udDir, outDir) {
  const rel = entry.path;
  if (rel.startsWith('files/') || rel.startsWith('thumbnails/')) return path.join(udDir, restoreRel(rel));
  return path.join(outDir, rel.slice(rel.indexOf('/') + 1));
}

function copyEntryToStaging(backupDir, entry, stagingUd, stagingOut) {
  const rel = entry.path;
  if (!safeRelPath(rel)) throw new Error('unsafe-path: ' + rel);
  const abs = path.join(backupDir, rel);
  if (rel.startsWith('files/')) {
    const dest = path.join(stagingUd, restoreRel(rel));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(abs, dest);
  } else if (rel.startsWith('thumbnails/')) {
    const dest = path.join(stagingUd, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(abs, dest);
  } else if (rel.startsWith('media/') || rel.startsWith('transcripts/')) {
    const dest = path.join(stagingOut, rel.slice(rel.indexOf('/') + 1));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(abs, dest);
  } else {
    throw new Error('unknown manifest entry: ' + rel);
  }
}

async function restoreBackup(backupDir, opts = {}) {
  const fail = (reason) => ({ ok: false, reason, warnings: [] });
  const progress = makeProgress(opts.onProgress);
  progress('verify', 0, 1, '');
  const v = verifyBackup(backupDir);
  if (!v.ok) return fail('备份校验未通过，中止恢复: ' + v.errors.map(e => e.path + ' ' + e.reason).slice(0, 3).join('; '));
  const manifest = v.manifest;
  const allEntries = manifest.files || [];
  const totalEntries = allEntries.length;

  const targetUserDataDir = opts.targetUserDataDir;
  if (typeof targetUserDataDir !== 'string' || !targetUserDataDir) return fail('缺少 targetUserDataDir 参数');
  const targetOutDir = opts.targetOutDir || path.join(targetUserDataDir, 'Keepsake');
  const warnings = [];

  // 路径安全闸 0：恢复目标与备份包目录不得重叠（相等/包含），否则恢复会把备份包自毁或写进备份包
  if (isSameOrInside(targetUserDataDir, backupDir) || isSameOrInside(backupDir, targetUserDataDir)) {
    return fail('恢复目标目录与备份包目录重叠（相等/包含），拒绝恢复以免破坏备份包');
  }
  if (isSameOrInside(targetOutDir, backupDir) || isSameOrInside(backupDir, targetOutDir)) {
    return fail('恢复目标归档目录与备份包目录重叠，拒绝恢复以免破坏备份包');
  }
  if (path.resolve(targetOutDir) === path.resolve(targetUserDataDir) || isSameOrInside(targetUserDataDir, targetOutDir)) {
    return fail('targetOutDir 不能等于或包含 targetUserDataDir');
  }

  // 路径安全闸 1：manifest 全部条目先过一遍，任一违规整体拒绝
  for (const entry of manifest.files || []) {
    if (!safeRelPath(entry.path)) return fail('manifest 含不安全路径条目，拒绝恢复: ' + entry.path);
  }

  // 前置校验：目标非空且不允许覆盖 → 在动暂存区之前就拒绝
  const udExists = fs.existsSync(targetUserDataDir);
  const udNonEmpty = udExists && fs.readdirSync(targetUserDataDir).length > 0;
  const outInsideUd = isSameOrInside(targetOutDir, targetUserDataDir);
  const outNonEmpty = !outInsideUd && fs.existsSync(targetOutDir) && fs.readdirSync(targetOutDir).length > 0;
  if ((udNonEmpty || outNonEmpty) && opts.overwrite === false) return fail('目标目录非空且未允许覆盖，中止恢复');

  const parent = path.dirname(targetUserDataDir);
  fs.mkdirSync(parent, { recursive: true });
  // 暂存区一律放在 parent（两个目标目录之外）：原先 stagingOut 取 dirname(targetOutDir)，
  // 当 targetOutDir 位于 targetUserDataDir 内（默认 targetUserDataDir/Keepsake）时会把暂存目录
  // 建进目标目录，导致"目标非空"误判回滚点改名把暂存区一起带走（W1 1000 条 E2E 实测暴露）。
  const stagingUd = path.join(parent, '.restore-tmp-' + rand6());
  const stagingOut = path.join(parent, '.restore-out-' + rand6());
  const cleanupStaging = () => {
    try { fs.rmSync(stagingUd, { recursive: true, force: true }); } catch (e2) { /* 清理失败可忽略 */ }
    try { fs.rmSync(stagingOut, { recursive: true, force: true }); } catch (e2) { /* 清理失败可忽略 */ }
  };

  try {
    // 1) 暂存区复制 + 哈希复核
    let stagedCount = 0;
    for (const entry of allEntries) { copyEntryToStaging(backupDir, entry, stagingUd, stagingOut); progress('stage', ++stagedCount, totalEntries, entry.path); }
    for (const entry of allEntries) {
      const staged = entryTarget(entry, stagingUd, stagingOut);
      if (!fs.existsSync(staged)) throw new Error('暂存区缺文件: ' + entry.path);
      if (fs.statSync(staged).size !== entry.bytes) throw new Error('暂存区字节数不符: ' + entry.path);
      if (sha256File(staged) !== entry.sha256) throw new Error('暂存区哈希不符: ' + entry.path);
    }

    // 2) 目标已存在且非空 → 先建回滚点（用户目录与归档目录对称处理；回滚点带随机后缀防同秒撞名）
    let rollbackUd = null, rollbackOut = null;
    const tag = timestampTag(new Date());
    if (udNonEmpty || outNonEmpty) progress('rollback', 0, 1, '');
    if (udNonEmpty) {
      rollbackUd = targetUserDataDir + '.rollback-' + tag + '-' + rand6();
      moveToRollback(targetUserDataDir, rollbackUd);
      warnings.push('恢复前已将现有目录备份到回滚点: ' + path.basename(rollbackUd));
    }
    if (outNonEmpty) {
      rollbackOut = targetOutDir + '.rollback-' + tag + '-' + rand6();
      moveToRollback(targetOutDir, rollbackOut);
      warnings.push('恢复前已将现有归档目录备份到回滚点: ' + path.basename(rollbackOut));
    }

    // 3) 切换暂存区 → 目标
    progress('switch', 0, 1, '');
    fs.mkdirSync(targetUserDataDir, { recursive: true });
    moveDir(stagingUd, targetUserDataDir);
    if (fs.existsSync(stagingOut) && fs.readdirSync(stagingOut).length) {
      fs.mkdirSync(targetOutDir, { recursive: true });
      moveDir(stagingOut, targetOutDir);
    }

    // 4) 目标侧复核
    let restoredFiles = 0, restoredBytes = 0;
    for (const entry of allEntries) {
      const staged = entryTarget(entry, targetUserDataDir, targetOutDir);
      if (!fs.existsSync(staged)) throw new Error('恢复后缺文件: ' + entry.path);
      if (sha256File(staged) !== entry.sha256) throw new Error('恢复后哈希不符: ' + entry.path);
      restoredFiles++;
      restoredBytes += entry.bytes;
      progress('recheck', restoredFiles, totalEntries, entry.path);
    }

    progress('done', totalEntries, totalEntries, '');
    return { ok: true, restored: { files: restoredFiles, bytes: restoredBytes }, rollback: { userDataDir: rollbackUd, outDir: rollbackOut }, warnings };
  } catch (e) {
    cleanupStaging();
    return fail('恢复失败: ' + String(e.message || e).slice(0, 160));
  }
}

// 目标目录整体挪到回滚点（同盘 rename 优先；跨盘回落为复制后清空）
function moveToRollback(srcDir, rollbackDir) {
  try {
    fs.renameSync(srcDir, rollbackDir);
  } catch (e) {
    fs.mkdirSync(rollbackDir, { recursive: true });
    for (const f of collectDirFiles(srcDir, '')) {
      const dest = path.join(rollbackDir, f.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(f.abs, dest);
    }
    fs.rmSync(srcDir, { recursive: true, force: true });
  }
}

function moveDir(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (e) {
    for (const f of collectDirFiles(from, '')) {
      const dest = path.join(to, f.rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(f.abs, dest);
    }
    fs.rmSync(from, { recursive: true, force: true });
  }
}

// ---- 列表与轮转 ----

function parseBackupDir(dir) {
  const manifestPath = path.join(dir, 'manifest.json');
  try {
    const manifest = readJsonSafe(manifestPath);
    return { manifestOk: true, manifest };
  } catch (e) {
    return { manifestOk: false, manifest: null };
  }
}

function listBackups(destRoot) {
  const out = [];
  if (typeof destRoot !== 'string' || !fs.existsSync(destRoot)) return out;
  for (const ent of fs.readdirSync(destRoot, { withFileTypes: true })) {
    if (!ent.isDirectory() || !ent.name.startsWith('backup-')) continue;
    const dir = path.join(destRoot, ent.name);
    const { manifestOk, manifest } = parseBackupDir(dir);
    out.push({
      dir,
      label: manifest && manifest.label || '',
      createdAt: (manifest && manifest.createdAt) || '',
      totals: (manifest && manifest.totals) || { files: 0, bytes: 0 },
      manifestOk,
    });
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return out;
}

function rotateBackups(destRoot, opts = {}) {
  const warnings = [];
  const keepN = Math.max(1, Math.min(100, Math.round(Number(opts.keepN) || 5)));
  if (typeof destRoot !== 'string' || !fs.existsSync(destRoot)) return { ok: false, kept: [], removed: [], broken: [], prunedBroken: [], warnings: ['备份根目录不存在'] };

  const all = listBackups(destRoot);
  const valid = all.filter(x => x.manifestOk);
  const broken = all.filter(x => !x.manifestOk);
  const kept = [], removed = [], prunedBroken = [];
  const brokenInfo = broken.map(x => ({ dir: x.dir, bytes: dirBytes(x.dir) }));

  // 损坏包默认不自动删除（可能还能人工抢救），只在结果里报出占用；显式传 pruneBroken:true 才清理
  if (opts.pruneBroken === true) {
    for (const b of broken) {
      try {
        fs.rmSync(b.dir, { recursive: true, force: true });
        prunedBroken.push(b.dir);
      } catch (e) {
        warnings.push('清理损坏备份失败: ' + path.basename(b.dir) + ' ' + String(e.message || e).slice(0, 80));
      }
    }
  }
  if (brokenInfo.length) warnings.push('发现 ' + brokenInfo.length + ' 个损坏的备份包（manifest 不可解析），默认保留未清理');

  // 最后一份有效备份硬保护：有效包只剩 1 份时一律不删
  if (valid.length <= 1) {
    return { ok: true, kept: valid.map(x => x.dir), removed, broken: brokenInfo, prunedBroken, warnings: warnings.concat(['仅一份有效备份，已保留']) };
  }
  valid.slice(keepN).forEach(x => {
    try {
      fs.rmSync(x.dir, { recursive: true, force: true });
      removed.push(x.dir);
    } catch (e) {
      warnings.push('删除旧备份失败: ' + path.basename(x.dir) + ' ' + String(e.message || e).slice(0, 80));
    }
  });
  valid.slice(0, keepN).forEach(x => kept.push(x.dir));
  return { ok: true, kept, removed, broken: brokenInfo, prunedBroken, warnings };
}

module.exports = {
  createBackup, verifyBackup, restoreBackup, listBackups, rotateBackups,
  // 辅助导出（W2 的 ipc_backup 层与测试复用）
  safeRelPath, sanitizeSettings, SCHEMA_VERSION, isSameOrInside,
};
