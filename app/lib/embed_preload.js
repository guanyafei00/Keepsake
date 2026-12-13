// 受控浏览器 preload（审查第二批 P1-2 + 复审 P2 点击劫持）：
// 浮条/信任条由 preload 隔离世界创建在 closed shadow DOM 内——页面主世界
// 拿不到按钮节点、改不了 shadow 内样式，也没有 contextBridge 通道可直调。
// 页面至多能动 host 元素本身（放大/透明/移位/移除），三重防篡改兜底：
//   ① MutationObserver 监听 host 属性与移除，立即恢复样式/重新挂载；
//   ② 点击时几何校验：按钮/host 尺寸、缩放比、祖先链 opacity/visibility、
//      点击点顶层元素必须是 host——全屏透明层形态一律拒绝触发；
//   ③ 一次性 nonce 只发给本 preload，主进程另查 senderFrame（见 embed_browser）。
// 复制不传 URL：主进程直接取窗口当前 URL，页面无从塞任意链接进剪贴板。
const { ipcRenderer } = require('electron');

let nonce = null;
let siteKey = null;

ipcRenderer.on('ks-embed:init', (_e, data) => {
  if (data && typeof data.nonce === 'string') nonce = data.nonce;
  if (data && typeof data.siteKey === 'string') siteKey = data.siteKey;
  ensureBars();
});

function act(type) {
  if (!nonce) return false;
  ipcRenderer.send('ks-embed:action', { type, nonce });
  return true;
}

// 几何防劫持校验（与 embed_browser.isSaneBarGeometry 同口径，沙箱 preload 不能
// require 本地模块故此处内联一份，改动须两处同步）：按钮被页面拉成全屏/透明/
// 缩放时 rect 与布局尺寸脱钩或祖先链透明，点击不触发动作。
function isSaneBarGeometry(btn, host, ev) {
  try {
    const br = btn.getBoundingClientRect();
    const hr = host.getBoundingClientRect();
    if (!(br.width >= 40 && br.width <= 280 && br.height >= 20 && br.height <= 60)) return false;
    if (!(hr.width > 0 && hr.width <= Math.max(640, window.innerWidth + 2) && hr.height > 0 && hr.height <= 120)) return false;
    if (btn.offsetWidth && Math.abs(br.width / btn.offsetWidth - 1) > 0.15) return false;
    if (btn.offsetHeight && Math.abs(br.height / btn.offsetHeight - 1) > 0.15) return false;
    let el = host;
    while (el) {
      const cs = getComputedStyle(el);
      if (parseFloat(cs.opacity) < 0.99 || cs.visibility !== 'visible' || cs.display === 'none') return false;
      // P2（第五批）：filter/mask/clip-path 等隐藏手法不在旧校验内——页面把 host
      // 挪进 filter:opacity(0)/mask/clip 的容器（或给 html/body 加）即可让浮条
      // 不可见却可点，叠在诱饵 UI 上劫持。祖先链任一命中即拒；transform 祖先
      // 会让 fixed 浮条被平移/旋转到诱饵位置（缩放已被 rect/offset 比拦截），一并拒。
      if (cs.filter && cs.filter !== 'none') return false;
      const mask = cs.maskImage || cs.webkitMaskImage;
      if (mask && mask !== 'none') return false;
      if (cs.clipPath && cs.clipPath !== 'none') return false;
      if (cs.contentVisibility && cs.contentVisibility !== 'visible') return false;
      if (cs.transform && cs.transform !== 'none') return false;   // P3：host 本身 transform 也拒（页面 !important 可覆盖 inline）
      // P3（夜审计·安全③）：独立变换属性 translate/rotate/scale 不进
      // transform——页面设 translate 即可移位浮条。任一非 none 即拒，
      // 且 HOST_STYLE 已钉死三者为 none（与 embed_browser 镜像同口径）。
      if (cs.translate && cs.translate !== 'none') return false;
      if (cs.rotate && cs.rotate !== 'none') return false;
      if (cs.scale && cs.scale !== 'none') return false;
      if (el === document.documentElement) break;
      el = el.parentElement;
    }
    if (ev && (ev.clientX < br.left || ev.clientX > br.right || ev.clientY < br.top || ev.clientY > br.bottom)) return false;
    if (ev && document.elementFromPoint(ev.clientX, ev.clientY) !== host) return false;
    return true;
  } catch (e) { return false; }
}

