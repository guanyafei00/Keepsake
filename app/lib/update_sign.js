// 更新清单验签（门槛③：更新通道必须验签——无人在环的自动安装通道，被劫持=静默 RCE）
// 清单格式：{"version":"x.y.z","url":"https://...","sha256":"(可选)","notes":"更新内容(可选)","page":"发布页链接(可选)","sig":"base64"}
// 待签名原文（canonical）：`${version}|${url}|${sha256||''}|${notes||''}|${page||''}`
// notes/page 也进签名（2026-10-10）：更新内容会被渲染层展示，不签名=可被篡改成钓鱼文本。
// 注意：此 canonical 变更后 v0.1.0 老清单验签将失败——私有仓库期软件内下载本就不可用，全体走 GitHub 手动升级，可接受
// 私钥保管在作者本地 update-signing/private.pem，永不进仓库/安装包
const crypto = require('crypto');

// legacy 无日期清单兼容截止（2027-03-31T00:00:00Z）：之后 verify 拒绝
// 无 issuedAt/expiresAt 的清单，防旧签名清单被无限重放。迁移路径见上。
const LEGACY_SUNSET = Date.UTC(2027, 2, 31);
// 带日期清单的最长有效期：防误签出近乎永久有效的清单（重放窗口封顶）
const MAX_VALIDITY_MS = 366 * 24 * 3600 * 1000;
const PUB = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAvt9hm9nscwiEj61YWnTtKMvINgqoUVcsd9zp46ngFo4=
-----END PUBLIC KEY-----`;

// canonical v2（3.3）：JSON 数组长度无歧义；含 issuedAt/expiresAt 时一并入签。
// P2 第五批③：无 issuedAt/expiresAt 的清单（legacy 拼接 canonical 与无日期
// v3 同属此类）无过期、可无限重放旧签名清单——只兼容到 LEGACY_SUNSET，
// 之后一律拒绝；生成侧（tools/sign_update.js、_tools/sign_mac_manifest.js）
// 已切 issuedAt+expiresAt 入签，作者须在 sunset 前用新工具重签线上
// update.json/update-mac.json 并部署（旧客户端 canonical 本就认日期字段，
// 重签不影响存量客户端）。只带一个日期字段的清单视为残缺、直接拒绝。
// canonical v3（P1 v0.4.5 审查③）：清单带 arch（单架构）或 builds（双架构条目
// {arm64:{url,sha256},x64:{url,sha256}}）时走 v3，arch/builds 全量入签——
// 否则攻击者可把 arm64 清单的 arch 字段改成 x64 骗 Intel 机器装错架构包。
function normArch(a) {
  const s = String(a || '').trim().toLowerCase();
  if (s === 'arm64' || s === 'aarch64') return 'arm64';
  if (s === 'x64' || s === 'x86_64' || s === 'amd64' || s === 'intel') return 'x64';
  if (s === 'universal') return 'universal';
  return null;
}
function canonical(j) {
  if (j && (j.arch !== undefined || (j.builds && typeof j.builds === 'object'))) {
    const builds = (j.builds && typeof j.builds === 'object') ? j.builds : {};
    const rows = Object.keys(builds).sort().map(k => {
      const b = builds[k] || {};
      return [normArch(k) || k, b.url || '', b.sha256 || ''];
    });
    return JSON.stringify(['keepsake-update-v3', j.version || '', normArch(j.arch) || '', j.url || '', j.sha256 || '', j.notes || '', j.page || '', j.issuedAt || 0, j.expiresAt || 0, rows]);
  }
  if (j && (j.issuedAt !== undefined || j.expiresAt !== undefined)) {
    return JSON.stringify(['keepsake-update-v2', j.version || '', j.url || '', j.sha256 || '', j.notes || '', j.page || '', j.issuedAt || 0, j.expiresAt || 0]);
  }
  return `${j.version}|${j.url}|${j.sha256 || ''}|${j.notes || ''}|${j.page || ''}`;
}

// 从安装包 URL 文件名推断架构（dmg 命名 ${productName}-${version}-${arch}.dmg）。
// 推不出返回 null——调用方对 mac 必须 fail-closed，不能猜。
function archFromUrl(url) {
  const name = String(url || '').split(/[?#]/)[0].split('/').pop() || '';
  const m = /[-_.](arm64|aarch64|x64|x86_64|universal)\.(dmg|zip|pkg)$/i.exec(name);
  return m ? normArch(m[1]) : null;
}
// P1③：按本机架构选更新构建。arch=null（win）不做架构闸，取顶层 url/sha256。
// mac（arch=arm64/x64）：builds 双架构取本机条目，缺条目拒绝；单架构清单
// 以 arch 字段为准、无字段时从 URL 文件名推断，与本机不一致或推断不出
// 一律拒绝并给出可显形原因——错架构 bundle 替换后打不开且无回滚。
function selectUpdateBuild(j, arch) {
  if (!j || typeof j !== 'object') return { ok: false, reason: '更新清单格式错误' };
  const want = normArch(arch);
  if (j.builds && typeof j.builds === 'object' && Object.keys(j.builds).length) {
    if (!want) return { ok: false, reason: '更新清单为双架构格式但本机架构未知，已拒绝' };
    const key = Object.keys(j.builds).find(k => normArch(k) === want);
    const b = key ? j.builds[key] : null;
    if (!b || !b.url) return { ok: false, reason: `更新清单没有本机架构（${want}）的安装包，已拒绝更新——请到发布页手动下载对应架构版本` };
    if (!/^https:\/\//i.test(String(b.url))) return { ok: false, reason: '更新清单安装包地址非 https，已拒绝' };
    if (b.sha256 && !/^[0-9a-f]{64}$/i.test(String(b.sha256))) return { ok: false, reason: '更新清单 sha256 格式错误，已拒绝' };
    const urlArch = archFromUrl(b.url);
    if (urlArch && urlArch !== want && urlArch !== 'universal')
      return { ok: false, reason: `更新清单 ${want} 条目指向 ${urlArch} 安装包，架构不一致，已拒绝更新` };
    return { ok: true, arch: want, url: b.url, sha256: b.sha256 || '' };
  }
  if (!j.url) return { ok: false, reason: '更新清单缺安装包地址' };
  if (want) {
    const manifestArch = normArch(j.arch) || archFromUrl(j.url);
    if (!manifestArch)
      return { ok: false, reason: '更新清单未标明安装包架构（arch 字段与文件名均无法判定），为防装错架构已拒绝更新——请到发布页手动下载对应架构版本' };
    if (manifestArch !== want && manifestArch !== 'universal')
      return { ok: false, reason: `更新清单是 ${manifestArch} 架构安装包，与本机 ${want} 不一致，已拒绝更新——请到发布页手动下载 ${want} 版本` };
    return { ok: true, arch: manifestArch, url: j.url, sha256: j.sha256 || '' };
  }
  return { ok: true, arch: normArch(j.arch), url: j.url, sha256: j.sha256 || '' };
}

// 验签（详细版）：失败带可显形 reason（legacy 过期/清单过期与签名不符
// 必须能区分，否则作者不知道是该重签迁移还是清单被篡改）。
// opts: { now, publicKey, legacySunset（测试注入） }
function verifyDetailed(j, opts = {}) {
  try {
    if (!j || !j.version || !j.sig) return { ok: false, reason: '更新清单缺 version/sig，已拒绝' };
    const hasBuilds = j.builds && typeof j.builds === 'object' && Object.keys(j.builds).length > 0;
    if (!j.url && !hasBuilds) return { ok: false, reason: '更新清单缺安装包地址，已拒绝' };
    if (j.url && !/^https:\/\//i.test(String(j.url))) return { ok: false, reason: '更新清单安装包地址非 https，已拒绝' };
    if (j.sha256 && !/^[0-9a-f]{64}$/i.test(String(j.sha256))) return { ok: false, reason: '更新清单 sha256 格式错误，已拒绝' };
    if (hasBuilds) {
      for (const b of Object.values(j.builds)) {
        if (!b || !/^https:\/\//i.test(String(b.url || ''))) return { ok: false, reason: '更新清单双架构条目地址非 https，已拒绝' };
        if (b.sha256 && !/^[0-9a-f]{64}$/i.test(String(b.sha256))) return { ok: false, reason: '更新清单双架构条目 sha256 格式错误，已拒绝' };
      }
    }
    const now = opts.now || Date.now();
    const hasIssued = j.issuedAt !== undefined && j.issuedAt !== null && j.issuedAt !== '';
    const hasExpires = j.expiresAt !== undefined && j.expiresAt !== null && j.expiresAt !== '';
    const legacy = !hasIssued && !hasExpires;
    if (hasIssued !== hasExpires)
      return { ok: false, legacy: false, reason: '更新清单日期字段残缺（issuedAt/expiresAt 须成对入签），已拒绝——请用新版签名工具重签' };
    if (legacy) {
      const sunset = opts.legacySunset !== undefined ? opts.legacySunset : LEGACY_SUNSET;
      if (now > sunset)
        return { ok: false, legacy: true, reason: '更新清单为无过期时间的旧格式（legacy），兼容期已结束，已拒绝防重放——请作者用新版签名工具重签并部署 update.json/update-mac.json，或到发布页手动下载' };
    } else {
      const issued = Number(j.issuedAt), expires = Number(j.expiresAt);
      if (!Number.isFinite(issued) || !Number.isFinite(expires) || issued <= 0 || expires <= issued)
        return { ok: false, legacy: false, reason: '更新清单 issuedAt/expiresAt 不合法，已拒绝' };
      if (expires - issued > MAX_VALIDITY_MS)
        return { ok: false, legacy: false, reason: '更新清单有效期超过一年上限，已拒绝（防近乎永久有效的清单被重放）' };
      if (now > expires) return { ok: false, legacy: false, reason: '更新清单已过期，已拒绝——请作者重签部署，或到发布页手动下载' };
      if (issued > now + 24 * 3600 * 1000) return { ok: false, legacy: false, reason: '更新清单签发时间明显在未来，已拒绝' };
    }
    const ok = crypto.verify(null, Buffer.from(canonical(j)), opts.publicKey || PUB, Buffer.from(j.sig, 'base64'));
    return ok ? { ok: true, legacy } : { ok: false, legacy, reason: '更新清单签名校验失败（非官方发布或被篡改），已拒绝' };
  } catch (e) { return { ok: false, reason: '更新清单验签异常，已拒绝' }; }
}
// 验签失败（含缺 sig/过期/非 https/legacy 过兼容期）一律返回 false → 调用方必须拒绝更新
function verify(j, opts = {}) { return verifyDetailed(j, opts).ok; }

function cmpVersion(a, b) {
  const pa = String(a || '').replace(/^v/, '').split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/, '').split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}
// P2 第五批②：highestSeen 只代表「实际安装成功过的最高版本」。
// 旧实现检查时就落盘：坏版 0.5.0 仅被检查过、随后撤回，修复版 0.4.6
// （>当前 0.4.5、<已见 0.5.0）被防重放闸永久挡住。现：落盘只发生在
// 安装提交点（main app:applyUpdate，见 recordInstalledHighest），
// 检查路径只读；且 highestSeen > 当前版本必是「见过但没装上」
// （含旧版检查时落盘的存量毒化文件、安装失败残留），对账时回退
// 清除，不再挡修复版。已装版本由 currentVersion 本身防降级，
// highestSeen 不再承担未安装版本的重放防护（取舍见审查第五批②）。
function reconcileHighestSeen({ currentVersion, highestSeen } = {}) {
  if (!highestSeen) return null;
  if (currentVersion && cmpVersion(highestSeen, currentVersion) > 0) return null;   // 未实际装上：回退清除
  return highestSeen;
}
// 3.3 防降级重放：清单版本必须 > 当前版本且 >= 已实际安装的最高版本。
// 返回的 highestSeen 仅为对账后的有效值，调用方不得在检查时落盘新版本。
function checkAntiRollback(j, { currentVersion, highestSeen } = {}) {
  if (!j || !j.version) return { ok: false, reason: '清单缺 version' };
  if (currentVersion && cmpVersion(j.version, currentVersion) <= 0) return { ok: false, reason: '清单版本不高于当前版本（防降级）' };
  const effective = reconcileHighestSeen({ currentVersion, highestSeen });
  if (effective && cmpVersion(j.version, effective) < 0) return { ok: false, reason: '清单版本低于已安装最高版本（防重放）' };
  return { ok: true, highestSeen: effective };
}
// 安装提交成功后才记 highestSeen（单调不回退）；返回应落盘的值。
function recordInstalledHighest({ installedVersion, highestSeen } = {}) {
  if (!installedVersion) return highestSeen || null;
  return highestSeen && cmpVersion(highestSeen, installedVersion) > 0 ? highestSeen : installedVersion;
}

// ---- 1.2 引擎清单签名（复用更新私钥/公钥；生成侧用同一私钥签 engineManifestCanonical）----
// 格式 {kind:'keepsake-engine-manifest', version, issuedAt, expiresAt, entries:{key:{version,url,sha256,asset}}, sig}
function engineManifestCanonical(j) {
  const entries = (j && j.entries) || {};
  const rows = Object.keys(entries).sort().map(k => {
    const e = entries[k] || {};
    const row = [k, e.version || '', e.url || '', e.sha256 || '', e.asset || ''];
    // P2 第五批①：win ffmpeg 条目带 exeSha256（zip 内 exe 哈希）时入签；
    // 条件追加保证存量已签清单 canonical 不变。
    if (e.exeSha256) row.push(String(e.exeSha256).toLowerCase());
    return row;
  });
  return JSON.stringify(['keepsake-engine-manifest-v1', (j && j.version) || '', (j && j.issuedAt) || 0, (j && j.expiresAt) || 0, rows]);
}
function verifyEngineManifest(j, opts = {}) {
  try {
    if (!j || typeof j !== 'object' || !j.entries || typeof j.entries !== 'object') return { ok: false, reason: '引擎清单格式错误' };
    const now = opts.now || Date.now();
    // P3（夜审计·引擎/CI①）：签名引擎清单有效期封顶——旧实现只查 expiresAt
    // 是否已过：无 expiresAt 的签名清单永不过期、超长有效期（误签 100 年）
    // 照单全收，旧签名清单可被长期重放降级引擎。与应用更新清单同口径：
    // 带 sig 必须 issuedAt/expiresAt 成对入签、跨度 ≤ MAX_VALIDITY_MS
    // （366 天，签名工具 --days 上限同此）、未过期、签发不在明显未来。
    // 未签名清单走 pin 摘要锚（manifest_pin），日期不入 pin 摘要——带日期
    // 时仍做成对/跨度/过期校验防残缺清单，无日期 legacy pin 清单照旧放行。
    const hasIssued = j.issuedAt !== undefined && j.issuedAt !== null && j.issuedAt !== '';
    const hasExpires = j.expiresAt !== undefined && j.expiresAt !== null && j.expiresAt !== '';
    if (j.sig && !(hasIssued && hasExpires))
      return { ok: false, reason: '签名引擎清单缺 issuedAt/expiresAt（无有效期可长期重放降级），已拒绝——请用签名工具重签' };
    if (hasIssued !== hasExpires)
      return { ok: false, reason: '引擎清单日期字段残缺（issuedAt/expiresAt 须成对），已拒绝' };
    if (hasIssued && hasExpires) {
      const issued = Number(j.issuedAt), expires = Number(j.expiresAt);
      if (!Number.isFinite(issued) || !Number.isFinite(expires) || issued <= 0 || expires <= issued)
        return { ok: false, reason: '引擎清单 issuedAt/expiresAt 不合法，已拒绝' };
      if (expires - issued > MAX_VALIDITY_MS)
        return { ok: false, reason: '引擎清单有效期超过一年上限，已拒绝（防长期重放降级）' };
      if (now > expires) return { ok: false, reason: '引擎清单已过期' };
      if (issued > now + 24 * 3600 * 1000) return { ok: false, reason: '引擎清单签发时间明显在未来，已拒绝' };
    }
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
module.exports = { verify, verifyDetailed, LEGACY_SUNSET, MAX_VALIDITY_MS, sha256ok, canonical, cmpVersion, checkAntiRollback, reconcileHighestSeen, recordInstalledHighest, engineManifestCanonical, verifyEngineManifest, normArch, archFromUrl, selectUpdateBuild, PUB };
