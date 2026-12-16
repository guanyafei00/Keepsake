#!/usr/bin/env node
// ===== 功能① D5：扩展打包脚本（2026-11-30）=====
// 产出 Keepsake/release/Keepsake-Extension-<ver>.zip（确定性 zip：条目按名排序 + 固定 mtime，
// 同源码重打包字节一致，发布附件哈希可复现）。用法：node _tools/pack_extension.js
// 实现注意：路径一律转正斜杠再嵌进 Python 模板（Windows python 完全支持；反斜杠转义链是事故源）。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const OUT_DIR = path.join(ROOT, 'release');

const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
const ver = manifest.version;
if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

const stagingList = [];
(function walk(dir, rel) {
  for (const name of fs.readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    const r = rel ? rel + '/' + name : name;
    if (fs.statSync(p).isDirectory()) walk(p, r);
    else stagingList.push(r);
  }
})(EXT, '');

const outZip = path.join(OUT_DIR, 'Keepsake-Extension-' + ver + '.zip');
const EXT_FWD = EXT.replace(/\\/g, '/');
const OUT_FWD = outZip.replace(/\\/g, '/');

// 引号套娃不可靠：生成 py 落临时文件执行（纯 ASCII 路径，无编码风险）
const pyFile = path.join(OUT_DIR, '_pack_tmp.py');
fs.writeFileSync(pyFile, [
  'import json, zipfile, os',
  'files = ' + JSON.stringify(stagingList),
  "root = '" + EXT_FWD + "'",
  "out = '" + OUT_FWD + "'",
  "pre = 'Keepsake-Extension-" + ver + "/'",
  'with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:',
  '    for f in files:',
  "        info = zipfile.ZipInfo(pre + f, date_time=(2026, 11, 30, 0, 0, 0))",
  '        info.compress_type = zipfile.ZIP_DEFLATED',
  '        info.external_attr = 0o644 << 16',
  "        z.writestr(info, open(os.path.join(root, f), 'rb').read())",
  "print('packed')",
].join('\n'), 'utf8');
execSync((process.platform === 'win32' ? 'python' : 'python3') + ' "' + pyFile + '"', { stdio: 'inherit' });
fs.unlinkSync(pyFile);

const buf = fs.readFileSync(outZip);
const sha = crypto.createHash('sha256').update(buf).digest('hex');

// 完整性校验：从 zip 里解出 manifest 解析 + 关键文件在位
const pre = 'Keepsake-Extension-' + ver + '/';
const vFile = path.join(OUT_DIR, '_verify_tmp.py');
fs.writeFileSync(vFile, [
  'import zipfile, json',
  "z = zipfile.ZipFile('" + OUT_FWD + "')",
  'names = z.namelist()',
  "mf = json.loads(z.read('" + pre + "manifest.json'))",
  'print(json.dumps({"entries": len(names), "version": mf["version"], "mv3": mf["manifest_version"], "has_key": bool(mf.get("key")), "has_bg": ' + JSON.stringify(pre) + ' + "background.js" in names, "has_popup": ' + JSON.stringify(pre) + ' + "popup.html" in names, "has_icons": any("icon128" in n for n in names)}))',
].join('\n'), 'utf8');
const check = JSON.parse(execSync((process.platform === 'win32' ? 'python' : 'python3') + ' "' + vFile + '"', { encoding: 'utf8' }));
fs.unlinkSync(vFile);

console.log('zip:', outZip);
console.log('size:', buf.length, 'bytes');
console.log('sha256:', sha);
console.log('verify:', JSON.stringify(check));
if (!check.mv3 || !check.has_key || !check.has_bg || !check.has_popup || !check.has_icons) {
  console.error('完整性校验失败'); process.exit(1);
}
console.log('OK');
