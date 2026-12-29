// V07-10 失败解释同源库：任务失败 reason → 分类（网络/登录态/风控/磁盘/其他）+ 风控信号。
// riskguard.classifyError 与队列快照 errorKind 共用本模块（同源防正则漂移）。
// 口径：
//   kind: 'risk' | 'disk' | 'auth' | 'net' | 'other'（互斥，按判定顺序先命中先得）
//   riskSignal: 'captcha' | 'forbidden' | null——riskguard.classifyError 的返回值来源，
//     与 V07-08 风控语义严格一致（captcha/滑块→captcha；403/forbidden→forbidden）
'use strict';

const TAG = { risk: '风控', disk: '磁盘', auth: '登录态', net: '网络', other: '' };
const HINT = {
  risk: '站点弹出验证或拒绝访问：到 设置→账号风控 查看停手/冷却状态，稍后自动恢复',
  disk: '检查下载目录所在磁盘的空间与连接状态（设置→存储治理可看配额与用量）',
  auth: '到 设置→站点通行证 扫码登录或导入 cookies 后重试',
  net: '检查网络与代理（设置→网络代理），稍后点任务上的 ⟳ 重试',
  other: '查看原始报错定位；多数失败点 ⟳ 即可重试',
};

function classifyFail(msg) {
  const s = String(msg || '');
  // 风控（与 riskguard.classifyError 同正则——本函数是它唯一真源）
  if (/captcha|验证码|challenge|滑动|slider/i.test(s)) return { kind: 'risk', riskSignal: 'captcha', tag: TAG.risk, hint: HINT.risk };
  if (/403|forbidden/i.test(s)) return { kind: 'risk', riskSignal: 'forbidden', tag: TAG.risk, hint: HINT.risk };
  if (/\b412\b|-352|请求过于频繁|Precondition|\b429\b|rate.?limit|Too Many Requests/i.test(s)) return { kind: 'risk', riskSignal: null, tag: TAG.risk, hint: HINT.risk };
  // 磁盘
  if (/ENOSPC|no space|空间不足|磁盘|配额|read.?only|EROFS|写入失败/i.test(s)) return { kind: 'disk', riskSignal: null, tag: TAG.disk, hint: HINT.disk };
  // 登录态
  if (/登录|login|cookies?\b|凭据|Authentication|401|未登录|游客|members.?only|付费|会员|sign in|扫码/i.test(s)) return { kind: 'auth', riskSignal: null, tag: TAG.auth, hint: HINT.auth };
  // 网络
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|getaddrinfo|网络|断网|连接|SSL|TLS|certificate|proxy|代理|socket hang up|EPIPE|HttpError|NetworkError|unable to connect|CDN/i.test(s)) return { kind: 'net', riskSignal: null, tag: TAG.net, hint: HINT.net };
  return { kind: 'other', riskSignal: null, tag: TAG.other, hint: HINT.other };
}

module.exports = { classifyFail, TAG, HINT };
