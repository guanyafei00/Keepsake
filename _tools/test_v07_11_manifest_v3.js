#!/usr/bin/env node
// V07-11 更新清单 v3 迁移单测（先红后绿）
// 被测对象：_tools/migrate_manifest_v3.js（legacy v1→v3 转换 + 双格式过渡期并存 + 重签自验）
// 口径：与客户端 app/lib/update_sign.js 同源（canonical v1/v2/v3 自动识别、LEGACY_SUNSET、
// MAX_VALIDITY_MS、selectUpdateBuild 架构闸）。密钥用临时生成的 Ed25519 对，公钥经 opts 注入。
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + '\n    ' + (e && e.message || e)); }
}
function eq(a, b, msg) { assert.strictEqual(a, b, msg); }
function ok(v, msg) { assert.ok(v, msg); }

// 临时密钥对（每用例独立目录独立密钥，绝不碰作者真私钥）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0711-'));
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB_PEM = publicKey.export({ type: 'spki', format: 'pem' });
const PRIV_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const KEY_FILE = path.join(TMP, 'private.pem');
fs.writeFileSync(KEY_FILE, PRIV_PEM);

const NOW = new Date(2026, 11, 29, 12, 0, 0).getTime();
const updateSign = require(path.join(__dirname, '..', 'app', 'lib', 'update_sign'));

// legacy v1 win 清单（无日期、无 arch——线上 2026-12-20 之前的形态）
const LEGACY_WIN = {
  version: '0.6.0',
  url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.6.0/Keepsake-Setup-0.6.0.exe',
  sha256: 'a'.repeat(64),
  notes: '旧版说明',
  page: 'https://github.com/guanyafei00/Keepsake/releases/tag/v0.6.0',
  sig: 'STALE',
};

