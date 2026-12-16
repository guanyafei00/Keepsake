#!/usr/bin/env node
// ===== 功能① D5：扩展打包脚本（2026-11-30）=====
// 产出 Keepsake/release/Keepsake-Extension-<ver>.zip（确定性 zip：条目按名排序 + 固定 mtime，
// 同源码重打包字节一致，发布附件哈希可复现）。用法：node _tools/pack_extension.js
// 安全口径（2026-12-16 审计批）：
//  - 文件白名单：extension/ 里出现白名单外文件（或缺件）直接报错，
//    防止临时文件/密钥误打进发布 zip；symlink 一律拒绝（链接目标
//    可指到仓库外任意文件，zip 里读到的就不是审查过的源码）。
//  - manifest.version 严格校验：它同时拼进输出文件名与 zip 内前缀，
//    含 ../ 之类的值能把 zip 写到 release/ 之外。
//  - 嵌进 Python 模板的值一律 JSON.stringify（JSON 字符串是合法
//    Python 字符串字面量，转义由序列化器保证），不再手拼单引号；
//    执行走 execFileSync 参数数组，不经 shell 引号解析。
//  - 自检按 manifest 引用逐项核：icons/popup/background/options 等
//    引用的每个文件都必须在 zip 里，zip 条目须与白名单全集一致，
//    zip 内 manifest.version 须与文件名版本一致。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const OUT_DIR = path.join(ROOT, 'release');

// 白名单 = 当前扩展全集。新增文件先登记到这里再打包（登记即审查）。
const WHITELIST = [
  'README.md',
  'background.js',
  'icons/icon128.png',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'manifest.json',
  'options.html',
  'options.js',
  'popup.html',
  'popup.js',
].sort();

// Chrome 扩展 version：1-4 段点分整数，每段 0-65535、无前导零。
// 同时挡住路径穿越（../、斜杠、空格都过不了）。
function validateVersion(ver) {
  const v = String(ver == null ? '' : ver);
  if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){0,3}$/.test(v)) return false;
  return v.split('.').every(p => Number(p) <= 65535);
}

// 递归列 extension/ 下全部文件（相对路径正斜杠、排序）。symlink、
// 非普通文件（FIFO/设备等）直接抛错，不静默跳过也不跟随。
function listExtensionFiles(extDir) {
  const out = [];
  (function walk(dir, rel) {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const r = rel ? rel + '/' + name : name;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) throw new Error('extension/ 内不允许 symlink: ' + r);
      if (st.isDirectory()) walk(p, r);
      else if (st.isFile()) out.push(r);
      else throw new Error('extension/ 内非普通文件: ' + r);
    }
  })(extDir, '');
  return out.sort();
}

function assertWhitelist(files) {
  const unknown = files.filter(f => !WHITELIST.includes(f));
  const missing = WHITELIST.filter(f => !files.includes(f));
  if (unknown.length) throw new Error('extension/ 含白名单外文件（先审查再登记进 pack_extension WHITELIST）: ' + unknown.join(', '));
  if (missing.length) throw new Error('extension/ 缺白名单文件: ' + missing.join(', '));
}

