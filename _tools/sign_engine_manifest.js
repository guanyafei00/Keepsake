// engine-stable/engine-dev 清单签名工具（发版生成侧，私钥永不进仓库）
// canonical 与客户端 lib/update_sign.js engineManifestCanonical 严格一致。
// 用法：node sign_engine_manifest.js --in engine-stable.json [--out engine-stable.signed.json] [--days 365]
// 私钥：old-workspace-data/update-signing/private.pem（与 update.json 同一把）
// 签好后部署到 fetchie-rules 覆盖原清单；客户端带 sig 必验。
// 全部清单都带 sig 后，再把客户端 verifyEngineManifest 调用翻 requireSig:true 强制签名。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PRIV = path.join(__dirname, '../../old-workspace-data/update-signing/private.pem');
function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : '';
}
const inPath = arg('in');
const outPath = arg('out') || inPath;
const days = parseInt(arg('days') || '365', 10);
if (!inPath) { console.error('缺参：--in <清单路径> 必填'); process.exit(1); }
if (!fs.existsSync(PRIV)) { console.error('私钥不存在：' + PRIV); process.exit(1); }

const j = JSON.parse(fs.readFileSync(inPath, 'utf8'));
const entries = j.entries || j;
const now = Date.now();
const manifest = {
  kind: 'keepsake-engine-manifest',
  version: j.version || new Date(now).toISOString().slice(0, 10),
  issuedAt: now,
  expiresAt: now + days * 24 * 3600 * 1000,
  entries,
};
const rows = Object.keys(entries).sort().map(k => {
  const e = entries[k] || {};
  return [k, e.version || '', e.url || '', e.sha256 || '', e.asset || ''];
});
const canonical = JSON.stringify(['keepsake-engine-manifest-v1', manifest.version, manifest.issuedAt, manifest.expiresAt, rows]);
manifest.sig = crypto.sign(null, Buffer.from(canonical), fs.readFileSync(PRIV, 'utf8')).toString('base64');
fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n');
console.log('已签名 →', outPath, 'entries:', Object.keys(entries).length, 'expires:', new Date(manifest.expiresAt).toISOString());
