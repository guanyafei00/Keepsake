#!/usr/bin/env node
// 引擎清单 pin 生成（P1 v0.4.5 审查②，CI 发版打包前运行）
// 用法：node _tools/gen_manifest_pins.js --tag vX.Y.Z --dir <清单目录> [--out <pin文件>]
// 清单目录须含全部 8 份：gallery-dl-mac.json / ffmpeg-mac.json /
// bili-probe-mac.json / whisper-mac.json / bili-probe-win.json /
// whisper-win.json / engine-stable.json / engine-dev.json
// （release.yml 从上一个已发布 Release 直连下载前 6 份、Pages 拉后 2 份）。
// 任一缺失/解析失败/摘要为空即非零退出——pin 不全的安装包不许出货
// （客户端对无 pin 未签名清单 fail-closed，出货即引擎装不上）。
// 摘要算法与客户端共用 app/lib/manifest_pin.manifestDigest，防漂移。
'use strict';
const fs = require('fs');
const path = require('path');
const { manifestDigest } = require('../app/lib/manifest_pin');

const MANIFESTS = [
  'gallery-dl-mac.json', 'ffmpeg-mac.json', 'bili-probe-mac.json', 'whisper-mac.json',
  'bili-probe-win.json', 'whisper-win.json', 'engine-stable.json', 'engine-dev.json',
];

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : '';
}

function generate({ tag, dir, out }) {
  if (!/^v\d+\.\d+\.\d+$/.test(String(tag || ''))) throw new Error('--tag 须为 vX.Y.Z 形态: ' + tag);
  if (!dir || !fs.existsSync(dir)) throw new Error('--dir 清单目录不存在: ' + dir);
  const manifests = {};
  for (const name of MANIFESTS) {
    const fp = path.join(dir, name);
    if (!fs.existsSync(fp)) throw new Error('清单缺失，pin 生成中止: ' + name);
    let j;
    try { j = JSON.parse(fs.readFileSync(fp, 'utf8')); }
    catch (e) { throw new Error('清单解析失败，pin 生成中止: ' + name + ' ' + e.message); }
    const digest = manifestDigest(name, j);
    if (!digest) throw new Error('清单无可摘要条目，pin 生成中止: ' + name);
    manifests[name] = digest;
  }
  const pins = {
    note: '引擎清单 pin 锚（P1 v0.4.5 审查②），由 CI _tools/gen_manifest_pins.js 于打包前从上一个已发布 Release + Pages 清单生成。releaseTag=清单与二进制的版本化来源（不走 latest）；manifests 值=manifest_pin.manifestDigest 摘要。见 docs/BINARIES.md。',
    releaseTag: tag,
    generatedAt: new Date().toISOString(),
    manifests,
  };
  const outPath = out || path.join(__dirname, '..', 'app', 'lib', 'engine_manifest_pins.json');
  fs.writeFileSync(outPath, JSON.stringify(pins, null, 2) + '\n');
  return pins;
}

if (require.main === module) {
  try {
    const pins = generate({ tag: arg('tag'), dir: arg('dir'), out: arg('out') || undefined });
    console.log('MANIFEST PINS PASS: tag=' + pins.releaseTag + ' manifests=' + Object.keys(pins.manifests).length);
  } catch (e) {
    console.error('FAIL:', e.message);
    process.exit(1);
  }
}
module.exports = { generate, MANIFESTS };
