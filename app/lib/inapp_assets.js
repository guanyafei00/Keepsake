// V08 应用内获取随包资源：浏览器插件包（软件内保存 zip）+ ASR 插件脚本导出（.py）
// 设计：
//   - 零第三方依赖：zip 复用 kbsync.zipStore（store 模式，UTF-8 文件名），远端仓库零网络；
//   - 浏览器插件源目录随安装包放 resources/extension（开发态仓库 extension/），
//     现场打成 Keepsake-Extension-<manifest.version>.zip，顶层目录同名——解压即可在
//     chrome://extensions「加载解压缩的扩展」选中；
//   - 打包校验对齐 _tools/pack_extension.js：版本号严格校验（防路径穿越/非法 zip 名）、
//     拒绝 symlink 与非普通文件、manifest 必须存在且可解析；
//   - ASR 插件脚本只取引擎注册表里 kind=python 的 plugin（用户目录覆盖优先，回退随包）；
//   - 对话框/写盘全部注入，主进程只做 Electron 接线，单测可离线覆盖全流程。
'use strict';
const fs = require('fs');
const path = require('path');
const { zipStore } = require('./kbsync');

const MAX_EXT_FILES = 400;
const MAX_EXT_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PLUGIN_BYTES = 2 * 1024 * 1024;

// 浏览器插件文件白名单：与 _tools/pack_extension.js 的 WHITELIST 同源（单测 ③b 断言两处一致防漂移）。
// 缺件 → 打出来是坏插件；多件（临时文件/密钥/未审查脚本）→ 泄露或行为与发布附件不一致，两者都必须拒绝。
const EXT_WHITELIST = [
  'README.md',
  'background.js',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
  'manifest.json',
  'options.html',
  'options.js',
  'popup.html',
  'popup.js',
].sort();

// zip 内固定 DOS 时间，与 pack_extension.js 的 date_time=(2026, 11, 30, 0, 0, 0) 对齐：
// 同源重复打包字节确定（不随导出当天时间漂移）。注意本实现是 store（不压缩），
// 内容与发布附件一致但压缩字节不逐字节相同。
const ZIP_FIXED_DATE = new Date(2026, 10, 30, 0, 0, 0);

// 浏览器插件源目录：打包态 resources/extension；开发态仓库根 extension/
function extensionDir(o = {}) {
  if (o.isPackaged) return path.join(String(o.resourcesPath || ''), 'extension');
  return path.join(String(o.appDir || path.join(__dirname, '..')), '..', 'extension');
}

// Chrome 扩展 version：1-4 段点分整数、每段 0-65535、无前导零（与 pack_extension 同口径）
function validateExtVersion(ver) {
  const v = String(ver == null ? '' : ver);
  if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){0,3}$/.test(v)) return false;
  return v.split('.').every(p => Number(p) <= 65535);
}

// 递归列文件：symlink / 非普通文件直接抛错，不静默跳过也不跟随
function walkExtensionDir(root) {
  const out = [];
  (function rec(dir, rel) {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const r = rel ? rel + '/' + name : name;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) throw new Error('插件目录含符号链接（symlink），拒绝打包：' + r);
      if (st.isDirectory()) rec(p, r);
      else if (st.isFile()) out.push({ rel: r, abs: p });
      else throw new Error('插件目录含非普通文件：' + r);
    }
  })(root, '');
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

// 生成浏览器插件 zip（纯内存 Buffer）：{ filename, version, buffer, count, entries }
function buildExtensionZip(extDir) {
  let st;
  try { st = fs.statSync(extDir); } catch (e) { throw new Error('插件目录不存在：' + extDir); }
  if (!st.isDirectory()) throw new Error('插件目录不存在或不是目录：' + extDir);
  const manPath = path.join(extDir, 'manifest.json');
  let manRaw;
  try { manRaw = fs.readFileSync(manPath, 'utf8'); } catch (e) { throw new Error('插件目录缺少 manifest.json'); }
  let man;
  try { man = JSON.parse(manRaw); } catch (e) { throw new Error('插件 manifest.json 不是合法 JSON'); }
  if (!man || typeof man !== 'object') throw new Error('插件 manifest.json 内容非法');
  const version = man.version;
  if (!validateExtVersion(version)) throw new Error('插件 manifest 版本号非法：' + JSON.stringify(version));
  const files = walkExtensionDir(extDir);
  if (!files.some(f => f.rel === 'manifest.json')) throw new Error('插件目录缺少 manifest.json');
  if (files.length > MAX_EXT_FILES) throw new Error('插件目录文件过多（' + files.length + '），拒绝打包');
  // 白名单双向校验（同 pack_extension 口径）：多一个未审查文件 / 少一个发布文件都不出包
  const extra = files.map(f => f.rel).filter(r => !EXT_WHITELIST.includes(r));
  const missing = EXT_WHITELIST.filter(r => !files.some(f => f.rel === r));
  if (extra.length) throw new Error('插件目录含白名单外文件，拒绝打包：' + extra.join(', '));
  if (missing.length) throw new Error('插件目录缺白名单文件，拒绝打包：' + missing.join(', '));
  const base = 'Keepsake-Extension-' + version;
  const entries = files.map(f => {
    const data = fs.readFileSync(f.abs);
    if (data.length > MAX_EXT_FILE_BYTES) throw new Error('插件文件过大，拒绝打包：' + f.rel);
    return { name: base + '/' + f.rel, data };
  });
  const buffer = zipStore(entries, ZIP_FIXED_DATE);
  return { filename: base + '.zip', version: String(version), buffer, count: entries.length, entries: entries.map(e => e.name) };
}

