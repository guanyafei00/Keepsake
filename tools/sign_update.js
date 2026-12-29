#!/usr/bin/env node
// 签名更新清单：node tools/sign_update.js <version> <url> [sha256] [notesFile|-] [pageUrl]
// 私钥路径：环境变量 DGO_UPDATE_KEY 或默认 ../update-signing/private.pem（相对本脚本）
// notesFile：更新内容文本文件路径；传 '-' 从 stdin 读。notes/page 会进签名原文（防篡改）
// 输出：可直接发布的 update.json（含 sig）
// P2 第五批③：清单带 issuedAt/expiresAt 入签（canonical v2，与客户端
// app/lib/update_sign.js 同一份实现防漂移）；无日期 legacy 格式客户端
// 只兼容到 LEGACY_SUNSET（2027-03-31），之后拒绝防重放。有效期默认
// 180 天（KEEPSAKE_UPDATE_VALID_DAYS 可调，客户端上限一年）；过期前
// 作者须重签部署，否则存量客户端更新通道如实报「清单已过期」。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const updateSign = require('../app/lib/update_sign');

const DEFAULT_VALID_DAYS = 180;

// 供 CI / 测试直接 require 调用；opts: { now, validDays }
function signManifest(version, url, sha256, keyPath, notes, page, opts = {}) {
  keyPath = keyPath || process.env.DGO_UPDATE_KEY || path.join(__dirname, '..', 'update-signing', 'private.pem');
  if (!fs.existsSync(keyPath)) throw new Error('找不到私钥: ' + keyPath);
  const now = opts.now || Date.now();
  const days = Number(opts.validDays || process.env.KEEPSAKE_UPDATE_VALID_DAYS || DEFAULT_VALID_DAYS);
  if (!Number.isFinite(days) || days <= 0 || days * 24 * 3600 * 1000 > updateSign.MAX_VALIDITY_MS)
    throw new Error('有效期天数不合法（须 >0 且不超过客户端一年上限）: ' + days);
  const j = { version, url, sha256: sha256 || '' };
  // V07-11 清单 v3 迁移：win 清单补 arch 入签（canonical v3）——arch 进签名后
  // 篡改 arch 字段会验签失败（防架构翻转）；不传则保持 v2 形态（存量兼容）
  const arch = updateSign.normArch(opts.arch || process.env.KEEPSAKE_UPDATE_ARCH || '');
  if (arch) j.arch = arch;
  if (notes) j.notes = notes;
  if (page) j.page = page;
  j.issuedAt = now;
  j.expiresAt = now + days * 24 * 3600 * 1000;
  j.sig = crypto.sign(null, Buffer.from(updateSign.canonical(j)), fs.readFileSync(keyPath)).toString('base64');
  return j;
}

const [version, url, sha256, notesPath, page] = process.argv.slice(2).filter(a => !/^--arch=/.test(a));
const CLI_ARCH = (/^--arch=(.+)$/.exec(process.argv.find(a => /^--arch=/.test(a)) || '') || [])[1];
if (require.main === module && (!version || !url)) {
  console.error('用法: node tools/sign_update.js <version> <url> [sha256] [notesFile|-] [pageUrl] [--arch=x64]');
  console.error('  --arch=x64：win 清单补 arch 入签（canonical v3，V07-11 迁移后默认建议带上）');
  console.error('示例: node tools/sign_update.js 0.1.1 "https://github.com/guanyafei00/Keepsake/releases/download/v0.1.1-beta/DGO-Setup-0.1.1.exe" <安装包sha256> notes.txt "https://github.com/guanyafei00/Keepsake/releases/tag/v0.1.1-beta"');
  process.exit(1);
}
if (require.main === module) {
  let notes = '';
  if (notesPath === '-') notes = fs.readFileSync(0, 'utf-8').trim();
  else if (notesPath) notes = fs.readFileSync(notesPath, 'utf-8').trim();
  console.log(JSON.stringify(signManifest(version, url, sha256, undefined, notes, page, { arch: CLI_ARCH }), null, 2));
}
module.exports = { signManifest, DEFAULT_VALID_DAYS };
