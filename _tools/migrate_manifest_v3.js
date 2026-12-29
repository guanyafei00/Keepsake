#!/usr/bin/env node
// V07-11 更新清单 v1→v3 迁移工具（生成侧；与客户端 app/lib/update_sign.js 同源防漂移）
//
// 用途：把 legacy（无日期 canonical v1）或残缺/旧版清单升级为 v3 形态
//   win：补 arch:'x64'（默认，可 --arch 覆盖）+ issuedAt/expiresAt → canonical v3
//   mac：builds 已在 → 仅补日期重签；legacy 单 url dmg → 从文件名推架构建 builds
//        （推不出架构 fail-closed 拒绝，绝不猜）
// 输出双格式过渡期并存：
//   {out}/update.json            v3 签名主文件（可部署）
//   {out}/update.json.legacy     输入清单原样字节副本（回滚用；客户端 LEGACY_SUNSET 前兼容）
//   {out}/migration-report.json  验签/字段保真自检报告（铁证）
//
// 用法：
//   node _tools/migrate_manifest_v3.js --in legacy.json --out DIR --key private.pem [--arch x64] [--days 180] [--name update.json]
//   （或 require 后调 migrateManifest(obj, opts)；opts.keyPem/pubPem 供测试注入临时密钥对）
//
// 安全：私钥只经 --key/--keyPem 读入内存，永不落输出目录/仓库；输出自验用
// 从私钥推导的公钥（或注入 pubPem），不依赖仓库内嵌公钥。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const updateSign = require(path.join(__dirname, '..', 'app', 'lib', 'update_sign'));

const DEFAULT_DAYS = 180;

function errOut(msg) { const e = new Error(msg); e.userFacing = true; throw e; }

function loadKey(opts) {
  let priv = null;
  if (opts.keyPem) priv = crypto.createPrivateKey(opts.keyPem);
  else {
    const p = opts.keyPath;
    if (!p || !fs.existsSync(p)) errOut('找不到私钥: ' + p + '（--key 或 keyPem 注入）');
    priv = crypto.createPrivateKey(fs.readFileSync(p));
  }
  // 从私钥对象直接推导公钥（KeyObject 入参；此前误用 spki 导出私钥——
  // spki 是公钥格式，CLI --key 真文件路径必炸 ERR_INVALID_ARG_VALUE）
  const pub = opts.pubPem ? crypto.createPublicKey(opts.pubPem) : crypto.createPublicKey(priv);
  // 密钥对自证：随机摘要签验一致才继续（防 keyPath/keyPem 混用错对）
  const probe = crypto.randomBytes(32);
  if (!crypto.verify(null, probe, pub, crypto.sign(null, probe, priv))) errOut('私钥与公钥不匹配（keyPem/pubPem 混用？）');
  return { priv, pubPem: pub.export({ type: 'spki', format: 'pem' }) };
}

