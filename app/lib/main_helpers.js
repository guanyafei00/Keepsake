// 主进程纯函数（4.2 渐进拆分第一步）：无 Electron 依赖，可单测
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
  c.hasAiKey = !!(all && all.aiKey);
  return c;
}
function cmpVer(a, b) {
  const pa = String(a || '').replace(/^v/, '').split('.').map(Number);
  const pb = String(b || '').replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x > y) return 1; if (x < y) return -1; }
  return 0;
}
module.exports = { isAppIndexUrl, settingsDto, cmpVer };
