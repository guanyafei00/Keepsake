// 安装路径关系判断（纯 Node，无 electron，便于单测）。
// 2027-01-02：模型目录落在安装目录内时，卸载或覆盖安装会清理安装目录、把模型一起删掉
// （模型动辄 1~2GB），因此 settings:pickModelsDir 与 asr:models 返回告警时共用本判断。
'use strict';
const path = require('path');

// child 是否位于 parent 目录内（含相等）。平台语义按 opts.platform（默认本机），供单测跨平台。
function isInsideDir(parent, child, opts = {}) {
  const platform = opts.platform || process.platform;
  if (!parent || !child) return false;
  const pp = platform === 'win32' ? path.win32 : path.posix;
  const norm = s => {
    const x = pp.resolve(String(s)).replace(/[\\/]+$/, '');
    return platform === 'win32' ? x.toLowerCase() : x;
  };
  const p = norm(parent), c = norm(child);
  if (!p || !c) return false;
  if (p === c) return true;
  return c.startsWith(p + (platform === 'win32' ? '\\' : '/'));
}

module.exports = { isInsideDir };
