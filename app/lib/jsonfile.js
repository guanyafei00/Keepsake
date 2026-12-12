// JSON 安全持久化（1.8 持久化失败显形与备份恢复）
//  - atomicWrite: tmp + fsync + rename 原子替换；替换前把上一代复制为 <file>.bak
//  - readJson/readJsonEx: 区分 ENOENT（首次启动，静默 fallback）/ 解析或类型损坏
//    （隔离 .bad-<ts> 并尝试 .bak 恢复）/ 权限等 IO 错误（绝不隔离原文件，显形 error）
//
// Windows 下 rename 目标被杀软/读取器瞬时占用时：rename 短重试 → copy 到第二 tmp
// 再 rename（最终切换仍原子）→ 全部失败才退化直接 copy。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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

// degraded 注册表：读 IO 错误/陈旧 .bak 拒绝恢复的文件禁止覆盖，防 fallback
// 空值放大成数据丢失。P2 死锁显形：旧实现只有内部 Set——保存恒抛
// KS_DEGRADED、UI 无任何提示，用户只看到「设置存不上/订阅不更新」且无处置
// 入口（陈旧 .bak 场景主文件已被隔离、degraded 却永久阻止重建）。现登记
// 原因/时刻供设置页横幅显形，并提供 recoverDegraded 可恢复路径（见下）。
const _degraded = new Map();   // resolvedPath -> { file, reason, code, at, quarantined, state }
function markDegraded(file, err, quarantined) {
  const key = path.resolve(file);
  const prev = _degraded.get(key);
  if (prev && prev.state === 'recovered-pending-restart') return;   // 已恢复待重启不被后续读覆盖状态
  _degraded.set(key, {
    file: key, reason: String((err && err.message) || err || '读取失败').slice(0, 300),
    code: (err && err.code) || null, at: Date.now(), quarantined: quarantined || null,
    state: 'blocked',
  });
}
function isDegraded(file) { return _degraded.has(path.resolve(file)); }
function clearDegraded(file) {
  const cur = _degraded.get(path.resolve(file));
  if (cur && cur.state === 'recovered-pending-restart') return;   // 重启前不解除写保护
  _degraded.delete(path.resolve(file));
}
function degradedFiles() { return [..._degraded.values()].map(x => ({ ...x })); }

