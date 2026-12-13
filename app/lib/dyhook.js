// 抖音隐形窗 preload 注入脚本（功能⑦ P2 捕获层）
// 在页面主世界（contextIsolation:false、sandbox:true）任何页面 JS 之前执行：包装 fetch/XHR，
// 沙箱 preload 无 Node require（旧实现 Node crypto 迫使 sandbox:false，
// 页面一旦逃逸 preload 环境即可达 Node）；tag 改纯 JS SHA-256 同步计算。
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
  // 纯 JS SHA-256（FIPS 180-4）：沙箱 preload 无 Node crypto。
  // 输入为 UTF-8 字符串，输出小写 hex；与主进程 crypto.createHash 同口径。
  var SHA_K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  function sha256Hex(str) {
    var bytes = new TextEncoder().encode(str);
    var bitLen = bytes.length * 8;
    var total = (((bytes.length + 9 + 63) >> 6) << 6);
    var msg = new Uint8Array(total);
    msg.set(bytes); msg[bytes.length] = 0x80;
    var dv = new DataView(msg.buffer);
    dv.setUint32(total - 4, bitLen >>> 0);
    dv.setUint32(total - 8, Math.floor(bitLen / 4294967296));
    var H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    var w = new Int32Array(64);
    var rr = function (x, n) { return (x >>> n) | (x << (32 - n)); };
    for (var off = 0; off < total; off += 64) {
      var i, t;
      for (i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4);
      for (i = 16; i < 64; i++) {
        var s0 = rr(w[i - 15], 7) ^ rr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        var s1 = rr(w[i - 2], 17) ^ rr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      var a=H[0],b=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],h=H[7];
      for (t = 0; t < 64; t++) {
        var S1 = rr(e,6) ^ rr(e,11) ^ rr(e,25);
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + SHA_K[t] + w[t]) | 0;
        var S0 = rr(a,2) ^ rr(a,13) ^ rr(a,22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) | 0;
        h=g; g=f; f=e; e=(d+t1)|0; d=c; c=b; b=a; a=(t1+t2)|0;
      }
      H[0]=(H[0]+a)|0; H[1]=(H[1]+b)|0; H[2]=(H[2]+c)|0; H[3]=(H[3]+d)|0;
      H[4]=(H[4]+e)|0; H[5]=(H[5]+f)|0; H[6]=(H[6]+g)|0; H[7]=(H[7]+h)|0;
    }
    return H.map(function (x) { return ('00000000' + (x >>> 0).toString(16)).slice(-8); }).join('');
  }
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
    if (nonce) {
      try { tag = sha256Hex(nonce + '\n' + u + '\n' + body); } catch (e) {}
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