(async () => {
  const mig = require(path.join(__dirname, 'migrate_manifest_v3.js'));

  await t('① legacy win v1 → v3：验签 PASS、legacy=false、canonical 是 v3、字段保真', () => {
    const r = mig.migrateManifest(LEGACY_WIN, { keyPem: PRIV_PEM, now: NOW, validDays: 180, arch: 'x64', pubPem: PUB_PEM });
    ok(r.ok, '迁移应成功：' + JSON.stringify(r.reason || ''));
    const v = updateSign.verifyDetailed(r.manifest, { publicKey: PUB_PEM, now: NOW });
    ok(v.ok, 'v3 清单客户端验签须 PASS：' + JSON.stringify(v));
    eq(v.legacy, false, '不得再是 legacy');
    ok(updateSign.canonical(r.manifest).startsWith('["keepsake-update-v3"'), 'canonical 须是 v3 数组形态');
    eq(r.manifest.version, LEGACY_WIN.version, 'version 保真');
    eq(r.manifest.url, LEGACY_WIN.url, 'url 保真');
    eq(r.manifest.sha256, LEGACY_WIN.sha256, 'sha256 保真');
    eq(r.manifest.notes, LEGACY_WIN.notes, 'notes 保真');
    eq(r.manifest.page, LEGACY_WIN.page, 'page 保真');
    eq(r.manifest.arch, 'x64', 'win arch 入签');
  });

  await t('② arch 入签防线：篡改 arch 字段 → 客户端验签失败', () => {
    const r = mig.migrateManifest(LEGACY_WIN, { keyPem: PRIV_PEM, now: NOW, validDays: 180, arch: 'x64', pubPem: PUB_PEM });
    const bad = { ...r.manifest, arch: 'arm64' };
    const v = updateSign.verifyDetailed(bad, { publicKey: PUB_PEM, now: NOW });
    eq(v.ok, false, 'arch 篡改必须验签失败（v3 防翻转）');
  });

  await t('③ 有效期闸：validDays 超一年上限拒绝；issuedAt/expiresAt 与注入 now 一致', () => {
    let threw = null;
    try { mig.migrateManifest(LEGACY_WIN, { keyPem: PRIV_PEM, now: NOW, validDays: 400, arch: 'x64', pubPem: PUB_PEM }); }
    catch (e) { threw = e; }
    ok(threw, '400 天必须抛错（MAX_VALIDITY_MS=366d）');
    const r = mig.migrateManifest(LEGACY_WIN, { keyPem: PRIV_PEM, now: NOW, validDays: 180, arch: 'x64', pubPem: PUB_PEM });
    eq(r.manifest.issuedAt, NOW, 'issuedAt=注入 now');
    eq(r.manifest.expiresAt, NOW + 180 * 86400000, 'expiresAt=now+180d');
  });

  await t('④ legacy mac 单 url dmg：文件名带架构 → 自动建 builds；selectUpdateBuild 双向可验', () => {
    const legacyMac = {
      version: '0.6.0',
      url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.6.0/Keepsake-0.6.0-arm64.dmg',
      sha256: 'b'.repeat(64),
      notes: 'mac 旧版',
      sig: 'STALE',
    };
    const r = mig.migrateManifest(legacyMac, { keyPem: PRIV_PEM, now: NOW, validDays: 180, pubPem: PUB_PEM });
    ok(r.ok, 'mac 自动建 builds：' + JSON.stringify(r.reason || ''));
    ok(r.manifest.builds && r.manifest.builds.arm64, 'arm64 条目在');
    eq(r.manifest.builds.arm64.url, legacyMac.url, 'builds url 保真');
    ok(updateSign.canonical(r.manifest).startsWith('["keepsake-update-v3"'), 'mac 走 v3 canonical');
    const sel = updateSign.selectUpdateBuild(r.manifest, 'arm64');
    ok(sel.ok, 'arm64 本机条目可选');
    const selX = updateSign.selectUpdateBuild(r.manifest, 'x64');
    eq(selX.ok, false, '缺 x64 条目如实拒绝（fail-closed）');
    const v = updateSign.verifyDetailed(r.manifest, { publicKey: PUB_PEM, now: NOW });
    ok(v.ok, 'mac v3 验签 PASS');
  });

  await t('⑤ legacy mac 无架构文件名：fail-closed 拒绝（绝不猜架构）', () => {
    const noArch = {
      version: '0.6.0',
      url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.6.0/Keepsake-0.6.0.dmg',
      sha256: 'c'.repeat(64),
      sig: 'STALE',
    };
    let threw = null;
    try { mig.migrateManifest(noArch, { keyPem: PRIV_PEM, now: NOW, validDays: 180, pubPem: PUB_PEM }); }
    catch (e) { threw = e; }
    ok(threw, '推不出架构必须拒绝，不能猜');
  });

  await t('⑥ 已带日期的 mac v3 清单重签：字段原样、sig 更新、验签 PASS', () => {
    const dated = {
      version: '0.6.3',
      notes: 'x', page: 'p', built: '2026-12-27',
      issuedAt: NOW, expiresAt: NOW + 180 * 86400000,
      builds: {
        arm64: { url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.6.3/Keepsake-0.6.3-arm64.dmg', sha256: 'd'.repeat(64) },
        x64: { url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.6.3/Keepsake-0.6.3-x64.dmg', sha256: 'e'.repeat(64) },
      },
      sig: 'OLD',
    };
    const r = mig.migrateManifest(dated, { keyPem: PRIV_PEM, now: NOW, validDays: 180, pubPem: PUB_PEM });
    ok(r.ok, '重签成功');
    eq(r.manifest.builds.arm64.sha256, dated.builds.arm64.sha256, 'builds 保真');
    ok(r.manifest.sig !== 'OLD', 'sig 已重签');
    ok(updateSign.verifyDetailed(r.manifest, { publicKey: PUB_PEM, now: NOW }).ok, '重签后验签 PASS');
  });

  await t('⑦ 双格式过渡期并存：legacy 副本原样且真签；sunset 前 PASS/后拒绝', () => {
    // 真 legacy 清单 = legacy 字符串 canonical + 真签名（线上历史形态）
    const legacySig = crypto.sign(null, Buffer.from(
      `${LEGACY_WIN.version}|${LEGACY_WIN.url}|${LEGACY_WIN.sha256}|${LEGACY_WIN.notes}|${LEGACY_WIN.page}`
    ), privateKey).toString('base64');
    const realLegacy = { ...LEGACY_WIN, sig: legacySig };
    const r = mig.migrateManifest(realLegacy, { keyPem: PRIV_PEM, now: NOW, validDays: 180, arch: 'x64', pubPem: PUB_PEM });
    ok(r.legacyCopy && r.legacyCopy.sig === legacySig, 'legacy 副本原样保留（含旧签名）');
    const before = updateSign.verifyDetailed(r.legacyCopy, { publicKey: PUB_PEM, now: updateSign.LEGACY_SUNSET - 1000 });
    ok(before.ok && before.legacy === true, 'sunset 前 legacy 清单仍兼容');
    const after = updateSign.verifyDetailed(r.legacyCopy, { publicKey: PUB_PEM, now: updateSign.LEGACY_SUNSET + 1000 });
    eq(after.ok, false, 'sunset 后 legacy 拒绝（窗口期语义）');
    ok(String(after.reason || '').includes('兼容期已结束'), '拒绝原因可显形');
  });

  await t('⑧ 残缺日期清单（只有 issuedAt）：客户端拒绝、迁移工具重签自愈', () => {
    const broken = { ...LEGACY_WIN, issuedAt: NOW };
    const v = updateSign.verifyDetailed(broken, { publicKey: PUB_PEM, now: NOW });
    eq(v.ok, false, '残缺日期客户端拒绝');
    ok(v.reason.includes('残缺'), '原因可显形');
    const r = mig.migrateManifest(broken, { keyPem: PRIV_PEM, now: NOW, validDays: 180, arch: 'x64', pubPem: PUB_PEM });
    ok(r.ok, '迁移工具把残缺日期重签为成对日期');
    ok(updateSign.verifyDetailed(r.manifest, { publicKey: PUB_PEM, now: NOW }).ok, '自愈后 PASS');
  });

  await t('⑨ 回归锁定：清单文本拼装必须 Buffer 级（中文多字节跨 chunk 不撕裂——撕裂=验签假失败）', async () => {
    const netguard = require(path.join(__dirname, '..', 'app', 'lib', 'netguard'));
    const notes = '数据安全版：新增备份与恢复。'.repeat(30);
    const buf = Buffer.from(notes, 'utf8');
    const cut = 5;   // 第一个汉字 3 字节后第 2 字节处切断——字符串 += 拼接必产生乱码
    const res = { body: (async function* () { yield buf.subarray(0, cut); yield buf.subarray(cut); })() };
    const r = await netguard.readBodyCapped(res, 1024 * 1024);
    eq(r.truncated, false, '不应误判截断');
    eq(r.text, notes, '跨 chunk 拼接撕裂会导致 canonical 变化→验签假失败，必须 Buffer 级');
  });

  await t('⑩ win v3 重迁移 arch 保真：已带 arch=arm64 的清单不带 --arch 重迁移不得被默认 x64 静默翻转', () => {
    const v3winArm = {
      version: '0.7.0', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.7.0/Keepsake-Setup-0.7.0.exe',
      sha256: 'f'.repeat(64), notes: 'n', page: 'p',
      arch: 'arm64', issuedAt: NOW, expiresAt: NOW + 180 * 86400000, sig: 'OLD',
    };
    // 不带 --arch（opts.arch 未传）：必须保留 arm64
    const r = mig.migrateManifest(v3winArm, { keyPem: PRIV_PEM, now: NOW, validDays: 180, pubPem: PUB_PEM });
    ok(r.ok, '重迁移应成功：' + JSON.stringify(r.reason || ''));
    eq(r.manifest.arch, 'arm64', '未显式给 arch 时必须保留输入清单既有 arch（防生成侧静默翻转）');
    ok(updateSign.verifyDetailed(r.manifest, { publicKey: PUB_PEM, now: NOW }).ok, '重签后验签 PASS');
    // 显式 --arch=x64：用户明确意图，允许覆盖
    const r2 = mig.migrateManifest(v3winArm, { keyPem: PRIV_PEM, now: NOW, validDays: 180, arch: 'x64', pubPem: PUB_PEM });
    eq(r2.manifest.arch, 'x64', '显式 --arch 允许覆盖');
  });

  await t('⑪ 平台口径歧义 fail-closed：zip 无架构后缀既非 exe 也非带架构 mac zip → 拒绝，不误判 win', () => {
    const macZip = {
      version: '0.6.3', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.6.3/Keepsake-0.6.3-mac.zip',
      sha256: 'e'.repeat(64), sig: 'STALE',
    };
    let threw = null;
    try { mig.migrateManifest(macZip, { keyPem: PRIV_PEM, now: NOW, validDays: 180, pubPem: PUB_PEM }); }
    catch (e) { threw = e; }
    ok(threw, 'zip 无架构后缀必须拒绝（误判 win 会产出指向 mac 包的 win 清单）');
    ok(String(threw && threw.message || '').includes('--platform'), '拒绝原因须提示用 --platform 明示');
    eq(mig.platformOf({ url: 'https://x/Keepsake-0.6.3-mac.zip' }), 'ambiguous', 'platformOf 判歧义');
    // zip 带架构后缀仍自动判 mac
    eq(mig.platformOf({ url: 'https://x/Keepsake-0.6.3-x64.zip' }), 'mac', '带架构 zip 仍判 mac');
  });

  await t('⑫ mac 单架构清单带 arch 字段、dmg 文件名无架构后缀：用 arch 字段建 builds（不瞎猜也不误拒）', () => {
    const declared = {
      version: '0.6.3', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.6.3/Keepsake-0.6.3.dmg',
      sha256: 'd'.repeat(64), arch: 'arm64', sig: 'STALE',
    };
    const r = mig.migrateManifest(declared, { keyPem: PRIV_PEM, now: NOW, validDays: 180, pubPem: PUB_PEM });
    ok(r.ok, '清单已声明 arch 时应据此建 builds：' + JSON.stringify(r.reason || ''));
    ok(r.manifest.builds && r.manifest.builds.arm64, 'arm64 条目来自清单 arch 字段');
    eq(r.manifest.builds.arm64.url, declared.url, 'url 保真');
    ok(updateSign.verifyDetailed(r.manifest, { publicKey: PUB_PEM, now: NOW }).ok, '验签 PASS');
  });

  await t('⑬ 审计工具 --url 带查询串：URL 解析不得坏掉（剥查询串后再取源/文件名）', () => {
    const parsed = mig.parseCustomUrl('https://guanyafei00.github.io/fetchie-rules/update.json?_t=1767000000000');
    eq(parsed.source, 'https://guanyafei00.github.io/fetchie-rules/', 'source 不含文件名与查询串');
    eq(parsed.file, 'update.json', '文件名剥查询串');
    const parsedMac = mig.parseCustomUrl('https://cdn.jsdelivr.net/gh/x/y@main/update-mac.json#frag');
    eq(parsedMac.file, 'update-mac.json', '剥 fragment');
    eq(mig.parseCustomUrl('https://x/update-mac.json').file, 'update-mac.json', '无查询串原样');
  });

  await t('⑭ CLI 主路径回归：--key 私钥文件 + 无 pubPem 注入 → 迁移成功、自验公钥=私钥推导', () => {
    // 回归背景：loadKey 曾对私钥用 spki 导出（ERR_INVALID_ARG_VALUE），CLI 一跑就炸；
    // 单测全走 pubPem 注入故未暴露——keyPath 真文件路径必须有自己的用例
    const r = mig.migrateManifest(LEGACY_WIN, { keyPath: KEY_FILE, now: NOW, validDays: 180, arch: 'x64' });
    ok(r.ok, 'keyPath 路径迁移应成功：' + JSON.stringify(r.reason || ''));
    const v = updateSign.verifyDetailed(r.manifest, { publicKey: r.pubPem, now: NOW });
    ok(v.ok, '用返回的自验公钥验签须 PASS：' + JSON.stringify(v.reason || ''));
    // 自验公钥确与本对私钥匹配（签个探针验一把）
    const probe = crypto.randomBytes(32);
    const pk = crypto.createPublicKey(r.pubPem);
    ok(crypto.verify(null, probe, pk, crypto.sign(null, probe, privateKey)), '自验公钥=私钥推导');
  });

  console.log('\n===== V07-11 清单 v3 迁移 ' + pass + '/' + (pass + fail) + ' =====');
  process.exit(fail ? 1 : 0);
})();
