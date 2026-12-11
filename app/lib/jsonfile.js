// JSON 安全持久化（1.8 持久化失败显形与备份恢复）
//  - atomicWrite: tmp + fsync + rename 原子替换；替换前把上一代复制为 <file>.bak
//  - readJson/readJsonEx: 区分 ENOENT（首次启动，静默 fallback）/ 解析或类型损坏
//    （隔离 .bad-<ts> 并尝试 .bak 恢复）/ 权限等 IO 错误（绝不隔离原文件，显形 error）
//
// Windows 下 rename 目标被杀软/读取器瞬时占用时：rename 短重试 → copy 到第二 tmp
// 再 rename（最终切换仍原子）→ 全部失败才退化直接 copy。
const fs = require('fs');
const path = require('path');

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); return; } catch (e) {}
  const end = Date.now() + ms;
  while (Date.now() < end) { /* spin */ }
}

function fsyncFile(file) {
  // P3 Win fsync 空转：Windows FlushFileBuffers 要求写权限句柄，只读 fd 上 fsync 必失败被吞——
  // 先以 r+ 打开（本模块 fsync 的都是刚写完的自有文件），失败再回落 r（只读文件尽力而为）。
  let fd = null;
  try { fd = fs.openSync(file, 'r+'); } catch (e) { try { fd = fs.openSync(file, 'r'); } catch (e2) {} }
  if (fd === null) return;
  try { fs.fsyncSync(fd); } catch (e) { /* 部分 FS 不支持，best effort */ }
  finally { try { fs.closeSync(fd); } catch (e) {} }
}
// BOM 容忍：记事本/外部工具存的 UTF-8 BOM JSON 是合法数据，旧实现 JSON.parse 直接抛→隔离 .bad 误判损坏
const stripBom = t => (typeof t === 'string' && t.charCodeAt(0) === 0xFEFF) ? t.slice(1) : t;
// rename 带短重试（Windows 杀软/读取器瞬时占用）；返回是否成功
function renameRetry(from, to) {
  for (let i = 0; i < 3; i++) {
    try { fs.renameSync(from, to); return true; }
    catch (e) { if (i < 2) sleepSync(40 * (i + 1)); }
  }
  return false;
}
function fsyncDir(dir) {
  let fd = null;
  try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd); } catch (e) { /* Windows 目录 fsync 常不支持 */ }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} } }
}

const _degraded = new Set();   // 读 IO 错误的文件：禁止覆盖，防 fallback 空值放大成数据丢失
function isDegraded(file) { return _degraded.has(path.resolve(file)); }
function atomicWrite(file, data, opts) {
  if (!(opts && opts.force) && isDegraded(file)) {
    const e = new Error('数据文件读取失败已进入只读保护，拒绝覆盖: ' + file); e.code = 'KS_DEGRADED'; throw e;
  }
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fsyncFile(tmp);
  // 上一代备份：仅当现有文件是合法 JSON 时复制（损坏的现有文件不覆盖好备份；
  // 非 JSON 用途也走此路时 parse 失败即跳过备份，不影响主写）
  try {
    const cur = fs.readFileSync(file, 'utf-8');
    if (cur) {
      JSON.parse(stripBom(cur));
      // P3 .bak 原子化：先写 .bak.tmp + fsync 再 rename 切换——旧 copyFileSync 直写 .bak，
      // 复制中途崩溃/断电会把唯一好备份写成半截，下次恢复反而无 bak 可用。
      const bakTmp = file + '.bak.tmp';
      fs.copyFileSync(file, bakTmp);
      fsyncFile(bakTmp);
      if (!renameRetry(bakTmp, file + '.bak')) { try { fs.unlinkSync(bakTmp); } catch (e2) {} }
    }
  } catch (e) { /* 无现有文件/现有已损坏：保留旧 .bak 不动 */ }
  let lastErr = null;
  for (let i = 0; i < 3; i++) {
    try { fs.renameSync(tmp, file); fsyncDir(path.dirname(file)); return { ok: true }; }
    catch (e) { lastErr = e; if (i < 2) sleepSync(40 * (i + 1)); }
  }
  try {
    const tmp2 = file + '.tmp2';
    fs.copyFileSync(tmp, tmp2);
    fsyncFile(tmp2);
    for (let i = 0; i < 3; i++) {
      try { fs.renameSync(tmp2, file); try { fs.unlinkSync(tmp); } catch (e2) {} fsyncDir(path.dirname(file)); return { ok: true }; }
      catch (e) { lastErr = e; if (i < 2) sleepSync(40 * (i + 1)); }
    }
    fs.copyFileSync(tmp2, file);
    fsyncFile(file);
    try { fs.unlinkSync(tmp2); } catch (e2) {}
    try { fs.unlinkSync(tmp); } catch (e2) {}
    return { ok: true };
  } catch (e) {
    throw lastErr || e;
  }
}

