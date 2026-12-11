// 代理凭据不进 argv（审查第二批 P3）：带 userinfo 的代理 URL 若走 --proxy 参数，
// 同机任何用户都能从进程列表（任务管理器/ps）读到密码。带凭据时改走引擎配置文件
// （0600 落凭据临时区）：yt-dlp --config-location、gallery-dl --config
// （extractor.proxy，downloader 默认继承）。无凭据代理无暴露面，维持 argv 原样。
const fs = require('fs');
const path = require('path');

function proxyHasCreds(proxy) {
  try { const u = new URL(String(proxy || '')); return !!(u.username || u.password); } catch (e) { return false; }
}

function writePrivate(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'w', 0o600);
  try { fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
  try { fs.chmodSync(file, 0o600); } catch (e) {}
  return file;
}

// yt-dlp 代理参数：无代理 []；无凭据 --proxy 原样；带凭据写 config 文件。
// cfgDir 不可写时回落 argv（功能优先，P3 取舍——凭据临时区正常恒可写）。
function ytDlpProxyArgs(proxy, cfgDir) {
  if (!proxy) return [];
  if (!proxyHasCreds(proxy) || !cfgDir) return ['--proxy', proxy];
  try {
    const file = writePrivate(path.join(cfgDir, 'yt-dlp-proxy.conf'), '--proxy ' + proxy + '\n');
    return ['--config-location', file];
  } catch (e) { return ['--proxy', proxy]; }
}

// gallery-dl 代理参数：同上，配置文件 {"extractor":{"proxy":...}}
function gdlProxyArgs(proxy, cfgDir) {
  if (!proxy) return [];
  if (!proxyHasCreds(proxy) || !cfgDir) return ['--proxy', proxy];
  try {
    const file = writePrivate(path.join(cfgDir, 'gdl-proxy.json'),
      JSON.stringify({ extractor: { proxy } }));
    return ['--config', file];
  } catch (e) { return ['--proxy', proxy]; }
}

module.exports = { proxyHasCreds, ytDlpProxyArgs, gdlProxyArgs };
