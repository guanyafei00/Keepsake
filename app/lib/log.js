// 文件日志（主进程关键事件落盘 userData/logs/，出问题有据可查
// 策略：按天一个文件（keepsake-YYYY-MM-DD.log），自动清理 7 天前的旧日志；
// 单条截断 500 字符防异常输出把日志撑爆；任何写入失败静默（日志绝不能反过来影响主流程）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let DIR = null;
let MAX_BYTES = 2 * 1024 * 1024;
let MAX_FILES = 10;   // 轮转保留份数（含当日）

// 3.4 统一脱敏：URL 只留 scheme+host+路径哈希（query/userinfo 全剥）、
// token/key/cookie/password 赋值打码、绝对路径（标题/文件名）不记只留哈希、邮箱打码
function hash8(v) { return crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 8); }
function redact(msg) {
  let t = String(msg === undefined || msg === null ? '' : msg);
  t = t.replace(/https?:\/\/[^\s'")\]]+/gi, (m) => {
    try { const u = new URL(m); return u.protocol + '//' + u.host + '/#' + hash8(u.pathname); }
    catch (e) { return '[url#' + hash8(m) + ']'; }
  });
  t = t.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]');
  t = t.replace(/\b(token|api[_-]?key|apikey|key|cookie|sessdata|bili_jct|phpsessid|sessionid|password|passwd|secret|authorization|refresh[_-]?token|devicekey|pairtoken)\s*[:=]\s*[^\s,;\]]+/gi, '$1=[redacted]');
  t = t.replace(/"(token|api[_-]?key|apikey|key|cookie|sessdata|bili_jct|phpsessid|sessionid|password|passwd|secret|authorization|refresh[_-]?token|devicekey|pairtoken)"\s*:\s*"[^"]*"/gi, '"$1":"[redacted]"');
  t = t.replace(/[A-Za-z]:\\[^\s'")\]]+/g, (m) => '[path#' + hash8(m) + ']');
  t = t.replace(/\/(?:Users|home|var|tmp|private)\/[^\s'")\]]+/g, (m) => '[path#' + hash8(m) + ']');
  t = t.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => '[email#' + hash8(m) + ']');
  return t;
}

function init(dir, opts = {}) {
  try {
    DIR = dir;
    if (opts.maxBytes) MAX_BYTES = opts.maxBytes;
    if (opts.maxFiles) MAX_FILES = opts.maxFiles;
    fs.mkdirSync(dir, { recursive: true });
    prune();
  } catch (e) { DIR = null; }
}

// 本地日期（不用 toISOString——UTC 会在北京时间早上把日志记到"昨天"）
function localDate(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function line(level, tag, msg) {
  if (!DIR) return;
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const text = `[${localDate(d)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}] [${level}] [${tag}] ${redact(msg).replace(/\s+/g, ' ').slice(0, 500)}\n`;
  // #46⑥：日志写失败（磁盘满/权限）不能静默——但也不允许它击穿调用链，warn 到 stderr 即止
  try {
    const file = path.join(DIR, 'keepsake-' + localDate(d) + '.log');
    try {
      if (fs.statSync(file).size + Buffer.byteLength(text) > MAX_BYTES) {
        for (let i = MAX_FILES - 1; i >= 1; i--) {
          try { fs.renameSync(file + '.' + i, file + '.' + (i + 1)); } catch (e) {}
        }
        try { fs.renameSync(file, file + '.1'); } catch (e) {}
        try { fs.unlinkSync(file + '.' + (MAX_FILES + 1)); } catch (e) {}
      }
    } catch (e) {}
    fs.appendFileSync(file, text);
  }
  catch (e) { console.warn('[log] 日志落盘失败:', e.message); }
}

const info = (tag, msg) => line('INFO', tag, msg);
const warn = (tag, msg) => line('WARN', tag, msg);
const error = (tag, msg) => line('ERROR', tag, msg);

// 只保留最近 7 天
function prune() {
  try {
    const cut = Date.now() - 7 * 24 * 3600 * 1000;
    for (const f of fs.readdirSync(DIR)) {
      const m = /^keepsake-(\d{4}-\d{2}-\d{2})\.log(?:\.\d+)?$/.exec(f) || /^dgo-(\d{4}-\d{2}-\d{2})\.log(?:\.\d+)?$/.exec(f);
      if (m && new Date(m[1] + 'T00:00:00').getTime() < cut) { try { fs.unlinkSync(path.join(DIR, f)); } catch (e) {} }
    }
  } catch (e) {}
}

module.exports = { init, info, warn, error, redact };
