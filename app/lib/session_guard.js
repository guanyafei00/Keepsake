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

// https + host 后缀白名单谓词（URL 解析防 userinfo 伪造）：各远程窗导航锁共用
function hostAllowlist(hosts) {
  const list = (hosts || []).map(h => String(h).toLowerCase());
  return url => {
    try {
      const u = new URL(String(url || ''));
      if (u.protocol !== 'https:' || u.username || u.password) return false;
      return list.some(h => u.hostname === h || u.hostname.endsWith('.' + h));
    } catch (e) { return false; }
  };
}

// 子框架导航策略（与受控窗 isAllowedFrameUrl 同口径）：登录/验证码跨域 iframe
// 是刚需不锁域名，但只许 https（无 userinfo）与 about:blank/srcdoc——
// file:/data:/javascript:/外部协议（拉起本地应用）一律拒，堵子框架逃逸。
// P3（夜审计·安全②）：https 内网主机同样拒——页面可用 iframe 探/打
// https://192.168.x.x、https://localhost 等内网服务（路由器/NAS 管理面），
// 只查协议等于给第三方页面开内网通道。字面量内网/localhost/.local 等
// 经 netguard.isPrivateHost 判定；域名解析到内网（DNS rebinding）同步
// 导航闸查不了，属已知降级（Chromium 侧无钉 IP 手段）。
const { isPrivateHost } = require('./netguard');
function isAllowedSubframeUrl(url) {
  const u = String(url || '');
  if (u === 'about:blank' || u === 'about:srcdoc') return true;
  try {
    const p = new URL(u);
    return p.protocol === 'https:' && !p.username && !p.password && !isPrivateHost(p.hostname);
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
  // v0.4.5 审查第二批 P2：远程 session 下载全拒（与受控窗一致）——归档走队列，
  // 页面触发下载不得落系统默认目录绕过归档/校验。session 级只装一次
  // （persist 分区被受控窗/隐藏窗/登录窗共享，重复装会叠监听）。
  try {
    if (typeof ses.on === 'function' && !ses._ksDownloadGuard && !ses._ksEmbedDownloadGuard) {
      ses._ksDownloadGuard = true;
      ses.on('will-download', e => { try { e.preventDefault(); } catch (err) {} });
    }
  } catch (e) {}
  return true;
}

// 远程窗中央闸（v0.4.5 审查第二批 P2：隐藏窗/登录窗与受控窗一致）：
// 权限全拒（denySessionPermissions，含下载全拒）+ 主框架导航/重定向白名单
// + 子框架 https-only + window.open 默认 deny。
// isAllowedMainUrl(url) 为该窗主框架谓词（站点白名单或公网 https 闸）；
// opts.onMainNavigate(e, url) 返回 true 表示已处理（如 Pixiv 深链截获）；
// opts.windowOpenHandler 可覆盖默认 deny（如受控窗站内链接转当前窗）。
// 注意 loadURL 不触发 will-navigate：初始 URL 由调用方先行校验。
function guardRemoteWindow(win, isAllowedMainUrl, opts = {}) {
  if (!win || !win.webContents) return false;
  const wc = win.webContents;
  try { denySessionPermissions(wc.session); } catch (e) {}
  const mainGate = (e, url) => {
    try {
      if (opts.onMainNavigate && opts.onMainNavigate(e, url)) return;
      if (!isAllowedMainUrl(url)) e.preventDefault();
    } catch (err) { try { e.preventDefault(); } catch (_) {} }
  };
  try { wc.on('will-navigate', mainGate); } catch (e) {}
  try { wc.on('will-redirect', mainGate); } catch (e) {}
  try {
    wc.on('will-frame-navigate', e => {
      if (!e) return;
      const ok = e.isMainFrame ? isAllowedMainUrl(e.url) : isAllowedSubframeUrl(e.url);
      if (!ok) e.preventDefault();
    });
  } catch (e) {}
  try { wc.setWindowOpenHandler(opts.windowOpenHandler || (() => ({ action: 'deny' }))); } catch (e) {}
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

module.exports = { REMOTE_PARTITIONS, denySessionPermissions, guardPartition, guardAllRemoteSessions, isAllowedPermission, CLIPBOARD_WRITE_HOSTS, hostAllowlist, isAllowedSubframeUrl, guardRemoteWindow };
