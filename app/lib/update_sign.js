// 更新清单验签（门槛③：更新通道必须验签——无人在环的自动安装通道，被劫持=静默 RCE）
// 清单格式：{"version":"x.y.z","url":"https://...","sha256":"(可选)","notes":"更新内容(可选)","page":"发布页链接(可选)","sig":"base64"}
// 待签名原文（canonical）：`${version}|${url}|${sha256||''}|${notes||''}|${page||''}`
// notes/page 也进签名（2026-10-10）：更新内容会被渲染层展示，不签名=可被篡改成钓鱼文本。
// 注意：此 canonical 变更后 v0.1.0 老清单验签将失败——私有仓库期软件内下载本就不可用，全体走 GitHub 手动升级，可接受
// 私钥保管在作者本地 update-signing/private.pem，永不进仓库/安装包
const crypto = require('crypto');

const PUB = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAvt9hm9nscwiEj61YWnTtKMvINgqoUVcsd9zp46ngFo4=
-----END PUBLIC KEY-----`;

// canonical v2（3.3）：JSON 数组长度无歧义；含 issuedAt/expiresAt 时一并入签。
// 无 issuedAt 的旧清单走 legacy 拼接 canonical（兼容已发布清单，生成侧应尽快切 v2+过期）。
function canonical(j) {
  if (j && (j.issuedAt !== undefined || j.expiresAt !== undefined)) {
    return JSON.stringify(['keepsake-update-v2', j.version || '', j.url || '', j.sha256 || '', j.notes || '', j.page || '', j.issuedAt || 0, j.expiresAt || 0]);
  }
  return `${j.version}|${j.url}|${j.sha256 || ''}|${j.notes || ''}|${j.page || ''}`;
}

// 验签失败（含缺 sig/过期/非 https）一律返回 false → 调用方必须拒绝更新
function verify(j, opts = {}) {
  try {
    if (!j || !j.version || !j.url || !j.sig) return false;
    if (!/^https:\/\//i.test(String(j.url))) return false;
    if (j.sha256 && !/^[0-9a-f]{64}$/i.test(String(j.sha256))) return false;
    const now = opts.now || Date.now();
    if (j.expiresAt && now > Number(j.expiresAt)) return false;
    if (j.issuedAt && Number(j.issuedAt) > now + 24 * 3600 * 1000) return false;   // 签发时间明显在未来
    return crypto.verify(null, Buffer.from(canonical(j)), opts.publicKey || PUB, Buffer.from(j.sig, 'base64'));
  } catch (e) { return false; }
}

function cmpVersion(a, b) {
  const pa = String(a || '').replace(/^v/, '').split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/, '').split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}
// 3.3 防降级重放：清单版本必须 > 当前版本且 >= 已见最高版本
function checkAntiRollback(j, { currentVersion, highestSeen } = {}) {
  if (!j || !j.version) return { ok: false, reason: '清单缺 version' };
  if (currentVersion && cmpVersion(j.version, currentVersion) <= 0) return { ok: false, reason: '清单版本不高于当前版本（防降级）' };
  if (highestSeen && cmpVersion(j.version, highestSeen) < 0) return { ok: false, reason: '清单版本低于已见最高版本（防重放）' };
  return { ok: true, highestSeen: highestSeen && cmpVersion(highestSeen, j.version) > 0 ? highestSeen : j.version };
}

// ---- 1.2 引擎清单签名（复用更新私钥/公钥；生成侧用同一私钥签 engineManifestCanonical）----
// 格式 {kind:'keepsake-engine-manifest', version, issuedAt, expiresAt, entries:{key:{version,url,sha256,asset}}, sig}
function engineManifestCanonical(j) {
  const entries = (j && j.entries) || {};
  const rows = Object.keys(entries).sort().map(k => {
    const e = entries[k] || {};
    return [k, e.version || '', e.url || '', e.sha256 || '', e.asset || ''];
  });
  return JSON.stringify(['keepsake-engine-manifest-v1', (j && j.version) || '', (j && j.issuedAt) || 0, (j && j.expiresAt) || 0, rows]);
}
function verifyEngineManifest(j, opts = {}) {
  try {
    if (!j || typeof j !== 'object' || !j.entries || typeof j.entries !== 'object') return { ok: false, reason: '引擎清单格式错误' };
    const now = opts.now || Date.now();
    if (j.expiresAt && now > Number(j.expiresAt)) return { ok: false, reason: '引擎清单已过期' };
    if (!j.sig) {
      if (opts.requireSig) return { ok: false, reason: '引擎清单未签名（requireSig）' };
      return { ok: true, signed: false, reason: '未签名旧清单（仅靠 allowlist+sha256，生成侧应尽快签名）' };
    }
    const ok = crypto.verify(null, Buffer.from(engineManifestCanonical(j)), opts.publicKey || PUB, Buffer.from(j.sig, 'base64'));
    return ok ? { ok: true, signed: true } : { ok: false, reason: '引擎清单签名校验失败' };
  } catch (e) { return { ok: false, reason: '引擎清单验签异常' }; }
}

// 安装包哈希校验（清单里带 sha256 时强制比对；缺失即拒绝，fail-closed）
// 外部改流式，110MB 安装包不再整包读进内存
async function sha256ok(filePath, expect) {
  try {
    if (!expect) return false;
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(filePath);
    const done = new Promise((resolve, reject) => {
      s.on('data', d => h.update(d));
      s.on('error', reject);
      s.on('end', () => resolve(h.digest('hex')));
    });
    const hex = await done;
    return hex.toLowerCase() === String(expect).toLowerCase();
  } catch (e) { return false; }
}

const fs = require('fs');
module.exports = { verify, sha256ok, canonical, cmpVersion, checkAntiRollback, engineManifestCanonical, verifyEngineManifest, PUB };