// 返回 { value, error, recovered, quarantined }；error 为 null 表示干净读取/首次启动
function readJsonEx(file, fallback, validate) {
  const fb = () => (typeof fallback === 'function' ? fallback() : fallback);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (e) {
    if (e && e.code === 'ENOENT') { _degraded.delete(path.resolve(file)); return { value: fb(), error: null, recovered: false, quarantined: null }; }
    // 权限/IO 瞬时失败：不隔离、不清空，显形给调用方（数据仍在原地）；标记 degraded 禁止后续保存覆盖
    _degraded.add(path.resolve(file));
    return { value: fb(), error: e, recovered: false, quarantined: null };
  }
  try {
    const v = JSON.parse(stripBom(raw));
    if (validate && !validate(v)) throw new Error('type check failed');
    _degraded.delete(path.resolve(file));
    return { value: v, error: null, recovered: false, quarantined: null };
  } catch (e) {
    // 复审第三批 P3 陈旧 .bak 复活：正常上一代 .bak 与主文件在同一次
    // atomicWrite 内先后落盘，mtime 应几乎相等。若 .bak 明显旧于主文件
    // （主文件被其他路径多次改写、.bak 早已不是上一代），拿它恢复等于
    // 用陈旧数据覆盖新数据（已清除的密钥/已删订阅复活）。此时拒绝自动
    // 恢复：隔离损坏主文件、标记 degraded 阻止后续保存覆盖现场，
    // .bak 与 .bad 都保留供人工找回，错误显形给调用方。
    let mainMtime = null, bakMtime = null;
    try { mainMtime = fs.statSync(file).mtimeMs; } catch (e2) {}
    try { bakMtime = fs.statSync(file + '.bak').mtimeMs; } catch (e2) {}
    const staleBak = mainMtime !== null && bakMtime !== null && bakMtime < mainMtime - 5 * 60 * 1000;
    let quarantined = null;
    try { quarantined = file + '.bad-' + Date.now(); fs.renameSync(file, quarantined); } catch (e2) { quarantined = null; }
    if (staleBak) {
      _degraded.add(path.resolve(file));
      const err = new Error('数据文件损坏且备份明显陈旧（.bak 不是上一代），已拒绝用旧备份覆盖新数据；损坏文件与备份均已保留待人工恢复: ' + file);
      err.code = 'KS_STALE_BAK';
      return { value: fb(), error: err, recovered: false, quarantined, staleBak: true };
    }
    try {
      const bakRaw = fs.readFileSync(file + '.bak', 'utf-8');
      const bak = JSON.parse(stripBom(bakRaw));
      if (!validate || validate(bak)) {
        try { atomicWrite(file, bakRaw, { force: true }); _degraded.delete(path.resolve(file)); } catch (e2) { /* 恢复落盘失败不掩盖已恢复的值 */ }
        return { value: bak, error: e, recovered: true, quarantined };
      }
    } catch (e2) { /* 无可用备份 */ }
    return { value: fb(), error: e, recovered: false, quarantined };
  }
}

function readJson(file, fallback, validate) {
  const r = readJsonEx(file, fallback, validate);
  if (r.error) console.warn('[jsonfile] read fail:', file, r.error.message, r.recovered ? '(recovered from .bak)' : '');
  readJson.lastError = r.error || null;
  readJson.lastRecovered = !!r.recovered;
  return r.value;
}
readJson.lastError = null;
readJson.lastRecovered = false;

// 写 JSON 并返回结构化结果（不抛）：{ ok, error?, reason? }
function writeJson(file, value, pretty) {
  try {
    atomicWrite(file, JSON.stringify(value, null, pretty ? 2 : undefined));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e, reason: e && e.message };
  }
}

module.exports = { atomicWrite, readJson, readJsonEx, writeJson, isDegraded, stripBom };
