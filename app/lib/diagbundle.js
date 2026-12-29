// V07-10c 一键脱敏诊断包：纯函数离线可测；主进程收集（settings.publicGet 白名单 /
// runEngine 引擎自检 / logs/*.log 尾部——日志写盘已自带 redact）后调 buildDiagBundle，
// 整体路径脱敏落盘 userData/diagnostics/。铁律：密钥名键（key/token/cookie/device…）
// 一律剔除；输出路径/用户目录整串替换占位符；单测断言密钥串与原路径绝不出现。
'use strict';

const SECRET_KEY = /key|token|secret|password|cookie|device|sessdata|pair|authorization/i;
// 名含密钥词但值无害的设置键（枚举/开关，不含任何凭据）——打码会丢有用诊断信息，保留
const HARMLESS_KEYS = new Set(['cookieBrowser']);

// 深洗密钥键：任何层级键名命中 SECRET_KEY → 值替换 [redacted]（notifyRemote.token 这类
// 嵌套 secret 也逃不掉；无害键白名单保留）
function scrubDeep(v) {
  if (Array.isArray(v)) return v.map(scrubDeep);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = (SECRET_KEY.test(k) && !HARMLESS_KEYS.has(k)) ? '[redacted]' : scrubDeep(v[k]);
    return o;
  }
  return v;
}

// 路径整串替换（长路径优先，防短路径先替换吃掉长路径前缀）
function redactPathsIn(s, paths) {
  let out = String(s || '');
  const uniq = [...new Set((paths || []).filter(Boolean).map(p => String(p)))].sort((a, b) => b.length - a.length);
  uniq.forEach((p, i) => { out = out.split(p).join('[PATH' + (i + 1) + ']'); });
  return out;
}

// 深度路径脱敏：对象树里所有字符串值替换路径（在 stringify 之前做——JSON 转义会把
// 反斜杠翻倍，对序列化文本做 split 会漏匹配）
function redactDeep(v, paths) {
  if (typeof v === 'string') return redactPathsIn(v, paths);
  if (Array.isArray(v)) return v.map(x => redactDeep(x, paths));
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = redactDeep(v[k], paths);
    return o;
  }
  return v;
}

function buildDiagBundle({ version, platform, arch, settings, engines, logTail, redactPaths }) {
  // 1) settings：深洗密钥键（publicGet 已白名单，这里第二道闸防白名单放宽漏密钥）
  const s = scrubDeep(settings || {});
  // 2) 组装（engines 形状守卫：只留 engine/ok/version/ms/detail 字段）
  const bundle = {
    v: 1,
    app: 'Keepsake',
    version: String(version || ''),
    platform: String(platform || ''),
    arch: String(arch || ''),
    generatedAt: new Date().toISOString(),
    settings: s,
    engines: (Array.isArray(engines) ? engines : []).map(e => e && typeof e === 'object' ? {
      engine: String(e.engine || ''),
      ok: e.ok === true,
      version: e.version != null ? String(e.version).slice(0, 80) : null,
      ms: Number.isFinite(Number(e.ms)) ? Number(e.ms) : null,
      detail: e.detail != null ? String(e.detail).slice(0, 160) : null,
    } : null).filter(Boolean),
    logTail: String(logTail || '').slice(-100 * 1024),   // 尾部 100KB 封顶
  };
  // 3) 对象树深度路径脱敏（outDir/userData/home 等整串替换占位符）再序列化
  const redacted = redactDeep(bundle, redactPaths || []);
  const json = JSON.stringify(redacted, null, 2);
  return { bundle: redacted, json };
}

module.exports = { buildDiagBundle, redactPathsIn, redactDeep, scrubDeep, SECRET_KEY };
