// 抖音隐形窗 preload 注入脚本（功能⑦ P2 捕获层）
// 在页面主世界（contextIsolation:false）任何页面 JS 之前执行：包装 fetch/XHR，
// 把 /aweme/v1/web/aweme/detail/ 的响应原文存进 window.__ksDyHook（页面自身解析不受影响）。
// 主进程经 executeJavaScript 轮询读取。响应体用 clone() 复制，不消费原始流。
(function () {
  if (window.__ksDyHook) return;
  var H = { items: [] };
  window.__ksDyHook = H;
  var DETAIL_RE = /aweme\/v1\/web\/aweme\/detail/;

  var origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      var url = '';
      try { url = typeof input === 'string' ? input : (input && input.url) || ''; } catch (e) {}
      var p = origFetch.apply(this, arguments);
      if (DETAIL_RE.test(url)) {
        p.then(function (res) {
          try {
            res.clone().text().then(function (txt) {
              H.items.push({ url: String(url).slice(0, 200), body: txt, ts: Date.now() });
              if (H.items.length > 8) H.items.shift();
            }).catch(function () {});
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
        if (DETAIL_RE.test(url) && (xhr.responseType === 'text' || xhr.responseType === '')) {
          H.items.push({ url: url.slice(0, 200), body: String(xhr.responseText || ''), ts: Date.now() });
          if (H.items.length > 8) H.items.shift();
        }
      } catch (e) {}
    });
    return OrigSend.apply(this, arguments);
  };
})();
