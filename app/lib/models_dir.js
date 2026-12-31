// V08-01 遗留：模型下载目录可配置（默认 %APPDATA%/Keepsake/asr-models，可改到 D 盘等）。
// 纯 Node（fs/path），零 electron：列旧目录模型条目、搬迁（同盘 rename / 跨盘复制后删除 / junction 重建链接）。
// 只认模型条目（ggml-*.bin、子目录、链接），不碰 tmp-* 临时文件与 .part 下载残件。
'use strict';
const fs = require('fs');
const path = require('path');

function lstatExists(p) {
  try { fs.lstatSync(p); return true; } catch (e) { return false; }
}

function dirBytes(dir, depth = 0) {
  if (depth > 6) return 0;
  let total = 0, ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return 0; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;   // 不跟随链接（防环/防把链接目标算进来）
    if (e.isDirectory()) total += dirBytes(p, depth + 1);
    else { try { total += fs.statSync(p).size; } catch (er) {} }
  }
  return total;
}

// 列目录里的模型条目：[{ name, kind: 'dir'|'file'|'link', bytes, target? }]
function listModelEntries(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return []; }
  const out = [];
  for (const n of names) {
    if (/^tmp-/i.test(n)) continue;                       // 临时 wav / 临时产物
    if (/\.(part|tmp)$/i.test(n)) continue;               // 下载残件 / 写临时
    const p = path.join(dir, n);
    let st; try { st = fs.lstatSync(p); } catch (e) { continue; }
    if (st.isSymbolicLink()) {
      let target = ''; try { target = fs.readlinkSync(p); } catch (e) {}
      out.push({ name: n, kind: 'link', bytes: 0, target });
    } else if (st.isDirectory()) {
      out.push({ name: n, kind: 'dir', bytes: dirBytes(p) });
    } else if (st.isFile() && /\.bin$/i.test(n)) {
      out.push({ name: n, kind: 'file', bytes: Number(st.size) || 0 });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function removeLink(p) {
  try { fs.unlinkSync(p); return; } catch (e) {}
  try { fs.rmdirSync(p); } catch (e) {}
}

async function moveEntry(src, dst, opts = {}) {
  const rename = typeof opts.renameImpl === 'function' ? opts.renameImpl : fs.renameSync;
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    let target = '';
    try { target = fs.readlinkSync(src); } catch (e) { throw new Error('无法读取链接目标'); }
    try { fs.rmSync(dst, { recursive: true, force: true }); } catch (e) {}
    fs.symlinkSync(target, dst, process.platform === 'win32' ? 'junction' : 'dir');
    removeLink(src);   // 只删链接本身，绝不递归删目标
    return { moved: true };
  }
  if (st.isDirectory()) {
    try { rename(src, dst); return { moved: true }; }
    catch (e) { if (!e || e.code !== 'EXDEV') throw e; }
    await fs.promises.cp(src, dst, { recursive: true, force: false, errorOnExist: false, dereference: false });
    fs.rmSync(src, { recursive: true, force: true });
    return { moved: true };
  }
  try { rename(src, dst); return { moved: true }; }
  catch (e) { if (!e || e.code !== 'EXDEV') throw e; }
  await fs.promises.copyFile(src, dst);
  fs.unlinkSync(src);
  return { moved: true };
}

// 把 oldDir 里的 names 搬到 newDir：同名目标已存在 → skipped（不覆盖、源保留）；单条失败只记 failed 继续
async function moveEntries(oldDir, newDir, names, opts = {}) {
  const res = { moved: [], skipped: [], failed: [] };
  try { fs.mkdirSync(newDir, { recursive: true }); } catch (e) {}
  for (const name of (Array.isArray(names) ? names : [])) {
    const base = path.basename(String(name || ''));
    if (!base || base === '.' || base === '..') continue;
    const src = path.join(oldDir, base), dst = path.join(newDir, base);
    if (lstatExists(dst)) { res.skipped.push(base); continue; }
    try { await moveEntry(src, dst, opts); res.moved.push(base); }
    catch (e) { res.failed.push({ name: base, reason: String((e && (e.code || e.message)) || e).slice(0, 120) }); }
  }
  return res;
}

module.exports = { listModelEntries, dirBytes, moveEntries, moveEntry, lstatExists };
