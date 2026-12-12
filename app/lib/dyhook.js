// 抖音隐形窗 preload 注入脚本（功能⑦ P2 捕获层）
// 在页面主世界（contextIsolation:false）任何页面 JS 之前执行：包装 fetch/XHR，
// 把 /aweme/v1/web/aweme/detail/ 的响应原文存进 window.__ksDyHook（页面自身解析不受影响）。
// 主进程经 executeJavaScript 轮询读取。响应体用 clone() 复制，不消费原始流。
//
// 第二批来源校验（页面可伪造 hook 修复）：
//   ① 只记录 https + 抖音系域名（douyin.com/iesdouyin.com/snssdk.com）的
//      detail 请求与响应——页面 fetch 外站同名路径（CORS 放行即可）伪造的
//      body 不再入册；
//   ② items 只存在闭包里，__ksDyHook 冻结且 items getter 返回副本——页面
//      push/覆写改不到真账本；
//   ③ 每条记录带 tag = sha256(nonce + url + body)，nonce 由主进程经
//      additionalArguments 下发、只活在 preload 闭包；页面读到 tag 也算不出
//      新 body 的 tag。主进程逐条验 tag，无效一律忽略（不计被拦壳）。
(function () {
  if (window.__ksDyHook) return;
  var items = [];
  var nonce = '';
  try {
    var argv = (typeof process !== 'undefined' && process.argv) || [];
    for (var i = 0; i < argv.length; i++) {
      if (String(argv[i]).indexOf('--ks-dy-nonce=') === 0) nonce = String(argv[i]).slice('--ks-dy-nonce='.length);
    }
  } catch (e) {}
  var sha256 = null;
  try { sha256 = require('crypto').createHash; } catch (e) { /* 无 crypto 时 tag 为空，主进程全拒（fail-closed） */ }
  var DETAIL_RE = /aweme\/v1\/web\/aweme\/detail/;
  var HOSTS = ['douyin.com', 'iesdouyin.com', 'snssdk.com'];

  function isDetailUrl(raw) {
    try {
      var u = new URL(String(raw || ''), window.location.href);
      if (u.protocol !== 'https:' || u.username || u.password) return false;
      var hostOk = HOSTS.some(function (h) { return u.hostname === h || u.hostname.endsWith('.' + h); });
      return hostOk && DETAIL_RE.test(u.pathname);
    } catch (e) { return false; }
  }
  function record(url, body) {
    var u = String(url).slice(0, 200);
    var tag = '';
    if (sha256 && nonce) {
      try { tag = sha256('sha256').update(nonce + '\n' + u + '\n' + body, 'utf8').digest('hex'); } catch (e) {}
    }
    items.push({ url: u, body: body, ts: Date.now(), tag: tag });
    if (items.length > 8) items.shift();
  }

  var H = {};
  Object.defineProperty(H, 'items', {
    enumerable: true,
    get: function () { return items.slice(); },   // 副本：页面 push 不进真账本
  });
  Object.freeze(H);
  try {
    Object.defineProperty(window, '__ksDyHook', { value: H, writable: false, configurable: false, enumerable: true });
  } catch (e) { window.__ksDyHook = H; }

  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      var url = '';
      try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch (e) {}
      var p = origFetch.apply(this, arguments);
      if (isDetailUrl(url)) {
        p.then(function (res) {
          try {
            if (res && res.url && !isDetailUrl(res.url)) return;   // 重定向落外站不记
            res.clone().text().then(function (txt) { record(url, txt); }).catch(function () {});
          } catch (e) {}
        }).catch(function () {});
      }
      return p;
    };
  }

  var OrigOpen = XMLHttpRequest.prototype.open;
  var OrigSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__ksUrl = u; return OrigOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () {
    var xhr = this;
    this.addEventListener('load', function () {
      try {
        var url = String(xhr.__ksUrl || '');
        if (isDetailUrl(url) && (xhr.responseType === 'text' || xhr.responseType === '')) {
          if (xhr.responseURL && !isDetailUrl(xhr.responseURL)) return;
          record(url, String(xhr.responseText || ''));
        }
      } catch (e) {}
    });
    return OrigSend.apply(this, arguments);
  };
})();
