// 主进程纯函数（4.2 渐进拆分第一步）：无 Electron 依赖，可单测
const fs = require('fs');
const path = require('path');
function isAppIndexUrl(url, appIndexPath) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'file:' || u.hostname) return false;
    const p = decodeURIComponent(u.pathname).replace(/\\/g, '/').replace(/^\/([A-Za-z]:)/, '$1');
    if (appIndexPath) return p.toLowerCase() === String(appIndexPath).replace(/\\/g, '/').toLowerCase();
    return p.endsWith('/index.html');
  } catch (e) { return false; }
}
function settingsDto(all) {
  const c = { ...(all || {}) };
  for (const k of ['bridgeDeviceKey', 'bridgePairToken', 'aiKey']) delete c[k];
  if (c.notifyRemote) c.notifyRemote = { ...c.notifyRemote, token: c.notifyRemote.token ? '***' : '', hasToken: !!c.notifyRemote.token };
  // P3：代理凭据不回渲染层（仅用户名 token 式凭据同样剥；与 settings.publicGet 同口径）
  if (c.proxy) { try { const u = new URL(c.proxy); if (u.username || u.password) { u.username = ''; u.password = ''; c.proxy = u.toString(); c.hasProxyAuth = true; } } catch (e) { c.proxy = ''; } }
  c.hasAiKey = !!(all && all.aiKey);
  return c;
}
function cmpVer(a, b) {
  const pa = String(a || '').replace(/^v/, '').split('.').map(Number);
  const pb = String(b || '').replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x > y) return 1; if (x < y) return -1; }
  return 0;
}
// 路径是否落在 root 内（审查第二批 P3 符号链接逃逸）：词法 resolve 不够——
// root 内的符号链接/联接点可指向外面；且目标不存在时 realpath 整条失败、旧实现
// 回落词法校验，link/不存在文件照样逃逸。这里对「最深的已存在祖先」取 realpath
// 再拼回剩余段，与 realpath(root) 比较；root 本身是链接（用户选的下载目录）也成立。
// 返回规范化绝对路径（祖先已 realpath 化），越界返回 null。root 本身放行。
function insideDir(p, root, platform = process.platform) {
  if (!p || !root) return null;
  const ci = platform === 'win32' || platform === 'darwin';   // 大小写不敏感文件系统
  const norm = s => ci ? s.toLowerCase() : s;
  let rootReal;
  try { rootReal = fs.realpathSync(path.resolve(String(root))); }
  catch (e) { rootReal = path.resolve(String(root)); }
  const resolved = path.resolve(String(p));
  let anc = resolved;
  const rest = [];
  for (;;) {
    try { fs.lstatSync(anc); break; } catch (e) {
      const parent = path.dirname(anc);
      if (parent === anc) return null;
      rest.unshift(path.basename(anc));
      anc = parent;
    }
  }
  let ancReal;
  try { ancReal = fs.realpathSync(anc); } catch (e) { return null; }   // 悬空链接等：拒
  const canon = rest.length ? path.join(ancReal, ...rest) : ancReal;
  const rel = path.relative(norm(rootReal), norm(canon));
  if (rel === '') return canon;
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return canon;
}

// app:openFile 媒体扩展名白名单（审查第二批 P2）：黑名单可被 .lnk/.hta/.jar 等绕过，
// 改只放行媒体库真正会打开的音视频/图片/漫画册。svg 可带脚本、pdf/txt/md 不属媒体，
// 一律走「打开文件夹」定位。双扩展名取最后一段，尾随点/空格/ADS 冒号天然不命中。
const OPENABLE_MEDIA_EXT = new Set([
  '.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.m4v', '.wmv', '.mpg', '.mpeg', '.3gp', '.ts',
  '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wav', '.wma',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif', '.heic', '.heif', '.tif', '.tiff',
  '.cbz',
]);
function isOpenableMediaFile(p) {
  return OPENABLE_MEDIA_EXT.has(path.extname(String(p || '')).toLowerCase());
}

// 只剥最后一段的扩展名（P2 安全组①）：旧 ai:run 正则 /\.[^.]+$/ 的 [^.]+
// 跨 / 与 \\ 吞噬——p=<out>/a.txt/../../secret 时 base 被吞成 <out>/a 过
// insideOutDir，aiTextSource 却按真实路径读到界外 secret.txt 送 AI。
// 段内限定后 base 与真实路径同段，校验对象与读取对象不再分叉。
function stripFileExt(p) {
  return String(p || '').replace(/\.[^.\\/]+$/, '');
}

module.exports = { isAppIndexUrl, settingsDto, cmpVer, insideDir, isOpenableMediaFile, OPENABLE_MEDIA_EXT, stripFileExt };