// 判定输入清单平台口径（win exe / mac dmg+builds），决定 v3 升级路径。
// zip 无架构后缀返回 'ambiguous'（既非 win exe 也非带架构 mac zip——
// 误判 win 会产出指向 mac 包的 win 清单，fail-closed 交 --platform 明示）
function platformOf(j) {
  if (j.builds && typeof j.builds === 'object' && Object.keys(j.builds).length) return 'mac';
  const url = String(j.url || '');
  if (/\.dmg($|[?#])/i.test(url) || /\.pkg($|[?#])/i.test(url)) return 'mac';
  if (/\.zip($|[?#])/i.test(url)) return /-arm64|-x64/i.test(url) ? 'mac' : 'ambiguous';
  return 'win';
}

function upgradeMacBuilds(j) {
  // mac legacy 单 url：架构优先从文件名推；文件名推不出但清单已声明 arch
  // 字段时用它（清单作者显式声明，不算猜）；两者皆无 → fail-closed
  const arch = updateSign.archFromUrl(j.url) || updateSign.normArch(j.arch);
  if (!arch) errOut('mac 清单从文件名推不出架构且清单未声明 arch 字段（' + j.url + '），拒绝猜测——请改用带 -arm64/-x64 后缀的清单、补 arch 字段或手填 builds');
  const b = { [arch]: { url: j.url, sha256: j.sha256 || '' } };
  const out = { ...j };
  delete out.url; delete out.sha256;
  out.builds = b;
  return out;
}

// 核心：输入清单对象 → v3 重签。opts: { keyPem|keyPath, pubPem, now, validDays, arch, platform, keepFields }
function migrateManifest(input, opts = {}) {
  if (!input || typeof input !== 'object') errOut('输入清单必须是对象');
  if (!input.version) errOut('清单缺 version，拒绝迁移');
  const { priv, pubPem } = loadKey(opts);
  const now = Number(opts.now || Date.now());
  const days = Number(opts.validDays || DEFAULT_DAYS);
  if (!Number.isFinite(days) || days <= 0 || days * 86400000 > updateSign.MAX_VALIDITY_MS)
    errOut('有效期天数不合法（须 >0 且 ≤ ' + Math.floor(updateSign.MAX_VALIDITY_MS / 86400000) + ' 天）: ' + days);

  // 平台口径：显式 opts.platform 优先，否则按 url/builds 判；歧义 fail-closed
  const plat0 = opts.platform || platformOf(input);
  if (plat0 === 'ambiguous')
    errOut('清单是 zip 且文件名无架构后缀，推不出平台口径（win exe / mac 带架构 zip）——请用 --platform win|mac 明示，绝不猜');
  const plat = plat0;
  let j = { ...input };
  delete j.sig;   // 旧签名一律作废重签

  if (plat === 'mac' && !(j.builds && typeof j.builds === 'object' && Object.keys(j.builds).length)) {
    j = upgradeMacBuilds(j);
  }
  if (plat === 'win') {
    // win 清单升 v3：arch 入签（canonical v3）。arch 取值顺序（防生成侧静默
    // 架构翻转）：显式 opts.arch > 输入清单既有 arch（合法时） > 默认 x64——
    // 已是 arm64 的 win v3 清单重迁移不带 --arch 时不得被默认值翻回 x64
    const archIn = (opts.arch === undefined || opts.arch === '') ? (updateSign.normArch(j.arch) || 'x64') : opts.arch;
    const arch = updateSign.normArch(archIn);
    if (!arch) errOut('arch 不合法: ' + archIn);
    j.arch = arch;
  }

  // 日期：一律重签成对日期（legacy/残缺/过期全量自愈）；字段保真不动 version/url/sha256/notes/page/builds
  j.issuedAt = now;
  j.expiresAt = now + days * 86400000;
  j.sig = crypto.sign(null, Buffer.from(updateSign.canonical(j)), priv).toString('base64');

  // 自验（用本对公钥）：PASS 才允许产出
  const v = updateSign.verifyDetailed(j, { publicKey: pubPem, now });
  if (!v.ok) errOut('迁移自验失败: ' + (v.reason || '未知'));
  const canonicalVer = updateSign.canonical(j).startsWith('["keepsake-update-v3"') ? 'v3'
    : updateSign.canonical(j).startsWith('["keepsake-update-v2"') ? 'v2' : 'legacy';

  // 字段保真断言（迁移前后业务字段必须一字不动；mac 升级路径 url/sha256
  // 是有意搬移进 builds 条目——搬移后值仍须原样出现在对应 builds 里）。
  // arch 入保真清单（防生成侧静默翻转）；显式 --arch 覆盖属用户明确意图，跳过
  const explicitArch = opts.arch !== undefined && opts.arch !== '';
  const keep = ['version', 'url', 'sha256', 'notes', 'page', 'built'].concat(explicitArch ? [] : ['arch']);
  const buildsUrls = Object.values((j.builds && typeof j.builds === 'object') ? j.builds : {}).map(b => String(b && b.url || ''));
  const buildsShas = Object.values((j.builds && typeof j.builds === 'object') ? j.builds : {}).map(b => String(b && b.sha256 || ''));
  const drift = keep.filter(k => input[k] !== undefined
    && j[k] !== input[k]
    && !buildsUrls.includes(String(input[k]))
    && !buildsShas.includes(String(input[k])));
  if (drift.length) errOut('字段保真断言失败（业务字段被改动）: ' + drift.join(','));

  return { ok: true, platform: plat, manifest: j, legacyCopy: { ...input }, canonicalVersion: canonicalVer, verify: v, pubPem };
}

// CLI：读文件 → 迁移 → 双格式落盘 + 报告
function main(argv) {
  const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
  const inPath = arg('in');
  const outDir = arg('out');
  if (!inPath || !outDir) {
    console.log('用法: node _tools/migrate_manifest_v3.js --in legacy.json --out DIR --key private.pem [--arch x64] [--days 180] [--name update.json] [--platform win|mac]');
    process.exit(2);
  }
  const raw = fs.readFileSync(inPath, 'utf8');
  const j = JSON.parse(raw);
  const r = migrateManifest(j, {
    keyPath: arg('key'),
    // --arch 未给时不传默认值：win 重迁移保留清单既有 arch，防静默翻转
    arch: argv.includes('--arch') ? arg('arch') : undefined,
    validDays: Number(arg('days', DEFAULT_DAYS)),
    platform: arg('platform'),
  });
  fs.mkdirSync(outDir, { recursive: true });
  const name = arg('name', path.basename(inPath).replace(/\.legacy\.json$/i, '.json'));
  const mainFile = path.join(outDir, name);
  const legacyFile = mainFile + '.legacy';
  const reportFile = path.join(outDir, 'migration-report.json');
  fs.writeFileSync(mainFile, JSON.stringify(r.manifest, null, 2) + '\n');
  fs.writeFileSync(legacyFile, raw);   // 原样字节副本（回滚锚点）
  fs.writeFileSync(reportFile, JSON.stringify({
    at: new Date().toISOString(), input: path.resolve(inPath), platform: r.platform,
    canonicalVersion: r.canonicalVersion, version: r.manifest.version,
    verify: r.verify, files: [mainFile, legacyFile],
  }, null, 2) + '\n');
  console.log('MIGRATED ' + name + ' canonical=' + r.canonicalVersion + ' platform=' + r.platform
    + ' expires=' + new Date(r.manifest.expiresAt).toISOString());
  console.log('VERIFY=PASS（自验公钥=私钥推导）');
  console.log('FILES: ' + mainFile + ' | ' + legacyFile + '（legacy 原样副本）');
}

if (require.main === module) main(process.argv.slice(2));
// 审计/测试共用：--url 自定义源解析（剥查询串/fragment，避免带 _t= 的 URL
// 把 source/file 解析坏）
function parseCustomUrl(u) {
  const clean = String(u || '').split('#')[0].split('?')[0];
  return { source: clean.replace(/\/update(-mac)?\.json$/, '') + '/', file: clean.split('/').pop() };
}
module.exports = { migrateManifest, platformOf, upgradeMacBuilds, parseCustomUrl };
