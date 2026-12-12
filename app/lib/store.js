// JSON 持久化：任务队列重启恢复 + 站点档位（策略层自持久化）
const fs = require('fs');
const path = require('path');
const { atomicWrite, readJson } = require('./jsonfile');

let tasksPath = null;
let _saveTimer = null;
let _pendingItems = null;
let _lastSaveError = null;
let _onSaveError = null;
let _retryTimer = null;
let _retryDelayMs = 5000;   // P3 保存失败重试退避：5s→15s→60s 封顶，成功复位
function onSaveError(cb) { _onSaveError = typeof cb === 'function' ? cb : null; }
function lastSaveError() { return _lastSaveError; }
function configure({ userData }) {
  tasksPath = path.join(userData, 'tasks.json');
}
function load() {
  // 必须是数组：损坏/类型不对时坏文件已被隔离为 .bad-*，返回空并让 save 重建
  return readJson(tasksPath, [], Array.isArray).filter(t => t && typeof t === 'object' && !Array.isArray(t) && t.id && t.url);
}
// 1s 防抖（下载高峰每次进度推送都全量同步写盘太重；flushNow 在退出前强制落盘
function save(items) {
  _pendingItems = items;
  if (_saveTimer) return { ok: true, deferred: true };
  _saveTimer = setTimeout(() => { _saveTimer = null; flushNow(); }, 1000);
  return { ok: true, deferred: true };
}
function flushNow() {
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  if (_pendingItems === null || !tasksPath) return { ok: true, noop: true };
  const items = _pendingItems;
  try {
    atomicWrite(tasksPath, JSON.stringify(items.map(({ _child, _wasActive, _files, _directReq, _articleCtl, _diskTimer, ...rest }) => rest)));
    _pendingItems = null;
    _lastSaveError = null;
    _retryDelayMs = 5000;
    if (_retryTimer) { clearTimeout(_retryTimer); _retryTimer = null; }
    return { ok: true };
  } catch (e) {
    // 1.8 失败显形：保留 pending 供下次 flush 重试，不逻辑清空
    // P3 队列保存失败无重试：旧实现只留 pending 等下一次状态变化/退出 flush，
    // 磁盘瞬时满/占用恢复后若队列静默，任务状态长期不落盘、崩溃即丢。
    // 现退避定时重试（unref 不拖住退出），新 save 覆盖 pending 后重试写最新态。
    _lastSaveError = e;
    console.warn('[store] save fail:', e.message);
    if (_onSaveError) { try { _onSaveError(e); } catch (e2) {} }
    if (!_retryTimer) {
      _retryTimer = setTimeout(() => { _retryTimer = null; flushNow(); }, _retryDelayMs);
      if (_retryTimer.unref) _retryTimer.unref();
      _retryDelayMs = Math.min(60000, _retryDelayMs * 3);
    }
    return { ok: false, error: e, reason: e.message };
  }
}

// #39 启动恢复判定（纯函数，便于单测）：
//   cleanExitFlagExists=true → 上次正常退出（调用方负责消费/清除标记），无需异常处理；
//   否则视为上次异常退出——tasks.json 有历史任务（非空）且存在未达终态任务时返回 abnormalExit=true，
//   由调用方把这些任务标记 interrupted 并弹恢复横幅。首次启动（无历史）/ 全部终态 → 均不提示。
// 注：上次遗留的 interrupted 状态任务（用户没恢复也没忽略）本轮同样计入，保持可恢复入口。
const NON_TERMINAL_STATUS = ['queued', 'downloading', 'held', 'interrupted'];
function startupRecovery({ cleanExitFlagExists, tasks }) {
  const list = Array.isArray(tasks) ? tasks : [];
  const interrupted = list.filter(t => t && NON_TERMINAL_STATUS.includes(t.status));
  return {
    abnormalExit: !cleanExitFlagExists && list.length > 0 && interrupted.length > 0,
    interrupted,   // 需标记 interrupted 的持久化任务引用（调用方按 id 定位）
    cleanExit: !!cleanExitFlagExists,
  };
}

module.exports = { configure, load, save, flushNow, startupRecovery, NON_TERMINAL_STATUS, onSaveError, lastSaveError };
