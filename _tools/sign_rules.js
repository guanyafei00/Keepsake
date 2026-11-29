// R1.5b 规则站签名工具（2026-11-29 P0-B）：给线上 rules.json 加 Ed25519 签名，产出可部署的签名版
// 用法：node _tools/sign_rules.js <rules.json 路径或 https URL> [输出路径]
//   默认输出：评审材料/rules-signed.json
// 私钥：评审材料/规则站签名密钥/rules-signing-private.pem（与 app 内嵌公钥 RULES_PUBKEY_SPKI_DER_HEX 同链，已验证匹配）
// 签名对象 = JSON.stringify({version, rules})（与 strategy.js verifyRulesSig 约定一致）
// 部署：产出文件覆盖 fetchie-rules 仓库的 rules.json → push → Pages 生效（push 等主人拍板）
//       线上签名版生效后，再把 strategy.js 的「无 sig 容忍」收紧为强制验签
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const https = require('https');

const PRIV = path.resolve(__dirname, '../../评审材料/规则站签名密钥/rules-signing-private.pem');   // 密钥在工作区级评审材料（仓库外，不进 git）
const APP_PUB_HEX = '302a300506032b65700321004e69b18a8ea96ef5fe577d407fde9c1363db4d24b34c62852d514600eeb365ff';

function fetchText(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
      let s = '';
      res.on('data', d => { s += d; });
      res.on('end', () => resolve(s));
    }).on('error', reject);
  });
}

async function main() {
  const src = process.argv[2] || 'https://guanyafei00.github.io/fetchie-rules/rules.json';
  const out = process.argv[3] || path.resolve(__dirname, '../评审材料/rules-signed.json');
  const raw = src.startsWith('http') ? await fetchText(src) : fs.readFileSync(src, 'utf-8');
  const j = JSON.parse(raw);
  if (!j.version || !j.rules) throw new Error('rules.json 缺 version/rules 字段');
  const payload = Buffer.from(JSON.stringify({ version: j.version, rules: j.rules }), 'utf8');
  const sig = crypto.sign(null, payload, crypto.createPrivateKey(fs.readFileSync(PRIV)));
  const signed = { ...j, sig: sig.toString('base64') };

  // 产出前用 app 同款逻辑回验（公钥 hex 内嵌同一常量，保证两端一致）
  const pub = crypto.createPublicKey({ key: Buffer.from(APP_PUB_HEX, 'hex'), format: 'der', type: 'spki' });
  const ok = crypto.verify(null, payload, pub, sig);
  if (!ok) throw new Error('自验失败：私钥与 app 内嵌公钥不匹配');

  fs.writeFileSync(out, JSON.stringify(signed, null, 2));
  console.log('签名版已产出:', out);
  console.log('version:', j.version, '| 规则数:', Object.keys(j.rules || {}).length, '| 自验: PASS');
}

main().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
