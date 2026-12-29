#!/usr/bin/env node
// V07-11 线上更新清单匿名核实（四心法：线上状态匿名 HTTPS 核实，铁证留存）
// 拉 Pages 直连 + jsdelivr 镜像 × update.json/update-mac.json，用客户端同源
// update_sign.verifyDetailed（内置公钥）验签，判定 canonical 版本（legacy/v2/v3）。
// 用法：node _tools/verify_online_manifest.js [--url https://.../update.json] [--json out.json]
'use strict';
const https = require('https');
const path = require('path');
const fs = require('fs');
const updateSign = require(path.join(__dirname, '..', 'app', 'lib', 'update_sign'));

const BASE = 'https://guanyafei00.github.io/fetchie-rules/';
const MIRROR = 'https://cdn.jsdelivr.net/gh/guanyafei00/fetchie-rules@main/';

function fetchJson(url) {
  const u = url + (url.includes('?') ? '&' : '?') + '_t=' + Date.now();
  return new Promise((resolve, reject) => {
    https.get(u, { headers: { 'User-Agent': 'keepsake-manifest-audit' }, timeout: 20000 }, res => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      // Buffer 收集再整体 toString——字符串 += 拼接会把跨 chunk 的 UTF-8
      // 多字节字符撕裂（notes 全中文必踩），导致 canonical 变了验签假失败
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(new Error('JSON 解析失败')); } });
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('超时')); });
  });
}

function classify(j) {
  const c = updateSign.canonical(j);
  return c.startsWith('["keepsake-update-v3"') ? 'v3' : c.startsWith('["keepsake-update-v2"') ? 'v2' : 'legacy';
}

async function checkOne(base, file) {
  try {
    const j = await fetchJson(base + file);
    const v = updateSign.verifyDetailed(j);   // 内置公钥——客户端同源口径
    const row = {
      source: base, file, fetchedVersion: j.version, issuedAt: j.issuedAt || null,
      expiresAt: j.expiresAt || null, canonical: classify(j),
      verifyOk: v.ok, legacy: !!v.legacy, reason: v.reason || '',
    };
    if (v.ok && file === 'update-mac.json') {
      row.archSelect = {};
      for (const a of ['arm64', 'x64']) {
        const sel = updateSign.selectUpdateBuild(j, a);
        row.archSelect[a] = sel.ok ? 'PASS' : ('REJECT: ' + sel.reason);
      }
    }
    return row;
  } catch (e) {
    return { source: base, file, error: e.message };
  }
}

(async () => {
  const argv = process.argv.slice(2);
  const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
  const customUrl = arg('url');
  // --url 可能带 cache-busting 查询串：先剥查询串/fragment 再取源与文件名
  // （否则 source 会带着文件名、file 会带着 ?_t=…，请求打歪）
  const parsed = customUrl ? require('./migrate_manifest_v3').parseCustomUrl(customUrl) : null;
  const sources = parsed ? [parsed.source] : [BASE, MIRROR];
  const files = parsed ? [parsed.file] : ['update.json', 'update-mac.json'];
  const rows = [];
  for (const s of sources) for (const f of files) {
    rows.push(await checkOne(s, f));
  }
  let allOk = true;
  for (const r of rows) {
    if (r.error) { allOk = false; console.log('✗ ' + r.source + ' ' + r.file + ' → ' + r.error); continue; }
    const mark = r.verifyOk ? '✓' : '✗';
    if (!r.verifyOk) allOk = false;
    console.log(mark + ' ' + r.source + ' ' + r.file
      + ' version=' + r.fetchedVersion + ' canonical=' + r.canonical
      + ' legacy=' + r.legacy + (r.reason ? ' reason=' + r.reason : '')
      + ' expires=' + (r.expiresAt ? new Date(r.expiresAt).toISOString() : '无'));
    if (r.archSelect) console.log('  架构闸: ' + JSON.stringify(r.archSelect));
  }
  const out = arg('json');
  if (out) { fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), rows, allOk }, null, 2) + '\n'); console.log('REPORT → ' + out); }
  process.exit(allOk ? 0 : 1);
})();
