// 最小 tar 解包（npm 包 / 官方 tarball 用）：只支持 ustar/GNU 常规项——
// 普通文件（type '0'/'\0'）与目录（'5'），其余（符号链接/设备/长链接）一律跳过。
// 安全：条目路径做穿越防护（'..'、绝对路径一律拒绝），不跟随压缩包内的任何链接。
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function parseOctal(field) {
  const s = field.toString('ascii').replace(/\0/g, '').trim();
  if (!s) return 0;
  const n = parseInt(s, 8);
  return isFinite(n) ? n : 0;
}

// gunzip（.tgz）+ 解包到 destDir；strip=N 表示去掉前 N 层目录（npm 包的 package/ 前缀）
function extractTgz(buf, destDir, opts = {}) {
  let tar;
  try { tar = zlib.gunzipSync(buf); }
  catch (e) { throw new Error('解压失败（不是合法的 gzip 包）：' + (e && e.message || e)); }
  return extractTar(tar, destDir, opts);
}

function extractTar(buf, destDir, opts = {}) {
  const strip = Math.max(0, Number(opts.strip) || 0);
  fs.mkdirSync(destDir, { recursive: true });
  const written = [];
  let off = 0;
  let longName = null;
  while (off + 512 <= buf.length) {
    const header = buf.slice(off, off + 512);
    let empty = true;
    for (let i = 0; i < 512; i++) { if (header[i] !== 0) { empty = false; break; } }
    if (empty) break;   // 两个零块＝归档结束
    let name = header.toString('utf8', 0, 100).replace(/\0[\s\S]*$/, '');
    const size = parseOctal(header.slice(124, 136));
    const type = header.length > 156 ? String.fromCharCode(header[156]) : '0';
    const prefix = header.toString('utf8', 345, 500).replace(/\0[\s\S]*$/, '');
    if (prefix) name = prefix + '/' + name;
    off += 512;
    const data = buf.slice(off, off + size);
    off += Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = data.toString('utf8').replace(/\0[\s\S]*$/, ''); continue; }
    if (longName) { name = longName; longName = null; }
    if (type === 'x' || type === 'g') continue;          // pax 扩展头：忽略
    const parts = String(name).split('/').filter(p => p && p !== '.');
    if (parts.some(p => p === '..')) throw new Error('压缩包内含越界路径，已拒绝：' + name);
    const rel = parts.slice(strip).join('/');
    if (!rel) continue;
    const target = path.join(destDir, rel);
    if (!path.resolve(target).startsWith(path.resolve(destDir))) throw new Error('压缩包内含越界路径，已拒绝：' + name);
    if (type === '5') { fs.mkdirSync(target, { recursive: true }); continue; }
    if (type !== '0' && type !== '\0' && type !== '7') continue;   // 符号链接/设备等一律跳过
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    written.push(rel);
  }
  return written;
}

module.exports = { extractTgz, extractTar };