// 保存插件包：打包 → 弹保存对话框 → 写盘（showSaveDialog/writeFile 可注入）
async function saveExtensionZip({ extDir, downloadsDir, showSaveDialog, writeFile }) {
  const pack = buildExtensionZip(extDir);
  const defaultPath = downloadsDir ? path.join(downloadsDir, pack.filename) : pack.filename;
  const r = await showSaveDialog({
    title: '保存浏览器插件包（zip）',
    defaultPath,
    filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
  });
  if (!r || r.canceled || !r.filePath) return { ok: false, canceled: true };
  (writeFile || fs.writeFileSync)(r.filePath, pack.buffer);
  return { ok: true, file: r.filePath, filename: pack.filename, count: pack.count };
}

// ASR 插件脚本：注册表里 kind=python 的 plugin，用户目录优先回退随包；缺任何一个都报错
function listAsrPluginScripts(enginesMod, dirs) {
  const engines = enginesMod && Array.isArray(enginesMod.ENGINES) ? enginesMod.ENGINES : [];
  const out = [];
  for (const e of engines) {
    if (!e || e.kind !== 'python' || !e.plugin) continue;
    const p = enginesMod.findPlugin(e.plugin, dirs);
    if (!p) throw new Error('未找到插件脚本：' + e.plugin);
    const st = fs.statSync(p);
    if (!st.isFile()) throw new Error('插件脚本不是普通文件：' + p);
    if (st.size > MAX_PLUGIN_BYTES) throw new Error('插件脚本体积异常：' + e.plugin);
    out.push({ engineId: e.id, name: e.plugin, from: p, content: fs.readFileSync(p) });
  }
  if (!out.length) throw new Error('未找到可导出的插件脚本');
  return out;
}

function writePluginScripts(items, destDir, writeFileSyncImpl) {
  let st;
  try { st = fs.statSync(destDir); } catch (e) { throw new Error('保存目录不存在：' + destDir); }
  if (!st.isDirectory()) throw new Error('保存目录不存在或不是目录：' + destDir);
  const write = writeFileSyncImpl || fs.writeFileSync;
  // 先整体校验文件名再落盘：第二个名字非法时不留半个导出
  const plan = [];
  for (const it of items) {
    const name = path.basename(String((it && it.name) || ''));
    if (!name || !/^[A-Za-z0-9._-]+\.py$/.test(name)) throw new Error('插件脚本文件名非法：' + (it && it.name));
    plan.push({ name, content: it.content });
  }
  const files = [];
  for (const it of plan) {
    const dest = path.join(destDir, it.name);
    write(dest, it.content);
    files.push(dest);
  }
  return files;
}

// 导出插件脚本：列举 → 选目录对话框 → 写盘（showOpenDialog/writeFileSync 可注入）
async function exportPlugins({ enginesMod, dirs, downloadsDir, showOpenDialog, writeFileSync }) {
  const items = listAsrPluginScripts(enginesMod, dirs);
  const opt = { title: '选择保存插件脚本的文件夹（' + items.length + ' 个 .py 脚本）', properties: ['openDirectory', 'createDirectory'] };
  if (downloadsDir) opt.defaultPath = downloadsDir;
  const r = await showOpenDialog(opt);
  if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
  const dir = r.filePaths[0];
  const files = writePluginScripts(items, dir, writeFileSync);
  return { ok: true, dir, files };
}

module.exports = {
  EXT_WHITELIST, ZIP_FIXED_DATE,
  extensionDir, validateExtVersion, buildExtensionZip, saveExtensionZip,
  listAsrPluginScripts, writePluginScripts, exportPlugins,
};
