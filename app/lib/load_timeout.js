// loadURL 总超时：Electron loadURL 的 timeout 选项会被忽略，页面挂死时 Promise 永不
// settle → 检查链永久卡死（P2）。Promise.race 兜底：超时按「已尝试加载」继续后续
// 提取（与原 .catch(()=>{}) 语义一致），窗口由调用方 finally 销毁。
'use strict';
function loadWithTimeout(wc, url, ms = 30000) {
  let timer = null;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), ms); });
  return Promise.race([
    Promise.resolve().then(() => wc.loadURL(url)).then(() => 'loaded', () => 'error'),
    timeout,
  ]).finally(() => { if (timer) clearTimeout(timer); });
}
module.exports = { loadWithTimeout };
