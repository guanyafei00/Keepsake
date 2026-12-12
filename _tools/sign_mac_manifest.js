// update-mac.json 签名工具（2026-12-04 双清单方案；2026-12-12 P1③ 双架构条目）
// 用途：发版时为 mac dmg 生成独立签名清单 update-mac.json，与 update.json 同部署到 fetchie-rules。
// canonical 与客户端 lib/update_sign.js 严格一致（直接 require 同一份实现，防漂移）。
// 双架构（推荐）：node sign_mac_manifest.js --version 0.4.6 \
//   --arm64-url <arm64 dmg直链> --arm64-sha256 <hash> \
//   --x64-url <x64 dmg直链> --x64-sha256 <hash> [--notes ...] [--page ...] [--out <path>]
// 单架构（兼容）：node sign_mac_manifest.js --version 0.4.6 --arch arm64 --url <dmg直链> --sha256 <hash>
//   arch 缺省时从 url 文件名推断（Keepsake-x.y.z-arm64.dmg），推断不出或与
//   文件名不一致直接报错——客户端对架构不明/不一致的清单一律拒绝更新。
// 私钥：old-workspace-data/update-signing/private.pem（永不进仓库）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const updateSign = require('../app/lib/update_sign');

const PRIV = path.join(__dirname, '../../old-workspace-data/update-signing/private.pem');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : '';
}

const version = arg('version');
const notes = arg('notes');
const page = arg('page') || 'https://github.com/guanyafei00/Keepsake/releases/tag/v' + version;
const out = arg('out') || path.join(__dirname, 'update-mac.json');

if (!version) {
  console.error('缺参：--version 必填');
  process.exit(1);
}
if (!fs.existsSync(PRIV)) { console.error('私钥不存在：' + PRIV); process.exit(1); }

// P2 第五批③：issuedAt/expiresAt 入签（v3 canonical 含日期字段）；
// 无日期清单客户端只兼容到 2027-03-31（LEGACY_SUNSET），之后拒绝防重放。
const _now = Date.now();
const _validDays = Number(process.env.KEEPSAKE_UPDATE_VALID_DAYS || 180);
if (!Number.isFinite(_validDays) || _validDays <= 0 || _validDays * 24 * 3600 * 1000 > updateSign.MAX_VALIDITY_MS) {
  console.error('有效期天数不合法（须 >0 且不超过客户端一年上限）: ' + _validDays); process.exit(1);
}
const manifest = { version, notes: notes || '', page, built: new Date().toISOString().slice(0, 10),
  issuedAt: _now, expiresAt: _now + _validDays * 24 * 3600 * 1000 };
const dual = ['arm64', 'x64'].some(a => arg(a + '-url') || arg(a + '-sha256'));
if (dual) {
  manifest.builds = {};
  for (const a of ['arm64', 'x64']) {
    const url = arg(a + '-url');
    const sha256 = arg(a + '-sha256');
    if (!url || !sha256) {
      console.error(`缺参：双架构清单必须同时给 --${a}-url 与 --${a}-sha256（缺一架构的清单会被该架构客户端拒绝）`);
      process.exit(1);
    }
    const urlArch = updateSign.archFromUrl(url);
    if (urlArch && urlArch !== a) {
      console.error(`架构不一致：--${a}-url 文件名是 ${urlArch} 安装包`);
      process.exit(1);
    }
    manifest.builds[a] = { url, sha256 };
  }
} else {
  const url = arg('url');
  const sha256 = arg('sha256');
  if (!url || !sha256) {
    console.error('缺参：单架构需 --url/--sha256，双架构需 --arm64-url/--arm64-sha256/--x64-url/--x64-sha256');
    process.exit(1);
  }
  const arch = updateSign.normArch(arg('arch')) || updateSign.archFromUrl(url);
  if (!arch) {
    console.error('无法判定安装包架构：请加 --arch arm64|x64（客户端会拒绝架构不明的清单）');
    process.exit(1);
  }
  const urlArch = updateSign.archFromUrl(url);
  if (urlArch && urlArch !== arch && arch !== 'universal') {
    console.error(`架构不一致：--arch ${arch} 但 url 文件名是 ${urlArch} 安装包`);
    process.exit(1);
  }
  manifest.arch = arch;
  manifest.url = url;
  manifest.sha256 = sha256;
}

const canonical = updateSign.canonical(manifest);
manifest.sig = crypto.sign(null, Buffer.from(canonical, 'utf8'), crypto.createPrivateKey(fs.readFileSync(PRIV))).toString('base64');

// 本地自验（客户端内置公钥 + 架构选择同源）
if (!updateSign.verify(manifest)) { console.error('本地自验签失败'); process.exit(1); }
for (const a of ['arm64', 'x64']) {
  const sel = updateSign.selectUpdateBuild(manifest, a);
  if (dual && !sel.ok) { console.error(`本地架构选择自检失败（${a}）：${sel.reason}`); process.exit(1); }
  if (!dual && a === manifest.arch && !sel.ok) { console.error(`本地架构选择自检失败（${a}）：${sel.reason}`); process.exit(1); }
}

fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log('OK ->', out);
console.log(JSON.stringify(manifest, null, 2));
