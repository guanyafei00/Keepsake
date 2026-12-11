// 受控浏览器 preload（审查第二批 P1-2）：归档/复制标记不可伪造通道。
// 旧实现靠页面主世界 window.__ksArchiveReq/__ksCopyUrl 标记轮询——白名单页面任意脚本
// 都能无点击置标记触发归档/劫持剪贴板。新通道三重闸：
//   ① 一次性 nonce：主进程经 IPC 只发给本 preload（闭包内，页面不可见），每次动作后轮换；
//   ② 可信点击武装：preload 在隔离世界 capture 监听 click，只有 isTrusted 的真实用户
//      点击落在浮条按钮上才武装对应动作（1.5s 内有效、一次一发）——页面脚本调用
//      bridge 或伪造 click（isTrusted=false）都过不了；
//   ③ 复制不传 URL：主进程直接取窗口当前 URL，页面无从塞任意链接进剪贴板。
const { contextBridge, ipcRenderer } = require('electron');

let nonce = null;
let armed = null;   // { type: 'archive'|'copy', at: number }

ipcRenderer.on('ks-embed:init', (_e, data) => {
  if (data && typeof data.nonce === 'string') nonce = data.nonce;
});

const BTN_TYPE = { 'keepsake-bar-btn': 'archive', 'keepsake-bar-copy': 'copy' };
try {
  document.addEventListener('click', (ev) => {
    if (!ev.isTrusted) return;
    const t = ev.target && ev.target.closest ? ev.target.closest('#keepsake-bar-btn,#keepsake-bar-copy') : null;
    if (t && BTN_TYPE[t.id]) armed = { type: BTN_TYPE[t.id], at: Date.now() };
  }, true);
} catch (e) {}

function act(type) {
  if (!nonce) return false;
  if (!armed || armed.type !== type || Date.now() - armed.at > 1500) return false;
  armed = null;   // 一次点击只发一发
  ipcRenderer.send('ks-embed:action', { type, nonce });
  return true;
}

contextBridge.exposeInMainWorld('__ksEmbed', {
  archive: () => act('archive'),
  copy: () => act('copy'),
});
