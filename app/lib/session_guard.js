// 远程 session 权限闸（审查第二批 P1-1）：受控浏览器/登录窗/隐藏抓取窗里跑的是
// 第三方页面，Electron 未配置 handler 时自动批准全部权限请求（摄像头/麦克风/
// 定位/通知/剪贴板读…）。所有远程 partition 统一拒绝 request+check+device+
// display-media；确需放行时按 origin+permission 精确白名单加在此处，禁止整站放行。
const REMOTE_PARTITIONS = [
  'persist:channels',       // 微信视频号受控窗
  'persist:xhs',            // 小红书受控窗/订阅抓取/探测
  'persist:douyin',         // 抖音受控窗/捕获窗
  'persist:kuaishou',       // 快手受控窗/订阅抓取
  'persist:zhihu',          // 知乎受控窗/订阅抓取
  'persist:bilibili-login', // B 站登录窗
  'persist:weread',         // 微信读书（公众号追更）登录窗
  'persist:mp-admin',       // 公众号后台登录窗
  'persist:pixiv-login',    // Pixiv OAuth 授权窗
  'persist:pixiv',          // 历史遗留分区（登出清理引用），一并上闸
];

// 复审第三批 P3：权限全拒误伤受控窗复制——用户在受控窗里 Ctrl+C / 页面
// 「复制链接」走 clipboard-sanitized-write，全拒后复制静默失效。只放行
// 剪贴板「写」（用户主动复制的等价路径），clipboard-read 仍拒（防页面
// 静默读走用户剪贴板里的密码/链接）。其余权限维持全拒。
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write']);
// P3 剪贴板写无 origin 限制：旧实现远程 partition 内任意 origin（含子框架广告/
// 登录页跳转到的第三方）都能静默覆写用户剪贴板。只放行受控站点自身 https
// origin 的写请求；origin 缺失/非法一律拒（复制按钮走主进程 clipboard，不受影响）。
const CLIPBOARD_WRITE_HOSTS = [
  'douyin.com', 'iesdouyin.com', 'xiaohongshu.com', 'xhslink.com', 'kuaishou.com', 'gifshow.com',
  'zhihu.com', 'bilibili.com', 'weixin.qq.com', 'weread.qq.com', 'pixiv.net',
];
function isAllowedPermission(perm, requestingUrl) {
  if (!ALLOWED_PERMISSIONS.has(String(perm || ''))) return false;
  try {
    const u = new URL(String(requestingUrl || ''));
    if (u.protocol !== 'https:') return false;
    return CLIPBOARD_WRITE_HOSTS.some(h => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch (e) { return false; }
}

// 给一个 Electron session 上拒绝闸（幂等：重复调用只是重设同一 handler）
function denySessionPermissions(ses) {
  if (!ses) return false;
  try { ses.setPermissionRequestHandler((_wc, perm, cb, details) => cb(isAllowedPermission(perm, details && details.requestingUrl))); } catch (e) {}
  try { ses.setPermissionCheckHandler((_wc, perm, requestingOrigin, details) => isAllowedPermission(perm, (details && details.requestingUrl) || requestingOrigin)); } catch (e) {}
  try { if (typeof ses.setDevicePermissionHandler === 'function') ses.setDevicePermissionHandler(() => false); } catch (e) {}
  try {
    if (typeof ses.setDisplayMediaRequestHandler === 'function') {
      ses.setDisplayMediaRequestHandler((_req, cb) => cb({}));   // 空 streams = 拒绝屏幕共享
    }
  } catch (e) {}
  return true;
}

// 按 partition 名上闸（sessionModule = electron.session）
function guardPartition(sessionModule, partition) {
  try { return denySessionPermissions(sessionModule.fromPartition(partition)); } catch (e) { return false; }
}

// boot 时给全部已知远程 partition 上闸（窗口创建前先行，防首个页面抢跑请求权限）
function guardAllRemoteSessions(sessionModule) {
  let n = 0;
  for (const p of REMOTE_PARTITIONS) if (guardPartition(sessionModule, p)) n++;
  return n;
}

module.exports = { REMOTE_PARTITIONS, denySessionPermissions, guardPartition, guardAllRemoteSessions, isAllowedPermission, CLIPBOARD_WRITE_HOSTS };