// 恢复事件注册表（P2 第四批⑧）：损坏恢复/回退此前全程静默——.bak 恢复
// 把数据回滚一代、无备份回退空值、写路径退化直写，用户全无感知，只
// 在事后发现「设置/订阅少了」。现每类事件登记（同文件同类去重计数），
// 经 settings.publicGet 透传设置页横幅 + 主进程启动 toast + 日志显形。
const _recoveryEvents = new Map();   // resolvedPath|kind -> { file, kind, at, quarantined, reason, count }
function noteRecovery(file, kind, detail) {
  const key = path.resolve(file) + '|' + kind;
  const prev = _recoveryEvents.get(key);
  if (prev) { prev.count++; prev.at = Date.now(); return prev; }
  const ev = {
    file: path.resolve(file), kind, at: Date.now(), count: 1,
    quarantined: (detail && detail.quarantined) || null,
    reason: detail && detail.reason ? String(detail.reason).slice(0, 300) : null,
  };
  _recoveryEvents.set(key, ev);
  console.warn('[jsonfile] recovery event:', kind, ev.file, ev.reason || '', ev.quarantined ? '(quarantined: ' + ev.quarantined + ')' : '');
  return ev;
}
function recoveryEvents() { return [..._recoveryEvents.values()].map(x => ({ ...x })); }
function clearRecoveryEvents() { _recoveryEvents.clear(); }
// 可恢复路径（P2）：①主文件现已可读（瞬时 IO 故障过去）→ 解除只读保护；
// ②主文件缺失/损坏但 .bak 可解析 → 现场另存 .bad-<ts> 后恢复 .bak 为主文件。
// 两路都标 recovered-pending-restart 并继续阻止保存：内存里是 fallback
// 空值，恢复后不重启就保存/退出刷盘会把刚恢复的数据再覆盖掉——调用方
// 须提示并重启应用重新加载。恢复不了（主+.bak 都不可读）保持 blocked。
function recoverDegraded(file, validate) {
  const key = path.resolve(file);
  const cur = _degraded.get(key);
  if (!cur) return { ok: false, reason: '该文件未处于只读保护状态' };
  if (cur.state === 'recovered-pending-restart')
    return { ok: true, action: cur.action || 'already-recovered', needRestart: true, quarantined: cur.quarantined };
  const tryParse = raw => {
    const v = JSON.parse(stripBom(raw));
    if (validate && !validate(v)) throw new Error('type check failed');
    return v;
  };
  let mainErr = null;
  try {
    tryParse(fs.readFileSync(key, 'utf-8'));
    _degraded.set(key, { ...cur, state: 'recovered-pending-restart', action: 'main-readable' });
    return { ok: true, action: 'main-readable', needRestart: true, quarantined: cur.quarantined };
  } catch (e) { mainErr = e; }
  let bakRaw = null;
  try { bakRaw = fs.readFileSync(key + '.bak', 'utf-8'); tryParse(bakRaw); }
  catch (e) {
    return { ok: false, reason: '主文件与备份均不可读（' + String(mainErr && mainErr.message || mainErr).slice(0, 120) + '），只读保护保持——请检查文件权限/磁盘后重试，或人工处理 ' + key + ' 与其 .bak/.bad 文件' };
  }
  let quarantined = cur.quarantined || null;
  try {
    if (fs.existsSync(key)) { quarantined = key + '.bad-' + Date.now(); fs.renameSync(key, quarantined); pruneQuarantine(key); }
    atomicWrite(key, bakRaw, { force: true });   // 主文件已让位，.bak 不会被覆盖
  } catch (e) {
    return { ok: false, reason: '恢复备份失败: ' + String(e.message || e).slice(0, 160) };
  }
  _degraded.set(key, { ...cur, state: 'recovered-pending-restart', action: 'restored-bak', quarantined });
  return { ok: true, action: 'restored-bak', needRestart: true, quarantined };
}
// P3 .bad-<ts> 永不清理：每数据文件只留最近 3 份隔离现场，更旧的删。
// 范围严格限定同目录同文件名前缀；.bak（上一代恢复锚）不在清理之列。
function pruneQuarantine(file, keep = 3) {
  let removed = 0;
  try {
    const dir = path.dirname(path.resolve(file));
    const prefix = path.basename(file) + '.bad-';
    const list = fs.readdirSync(dir).filter(f => f.startsWith(prefix))
      .map(f => { try { return { f, t: fs.statSync(path.join(dir, f)).mtimeMs }; } catch (e) { return null; } })
      .filter(Boolean).sort((a, b) => b.t - a.t);
    for (const o of list.slice(keep)) {
      try { fs.unlinkSync(path.join(dir, o.f)); removed++; } catch (e) {}
    }
  } catch (e) {}
  return removed;
}
const sha256Of = v => crypto.createHash('sha256').update(v).digest('hex');
// P3 陈旧 .bak mtime 误判：atomicWrite 写 .bak 时同步写配对元数据
// <file>.bak.meta.json {bakSha256, mainSha256, at}。恢复判定优先用
// 哈希配对：主文件被 touch/同步改 mtime 但内容哈希仍与元数据一致
// → .bak 确为上一代，可恢复；主文件内容与 mtime 都已越过元数据
// （被其他路径改写多代）→ 陈旧拒绝。无元数据（旧数据）回落 mtime 规则。
function writeBakMeta(file, bakRaw, mainData) {
  try {
    const meta = { v: 1, bakSha256: sha256Of(bakRaw), mainSha256: sha256Of(mainData), at: Date.now() };
    const tmp = file + '.bak.meta.tmp';
    fs.writeFileSync(tmp, JSON.stringify(meta));
    fsyncFile(tmp);
    if (!renameRetry(tmp, file + '.bak.meta.json')) { try { fs.unlinkSync(tmp); } catch (e) {} }
  } catch (e) { /* 元数据写失败回落 mtime 判定，不阻断主写 */ }
}
function atomicWrite(file, data, opts) {
  if (!(opts && opts.force) && isDegraded(file)) {
    const e = new Error('数据文件读取失败已进入只读保护，拒绝覆盖: ' + file); e.code = 'KS_DEGRADED'; throw e;
  }
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fsyncFile(tmp);
  // 上一代备份：仅当现有文件是合法 JSON 时复制（损坏的现有文件不覆盖好备份；
  // 非 JSON 用途也走此路时 parse 失败即跳过备份，不影响主写）
  let _bakRaw = null;
  try {
    const cur = fs.readFileSync(file, 'utf-8');
    if (cur) {
      JSON.parse(stripBom(cur));
      _bakRaw = cur;
      // P3 .bak 原子化：先写 .bak.tmp + fsync 再 rename 切换——旧 copyFileSync 直写 .bak，
      // 复制中途崩溃/断电会把唯一好备份写成半截，下次恢复反而无 bak 可用。
      const bakTmp = file + '.bak.tmp';
      fs.copyFileSync(file, bakTmp);
      fsyncFile(bakTmp);
      if (!renameRetry(bakTmp, file + '.bak')) { try { fs.unlinkSync(bakTmp); } catch (e2) {} }
    }
  } catch (e) {
    // 主文件缺失（如 .bak 恢复回写）：旧配对元数据失效，删除防误判陈旧
    if (e && e.code === 'ENOENT') { try { fs.unlinkSync(file + '.bak.meta.json'); } catch (e2) {} }
    /* 现有已损坏：保留旧 .bak 与配对元数据不动 */
  }
  const _done = () => { if (_bakRaw !== null) writeBakMeta(file, _bakRaw, data); return { ok: true }; };
  let lastErr = null;
  for (let i = 0; i < 3; i++) {
    try { fs.renameSync(tmp, file); fsyncDir(path.dirname(file)); return _done(); }
    catch (e) { lastErr = e; if (i < 2) sleepSync(40 * (i + 1)); }
  }
  try {
    const tmp2 = file + '.tmp2';
    fs.copyFileSync(tmp, tmp2);
    fsyncFile(tmp2);
    for (let i = 0; i < 3; i++) {
      try { fs.renameSync(tmp2, file); try { fs.unlinkSync(tmp); } catch (e2) {} fsyncDir(path.dirname(file)); return _done(); }
      catch (e) { lastErr = e; if (i < 2) sleepSync(40 * (i + 1)); }
    }
    fs.copyFileSync(tmp2, file);
    noteRecovery(file, 'write-fallback-copy', { reason: '原子替换失败，已退化为直接覆盖写入（断电窗口内可能写坏，下次启动将走备份恢复）' });
    fsyncFile(file);
    try { fs.unlinkSync(tmp2); } catch (e2) {}
    try { fs.unlinkSync(tmp); } catch (e2) {}
    return _done();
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
    if (e && e.code === 'ENOENT') { clearDegraded(file); return { value: fb(), error: null, recovered: false, quarantined: null }; }
    // 权限/IO 瞬时失败：不隔离、不清空，显形给调用方（数据仍在原地）；标记 degraded 禁止后续保存覆盖
    markDegraded(file, e);
    noteRecovery(file, 'io-error', { reason: e && e.message });
    return { value: fb(), error: e, recovered: false, quarantined: null };
  }
  try {
    const v = JSON.parse(stripBom(raw));
    if (validate && !validate(v)) throw new Error('type check failed');
    clearDegraded(file);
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
    let staleBak = mainMtime !== null && bakMtime !== null && bakMtime < mainMtime - 5 * 60 * 1000;
    // 配对元数据优先：哈希证明 .bak 是上一代且主文件未被改写多代时，
    // mtime 差异（touch/同步/时钟）不判陈旧；内容+mtime 双越界才陈旧。
    try {
      const meta = JSON.parse(fs.readFileSync(file + '.bak.meta.json', 'utf-8'));
      const bakRaw0 = fs.readFileSync(file + '.bak', 'utf-8');
      if (meta && meta.bakSha256 === sha256Of(bakRaw0)) {
        const mainSame = meta.mainSha256 === sha256Of(raw);
        const mainRewritten = !mainSame && mainMtime !== null && Number(meta.at) > 0 && mainMtime > Number(meta.at) + 5 * 60 * 1000;
        staleBak = mainRewritten;
      }
    } catch (e2) { /* 无元数据：mtime 规则兜底 */ }
    let quarantined = null;
    try { quarantined = file + '.bad-' + Date.now(); fs.renameSync(file, quarantined); pruneQuarantine(file); } catch (e2) { quarantined = null; }
    if (staleBak) {
      const err = new Error('数据文件损坏且备份明显陈旧（.bak 不是上一代），已拒绝用旧备份覆盖新数据；损坏文件与备份均已保留待人工恢复: ' + file);
      err.code = 'KS_STALE_BAK';
      markDegraded(file, err, quarantined);
      noteRecovery(file, 'stale-bak', { quarantined, reason: err.message });
      return { value: fb(), error: err, recovered: false, quarantined, staleBak: true };
    }
    try {
      const bakRaw = fs.readFileSync(file + '.bak', 'utf-8');
      const bak = JSON.parse(stripBom(bakRaw));
      if (!validate || validate(bak)) {
        let _restoreWriteOk = true;
        try { atomicWrite(file, bakRaw, { force: true }); clearDegraded(file); } catch (e2) { _restoreWriteOk = false; /* 恢复落盘失败不掩盖已恢复的值，但须显形 */ }
        noteRecovery(file, 'recovered-bak', { quarantined, reason: '主文件损坏，已用上一代备份恢复（最近一次改动可能丢失）' + (_restoreWriteOk ? '' : '；恢复内容回写主文件失败，重启后可能再次恢复') + '：' + e.message });
        return { value: bak, error: e, recovered: true, quarantined };
      }
    } catch (e2) { /* 无可用备份 */ }
    noteRecovery(file, 'corrupt-fallback', { quarantined, reason: '主文件损坏且无可用备份，已回退空值（损坏现场保留待人工找回）：' + e.message });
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

module.exports = { atomicWrite, pruneQuarantine, readJson, readJsonEx, writeJson, isDegraded, degradedFiles, recoverDegraded, stripBom, recoveryEvents, clearRecoveryEvents, noteRecovery };
