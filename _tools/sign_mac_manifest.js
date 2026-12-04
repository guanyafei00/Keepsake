// update-mac.json 签名工具（2026-12-04 双清单方案）
// 用途：发版时为 mac dmg 生成独立签名清单 update-mac.json，与 update.json 同部署到 fetchie-rules。
// canonical 与客户端 lib/update_sign.js 严格一致：version|url|sha256|notes|page（Ed25519）
// 用法：GH_TOKEN 不需要；node sign_mac_manifest.js --version 0.3.9 --url <dmg直链> --sha256 <hash> [--notes ...] [--page ...] [--out <path>]
// 私钥：old-workspace-data/update-signing/private.pem（永不进仓库）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PRIV = path.join(__dirname, '../../old-workspace-data/update-signing/private.pem');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : '';
}

const version = arg('version');
const url = arg('url');
const sha256 = arg('sha256');
const notes = arg('notes');
const page = arg('page') || 'https://github.com/guanyafei00/Keepsake/releases/tag/v' + version;
const out = arg('out') || path.join(__dirname, 'update-mac.json');

if (!version || !url || !sha256) {
  console.error('缺参：--version/--url/--sha256 必填');
  process.exit(1);
}
if (!fs.existsSync(PRIV)) { console.error('私钥不存在：' + PRIV); process.exit(1); }

const manifest = { version, url, sha256, notes: notes || '', page, built: new Date().toISOString().slice(0, 10) };
const canonical = `${version}|${url}|${sha256}|${manifest.notes}|${page}`;
manifest.sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), crypto.createPrivateKey(fs.readFileSync(PRIV))).toString('base64');

// 本地自验（客户端内置公钥同源）
const PUB = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAvt9hm9nscwiEj61YWnTtKMvINgqoUVcsd9zp46ngFo4=
-----END PUBLIC KEY-----`;
const ok = crypto.verify(null, Buffer.from(canonical, 'utf8'), crypto.createPublicKey(PUB), Buffer.from(manifest.sig, 'base64'));
if (!ok) { console.error('本地自验签失败'); process.exit(1); }

fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log('OK ->', out);
console.log(JSON.stringify(manifest, null, 2));
