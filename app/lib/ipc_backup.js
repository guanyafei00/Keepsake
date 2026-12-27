// V07-01 W2：备份中心 IPC 层（backup:* 六通道 + backup:progress 事件 + 失败通知接线）
// 纯 Node 模块（不 require electron），main.js 通过 configure 注入 { win, dialog, userData, settings, toastMsg, notifyTray, pushEvent, log }。
// 安全边界（W2 spec D-011）：
//   - 备份根 = settings.backupDir（非空）否则 <userData 同级>/Keepsake-backups；校验/恢复的备份包必须位于备份根内，或经 backup:pickDir('restoreSource') 选定；
//   - 恢复目标必须经 backup:pickDir('restoreTarget') 选定并记账，renderer 直传的任意路径一律拒绝；与运行中 userData/outDir 重叠（相等/包含/被包含）的目标一律拒绝；
//   - 同一时刻只允许一个备份或恢复任务（单飞锁，闭包内状态，registerIpc 每次全新）。
'use strict';

const fs = require('fs');
const path = require('path');
const settings = require('./settings');
const backupCenter = require('./backup_center');

const { isSameOrInside } = backupCenter;
const DEFAULT_ROOT_NAME = 'Keepsake-backups';
const PICK_TITLES = {
  backupRoot: '选择备份保存目录',
  restoreSource: '选择备份包所在文件夹（内含 manifest.json）',
  restoreTarget: '选择恢复位置（请选一个新文件夹，不要选正在使用的数据目录）',
};

let _ctx = null;
function configure(fn) { _ctx = typeof fn === 'function' ? fn : null; }
function ctx() { try { return (_ctx && _ctx()) || {}; } catch (e) { return {}; } }

function defaultBackupRoot(userData) { return path.join(path.dirname(userData), DEFAULT_ROOT_NAME); }

// 生效备份根：settings.backupDir 非空用它，否则默认 <userData 同级>/Keepsake-backups
function resolveBackupRoot() {
  const c = ctx();
  const raw = settings.get().backupDir;
  const dir = (typeof raw === 'string' && raw.trim()) ? raw.trim() : '';
  if (dir) return path.resolve(dir);
  if (!c.userData) return '';
  return path.resolve(defaultBackupRoot(c.userData));
}

// 与正在使用的目录（userData / 归档 outDir）重叠：相等、在其内部、或其祖先
function overlapsLive(dir) {
  const c = ctx();
  const pairs = [];
  if (c.userData) pairs.push(path.resolve(c.userData));
  const outDir = settings.get().outDir;
  if (outDir) pairs.push(path.resolve(outDir));
  for (const live of pairs) {
    if (isSameOrInside(dir, live) || isSameOrInside(live, dir)) return true;
  }
  return false;
}

function trimManifest(m) {
  if (!m || typeof m !== 'object') return null;
  return {
    schemaVersion: m.schemaVersion,
    createdAt: m.createdAt || '',
    appVersion: m.appVersion || '',
    label: m.label || '',
    totals: m.totals || null,
    include: m.include || null,
  };
}