// P3：全部声明 !important——页面样式表 !important 旧可覆盖 inline 的
// transform/opacity/位置把浮条挪到诱饵上；inline !important 优先级最高。
// inset/width/height 等同时钉死，抵消 popover UA 样式（margin:auto 居中等）。
const imp = s => s.split(';').map(d => d.trim() + ' !important').join(';');
const HOST_STYLE = {
  bar: imp('position:fixed;inset:auto;left:0;right:0;top:auto;bottom:16px;width:auto;height:auto;max-width:none;max-height:none;overflow:visible;z-index:2147483647;display:flex;justify-content:center;opacity:1;visibility:visible;transform:none;translate:none;rotate:none;scale:none;filter:none;clip-path:none;margin:0;padding:0;border:none;background:transparent;color:inherit;pointer-events:none'),
  trust: imp('position:fixed;inset:auto;top:0;left:0;right:0;bottom:auto;width:auto;height:auto;max-width:none;max-height:none;overflow:visible;z-index:2147483647;display:block;opacity:1;visibility:visible;transform:none;translate:none;rotate:none;scale:none;filter:none;clip-path:none;margin:0;padding:0;border:none;background:transparent;color:inherit;pointer-events:auto'),
};
// P3 画在上面劫持：pointer-events:none 的不透明覆盖层 elementFromPoint
// 查不到，z-index 再大也只是普通层叠。host 进 top layer（manual popover）
// 后普通页面元素无论 z-index/pointer-events 都画不到浮条上面；页面后开
// 自己的 popover/dialog 时 guard 观察到即重新 showPopover 夺回顶层。
function raiseHost(host) {
  try {
    if (typeof host.showPopover !== 'function') return;
    if (host.matches(':popover-open')) host.hidePopover();
    host.showPopover();
  } catch (e) {}
}

function guardHost(host, kind) {
  let restoring = false;
  const restore = () => {
    if (restoring) return;
    restoring = true;
    try {
      // cssText 读回是浏览器归一化形态（inset 合并、border 展开…），与 HOST_STYLE
      // 原文永不相等——直比会在每次 mutation 时重设样式自激死循环。比对归一化缓存
      // （expando 在隔离世界，页面主世界不可见/不可伪造）。
      if (host.style.cssText !== host.__ksStyle) { host.style.cssText = HOST_STYLE[kind]; host.__ksStyle = host.style.cssText; }
      // P2（第五批）：被页面挪进隐藏容器（filter/mask/clip 祖先）也要抢回 body 直挂，
      // 旧实现只在断开连接时重挂，挪窝不触发
      if (document.body && host.parentElement !== document.body) document.body.appendChild(host);
      if (host.isConnected && typeof host.showPopover === 'function' && !host.matches(':popover-open')) raiseHost(host);
    } catch (e) {}
    restoring = false;
  };
  try {
    new MutationObserver(restore).observe(host, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    const watch = () => {
      try {
        if (document.body) new MutationObserver(restore).observe(document.body, { childList: true });
        new MutationObserver(restore).observe(document.documentElement, { childList: true });
        // 页面后开 popover/dialog（top layer）可能画到浮条上面：观察到
        // 相关节点/属性变化即把 host 重新抬到顶层（节流防观察风暴）
        let raiseTimer = null;
        const scheduleRaise = () => {
          if (raiseTimer) return;
          raiseTimer = setTimeout(() => { raiseTimer = null; if (host.isConnected) raiseHost(host); }, 50);
        };
        new MutationObserver(muts => {
          for (const m of muts) {
            const nodes = [...(m.addedNodes || []), m.target];
            if (nodes.some(n => n && n !== host && n.nodeType === 1
              && (n.hasAttribute && (n.hasAttribute('popover') || n.tagName === 'DIALOG')))) { scheduleRaise(); return; }
          }
        }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['popover', 'open'] });
      } catch (e) {}
    };
    if (document.body) watch();
    else document.addEventListener('DOMContentLoaded', watch, { once: true });
  } catch (e) {}
}

function makeHost(id, kind) {
  const host = document.createElement('div');
  host.id = id;
  try { host.setAttribute('popover', 'manual'); } catch (e) {}
  host.style.cssText = HOST_STYLE[kind];
  host.__ksStyle = host.style.cssText;
  const shadow = host.attachShadow({ mode: 'closed' });   // 页面不可达 shadow 内部
  guardHost(host, kind);
  return { host, shadow };
}