// manifest 引用的本地文件全集（逐项自检的依据）。覆盖 MV3 常见引用
// 位；远程 URL（http/https/data/chrome）不是包内文件，跳过。
function manifestRefs(manifest) {
  const refs = new Set();
  const add = v => {
    if (typeof v !== 'string' || !v) return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return;   // 远程/协议引用
    refs.add(v.replace(/^\.\//, '').replace(/^\//, ''));
  };
  const addIconSet = v => {
    if (typeof v === 'string') add(v);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) add(x);
  };
  const m = manifest || {};
  addIconSet(m.icons);
  if (m.action) { add(m.action.default_popup); addIconSet(m.action.default_icon); }
  if (m.background) { add(m.background.service_worker); add(m.background.page); for (const s of m.background.scripts || []) add(s); }
  if (m.options_ui) add(m.options_ui.page);
  add(m.options_page);
  add(m.devtools_page);
  if (m.side_panel) add(m.side_panel.default_path);
  if (m.chrome_url_overrides) for (const x of Object.values(m.chrome_url_overrides)) add(x);
  if (m.sandbox) for (const x of m.sandbox.pages || []) add(x);
  for (const cs of m.content_scripts || []) {
    for (const x of cs.js || []) add(x);
    for (const x of cs.css || []) add(x);
  }
  for (const war of m.web_accessible_resources || []) {
    const list = Array.isArray(war) ? war : (war && war.resources) || [];
    for (const x of list) if (typeof x === 'string' && !x.includes('*')) add(x);
  }
  return [...refs].sort();
}

// 打包后自检（纯函数，单测真跑）：names=zip 条目全集（带前缀），
// manifest=zip 内解出的 manifest，ver=文件名版本。返回错误清单，
// 空数组才算过。
function verifyPacked(names, manifest, ver) {
  const errors = [];
  const pre = 'Keepsake-Extension-' + ver + '/';
  const rel = names.map(n => (n.startsWith(pre) ? n.slice(pre.length) : null));
  if (rel.some(r => r == null)) errors.push('zip 含前缀外条目: ' + names.filter((n, i) => rel[i] == null).join(', '));
  const relSet = new Set(rel.filter(Boolean));
  for (const f of WHITELIST) if (!relSet.has(f)) errors.push('zip 缺白名单文件: ' + f);
  for (const f of relSet) if (!WHITELIST.includes(f)) errors.push('zip 含白名单外文件: ' + f);
  if (!manifest || typeof manifest !== 'object') { errors.push('zip 内 manifest.json 不可解析'); return errors; }
  if (manifest.manifest_version !== 3) errors.push('manifest_version 应为 3，实得 ' + manifest.manifest_version);
  if (!manifest.key) errors.push('manifest 缺 key（扩展 ID 会漂移，配对/更新认不出同一插件）');
  if (manifest.version !== ver) errors.push('zip 内 manifest.version（' + manifest.version + '）与文件名版本（' + ver + '）不一致');
  for (const ref of manifestRefs(manifest))
    if (!relSet.has(ref)) errors.push('manifest 引用的文件不在 zip 里: ' + ref);
  return errors;
}

function pythonBin() { return process.platform === 'win32' ? 'python' : 'python3'; }

function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  const ver = manifest.version;
  if (!validateVersion(ver)) {
    console.error('manifest.version 不合法（须 1-4 段点分整数、每段 ≤65535）: ' + JSON.stringify(ver));
    process.exit(1);
  }
  let stagingList;
  try {
    stagingList = listExtensionFiles(EXT);
    assertWhitelist(stagingList);
    // manifest 引用的文件必须在白名单内，否则打包出来必是坏插件
    for (const ref of manifestRefs(manifest))
      if (!WHITELIST.includes(ref)) throw new Error('manifest 引用了白名单外文件（先审查再登记）: ' + ref);
  } catch (e) {
    console.error('打包前校验失败: ' + e.message);
    process.exit(1);
  }
  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

  const outZip = path.join(OUT_DIR, 'Keepsake-Extension-' + ver + '.zip');
  const pre = 'Keepsake-Extension-' + ver + '/';
  // 引号套娃不可靠：生成 py 落临时文件执行；所有插值经 JSON.stringify
  // （路径含单引号/反斜杠/中文都由序列化器转义），execFileSync 不经 shell。
  const pyFile = path.join(OUT_DIR, '_pack_tmp.py');
  const vFile = path.join(OUT_DIR, '_verify_tmp.py');
  try {
    fs.writeFileSync(pyFile, [
      'import json, zipfile, os',
      'files = ' + JSON.stringify(stagingList),
      'root = ' + JSON.stringify(EXT.replace(/\\/g, '/')),
      'out = ' + JSON.stringify(outZip.replace(/\\/g, '/')),
      'pre = ' + JSON.stringify(pre),
      'with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:',
      '    for f in files:',
      '        info = zipfile.ZipInfo(pre + f, date_time=(2026, 11, 30, 0, 0, 0))',
      '        info.compress_type = zipfile.ZIP_DEFLATED',
      '        info.external_attr = 0o644 << 16',
      "        z.writestr(info, open(os.path.join(root, f), 'rb').read())",
      "print('packed')",
    ].join('\n'), 'utf8');
    execFileSync(pythonBin(), [pyFile], { stdio: 'inherit' });

    // 完整性校验：python 只负责解 zip 回报条目全集 + manifest 原文，
    // 逐项断言在 Node 侧 verifyPacked（可单测，不靠 python 里拼布尔）。
    fs.writeFileSync(vFile, [
      'import zipfile, json',
      'z = zipfile.ZipFile(' + JSON.stringify(outZip.replace(/\\/g, '/')) + ')',
      'names = z.namelist()',
      'mf = json.loads(z.read(' + JSON.stringify(pre + 'manifest.json') + '))',
      'print(json.dumps({"names": names, "manifest": mf}))',
    ].join('\n'), 'utf8');
    const check = JSON.parse(execFileSync(pythonBin(), [vFile], { encoding: 'utf8' }));
    const errors = verifyPacked(check.names, check.manifest, ver);
    const buf = fs.readFileSync(outZip);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    console.log('zip:', outZip);
    console.log('size:', buf.length, 'bytes');
    console.log('sha256:', sha);
    console.log('verify: entries=' + check.names.length + ' version=' + check.manifest.version +
      ' refs=' + manifestRefs(check.manifest).join(','));
    if (errors.length) {
      console.error('完整性校验失败:\n  - ' + errors.join('\n  - '));
      process.exitCode = 1;   // 不用 process.exit：finally 还要清临时 py
      return;
    }
    console.log('OK');
  } finally {
    for (const f of [pyFile, vFile]) { try { fs.unlinkSync(f); } catch (e) {} }
  }
}

if (require.main === module) main();
module.exports = { WHITELIST, validateVersion, listExtensionFiles, assertWhitelist, manifestRefs, verifyPacked };
