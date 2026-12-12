// engine-stable/engine-dev 清单签名工具（发版生成侧，私钥永不进仓库）
// canonical 与客户端 lib/update_sign.js engineManifestCanonical 严格一致。
// 用法：node sign_engine_manifest.js --in engine-stable.json [--out engine-stable.signed.json] [--days 365]
// 私钥：old-workspace-data/update-signing/private.pem（与 update.json 同一把）
// 签好后部署到 fetchie-rules 覆盖原清单；客户端带 sig 必验。
// 全部清单都带 sig 后，再把客户端 verifyEngineManifest 调用翻 requireSig:true 强制签名。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// P2 安全组⑤：canonical 只许有一份——直接复用客户端 engineManifestCanonical。
// 旧工具自抄 rows 且漏 exeSha256 条件追加（win ffmpeg 条目带此字段时签出
// 的 stable 清单客户端验签必失败、且带 sig 不回退 pin，引擎通道整体砖）。
const { engineManifestCanonical } = require('../app/lib/update_sign');

const PRIV = path.join(__dirname, '../../old-workspace-data/update-signing/private.pem');

function buildSignedManifest(j, privateKeyPem, opts = {}) {
  const entries = (j && j.entries) || j;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries) || !Object.keys(entries).length)
    throw new Error('清单 entries 为空或格式错误');
  const days = opts.days !== undefined ? Number(opts.days) : 365;
  if (!Number.isFinite(days) || days <= 0 || days > 366)
    throw new Error('--days 须为 1..366（客户端有效期上限一年）: ' + opts.days);
  const now = opts.now || Date.now();
  const manifest = {
    kind: 'keepsake-engine-manifest',
    version: (j && j.version) || new Date(now).toISOString().slice(0, 10),
    issuedAt: now,
    expiresAt: now + days * 24 * 3600 * 1000,
    entries,
  };
  manifest.sig = crypto.sign(null, Buffer.from(engineManifestCanonical(manifest)), privateKeyPem).toString('base64');
  return manifest;
}

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : '';
}

if (require.main === module) {
  const inPath = arg('in');
  const outPath = arg('out') || inPath;
  const days = parseInt(arg('days') || '365', 10);
  if (!inPath) { console.error('缺参：--in <清单路径> 必填'); process.exit(1); }
  if (!fs.existsSync(PRIV)) { console.error('私钥不存在：' + PRIV); process.exit(1); }
  try {
    const j = JSON.parse(fs.readFileSync(inPath, 'utf8'));
    const manifest = buildSignedManifest(j, fs.readFileSync(PRIV, 'utf8'), { days });
    fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n');
    console.log('已签名 →', outPath, 'entries:', Object.keys(manifest.entries).length, 'expires:', new Date(manifest.expiresAt).toISOString());
  } catch (e) { console.error('FAIL:', e.message); process.exit(1); }
}
module.exports = { buildSignedManifest };