let barHost = null;
function ensureToolbar() {
  if (barHost && barHost.isConnected) return;
  if (!document.body) return;
  const { host, shadow } = makeHost('keepsake-bar-host', 'bar');
  barHost = host;
  // 参考图15：地址胶囊 + 底部居中双钮（归档当前作者｜下载当前作品）+ 窗底信任说明。
  // 原生窗口标题栏/地址栏不自绘（风险高），地址与登录态以只读胶囊显形真实 hostname。
  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;align-items:center;gap:6px;font:600 13px/1.4 system-ui,sans-serif';
  const addr = document.createElement('div');
  addr.textContent = '🔒 ' + location.hostname + ' · 受控浏览，登录态只存本机';
  addr.style.cssText = 'background:rgba(255,255,255,.92);color:#1D1D1F;font-size:11px;font-weight:500;padding:3px 12px;border-radius:999px;box-shadow:0 2px 10px rgba(0,0,0,.18);pointer-events:none';
  wrap.appendChild(addr);
  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;gap:8px;align-items:center;background:rgba(29,29,31,.94);color:#fff;padding:8px 10px;border-radius:999px;box-shadow:0 8px 28px rgba(0,0,0,.35);pointer-events:auto';
  const mk = (label, bg, color, type) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'border:none;background:' + bg + ';color:' + color + ';font-weight:600;padding:7px 16px;border-radius:999px;cursor:pointer;font:inherit;pointer-events:auto';
    b.addEventListener('click', (ev) => {
      if (!ev.isTrusted || !isSaneBarGeometry(b, host, ev)) return;
      if (act(type)) {
        const old = b.textContent; b.textContent = '处理中…';
        setTimeout(() => { b.textContent = old; }, 2500);
      }
    });
    return b;
  };
  bar.appendChild(mk('归档当前作者', '#0062CC', '#fff', 'author'));
  bar.appendChild(mk('下载当前作品', '#fff', '#1D1D1F', 'archive'));
  bar.appendChild(mk('复制链接', 'rgba(255,255,255,.14)', '#fff', 'copy'));
  wrap.appendChild(bar);
  const tip = document.createElement('div');
  tip.textContent = '播放后点「下载当前作品」一键归档 · 在作者主页点「归档当前作者」订阅追更';
  tip.style.cssText = 'font-size:11px;font-weight:500;color:#fff;background:rgba(29,29,31,.72);padding:2px 10px;border-radius:999px;pointer-events:none';
  wrap.appendChild(tip);
  shadow.appendChild(wrap);
  document.body.appendChild(host);
  raiseHost(host);
}

// B 级登录信任条（抖音受控窗）：同款 closed shadow，页面无法伪造/放大劫持「完成」。
let trustHost = null;
let trustHostNameEl = null;
function ensureTrustBar() {
  if (siteKey !== 'douyin') return;
  // P3 信任条写死 douyin.com：实际登录页可能是 iesdouyin/snssdk 等白名单域，
  // 写死域名会让用户对真实 origin 产生错误信任。显示当前页真实 hostname，
  // 导航后 ensureBars 重跑时同步更新。
  if (trustHost && trustHost.isConnected) {
    if (trustHostNameEl) trustHostNameEl.textContent = location.hostname;
    return;
  }
  if (!document.body) return;
  const { host, shadow } = makeHost('keepsake-trust-host', 'trust');
  trustHost = host;
  const bar = document.createElement('div');
  bar.style.cssText = 'display:flex;gap:8px;align-items:center;background:#17181c;color:#e8e8ec;padding:9px 14px;font:500 13px/1.4 system-ui,sans-serif;border-bottom:1px solid rgba(255,255,255,.12)';
  const lk = document.createElement('span'); lk.textContent = '🔒';
  const hostName = document.createElement('b'); hostName.textContent = location.hostname; trustHostNameEl = hostName;
  hostName.style.cssText = 'font-weight:700;color:#fff;flex:none';
  const tip = document.createElement('span');
  tip.textContent = '· 登录只保存在这台电脑的 Keepsake 里，用于高清归档；登录完成后点「完成」';
  tip.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.8';
  const mkBtn = (label, bg, color) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'border:none;background:' + bg + ';color:' + color + ';font-weight:600;padding:5px 12px;border-radius:8px;cursor:pointer;font:inherit';
    b.addEventListener('click', (ev) => {
      if (!ev.isTrusted || !isSaneBarGeometry(b, host, ev)) return;
      window.close();
    });
    return b;
  };
  bar.appendChild(lk); bar.appendChild(hostName); bar.appendChild(tip);
  bar.appendChild(mkBtn('取消', 'rgba(255,255,255,.12)', '#fff'));
  bar.appendChild(mkBtn('完成', '#007AFF', '#fff'));
  shadow.appendChild(bar);
  document.body.appendChild(host);
  raiseHost(host);
}

function ensureBars() {
  try { ensureToolbar(); ensureTrustBar(); } catch (e) {}
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensureBars, { once: true });
else ensureBars();
