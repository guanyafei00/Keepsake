// 引擎清单哈希 pin（P1 v0.4.5 审查②：清单未签名 + 清单与二进制同走第三方
// 镜像 = 镜像伪造清单+二进制哈希自洽即可投毒 RCE）。
// 过渡方案（签名私钥不在构建机）：清单内容摘要锚定随安装包分发
// （engine_manifest_pins.json，lib/** 进 asar），镜像只作传输——拉到的
// 清单必须与 pin 摘要一致才采信，镜像改清单即被拒。清单带有效签名时
// 以签名为准（签名接口保留，requireSig 语义不破坏：requireSig 时 pin
// 不得替代签名）。
//
// pin 随发版更新（CI 生成，见 _tools/gen_manifest_pins.js 与
// docs/BINARIES.md「引擎清单 pin」）：发布流水线在打包前从「上一个已
// 发布 Release」直连下载 *-mac.json/*-win.json + Pages 的
// engine-stable/engine-dev.json，算摘要写入 pin 文件并记录 releaseTag；
// 客户端清单与二进制都从 pin 的 releaseTag 拉（不再走 latest——latest
// 会被新 Release/月度重建替换，pin 必然对不上）。代价：引擎版本滞后
// 一个 app 版本、stable/dev 清单更新须等下个 app 版本刷新 pin（或给
// 清单签名，签名清单不受 pin 约束）。月度 mac 引擎重建不得再覆盖已
// 发布 Release 的资产（会让已出货客户端的 pin 失效），只许随新
// Release 发布。
'use strict';
const crypto = require('crypto');
const updateSign = require('./update_sign');

let PINS = { releaseTag: null, manifests: {} };
try { PINS = require('./engine_manifest_pins.json'); } catch (e) { /* pin 文件缺失：全部清单 fail-closed */ }

// 摘要只覆盖安全相关字段（版本/条目 url+sha256+asset/文件全集），
// built/note/source 等展示字段变化不触发 pin 失效；notes/page 不进
// 摘要（展示文本，渲染层转义），与 engineManifestCanonical 口径一致。
function manifestDigest(name, j) {
  if (!j || typeof j !== 'object') return null;
  let rows;
  if (j.entries && typeof j.entries === 'object') {
    rows = Object.keys(j.entries).sort().map(k => {
      const e = j.entries[k] || {};
      const row = [k, e.version || '', e.url || '', String(e.sha256 || '').toLowerCase(), e.asset || ''];
      if (e.exeSha256) row.push(String(e.exeSha256).toLowerCase());   // P2⑤① win ffmpeg zip 内 exe 哈希入 pin（条件追加，存量摘要不变）
      return row;
    });
  } else if (Array.isArray(j.files) && j.files.length) {
    rows = j.files.map(f => [f && f.asset || '', String((f && f.sha256) || '').toLowerCase(), Number(f && f.size) || 0])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  } else if (j.x64 || j.arm64 || j.asset || j.sha256) {
    rows = ['x64', 'arm64'].filter(a => j[a]).map(a => [a, j[a].asset || '', String(j[a].sha256 || '').toLowerCase()]);
    if (j.asset || j.sha256) rows.push(['', j.asset || '', String(j.sha256 || '').toLowerCase()]);
  } else {
    // entries 形但无 entries 包装（engine-stable/dev 现行格式）：顶层即条目表。
    // 只认形如 {version,url,sha256} 的值，其余键（sig 等）不进摘要。
    const keys = Object.keys(j).filter(k => j[k] && typeof j[k] === 'object' && (j[k].url || j[k].sha256));
    if (!keys.length) return null;
    rows = keys.sort().map(k => {
      const row = [k, j[k].version || '', j[k].url || '', String(j[k].sha256 || '').toLowerCase(), j[k].asset || ''];
      if (j[k].exeSha256) row.push(String(j[k].exeSha256).toLowerCase());
      return row;
    });
  }
  // engineVersion（P2⑤①：win bili-probe 清单的引擎自报版本，与 app 版本
  // 分离）条件追加进摘要：带此字段的清单 pin 锚定它，存量清单摘要不变。
  const canonical = JSON.stringify(['keepsake-engine-manifest-pin-v1', String(name || ''), j.version || '', rows,
    ...(j.engineVersion ? [String(j.engineVersion)] : [])]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// 采信判定：有效签名 > pin 摘要；带 sig 但验不过一律拒绝（不回退 pin，
// 防镜像剥签名/换签名试探）；无 sig 无 pin 拒绝（fail-closed）。
// opts: { requireSig, pins（测试注入）, publicKey }
function verifyManifest(name, j, opts = {}) {
  if (!j || typeof j !== 'object') return { ok: false, reason: '引擎清单格式错误' };
  const entries = j.entries && typeof j.entries === 'object' ? j.entries : j;
  const v = updateSign.verifyEngineManifest(
    { entries, sig: j.sig, issuedAt: j.issuedAt, expiresAt: j.expiresAt, version: j.version },
    { requireSig: !!opts.requireSig, publicKey: opts.publicKey });
  if (j.sig) return v.ok ? { ok: true, signed: true } : { ok: false, reason: v.reason };
  if (opts.requireSig) return { ok: false, reason: '引擎清单未签名（requireSig）' };
  if (!v.ok) return { ok: false, reason: v.reason };   // 过期等
  const pins = (opts.pins && opts.pins.manifests) || PINS.manifests || {};
  const pin = pins[name];
  if (!pin) return { ok: false, reason: `引擎清单 ${name} 无 pin 锚定且未签名，拒绝采信（防镜像投毒）` };
  const digest = manifestDigest(name, j);
  if (!digest || digest !== String(pin).toLowerCase())
    return { ok: false, reason: `引擎清单 ${name} 与随包 pin 摘要不一致，拒绝采信（镜像可能被篡改）` };
  return { ok: true, signed: false, pinned: true };
}

// 清单/二进制的 Release 基址：只认 pin 记录的 releaseTag（版本化），
// 不走 latest。tag 形态非法/缺失返回 null，调用方 fail-closed。
function releaseBase(opts = {}) {
  const tag = (opts.pins && opts.pins.releaseTag) || PINS.releaseTag;
  if (!tag || !/^v\d+\.\d+\.\d+$/.test(String(tag))) return null;
  return 'https://github.com/guanyafei00/Keepsake/releases/download/' + tag;
}

module.exports = { manifestDigest, verifyManifest, releaseBase, PINS };