// 失败通知正文脱敏（W2 审核 axis2 D-01）：toast/托盘/手机推送不泄露本机绝对路径——
// 备份根/数据目录/归档目录整段替换为占位符，其余盘符绝对路径只留末段；
// log.warn 保留全量原文（本地日志文件，排查需要完整路径）。
function redactReason(reason) {
  let s = String(reason || '');
  const pairs = [];
  try {
    const root = resolveBackupRoot();
    if (root && root.length > 3) pairs.push([root, '<备份目录>']);
  } catch (e) { /* 取不到备份根就跳过该替换 */ }
  const c = ctx();
  if (c.userData) { const ud = path.resolve(c.userData); if (ud.length > 3) pairs.push([ud, '<数据目录>']); }
  try {
    const od = settings.get().outDir;
    if (od) { const r = path.resolve(od); if (r.length > 3) pairs.push([r, '<归档目录>']); }
  } catch (e) { /* 取不到 outDir 就跳过 */ }
  for (const [p, label] of pairs) {
    try {
      const re = new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      s = s.replace(re, label);
    } catch (e) { /* 单条替换失败不影响整体 */ }
  }
  // 残余的盘符绝对路径 / 常见 POSIX 绝对路径只留末段（通知里不需要完整路径）
  s = s.replace(/[A-Za-z]:[\\/][^\s'"，。；)]*/g, (m) => '<…>/' + (m.split(/[\\/]/).filter(Boolean).pop() || m));
  s = s.replace(/\/(?:Users|home|tmp|var|private)\/[^\s'"，。；)]*/g, (m) => '<…>/' + (m.split('/').filter(Boolean).pop() || m));
  return s;
}

// 单通道失败通知（B-05 闭环）：各出口独立 try/catch，任一抛错不得影响主流程返回
function reportFailure(kind, reason) {
  const c = ctx();
  const full = String(reason || '未知原因');
  const why = redactReason(full).slice(0, 300);
  try { if (c.log && typeof c.log.warn === 'function') c.log.warn('backup', '[' + kind + '失败] ' + full.slice(0, 300)); } catch (e) { /* 日志失败不影响返回 */ }
  try { if (typeof c.toastMsg === 'function') c.toastMsg(kind + '失败：' + why); } catch (e) { /* 前台提示失败不影响返回 */ }
  try { if (typeof c.notifyTray === 'function') c.notifyTray('Keepsake ' + kind + '失败', why); } catch (e) { /* 系统通知失败不影响返回 */ }
  try {
    if (typeof c.pushEvent === 'function') {
      const pr = c.pushEvent('backupFailed', 'Keepsake ' + kind + '失败', why);
      if (pr && typeof pr.catch === 'function') pr.catch(() => { /* 远程推送失败静默 */ });
    }
  } catch (e) { /* 远程推送失败不影响返回 */ }
}

function sendProgress(op, pr) {
  try {
    const c = ctx();
    if (!c.win || c.win.isDestroyed()) return;
    c.win.webContents.send('backup:progress', {
      op,
      phase: (pr && pr.phase) || '',
      current: (pr && pr.current) || 0,
      total: (pr && pr.total) || 0,
      path: (pr && typeof pr.path === 'string') ? pr.path : '',
    });
  } catch (e) { /* 进度推送失败不影响任务 */ }
}

function normKeep(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(30, Math.max(1, Math.round(n)));
}

// backup:setConfig 的目录校验：空串=默认；非空须绝对路径、无控制字符、≤400 字符、不与 userData/outDir 重叠、可写
function validateBackupDirInput(raw) {
  if (raw === undefined || raw === null) return { ok: true, dir: '' };
  if (typeof raw !== 'string') return { ok: false, reason: '备份目录必须是文本路径' };
  const s = raw.trim();
  if (!s) return { ok: true, dir: '' };
  if (/[\u0000-\u001f\u007f]/.test(s)) return { ok: false, reason: '备份目录含非法控制字符' };
  if (s.length > 400) return { ok: false, reason: '备份目录过长（最多 400 字符）' };
  if (!path.isAbsolute(s)) return { ok: false, reason: '备份目录必须是绝对路径（如 D:\\KeepsakeBackups）' };
  // UNC（\\server\share\…）与本地盘符无可靠等价映射，重叠闸可能被 \\localhost\c$\… 绕过——一律拒绝
  if (/^\\\\/.test(s)) return { ok: false, reason: '备份目录不支持网络路径（UNC），请选本机磁盘目录' };
  const dir = path.resolve(s);
  const c = ctx();
  const ud = c.userData ? path.resolve(c.userData) : '';
  if (ud && (isSameOrInside(dir, ud) || isSameOrInside(ud, dir))) return { ok: false, reason: '备份目录不能与数据目录重叠（相等或互相包含），请选一个独立目录' };
  const outDir = settings.get().outDir;
  if (outDir) {
    const od = path.resolve(outDir);
    if (isSameOrInside(dir, od) || isSameOrInside(od, dir)) return { ok: false, reason: '备份目录不能与归档下载目录重叠（相等或互相包含），请选一个独立目录' };
  }
  const v = settings.validateDir(dir);
  if (!v.ok) return { ok: false, reason: '备份目录不可写: ' + String(v.reason || '').slice(0, 100) };
  return { ok: true, dir };
}

function registerIpc(ipcMain) {
  // 闭包内状态：registerIpc 每次调用全新（便于测试）
  let busy = null;                       // 'backup' | 'restore' | null
  const approvedSources = new Set();     // 经 pickDir('restoreSource') 选定的外部备份包目录
  const approvedTargets = new Set();     // 经 pickDir('restoreTarget') 选定的恢复目标目录

  function authorizePackageDir(rawDir) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) return { ok: false, reason: '缺少备份包目录' };
    const dir = path.resolve(rawDir);
    if (approvedSources.has(dir)) return { ok: true, dir };
    const root = resolveBackupRoot();
    if (root && dir !== root && isSameOrInside(dir, root)) return { ok: true, dir };
    return { ok: false, reason: '未授权的备份目录：只能校验/恢复备份根目录内的备份包，或先通过“从文件夹选择备份包”选定' };
  }

  ipcMain.handle('backup:setConfig', (e, cfg) => {
    try {
      const p = (cfg && typeof cfg === 'object') ? cfg : {};
      const v = validateBackupDirInput(p.dir);
      if (!v.ok) return { ok: false, reason: v.reason };
      const keepN = normKeep(p.keepN, 5);
      const r = settings.set({
        backupDir: v.dir,
        backupRetentionCount: keepN,
        backupIncludeMedia: !!p.includeMedia,
        backupIncludeAsr: !!p.includeAsr,
        backupIncludeThumbs: !!p.includeThumbs,
      });
      if (r._saveOk === false) return { ok: false, reason: '保存失败：' + (r._saveError || '未知错误') };
      const g = settings.get();
      return {
        ok: true,
        backupDir: g.backupDir,
        backupRetentionCount: g.backupRetentionCount,
        backupIncludeMedia: !!g.backupIncludeMedia,
        backupIncludeAsr: !!g.backupIncludeAsr,
        backupIncludeThumbs: !!g.backupIncludeThumbs,
        effectiveDir: resolveBackupRoot(),
      };
    } catch (err) {
      return { ok: false, reason: '备份设置保存异常: ' + String((err && err.message) || err).slice(0, 120) };
    }
  });

  ipcMain.handle('backup:pickDir', async (e, payload) => {
    try {
      const purpose = payload && payload.purpose;
      if (typeof purpose !== 'string' || !Object.prototype.hasOwnProperty.call(PICK_TITLES, purpose)) return { ok: false, reason: '未知的目录选择用途' };
      const c = ctx();
      if (!c.dialog || typeof c.dialog.showOpenDialog !== 'function') return { ok: false, reason: '当前环境不支持目录选择' };
      let defaultPath = '';
      if (purpose === 'restoreTarget') defaultPath = c.userData ? path.dirname(c.userData) : '';
      else defaultPath = resolveBackupRoot();
      try { if (c.win && !c.win.isDestroyed()) { c.win.show(); c.win.focus(); } } catch (er) { /* 窗口唤起失败不影响对话框 */ }
      const r = await c.dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: PICK_TITLES[purpose], defaultPath });
      if (!r || r.canceled || !Array.isArray(r.filePaths) || !r.filePaths.length) return { ok: false, cancel: true, reason: '已取消' };
      const picked = path.resolve(String(r.filePaths[0]));
      // UNC 与本地盘符无可靠等价映射，恢复目标走 UNC 可绕过 overlapsLive 撞到运行中 userData——除 restoreSource（只读备份包）外一律拒
      if (purpose !== 'restoreSource' && /^\\\\/.test(picked)) return { ok: false, reason: '不支持网络路径（UNC），请选本机磁盘目录' };
      if (purpose === 'restoreSource') { approvedSources.add(picked); return { ok: true, path: picked }; }
      if (purpose === 'restoreTarget') {
        if (overlapsLive(picked)) return { ok: false, reason: '不能选择正在使用的数据目录（或其上级/下级目录），请另选一个新文件夹' };
        approvedTargets.add(picked);
        return { ok: true, path: picked };
      }
      return { ok: true, path: picked };
    } catch (err) {
      return { ok: false, reason: '选择目录失败: ' + String((err && err.message) || err).slice(0, 120) };
    }
  });

  ipcMain.handle('backup:list', (e, payload) => {
    try {
      const effective = resolveBackupRoot();
      let destRoot = effective;
      const asked = payload && payload.destRoot;
      if (asked !== undefined && asked !== null && asked !== '') {
        if (typeof asked !== 'string') return { ok: false, reason: '备份目录参数非法', backups: [], destRoot: '' };
        const given = path.resolve(asked);
        if (given !== effective && !approvedSources.has(given)) return { ok: false, reason: '未授权的备份目录', backups: [], destRoot: given };
        destRoot = given;
      }
      const exists = !!destRoot && fs.existsSync(destRoot);
      let backups = [];
      if (destRoot) {
        try { backups = backupCenter.listBackups(destRoot); }
        catch (err) { return { ok: false, reason: '读取备份目录失败: ' + String((err && err.message) || err).slice(0, 100), backups: [], destRoot }; }
      }
      const warnings = exists ? [] : ['备份目录尚未创建，首次备份时自动创建'];
      return {
        ok: true,
        destRoot,
        backups: backups.map(b => ({ dir: b.dir, label: b.label || '', createdAt: b.createdAt || '', totals: b.totals || { files: 0, bytes: 0 }, manifestOk: !!b.manifestOk })),
        warnings,
      };
    } catch (err) {
      return { ok: false, reason: '列出备份失败: ' + String((err && err.message) || err).slice(0, 120), backups: [], destRoot: '' };
    }
  });

  ipcMain.handle('backup:verify', (e, payload) => {
    try {
      const a = authorizePackageDir(payload && payload.backupDir);
      if (!a.ok) return { ok: false, reason: a.reason, errors: [], manifest: null };
      const v = backupCenter.verifyBackup(a.dir);
      if (!v || !v.ok) {
        const errs = (v && Array.isArray(v.errors)) ? v.errors : [];
        return { ok: false, reason: '备份校验未通过（' + errs.length + ' 项）', errors: errs, manifest: null };
      }
      return { ok: true, errors: [], manifest: trimManifest(v.manifest) };
    } catch (err) {
      return { ok: false, reason: '校验异常: ' + String((err && err.message) || err).slice(0, 120), errors: [], manifest: null };
    }
  });

  ipcMain.handle('backup:create', async (e, payload) => {
    if (busy) return { ok: false, reason: '已有备份或恢复任务进行中，请稍候', warnings: [] };
    busy = 'backup';
    const p = (payload && typeof payload === 'object') ? payload : {};
    let notified = false;
    try {
      const c = ctx();
      if (!c.userData) { const why = '缺少数据目录信息'; reportFailure('备份', why); return { ok: false, reason: why, warnings: [] }; }
      const s = settings.get();
      const inc = (p.include && typeof p.include === 'object') ? p.include : null;
      const include = {
        media: inc ? !!inc.media : !!s.backupIncludeMedia,
        transcripts: inc ? !!inc.transcripts : !!s.backupIncludeAsr,
        thumbnails: inc ? !!inc.thumbnails : !!s.backupIncludeThumbs,
      };
      const keepN = p.keepN !== undefined ? normKeep(p.keepN, s.backupRetentionCount) : normKeep(s.backupRetentionCount, 5);
      const destRoot = resolveBackupRoot();
      const r = await backupCenter.createBackup({
        userDataDir: c.userData,
        outDir: s.outDir,
        destRoot,
        include,
        keepN,
        label: p.label,
        onNotify: (ev) => {
          if (ev && ev.event === 'backup:failed') { notified = true; reportFailure('备份', String(ev.message || '未知原因')); }
        },
        onProgress: (pr) => sendProgress('backup', pr),
      });
      if (r && r.ok) {
        const m = r.manifest || {};
        return {
          ok: true,
          backupDir: r.backupDir,
          createdAt: m.createdAt || '',
          appVersion: m.appVersion || '',
          label: m.label || '',
          include: m.include || include,
          totals: m.totals || { files: 0, bytes: 0, dbFiles: 0, dbBytes: 0 },
          warnings: Array.isArray(r.warnings) ? r.warnings : [],
        };
      }
      const reason = (r && r.reason) || '备份失败（未知原因）';
      if (!notified) reportFailure('备份', reason);
      return { ok: false, reason, warnings: (r && r.warnings) || [] };
    } catch (err) {
      const reason = '备份异常: ' + String((err && err.message) || err).slice(0, 160);
      if (!notified) reportFailure('备份', reason);
      return { ok: false, reason, warnings: [] };
    } finally { busy = null; }
  });

  ipcMain.handle('backup:restore', async (e, payload) => {
    if (busy) return { ok: false, reason: '已有备份或恢复任务进行中，请稍候', warnings: [] };
    busy = 'restore';
    const p = (payload && typeof payload === 'object') ? payload : {};
    const reject = (why) => { reportFailure('恢复', why); return { ok: false, reason: why, warnings: [] }; };
    try {
      const a = authorizePackageDir(p.backupDir);
      if (!a.ok) return reject(a.reason);
      if (typeof p.targetUserDataDir !== 'string' || !p.targetUserDataDir.trim()) return reject('缺少恢复目标目录');
      const target = path.resolve(p.targetUserDataDir);
      if (!approvedTargets.has(target)) return reject('恢复目标须先通过“选择恢复位置”选定');
      if (overlapsLive(target)) return reject('恢复目标不能与正在使用的数据目录重叠，请另选一个新文件夹');
      let targetOutDir;
      if (p.targetOutDir !== undefined && p.targetOutDir !== null && p.targetOutDir !== '') {
        if (typeof p.targetOutDir !== 'string') return reject('恢复归档目录参数非法');
        targetOutDir = path.resolve(p.targetOutDir);
        const insideTarget = targetOutDir !== target && isSameOrInside(targetOutDir, target);
        if (!insideTarget && !approvedTargets.has(targetOutDir)) return reject('恢复归档目录必须位于所选恢复位置之内');
        if (overlapsLive(targetOutDir)) return reject('恢复归档目录不能与正在使用的目录重叠，请另选');
      }
      const overwrite = p.overwrite === true;
      const r = await backupCenter.restoreBackup(a.dir, Object.assign(
        { targetUserDataDir: target, overwrite, onProgress: (pr) => sendProgress('restore', pr) },
        targetOutDir ? { targetOutDir } : {}
      ));
      if (r && r.ok) {
        return { ok: true, restored: r.restored, rollback: r.rollback || { userDataDir: null, outDir: null }, warnings: r.warnings || [] };
      }
      const reason = (r && r.reason) || '恢复失败（未知原因）';
      return reject(reason);
    } catch (err) {
      return reject('恢复异常: ' + String((err && err.message) || err).slice(0, 160));
    } finally { busy = null; }
  });
}

module.exports = { configure, registerIpc, resolveBackupRoot };