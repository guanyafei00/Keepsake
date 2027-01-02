const $ = id => document.getElementById(id);
let items = [];

// UI v4 §2.1：body 平台类（Win 圆角收小 / Segoe 字体栈 / 自绘标题栏显隐）——UA 判断零主进程依赖
document.body.classList.add(/Windows NT/.test(navigator.userAgent) ? 'platform-win' : (/Mac OS X|Macintosh/.test(navigator.userAgent) ? 'platform-mac' : 'platform-other'));

// P3 单槽 toast 覆盖：连续操作时后一条瞬间盖掉前一条（错误提示被
// 成功提示吞掉最常见）。改队列顺序展示：每条完整停留，错误类更久，
// 同文案去重，队列上限 5（超限丢最旧的非错误条）。
const _toastQ = [];   // 当前堆叠中的状态卡（上限 5，同文案去重；进度卡在同一栈上方）
// 统一状态卡（与引擎下载卡同款）：kind=run 进行中/ok 成功/err 失败/warn 注意/info 提示。
// 调用方可显式传 toast(msg,{kind})；未传按文案判定，错误显形不吞（去重只刷新计数）。
function toast(msg, opts) {
  const text = String(msg || ''); if (!text) return;
  const kind = (opts && opts.kind) || (/失败|错误|无法|拒绝|未成功|异常/.test(text) ? 'err'
    : /…$|\.\.\.|正在|开始下载/.test(text) ? 'run'
    : /✓|完成|成功|已保存|已更新|已下载|可用/.test(text) ? 'ok'
    : /未填入|请先|没有|还没|注意|检测到/.test(text) ? 'warn' : 'info');
  const isErr = kind === 'err';
  const dup = _toastQ.find(q => q.text === text);
  if (dup && !isErr) return;
  if (dup && isErr) {   // 同文案错误重复发生不得被去重吞掉：刷新停留并计数显形
    dup.count = (dup.count || 1) + 1;
    const b = dup.card.querySelector('b'); if (b) b.textContent = dup.title + '（×' + dup.count + '）';
    clearTimeout(dup.timer); dup.timer = setTimeout(dup.dismiss, 6000);
    return;
  }
  const host = $('toast'); if (!host) return;
  const card = document.createElement('div');
  card.className = 'status-card toast-card ' + kind;
  if (isErr) card.setAttribute('role', 'alert');
  const sep = text.indexOf('——');
  const title = sep > 0 ? text.slice(0, sep) : text;
  const sub = sep > 0 ? text.slice(sep + 2) : '';
  card.innerHTML = '<b></b>' + (sub ? '<span class="toast-sub status-sub"></span>' : '') + '<button type="button" class="toast-x status-x" aria-label="关闭提示">✕</button><i class="toast-bar status-bar"></i>';
  card.querySelector('b').textContent = title;
  if (sub) card.querySelector('.toast-sub').textContent = sub;
  const entry = { text, title, isErr, card, timer: null, count: 1 };
  const dismiss = () => { clearTimeout(entry.timer); const i = _toastQ.indexOf(entry); if (i >= 0) _toastQ.splice(i, 1); card.remove(); };
  entry.dismiss = dismiss;
  card.querySelector('.toast-x').onclick = dismiss;
  const life = isErr ? 8000 : kind === 'warn' ? 6000 : 3600;   // 错误停留更久，不被成功提示盖掉
  const bar = card.querySelector('.toast-bar');
  bar.style.transition = 'transform ' + life + 'ms linear';
  requestAnimationFrame(() => { bar.style.transform = 'scaleX(0)'; });
  entry.timer = setTimeout(dismiss, life);
  _toastQ.push(entry);
  while (_toastQ.length > 5) { const old = _toastQ.find(q => !q.isErr) || _toastQ[0]; old.dismiss(); }
  host.appendChild(card);
  // 栈内滚动时新卡在底部：append 后滚到底，否则新提示藏在可视区外（2026-12-16 前端批）
  const stack = $('statusStack');
  if (stack) requestAnimationFrame(() => { stack.scrollTop = stack.scrollHeight; });
}
// P2 第四批①：设置保存统一闸——IPC 抛错/回 {ok:false} 都显形失败，
// 成功才报成功（旧一批 save* 无条件 toast 成功，落盘失败用户全无感知，
// 开关还停在假状态）。失败时 loadSettings 回滚控件到落盘真值。
let _lastSaveThunk = null;   // 最近一次保存动作（thunk），保存失败就地卡「重试保存」重跑同一动作
let _saveGen = 0, _failedSaveGen = -1;   // 代次：失败后已有更新保存时，旧 thunk 不得再重试覆盖新值
async function saveCall(thunk, opts) {
  _saveGen++;
  if (typeof thunk === 'function' && !(opts && opts.noRetry)) _lastSaveThunk = thunk;
  try { return await (typeof thunk === 'function' ? thunk() : thunk); }
  catch (e) { return { ok: false, reason: '保存失败：' + translateError(e && e.message ? e.message : String(e)) + '——检查磁盘空间与权限后重试（改动未生效）' }; }
}
function saveFailed(r) {
  if (r && r.ok !== false) { dismissSaveFail(); return false; }
  _failedSaveGen = _saveGen;
  const reason = (r && r.reason) || '保存失败——检查磁盘空间与权限后重试（改动未生效）';
  toast(reason);
  const card = $('saveFailCard'), why = $('saveFailReason');
  if (card && why) { why.textContent = reason; card.hidden = false; }
  try { loadSettings({ force: true }); } catch (e) {}   // 回滚强制回填 select/checkbox（聚焦也不挡），文本框仍受 dirty 保护
  return true;
}
function dismissSaveFail() { const c = $('saveFailCard'); if (c) c.hidden = true; }
async function retryLastSave() {
  if (!_lastSaveThunk) { dismissSaveFail(); return toast('没有可重试的保存动作，请重新操作一次'); }
  if (_failedSaveGen !== _saveGen) { dismissSaveFail(); return toast('此后已有更新的保存，未重试旧值——以最新设置为准'); }
  const thunk = _lastSaveThunk;
  const r = await saveCall(thunk);
  if (r && r.ok !== false) { _lastSaveThunk = null; dismissSaveFail(); toast('已重新保存 ✓'); try { loadSettings(); } catch (e) {} }
  else saveFailed(r);
}
// 2026-12-08 全局切换动画：容器重排后复播 pageIn（remove→reflow→add 强制重启动画）
function swapAnim(el) { if (!el) return; el.classList.remove('anim-pagein'); void el.offsetWidth; el.classList.add('anim-pagein'); }

// UI 键盘可达性——给所有带 onclick 的非按钮元素补 tabindex/role，回车/空格触发
function a11yEnhance(root) {
  const scope = root && root.querySelectorAll ? root : document;
  const sel = '[onclick]:not(button):not(a):not(input):not(select):not(textarea):not([tabindex])';
  if (scope !== document && scope.matches && scope.matches(sel)) { scope.setAttribute('tabindex', '0'); scope.setAttribute('role', 'button'); }
  scope.querySelectorAll(sel)
    .forEach(el => { el.setAttribute('tabindex', '0'); el.setAttribute('role', 'button'); });
}
document.addEventListener('keydown', e => {
  // 仅回车触发（2026-12-07）：空格键已让位给档案库 QuickLook 预览（Eagle 交互），
  // role=button 元素回车仍可打开；原生 <button> 的空格行为不受影响
  if (e.key === 'Enter' && e.target.getAttribute && e.target.getAttribute('role') === 'button' && e.target.tagName !== 'BUTTON' && !e.target.closest('.ks-row')) {
    e.preventDefault(); e.target.click();
  }
  // A4 无障碍（审计 P0-5）：通用弹窗 Tab 焦点陷阱（不困陷也不逃逸）。
  // Esc 分层关闭不在这里做——既有规范层（quickPreview→⌘K→模态→抽屉）在下方独立 listener，勿重复
  const modal = document.getElementById('modal');
  if (!modal || modal.style.display !== 'flex' || e.key !== 'Tab') return;
  {
    const focusables = modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    else if (!modal.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
  }
});
// 设置微交互（借鉴 PixivBatchDownloader 设置卡片化，clean-room）：点击含开关的设置行空白处=切换开关。
// （设置名点开说明这个微交互不抄：Keepsake 的说明文案本就同行可见，再加浮层是重复信息——违背文案规则）
document.addEventListener('click', e => {
  const row = e.target.closest('#page-settings .row');
  if (!row) return;
  if (e.target.closest('input,select,button,textarea,a,details,label,.btn-mini,.note')) return;
  const chk = row.querySelector('input[type="checkbox"]');
  if (!chk || chk.disabled || typeof chk.onchange !== 'function') return;   // 父开关关闭时子控件 disabled，行点击不得绕过
  chk.checked = !chk.checked;
  chk.onchange.call(chk);   // 内联 onchange="saveXxx(this.checked)" 以 chk 为 this，切换后立即落盘
});
let _a11yT = null;
const _a11yRoots = new Set();
// P3 夜审计渲染④：旧实现任何 DOM 变动（顶栏每秒心跳）都触发全文档
// querySelectorAll 扫描。现只收集新增节点子树、且仅当新增内容含
// 待增强元素时才排程，a11yEnhance 限定在新增子树内扫。
new MutationObserver(muts => {
  let hit = false;
  for (const m of muts) for (const n of m.addedNodes) {
    if (n.nodeType !== 1) continue;
    if ((n.matches && n.matches('[onclick]:not(button):not(a):not(input):not(select):not(textarea):not([tabindex])'))
      || (n.querySelector && n.querySelector('[onclick]:not(button):not(a):not(input):not(select):not(textarea):not([tabindex])'))) {
      _a11yRoots.add(n); hit = true;
    }
  }
  if (!hit) return;
  clearTimeout(_a11yT);
  _a11yT = setTimeout(() => {
    const roots = [..._a11yRoots]; _a11yRoots.clear();
    for (const r of roots) if (r.isConnected) a11yEnhance(r);
  }, 150);
}).observe(document.body, { childList: true, subtree: true });
document.addEventListener('DOMContentLoaded', a11yEnhance);

// 错误翻译层（把引擎的工程师语言翻译成用户能懂的行动建议；原文悬停可见
function translateError(e) {
  const s = String(e || '');
  if (/Keepsake 不会绕过访问限制|已被发布者删除|没有认出这篇文章/.test(s)) return s;   // 文章引擎的错误本就是人话，直通不走通用翻译
  if (/\b412\b|-352|请求过于频繁|Precondition/i.test(s)) return 'B 站限流中：稍等几分钟会自动重试，或到设置→站点通行证扫码登录后再试';
  if (/\b429\b|Too Many Requests|rate.?limit/i.test(s)) return '请求太快被限流：稍后会自动重试';
  if (/\b403\b/.test(s)) return '站点拒绝访问：可能需要登录（设置→站点通行证扫码）或链接已失效';
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|网络/i.test(s)) return '网络超时：点任务上的 ⟳ 重试一下';
  if (/404|not found|不存在|Unable to download|Unsupported URL/i.test(s)) return '链接失效或暂不支持：确认链接能在这台设备的浏览器里打开';
  if (/private|members-only|付费|登录.*观看/i.test(s)) return '该内容需要登录或会员：到设置→站点通行证扫码登录后再试';
  if (/直链可能已过期|探测到分段流|页面加载超时|验证|CDN/.test(s)) return '抖音/快手直连下载失败：站点可能弹了验证，稍后点 ⟳ 重试（重试会重新探测新链）';
  if (/视频号/.test(s)) return s;
  if (/tiktok/i.test(s)) return 'TikTok 需要代理网络：请到设置里配置代理后重试';
  if (/ENOENT|no such file/i.test(s)) return '文件或目录出了问题：检查设置里的下载目录是否可用';
  if (/HTTP Error 5\d\d/i.test(s)) return '站点服务器开小差了：稍后点 ⟳ 重试';
  return s.length > 80 ? s.slice(0, 80) + '…' : s;
}

// ===== B 级错误码渲染表（2026-11-29）：码在主进程 queue.errCodeOf 生成，这里只管人话 + 下一步动作 =====
// 任务卡带 errCode 时走这张表（凹面底 + 彩色小图标 + 一句人话 + 右侧下一步按钮）；无码/老快照回落 translateError。
const ERR_UI = {
  DY_LOGIN:   { ico:'warn', tone:'yellow', title:'抖音需要登录', hint:'登录一次，高清捕获自动生效', act:'douyin', label:'打开抖音登录' },
  DY_BLOCKED: { ico:'warn', tone:'yellow', title:'被抖音风控拦截', hint:'已自动重试多次仍未放行，过段时间再试', act:'wait', label:'等待冷却后重试' },
  DY_CAPTCHA: { ico:'warn', tone:'yellow', title:'抖音没给出视频信息', hint:'可能弹出了验证，打开站点完成验证后再试', act:'douyin', label:'打开站点验证' },
  GONE:       { ico:'x', tone:'red', title:'作品已删除或不可见', hint:'原链接已失效，无法下载', act:'local', label:'查看本地副本' },
  PRIVATE:    { ico:'warn', tone:'yellow', title:'内容需要登录或会员', hint:'登录后再试', act:'login', label:'去登录' },
  RATE:       { ico:'warn', tone:'yellow', title:'请求太快被限流', hint:'稍等几分钟会自动重试', act:'wait', label:'等待冷却' },
  DENIED:     { ico:'warn', tone:'yellow', title:'站点拒绝访问', hint:'可能需要登录，或链接已失效', act:'proxy', label:'检查代理' },
  NOTFOUND:   { ico:'x', tone:'red', title:'链接失效或暂不支持', hint:'确认链接能在浏览器里打开', act:'repaste', label:'重新粘贴' },
  NET:        { ico:'warn', tone:'red', title:'网络连不上', hint:'检查网络或代理后重试', act:'proxy', label:'检查代理' },
  SERVER:     { ico:'warn', tone:'red', title:'站点服务器开小差了', hint:'稍后重试', act:'retry', label:'现在重试' },
};
function errActHtml(t, e, cls) {
  if (!e || !e.act) return '';
  const b = (fn, label, title) => cls === 'btn'
    ? `<button type="button" class="btn-ghost" onclick="${fn}"${title ? ` title="${title}"` : ''}>${esc(label)}</button>`
    : `<span class="act" style="cursor:pointer;flex:none;color:var(--acc2);font-weight:600" onclick="${fn}"${title ? ` title="${title}"` : ''}>${esc(label)}</span>`;
  switch (e.act) {
    case 'douyin': return b('openDouyinWin()', e.label);
    case 'retry': return b(`retryTask('${escAttr(t.id)}')`, e.label);
    case 'wait': return b(`retryTask('${escAttr(t.id)}')`, e.label, '不等冷却立即重试（可能再次被限流）');
    case 'login': return b('openLogin()', e.label, '打开 B站扫码登录；其他站点到设置→站点通行证');
    case 'proxy': return b(`_gotoSettingsCard('set-proxy')`, e.label) + b(`retryTask('${escAttr(t.id)}')`, '重试');
    case 'repaste': return b(`repasteTask('${escAttr(t.id)}')`, e.label, '把链接放回粘贴框，改好后重新提交');
    case 'local': return (t.filePath || t._destPath)
      ? b(`openFileFolderById('${escAttr(t.id)}')`, e.label, '打开本地副本所在文件夹')
      : b(`removeTask('${escAttr(t.id)}')`, '移除记录', '源站已删且无本地副本，只删任务记录');
    default: return '';
  }
}
function repasteTask(id) {
  const t = (typeof items !== 'undefined' ? items : []).find(x => x.id === id);
  const el = $('tbUrl'); if (!el) return;
  if (t && t.url) el.value = t.url;
  el.focus(); el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  toast('链接已放回粘贴框，确认无误后回车重新提交');
}
// ===== C1 任务步骤时间线 v2（2026-12-02 主理人拍板接入其余四步）=====
// 后端无逐阶段事件流（v4 交接降级口径的延续）：前端用任务现有字段推断。
// 识别：engine 有值=done / queued 无 engine=now / error 无 engine=fail。
// 探测：_probing 且无进度=now（正在读取视频信息）；progress>0 或 _probing===false=done；
//       error 且无进度=fail 落这步（识别已完成，失败发生在探测/下载初期）。
// 下载：downloading 且进度>0=now；>=100=done；error 且有进度=fail 落这步。
// 落盘：filePath 出现即 done（下载流只在真实文件路径确定后才写入）。
// 后处理：仅 _transcribe 任务参与——asrStates preparing/running=now，done=done，error=fail，
//         任务完成但转写未启动=now（待转写）；无转写需求=skip（淡灰，避免误读成 bug）。
const TL_STEPS = ['识别', '探测', '下载', '落盘', '后处理'];
function taskTimeline(t) {
  const st = ['wait', 'wait', 'wait', 'wait', 'wait'];
  const prog = t.progress || 0;
  const asr = t._transcribe ? asrStates[t.filePath] : null;
  if (t.status === 'done' || t.status === 'partial') {
    st[0] = st[1] = st[2] = st[3] = 'done';
    if (t._transcribe) st[4] = asr ? (asr.state === 'done' ? 'done' : (asr.state === 'error' ? 'fail' : 'now')) : 'now';
    else st[4] = 'skip';
  } else if (t.status === 'error' || t.error) {
    if (t.engine) {
      st[0] = 'done';
      if (prog > 0) { st[1] = 'done'; st[2] = 'fail'; }
      else st[1] = 'fail';
      if (t.filePath) st[3] = 'done';
    } else {
      st[0] = 'fail';
    }
  } else {
    if (t.engine || t.status === 'downloading' || prog > 0) st[0] = 'done';   // 已在下载=识别必然完成，engine 字段缺失不回灰
    else if (t.status === 'queued') st[0] = 'now';
    if (st[0] === 'done') {
      if (t._probing && prog <= 0) st[1] = 'now';
      else if (prog > 0 || t.status === 'downloading' || t._probing === false) st[1] = 'done';
    }
    if (st[1] === 'done') {
      if (prog >= 100) st[2] = 'done';
      else if (t.status === 'downloading') st[2] = 'now';
    }
    if (st[2] === 'done' && t.filePath) st[3] = 'done';
    if (st[3] === 'done' && t._transcribe) {
      st[4] = asr ? (asr.state === 'done' ? 'done' : (asr.state === 'error' ? 'fail' : 'now')) : 'now';
    } else if (st[3] === 'done' && !t._transcribe) st[4] = 'skip';
  }
  return `<div class="tl">${TL_STEPS.map((lb, i) => {
    const cls = st[i];
    let em = '';
    if (i === 0 && cls === 'done' && t.engine) em = `<em>${esc(engName(t.engine))}</em>`;
    else if (i === 4 && t._transcribe && asr && (cls === 'now' || cls === 'fail')) em = `<em>${esc(asrStatus(t)) || (cls === 'now' ? '待转写' : '失败')}</em>`;
    return `<span class="tl-s ${cls}"><i class="tl-d"></i><b>${lb}</b>${em}</span>${i < TL_STEPS.length - 1 ? `<i class="tl-l ${cls === 'done' ? 'on' : ''}"></i>` : ''}`;
  }).join('')}</div>`;
}
// 由码构造状态行 HTML（doneCard / 组内任务卡共用；errCode 无匹配返回 null 由调用方回落）
function errLineHtml(t) {
  const e = t.error && t.errCode && ERR_UI[t.errCode];
  if (!e) return null;
  const act = errActHtml(t, e, 'span');
  return `<span class="errrow"><span style="color:var(--${e.tone});flex:none;display:inline-flex">${ico(e.ico,13)}</span><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(e.title)}——${esc(e.hint)}</span>${act}</span>`;
}

// ===== pick 胶囊选项（v0.6 纯胶囊：状态即 .on class；旧双元素模式引用了不存在的 checkbox id，曾致顶层脚本崩溃）=====
const PICKS = [['pickSubs','subs'],['pickAudio','audio'],['pickTrans','trans']];
// 2026-12-16 主人拍板：三选项恢复在任务页粘贴栏下方（确认框内也可改）；状态内存对象+localStorage 持久化
let _dlOpts = { subs:false, audio:false, trans:false };
function togglePick(pickId) {
  const key = (PICKS.find(x => x[0] === pickId) || [])[1];
  if (key) { _dlOpts[key] = !_dlOpts[key]; saveOpts(); syncTaskOptPills(); }
}
// 任务页粘贴栏下三按钮与 _dlOpts 同步（选中带颜色、未选白底黑字）
function syncTaskOptPills() {
  for (const [id, key] of PICKS) {
    const b = document.getElementById(id); if (!b) continue;
    b.classList.toggle('on', !!_dlOpts[key]);
    b.setAttribute('aria-pressed', String(!!_dlOpts[key]));
  }
}
function syncPicks() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('keepsake-opts') || '{}'); } catch (e) {}
  for (const [, key] of PICKS) _dlOpts[key] = !!saved[key];
}
function currentOpts() { return { ..._dlOpts }; }
function saveOpts() { localStorage.setItem('keepsake-opts', JSON.stringify(currentOpts())); }
// localStorage key 迁移：fetchie-opts / dgo-opts → keepsake-opts（历史品牌名 Fetchie → DGO → Keepsake，兼容读旧值）
try {
  const legacy = localStorage.getItem('fetchie-opts') || localStorage.getItem('dgo-opts');
  if (legacy && !localStorage.getItem('keepsake-opts')) localStorage.setItem('keepsake-opts', legacy);
  localStorage.removeItem('fetchie-opts');
  localStorage.removeItem('dgo-opts');
} catch (e) {}
try { syncPicks(); syncTaskOptPills(); } catch (e) { console.warn('syncPicks fail:', e.message); }
try { if (typeof syncSubAddOpts === 'function') syncSubAddOpts(); } catch (e) {}   // 顶层初始化防再犯：崩了也不能断掉后续绑定

let _adding = false;
// ★★#6 粘贴先探测（机制借鉴 Parabolic 的元数据确认，clean-room）：输入框停止输入 600ms 后
// 自动识别首条链接，把「将用什么引擎、下的是什么」亮给用户看，再由用户点「加入队列」确认。
// 纯 UI 预览：不入队、不阻塞，识别失败只是不显示（真正的校验仍以 queue:add 后端为准）
let _probeSeq = 0, _probeTimer = null;
function probeUrls() {
  const strip = $('probeStrip');
  const seq = ++_probeSeq;
  const urls = ($('tbUrl') ? $('tbUrl').value : '').split('\n').map(s => s.trim()).filter(Boolean);
  clearTimeout(_probeTimer);
  if (!urls.length || !/^https?:\/\//i.test(urls[0])) { strip.style.display = 'none'; return; }
  _probeTimer = setTimeout(async () => {
    try {
      const meta = await window.keepsake.identify(urls[0]);
      if (seq !== _probeSeq) return;   // 用户已继续输入，本轮结果作废
      if (meta.engine === 'invalid') {
        strip.textContent = '无法识别：' + (meta.reason || '不支持的链接');
      } else {
        strip.textContent = engName(meta.engine) + ' · ' + (meta.title || urls[0])   // P1：状态行走 textContent 防 XSS，不放 SVG/emoji，只留引擎名
          + (urls.length > 1 ? '（共 ' + urls.length + ' 条，已识别第 1 条）' : '');
      }
      strip.style.display = 'block';
    } catch (e) { if (seq === _probeSeq) strip.style.display = 'none'; }
  }, 600);
}
let _confirm = null;   // #41 确认卡片挂起的待添加任务 { url, opts }
// 直接批量入队（多链接 / 确认后「仍要添加」共用路径；原 addUrls 主体抽离）
async function _doAddTasks(urls, opts) {
  const r = await window.keepsake.addTasks(urls, opts);
  const n = (r && r.added ? r.added.length : 0);
  const dup = (r && r.duplicates ? r.duplicates.length : 0);
  const inv = (r && r.invalid ? r.invalid.length : 0);
  let msg = '已加入队列 ' + n + ' 个任务' + (opts.audio ? '（仅音频）' : '') + (opts.subs ? '（带字幕）' : '') + (opts.trans ? '（自动转写）' : '');
  if (dup) msg += '；' + dup + ' 个已在队列中，已跳过';
  if (inv) msg += '；' + inv + ' 个链接无法识别，未加入';
  toast(msg);
  return { added: n, duplicates: dup, invalid: inv, addedIds: (r && Array.isArray(r.added)) ? r.added.slice() : [] };
}
// ★★#41 粘贴先探测再确认卡片：单条链接点「加入队列」→ 先 identify 探测（25s 超时）拿标题/作者/封面，
// 弹确认卡片，用户点「开始下载」才真正入队；探测失败给「仍要添加」兜底；多条链接维持直通批量入队
let _addingFrom = null;
function syncAddingButtons(busy) {
  const defs = [['rvSubAddBtn','识别并添加'],['btnTbAdd','归档'],['btnTaskAdd','加入队列'],['btnAdd','＋ 加入队列']];
  defs.forEach(([id, label]) => { const b = $(id); if (b) { b.disabled = busy; b.textContent = busy ? '识别中…' : label; b.setAttribute('aria-busy', busy ? 'true' : 'false'); } });
}
function subAddError(message) {
  const box = $('rvSubError'), input = $('rvSubUrl');
  if (box) { box.textContent = message || ''; box.hidden = !message; }
  if (input) input.setAttribute('aria-invalid', message ? 'true' : 'false');
}
// ===== Omnibar 提示卡（preview 终态：输入时识别类型提示，Enter 走 addUrls 确认卡链路）=====
function tbUrlEnter(e) {
  if (e.key !== 'Enter' || e.isComposing) return;
  const v = e.target.value.trim();
  if (v && !/^https?:\/\//i.test(v) && !/^www\./i.test(v)) openCmdk(v); else addUrls('tb');
}
function omniHint(v) {
  const card = $('omniCard'); if (!card) return;
  const s = (v || '').trim();
  if (!s) { card.classList.remove('open'); card.innerHTML = ''; return; }
  const isUrl = /^https?:\/\//i.test(s) || /^www\./i.test(s);
  card.innerHTML = isUrl
    ? `<div class="omni-row"><b>链接已识别</b><span class="rv-meta">Enter 归档 · 单帖入队，主页地址自动建订阅</span></div>`
    : `<div class="omni-row"><b>本地检索</b><span class="rv-meta">非链接输入 → Enter 调出 Ctrl+K 全文搜索</span></div>`;
  card.classList.add('open');
}
document.addEventListener('click', (e) => {
  const w = $('tbPasteWrap'), c = $('omniCard');
  if (c && c.classList.contains('open') && w && !w.contains(e.target)) { c.classList.remove('open'); }
}, true);

// 批量粘贴（参考图04）：多行 textarea + 逐条报数；模态内附最近手动添加与支持范围
function openBatchPaste() {
  const recent = (typeof items !== 'undefined' && Array.isArray(items) ? items : []).filter(t => !t._subId).slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).slice(0, 5);
  const recentHtml = recent.length ? recent.map(t => `<div class="trow"><span class="tag ${t.status === 'done' ? 'ok' : t.status === 'error' ? 'err' : 'neutral'}">${esc(stName[t.status] || t.status)}</span><span class="tt" title="${escHtmlAttr(t.url || '')}">${esc(prettyTaskTitle(t))}</span><span class="meta">${t.addedAt ? esc(timeAgo(t.addedAt)) : ''}</span></div>`).join('') : '<div class="trow"><span class="tt meta">暂无手动添加记录</span></div>';
  openModal('批量粘贴链接', `
    <div style="font-size:12px;line-height:1.7;color:var(--txt2);margin-bottom:8px">一行一条链接（也可用分号分隔，或逗号后接新链接），提交后逐条报数：加入 / 重复跳过 / 无法识别。主页链接请走订阅页粘贴建订阅。</div>
    <textarea id="batchUrls" rows="7" placeholder="https://…&#10;https://…" aria-label="批量链接" style="width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid var(--line);border-radius:var(--r-md);font:inherit;font-size:13px;background:var(--panel2);color:var(--txt);resize:vertical"></textarea>
    <div id="batchResult" style="font-size:12px;line-height:1.8;margin-top:8px"></div>
    <div class="drawer-sec">最近手动添加</div>${recentHtml}
    <div class="drawer-sec">支持范围</div>
    <div style="font-size:12px;line-height:1.8;color:var(--txt2)">视频：B站 / YouTube 等 yt-dlp 支持站点 · 图文：小红书 / Pixiv / 图站（gallery-dl）· 文章：公众号 / 知乎等文章页 · 直连：抖音 / 快手等受控捕获。无法识别的链接会逐条列出，不会静默丢弃。</div>
    <div style="margin-top:14px;display:flex;gap:8px;justify-content:flex-end"><button class="btn-mini" onclick="closeModal()">取消</button><button class="btn-dl" style="padding:8px 18px" onclick="doBatchPaste(this)">逐条加入队列</button></div>`);
  setTimeout(() => { const t = $('batchUrls'); if (t) t.focus(); }, 60);
}
async function doBatchPaste(btn) {
  const ta = $('batchUrls'), out = $('batchResult'); if (!ta || !out) return;
  const urls = splitPasteUrls(ta.value);
  if (!urls.length) { out.innerHTML = '<span style="color:var(--red)">先粘贴至少一条链接</span>'; return; }
  if (btn) { btn.disabled = true; btn.textContent = '识别中…'; }
  try {
    const r = await window.keepsake.addTasks(urls, currentOpts());
    const added = (r && r.added) || [], dup = (r && r.duplicates) || [], inv = (r && r.invalid) || [];
    out.innerHTML = `共 ${urls.length} 条：<b>已加入 ${added.length}</b> · 重复跳过 ${dup.length} · 无法识别 ${inv.length}`
      + (dup.length ? '<br>重复：' + dup.map(u => esc(u)).join('<br>') : '')
      + (inv.length ? '<br><span style="color:var(--red)">无法识别：</span>' + inv.map(x => esc(x.url) + '（' + esc(x.reason || '无法识别') + '）').join('<br>') : '');
    if (added.length || dup.length) ta.value = inv.map(x => x.url).join('\n');
    toast('批量添加：已加入 ' + added.length + ' 条' + (inv.length ? '，' + inv.length + ' 条无法识别' : ''));
    if (added.length) _markFlashTasks(added);   // 关模态回任务页时新行仍高亮可辨
  } catch (e) { out.innerHTML = '<span style="color:var(--red)">加入失败：' + esc(translateError(e && e.message)) + '</span>'; }
  finally { if (btn) { btn.disabled = false; btn.textContent = '逐条加入队列'; } }
}
// 粘贴拆分：换行/分号必拆；逗号仅当其后紧跟新链接（http/www）才拆——
// URL 查询串/路径里的逗号（如 ?a=1,2）不得把单条链接切成两条坏链接
function splitPasteUrls(text) {
  return String(text || '').split(/[\n\r]+/).flatMap(line =>
    line.split(/[;；]+|[,，](?=\s*(?:https?:\/\/|www\.))/).map(x => x.trim()).filter(Boolean));
}
let _forceOnceUrl = null;
function _profileChoice(url) {
  window._profileChoiceUrl = url;
  openModal('这是主页链接', `
    <div style="font-size:13px;line-height:1.8;color:var(--txt2);word-break:break-all">${esc(url)}</div>
    <div style="font-size:12px;line-height:1.7;color:var(--txt2);margin-top:6px">建订阅会回溯历史并持续追更；只下载这一条则按单条内容入队，不建订阅。</div>
    <div style="margin-top:14px;display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap"><button class="btn-mini" onclick="closeModal()">取消</button><button class="btn-mini" onclick="_profileOnce()">只下载这一条</button><button class="btn-dl" style="padding:8px 18px" onclick="_profileSub()">建订阅并回溯</button></div>`);
}
async function _profileSub() { const url = window._profileChoiceUrl; window._profileChoiceUrl = null; closeModal(); if (!url) return; const r = await addSubFromUrl(url, 0); if (!r || !r.ok) subAddError(friendlySubFail((r && r.reason) || '添加订阅失败')); }
function _profileOnce() { const url = window._profileChoiceUrl; window._profileChoiceUrl = null; closeModal(); if (!url) return; _forceOnceUrl = url; const el = $('tbUrl'); if (el) el.value = url; addUrls('tb'); }
async function addUrls(fromId) {
  if (_adding) return;
  const srcId = fromId === 'subPage' ? 'rvSubUrl' : fromId === 'task' ? 'taskUrl' : 'tbUrl';   // 任务页手动栏与顶栏共用同一入队链路
  const srcEl = $(srcId);
  // 多链接拆分（借鉴 Hitomi Downloader，clean-room）：换行 / 逗号 / 分号 / 空白皆可分隔，
  // 一轮解析后逐条入队；URL 本身不含这些分隔符，误拆风险可忽略
  const submittedValue = (srcEl || {}).value || '';
  const urls = splitPasteUrls(submittedValue);
  if (!urls.length) return toast('先粘贴至少一个链接哦');
  _adding = true; _addingFrom = srcId; syncAddingButtons(true); subAddError('');
  // P3：识别是异步的（最长 25s），期间用户可能已粘贴下一条——只在输入框仍是提交内容时才清空，
  // 改动过的新输入原样保留（旧实现无条件清空，新链接被吞）。
  // 复审第三批 P3 清空失效：异步识别期间队列推送会触发 renderP2 重建
  // #urls 节点并把旧值恢复进新节点，srcEl 已脱离 DOM——清它等于没清。
  // 清空时按 id 重查当前节点再比对/清空；新输入（值已变）仍保留不吞。
  const accepted = () => { const cur = $(srcId) || srcEl; if (cur && cur.value === submittedValue) cur.value = ''; const card = $('omniCard'); if (card) { card.classList.remove('open'); card.innerHTML = ''; } subAddError(''); if (fromId !== 'subPage') switchPage('tasks'); };   // 入队/确认卡落点统一任务页，新行随后高亮滚动
  try {
    if (urls.length > 1) {
      const _mr = await _doAddTasks(urls, currentOpts());
      // P3 夜审计渲染③：全无效时不清空输入框，链接保留可改后重试
      if (_mr.added || _mr.duplicates) { accepted(); _afterEnqueued(_mr.addedIds, urls); } else subAddError('链接无法识别，未加入队列——检查链接格式后重试');
      $('probeStrip').style.display = 'none'; return;
    }
    const url = urls[0];
    if (isProfileUrl(url) && _forceOnceUrl !== url) {
      if (fromId === 'subPage') { const r = await addSubFromUrl(url, 0); if (r && r.ok) accepted(); else subAddError(friendlySubFail((r && r.reason) || '添加订阅失败')); return; }
      accepted(); _profileChoice(url); return;   // 顶栏粘贴主页：二选一（建订阅并回溯 / 只下载这一条）
    }
    _forceOnceUrl = null;
    let meta;
    try { meta = await window.keepsake.identify(url, 25000); }
    catch (e) { meta = { engine: 'yt-dlp', ok: false, reason: String(e && e.message || e) }; }
    if (meta.engine === 'feed') { const r = await addSubFromUrl(url, 0); if (r && r.ok) accepted(); else subAddError(friendlySubFail((r && r.reason) || '添加订阅失败')); return; }
    const card = await Promise.race([
      window.keepsake.confirmCard(url, meta),
      new Promise(res => setTimeout(() => res({ mode: 'fail', reason: '确认卡片组装超时', domain: '' }), 8000)),
    ]).catch(() => ({ mode: 'fail', reason: '确认卡片组装失败', domain: '' }));
    if (card.mode === 'invalid') { const msg = '无法识别：' + (card.reason || '不支持的链接'); toast(msg); subAddError(msg); return; }
    _confirm = { url, fromId, opts: currentOpts(), entries: card.entries || null };
    accepted(); renderConfirmCard(card);
  } catch (err) { const msg = '加入队列失败：' + translateError(err && err.message ? err.message : '未知错误'); toast(msg); subAddError(msg); }
  finally { _adding = false; _addingFrom = null; syncAddingButtons(false); }
}
// UI v4 §4：主页/频道地址白名单（精确匹配 URL 形态，单帖内容链接不误判）
function isProfileUrl(u) {
  // YouTube 与 subs.classify 同口径：频道形态（@handle/channel/c/user，可带 tab 后缀），单视频不算主页
  return /https?:\/\/(?:space\.bilibili\.com\/\d+(?:\/(?:favlist\?[^#]*fid=\d+|lists\/\d+))?\/?(?:[?#].*)?$|(?:www\.)?bilibili\.com\/(?:watchlater|list\/watchlater)\/?(?:[?#].*)?$|(?:www\.|m\.)?youtube\.com\/(?:@[\w.-]+|channel\/[\w-]+|c\/[\w.-]+|user\/[\w.-]+)(?:\/(?:videos|shorts|streams|playlists|community|about|featured))?\/?(?:[?#].*)?$|(?:www\.|m\.)?youtube\.com\/playlist\?[^#]*list=[\w-]+|(?:www\.|m\.)?youtube\.com\/watch\?[^#]*\bv=[\w-]+[^#]*&list=[\w-]+|(?:www\.|m\.)?youtube\.com\/watch\?[^#]*\blist=[\w-]+[^#]*&v=[\w-]+|x\.com\/(?!i\/)[\w]{1,15}\/?$|www\.instagram\.com\/[\w.]+\/?$|weibo\.com\/u\/\d+\/?$|www\.xiaohongshu\.com\/user\/profile\/\w+|pixiv\.net\/users\/\d+\/bookmarks|pinterest\.[\w.]+\/[\w.-]+\/[\w.-]+\/?$|deviantart\.com\/[\w-]+\/(?:favourites|collections)|flickr\.com\/photos\/[\w@.-]+\/(?:favorites|albums\/\d+|sets\/\d+)|tumblr\.com\/liked\/by\/[\w-]+|(?:www\.)?instagram\.com\/[\w.]+\/saved|x\.com\/i\/(?:bookmarks|lists\/\d+)|x\.com\/[\w]{1,15}\/likes)/i.test(u);
}
function confirmCoverFail(img) { const d = document.createElement('div'); d.className = 'confirm-cover-ph a1'; d.setAttribute('role','img'); d.setAttribute('aria-label','暂无封面'); d.innerHTML = ico('video', 26); img.replaceWith(d); }
// 确认卡片：封面（dataURL）+ 标题 + 作者 + 时长 + 引擎标识 + 域名；fail 态给「仍要添加」兜底
function renderConfirmCard(card) {
  const { url } = _confirm || {};
  const eng = { meta: 'yt-dlp', gdl: 'gallery-dl', direct: 'direct', article: 'article' }[card.mode] || 'yt-dlp';
  const badge = card.mode === 'fail' ? '<span class="tag err">探测失败</span>' : '<span class="tag ok">平台已识别</span> ' + engIcon(eng) + ' ' + engName(eng);
  const titleLine = card.mode === 'meta' ? esc(card.title || url)
    : card.mode === 'gdl' ? '图站链接，将使用 gallery-dl 归档'
    : card.mode === 'direct' ? '直连链接（抖音 / 小红书 / 快手等，下载时自动嗅探提取）'
    : card.mode === 'article' ? '文章页面，将存档为可离线阅读的文章'
    : '探测失败';
  const metaBits = [];
  if (card.uploader) metaBits.push('作者：' + esc(card.uploader));
  if (card.durationText) metaBits.push('时长 ' + esc(card.durationText));
  if (card.isPlaylist) { metaBits.push('合集 · ' + (card.entryCount || '?') + ' 项'); const _td = (card.entries || []).reduce((a, en) => a + (Number(en.duration) || 0), 0); if (_td) metaBits.push('总时长约 ' + Math.round(_td / 60) + ' 分钟'); }
  if (card.domain) metaBits.push(esc(card.domain));
  const note = card.mode === 'fail'
    ? '<div style="font-size:12px;color:var(--red);margin-top:10px">' + esc(card.reason || '无法解析此链接') + '——可以直接添加，入队后引擎会再次尝试</div>'
    : (card.mode === 'gdl' ? '<div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-top:10px">图站归档由 gallery-dl 引擎处理（无 yt-dlp 元数据可探测），已按域名识别</div>' : '');
  const opts = (_confirm && _confirm.opts) || {};
  const pill = (on, label, key) => `<button type="button" class="opt-pill${on ? ' on' : ''}" aria-pressed="${!!on}" data-opt-key="${key}" onclick="toggleConfirmOpt(this.dataset.optKey,this)" title="点选切换，选中带颜色、未选白底黑字">${label}</button>`;
  const optsRow = `<div class="confirm-opts" style="margin-top:12px">${pill(opts.subs, '带字幕', 'subs')}${pill(opts.audio, '仅音频', 'audio')}${pill(opts.trans, '转写', 'trans')}<span class="meta">下载后在任务队列查看进度</span></div>`;
  const btns = card.mode === 'fail'
    ? '<button class="btn-mini" style="color:var(--acc2)" onclick="doConfirmAdd()">仍要添加</button>'
    : '<button class="btn-dl" style="padding:8px 18px" onclick="doConfirmAdd()">开始下载</button>';
  openModal('确认下载', `
    <div style="display:flex;gap:14px;align-items:flex-start">
      ${card.cover ? `<span style="position:relative;flex:none;display:inline-block"><img class="confirm-cover" src="${escHtmlAttr(card.cover)}" alt="视频封面" onerror="confirmCoverFail(this)">${card.isPlaylist ? `<span class="work-dur">合集 · ${card.entryCount || '?'}P</span>` : ''}</span>` : `<div class="confirm-cover-ph a${coverHash(card.title || url)}" role="img" aria-label="暂无封面">${ico(card.mode === 'gdl' ? 'image' : card.mode === 'article' ? 'doc' : 'video', 26)}${card.isPlaylist ? `<span class="work-dur">合集 · ${card.entryCount || '?'}P</span>` : ''}</div>`}
      <div style="flex:1;min-width:0">
        <div style="font-weight:700;font-size:14px;word-break:break-all">${titleLine}</div>
        <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-top:6px">${badge}${card.uploader ? ' · 作者：' + esc(card.uploader) : ''}</div>
        ${metaBits.filter(b => !b.startsWith('作者：')).length ? `<div style="font-size:12px;line-height:1.6;color:var(--txt2)">${metaBits.filter(b => !b.startsWith('作者：')).join(' · ')}</div>` : ''}
        <div style="font-size:12px;line-height:1.6;color:var(--txt2);word-break:break-all;margin-top:8px">${esc(url || '')}</div>
      </div>
    </div>${_plPickerHTML(card)}${optsRow}${note}
    <div style="margin-top:14px;display:flex;gap:8px;align-items:center;justify-content:flex-end">
      <span class="meta" style="margin-right:auto">取消后链接会回到输入框，不会丢失</span>
      ${btns}
      <button class="btn-mini" onclick="cancelConfirm()">取消</button>
    </div>`, { hideClose: true });
}
// 功能⑨ 分P挑选：确认卡在合集/多P时插入勾选列表（默认全选，可反选/只选前10）；
// 不勾任何项=整个合集不下（按钮提示）；_plSel 存勾选的序号集合，doConfirmAdd 组装 --playlist-items
let _plSel = null;
function _plPickerHTML(card) {
  if (!card.isPlaylist || !card.entries || !card.entries.length) return '';
  _plSel = new Set(card.entries.map((_, i) => i + 1));   // 默认全选
  const rows = card.entries.map((en, i) => {
    const t = en.title ? String(en.title).slice(0, 60) : ('第 ' + (i + 1) + ' 项');
    const dur = en.duration ? ' · ' + Math.round(en.duration / 60) + '分钟' : '';
    return `<label style="display:flex;gap:7px;align-items:center;padding:3px 2px;cursor:pointer;font-size:12px;color:var(--txt)"><input type="checkbox" data-pl="${i + 1}" checked onchange="_plToggle(${i + 1},this.checked)"><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${i + 1}. ${esc(t)}${dur}</span></label>`;
  }).join('');
  return `
    <div style="margin-top:12px;border:1px solid var(--line);border-radius:var(--r-md);padding:8px 10px;background:var(--panel2)">
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px">
        <b style="font-size:13px">挑选分P</b>
        <span id="plCount" style="font-size:12px;color:var(--acc2)">已选 ${card.entries.length} 项</span>
        <span style="flex:1"></span>
        <button class="btn-mini" onclick="_plAll(true)">全选</button>
        <button class="btn-mini" onclick="_plAll(false)">全不选</button>
        <button class="btn-mini" onclick="_plFirst10()">前 10</button>
      </div>
      <div style="max-height:180px;overflow-y:auto">${rows}</div>
    </div>`;
}
function _plBoxes() { return [...document.querySelectorAll('input[data-pl]')]; }
function _plToggle(n, on) { if (!_plSel) return; on ? _plSel.add(n) : _plSel.delete(n); const el = document.getElementById('plCount'); if (el) el.textContent = '已选 ' + _plSel.size + ' 项'; }
function _plAll(on) { _plBoxes().forEach(c => { c.checked = on; _plToggle(+c.dataset.pl, on); }); }
function _plFirst10() { _plBoxes().forEach(c => { const on = +c.dataset.pl <= 10; c.checked = on; _plToggle(+c.dataset.pl, on); }); }
function toggleConfirmOpt(key, btn) {
  if (!_confirm) return;
  _confirm.opts = _confirm.opts || {};
  _confirm.opts[key] = !_confirm.opts[key];
  _dlOpts[key] = !!_confirm.opts[key]; saveOpts(); syncTaskOptPills();
  if (btn) { btn.classList.toggle('on', !!_confirm.opts[key]); btn.setAttribute('aria-pressed', String(!!_confirm.opts[key])); }
}
let _confirmBusy = false;
async function doConfirmAdd() {
  if (_confirmBusy) return;   // 连点防重复入队
  if (!_confirm) return closeModal();
  const { url, opts, entries } = _confirm;
  if (entries && entries.length) {
    if (!_plSel || !_plSel.size) { toast('没勾任何分P——勾选要下载的项，或点取消'); return; }
    if (_plSel.size < entries.length) {   // 部分勾选才裁剪；全选不传 --playlist-items，保持整单语义（entries 探测截断 200，全选裁剪会丢后续分P）
      const nums = [..._plSel].sort((a, b) => a - b);
      // 连续段压缩成 yt-dlp 区间表达式（1,2,3,7 → 1-3,7）
      const parts = []; let s = nums[0], p = nums[0];
      for (let i = 1; i <= nums.length; i++) {
        if (i < nums.length && nums[i] === p + 1) { p = nums[i]; continue; }
        parts.push(s === p ? String(s) : s + '-' + p);
        if (i < nums.length) { s = nums[i]; p = nums[i]; }
      }
      opts.playlistItems = parts.join(',');
    }
  }
  // P3 夜审计渲染③：入队失败/全无效不清 _confirm——closeModal 据此把
  // 链接恢复回来源输入框（旧实现先清 _confirm，失败后链接无处找回）
  _confirmBusy = true;
  document.querySelectorAll('#modalBody button').forEach(b => { b.disabled = true; });
  let _addedIds = null;
  try {
    const _r = await _doAddTasks([url], opts);
    if (_r.added || _r.duplicates) { _confirm = null; _addedIds = _r.addedIds; }
  } catch (err) { toast('加入队列失败：' + (err && err.message ? err.message : '未知错误') + '——链接已恢复到输入框，检查格式或网络后重试'); }
  finally { _confirmBusy = false; }
  closeModal();
  if (_addedIds) _afterEnqueued(_addedIds, [url]);   // 切任务页 + 高亮/滚动到新行
}
function cancelConfirm() { closeModal(); }   // 恢复链接统一在 closeModal（取消/Esc/点遮罩/关闭钮同路）

const engIcon = e => e === 'yt-dlp' ? ico('video',16) : e === 'gallery-dl' ? ico('image',16) : e === 'direct' ? ico('link',16) : e === 'article' ? ico('doc',16) : e === 'feed' ? ico('feed',16) : ico('info',16);
// P1 图标统一：线性 SVG sprite 助手（与侧栏 SVG 同风格），s 为像素尺寸，缺省 15
const ico = (n, s) => '<svg class="ico"' + (s ? ' style="width:' + s + 'px;height:' + s + 'px"' : '') + ' aria-hidden="true"><use href="#i-' + n + '"></use></svg>';
const engName = e => e === 'yt-dlp' ? '视频' : e === 'gallery-dl' ? '图文' : e === 'direct' ? '直连' : e === 'article' ? '文章' : e === 'feed' ? 'RSS 订阅' : '识别中';
// #32 本土平台徽标：从任务链接/落盘路径推断所属站点（卡片 meta 行展示）
const siteBadgeOf = t => {
  const u = String(t.url || ''); const p = String(t.filePath || '');
  if (/douyin\.com|iesdouyin/i.test(u) || /[\\/]douyin[\\/]/i.test(p)) return '抖音';
  if (/xiaohongshu\.com|xhslink\.com/i.test(u) || /[\\/]xiaohongshu[\\/]/i.test(p)) return '小红书';
  if (/channels\.weixin\.qq\.com/i.test(u) || /[\\/]weixin_channels[\\/]/i.test(p)) return '视频号';
  if (/kuaishou\.com|chenzhongtech/i.test(u) || /[\\/]kuaishou[\\/]/i.test(p)) return '快手';
  return '';
};
const stName = { queued:'排队中', downloading:'下载中', held:'冷却中', done:'已完成', partial:'部分成功', error:'失败', canceled:'已取消', interrupted:'已中断', ignored:'已忽略' };   // #39 interrupted：异常退出未完成的任务；ignored：用户忽略的链接（黑名单）；partial：A2 部分成功（图组 okN<total）
const heldMin = ms => Math.max(1, Math.ceil(ms/60000));

const selectedTaskIds = new Set();
let _bulkBusy = false, _taskGrouped = false;
function prettyTaskTitle(t) {
  const title = String(t.title || t.url || '未命名任务').replace(/^(\[订阅(?:回溯)?\])\s*订阅\s*\d+\s*·?\s*/, '$1 ').trim();
  if (!/^https?:\/\//i.test(title)) return title;
  return title.replace(/^https?:\/\/(www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '').slice(0, 64);
}
function taskGroupOf(t) {
  const m = String(t.title || '').match(/^\[(?:订阅回溯|订阅)\]\s*(.+?)\s*·/);
  if (m) return /^订阅\s*\d+$/.test(m[1]) ? '旧订阅任务' : m[1];
  return t.uploader || '粘贴的任务';
}
let _taskManualOnly = false;   // 仅看手动：手动 = 无订阅来源（!_subId），与档案库手动视图同口径
const _flashTaskIds = new Set();
function isManualTask(t) { return !!t && !t._subId; }
function toggleTaskManualOnly(force) {
  _taskManualOnly = typeof force === 'boolean' ? force : !_taskManualOnly;
  const b = $('taskManualOnlyBtn'); if (b) b.setAttribute('aria-pressed', String(_taskManualOnly));
  render();
}
function _markFlashTasks(ids) {
  (ids || []).forEach(id => { if (id) _flashTaskIds.add(String(id)); });
  if (_flashTaskIds.size) setTimeout(() => { _flashTaskIds.clear(); document.querySelectorAll('.taskrow.flash').forEach(el => el.classList.remove('flash')); }, 6000);
}
function _afterEnqueued(ids, urls) {
  switchPage('tasks');
  let flash = (ids || []).filter(Boolean).map(String);
  if (!flash.length && Array.isArray(urls) && urls.length) {   // 全重复时高亮已在队列的那条（最新手动同 URL）
    const hit = items.filter(t => isManualTask(t) && urls.includes(t.url)).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))[0];
    if (hit) flash = [String(hit.id)];
  }
  _markFlashTasks(flash);
  const scrollToNew = () => { try { render(); } catch (e) {} const row = flash.length && document.querySelector('.taskrow[data-task-id="' + CSS.escape(flash[0]) + '"]'); if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' }); };
  requestAnimationFrame(scrollToNew);
  setTimeout(scrollToNew, 400);   // 队列推送晚到时再滚一次（新行刚进快照）
}
// 渲染预算 200 按段分配：进行中/已结束各保底 100（一段不足 100 时余量给另一段），
// 已结束段内按 addedAt 降序——订阅历史再多也挤不掉最新手动任务
function taskRowBudget(actN, finN, total) {
  const cap = total == null ? 200 : total;
  if (actN + finN <= cap) return [actN, finN];
  const act = Math.min(actN, Math.max(Math.min(100, cap), cap - finN));
  return [act, cap - act];
}
function visibleTaskList() {
  const pool = _taskManualOnly ? items.filter(isManualTask) : items;
  const active = pool.filter(t => ['queued','downloading','held'].includes(t.status));
  // 已结束段（完成/部分成功/失败/取消/中断/忽略）统一按 addedAt 降序：最新在最前
  const finished = pool.filter(t => ['done','partial','error','canceled','interrupted','ignored'].includes(t.status))
    .slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  return p2TaskViewMode === 'active' ? active : p2TaskViewMode === 'done' ? finished : active.concat(finished);
}
function taskPill(t) {
  const tone = t.status === 'done' ? 'ok' : t.status === 'partial' ? 'warn' : ['error','canceled'].includes(t.status) ? 'err' : ['held','interrupted'].includes(t.status) ? 'warn' : ['queued','downloading'].includes(t.status) ? 'run' : t.status === 'ignored' ? 'neutral' : '';
  return `<span class="rv-pill rv-pill--${tone}">${esc(stName[t.status] || t.status || '—')}</span>`;
}
// 队列条内展开（2026-12-16 主人拍板取消独立任务详情区）：五步时间线+错误说明+已忽略说明都在条内
const _expandedTaskIds = new Set();
function toggleTaskExpand(id) {
  const k = String(id);
  _expandedTaskIds.has(k) ? _expandedTaskIds.delete(k) : _expandedTaskIds.add(k);
  render();
}
function taskExpandHtml(t) {
  const optsTxt = [t._subs && '带字幕', t._audio && '仅音频', t._transcribe && '转写'].filter(Boolean).join(' · ') || '默认';
  let h = taskTimeline(t)
    + `<div class="tx-url">${esc(stName[t.status] || t.status || '—')} · 重试 ${t.retryCount || 0}/${t.maxRetries != null ? t.maxRetries : '—'} · 选项：${esc(optsTxt)}${t.addedAt ? ' · ' + new Date(t.addedAt).toLocaleString('zh-CN') + ' 添加' : ''}</div>`
    + (t.url ? `<div class="tx-url">${esc(t.url)}</div>` : '');
  if (t.error || t.status === 'error' || t.status === 'partial') {
    const e = t.errCode && ERR_UI[t.errCode];
    const label = e ? e.title : (t.status === 'partial' ? '部分成功' : '任务失败');
    const hint = e ? e.hint : translateError(t.error || '');
    // V07-10b 失败分类徽标（主进程 errorKind：net/auth/risk/disk/other）+ 分类建议
    const FK = { net: ['网络', '检查网络与代理（设置→网络代理），稍后点 ⟳ 重试'], auth: ['登录态', '到 设置→站点通行证 扫码登录或导入 cookies 后重试'], risk: ['风控', '站点弹出验证或拒绝访问：到 设置→账号风控 查看停手/冷却状态，稍后自动恢复'], disk: ['磁盘', '检查下载目录所在磁盘的空间与连接状态（设置→存储治理）'], other: ['', ''] };
    const fk = t.errorKind && FK[t.errorKind] ? FK[t.errorKind] : null;
    const fkTag = fk && fk[0] ? `<span class="tag warn" style="margin-left:6px">${fk[0]}类</span>` : '';
    const fkHint = fk && fk[0] && !e ? '<div class="tx-raw">建议：' + esc(fk[1]) + '</div>' : '';
    const act = e ? errActHtml(t, e, 'btn') : `<button type="button" class="btn-ghost" onclick="retryTask('${escAttr(t.id)}')">现在重试</button>`;
    h += `<div class="tx-err"><b>错误说明：${esc(label)}</b>${fkTag}${hint ? '——' + esc(hint) : ''}</div>`
      + fkHint
      + (t.error ? `<div class="tx-raw">原始报错：${esc(t.error)}</div>` : '')
      + `<div class="tx-acts">${act}</div>`;
  }
  if (t.status === 'ignored') {
    h += `<div class="tx-err"><b>已忽略</b>${t.ignoredAt ? ' · ' + new Date(t.ignoredAt).toLocaleDateString('zh-CN') + ' 忽略' : ''}——订阅追新不再重推此链接</div>`
      + `<div class="tx-acts"><button type="button" class="btn-ghost" onclick="retryTask('${escAttr(t.id)}')">解除忽略并重新排队</button><button type="button" class="btn-ghost" onclick="showIgnoredList()">全部已忽略名单 ›</button></div>`;
  }
  return `<div class="task-expand">${h}</div>`;
}
function renderTaskRow(t) {
  const openPath = t.filePath || t._destPath;
  if (openPath) _filePathMap.set(t.id, openPath);
  if (t.cbz) _filePathMap.set(t.id + '|cbz', t.cbz);
  const active = ['queued','downloading','held'].includes(t.status);
  const probing = t.status === 'downloading' && t._probing && !t.progress;
  const pct = t.status === 'held' || t.status === 'queued' ? (t.progress || 0) : Math.max(0, Math.min(100, Number(t.progress) || 0));
  const options = [t._audio && '仅音频',t._subs && '字幕',t._transcribe && '转写'].filter(Boolean).join(' · ');
  const retryN = (Number(t.retryCount)||0) + '/' + (t.maxRetries != null ? t.maxRetries : '—');
  // 队列三件套（借鉴 Tube Archivist，clean-room）：排队中→插队/忽略；活跃→忽略；ignored→重试(自动解除)/移除
  const ops = t.status==='held' ? `<button type="button" class="btn-ghost" onclick="retryTask('${escAttr(t.id)}')" title="不等冷却，立即重试">立即重试</button><button type="button" class="btn-ghost" onclick="cancel('${escAttr(t.id)}')">取消</button>`
    : t.status==='queued' ? `<button type="button" class="btn-ghost" onclick="prioritizeTask('${escAttr(t.id)}')" title="下一个并发空位立即执行">插队</button><button type="button" class="btn-ghost" onclick="ignoreTask('${escAttr(t.id)}')" title="加入忽略名单：订阅追新不再重推此链接">忽略</button><button type="button" class="btn-ghost" onclick="cancel('${escAttr(t.id)}')">取消</button>`
    : t.status==='downloading' ? `<button type="button" class="btn-ghost" onclick="ignoreTask('${escAttr(t.id)}')" title="停止并加入忽略名单：订阅追新不再重推此链接">忽略</button><button type="button" class="btn-ghost" onclick="cancel('${escAttr(t.id)}')">取消</button>`
    : t.status==='ignored' ? `<button type="button" class="btn-ghost" onclick="retryTask('${escAttr(t.id)}')" title="重新排队并解除忽略">恢复</button><button type="button" class="btn-ghost" onclick="removeTask('${escAttr(t.id)}')" title="只删除记录">移除</button>`
    : t.status==='done' ? `<button type="button" class="btn-ghost" onclick="retryTask('${escAttr(t.id)}')" title="重新下载这一条">重新下载</button><button type="button" class="btn-ghost" onclick="removeTask('${escAttr(t.id)}')" title="只删除记录">移除</button>`
    : `<button type="button" class="btn-ghost" onclick="retryTask('${escAttr(t.id)}')">重试</button><button type="button" class="btn-ghost" onclick="removeTask('${escAttr(t.id)}')" title="只删除记录">移除</button>`;
  const folder = openPath ? `<button type="button" class="btn-ghost" onclick="openFileFolderById('${escAttr(t.id)}')" aria-label="打开文件位置">文件夹</button>` : '';
  // 直接打开：媒体扩展白名单（与 app:openFile 同口径），文章走 openArticle；多文件/目录任务只给「文件夹」
  const canOpen = openPath && (t.engine === 'article' ? /\.(x?html?|mhtml)$/i.test(openPath) : /\.(mp4|mkv|webm|mov|mp3|m4a|flac|wav|opus|ogg|jpe?g|png|webp|gif|avif|bmp|cbz)$/i.test(openPath));
  const openBtn = canOpen ? `<button type="button" class="btn-ghost" onclick="openMediaFile('${escAttr(openPath)}','${t.engine === 'article' ? 'article' : ''}')" aria-label="直接打开文件">打开</button>` : '';
  const cbzFolder = t.cbz ? `<button type="button" class="btn-ghost" onclick="openFileFolderById('${escAttr(t.id)}|cbz')" aria-label="打开漫画册文件夹">漫画册</button>` : '';
  // 1:1 preview queue-row：状态并入 tag（下载中带百分比），held/探测/报错文案并入 meta 警示段，进度条贴行底
  const tone = t.status === 'done' ? 'ok' : t.status === 'partial' ? 'warn' : ['error','canceled'].includes(t.status) ? 'err' : ['held','interrupted'].includes(t.status) ? 'warn' : ['downloading'].includes(t.status) ? 'run' : 'neutral';
  const statusTxt = stName[t.status] || t.status || '—';
  // A2：partial 显形 成功/总数（「部分成功 12/20」，数字诚实——不得伪装成完整完成）
  const tagTxt = t.status === 'partial' ? `部分成功 ${t.fileCount != null ? t.fileCount : '?'}/${t.totalFiles != null ? t.totalFiles : '?'}` : t.status === 'done' ? '完成' : t.status === 'downloading' ? (probing ? statusTxt : statusTxt + ' ' + Math.round(pct) + '%') : statusTxt;
  const site = t.site || siteBadgeOf(t) || (()=>{try{return new URL(t.url).hostname.replace(/^www\./,'');}catch(e){return '—';}})();
  const note = t.status==='held' ? '站点限流冷却，约 ' + heldMin(t.heldRemainMs||0) + ' 分钟后自动再试（不占并发名额）'
    : probing ? '正在读取视频信息…'
    : t.status==='queued' ? '排队等待并发空位' + (retryN !== '0/—' && Number(t.retryCount) ? ' · 已重试 ' + retryN : '')
    : t.status==='downloading' ? (t.speed ? '速度 ' + esc(t.speed) : '下载中')
    : t.status==='partial' ? '部分文件未下完，点重试补齐' + (t.error ? ' · ' + esc(translateError(t.error)) : '')
    : t.error ? (errLineHtml(t) || esc(translateError(t.error))) : '';
  const titleTip = taskTimeline(t).replace(/<[^>]+>/g,' ').replace(/\s+/g,' ');
  const bar = (t.status==='downloading'||t.status==='held') && pct > 0 ? `<div class="row-progress"><i style="transform:scaleX(${Math.min(100,Math.max(2,pct))/100})"></i></div>` : '';
  const platName = ({ 'bilibili.com':'B站','xiaohongshu.com':'小红书','youtube.com':'YouTube','mp.weixin.qq.com':'公众号','x.com':'X','pixiv.net':'Pixiv','douyin.com':'抖音','kuaishou.com':'快手','zhihu.com':'知乎' })[String(site).toLowerCase()] || siteLabel(site) || site;
  const meta2 = [t.uploader, platName].filter(Boolean).map(x => esc(x)).join(' · ') + (options ? ' · ' + options : '') + (note ? ' · ' + note : '');
  const tCover = t.coverPath && /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(t.coverPath) ? t.coverPath : null;
  const tThumb = `<span class="task-thumb a${coverHash(t.uploader || prettyTaskTitle(t))}">${tCover ? `<img loading="lazy" alt="" src="${localImgUrl(tCover)}" onerror="this.remove()">` : ico(t.engine === 'gallery-dl' ? 'image' : t.engine === 'article' ? 'doc' : 'video', 16)}</span>`;
  const expanded = _expandedTaskIds.has(String(t.id));
  const expandLabel = expanded ? '收起' : t.status === 'ignored' ? '已忽略 ▾' : (t.error || t.status === 'error') ? '错误说明 ▾' : '详情 ▾';
  const expandBtn = `<button type="button" class="btn-ghost" aria-expanded="${expanded}" onclick="toggleTaskExpand('${escAttr(t.id)}')" title="在队列条内展开五步进度${t.error ? '与错误说明' : ''}${t.status === 'ignored' ? '与已忽略说明' : ''}">${expandLabel}</button>`;
  return `<div class="taskrow${_flashTaskIds.has(String(t.id)) ? ' flash' : ''}${expanded ? ' expanded' : ''}" data-task-id="${escAttr(t.id)}"><input type="checkbox" class="task-check" data-task-check="${escAttr(t.id)}" ${selectedTaskIds.has(t.id)?'checked':''} aria-label="选择 ${escHtmlAttr(prettyTaskTitle(t))}">${tThumb}<div class="task-main"><div class="task-title" title="${escHtmlAttr(prettyTaskTitle(t))}${escHtmlAttr(titleTip)}">${esc(prettyTaskTitle(t))}</div><div class="meta">${meta2}</div>${t.status==='downloading' && pct>0 ? `<div class="task-prog"><i style="width:${Math.min(100,Math.max(2,pct))}%"></i></div>` : ''}${expanded ? taskExpandHtml(t) : ''}</div><span class="tag ${tone}">${esc(tagTxt)}</span><span class="row-actions">${expandBtn}${(t.status==='done'||t.status==='partial') ? openBtn + folder + cbzFolder + ops : ops + openBtn + folder + cbzFolder}</span></div>`;
}
// 夜审计⑩ 焦点保持：队列/转写/档案列表全量 innerHTML 重建会销毁聚焦元素、
// 焦点打回 body（键盘用户每来一帧进度推送就丢位置）。重建前捕获聚焦元素
// 的稳定键（行 id/path/title + 控件 onclick/onchange/id/文案），重建后
// 微任务里找同键元素回焦；同键元素已消失（任务被移除等）则不强抢。
function _focusKeyOf(el) {
  if (!el || el === document.body || !el.getAttribute) return null;
  const row = el.closest ? el.closest('[data-task-id],[data-trans-path],.file-row,.lib-card') : null;
  const rowKey = row ? (row.getAttribute('data-task-id') || row.getAttribute('data-trans-path') || row.getAttribute('title') || '') : '';
  const self = el.getAttribute('data-task-check') || el.getAttribute('onclick') || el.getAttribute('onchange')
    || (el.id ? '#' + el.id : '') || String(el.textContent || '').trim().slice(0, 40);
  return rowKey + '|' + el.tagName + '|' + self;
}
function _restoreFocus(container, key) {
  if (!container || !key) return;
  const cur = document.activeElement;
  if (cur && cur !== document.body && container.contains(cur)) return;   // 焦点已在容器内新元素上，不抢
  for (const el of container.querySelectorAll('button,input,a,[tabindex]')) {
    if (_focusKeyOf(el) === key) { try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) {} } return; }
  }
}
function _captureFocus(container) {
  const a = document.activeElement;
  if (!container || !a || !container.contains(a)) return null;
  const k = _focusKeyOf(a);
  if (k) queueMicrotask(() => _restoreFocus(container, k));
  return k;
}
function syncTaskSelection() {
  const visible = visibleTaskList(), ids = new Set(visible.map(t=>t.id));
  for (const id of [...selectedTaskIds]) if (!ids.has(id)) selectedTaskIds.delete(id);
  const n = selectedTaskIds.size, bulk = $('rvTaskBulk');
  if (bulk) bulk.hidden = !n;
  const label = $('rvTaskSelected'); if (label) label.textContent = n;
  const all = $('rvTaskAll'); if (all) { all.checked = !!visible.length && n===visible.length; all.indeterminate = n>0 && n<visible.length; all.disabled = !visible.length || _bulkBusy; }
  ['rvBulkRetry','rvBulkCancel'].forEach(id=>{const b=$(id);if(b)b.disabled=_bulkBusy||!n;});
}
function render() {
  const active = items.filter(i => ['queued','downloading','held'].includes(i.status));
  if ($('q-cnt')) $('q-cnt').textContent = active.length;
  try { refreshGuardDot(); } catch (e) {}
  const _sp = $('sidePulseTxt');
  if (_sp) { const rn = items.filter(i => i.status === 'downloading').length, qn = items.filter(i => i.status === 'queued').length, hn = items.filter(i => i.status === 'held').length;
    _sp.textContent = rn ? '管道运行中 · 下载 ' + rn + (qn ? ' · 排队 ' + qn : '') + (hn ? ' · 冷却 ' + hn : '') : qn ? '排队 ' + qn + ' 件待下载' : hn ? '冷却挂起 ' + hn + ' 件' : '空闲'; }
  const _spe = $('sidePulseErr'); if (_spe) _spe.style.display = items.some(i => i.status === 'error' || i.status === 'interrupted') ? '' : 'none';
  const list = visibleTaskList(), body = $('rvQueueRows');
  const _segPool = _taskManualOnly ? items.filter(isManualTask) : items;
  const _segActive = _segPool.filter(i => ['queued','downloading','held'].includes(i.status)).length;
  document.querySelectorAll('#taskSeg [data-v]').forEach(b => {
    const n = b.dataset.v === 'all' ? _segPool.length : b.dataset.v === 'active' ? _segActive : _segPool.length - _segActive;
    b.textContent = (b.dataset.v === 'all' ? '全部 ' : b.dataset.v === 'active' ? '进行中 ' : '已完成 · 失败 ') + n;
  });
  // 非任务页跳过列表 DOM（2026-12-16 前端批）：进度推送在其他页也触发 render，
  // 全量重建不可见的队列纯浪费；计数/侧栏脉冲上面已更新，切回任务页时 switchPage 补 render
  const onTasks = document.getElementById('page-tasks')?.classList.contains('on');
  if (body && onTasks) {
    _captureFocus(body);   // 夜审计⑩：队列推送全量重建不打回键盘焦点
    // 渲染预算 200 行按段分配（进行中/已结束各保底 100，已结束降序最新优先）；
    // 仅看手动时不截断——手动任务全部可见（用户明确要求，不被订阅历史挤掉）
    let _renderedN = 0;
    const rowsHtml = (ts, budget) => { const take = ts.slice(0, Math.max(0, budget)); _renderedN += take.length; return take.map(renderTaskRow).join(''); };
    const truncNote = () => (_renderedN < list.length) ? `<div class="rv-state"><div class="rv-state__desc">已显示 ${_renderedN} 条（共 ${list.length} 条，已结束按最新优先）——其余用上方状态筛选缩小范围${_taskManualOnly ? '' : '，或只看手动任务'}。</div>${_taskManualOnly ? '' : '<div class="rv-state__actions"><button type="button" class="rv-btn" onclick="toggleTaskManualOnly(true)">仅看手动</button></div>'}</div>` : '';
    if (!list.length) body.innerHTML = `<div class="rv-state"><div class="rv-state__title">${_taskManualOnly?'没有手动任务':items.length?'当前筛选下没有任务':'队列空空如也'}</div><div class="rv-state__desc">${_taskManualOnly?'在上方手动下载栏粘贴链接即可加入队列。':items.length?'切换上方状态筛选查看其他任务。':'粘贴链接，或添加订阅自动追更。'}</div><div class="rv-state__actions"><button class="rv-btn rv-btn--primary" onclick="focusPasteBox()">粘贴链接</button><button class="rv-btn" onclick="libViewGo('subs')">去添加订阅</button></div></div>`;
    else if (_taskGrouped) {
      const groups = new Map(); list.forEach(t=>{const g=taskGroupOf(t);if(!groups.has(g))groups.set(g,[]);groups.get(g).push(t);});
      // 「粘贴的任务」组置顶且默认展开：手动下载不得藏在折叠组/预算尾部（用户可手动折叠，见 _closedGroups）
      const groupEntries = [...groups].sort((a,b)=>(a[0]==='粘贴的任务'?0:1)-(b[0]==='粘贴的任务'?0:1));
      let _groupBudget = _taskManualOnly ? list.length : 200;
      const groupRows = (g,ts) => { const take = ts.slice(0, Math.max(0,_groupBudget)); _groupBudget -= take.length; _renderedN += take.length; return take.map(renderTaskRow).join(''); };
      body.innerHTML = groupEntries.map(([g,ts])=>{const open=isTaskGroupOpen('rv',g),withPath=ts.find(t=>t.filePath||t._destPath),dir=withPath?(withPath.filePath||withPath._destPath).replace(/[\\/][^\\/]+$/,''):'';if(dir)_groupDirMap.set('rv|'+g,dir);return `<div class="ks-row" style="height:36px;cursor:pointer;background:var(--bg-recessed)" onclick="toggleTaskGroup('rv','${escAttr(g)}')" aria-expanded="${open}"><span class="row-title" style="font-weight:600">${open?'▾':'▸'} ${esc(g)}</span><span class="row-meta">${ts.length} 个任务</span><span class="row-gone"></span><span class="row-status"></span><span class="row-actions">${dir?`<button type="button" class="ks-btn" onclick="event.stopPropagation();openGroupFolder('rv','${escAttr(g)}')">打开组文件夹</button>`:''}</span></div>`+(open?groupRows(g,ts):'');}).join('') + truncNote();
    } else if (p2TaskViewMode === 'all') {
      const act = list.filter(t => ['queued','downloading','held'].includes(t.status));
      const fin = list.filter(t => !['queued','downloading','held'].includes(t.status));
      const secHead = (key, lb, n, note) => { const open = !_taskSecClosed.has(key); return `<div class="task-sec" role="button" tabindex="0" aria-expanded="${open}" style="cursor:pointer" data-sec="${key}" onclick="toggleTaskSec(this.dataset.sec)" onkeydown="if(event.key==='Enter'){this.click()}">${open ? '▾' : '▸'} <span class="adot a5"></span><b>${lb}</b><span class="meta">${n} 件 · ${note}${open ? '' : ' · 已折叠，点开查看'}</span></div>`; };
      const [_actBudget, _finBudget] = _taskManualOnly ? [act.length, fin.length] : taskRowBudget(act.length, fin.length, 200);
      body.innerHTML =
        (act.length ? secHead('act', '进行中', act.length, '冷却任务不占并发名额') + (_taskSecClosed.has('act') ? '' : rowsHtml(act, _actBudget)) : '') +
        (fin.length ? secHead('fin', '已结束', fin.length, '按最新优先 · 清除记录不会删除磁盘文件') + (_taskSecClosed.has('fin') ? '' : rowsHtml(fin, _finBudget)) : '') + truncNote();
    } else body.innerHTML = rowsHtml(list, _taskManualOnly ? list.length : 200) + truncNote();
  }
  syncTaskSelection();
  if (onTasks) { try { renderTaskBanner(); } catch (e) {} }
  for (const id of [..._expandedTaskIds]) if (!items.some(t => String(t.id) === id)) _expandedTaskIds.delete(id);
  try { renderP2(); } catch (e) {}
}
const _taskSecClosed = new Set();
function toggleTaskSec(key) { _taskSecClosed.has(key) ? _taskSecClosed.delete(key) : _taskSecClosed.add(key); render(); }
function toggleAllTasks(on) { visibleTaskList().forEach(t=>on?selectedTaskIds.add(t.id):selectedTaskIds.delete(t.id)); render(); }
function clearTaskSelection() { selectedTaskIds.clear(); render(); }
function toggleTaskGrouping() { _taskGrouped=!_taskGrouped; const b=$('rvTaskGroupBtn');if(b){b.setAttribute('aria-pressed',String(_taskGrouped));b.textContent=_taskGrouped?'平铺任务':'按作者分组';} render(); }
async function bulkTasks(action) {
  if (_bulkBusy) return;
  const ids = visibleTaskList().map(t=>t.id).filter(id=>selectedTaskIds.has(id));
  if (!ids.length) return;
  // 夜审计①：批量取消无确认框曾一键停掉全部选中任务——与单条取消/批量删除同口径先确认
  if (action === 'cancel' && !confirm(`确定批量取消选中的 ${ids.length} 个任务？\n排队/下载中的任务将停止（已下载文件保留，之后可重新排队）。`)) return;
  _bulkBusy = true; syncTaskSelection(); let success=0, failures=0, skipped=0; const doneIds = [];
  try {
    for (const id of ids) {
      // 夜审计①：执行中取消勾选必须生效——逐项执行前复核选中集，
      // 已取消勾选的跳过（旧实现按启动快照执行，取消勾选形同虚设）
      if (!selectedTaskIds.has(id)) { skipped++; continue; }
      doneIds.push(id);
      try { const r = await (action==='retry'?window.keepsake.retry(id):window.keepsake.cancel(id)); if (r && r.ok === false) failures++; else success++; }
      catch (e) { failures++; }
    }
  } finally { _bulkBusy = false; doneIds.forEach(id => selectedTaskIds.delete(id)); try { items = await window.keepsake.snapshot(); } catch(e) {} render(); }
  toast(`批量${action==='retry'?'重新排队':'取消'}：成功 ${success} 项${failures?`，失败 ${failures} 项`:''}${skipped?`，${skipped} 项已取消勾选未执行`:''}`);
}
document.addEventListener('click', e => { const row = e.target.closest && e.target.closest('.taskrow[data-task-id]'); if (!row || e.target.closest('button,input,a')) return; toggleTaskExpand(row.dataset.taskId); });
document.addEventListener('change', e=>{const box=e.target.closest('[data-task-check]');if(!box)return;box.checked?selectedTaskIds.add(box.dataset.taskCheck):selectedTaskIds.delete(box.dataset.taskCheck);syncTaskSelection();});
// 展开的分组（key = 区分视图前缀 + 组名），点箭头切换；「粘贴的任务」默认展开、用户折叠记 _closedGroups
const _openGroups = new Set();
const _closedGroups = new Set();
function isTaskGroupOpen(kind, g) { const k = kind + '|' + g; return g === '粘贴的任务' ? !_closedGroups.has(k) : _openGroups.has(k); }
const _groupDirMap = new Map();
function toggleTaskGroup(kind, g) {
  const k = kind + '|' + g;
  if (g === '粘贴的任务') { _closedGroups.has(k) ? _closedGroups.delete(k) : _closedGroups.add(k); }
  else if (_openGroups.has(k)) _openGroups.delete(k); else _openGroups.add(k);
  render();
}
function openGroupFolder(kind, g) {
  const dir=_groupDirMap.get(kind+'|'+g);
  if(!dir)return toast('该组还没有已下载的文件');
  openFileFolder(dir);
}

// 任务 id → filePath 查表（id 是 [a-z0-9] 安全字符）。直接把路径内联进 onclick 会被 JS 字符串
// 转义吃掉反斜杠（D:\Downloads → D:Downloads），白名单校验必拒——「只允许打开下载目录内的路径」真凶
const _filePathMap = new Map();
function openFileFolderById(id) {
  const p = _filePathMap.get(id);
  if (!p) return toast('找不到该任务的文件路径');
  openFileFolder(p);
}
function openSubLink(id) { window.keepsake.openSubUrl(id).then(r => { if (r && !r.ok) toast(r.reason || '打开失败'); }).catch(() => toast('打开失败——链接可能已失效')); }
async function openLibSource(p) {
  let r = null;
  try { r = await window.keepsake.openLibSource(p); } catch (e) {}
  if (r && r.ok) return;
  toast((r && r.reason) || '打开失败');
}
function openFileFolder(p) { window.keepsake.openFolder(p).then(r => { if (r && !r.ok) toast(r.reason || '打开失败'); }); }

async function removeTask(id) {
  if (!confirm('删除这条任务记录？\n（只清除列表记录，磁盘上的文件不会被删除）')) return;
  // P3 夜审计渲染①：判 IPC 结果再清本地映射，失败不假装已删
  let _rmr;
  try { _rmr = await window.keepsake.removeTask(id); } catch (e) { return toast('删除失败：' + translateError(e && e.message) + '——重试一次'); }
  if (_rmr === false || (_rmr && _rmr.ok === false)) return toast('删除失败：任务不存在或已被移除，列表将自动刷新');
  _filePathMap.delete(id);
}
async function clearFinishedTasks() {
  if (!confirm('清空全部已完成/失败/已取消的任务记录？\n（磁盘文件保留，仅清除列表）')) return;
  let n;
  try { n = await window.keepsake.clearFinished(); } catch (e) { return toast('清空失败：' + translateError(e && e.message) + '——重试一次'); }
  toast(n ? `已清空 ${n} 条记录（磁盘文件保留）` : '没有可清空的记录');
}

function esc(s) { return String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

// ===== #32 本土平台受控浏览器入口 =====
async function openChannelsWin(url) {
  try {
    const r = await window.keepsake.openChannels(url);
    if (r && r.ok) toast(url ? '已打开分享页：播放后点窗口内「归档」即可保存' : (r.reused ? '视频号受控浏览器已唤起（登录态已保留）' : '视频号受控浏览器已打开：首次使用请在窗口里扫码登录，播放后点「归档」'));
    else toast((r && r.reason) || '打开失败');
  } catch (e) { toast('打开失败：' + (e && e.message || '未知错误') + '——文件可能已被移动，刷新试试'); }
}
async function openXhsWin() {
  try {
    const r = await window.keepsake.openXhs();
    if (r && r.ok) { toast(r.reused ? '小红书受控浏览器已唤起（登录态已保留）' : '小红书受控浏览器已打开：打开笔记页后点「归档」即可保存'); loadXhsState(); }
    else toast((r && r.reason) || '打开失败');
  } catch (e) { toast('打开失败：' + translateError(e && e.message || '未知错误') + '——文件可能已被移动，刷新试试'); }
}
async function loadXhsState() {
  const row=$('xhsStateRow');if(!row)return;   // 小红书不单独一行：状态并入受控浏览卡内（同 B站登录态卡口径）
  // 【口径冲突·标注保留】参考图11 小红书为独立行/独立卡，用户逐页指令为「小红书不单独一行」——
  // 两口径冲突未决，现按用户指令保留并入受控卡，待用户定版后再改，不擅自切换。
  let s=null;try{s=await window.keepsake.xhsState();}catch(e){}
  const tone=s?(s.isOpen?'ok':''):'warn';
  row.innerHTML=`<span class="plat-name">小红书</span><span class="rv-pill rv-pill--${tone}">${s?(s.isOpen?'窗口已打开':'窗口未打开'):'状态未知'}</span><span class="rv-pill ${s?.hasCaptured?'rv-pill--ok':''}">${s?.hasCaptured?'登录态已捕获':'未捕获内容'}</span><span class="sp"></span><button type="button" class="btn-mini" onclick="loadXhsState()">刷新状态</button><button type="button" class="btn-mini" onclick="switchPage('tasks')">查看任务队列</button><button type="button" class="btn-ghost" onclick="openXhsWin()">打开受控窗</button>`;
}
if (window.keepsake && typeof window.keepsake.onXhsEvent === 'function') window.keepsake.onXhsEvent(()=>loadXhsState());
async function loadNativeStates() {
  for (const [site, rowId] of [['douyin', 'douyinStateRow'], ['kuaishou', 'kuaishouStateRow'], ['zhihu', 'zhihuStateRow']]) {
    const row = $(rowId); if (!row) continue;
    let st = null; try { st = await window.keepsake.nativeState(site); } catch (e) {}
    const pill = row.querySelector('.rv-pill');
    if (pill) { pill.textContent = st ? (st.isOpen ? '窗口已打开' : '窗口未打开') + (st.hasCaptured ? ' · 已捕获内容' : '') : '状态未知'; pill.className = 'rv-pill' + (st && st.isOpen ? ' rv-pill--ok' : ''); }
  }
}
async function openDouyinWin() {
  try {
    const r = await window.keepsake.openDouyin();
    if (r && r.ok) toast(r.reused ? '抖音受控浏览器已唤起（登录态已保留）' : '抖音受控浏览器已打开：建议先登录，播放后点「归档」或直接回粘贴框加链接');
    else toast((r && r.reason) || '打开失败');
  } catch (e) { toast('打开失败：' + (e && e.message || '未知错误') + '——文件可能已被移动，刷新试试'); }
}
async function openKuaishouWin() {
  try {
    const r = await window.keepsake.openKuaishou();
    if (r && r.ok) toast(r.reused ? '快手受控浏览器已唤起（登录态已保留）' : '快手受控浏览器已打开：建议先登录，播放后点「归档」或直接回粘贴框加链接');
    else toast((r && r.reason) || '打开失败');
  } catch (e) { toast('打开失败：' + (e && e.message || '未知错误') + '——文件可能已被移动，刷新试试'); }
}
async function openZhihuWin() {
  try {
    const r = await window.keepsake.openZhihu();
    if (r && r.ok) toast(r.reused ? '知乎受控浏览器已唤起（登录态已保留）' : '知乎受控浏览器已打开：建议登录一次（订阅检查游客态被风控拦时会自动提示）');
    else toast((r && r.reason) || '打开失败');
  } catch (e) { toast('打开失败：' + (e && e.message || '未知错误') + '——文件可能已被移动，刷新试试'); }
}
async function clearNativeSession(site) {
  const name = site === 'xhs' ? '小红书' : site === 'douyin' ? '抖音' : site === 'kuaishou' ? '快手' : site === 'zhihu' ? '知乎' : '视频号';
  if (!confirm('清理 ' + name + ' 受控浏览器的登录会话？清理后需要重新登录。')) return;
  try {
    const r = await window.keepsake.clearNativeSession(site);
    toast(r && r.ok ? name + ' 登录会话已清理' : (r && r.reason) || '清理失败');
    if(site==='xhs')loadXhsState(); loadNativeStates();
  } catch (e) { toast('清理失败：' + (e && e.message || '未知错误') + '——检查文件是否被占用后重试'); }
}

// ===== 转写状态 =====
const asrStates = {};
window._asrTransProg = window._asrTransProg || {};   // 按 filePath 索引的转写百分比（渲染进度条用）
function asrStatus(t) {
  const s = asrStates[t.filePath];
  if (!s) return '';
  if (s.state === 'preparing') return '准备中…';   // ffmpeg 抽取阶段（无百分比）
  if (s.state === 'running') return '转写中 ' + (s.pct != null ? s.pct + '%' : '…');
  if (s.state === 'done') return '转写完成';
  if (s.state === 'error') return '转写失败';
  return '';
}
function recordAsrEvent(d, state) {
  const prev=asrStates[d.filePath]||{}, evidence=d.asr&&typeof d.asr==='object'?d.asr:d;
  asrStates[d.filePath]={...prev,state,
    ...(evidence.model?{model:evidence.model}:{}),
    ...(evidence.srt?{srt:evidence.srt}:{}),
    ...(evidence.txt?{txt:evidence.txt}:{})};
}
window.keepsake.onAsrProgress(d => {
  recordAsrEvent(d,'running');asrStates[d.filePath].pct=d.pct;
  window._asrTransProg[d.filePath] = d.pct;
  // P2：进度 tick 只局部渲染（状态文案读 asrStates），不全盘重扫+骨架闪烁；done 才合并重扫
  if (document.getElementById('page-lib').classList.contains('on')) renderLibrary();
  if (document.getElementById('page-tasks').classList.contains('on')) render();
  if (document.getElementById('page-trans').classList.contains('on')) renderTrans();
});
window.keepsake.onAsrPhase(d => {
  recordAsrEvent(d,(d.phase === 'whisper') ? 'running' : 'preparing');   // ffmpeg='preparing'（不确定态）；whisper='running'（有百分比）
  if (d.phase === 'ffmpeg') { asrStates[d.filePath].pct = null; delete window._asrTransProg[d.filePath]; }
  if (document.getElementById('page-lib').classList.contains('on')) renderLibrary();   // P2 同上：局部渲染
  if (document.getElementById('page-tasks').classList.contains('on')) render();
  if (document.getElementById('page-trans').classList.contains('on')) renderTrans();
});
window.keepsake.onAsrDone(d => {
  recordAsrEvent(d,'done');
  if (!d.skipped) toast('转写完成 ✓ 文稿已更新');   // 已有官方字幕跳过转写时不打扰
  libDirty = true; scheduleLibRefresh();   // P2：done 经合并通道重扫（新文稿入索引），不绕过合并
  if (document.getElementById('page-trans').classList.contains('on')) renderTrans();
});
// V08-03b：后台说话人分离完成（转写后自动 / 工作台手动）——工作台正开着同一文件时即时刷新标注
window.keepsake.onSubSpeakersReady(d => {
  const w = _swb; if (!w || !d) return;
  if (d.filePath !== w.spkTarget && d.srtPath !== w.srtPath) return;
  if (d.speakers) w.speakers = d.speakers;
  if (typeof swbRenderSpks === 'function') swbRenderSpks();
  if (typeof swbRenderList === 'function') swbRenderList();
  toast('说话人分离完成：可在每句旁标注/改名');
});
window.keepsake.onAsrError(d => {
  recordAsrEvent(d,'error');asrStates[d.filePath].reason=d.reason;
  toast('转写失败：' + (d.reason || '').slice(0, 80) + '——可在设置里换模型后重试');
  if (document.getElementById('page-lib').classList.contains('on')) renderLibrary();   // P2：失败无新文件，局部渲染即可
  if (document.getElementById('page-trans').classList.contains('on')) renderTrans();
});

// ===== 转写队列状态条（任务页）：待转数/当前进度/暂停恢复/取消待转项 =====
// 崩溃恢复横幅（原任务详情区内，现独立挂在粘贴栏下方；错误/已忽略已改队列条内展开）
function renderTaskBanner() {
  const host = $('taskBanner'); if (!host) return;
  const n = items.filter(t => t.status === 'interrupted').length;
  host.innerHTML = n ? `<div class="banner-strip warn"><div style="display:flex;align-items:center;gap:8px;"><span class="tag warn">崩溃恢复</span><span>上次异常退出，有 ${n} 个任务未完成，已下载的部分保留，恢复后从断点继续</span></div><div style="display:flex;gap:6px;"><button type="button" class="ks-btn" onclick="dismissInterrupted()">忽略</button><button type="button" class="ks-btn pri" onclick="resumeInterrupted()">一键恢复</button></div></div>` : '';
}
function renderAsrQueue(st) {
  window._asrQueueState = st;
  if (window._aiVariant !== '10' && document.getElementById('aiBottomStrip') && typeof applyAiVariant === 'function') applyAiVariant('13');
  // V09-07：转写状态变化时同步刷新巡检页（转写进行中/待转数要能在巡检页看到）
  try {
    const dash = document.getElementById('page-dash');
    if (dash && dash.classList.contains('on') && typeof renderDash === 'function') renderDash();
  } catch (e) {}
  const bar = $('asrQueueBar'); if (!bar || !st) return;
  const cur = st.current, pend = st.pending || [];
  if (!cur && !pend.length && !st.paused) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
  bar.style.display = 'block';
  const curTxt = cur ? `正在转写：${esc(cur.name)}${cur.pct != null ? ' ' + cur.pct + '%' : '（准备中）'}` : '转写队列空闲';
  const pendTxt = pend.length ? ` · 待转 ${pend.length} 个` : '';
  const pauseBtn = `<button type="button" class="ks-btn sm" onclick="toggleAsrQueuePause(${st.paused ? 'false' : 'true'})">${st.paused ? '恢复转写' : '暂停转写'}</button>`;
  const pendList = pend.map(p => `<div class="trow"><span class="tt">待转写：${esc(p.name)}</span><button type="button" class="btn-ghost" onclick="cancelAsrQueueItem(${p.id})">取消</button></div>`).join('');
  bar.innerHTML = `<section class="card dash-card"><div class="chead"><h2 class="sec">转写队列</h2><span class="meta">本地 whisper</span><span class="sp"></span>${pauseBtn}</div><div class="trow"><span class="tt">${st.paused ? '转写已暂停 · ' : ''}${curTxt}${pendTxt}</span></div>${cur && cur.pct != null ? `<div class="task-prog"><i style="width:${cur.pct}%"></i></div>` : ''}${pendList ? `<div>${pendList}</div>` : ''}<div class="meta" style="margin-top:8px">已有官方字幕的作品会自动跳过转写，不重复消耗算力。</div></section>`;
}
async function cancelAllAsrPending() {
  const pend = (window._asrQueueState && window._asrQueueState.pending) || [];
  if (!pend.length) return;
  if (!confirm('取消全部 ' + pend.length + ' 个待转项？正在转的这一条不受影响。')) return;
  for (const x of pend) { try { await window.keepsake.asrQueueCancel(x.id); } catch (e) {} }
  toast('已取消 ' + pend.length + ' 个待转项');
  try { renderAsrQueue(await window.keepsake.asrQueueState()); } catch (e) {}
  renderTrans();
}
async function toggleAsrQueuePause(paused) { const r = await window.keepsake.asrQueuePause(paused); renderAsrQueue(r.state); }
async function cancelAsrQueueItem(id) { const r = await window.keepsake.asrQueueCancel(id); renderAsrQueue(r.state); }
window.keepsake.onAsrQueue(st => renderAsrQueue(st));
window.keepsake.asrQueueState().then(renderAsrQueue).catch(() => {});

// V07-04 健康巡检进度条（守护页 set-health 卡内行内提示）
if (window.keepsake && typeof window.keepsake.onHealthProgress === 'function') window.keepsake.onHealthProgress(p => {
  const el = $('healthProgress'); if (!el) return;
  el.style.display = '';
  el.textContent = (p && p.msg) || '';
});

// ===== 转写引擎（V08-01 适配器框架：Whisper.cpp 内置 / faster-whisper / SenseVoice 插件）=====
function renderAsrEngines(st) {
  window._asrEngines = st;
  const hosts = ['asrEngineList', 'transEngines'].map(id => $(id)).filter(Boolean);
  if (!hosts.length || !st) return;
  const gpu = st.gpu || {};
  const gpuTxt = gpu.backend === 'cuda' ? `NVIDIA GPU：${gpu.name || 'CUDA'}（${gpu.vramMB || 0}MB 显存）`
    : gpu.backend === 'metal' ? 'Apple Silicon GPU（Metal）'
    : '未检测到可用 GPU · CPU 运行';
  // 2027-01-02 主人反馈「守护页本地转写模型（Whisper）设置卡太竖长、占屏过多」：引擎卡改紧凑行式——
  // 当前引擎展开显示详情，其余引擎收进「其他转写引擎」折叠区。DOM 仍全部渲染在宿主里
  //（.model / select.asr-model-sel / 按钮 onclick 契约不变，校验脚本照旧命中）。
  const rowOf = e => {
    const isAct = e.id === st.active;
    const stTxt = e.ready ? ('可用 · ' + (e.device === 'cpu' ? 'CPU' : String(e.device).toUpperCase())) : ('未就绪：' + (e.reason || '不可用'));
    const devNote = e.ready && e.deviceReason ? ' · ' + e.deviceReason : '';
    const installing = window._asrInstalling === e.id;
    const canInstall = !e.ready && e.kind === 'python' && /缺少/.test(e.reason || '') && /pip install/.test(e.pipHint || '');
    // V09-05：模型按引擎分组——内置引擎的模型在下方「模型目录」区完整管理（可下载/删除/设默认），
    // 不在此重复；其余引擎（python 插件 / 原生引擎）由引擎自身管模型，卡片上给出下拉选框。
    const engModels = e.kind === 'bundled' ? [] : (Array.isArray(e.models) ? e.models : []);
    const selId = e.selectedModelId || ((engModels.find(m => m.rec) || engModels[0] || {}).id || '');
    const selModel = engModels.find(m => m.id === selId) || null;
    const engProgKey = e.id + ':' + selId;
    const engProg = (window._asrEngProg && window._asrEngProg[engProgKey] !== undefined) ? window._asrEngProg[engProgKey] : null;
    const rtProgKey = 'rt:' + e.id;
    const rtProg = (window._asrEngProg && window._asrEngProg[rtProgKey] !== undefined) ? window._asrEngProg[rtProgKey] : null;
    const modelLine = engModels.length
      ? `<div class="asr-eng-line"><span class="asr-eng-k">模型</span>
          <select class="asr-model-sel" title="该引擎转写时使用的模型" onchange="setAsrEngineModel('${escAttr(e.id)}', this.value)">
            ${engModels.map(m => `<option value="${escAttr(m.id)}"${m.id === selId ? ' selected' : ''}>${esc(m.label)}${m.downloaded ? ' · 已下载' : ''}</option>`).join('')}
          </select>
          ${engProg !== null && engProg < 100 ? `<span class="meta">下载中 ${engProg}%</span>` : ''}
          ${selModel && selModel.managedBy === 'app' && !selModel.downloaded && engProg === null
            ? `<button type="button" class="btn-mini" style="color:var(--acc2)" onclick="dlAsrEngineModel('${escAttr(e.id)}','${escAttr(selModel.id)}')">下载模型</button>` : ''}
          ${selModel && selModel.managedBy === 'app' && !selModel.downloaded && engProg !== null && engProg < 100
            ? `<button type="button" class="btn-mini" style="color:var(--sem-err)" onclick="cancelDlAsrEngineModel('${escAttr(e.id)}','${escAttr(selModel.id)}')">取消下载</button>` : ''}
          ${selModel && selModel.downloaded ? '<span class="dl-state ok">已下载</span>' : ''}
          ${selModel && selModel.managedBy === 'app' && selModel.downloaded
            ? `<button type="button" class="btn-mini" style="color:var(--sem-err)" onclick="delAsrEngineModel('${escAttr(e.id)}','${escAttr(selModel.id)}','${escAttr(selModel.label)}')" title="删除该引擎的模型文件，释放磁盘空间">删除</button>` : ''}
        </div>
        ${selModel && selModel.managedBy === 'app'
          ? (() => {
              const mdir = ((window._asrData || {}).modelsDir || '');
              const sep = mdir.indexOf('\\') >= 0 ? '\\' : '/';
              return `<div class="asr-eng-line" style="font-size:11px;color:var(--txt3)">模型保存到：${esc(mdir) || '（模型下载目录）'}${sep}${esc(e.id)}${sep}${esc(selModel.id)}</div>`;
            })()
          : ''}`
      : '';
    const right = isAct
      ? '<span class="dl-state ok">使用中</span>'
      : e.ready
        ? `<button type="button" class="btn-mini" style="color:var(--acc2)" onclick="switchAsrEngine('${escAttr(e.id)}')">切换</button>`
        : installing
          ? '<span class="meta">安装中…</span><button type="button" class="btn-mini" onclick="cancelAsrDeps()">取消</button>'
          : canInstall
            ? `<button type="button" class="btn-mini" style="color:var(--acc2)" onclick="installAsrDeps('${escAttr(e.id)}')">一键安装依赖</button>`
            : e.kind === 'native'
              ? (e.runtimeReady
                  ? `<button type="button" class="btn-mini" style="color:var(--sem-err)" onclick="delAsrRuntime('${escAttr(e.id)}')" title="删除已安装的运行时本体，释放磁盘空间（需要时可重新下载）">删除运行时</button>`
                  : (rtProg !== null && rtProg < 100
                      ? `<span class="meta">运行时下载中 ${rtProg}%</span><button type="button" class="btn-mini" style="color:var(--sem-err)" onclick="cancelDlAsrRuntime('${escAttr(e.id)}')">取消</button>`
                      : `<button type="button" class="btn-mini" style="color:var(--acc2)" onclick="dlAsrRuntime('${escAttr(e.id)}')">下载运行时</button>`))
              : '';
    // V09-07：许可与来源（下载前可见）——合并成一行小字（原先逐条换行，4 行太占高）
    const licLines = [];
    if (e.license) licLines.push('许可：' + e.license);
    if (e.runtimeLicense) licLines.push('运行时许可：' + e.runtimeLicense);
    if (e.source) licLines.push('来源：' + e.source);
    if (selModel && selModel.license && selModel.license !== e.license) licLines.push('该模型许可：' + selModel.license);
    if (selModel && selModel.source && selModel.source !== e.source) licLines.push('该模型来源：' + selModel.source);
    const licLine = licLines.length ? `<div class="asr-eng-lic">${licLines.map(esc).join(' · ')}</div>` : '';
    return `<div class="model asr-eng${isAct ? ' on' : ''}">
      <div class="asr-eng-head"><span class="asr-eng-name"><b>${esc(e.label)}</b>${isAct ? '<span class="tag run">当前引擎</span>' : ''}<span class="asr-eng-st"${e.pipHint ? ` title="${escHtmlAttr(e.pipHint)}"` : ''}>${esc(stTxt)}${esc(devNote)}</span></span><span class="asr-eng-act">${right}</span></div>
      ${e.desc ? `<div class="asr-eng-desc">${esc(e.desc)}</div>` : ''}
      ${modelLine}${licLine}
    </div>`;
  };
  const list = Array.isArray(st.engines) ? st.engines : [];
  const active = list.find(e => e.id === st.active);
  const rest = active ? list.filter(e => e.id !== active.id) : [];
  const gpuShort = gpu.backend === 'cuda' ? 'NVIDIA GPU' : gpu.backend === 'metal' ? 'Apple GPU' : 'CPU 运行';
  const bar = `<div class="asr-engbar" title="${escHtmlAttr(gpuTxt)}"><span>转写引擎（适配器）· ${esc(gpuShort)}</span><span class="sp"></span><button type="button" class="btn-mini" style="color:var(--acc2)" onclick="exportAsrPlugins()">导出插件脚本（.py）</button><button type="button" class="btn-mini" onclick="loadAsrEngines(true)">重新检测</button></div>`;
  const tail = window._asrInstalling && window._asrInstallTail ? `<div class="meta" style="margin-bottom:4px">${esc(window._asrInstallTail)}</div>` : '';
  const body = active
    ? rowOf(active) + (rest.length ? `<details class="asr-more"><summary>其他转写引擎（${rest.length}）：${rest.map(e => esc(String(e.label || e.id).replace(/（[^）]*）/g, ''))).join(' · ')}</summary><div class="asr-more-body">${rest.map(rowOf).join('')}</div></details>` : '')
    : list.map(rowOf).join('');
  const html = tail + bar + body;
  // V10-03：插件与权限清单（只在守护页 set-asr 卡渲染；trans 页共享宿主不重复显示）。
  // 来源三态徽章 + 每插件权限一行 + 「仅随包插件」一键回退开关。
  const isMainHost = h => h.id === 'asrEngineList';
  const plugInv = Array.isArray(st.plugins) ? st.plugins : [];
  const plugSrc = s => s === 'user' ? '<span class="tag" style="color:var(--acc2)">用户覆盖</span>'
    : s === 'bundled' ? '<span class="tag run">随包</span>'
    : '<span class="tag" style="color:var(--sem-err)">缺失</span>';
  const plugRows = plugInv.map(p =>
    `<div class="asr-plug-row"><b>${esc(p.engineId)}</b>${plugSrc(p.source)}<code>${esc(p.plugin)}</code><span class="meta">协议 v${esc(p.protocol)}</span></div>
     <div class="asr-plug-perms">${p.perms && p.perms.length ? esc(p.perms.join(' · ')) : ''}${p.source === 'missing' && p.reason ? `<span class="meta" style="color:var(--sem-err)">${esc(p.reason)}</span>` : ''}</div>`).join('');
  const plugBlock = `<div class="asr-plug" id="asrPlugins">
    <div class="asr-engbar"><span>插件与权限（协议 v${esc(st.pluginProtocol || 2)}）</span><span class="sp"></span>
      <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="asrBuiltinOnlyChk"${st.builtinOnly ? ' checked' : ''} onchange="setAsrBuiltinOnly(this.checked)"><span class="meta">仅使用随包插件（禁用用户覆盖，随时可回退）</span></label>
    </div>
    ${plugRows || '<div class="meta">无插件引擎</div>'}
    <div class="meta" style="margin-top:4px">用户插件目录（userData/asr-plugins）可覆盖随包脚本；开启「仅随包」即回退官方脚本。插件文件名只允许裸 .py/.js，路径穿越与越界链接一律拒绝加载。</div>
  </div>`;
  hosts.forEach(h => { h.innerHTML = isMainHost(h) ? html + plugBlock : html; });
}
// V10-03：「仅随包插件」开关——落盘后主进程重新 configure，失败回滚勾选态
async function setAsrBuiltinOnly(on) {
  try {
    const r = await window.keepsake.settingsSetPluginsBuiltinOnly(!!on);
    if (r && r.ok) {
      toast(on ? '已切换为仅随包插件（用户覆盖已停用）' : '已恢复用户插件覆盖', { kind: 'ok' });
      loadAsrEngines();
    } else {
      toast('保存失败：' + ((r && r.reason) || '未知原因'));
      const c = $('asrBuiltinOnlyChk'); if (c) c.checked = !on;
    }
  } catch (e) {
    toast('保存失败：' + ((e && e.message) || e));
    const c = $('asrBuiltinOnlyChk'); if (c) c.checked = !on;
  }
}
async function loadAsrEngines(fresh) {
  try { const st = await window.keepsake.asrEngines(!!fresh); renderAsrEngines(st); } catch (e) {}
}
// V08-01b：软件内一键安装 Python 引擎依赖（pip install 固定白名单包）；安装中可取消，结束后 fresh 重测
if (window.keepsake && typeof window.keepsake.onAsrInstallLog === 'function') window.keepsake.onAsrInstallLog(d => {
  if (!d) return;
  window._asrInstallTail = String(d.line || '').slice(0, 200);
  renderAsrEngines(window._asrEngines || { engines: [] });
});
async function installAsrDeps(id) {
  if (window._asrInstalling) { toast('正在安装中，请稍候…'); return; }
  window._asrInstalling = id;
  window._asrInstallTail = '正在安装 ' + id + ' 依赖（pip）…';
  renderAsrEngines(window._asrEngines || { engines: [] });
  try {
    const r = await window.keepsake.asrInstallDeps(id);
    if (r && r.ok) toast('依赖安装完成：' + id + '，正在重新检测引擎状态', { kind: 'ok' });
    else if (r && r.canceled) toast('已取消依赖安装');
    else toast('依赖安装失败：' + ((r && r.reason) || '未知原因'));
  } catch (e) { toast('依赖安装失败：' + ((e && e.message) || e)); }
  window._asrInstalling = null;
  window._asrInstallTail = '';
  loadAsrEngines(true);
}
async function cancelAsrDeps() {
  try { const r = await window.keepsake.asrInstallCancel(); if (r && r.ok) toast('正在取消安装…'); } catch (e) {}
}
async function switchAsrEngine(id) {
  const r = await window.keepsake.asrSetEngine(id);
  if (!r || r.ok === false) { toast('切换失败：' + ((r && r.reason) || '引擎不可用')); loadAsrEngines(); return; }
  const eng = (r.status && (r.status.engines || []).find(e => e.id === r.active)) || null;
  toast('已切换转写引擎：' + ((eng && eng.label) || r.active));
  loadAsr();
}
// V09-06：引擎级模型二级选框——设置「该引擎转写时用哪个模型」（落盘 asrEngineModels，重启保留）
async function setAsrEngineModel(engineId, modelId) {
  try {
    const r = await window.keepsake.asrSetModel(modelId, engineId);
    if (!r || r.ok === false) { toast('切换失败：' + ((r && r.reason) || '未知原因')); loadAsrEngines(); return; }
    const label = ((window._asrEngines && (window._asrEngines.engines || []).find(e => e.id === engineId)) || {}).label || engineId;
    toast('已切换「' + label + '」的模型 ✓');
    loadAsrEngines();
  } catch (e) { toast('切换失败：' + ((e && e.message) || e)); loadAsrEngines(); }
}
// V09-06：下载原生引擎运行时（sherpa-onnx 官方 npm 包，按可信 sha256 校验后落引擎目录）
async function dlAsrRuntime(engineId) {
  const key = 'rt:' + engineId;
  window._asrEngProg = window._asrEngProg || {};
  window._asrEngProg[key] = 0;
  toast('开始下载转写运行时…（约 5MB，完成后即可使用该引擎）');
  renderAsrEngines(window._asrEngines || { engines: [] });
  try {
    const r = await window.keepsake.asrDownload(engineId, '', engineId);
    if (r && r.ok === false) { delete window._asrEngProg[key]; toast('下载未开始：' + (r.reason || '正在下载中')); loadAsrEngines(); return; }
    delete window._asrEngProg[key];
    if (typeof dlChipClear === 'function') dlChipClear('转写模型下载');
    toast('运行时安装完成 ✓');
    loadAsrEngines(true);
  } catch (e) {
    delete window._asrEngProg[key];
    if (typeof dlChipClear === 'function') dlChipClear('转写模型下载');
    // V09-07 自查：用户主动取消由 cancelDlAsrRuntime toast，这里不再弹「下载失败」
    if (!(e && e.canceled)) toast('运行时下载失败：' + ((e && e.message) || e) + '——检查网络或代理后重试');
    loadAsrEngines();
  }
}
// V09-06：按引擎下载模型（原生引擎的模型是一组文件，逐文件 sha256 校验后才落位）
async function dlAsrEngineModel(engineId, modelId) {
  const key = engineId + ':' + modelId;
  window._asrEngProg = window._asrEngProg || {};
  window._asrEngProg[key] = 0;
  toast('开始下载模型…（完成后自动可用）');
  renderAsrEngines(window._asrEngines || { engines: [] });
  try {
    const r = await window.keepsake.asrDownload(modelId, engineId);
    // P2 同款：主进程并发/取消中返回 {ok:false} 不抛错——曾被忽略，toast 谎报「下载完成」
    if (r && r.ok === false) { delete window._asrEngProg[key]; toast('下载未开始：' + (r.reason || '该模型正在下载或取消中')); loadAsrEngines(); return; }
    // 成功后清掉进度态：否则删掉模型再渲染时 engProg=100 会让「下载模型」按钮消失（V09 自查修复）
    delete window._asrEngProg[key];
    if (typeof dlChipClear === 'function') dlChipClear('转写模型下载');
    toast('模型下载完成 ✓');
    loadAsrEngines();
  } catch (e) {
    delete window._asrEngProg[key];
    if (typeof dlChipClear === 'function') dlChipClear('转写模型下载');
    // V09-07 自查：用户主动取消由 cancelDlAsrEngineModel toast，这里不再弹「下载失败」
    if (!(e && e.canceled)) toast('下载失败：' + ((e && e.message) || e) + '——检查网络或代理后重试');
    loadAsrEngines();
  }
}
// V09-07：取消按引擎下载的模型（此前引擎模型下载无法取消——取消通道的并发键与下载侧不一致）
async function cancelDlAsrEngineModel(engineId, modelId) {
  try {
    const r = await window.keepsake.asrCancelDownload(modelId, engineId);
    if (!r || r.ok === false) { toast('取消失败：该模型已不在下载中'); loadAsrEngines(); return; }
    delete window._asrEngProg[engineId + ':' + modelId];
    toast('已取消模型下载');
    loadAsrEngines();
  } catch (e) { toast('取消失败：' + ((e && e.message) || e)); loadAsrEngines(); }
}
// V09-07：取消原生运行时下载
async function cancelDlAsrRuntime(engineId) {
  try {
    const r = await window.keepsake.asrCancelDownload(engineId, '', engineId);
    if (!r || r.ok === false) { toast('取消失败：运行时已不在下载中'); loadAsrEngines(); return; }
    delete window._asrEngProg['rt:' + engineId];
    toast('已取消运行时下载');
    loadAsrEngines();
  } catch (e) { toast('取消失败：' + ((e && e.message) || e)); loadAsrEngines(); }
}
// V09-07：删除按引擎下载的模型（释放磁盘；删后回落该引擎推荐模型）
async function delAsrEngineModel(engineId, modelId, label) {
  if (!confirm(`删除「${label}」的模型文件？\n（会释放磁盘空间；删除后该引擎将回落到推荐模型，需要时可重新下载）`)) return;
  try {
    const r = await window.keepsake.asrDeleteModel(modelId, engineId);
    if (!r || r.ok === false) { toast('删除失败：' + ((r && r.reason) || '未知原因')); return; }
    toast('已删除模型，释放约 ' + (r.freedMB || 0) + 'MB');
    loadAsr();
  } catch (e) { toast('删除失败：' + ((e && e.message) || e)); }
}
// V09-07：删除原生引擎运行时本体（约 5MB；需要时可一键重下）
async function delAsrRuntime(engineId) {
  const st = window._asrEngines || {};
  const rid = ((st.engines || []).find(e => e.id === engineId) || {}).runtimeId || '';
  const shared = rid ? (st.engines || []).filter(e => e.kind === 'native' && e.runtimeId === rid).map(e => e.label || e.id) : [];
  const extra = shared.length > 1 ? '\n注意：该运行时由 ' + shared.join('、') + ' 共用，删除后这些引擎都会暂不可用（需重新下载运行时）。' : '';
  if (!confirm('删除该引擎的运行时本体？\n（会释放磁盘空间；该引擎将暂不可用，需要时可重新下载运行时）' + extra)) return;
  try {
    const r = await window.keepsake.asrDeleteModel('', engineId, true);
    if (!r || r.ok === false) { toast('删除失败：' + ((r && r.reason) || '未知原因')); return; }
    const aff = (r.affectedEngines || []).length > 1 ? '（影响 ' + r.affectedEngines.length + ' 个引擎）' : '';
    toast('已删除运行时，释放约 ' + (r.freedMB || 0) + 'MB' + aff);
    loadAsr();
  } catch (e) { toast('删除失败：' + ((e && e.message) || e)); }
}
// V08：软件内导出两个 Python 插件脚本（faster-whisper / SenseVoice），不用去 GitHub 取
async function exportAsrPlugins() {
  try {
    const r = await window.keepsake.asrExportPlugins();
    if (!r || r.ok === false) { if (r && r.canceled) return; toast('插件脚本导出失败：' + ((r && r.reason) || '未知原因')); return; }
    toast('已导出 ' + ((r.files || []).length) + ' 个插件脚本到：' + r.dir, { kind: 'ok' });
  } catch (e) { toast('插件脚本导出失败：' + ((e && e.message) || e)); }
}
// ===== 模型目录 =====
// V09-07：模型与运行时的保存位置（明写给新用户）——此前只在输入框 title 里藏着
// （要悬停才看得到），且完全没提两个新原生引擎的模型也落在同一目录，
// 用户下载后不知道东西存到哪了、能不能改、能不能删。
function renderAsrPathsNote(r) {
  const el = $('asrPathsNote'); if (!el) return;
  const d = r || window._asrData || {};
  const mdir = d.modelsDir || d.defaultModelsDir || '';
  const edir = d.enginesDir || '';
  // 2027-01-02 紧凑化：由 4 行块压成一段小字（保存路径 + 可删提示），告警仍单独一行
  const parts = [];
  parts.push('<b>保存位置</b>：模型 <code>' + esc(mdir) + '</code>'
    + (d.modelsDir && d.defaultModelsDir && d.modelsDir !== d.defaultModelsDir ? '（自定义目录）' : '')
    + (edir ? ' · 运行时 <code>' + esc(edir) + '</code>' : '')
    + '（可整体删除，删后重新下载）');
  // 2027-01-02：模型目录落在安装目录内 → 卸载/覆盖安装会连模型一起删
  if (d.modelsDirWarn) {
    parts.push('<div style="margin-top:2px;color:var(--sem-warn)">⚠ ' + esc(d.modelsDirWarn) + '</div>');
  }
  el.innerHTML = parts.join('');
  el.style.display = '';
}
async function loadAsr() {
  const r = await window.keepsake.asrModels();
  window._asrData = r;
  loadAsrEngines();
  renderAsrPathsNote(r);
  const active = r.activeModel;
  const mdIn = $('asrModelsDirInput');
  if (mdIn) { mdIn.value = r.modelsDir || ''; mdIn.title = r.modelsDir ? ('模型保存在：' + r.modelsDir + (r.modelsDir !== r.defaultModelsDir ? '（自定义目录）' : '（默认目录）')) : ''; }
  const engineNote = r.engineReady === false ? '<div class="empty">转写引擎尚未就绪（首次运行自动下载中，或下载失败——重启软件可重试）。模型可先下载，引擎就绪后即可转写。</div>' : '';
  $('asrModelList').innerHTML = engineNote + '<div class="asr-cap">内置 Whisper 模型</div>' + r.models.map(m => {
    const prog = window._asrProg && window._asrProg[m.id] !== undefined && window._asrProg[m.id] < 100;
    const isActive = m.downloaded && active === m.id;
    // 2027-01-02 紧凑化：一行一个模型（图标 + 名称/推荐/状态 + 按钮），原两行大卡减半高度
    const stTag = prog ? `<span class="meta">下载中 ${window._asrProg[m.id]}%</span>`
      : isActive ? '<span class="tag ok">使用中</span>'
      : m.downloaded ? '<span class="tag neutral">已下载</span>' : '<span class="tag neutral">未下载</span>';
    const act = isActive ? ''
      : m.downloaded ? `<button type="button" class="btn-mini" style="color:var(--acc2)" onclick="setActiveModel('${escAttr(m.id)}')">设为默认</button><button type="button" class="btn-mini" style="color:var(--sem-err)" onclick="delModel('${escAttr(m.id)}','${escAttr(m.label)}')" title="删除模型文件，释放磁盘空间">删除</button>`
      : prog ? `<button type="button" class="btn-mini" style="color:var(--sem-err)" onclick="cancelDlModel('${escAttr(m.id)}')">取消</button>`
      : `<button type="button" class="btn-mini" style="color:var(--acc2)" onclick="dlModel('${escAttr(m.id)}')">下载</button>`;
    return `<div class="asr-mrow">
      <span class="asr-mico">${m.downloaded ? '<span style="color:var(--sem-ok)">' + ico('check', 14) + '</span>' : '<span style="color:var(--text-tertiary)">' + ico('box', 14) + '</span>'}</span>
      <span class="asr-mt"><b>${esc(m.label)}</b>${m.rec ? '<span class="tag ok">推荐</span>' : ''}${stTag}${prog ? '<span class="asr-mbar"><i style="width:' + window._asrProg[m.id] + '%"></i></span>' : ''}</span>
      <span class="asr-mact">${act}</span>
    </div>`;
  }).join('');
}
async function delModel(id, label) {
  if (!confirm(`删除「${label}」的模型文件？删除后转写将不可用，直到重新下载其他模型。`)) return;
  const r = await window.keepsake.asrDeleteModel(id);
  if (!r.ok) return toast('删除失败：' + (r.reason || '') + '——重试一次，或检查文件占用');
  toast(`已删除，释放 ${r.freedMB}MB 磁盘空间 ✓`);
  loadAsr();
}
async function setActiveModel(id) {
  const r = await window.keepsake.asrSetModel(id);
  if (!r.ok) return toast('切换失败：' + (r.reason || '') + '——重试一次');
  toast('已设为默认转写模型 ✓');
  loadAsr();
}
async function dlModel(id) {
  toast('开始下载模型…（完成后自动可用）');
  window._asrProg = window._asrProg || {};
  try {
    const r = await window.keepsake.asrDownload(id);
    // P2：主进程并发/取消中返回 {ok:false} 不抛错——曾被忽略，toast 谎报「下载完成」
    if (r && r.ok === false) { if (window._asrProg) delete window._asrProg[id]; toast('下载未开始：' + (r.reason || '该模型正在下载或取消中')); loadAsr(); return; }
    window._asrProg[id] = 100;
    if (typeof dlChipClear === 'function') dlChipClear('转写模型下载');
    toast('模型下载完成 ✓');
    loadAsr();
  } catch (e) { if (typeof dlChipClear === 'function') dlChipClear('转写模型下载'); if (e.message !== '已取消') toast('下载失败：' + e.message + '——检查网络或代理后重试'); loadAsr(); }
}
// V08-01 遗留：模型下载目录选择（默认 C 盘应用数据目录，可改到 D 盘等；旧目录有模型时主进程会问是否搬迁）
async function pickModelsDir(opts) {
  let r = null;
  try { r = await window.keepsake.pickModelsDir(opts || {}); } catch (e) { r = { ok: false, reason: String((e && e.message) || e) }; }
  if (!r || r.canceled) return r;
  if (!r.ok) { toast('模型目录切换失败：' + ((r && r.reason) || '未知原因')); return r; }
  await loadAsr().catch(() => {});
  if (r.unchanged) { toast('模型目录未变化'); if (r.warn) toast(r.warn, { kind: 'warn' }); return r; }
  const mv = (r.moved || []).length, sk = (r.skipped || []).length, fl = (r.failed || []).length;
  let msg = '模型目录已切换到：' + r.dir;
  if (mv) msg += '（已搬迁 ' + mv + ' 个模型条目）';
  if (sk) msg += '（' + sk + ' 个同名条目已存在，未覆盖）';
  if (fl) msg += '；有 ' + fl + ' 个条目未能搬迁（可能被占用），仍留在旧目录：' + (r.failed || []).map(x => x.name).join('、');
  toast(msg, fl ? { kind: 'warn' } : { kind: 'ok' });
  // 2027-01-02：目标目录落在安装目录内 → 卸载/覆盖安装会把模型一起删
  if (r.warn) toast(r.warn, { kind: 'warn' });
  return r;
}
async function resetModelsDir() { return pickModelsDir({ reset: true }); }
function openModelsDir() {
  const d = (window._asrData && window._asrData.modelsDir) || (window._asrData && window._asrData.defaultModelsDir) || '';
  if (d) openPath(d);
}
async function cancelDlModel(id) {
  const r = await window.keepsake.asrCancelDownload(id);
  if (!r.ok) return;   // 未在下载中（已完成 / 未开始 / 已取消）→ 无需处理
  if (window._asrProg) delete window._asrProg[id];
  toast('已取消模型下载');
  loadAsr();
}
window.keepsake.onAsrDownloadProgress(d => {
  window._asrProg = window._asrProg || {};
  window._asrProg[d.id] = d.pct;
  // V09-06：按引擎下载的模型进度（引擎 id + 模型 id），驱动引擎卡片上的下载进度
  if (d.engine) {
    window._asrEngProg = window._asrEngProg || {};
    window._asrEngProg[d.engine + ':' + d.id] = d.pct;
    if (d.runtime) window._asrEngProg['rt:' + d.id] = d.pct;
    if (window._asrEngines) renderAsrEngines(window._asrEngines);
  }
  if (typeof dlChipSet === 'function') dlChipSet('转写模型下载', d.pct, '下载中，完成后自动可用');   // 与引擎下载同款右下角状态卡
  // P3：page-adv 页已删（转写卡并回设置页），旧解引用每次进度事件都抛 TypeError；可选链防同类残留
  if (document.getElementById('page-settings')?.classList.contains('on') && d.pct % 5 === 0) loadAsr();
});
async function initMirrorSelect() {
  const r = window._asrData || await window.keepsake.asrModels();
  const sel = $('asrMirror');
  if (!sel.options.length) {
    for (const m of r.mirrors) {
      const o = document.createElement('option');
      o.value = m.id; o.textContent = m.label;
      sel.appendChild(o);
    }
  }
  // P2 第四批⑥：每次刷新都同步当前镜像真值（旧实现建完选项永不回填，
  // 导入/重启后下拉停在默认项与实际下载源不一致）
  if (r.mirror) sel.value = r.mirror;
}
async function switchMirror() {
  const r = await saveCall(() => window.keepsake.asrSetMirror($('asrMirror').value));
  if (!r || r.ok === false) { toast((r && r.reason) || '模型下载源切换失败'); loadAsr().then(initMirrorSelect).catch(() => {}); return; }
  if (window._asrData) window._asrData.mirror = r.mirror;
  toast('已切换模型下载源');
}

async function cancel(id) { await window.keepsake.cancel(id); }
async function retryTask(id) { await window.keepsake.retry(id); }
// 1:1 preview 工具行：重试全部失败（error/interrupted；canceled 是用户主动取消不重试）
async function retryFailedAll() {
  // A2：partial 也进「重试全部失败」——补齐语义（重跑同链接，引擎对已存在文件天然跳过）
  const fail = (Array.isArray(items) ? items : []).filter(t => ['error', 'interrupted', 'partial'].includes(t.status));
  if (!fail.length) { toast('没有失败的任务'); return; }
  let okN = 0, badN = 0;
  for (const t of fail) { try { const r = await window.keepsake.retry(t.id); (r && r.ok === false) ? badN++ : okN++; } catch (e) { badN++; } }
  toast(`已重新排队 ${okN} 项${badN ? `，失败 ${badN} 项` : ''}`);
}
// 全部取消：仅排队中的任务（下载中/挂起不动，避免打断进行中的 IO）
async function cancelAllQueued() {
  const q = (Array.isArray(items) ? items : []).filter(t => t.status === 'queued');
  if (!q.length) { toast('没有排队中的任务'); return; }
  if (!confirm(`取消全部 ${q.length} 个排队中的任务？\n（正在下载的不受影响；已取消的可点 ⟳ 恢复）`)) return;
  let okN = 0, badN = 0;
  for (const t of q) { try { const r = await window.keepsake.cancel(t.id); (r && r.ok === false) ? badN++ : okN++; } catch (e) { badN++; } }
  toast(`已取消 ${okN} 项${badN ? `，失败 ${badN} 项` : ''}`);
}
// ===== 队列三件套（借鉴 Tube Archivist，clean-room）=====
async function prioritizeTask(id) {
  try { const r = await window.keepsake.prioritize(id); if (r && r.ok === false) toast('只有排队中的任务可以插队'); else { try { items = await window.keepsake.snapshot(); } catch (e) {} render(); toast('已插队：当前任务完成后立即执行这一条'); } }
  catch (e) { toast('插队失败：' + translateError(e && e.message)); }
}
async function ignoreTask(id) {
  const t = (Array.isArray(items) ? items : []).find(x => x.id === id);
  if (t && t.status === 'downloading' && !confirm('停止这个正在下载的任务，并把该链接加入忽略名单？\n（订阅追新以后不再重推此链接；可在队列页「已忽略」里解除）')) return;
  try {
    const r = await window.keepsake.ignoreTask(id);
    if (r && r.ok === false) { toast('忽略失败——重试一次'); return; }
    try { items = await window.keepsake.snapshot(); } catch (e) {}
    render();
    toast('已忽略：此链接不再被订阅追新重推');
  } catch (e) { toast('忽略失败：' + translateError(e && e.message) + '——重试一次'); }
}
// 优雅停止：不再接新任务，已开始的跑完自然停；再点恢复接新
let _gracefulStop = false;
async function toggleGracefulStop() {
  _gracefulStop = !_gracefulStop;
  try {
    const r = await window.keepsake.gracefulStop(_gracefulStop);
    _gracefulStop = !!r;
    const b = $('rvGracefulBtn');
    if (b) { b.textContent = _gracefulStop ? '▶ 恢复接新' : '⏸ 完成后暂停'; b.setAttribute('aria-pressed', String(_gracefulStop)); }
    toast(_gracefulStop ? '优雅停止：当前任务跑完后不再接新（点「恢复接新」继续）' : '已恢复接新，队列继续自动补位');
    render();
  } catch (e) { _gracefulStop = !_gracefulStop; toast('操作失败：' + translateError(e && e.message)); }
}
// 已忽略名单：可解除（解除后订阅追新恢复正常重推）
async function showIgnoredList() {
  let list = [];
  try { list = await window.keepsake.ignoredList() || []; } catch (e) {}
  const body = list.length
    ? `<div class="inset-group" style="max-height:320px;overflow:auto">${list.map(it => `
        <div class="ks-row"><span class="row-title" title="${escHtmlAttr(it.url)}">${esc(it.title || it.url)}</span>
        <span class="row-meta">${esc(it.at ? new Date(it.at).toLocaleString('zh-CN', { year:'numeric', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false }) + ' 忽略（' + timeAgo(it.at) + '）' : '')}</span><span class="row-gone"></span><span class="row-status"></span>
        <span class="row-actions"><button type="button" class="ks-btn" onclick="unignoreUrl('${escAttr(it.url)}')">解除</button></span></div>`).join('')}</div>`
    : '<div class="rv-state"><div class="rv-state__title">忽略名单是空的</div><div class="rv-state__desc">任务卡上点「忽略」后，被忽略的链接会出现在这里。</div></div>';
  openModal('已忽略的链接', `<p class="set-desc" style="margin-bottom:10px">这些链接不会被订阅追新重新入队。点「解除」恢复追新。</p>${body}`);
}
async function unignoreUrl(url) {
  try {
    const _ur = await window.keepsake.unignore(url);
    if (_ur === false || (_ur && _ur.ok === false)) return toast('解除失败：该链接不在忽略名单中（可能已解除）');
    try { items = await window.keepsake.snapshot(); } catch (e) {}
    closeModal(); render();
    toast('已解除忽略：订阅追新恢复正常');
  } catch (e) { toast('解除失败：' + translateError(e && e.message) + '——重试一次'); }
}

// ===== 页面切换 =====
// ===== preview 终态五工作区路由（2026-12-07）：guard/subs/tasks/library/system → 现有页面管道 =====
const VIEW_TITLES = { guard:'巡检', subs:'订阅', tasks:'任务', library:'档案', knowledge:'知识', guardian:'守护', system:'系统' };
function markSide(page, lv) {
  document.querySelectorAll('.side-item[data-view]').forEach(n => {
    const v = n.dataset.view;
    const on = (v === 'guard' && page === 'dash') ||
      (v === 'subs' && page === 'lib' && (lv === 'subs' || lv === 'all')) ||
      (v === 'tasks' && page === 'tasks') ||
      (v === 'library' && page === 'lib' && lv !== 'subs' && lv !== 'all') ||
      (v === 'knowledge' && page === 'knowledge') ||
      (v === 'reader' && page === 'reader') ||
      (v === 'guardian' && page === 'guardian') ||
      (v === 'system' && page === 'settings') ||
      (v === 'guard' && page === 'trans');
    n.classList.toggle('on', on);
  });
  const h = $('viewHeading'); if (h) {
    h.textContent = page === 'trans' ? '转写文稿'
      : page === 'reader' ? '阅读'
      : page === 'knowledge' ? '知识库'
      : page === 'guardian' ? '守护'
      : page === 'settings' ? '系统'
      : page === 'lib' ? ((typeof libGroup !== 'undefined' && libGroup && typeof libData !== 'undefined' && libData) ? ((libData.groups.find(x => x.key === libGroup) || {}).uploader || '档案') : (lv === 'subs' || lv === 'all' ? '订阅' : '档案'))
      : page === 'tasks' ? '任务'
      : page === 'dash' ? '巡检' : h.textContent;
  }
}
function go(view) {
  if (view === 'guard') switchPage('dash');
  else if (view === 'subs') libViewGo('subs');
  else if (view === 'tasks') switchPage('tasks');
  else if (view === 'library') libViewGo(libView === 'subs' ? 'manual' : (libView || 'manual'));
  else if (view === 'knowledge') switchPage('knowledge');
  else if (view === 'reader') { _rd = null; _rdList.loaded = false; switchPage('reader'); }
  else if (view === 'guardian') switchPage('guardian');
  else if (view === 'system') switchPage('settings');
  markSide(view === 'reader' ? 'reader'
    : view === 'guard' ? 'dash'
    : view === 'knowledge' ? 'knowledge'
    : view === 'guardian' ? 'guardian'
    : view === 'system' ? 'settings'
    : view === 'tasks' ? 'tasks'
    : 'lib', view === 'subs' ? 'subs' : 'manual');
  try { renderP2(); } catch (e) {}
}

function switchPage(p) {
  if (p !== 'settings') { const k = $('aiKey'); if (k && k.value) { k.value = ''; delete k.dataset.dirty; } }   // 切页清 API Key 明文框，不跨页驻留（AI 接口卡在系统页，离开系统页即清）
  // 六视图改版（2026-12-06）：strategy/adv 不再独立成页，重定向到设置页（策略卡 set-strategy / 引擎卡 set-engines）
  if (p === 'strategy') { _gotoSettingsCard('set-strategy', true); return; }
  if (p === 'adv') { _gotoSettingsCard('set-engines', false); return; }
  document.querySelectorAll('.side-item[data-view]').forEach(n => n.classList.remove('on'));   // preview 五工作区侧栏：高亮由 markSide 统一管
  document.querySelectorAll('.page').forEach(n => n.classList.toggle('on', n.id === 'page-' + p));
  // 2026-12-08 主人反馈「点订阅/档案总卡一会」：不再每次切换都全库重扫磁盘（骨架屏→扫描→重渲染必然卡顿）。
  // 有缓存直接渲染；只有脏标记（任务完成推送/回收站删除）或首次进入才扫描。数据新鲜度由 onLibraryRefresh 推送保障。
  if (p === 'lib') { loadTagData(); if (libDirty) { libDirty = false; loadLibrary(true); } else loadLibrary(false); }   // V07-07：进档案页同步标签/星标数据
  if (p === 'tasks') { try { render(); } catch (e) {} }   // 非任务页 render 跳过列表 DOM，切回补渲染
  if (p === 'settings' || p === 'guardian') { refreshSettingsCards(); }
  if (p === 'knowledge') { try { renderKnowledge(); } catch (e) {} }
  if (p === 'reader') { try { renderReaderPage(); } catch (e) {} }   // 2026-12-27 晚：知识页改「知识库」筹备页，不再是设置卡页
  if (p === 'dash') { try { renderDash(); } catch (e) {} }
  if (p === 'trans') { try { renderTrans(); loadAsr().then(()=>renderTrans()).catch(()=>{}); } catch (e) {} }
  markSide(p, typeof libView === 'undefined' ? 'manual' : libView);
  try { refreshInterruptBanner(); } catch (e) {}
}
// 设置卡直达：按卡所属页切页（2026-12-27 知识/守护分离后卡片分布在三页）+ 点亮对应卡（strategy 重定向带规则刷新）
function _gotoSettingsCard(cardId, refreshRulesFirst) {
  const pid = (typeof SET_CARD_PAGE !== 'undefined' && SET_CARD_PAGE[cardId]) || 'page-settings';
  switchPage(pid === 'page-knowledge' ? 'knowledge' : pid === 'page-guardian' ? 'guardian' : 'settings');
  if (refreshRulesFirst) { try { refreshRules(); loadStrategySoon(); } catch (e) {} }
  try { switchSet(cardId); } catch (e) {}
}

// ===== 知识库页（2026-12-27 晚：主人拍板知识页改为「知识库」，原转写/AI 设置卡分流至守护与系统） =====
// P1 问答：textindex 召回 + BYOK 生成 + 引用卡（点击跳档案抽屉核对原文——答案必须可溯源）；
// P2 笔记：已转写内容自动列出；AI 知识笔记默认关（主人拍板），按条生成或一键整理，存「知识库/」目录（Obsidian vault 兼容）。
let kbTab = 'qa', kbQ = '', kbAnswer = null, kbCites = [], kbBusy = false, kbNotesData = null, kbNotesBusy = false, kbGenAllMsg = '';
let kbNotesOpenUps = new Set(), kbNotesExpandAll = false;   // 笔记 tab：展开的博主组（存 up 名）与一键全展开
const KB_NOTES_PREVIEW = 5;   // 收起时每组最多预览条数（小博主组不足 5 条则全显）
function renderKnowledge() {
  const el = $('page-knowledge'); if (!el) return;
  const tabBtn = (t, lb) => { const cls = 'libseg-item' + (kbTab === t ? ' active' : ''); return `<button type="button" class="${cls}" aria-pressed="${kbTab === t}" onclick="kbSetTab('${escAttr(t)}')">${lb}</button>`; };
  const tabs = `<div class="libseg kb-tabs" role="tablist" aria-label="知识库视图">${tabBtn('qa', '问答')}${tabBtn('notes', '笔记')}</div>`;
  let body = '';
  if (kbTab === 'qa') {
    body = `
      <div class="card kb-askbar">
        <input id="kbQ" type="search" value="${escHtmlAttr(kbQ)}" placeholder="问点什么都行，比如「上个月他讲过哪些关于部署的内容」" aria-label="知识库提问"
          onkeydown="if(event.key==='Enter'){kbSubmit()}" oninput="kbQ=this.value" ${kbBusy ? 'disabled' : ''}>
        <button type="button" class="ks-btn pri" onclick="kbSubmit()" ${kbBusy ? 'disabled' : ''}>${kbBusy ? '思考中…' : '提问'}</button>
      </div>
      <div class="meta kb-hint">检索范围：全部已转写文稿与文章正文（本地索引，离线可用）· 回答需已配置 AI 接口 · 点引用卡核对原文</div>
      <div id="kbResult">${kbBusy ? '<div class="card kb-answer"><span class="meta">正在检索本地文稿并生成回答…</span></div>' : kbAnswer !== null ? kbResultHtml() : kbQaEmpty()}</div>`;
  } else {
    body = kbNotesBody();
  }
  el.innerHTML = tabs + '<div id="kbBody">' + body + '</div>';
}
function kbQaEmpty() {
  const entry = (ic, title, desc, onclick) => '<button type="button" class="card kb-entry" onclick="' + onclick + '">' + ico(ic, 16) + '<span class="kb-entry-main"><b>' + title + '</b><span class="meta">' + desc + '</span></span><span class="meta">›</span></button>';
  return '<div class="kb-grid">' +
    entry('headphone', '转写文稿', '已归档音视频的转写文稿全列表', "switchPage('trans')") +
    entry('shield', '本地转写模型（Whisper）', '模型下载、转写与字幕自动化 · 守护页', "switchPage('guardian');switchSet('set-asr')") +
    entry('spark', 'AI 接口与 MCP', '自带 Key、MCP 服务器与调用记录 · 系统页', "switchPage('settings');switchSet('set-ai')") +
    '</div><div class="card kb-empty"><span class="meta">还没有提问。转写过的内容自动进入检索范围——在档案抽屉点「本地转写」，转写完成后回到这里就能问到它。</span></div>';
}
function kbResultHtml() {
  const ans = esc(kbAnswer || '').replace(/\[([1-9])\]/g, '<span class="kb-ref">$1</span>');
  const cites = (kbCites || []).map((c, i) => '<button type="button" class="kb-cite" onclick="kbOpenCite(' + i + ')" title="打开档案抽屉核对原文"><b>' + (i + 1) + '</b><span class="kb-cite-main"><span class="kb-cite-t">' + esc(c.title) + '</span><span class="meta">' + esc(c.up || '未知作者') + (c.snippet ? ' · ' + esc(c.snippet) : '') + '</span></span></button>').join('');
  return '<div class="card kb-answer">' + ans + '</div>' + (cites ? '<div class="kb-cites"><div class="meta">依据（点击核对原文）</div>' + cites + '</div>' : '');
}
function kbNotesBody() {
  if (!kbNotesData) { kbLoadNotes(); return '<div class="card kb-empty"><span class="meta">正在读取知识库…</span></div>'; }
  const d = kbNotesData;
  const byUp = new Map();
  for (const it of d.docs) { const k2 = it.up || '未知作者'; if (!byUp.has(k2)) byUp.set(k2, []); byUp.get(k2).push(it); }
  const ups = [...byUp.keys()];
  const rowOf = it => {
    const dateTxt = it.mtime ? new Date(it.mtime).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '';
    const noteBtn = it.noteFile
      ? '<button type="button" class="ks-btn sm" onclick="openPath(\'' + escAttr(it.noteFile) + '\')">打开笔记</button>'
      : '<button type="button" class="ks-btn sm" onclick="kbGenNote(\'' + escAttr(it.path) + '\')"' + (kbNotesBusy ? ' disabled' : '') + '>' + (kbNotesBusy ? '生成中…' : '生成笔记') + '</button>';
    return '<div class="kb-note-row"><span class="kb-note-main"><b>' + esc(it.title) + '</b><span class="meta">' + (it.noteFile ? '已生成笔记' : '仅文稿') + (dateTxt ? ' · ' + dateTxt : '') + '</span></span>' + noteBtn + '</div>';
  };
  const groups = [...byUp.entries()].map(([up, items], gi) => {
    const open = kbNotesExpandAll || kbNotesOpenUps.has(up);
    const shown = open ? items : items.slice(0, KB_NOTES_PREVIEW);
    const rows = shown.map(rowOf).join('');
    const moreBtn = (!open && items.length > KB_NOTES_PREVIEW)
      ? '<button type="button" class="ks-btn sm kb-more" onclick="kbToggleUp(' + gi + ')">展开全部 ' + items.length + ' 篇</button>'
      : '';
    const chevCls = 'kb-chev' + (open ? ' open' : '');
    const head = '<button type="button" class="kb-up-head" id="kb-up-' + gi + '" aria-expanded="' + (open ? 'true' : 'false') + '" onclick="kbToggleUp(' + gi + ')" title="点这里展开或收起该博主的文稿">'
      + authorAvatar(up, 26) + '<b>' + esc(up) + '</b><span class="meta">' + items.length + ' 篇</span><span class="' + chevCls + '" aria-hidden="true">▾</span></button>';
    return '<div class="card kb-upgroup">' + head + '<div class="kb-note-list">' + rows + '</div>' + moreBtn + '</div>';
  }).join('');
  const nav = ups.length > 1
    ? '<div class="kb-nav" role="navigation" aria-label="博主导航">' + ups.map((up, gi) => {
        const navCls2 = 'kb-nav-chip' + ((kbNotesExpandAll || kbNotesOpenUps.has(up)) ? ' on' : '');
        return `<button type="button" class="${navCls2}" onclick="kbJumpUp(${gi})">${esc(up)} ${byUp.get(up).length}</button>`;
      }).join('') + '</div>'
    : '';
  const expandBtn = '<button type="button" class="ks-btn sm" onclick="kbNotesExpandToggle()">' + (kbNotesExpandAll ? '全部收起' : '全部展开') + '</button>';
  return `
    <div class="kb-notebar">
      <span class="meta">转写完成的内容自动出现在这里 · 知识笔记<b>默认不生成</b>，按条点「生成笔记」或一键整理（需已配 AI 接口，走你的 Key）</span>
      <span class="rv-spacer"></span>
      ${expandBtn}
      <button type="button" class="ks-btn sm" onclick="openKbSync()">对接 Obsidian / IMA / Notion</button>
      <button type="button" class="ks-btn sm" onclick="kbOpenDir()">打开知识库文件夹</button>
      <button type="button" class="ks-btn sm pri" onclick="kbGenAll()" ${kbNotesBusy ? 'disabled' : ''}>${kbNotesBusy ? '整理中…' : '整理全部'}</button>
    </div>
    ${nav}
    ${kbGenAllMsg ? '<div class="card kb-empty"><span class="meta">' + esc(kbGenAllMsg) + '</span></div>' : ''}
    ${groups || '<div class="card kb-empty"><span class="meta">还没有可收录的内容——视频/音频在档案抽屉点「本地转写」，转写完成后自动出现在这里。</span></div>'}
    <div class="meta kb-dir">笔记目录：${esc(d.dir)}（Obsidian 可直接把该目录当 vault 打开；也可点「对接」直推 IMA / Notion）</div>`;
}
// 折叠/展开某个博主组（2026-12-28：默认每组只显示 5 条预览，解决大博主组把其他博主顶到多屏之外的问题）
function kbToggleUp(gi) {
  const d = kbNotesData; if (!d) return;
  const byUp = new Map();
  for (const it of d.docs) { const k2 = it.up || '未知作者'; if (!byUp.has(k2)) byUp.set(k2, []); }
  const ups = [...byUp.keys()];
  const up = ups[gi]; if (up === undefined) return;
  if (kbNotesOpenUps.has(up)) kbNotesOpenUps.delete(up); else kbNotesOpenUps.add(up);
  const y = window.scrollY;
  renderKnowledge();
  const head = document.getElementById('kb-up-' + gi);
  if (head) head.scrollIntoView({ block: 'start' });
  else window.scrollTo(0, y);
}
// 博主导航跳转：确保目标组展开并滚到组头（注意：innerHTML 重挂后同步 scrollIntoView 即有效，实测可行；勿用 behavior:'smooth'——重挂节点上平滑滚动不生效）
function kbJumpUp(gi) {
  const d = kbNotesData; if (!d) return;
  const byUp = new Map();
  for (const it of d.docs) { const k2 = it.up || '未知作者'; if (!byUp.has(k2)) byUp.set(k2, []); }
  const up = [...byUp.keys()][gi]; if (up === undefined) return;
  kbNotesOpenUps.add(up);
  renderKnowledge();
  const head = document.getElementById('kb-up-' + gi);
  if (head) head.scrollIntoView({ block: 'start' });
}
function kbNotesExpandToggle() { kbNotesExpandAll = !kbNotesExpandAll; kbNotesOpenUps.clear(); renderKnowledge(); }
function kbSetTab(t) { kbTab = t; if (t === 'notes' && !kbNotesData) kbLoadNotes(); renderKnowledge(); }
async function kbSubmit() {
  if (kbBusy) return;
  kbQ = ($('kbQ') ? $('kbQ').value : kbQ || '').trim();
  if (!kbQ) { toast('先输入问题'); return; }
  kbBusy = true; kbAnswer = null; kbCites = []; renderKnowledge();
  const r = await window.keepsake.kbAsk(kbQ).catch(e => ({ ok: false, reason: String(e) }));
  kbBusy = false;
  if (r && r.ok) { kbAnswer = r.answer; kbCites = r.cites || []; }
  else { kbAnswer = '（未能回答）' + (r && r.reason ? r.reason : '未知错误'); kbCites = []; }
  renderKnowledge();
}
function kbOpenCite(i) {
  const c = kbCites[i]; if (!c) return;
  // 文稿路径 → 反查档案条目（转写稿去扩展名对媒体；article 目录精确匹配），进档案抽屉核对原文
  const items = (typeof libData !== 'undefined' && libData && libData.items) || [];
  const base = c.path.replace(/\.[^.\\/]+$/, '');
  const it = items.find(x => x.f.path === c.path) || items.find(x => x.f.path === base) || null;
  if (it) { openFileDrawer(it.g.key, it.f.path); return; }
  toast('未找到对应档案条目：' + c.path);
}
async function kbLoadNotes() {
  const r = await window.keepsake.kbNotes().catch(e => null);
  if (r && r.ok) kbNotesData = r;
  if (kbTab === 'notes') renderKnowledge();
}
// 推送结果 → toast 附加文案（未启用任何渠道/全部跳过时为空串）
function kbPushText(push) {
  if (!push) return '';
  if (push.ok) {
    if (!(push.pushed > 0)) return '';
    const names = [];
    if (push.ima && push.ima.ok && !push.ima.skipped) names.push('IMA');
    if (push.notion && push.notion.ok && !push.notion.skipped) names.push('Notion');
    return ' · 已同步到 ' + (names.join(' / ') || '云端');
  }
  return ' · 云同步失败：' + (push.reason || '未知错误');
}
async function kbGenNote(p) {
  if (kbNotesBusy) return;
  kbNotesBusy = true; renderKnowledge();
  const r = await window.keepsake.kbNoteRun(p).catch(e => ({ ok: false, reason: String(e) }));
  kbNotesBusy = false;
  toast(r && r.ok ? ('笔记已生成：' + r.file + kbPushText(r.push)) : '生成失败：' + ((r && r.reason) || '未知错误'), r && r.push && !r.push.ok ? { kind: 'err' } : undefined);
  kbNotesData = null; kbLoadNotes();
}
async function kbGenAll() {
  if (kbNotesBusy) return;
  kbNotesBusy = true; kbGenAllMsg = ''; renderKnowledge();
  const r = await window.keepsake.kbNotesGenerateAll().catch(e => null);
  kbNotesBusy = false;
  kbGenAllMsg = r && r.ok ? ('整理完成：生成 ' + r.done + ' 篇，跳过 ' + r.skipped + ' 篇（已有或无文稿），失败 ' + r.failed + ' 篇' + (r.pushDone ? '；已同步 ' + r.pushDone + ' 篇' : '') + (r.pushFailed ? '（云同步失败 ' + r.pushFailed + ' 篇）' : '')) : '整理失败：' + ((r && r.reason) || '未知错误');
  kbNotesData = null; kbLoadNotes();
}
function kbOpenDir() { if (kbNotesData && kbNotesData.dir) openPath(kbNotesData.dir); }

// ===== V07.1 知识库对接（Obsidian 目录直连 / IMA / Notion / 导出 zip） =====
let kbSyncData = null;
async function openKbSync() {
  const r = await window.keepsake.kbSyncGet().catch(e => ({ ok: false, reason: String(e) }));
  if (!r || !r.ok) { toast('读取对接配置失败：' + ((r && r.reason) || '未知错误'), { kind: 'err' }); return; }
  kbSyncData = r;
  renderKbSyncModal();
}
function kbSyncMsg(txt, kind) {
  const el = document.getElementById('kbSyncMsg');
  if (el) { el.textContent = txt || ''; el.style.color = kind === 'err' ? 'var(--sem-err)' : kind === 'ok' ? 'var(--sem-ok)' : 'var(--txt2)'; }
}
function renderKbSyncModal() {
  const d = kbSyncData || {};
  const ima = d.ima || {}, no = d.notion || {};
  const inp = (id, val, ph, type) => `<input id="${id}" type="${type || 'text'}" value="${escHtmlAttr(val || '')}" placeholder="${escHtmlAttr(ph || '')}" style="width:100%;margin:4px 0;box-sizing:border-box" autocomplete="off">`;
  const body = `
    <div style="font-size:12px;line-height:1.7;color:var(--txt2)">生成的笔记是标准 Markdown（带 YAML 头），可直连下列工具；未启用的渠道不会产生任何网络请求，凭据加密存本机。</div>
    <div class="card" style="margin-top:10px;padding:10px 12px">
      <b>Obsidian / 本地目录</b>
      <div class="meta" style="margin:4px 0">笔记输出目录（指向 Obsidian 仓库即实时可见）：</div>
      ${inp('kbSyncDir', d.dir, d.defaultDir || '')}
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px">
        <button type="button" class="ks-btn sm" onclick="kbSyncPickDir()">选择目录…</button>
        <button type="button" class="ks-btn sm" onclick="kbSyncResetDir()">恢复默认</button>
      </div>
    </div>
    <div class="card" style="margin-top:8px;padding:10px 12px">
      <label style="display:flex;align-items:center;gap:6px"><input id="kbSyncImaEn" type="checkbox" ${ima.enable ? 'checked' : ''}><b>IMA 知识库（腾讯 ima 开放平台）</b></label>
      <div class="meta" style="margin:4px 0">Client ID / API Key 在 ima.qq.com/agent-interface 申请；知识库 ID 可点「测试连接 / 读取知识库」后从列表填入。</div>
      ${inp('kbSyncImaCid', ima.clientId, 'Client ID')}
      ${inp('kbSyncImaKey', '', ima.hasKey ? 'API Key 已保存（留空不改）' : 'API Key', 'password')}
      ${inp('kbSyncImaKb', ima.kbId, '知识库 ID（knowledge_base_id）')}
      <select id="kbSyncImaKbList" style="display:none;width:100%;margin:4px 0"></select>
      <button type="button" class="ks-btn sm" id="kbSyncImaKbFill" style="display:none;margin-bottom:4px" onclick="kbSyncFillImaKb()">把所选知识库填入上面的 ID</button>
      ${inp('kbSyncImaFolder', ima.folderId, '文件夹 ID（可选，留空=知识库根目录）')}
      <div style="margin-top:4px"><button type="button" class="ks-btn sm" onclick="kbSyncTest('ima')">测试连接 / 读取知识库</button></div>
    </div>
    <div class="card" style="margin-top:8px;padding:10px 12px">
      <label style="display:flex;align-items:center;gap:6px"><input id="kbSyncNoEn" type="checkbox" ${no.enable ? 'checked' : ''}><b>Notion（Integration API）</b></label>
      <div class="meta" style="margin:4px 0">在 notion.so/my-integrations 建 Internal Integration 拿 Token，并把目标父页面「Share to」该 Integration；父页面可粘贴页面链接或 32 位 ID。</div>
      ${inp('kbSyncNoToken', '', no.hasToken ? 'Token 已保存（留空不改）' : 'Integration Token（secret_… 或 ntn_…）', 'password')}
      ${inp('kbSyncNoParent', no.parentId, '父页面链接或 ID')}
      <div style="margin-top:4px"><button type="button" class="ks-btn sm" onclick="kbSyncTest('notion')">测试连接</button></div>
    </div>
    <div id="kbSyncMsg" class="meta" style="min-height:18px;margin:8px 0 0"></div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px">
      <button type="button" class="ks-btn pri" onclick="kbSyncSave()">保存配置</button>
      <button type="button" class="ks-btn sm" onclick="kbSyncPushAll()">立即推送全部笔记</button>
      <button type="button" class="ks-btn sm" onclick="kbSyncZip()">导出 zip（手动导入其它工具）</button>
    </div>`;
  openModal('知识库对接', body);
}
function kbSyncCollect() {
  const v = id => (document.getElementById(id) ? document.getElementById(id).value.trim() : '');
  const chk = id => !!(document.getElementById(id) && document.getElementById(id).checked);
  const cfg = {
    dir: v('kbSyncDir'),
    ima: { enable: chk('kbSyncImaEn'), clientId: v('kbSyncImaCid'), kbId: v('kbSyncImaKb'), folderId: v('kbSyncImaFolder') },
    notion: { enable: chk('kbSyncNoEn'), parentId: v('kbSyncNoParent') },
  };
  const ik = v('kbSyncImaKey'); if (ik) cfg.ima.apiKey = ik;
  const nt = v('kbSyncNoToken'); if (nt) cfg.notion.token = nt;
  return cfg;
}
async function kbSyncPickDir() {
  const r = await window.keepsake.kbSyncPickDir().catch(e => ({ ok: false, reason: String(e) }));
  if (!r || !r.ok) { if (r && r.canceled) return; toast('选择目录失败：' + ((r && r.reason) || '未知错误'), { kind: 'err' }); return; }
  const el = document.getElementById('kbSyncDir'); if (el) el.value = r.dir;
  kbSyncMsg('已选择目录，点「保存配置」生效：' + r.dir, 'ok');
}
function kbSyncResetDir() { const el = document.getElementById('kbSyncDir'); if (el) el.value = ''; kbSyncMsg('已清空目录（恢复默认目录，点保存生效）', 'ok'); }
async function kbSyncSave(silent) {
  const cfg = kbSyncCollect();
  const r = await window.keepsake.kbSyncSet(cfg).catch(e => ({ ok: false, reason: String(e) }));
  if (!r || !r.ok) { if (!silent) kbSyncMsg('保存失败：' + ((r && r.reason) || '未知错误'), 'err'); if (!silent) toast('保存失败：' + ((r && r.reason) || '未知错误'), { kind: 'err' }); return false; }
  kbSyncData = r;
  if (!silent) {
    kbSyncMsg('已保存 ✓' + (r.dir ? ' 目录：' + r.dir : ''), 'ok');
    toast('对接配置已保存 ✓');
    kbNotesData = null; if (kbTab === 'notes') kbLoadNotes();
    renderKbSyncModal();
    const el = document.getElementById('kbSyncMsg'); if (el) { el.textContent = '已保存 ✓ 目录：' + (r.dir || ''); el.style.color = 'var(--sem-ok)'; }
  }
  return true;
}
async function kbSyncTest(channel) {
  kbSyncMsg('先保存配置再测试…');
  const saved = await kbSyncSave(true);
  if (!saved) { kbSyncMsg('保存配置失败，未测试', 'err'); return; }
  kbSyncMsg('正在连接…');
  const r = await window.keepsake.kbSyncTest(channel).catch(e => ({ ok: false, reason: String(e) }));
  if (channel === 'ima') {
    const sel = document.getElementById('kbSyncImaKbList'), fill = document.getElementById('kbSyncImaKbFill');
    if (r && r.ok) {
      const kbs = r.kbs || [];
      if (sel) {
        sel.innerHTML = kbs.map(k => `<option value="${escAttr(k.id)}">${esc(k.name || k.id)}（${esc(k.id)}）</option>`).join('');
        sel.style.display = kbs.length ? '' : 'none';
      }
      if (fill) fill.style.display = kbs.length ? '' : 'none';
      const kbEl = document.getElementById('kbSyncImaKb');
      if (kbs.length === 1 && kbEl && !kbEl.value.trim()) kbEl.value = kbs[0].id;
      kbSyncMsg(kbs.length ? ('连接成功 ✓ 可添加的知识库 ' + kbs.length + ' 个，选一个点「填入」' + (kbs.length === 1 ? '（已自动填入）' : '')) : '连接成功 ✓ 但没有可添加的知识库，请先在 IMA 里创建/开启权限', 'ok');
    } else { kbSyncMsg('连接失败：' + ((r && r.reason) || '未知错误'), 'err'); }
  } else {
    kbSyncMsg(r && r.ok ? ('连接成功 ✓ ' + (r.name || 'Token 有效') + '；父页面可访问') : ('连接失败：' + ((r && r.reason) || '未知错误')), r && r.ok ? 'ok' : 'err');
  }
}
function kbSyncFillImaKb() {
  const sel = document.getElementById('kbSyncImaKbList'), el = document.getElementById('kbSyncImaKb');
  if (sel && el && sel.value) { el.value = sel.value; kbSyncMsg('已填入知识库 ID，记得点「保存配置」', 'ok'); }
}
async function kbSyncPushAll() {
  kbSyncMsg('正在推送全部笔记…');
  const r = await window.keepsake.kbSyncPush().catch(e => ({ ok: false, reason: String(e) }));
  if (!r) { kbSyncMsg('推送失败：无响应', 'err'); return; }
  const head = '推送完成：共 ' + (r.total || 0) + ' 篇，推送 ' + (r.pushed || 0) + ' 篇，跳过 ' + (r.skipped || 0) + ' 篇（无变化），失败 ' + (r.failed || 0) + ' 篇';
  const fails = (r.results || []).slice(0, 3).map(x => x.reason).filter(Boolean);
  kbSyncMsg(head + (fails.length ? '；' + fails[0] : (r.ok ? '' : '；' + (r.reason || ''))), r.ok ? 'ok' : 'err');
  toast(head, { kind: r.ok ? 'ok' : 'err' });
}
async function kbSyncZip() {
  const r = await window.keepsake.kbSyncExportZip().catch(e => ({ ok: false, reason: String(e) }));
  if (!r || !r.ok) { if (r && r.canceled) return; kbSyncMsg('导出失败：' + ((r && r.reason) || '未知错误'), 'err'); return; }
  kbSyncMsg('已导出 ' + r.count + ' 篇 → ' + r.file, 'ok');
  toast('已导出 zip：' + r.file, { kind: 'ok' });
}

// ===== 六视图改版（2026-12-06）：守护台 + 转写文稿渲染（数据全部来自现有全局量与 libraryScan 字段，零新 IPC） =====
function dashFmtN(n) { return String(n || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function dashAgo(ts) {
  const d = Date.now() - ts;
  if (d < 6e4) return '刚刚';
  if (d < 36e5) return Math.floor(d / 6e4) + ' 分钟前';
  if (d < 864e5) return Math.floor(d / 36e5) + ' 小时前';
  return Math.floor(d / 864e5) + ' 天前';
}
function dismissBlocking() { try { localStorage.setItem('ks-blocking-dismissed', window._blockingKey || new Date().toDateString()); } catch (e) {} const bc = $('dashBlocking'); if (bc) bc.innerHTML = ''; }
// 删帖对照确认：按「订阅+当前删除数」记忆；删除数增长（新删帖）时重新显形
function ackGoneDelete(id, n) {
  try { localStorage.setItem('ks-gone-ack:' + id, String(n)); } catch (e) {}
  try { renderDash(); } catch (e) {}
  try { refreshGuardDot(); } catch (e) {}
}
function renderDash() {
  renderRiskSummary().catch(() => {});   // R4：账号风险摘要随巡检页刷新（本地 IPC，快）
  const subs = Array.isArray(subsItems) ? subsItems : [];
  const groups = (libData && Array.isArray(libData.groups)) ? libData.groups : [];
  const files = [];
  for (const g of groups) for (const f of g.files) files.push({ g, f });
  const now = Date.now();
  const weekAgo = now - 7 * 864e5;
  const weekNew = files.filter(it => (it.f.mtime || 0) > weekAgo).length;
  const totalArc = (libData && libData.totalFiles != null) ? libData.totalFiles : files.length;
  const paused = subs.filter(s => s.paused || s.userPaused);
  const goneSubs = subs.filter(s => (s.sourceDeleted || 0) > 0);
  const totalGone = subs.reduce((a, s) => a + (s.sourceDeleted || 0), 0);
  const tasks = Array.isArray(items) ? items : [];
  const runningN = tasks.filter(t => t.status === 'downloading').length;
  const heldN = tasks.filter(t => t.status === 'held').length;
  const failedTasks = tasks.filter(t => t.status === 'error' && (t.endTs || t.ts || t.doneAt || 0) > weekAgo);
  const failN = failedTasks.length;
  // V09-07：转写队列是独立于下载任务的一条管道（本地转写不占下载队列），
  // 此前巡检页只统计 status==='downloading' 的下载任务，转写进行中在巡检页完全不可见——
  // 用户看不到「正在转写哪个文件、到百分之几、还剩几个」，只能切到转写页看。
  const asrSt = window._asrQueueState || null;
  const asrCur = asrSt && asrSt.current ? asrSt.current : null;
  const asrPendN = asrSt && Array.isArray(asrSt.pending) ? asrSt.pending.length : 0;
  const asrBusy = !!asrCur || asrPendN > 0 || !!(asrSt && asrSt.paused);
  const pipeN = runningN + (asrCur ? 1 : 0);
  const pipeSub = (asrCur || asrPendN)
    ? (asrCur ? '转写 ' + asrCur.pct + '% · ' : '') + '待转 ' + asrPendN + ' · ' + (heldN || failN ? heldN + ' 挂起 · ' + failN + ' 失败' : '无挂起 · 无失败')
    : ((heldN || failN) ? heldN + ' 挂起 · ' + failN + ' 失败' : '无挂起 · 无失败');
  // KPI：4 等分无洞指标带（1:1 preview metric-cell：k/v/sub 三行，点击跳对应视图）
  const kp = $('dashKpis');
  if (kp) {
    const cap = window._dlCapacity;
    const freeTxt = (cap && cap.available && Number.isFinite(cap.freeBytes)) ? esc(_fmtBytes(cap.freeBytes)) : '—';
    const capSub = (cap && cap.available && Number.isFinite(cap.usedBytes)) ? '已用 ' + esc(_fmtBytes(cap.usedBytes)) : '容量查询暂不可用';
    const needN = goneSubs.length + failN;
    const healthy = subs.filter(s => !(s.paused || s.userPaused) && !s.observe && !s.sourceDeleted && !(s.lastError && (!s.lastCheck || (s.lastFailAt || 0) > (s.lastCheck || 0)))).length;
    kp.innerHTML =
      '<button type="button" class="metric-cell" onclick="go(\'library\')"><span class="metric-k">累计归档 / 本周新增</span><span class="metric-v">' + dashFmtN(totalArc) + (weekNew ? ' <span style="font-size:13px;color:var(--sem-ok)">+' + weekNew + '</span>' : '') + '</span><span class="metric-sub">总占用 ' + esc(fmtBytes((libData && libData.totalSize) || 0)) + (weekNew ? '' : ' · 近 7 天无新增') + '</span></button>' +
      '<button type="button" class="metric-cell" onclick="_gotoSettingsCard(\'set-downloads\')"><span class="metric-k">磁盘余量</span><span class="metric-v">' + freeTxt + '</span><span class="metric-sub">' + capSub + '</span></button>' +
      '<button type="button" class="metric-cell" onclick="go(\'subs\')"><span class="metric-k">订阅健康度</span><span class="metric-v">' + dashFmtN(healthy) + ' / ' + dashFmtN(subs.length) + '</span><span class="metric-sub">' + (needN ? '<span style="color:var(--sem-warn)">' + goneSubs.length + ' 删帖 · ' + failN + ' 失败</span>' : (subs.length ? (paused.length ? paused.length + ' 个已暂停' : '全部正常') : '还没有订阅')) + '</span></button>' +
      '<button type="button" class="metric-cell" onclick="go(\'tasks\')"><span class="metric-k">后台管道</span><span class="metric-v">' + (pipeN ? pipeN + ' 运行' : '空闲') + '</span><span class="metric-sub">' + esc(pipeSub) + '</span></button>';
  }
  // 待处置事项（1:1 preview：ks-row 列表——删帖对照 / 登录态修复 / 失败任务重试；空态一行）
  const todo = $('dashTodo');
  const todoTitle = $('dashTodoTitle');
  const todoRows = [];
  for (const s of goneSubs) {
    // 删帖是事实记录不是可修故障：本地文件保留。已对照确认过（同删除数）的订阅不再占待处置行
    let goneAcked = false;
    try { goneAcked = (localStorage.getItem('ks-gone-ack:' + s.id) || '') === String(s.sourceDeleted); } catch (e) {}
    if (goneAcked) continue;
    todoRows.push({
      site: s.url, title: '「' + esc(s.name || s.url || '订阅') + '」检测到 ' + s.sourceDeleted + ' 条源头内容已删除',
      meta: '本地文件保留，完整性见档案清单（未记录不伪造）', gone: '<span class="tag gone">已删 ' + s.sourceDeleted + '</span>', status: '<span class="tag warn">源头异常</span>',
      act: '<button type="button" class="ks-btn" onclick="openGoneCompare(\'' + escAttr(s.id) + '\')">对照</button><button type="button" class="ks-btn" onclick="ackGoneDelete(\'' + escAttr(s.id) + '\',' + Number(s.sourceDeleted) + ')" title="确认已看过对照，收起本条（订阅页徽章转为灰色静音、随时可点开查对照；该订阅再删新内容会重新红色提醒）">知道了</button>'
    });
  }
  for (const s of subs) {
    // R4 观察档：全日冷却自动转/用户未批准——发现新内容暂不入队，待处置区显形批准入口
    if (s.observe) {
      todoRows.push({
        site: s.url, title: '「' + esc(s.name || s.url || '订阅') + '」处于观察档：' + (s.observeFreshCount ? '已发现 ' + s.observeFreshCount + ' 条新内容暂缓入队' : '新内容将暂缓入队') + ((s.paused||s.userPaused) ? '（同时已暂停）' : ''),
        meta: '站点曾反复触发风控冷却；批准执行后新内容恢复自动入库', gone: '<span class="tag warn">观察档</span>', status: '<span class="tag warn">已降级保护</span>',
        act: '<button type="button" class="ks-btn pri" onclick="approveObserve(\'' + escAttr(s.id) + '\')">批准执行</button>'
      });
      continue;
    }
    if (s.paused || s.userPaused) continue;
    if (!(s.lastError && (!s.lastCheck || (s.lastFailAt || 0) > (s.lastCheck || 0)))) continue;
    // 错因分类（2026-12-09 实锤）：引擎缺失（ENOENT/spawn）≠ 登录态失效——旧文案一律
    // 「登录态可能失效」误导用户去折腾 Cookie，真凶却是 mac 引擎没装上
    const _failFriendly = friendlySubFail(s.lastError);
    const _engMiss = /引擎缺失/.test(_failFriendly);
    todoRows.push({
      site: s.url, title: '「' + esc(s.name || s.url || '订阅') + '」' + (_engMiss ? '下载引擎缺失，检查无法进行' : '检查失败，登录态可能失效'),
      meta: esc(String(_failFriendly || '').replace(/\s+/g, ' ').slice(0, 48)), gone: '', status: '<span class="tag err">需关注</span>',
      act: '<button type="button" class="ks-btn pri" onclick="checkSub(\'' + escAttr(s.id) + '\')">重试</button>'
    });
  }
  for (const t of failedTasks.slice(0, 3)) todoRows.push({
    site: t.url || '', title: esc(prettyTaskTitle(t)), meta: esc(String(t.error || t.err || '').replace(/\s+/g, ' ').slice(0, 48)) || '任务失败',
    gone: '', status: '<span class="tag err">失败</span>',
    act: '<button type="button" class="ks-btn" onclick="retryTask(\'' + escAttr(t.id) + '\')">重试</button>'
  });
  // 17 阻断级大卡：登录过期订阅聚合（受影响范围+完整无损说明+重新登录/稍后再说，当日稍后不再弹）
  const bc = $('dashBlocking');
  if (bc) {
    const loginDead = subs.filter(x => !(x.paused || x.userPaused) && x.lastError && (!x.lastCheck || (x.lastFailAt || 0) > (x.lastCheck || 0)) && /登录|过期|扫码|cookie/i.test(String(x.lastError)));
    let dismissed = false;
    try { dismissed = localStorage.getItem('ks-blocking-dismissed') === new Date().toDateString() + ':' + loginDead.map(x => x.id).sort().join(','); } catch (e) {}
    if (loginDead.length && !dismissed) {
      const _loginCards = [...new Set(loginDead.map(x => loginCardForSub(x)))];
      const _loginTarget = _loginCards.length === 1 ? _loginCards[0] : 'rvgroup:站点通行证';
      bc.innerHTML = '<section class="blocking-card" role="alert"><h3>' + loginDead.length + ' 个订阅登录已过期，上次检查失败</h3>' +
        '<p>受影响：' + loginDead.slice(0, 5).map(x => '「' + esc(x.name || x.url || '订阅') + '」').join('、') + (loginDead.length > 5 ? ' 等 ' + loginDead.length + ' 个' : '') +
        '。本地档案完整无损、不会被删除，其余订阅不受影响；重新登录后点「同步」重试，恢复后的检查会按各订阅的回溯窗口补抓（窗口外内容不保证）。</p>' +
        '<div class="bc-acts"><button type="button" class="ks-btn pri" onclick="_gotoSettingsCard(\'' + _loginTarget + '\')">重新登录</button>' +
        '<button type="button" class="ks-btn" onclick="dismissBlocking()">稍后再说</button></div></section>';
      window._blockingKey = new Date().toDateString() + ':' + loginDead.map(x => x.id).sort().join(',');
    } else bc.innerHTML = '';
  }
  if (todoTitle) todoTitle.textContent = '待处置事项' + (todoRows.length ? '（' + todoRows.length + '）' : '');
  if (todo && !todoRows.length && !subs.length && !files.length) {
    todo.innerHTML = '<div class="rv-state"><div class="rv-state__title">还没有订阅，也没有归档</div><div class="rv-state__desc">添加订阅后新内容会自动归档到本地，源头删除也会在这里提醒；也可以先粘贴一条链接单独收。</div><div class="rv-state__actions"><button class="rv-btn rv-btn--primary" onclick="libViewGo(\'subs\')">添加订阅</button><button class="rv-btn" onclick="focusPasteBox()">粘贴链接</button></div></div>';
  } else if (todo) todo.innerHTML = todoRows.length ? todoRows.map(r =>
    '<div class="ks-row">' + dashBadge(r.site) + '<span class="row-title">' + r.title + '</span><span class="row-meta">' + r.meta + '</span><span class="row-gone">' + r.gone + '</span><span class="row-status">' + r.status + '</span><span class="row-actions">' + r.act + '</span></div>'
  ).join('') : '<div class="ks-row" style="height:34px"><span class="row-meta" style="grid-column:2/6">一切正常 · 无待处置事项</span></div>';
  // 引擎条 + 近 7 日趋势 sparkline（1:1 preview banner-strip：左引擎/策略按钮，右 sparkline）
  const eng = $('dashEngineBar');
  if (eng) {
    const engHead = $('dashEngineHead');
    if (!files.length && !subs.length) { eng.style.display = 'none'; eng.innerHTML = ''; if (engHead) engHead.style.display = 'none'; }
    else {
      eng.style.display = ''; if (engHead) engHead.style.display = '';
      const d0 = new Date(); d0.setHours(0, 0, 0, 0);
      const pts = [];
      for (let i = 6; i >= 0; i--) {
        const t0 = d0.getTime() - i * 864e5, t1 = t0 + 864e5;
        pts.push(files.filter(it => (it.f.mtime || 0) >= t0 && (it.f.mtime || 0) < t1).length);
      }
      const mx = Math.max(1, ...pts);
      const poly = pts.map((n, i) => (2 + i * 15.3).toFixed(1) + ',' + (19 - Math.round(n / mx * 15))).join(' ');
      refreshEngineState();
      const engBadge2 = !_engState ? '引擎状态检测中…'
        : _engState.ready ? '引擎就绪：yt-dlp · gallery-dl · ffmpeg'
        : `<span style="color:var(--sem-warn);font-weight:600" role="button" tabindex="0" onclick="_gotoSettingsCard('set-engines')" title="点击去引擎设置">引擎缺失：${esc((_engState.missing || []).join(' / '))}</span>`;
      eng.innerHTML = '<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">' + engBadge2 + '<button type="button" class="ks-btn" onclick="_gotoSettingsCard(\'set-engines\')">引擎与策略</button></div>' +
        '<div style="display:flex;align-items:center;gap:8px;"><span class="set-desc">近 7 日归档趋势</span><svg width="96" height="22" viewBox="0 0 96 22" aria-hidden="true"><polyline fill="none" stroke="var(--accent)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" points="' + poly + '"/></svg></div>';
    }
  }
  // V09-07：转写进行中（巡检页可见）——本地转写走独立队列，不占下载任务管道，
  // 此前巡检页看不到任何转写迹象（用户反馈「转写时在巡检中看不到进程」）。
  // 这里如实展示：正在转写哪个文件、百分比、待转几条、是否已暂停；空闲时不占版面。
  {
    const head = $('dashAsrHead'), box = $('dashAsr');
    if (head && box) {
      if (!asrBusy) { head.style.display = 'none'; box.style.display = 'none'; box.innerHTML = ''; }
      else {
        head.style.display = ''; box.style.display = '';
        const curName = asrCur ? esc(asrCur.name) : '';
        const pct = asrCur && asrCur.pct != null ? asrCur.pct : null;
        const phase = asrCur && asrCur.phase ? esc(asrCur.phase) : '';
        const eta = asrCur && asrCur.etaSec != null ? ' · 预计还需 ' + (asrCur.etaSec >= 90 ? Math.round(asrCur.etaSec / 60) + ' 分钟' : Math.round(asrCur.etaSec) + ' 秒') : '';
        const pendList = (asrSt && Array.isArray(asrSt.pending) ? asrSt.pending : []).slice(0, 3)
          .map(p => '<div class="ks-row"><span class="row-title">' + esc(p.name) + '</span><span class="row-meta">等待转写</span></div>').join('');
        box.innerHTML =
          (asrCur
            ? '<div class="ks-row"><span class="row-title">正在转写：' + curName + '</span>'
              + '<span class="row-meta">' + (pct != null ? pct + '%' : '准备中') + (phase ? ' · ' + phase : '') + eta + '</span>'
              + '<span class="row-status"><span class="tag run">转写中</span></span></div>'
              + (pct != null ? '<div class="task-prog"><i style="width:' + pct + '%"></i></div>' : '')
            : '<div class="ks-row"><span class="row-title">转写队列' + (asrSt && asrSt.paused ? '已暂停' : '空闲') + '</span><span class="row-meta">' + asrPendN + ' 个待转</span></div>')
          + pendList
          + '<div class="ks-row"><span class="row-meta" style="grid-column:2/6">转写在本机进行，不占用下载管道；进度随引擎回报实时刷新。</span></div>';
      }
    }
  }
  // 近期入库成果（1:1 preview：media-row——站点徽章 + 形态图标 + 文稿/删帖角标 + 打开按钮）
  const rc = $('dashRecent');
  if (rc) {
    if (!files.length) rc.innerHTML = '<div class="ks-row" style="height:34px"><span class="row-meta" style="grid-column:2/7">还没有归档内容——添加订阅或粘贴链接后，新内容会出现在这里</span></div>';
    else {
      files.sort((a, b) => (b.f.mtime || 0) - (a.f.mtime || 0));
      // P2：删帖标按文件精确匹配（gone id 命中文件名/来源 URL、文章 status=deleted），
      // 不再按站点整片误报——同站其他作者/未删内容曾全被标「源头已删」
      const gonePaths = new Set();
      for (const s of goneSubs) { try { const fm = matchGoneFiles(s); for (const [gid, ps] of Object.entries(fm)) if (String(gid).length >= 5) for (const fp of ps) gonePaths.add(fp); } catch (e) {} }
      rc.innerHTML = files.slice(0, 8).map(it => {
        const stem = it.f.name.replace(/\.[^.]+$/, '');
        const meta = dashAgo(it.f.mtime || now) + ' · ' + esc(it.f.sizeText || fmtBytes(it.f.size || 0));
        const gone = dashFileGone(it, goneSubs, gonePaths);
        const docTag = it.f.hasText ? '<span class="tag ok">文稿</span>' : '';
        const pill = gone ? '<span class="tag gone">源头已删</span>' : '<span class="tag ok">已归档</span>';
        const kindIco = ico(it.f.kind === 'audio' ? 'headphone' : it.f.kind === 'image' ? 'image' : it.f.kind === 'video' ? 'video' : 'doc', 12);
        const dc = fileCover(it.f);
        return '<div class="ks-row media-row">' + dashBadge(it.g.site) + '<span class="thumb-mini">' + (dc ? '<img loading="lazy" alt="" src="' + localImgUrl(dc) + '" onerror="this.remove()">' : kindIco) + '</span><span class="row-title" title="' + escHtmlAttr(stem) + '">' + esc(stem) + '</span><span class="row-meta">' + meta + '</span><span class="row-gone">' + docTag + '</span><span class="row-status">' + pill + '</span><span class="row-actions"><button type="button" class="ks-btn" onclick="openMediaFile(\'' + escAttr(it.f.path) + '\',\'' + escAttr(it.f.kind) + '\')">打开</button></span></div>';
      }).join('');
    }
  }
}
// 作者识别色头像（参考图：34px 圆 + 首字，六色低饱和轮换）
function authorAvatar(name, size) {
  const n = String(name || '?').trim() || '?';
  let h = 0; for (const c of n) h = (h * 31 + c.codePointAt(0)) % 997;
  const sz = size || 30;
  return '<span class="av a' + (h % 6 + 1) + '" style="width:' + sz + 'px;height:' + sz + 'px;font-size:' + Math.round(sz * 0.42) + 'px" aria-hidden="true">' + esc(n.slice(0, 1)) + '</span>';
}
// 站点徽章（1:1 preview site-badge：单字母 + 品牌色底；未收录站点取站点名首字）
function dashBadge(site) {
  const s = String(site || '').toLowerCase();
  const map = [[/bilibili|b23\.tv/, 'B', 'site-bili'], [/xiaohongshu|xhslink/, '红', 'site-xhs'], [/pixiv/, 'P', 'site-pixiv'], [/youtube|youtu\.be/, 'Y', 'site-yt'], [/zhihu/, '知', 'site-zh'], [/douyin|iesdouyin/, '抖', 'site-dy'], [/weixin|weibo/, '微', 'site-zh'], [/(^|\.)x\.com|twitter/, 'X', 'site-yt']];
  for (const [re, ch, cls] of map) if (re.test(s)) return '<span class="site-badge ' + cls + '">' + ch + '</span>';
  let label = '?';
  try { if (typeof siteLabel === 'function') label = String(siteLabel(s) || s || '?'); } catch (e) {}
  return '<span class="site-badge" style="background:var(--bg-active);color:var(--text-secondary)">' + esc(label.slice(0, 1).toUpperCase() || '?') + '</span>';
}
// 单文件删帖判定（纯函数，供阻断测试抽测）：文章 status=deleted / gone id 命中本地文件
// （gonePaths 由 matchGoneFiles 按订阅归属组+文件名匹配）/ 来源记录 subId 属删帖订阅且
// gone id 出现在来源 URL 或文件名中。id 过短（<5）不做子串匹配，防误报；宁可漏标不可误标。
function dashFileGone(it, goneSubs, gonePaths) {
  const f = (it && it.f) || {};
  if (f.article && f.article.status === 'deleted') return true;
  if (gonePaths && gonePaths.has(f.path)) return true;
  const src = f.src || {};
  if (!src.subId) return false;
  const sub = (goneSubs || []).find(s => s && s.id === src.subId);
  if (!sub) return false;
  const hay = String(src.url || '') + '\n' + String(f.name || '');
  return (sub.gone || []).some(id => { const n = String(id || ''); return n.length >= 5 && hay.includes(n); });
}
function transDuration(f) {
  const d=f?.src?.snap?.dur ?? f?.srcSnap?.dur ?? f?.dur;
  if(d==null||d===''||!Number.isFinite(+d)||+d<0)return '—';
  const s=Math.round(+d);return `${String(Math.floor(s/60)).padStart(2,'0')}:${String(s%60).padStart(2,'0')}`;
}
function transPathKey(p) {
  let s=String(p||'').trim().replace(/\\/g,'/').replace(/\/{2,}/g,'/');
  if(/^[a-z]:\//i.test(s))s=s[0].toUpperCase()+s.slice(1).toLowerCase();
  return s;
}
function transModelLabel(r) {
  const m=r?.asr?.model ?? r?.asr?.asr?.model;
  if(!m)return '—';
  const s=String(m);
  return s.charAt(0).toUpperCase()+s.slice(1);   // 模型名首字母大写（small→Small）
}
function transOutputLabel(r) {
  if(r.state==='error')return '—';
  if(r.state!=='done')return '生成中';
  const srt=r.asr?.srt ?? r.asr?.asr?.srt ?? r.f.srt ?? r.f.srtPath;
  const txt=r.asr?.txt ?? r.asr?.asr?.txt ?? r.f.txt ?? r.f.txtPath;
  if(srt&&txt)return 'SRT + TXT';
  const names=[srt,txt].filter(Boolean).map(p=>String(p).split(/[\\/]/).pop()).filter(Boolean);
  return names.length?names.join(' + '):'文稿已生成';
}
function renderTrans() {
  const el=$('transList');if(!el)return;
  _captureFocus(el);   // 夜审计⑩：转写进度推送全量重建不打回键盘焦点
  const byPath=new Map();
  if(libData?.groups)for(const g of libData.groups)for(const f of (g.files||[]))if(f.hasText){const key=transPathKey(f.path);if(key)byPath.set(key,{g,f,asr:null});}
  for(const [p,s] of Object.entries(asrStates||{})){
    const key=transPathKey(p);if(!key)continue;
    const prev=byPath.get(key);
    byPath.set(key,prev?{...prev,asr:s}:{g:null,f:{name:p.split(/[\\/]/).pop()||p,path:p,kind:'file'},asr:s});
  }
  for(const x of ((window._asrQueueState&&window._asrQueueState.pending)||[])){
    const key=transPathKey(x.mediaPath); if(!key||byPath.has(key))continue;
    byPath.set(key,{g:null,f:{name:x.name||x.mediaPath.split(/[\\/]/).pop()||x.mediaPath,path:x.mediaPath,kind:'file'},asr:{state:'pending'}});
  }
  const rows=[...byPath.values()].map(it=>({...it,state:it.asr?.state||(it.f.hasText?'done':''),mtime:it.f.mtime||0})).sort((a,b)=>b.mtime-a.mtime);
  const cnt=$('transCnt');if(cnt)cnt.textContent=rows.length;
  const summary=$('rvTransSummary');if(summary)summary.textContent=rows.length?`完成 ${rows.filter(r=>r.state==='done').length} · 处理中 ${rows.filter(r=>['preparing','running'].includes(r.state)).length} · 失败 ${rows.filter(r=>r.state==='error').length}`:'—';
  if(!rows.length){el.innerHTML='<div class="rv-state"><div class="rv-state__title">还没有转写文稿</div><div class="rv-state__desc">下载时勾「转写」，或对音视频点「转写」。本地运行，音频不上传。</div><div class="rv-state__actions"><button class="rv-btn rv-btn--primary" onclick="libViewGo(\'manual\')">去档案库生成</button><button class="rv-btn" onclick="checkTransModel()">检查模型</button></div></div>';return;}
  const doneN=rows.filter(r=>r.state==='done').length, runN=rows.filter(r=>['preparing','running'].includes(r.state)).length, errN=rows.filter(r=>r.state==='error').length;
  const kpis=$('transKpis');
  if(kpis)kpis.innerHTML=[['文稿总数',rows.length,'本机全部文稿'],['已完成',doneN,'SRT + TXT 已落盘'],['处理中',runN,'串行队列 · 低优先级'],['失败',errN,'可逐条重试']]
    .map(x=>`<div class="metric-cell" style="cursor:default"><span class="metric-k">${x[0]}</span><span class="metric-v">${x[1]}</span><span class="metric-sub">${x[2]}</span></div>`).join('');
  const running=rows.find(r=>r.state==='running'||r.state==='preparing');
  const prog=$('transProgress');
  const _qs = window._asrQueueState || {};
  const _eta = _qs.current && _qs.current.etaSec != null ? '预计还需约 ' + (_qs.current.etaSec >= 90 ? Math.round(_qs.current.etaSec / 60) + ' 分钟' : _qs.current.etaSec + ' 秒') : '预计时间计算中（进度到 3% 后给出）';
  const _pendN = (_qs.pending || []).length;
  if(prog)prog.innerHTML=running?`<section class="card dash-card"><div class="chead"><span class="tag run">转写中 ${running.asr&&running.asr.pct!=null?running.asr.pct+'%':''}</span><b>${esc(running.f.name.replace(/\.[^.]+$/,''))}</b><span class="meta">${esc(transModelLabel(running))} 模型 · ${_eta}${_pendN ? ' · 待转 ' + _pendN + ' 个' : ''}${_qs.paused ? ' · 队列已暂停（当前条转完即停）' : ''}</span><span class="sp"></span><button type="button" class="btn-ghost" onclick="toggleAsrQueuePause(${_qs.paused ? 'false' : 'true'});setTimeout(renderTrans,300)" title="暂停队列：当前正在转的这一条会转完，后面的待转项停住">${_qs.paused ? '恢复队列' : '暂停队列'}</button>${_pendN ? `<button type="button" class="btn-ghost" onclick="cancelAllAsrPending()" title="取消全部待转项（正在转的无法中断）">取消待转 ${_pendN}</button>` : `<button type="button" class="btn-ghost" disabled title="正在转的这一条无法安全中断，转完自动停">取消</button>`}</div><div class="task-prog" style="max-width:none"><i style="width:${running.asr&&running.asr.pct!=null?running.asr.pct:8}%"></i></div><div class="meta" style="margin-top:8px">准备音频 ✓ → <b>识别转写</b> → 生成 SRT / TXT · 重启后队列自动恢复</div></section>`:'';
  renderTransModels();
  const shown=rows.slice(0,200);
  const tr=r=>{
    const p=r.f.path;
    const pendIdx=((window._asrQueueState&&window._asrQueueState.pending)||[]).findIndex(x=>x.mediaPath===p);
    const state=r.state==='done'?'已完成':r.state==='running'?(r.asr.pct!=null?`转写中 ${r.asr.pct}%`:'转写中'):r.state==='preparing'?'准备中':r.state==='error'?('失败'+(r.asr&&r.asr.reason?'：'+String(r.asr.reason).slice(0,40):'')):pendIdx>=0?('排队第 '+(pendIdx+1)+' 位'):'—';
    const tone=r.state==='done'?'ok':r.state==='error'?'err':['running','preparing'].includes(r.state)?'run':'';
    const action=r.state==='error'?`<button class="btn-ghost" onclick="transcribeFile('${escAttr(p)}')">重试转写</button>`:r.g?`<button class="btn-ghost" onclick="openFileDrawer('${escAttr(r.g.key)}','${escAttr(p)}')">${r.state==='done'?'查看':r.state==='running'?'详情':'文件夹'}</button>`:`<button class="btn-ghost" onclick="openPath('${escAttr(p)}')">定位文件</button>`;
    const author=r.g?`${esc(r.g.uploader||'—')} · ${esc(siteLabel(r.g.site))}`:'—';
    const tc = fileCover(r.f);
    const tThumb = `<span class="trans-thumb a${coverHash(r.g ? r.g.uploader : r.f.name)}">${tc ? `<img loading="lazy" alt="" src="${localImgUrl(tc)}" onerror="this.remove()">` : ico('video', 14)}</span>`;
    return `<tr data-trans-path="${escHtmlAttr(p)}"><td><div style="display:flex;gap:10px;align-items:center">${tThumb}<div style="min-width:0"><div class="rv-titlecell" title="${escHtmlAttr(p)}">${esc(r.f.name.replace(/\.[^.]+$/,''))}</div><div class="meta">${author}</div></div></div></td><td>${esc(transModelLabel(r))}</td><td><span class="tag ${tone||'neutral'}">${esc(state)}</span></td><td class="rv-r rv-num">${transDuration(r.f)}</td><td>${esc(transOutputLabel(r))}</td><td>${action}</td></tr>`;
  };
  el.innerHTML=`<div class="card dash-card trans-table-card"><table class="rv-tbl rv-tbl--trans" aria-label="转写文稿"><thead><tr><th>条目</th><th>模型</th><th>状态</th><th class="rv-r">时长</th><th>输出</th><th>操作</th></tr></thead><tbody>${shown.map(tr).join('')}</tbody></table><div class="meta" style="padding:10px 2px 2px">超过 200 条时只展示最新 200 条并在此注明 · 失败行可直接重试入队${rows.length>200?' · 另有 '+(rows.length-200)+' 条未显示':''}</div></div>`;
}
function renderTransModels() {
  const host=$('transModels'); if(!host)return;
  const r=window._asrData;
  const sw1=$('transAutoSubSw'),sw2=$('transAutoCbzSw');
  if(sw1)sw1.classList.toggle('on',!!($('autoSubtitleChk')&&$('autoSubtitleChk').checked));
  if(sw2)sw2.classList.toggle('on',!!($('autoCbzChk')&&$('autoCbzChk').checked));
  const tm=$('transMirror'); if(tm&&r&&Array.isArray(r.mirrors)){ if(tm.options.length!==r.mirrors.length){tm.innerHTML='';for(const m of r.mirrors){const o=document.createElement('option');o.value=m.id;o.textContent=m.label;tm.appendChild(o);}} if(r.mirror)tm.value=r.mirror; }
  const tk=$('transSrtKeep'), sk=$('srtKeepSel'); if(tk&&sk&&document.activeElement!==tk)tk.value=sk.value;
  if(!r||!Array.isArray(r.models)){host.innerHTML='<div class="meta">模型状态加载中…</div>';return;}
  host.innerHTML=r.models.map(m=>{
    const prog=window._asrProg&&window._asrProg[m.id]!==undefined&&window._asrProg[m.id]<100;
    const isActive=m.downloaded&&r.activeModel===m.id;
    const st=isActive?'<span class="tag ok">使用中</span>':prog?`<span class="tag run">下载中 ${window._asrProg[m.id]}%</span>`:m.downloaded?'<span class="tag neutral">已下载</span>':'<span class="tag neutral">未下载</span>';
    const act=isActive?'<span class="meta">默认模型</span> <button type="button" class="btn-ghost" onclick="delModel(\''+escAttr(m.id)+'\',\''+escAttr(m.label)+'\')">删除</button>'
      :prog?`<button type="button" class="btn-ghost" onclick="cancelDlModel('${escAttr(m.id)}')">取消下载</button>`
      :m.downloaded?`<button type="button" class="btn-ghost" onclick="setActiveModel('${escAttr(m.id)}')">设为默认</button> <button type="button" class="btn-ghost" onclick="delModel('${escAttr(m.id)}','${escAttr(m.label)}')">删除</button>`
      :`<button type="button" class="btn-ghost" onclick="dlModel('${escAttr(m.id)}')">下载</button>`;
    return `<div class="modelrow"><div class="tt"><b>${esc(m.label)}</b>${m.rec?' · 推荐':''} <span class="meta">${esc(m.size||'')}</span>${prog?`<div class="task-prog"><i style="width:${window._asrProg[m.id]}%"></i></div>`:''}</div>${st}${act}</div>`;
  }).join('');
}
async function switchTransMirror(id) {
  const r = await saveCall(() => window.keepsake.asrSetMirror(id));
  if (!r || r.ok === false) { toast((r && r.reason) || '模型下载源切换失败'); renderTransModels(); return; }
  if (window._asrData) window._asrData.mirror = r.mirror;
  const sel = $('asrMirror'); if (sel) sel.value = r.mirror;
  toast('已切换模型下载源');
}
function toggleTransAuto(kind) {
  const chk=$(kind==='sub'?'autoSubtitleChk':'autoCbzChk');
  if(!chk){checkTransModel();return;}
  chk.checked=!chk.checked;
  if(kind==='sub')saveAutoSubtitle(chk.checked);else saveAutoCbz(chk.checked);
  renderTransModels();
}
function checkTransModel(){switchPage('guardian');switchSet('set-asr');loadAsr();const c=$('set-asr');if(c)c.scrollIntoView({block:'center',behavior:'smooth'});}

// ===== U6 外观：主题 + 强调色 + 订阅布局（即时生效；持久化走 settings:setUi）=====
let currentUi = { theme: 'auto', accent: 'brand' };
let _queueConcurrency = null;
let _backfillParallel = null;
const _sysThemeDark = window.matchMedia('(prefers-color-scheme: dark)');
const UI_THEME_NAME = { light: '浅色', dark: '深色', auto: '跟随系统' };
const UI_ACCENT_NAME = { brand: '品牌蓝', purple: '紫', green: '绿' };
const UI_LAYOUT_NAME = { grid: '经典卡片（默认）' };   // 风格只保留默认；X/Y 已于 2026-11-21 移除
function resolvedTheme(t) { return t === 'auto' ? (_sysThemeDark.matches ? 'dark' : 'light') : (t === 'dark' ? 'dark' : 'light'); }

// ===== U6.4 整站外观层 =====
// 只往 .main 首尾各插入一个容器，不动任何既有 DOM 节点；统计值来自现有计数与 subsItems，不造假。
// grid 风格下两层都不显示，视觉与旧版完全一致。
function skinStats() {
  let items = [];
  try { items = Array.isArray(subsItems) ? subsItems : []; } catch (e) { items = []; }
  const txt = id => { const n = $(id); return n ? (n.textContent || '0').trim() : '0'; };
  return {
    subs: items.length,
    fail: items.filter(s => s.lastError && (!s.lastCheck || (s.lastFailAt || 0) > (s.lastCheck || 0)) && !s.paused && !s.userPaused).length,
    paused: items.filter(s => s.paused).length,
    cooling: items.filter(s => s._observability && s._observability.cooldownUntil > Date.now()).length,
    queue: txt('q-cnt'), done: txt('d-cnt'), lib: txt('l-fileAll')
  };
}
function mountSkinLayer() {
  const main = document.querySelector('.main'); if (!main) return;
  if (!$('skinBar')) {
    const bar = document.createElement('div'); bar.id = 'skinBar'; bar.className = 'skin-bar';
    main.insertBefore(bar, main.firstChild);
  }
  if (!$('skinDrawer')) {
    const d = document.createElement('div'); d.id = 'skinDrawer'; d.className = 'skin-drawer';
    main.appendChild(d);
  }
  renderSkinBar();
}
function renderSkinBar() {
  // 2026-11-21：风格锁定默认，skin-bar 容器恒不显示；顶部状态/KPI 由期2 顶栏承担。
  // skin-drawer 底部队列条仍复用本函数刷新，故保留 st 与 drawer 刷新。
  const st = skinStats();
  const dr = $('skinDrawer');
  if (dr) dr.innerHTML = `<span>▸</span><b>任务队列 ${st.queue}</b><span>· 已完成 ${st.done}</span><span class="skin-go" onclick="switchPage('tasks')">查看队列 →</span>`;
}
// ===== UI 期2（11-21）：真实顶栏 + KPI 卡组（数据全部来自现有全局量/计数，不造假） =====
// 复用 mountSkinLayer 的动态注入模式：只往 .main 顶部加容器，不动任何既有 DOM id。
const P2_META = {
  dash:     null,   // 2026-12-06 第三刀：守护台页头组件级重建（页内 dash-head 带按钮），顶栏页头隐藏
  tasks:    { t:'任务队列', c:'贴入链接自动识别并加入下载队列', act:'＋ 加入队列', fn:'p2FocusUrls()', pri:true },
  lib:      { t:'媒体库', c:'只读本地索引 · 任何情况下都不会自动删除你的文件', act:'↻ 重新扫描', fn:'loadLibrary(true)' },
  trans:    null,
  strategy: null,
  settings: null
};
function p2FocusUrls() { const el = $('tbUrl'); if (el) { el.focus(); el.scrollIntoView({block:'center',behavior:'smooth'}); } }
// 顶栏与 KPI 图标（内联 SVG，沿用 Phosphor 线性风格）
const P2_ICO = {
  down:'<svg viewBox="0 0 256 256" fill="currentColor"><path d="M208,160v40a8,8,0,0,1-8,8H56a8,8,0,0,1-8-8V160a8,8,0,0,1,16,0v32H192V160a8,8,0,0,1,16,0ZM120,168a8,8,0,0,0,11.32,0l40-40a8,8,0,0,0-11.32-11.32L136,140.69V32a8,8,0,0,0-16,0v108.69L96.34,116.34A8,8,0,0,0,85,127.66Z"/></svg>',
  queue:'<svg viewBox="0 0 256 256" fill="currentColor"><path d="M32,64a8,8,0,0,1,8-8H216a8,8,0,0,1,0,16H40A8,8,0,0,1,32,64Zm0,64a8,8,0,0,1,8-8H216a8,8,0,0,1,0,16H40A8,8,0,0,1,32,128Zm0,64a8,8,0,0,1,8-8H216a8,8,0,0,1,0,16H40A8,8,0,0,1,32,192Z"/></svg>',
  check:'<svg viewBox="0 0 256 256" fill="currentColor"><path d="M173.66,98.34a8,8,0,0,1,0,11.32l-56,56a8,8,0,0,1-11.32,0l-24-24a8,8,0,0,1,11.32-11.32L112,148.69l50.34-50.35A8,8,0,0,1,173.66,98.34ZM224,128a96,96,0,1,1-96-96A96,96,0,0,1,224,128Zm-16,0a80,80,0,1,0-80,80A80,80,0,0,0,208,128Z"/></svg>',
  warn:'<svg viewBox="0 0 256 256" fill="currentColor"><path d="M236.8,188.09,149.35,36.22h0a24.76,24.76,0,0,0-42.7,0L19.2,188.09a23.51,23.51,0,0,0,0,23.72A24.35,24.35,0,0,0,40.55,224h174.9a24.35,24.35,0,0,0,21.33-12.19A23.51,23.51,0,0,0,236.8,188.09ZM120,144V104a8,8,0,0,1,16,0v40a8,8,0,0,1-16,0Zm20,36a12,12,0,1,1-12-12A12,12,0,0,1,140,180Z"/></svg>',
  link:'<svg viewBox="0 0 256 256" fill="currentColor"><path d="M240,88.23a54.43,54.43,0,0,1-16,37L189.25,160a54.27,54.27,0,0,1-38.63,16h-.05A54.63,54.63,0,0,1,96,119.84a8,8,0,0,1,16,.45A38.62,38.62,0,0,0,150.58,160h0a38.39,38.39,0,0,0,27.31-11.31l34.75-34.75a38.63,38.63,0,0,0-54.63-54.63l-11,11A8,8,0,0,1,135.7,59l11-11A54.65,54.65,0,0,1,224,48,54.86,54.86,0,0,1,240,88.23ZM109,185.66l-11,11A38.41,38.41,0,0,1,70.6,208h0a38.63,38.63,0,0,1-27.29-65.94L78,107.31A38.63,38.63,0,0,1,144,135.71a8,8,0,0,0,16,.45A54.86,54.86,0,0,0,144,96a54.65,54.65,0,0,0-77.27,0L32,130.75A54.62,54.62,0,0,0,70.56,224h0a54.28,54.28,0,0,0,38.64-16l11-11A8,8,0,0,0,109,185.66Z"/></svg>',
  folder:'<svg viewBox="0 0 256 256" fill="currentColor"><path d="M216,72H131.31L104,44.69A15.86,15.86,0,0,0,92.69,40H40A16,16,0,0,0,24,56V200.62A15.4,15.4,0,0,0,39.38,216H216.89A15.13,15.13,0,0,0,232,200.89V88A16,16,0,0,0,216,72ZM40,56H92.69l16,16H40ZM216,200H40V88H216Z"/></svg>',
  image:'<svg viewBox="0 0 256 256" fill="currentColor"><path d="M224,56H32A16,16,0,0,0,16,72V184a16,16,0,0,0,16,16H224a16,16,0,0,0,16-16V72A16,16,0,0,0,224,56Zm0,128H32V72H224ZM80,116a12,12,0,1,1,12-12A12,12,0,0,1,80,116Zm101.66,25.66a8,8,0,0,1-11.32,0l-28-28a8,8,0,0,0-11.32,0L96,149.66l-12-12a8,8,0,0,0-11.32,11.32l16,16a8,8,0,0,0,11.32,0l36-36,22.34,22.34a8,8,0,0,0,11.32,0l28-28a8,8,0,0,0,0-11.32Z"/></svg>',
  video:'<svg viewBox="0 0 256 256" fill="currentColor"><path d="M224,48H32A16,16,0,0,0,16,64V192a16,16,0,0,0,16,16H224a16,16,0,0,0,16-16V64A16,16,0,0,0,224,48Zm0,144H32V64H224ZM112,88v80a8,8,0,0,0,12.24,6.78l64-40a8,8,0,0,0,0-13.56l-64-40A8,8,0,0,0,112,88Zm16,36.43v27.14L135.09,136Z"/></svg>',
  subs:'<svg viewBox="0 0 256 256" fill="currentColor"><path d="M224,48H32A16,16,0,0,0,16,64V192a16,16,0,0,0,16,16H224a16,16,0,0,0,16-16V64A16,16,0,0,0,224,48Zm0,144H32V64H224ZM72,124h56v16H72Zm0,32h96v16H72Zm112-32h8v16h-8Z"/></svg>'
};
function mountP2Layer() {
  const main = document.querySelector('.main'); if (!main) return;
  document.documentElement.classList.add('kv2-on');   // 隐藏旧伪元素标题
  if (!$('p2Top')) {
    const h = document.createElement('div'); h.id = 'p2Top'; h.className = 'topbar';
    main.insertBefore(h, main.firstChild);
  }
  if (!$('kpiHost')) {
    const k = document.createElement('div'); k.id = 'kpiHost';
    main.insertBefore(k, $('p2Top').nextSibling);
  }
  // 粘贴栏在任务页最上方：队列策略条（kpiHost）挪进任务页、排在粘贴栏+三按钮+横幅之后
  const _tp = $('page-tasks'), _kh = $('kpiHost');
  if (_tp && _kh && _kh.parentNode !== _tp) _tp.insertBefore(_kh, $('p2TaskBarHost'));
  // 2026-12-06 主人拍板：任务选项（带字幕/仅音频/转写）放粘贴框正下方——静态容器，kpiHost 15s 重建不销毁节点
  if (!$('optsHost')) {
    const o = document.createElement('div'); o.id = 'optsHost';
    main.insertBefore(o, $('kpiHost').nextSibling);
  }
  renderP2();
}
function p2Kpi(icon, label, val, unit, foot, cls) {
  return `<div class="kc ${cls || ''}"><div class="k">${P2_ICO[icon] || ''}${label}</div>` +
    `<div class="v">${val}<em>${unit || ''}</em></div><div class="foot">${foot || ''}</div></div>`;
}
// 引擎健康态缓存（借鉴 Motrix 引擎徽章，clean-room）：真实磁盘探测由主进程完成，
// 渲染层只缓存结果；每次 KPI 重建（15s 节奏）异步刷新一次
let _engState = null, _engStateAt = 0, _engStateInflight = false;
async function refreshEngineState() {
  if (_engStateInflight || Date.now() - _engStateAt < 10000) return;   // 渲染热路径合并：队列推送每帧不得打一次 IPC
  _engStateInflight = true; _engStateAt = Date.now();
  try {
    const r = await window.keepsake.engineState();
    if (r && JSON.stringify(r) !== JSON.stringify(_engState)) {
      _engState = r;
      // 状态真变才重渲染（旧实现只更新缓存，靠 15s 周期才显形）
      try { renderP2(); } catch (e) {}
      try { if (typeof renderDash === 'function') renderDash(); } catch (e) {}
    }
  } catch (e) { /* 探测失败保持未知态，绝不默认就绪 */ }
  finally { _engStateInflight = false; }
}
function renderP2() {
  const top = $('p2Top'); if (!top) return;
  const page = (document.querySelector('.page.on') && document.querySelector('.page.on').id.replace('page-','')) || 'tasks';
  // UI v4 §4：顶栏按页/视图切换——订阅主页顶层显示粘贴识别框；手动/仅文件名/下钻/搜索态显示搜索框（§6）
  const tbP = $('tbPasteWrap'), tbS = $('tbSearchWrap');
  if (tbP && tbS) {
    // 参考图复刻：粘贴框 + 搜索框常驻双框（档案页搜索框切文件名/文稿全文口径）
    tbP.style.display = ''; tbS.style.display = '';
    const kw = $('libKw');
    if (kw) kw.placeholder = (page === 'lib' && typeof libView !== 'undefined' && libView !== 'subs') ? '搜索文件 / 作者 / 全文' : '搜索作者或作品';
  }
  const hidden = !P2_META[page] || ['tasks','lib','dash'].includes(page);
  const m = P2_META[page] || {};
  top.style.display = hidden ? 'none' : '';
  const topHTML = hidden ? '' : `<div><div class="tb-t">${m.t}</div><div class="tb-c">${m.c}</div></div><div class="tb-sp"></div>` + (m.act ? `<div class="tb-act ${m.pri ? 'pri' : ''}" onclick="${m.fn}">${m.act}</div>` : '');
  // 15s 定时器会反复调本函数：内容没变就不重建 DOM，避免吞掉用户正在点的按钮/hover
  if (top.dataset.p2html !== topHTML) {
    top.innerHTML = topHTML; top.dataset.p2html = topHTML;
  }
  if (page === 'tasks') bindUrlsProbe();
  const host = $('kpiHost'); if (!host) return;
  const num = id => { const n = $(id); return n ? parseInt((n.textContent||'0').replace(/[^\d-]/g,''),10) || 0 : 0; };
  let html = '';
  if (page === 'tasks') {
    let act = [], done = [], fail = [];
    try { act = items.filter(i => ['queued','downloading','held'].includes(i.status));
          done = items.filter(i => i.status === 'done');
          fail = items.filter(i => ['error','interrupted'].includes(i.status)); } catch (e) {}
    // 1:1 preview：队列策略条（并发/引擎状态 + 失败提示）替换旧 KPI 数字细条
    const failNote = fail.length ? ' · ' + fail.length + ' 项失败待重试' : '';
    // 引擎健康徽章（借鉴 Motrix，clean-room）：真实磁盘探测，不给前端编数据；
    // 就绪=引擎就绪；缺失=点名缺谁 + 引擎卡入口。异步刷新，本轮先渲染缓存值
    refreshEngineState();
    const engTxt = !_engState ? '引擎状态检测中…'
      : _engState.ready ? '引擎就绪' : `<span style="color:var(--sem-warn);font-weight:600" role="button" tabindex="0" onclick="_gotoSettingsCard('set-engines')" title="点击去引擎设置">引擎缺失：${esc((_engState.missing || []).join(' / '))}</span>`;
    // 崩溃恢复横幅只在任务页粘贴栏下方出现一处（renderTaskBanner），此处不再重复
    html = `<div class="card strategy-bar"><b>队列策略</b><span class="meta">最大并发 ${_queueConcurrency == null ? '—' : _queueConcurrency} · 回溯并发 ${_backfillParallel == null ? '—' : _backfillParallel} · ${engTxt}${fail.length ? ' · 失败 ' + fail.length : ''} · ${_gracefulStop ? '已暂停接新' : '未暂停接新'}</span><span class="sp"></span><button type="button" class="btn-ghost" onclick="_gotoSettingsCard('set-conc')">调整并发策略 ›</button></div>` +
      '';   // 任务页不设粘贴框：全局入口在顶栏「粘贴链接下载」，订阅入口在订阅页
  }
  // lib 页不渲染 KPI 卡组：已收藏数/占用已在页内工具行（l-sum），重复信息只添乱（设计图主视图也无 KPI）
  // P2：html diff 守卫——内容未变不重建（15s 定时器/队列推送曾周期重建粘贴框丢焦点选区）；
  // 内容真变时重建并恢复粘贴内容+焦点+选区
  if (host.dataset.kpihtml !== html) { host.innerHTML = html; host.dataset.kpihtml = html; }
  // 媒体库轻量表格化（斑马纹，保留展开逻辑）
  const ll = $('libList'); if (ll) ll.classList.add('listify');
  // 任务页 toolbar：1:1 preview——左侧 seg 三态筛选 + 右侧操作组（重试全部失败 / 全部取消 / 按作者分组 / 清除已完成 / 全选）
  if (page === 'tasks') {
    const pg = $('page-tasks');
    if (pg && !$('p2TaskBar')) {
      const bar = document.createElement('div'); bar.id = 'p2TaskBar'; bar.className = 'toolbar-inline';
      bar.innerHTML = `<div class="seg" id="taskSeg"><button type="button" data-v="all" class="on" onclick="p2TaskView('all',this)">全部</button>` +
        `<button type="button" data-v="active" onclick="p2TaskView('active',this)">进行中</button>` +
        `<button type="button" data-v="done" onclick="p2TaskView('done',this)">已完成 · 失败</button></div>` +
        `<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">` +
        `<button type="button" class="ks-btn" id="rvGracefulBtn" onclick="toggleGracefulStop()" aria-pressed="false" title="不再接新任务，已开始的跑完自然停">⏸ 完成后暂停</button>` +
        `<button type="button" class="ks-btn" id="rvRetryFailedBtn" onclick="retryFailedAll()">重试全部失败</button>` +
        `<button type="button" class="ks-btn" onclick="cancelAllQueued()">全部取消</button>` +
        `<button type="button" class="ks-btn" id="rvTaskGroupBtn" onclick="toggleTaskGrouping()" aria-pressed="false">按作者分组</button>` +
        `<button type="button" class="ks-btn" onclick="showIgnoredList()" title="查看被忽略的链接，可解除">已忽略</button>` +
        `<button type="button" class="ks-btn" onclick="clearFinishedTasks()">清除已完成</button>` +
        `<input type="checkbox" id="rvTaskAll" aria-label="选择当前筛选结果" onchange="toggleAllTasks(this.checked)" style="margin:0 2px 0 8px"><span class="set-desc">全选</span></div>`;
      const anchor = $('rvQueueRows');
      if (anchor) anchor.parentNode.insertBefore(bar, anchor);
      const bulk = $('rvTaskBulk'); if (bulk && anchor) anchor.parentNode.insertBefore(bulk, anchor);   // 已选条在分段行下方
    }
  }
}
// 任务视图切换：同一密集表按状态重排，选择集同步清理
let p2TaskViewMode = 'all';
function p2TaskView(v, chipEl) {
  p2TaskViewMode = v;
  // P3：高亮 .on 必须随筛选移动（旧实现只切 aria-pressed，「全部」的高亮永远不动）
  document.querySelectorAll('#p2TaskBar [data-v]').forEach(c => {
    const on = chipEl ? c === chipEl : c.dataset.v === v;
    c.classList.toggle('on', on);
    c.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  render();
  swapAnim($('rvQueueRows'));   // 主人反馈：筛选切换要有过渡
}
// 外观状态行：只显示主题 + 强调色（界面风格已锁死，下拉框已删）
function updateUiPreview() {
  const line = $('uiStateLine'); if (!line) return;
  const actual = currentUi.theme === 'auto' ? `（当前实际：${resolvedTheme('auto') === 'dark' ? '深色' : '浅色'}）` : '';
  line.textContent = `当前：${UI_THEME_NAME[currentUi.theme]}${actual} · ${UI_ACCENT_NAME[currentUi.accent]}。`;
}
function applyUiAppearance(ui) {
  const u = ui || {};
  const next = {
    theme: ['light', 'dark', 'auto'].includes(u.theme) ? u.theme : 'auto',
    accent: ['brand', 'purple', 'green'].includes(u.accent) ? u.accent : 'brand',
    motionReduce: !!u.motionReduce,
    opacitySolid: !!u.opacitySolid,
    layout: 'grid'   // 锁死默认：老用户 settings.json 里若存了 stream/dash，启动即回退到 grid
  };
  const layoutChanged = currentUi.layout !== next.layout && typeof renderSubs === 'function' && $('subList');
  currentUi = next;
  document.querySelectorAll('[data-theme-seg]').forEach(b => b.classList.toggle('on', b.dataset.themeSeg === currentUi.theme));
  document.documentElement.dataset.theme = resolvedTheme(currentUi.theme);
  document.documentElement.dataset.accent = currentUi.accent;
  if (currentUi.motionReduce) document.documentElement.dataset.motion = 'reduce'; else delete document.documentElement.dataset.motion;
  if (currentUi.opacitySolid) document.documentElement.dataset.opacity = 'solid'; else delete document.documentElement.dataset.opacity;
  document.documentElement.dataset.skin = 'grid';             // 整站骨架固定默认风格
  mountSkinLayer();                                          // 顶部状态条 / 四 KPI + 底部队列条
  try { mountP2Layer(); } catch (e) {}                        // 期2：真实顶栏 + KPI 卡组（只加容器）
  if (layoutChanged) try { renderSubs(); } catch (e) {}   // 切布局时若订阅页已渲染，立即重渲染
  updateUiPreview();
}
_sysThemeDark.addEventListener('change', () => { if (currentUi.theme === 'auto') applyUiAppearance(currentUi); });
async function saveUiAppearance() {
  const t = $('uiThemeSel').value, a = $('uiAccentSel').value;
  const mr = $('uiMotionReduce') ? $('uiMotionReduce').checked : false;
  const os = $('uiOpacitySolid') ? $('uiOpacitySolid').checked : false;
  const r = await saveCall(() => window.keepsake.settingsSetUi({ theme: t, accent: a, motionReduce: mr, opacitySolid: os, layout: 'grid' }));
  if (saveFailed(r)) { applyUiAppearance(r && r.ui); return; }   // 失败回滚外观到落盘真值，不谎报已更新
  applyUiAppearance(r && r.ui);
  toast(`外观已更新：${UI_THEME_NAME[t]} · ${UI_ACCENT_NAME[a]}`);
}
window.keepsake.settingsGet().then(s => applyUiAppearance(s && s.ui)).catch(() => {});   // 启动即套主题，不等进设置页
// 切页或数据更新后刷新整站概览；纯读现有 DOM 计数，不额外发 IPC
const _origSwitchPage = switchPage;
window.switchPage = function (p) { const r = _origSwitchPage(p); try { renderSkinBar(); } catch (e) {} try { renderP2(); } catch (e) {} return r; };
setInterval(() => { try { renderSkinBar(); } catch (e) {} try { renderP2(); } catch (e) {} }, 15000);

// P2 第四批⑥：设置卡统一刷新入口——进设置页与导入后共用同一清单。
// 旧 doImport 只 loadSettings：MCP/bridge 开关、引擎、ASR 镜像、Cookie、
// Pixiv、小红书卡全停在导入前旧值，用户以为导入没生效（或反之）。
function refreshSettingsCards() {
  loadSettings(); loadCookieInfo(); loadPixivState();
  loadAsr().then(initMirrorSelect).catch(() => {});
  loadEngines(); loadXhsState();
  try { initMcpCard(); } catch (e) {}
  try { refreshBridgeCard(); } catch (e) {}
  try { refreshMobileCard(); } catch (e) {}   // V09-01：手机访问卡（开关/绑定/令牌状态回填）
  try { syncQuotaBanner(); } catch (e) {}   // W3 收尾：配额超限横幅（系统/守护页顶部醒目提示）
}
// ===== W3 收尾：配额超限横幅（D-025 409 语义的用户可见面）=====
// 数据源 storage:usage 的 quotaState（over=已用≥配额）；_quotaHeld 运行态不入快照（设计），
// 横幅以现实配额判定为准：超限即提示，腾出自动消失——与队列 wakeHeld 回队条件同口径。
async function syncQuotaBanner() {
  if (!window.keepsake.storageUsage) return;
  const r = await window.keepsake.storageUsage().catch(() => null);
  const over = !!(r && r.ok && r.over);
  for (const pid of ['page-settings', 'page-guardian']) {
    const page = document.getElementById(pid); if (!page) continue;
    let bar = document.getElementById('quotaBanner-' + pid);
    if (!over) { if (bar) bar.remove(); continue; }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'quotaBanner-' + pid;
      bar.className = 'quota-banner';
      bar.setAttribute('role', 'alert');
      bar.innerHTML = '<span class="tag warn">存储配额已超限</span><span class="meta">新任务已暂停（任务保留，不丢弃）——清理下载目录或调大配额后自动继续下载。</span><button type="button" class="ks-btn sm pri" onclick="switchPage(\'guardian\');switchSet(\'set-storage\')">去存储治理</button>';
      page.prepend(bar);
    }
  }
}
// ===== 设置回填守卫（2026-12-16 前端批）=====
// seq：并发 load* 只有最新一轮能回填，旧轮晚到不覆盖新值。
// active/dirty：正在编辑（聚焦）或有未保存改动（dataset.dirty）的文本框跳过回填，
// 刷新不吞用户输入；回填值与现值一致时清 dirty（已保存/已导入同值）。
// 下拉/开关改完即时保存，不标 dirty——保存失败的回滚回填必须能落到它们身上。
const _SECRET_FIELDS = new Set(['aiKey', 'proxyInput']);   // 密钥/含凭据字段不进 dirty 保护：刷新即回真值/清空，不让明文靠 dirty 驻留
let _fillForce = false;   // 回滚轮次：select/checkbox 强制回填（改完即时保存的控件，聚焦守卫曾让回滚落不下来、假状态驻留）
document.addEventListener('input', e => {
  const t = e.target;
  if (!t || !t.matches || !t.closest || !t.closest('#page-settings')) return;
  if (_SECRET_FIELDS.has(t.id)) return;
  const textLike = t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && ['', 'text', 'password', 'number', 'url', 'search'].includes((t.type || '').toLowerCase()));
  if (textLike) t.dataset.dirty = '1';
});
function _fillSkip(el) {
  if (!el) return true;
  if (el.tagName === 'SELECT') return false;   // 下拉改完即时保存，不守卫——回滚必须能落
  if (_SECRET_FIELDS.has(el.id)) return document.activeElement === el && !_fillForce;   // 密钥只留聚焦编辑保护，无 dirty 驻留
  return document.activeElement === el || el.dataset.dirty === '1';
}
function _setVal(id, v) {
  const el = $(id); if (!el) return;
  if (String(el.value) === String(v)) { delete el.dataset.dirty; return; }
  if (_fillSkip(el)) return;
  el.value = v; delete el.dataset.dirty;
}
function _setChk(id, v) { const el = $(id); if (el) el.checked = !!v; }   // 开关改完即时保存：不守卫聚焦，回滚必落
// ===== V07-04 完整性巡检（守护页 set-health 卡）=====
let _ioBusy = false;
async function ioExport(kind) {
  if (_ioBusy) return;
  _ioBusy = true;
  const el = $('ioResult'); if (el) el.textContent = '导出中…（1 万条约数秒）';
  try {
    const r = await window.keepsake.exportRun(kind);
    if (r && r.ok) {
      if (el) el.textContent = '✓ 已导出 ' + r.count + ' 条 → ' + r.path;
      toast('导出完成 ✓（' + r.count + ' 条）');
    } else {
      if (el) el.textContent = (r && r.reason ? '✗ ' + r.reason : '✗ 导出失败');
      toast(r && r.reason ? r.reason : '导出失败');
    }
  } catch (e) { if (el) el.textContent = '✗ 导出异常: ' + e.message; }
  _ioBusy = false;
}
async function ioImport(kind) {
  if (_ioBusy) return;
  _ioBusy = true;
  const el = $('ioResult'); if (el) el.textContent = '导入中…';
  try {
    const r = await window.keepsake.importRun(kind);
    if (r && r.ok) {
      const parts = ['新增订阅 ' + r.added];
      if (r.skippedExisting) parts.push('已存在 ' + r.skippedExisting);
      if (r.skippedUnsupported) parts.push('不支持 ' + r.skippedUnsupported);
      if (r.ambiguous) parts.push('歧义链接 ' + r.ambiguous);
      const line = '✓ 解析 ' + r.total + ' 条：' + parts.join('，');
      if (el) el.textContent = line;
      toast(line);
      try { loadSubs(); } catch (e2) {}   // 订阅有新增 → 刷新订阅视图
    } else {
      if (el) el.textContent = (r && r.reason ? '✗ ' + r.reason : '✗ 导入失败');
      toast(r && r.reason ? r.reason : '导入失败');
    }
  } catch (e) { if (el) el.textContent = '✗ 导入异常: ' + e.message; }
  _ioBusy = false;
}
let _healthData = null, _healthBusy = false, _healthRefreshTimer = null;
function healthRefreshSoon() { clearTimeout(_healthRefreshTimer); _healthRefreshTimer = setTimeout(healthRefresh, 300); }
async function healthRefresh() {
  try {
    const r = await window.keepsake.healthGet();
    if (r && r.ok) { _healthData = r; renderHealthCard(); }
    else if (r && r.reason) { const el = $('healthCounts'); if (el) el.innerHTML = '<div class="empty">' + esc(r.reason) + '</div>'; }
  } catch (e) { /* 卡未挂载/离线等静默 */ }
}
function _healthChip(status) {
  const map = { ok: ['ok', '正常'], corrupt: ['warn', '损坏'], missing: ['warn', '丢失'], ignored: ['', '忽略'], unchecked: ['', '待检'] };
  const m = map[status] || ['', status];
  return '<span class="tag ' + m[0] + '">' + m[1] + '</span>';
}
function renderHealthCard() {
  const d = _healthData; if (!d) return;
  const lastEl = $('healthLastRun');
  if (lastEl) lastEl.textContent = d.state && d.state.lastRunAt ? '上次 ' + new Date(d.state.lastRunAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '未巡检';
  const c = d.counts || {};
  const el = $('healthCounts');
  if (el) el.innerHTML = [
    '<span class="tag ok">正常 ' + (c.ok || 0) + '</span>',
    '<span class="tag warn">损坏 ' + (c.corrupt || 0) + '</span>',
    '<span class="tag warn">丢失 ' + (c.missing || 0) + '</span>',
    '<span class="tag">忽略 ' + (c.ignored || 0) + '</span>',
    '<span class="tag">待检 ' + (c.unchecked || 0) + '</span>',
    '<span class="meta" style="align-self:center">共 ' + (c.total || 0) + ' 个文件</span>'
  ].join('');
  const hint = $('healthHint');
  if (hint) hint.textContent = d.offline ? '库目录当前不可达——显示的是上次巡检结果' : '';
  const issues = Array.isArray(d.issues) ? d.issues : [];
  const box = $('healthIssues');
  if (!box) return;
  if (!issues.length) { box.innerHTML = '<div class="empty">没有发现损坏或丢失的文件</div>'; return; }
  box.innerHTML = issues.map(it => {
    const name = String(it.path || '').split(/[\\/]/).pop();
    const src = it.url
      ? '<button type="button" class="ks-btn sm pri" onclick="healthRedownload(\'' + escAttr(it.path) + '\')">重下</button>'
      : '<span class="meta" title="这条记录没有来源链接，无法自动重下">无来源</span>';
    const ig = '<button type="button" class="ks-btn sm" onclick="healthIgnore(\'' + escAttr(it.path) + '\',' + (it.status === 'ignored' ? 'false' : 'true') + ')">' + (it.status === 'ignored' ? '恢复检查' : '忽略') + '</button>';
    return '<div class="health-issue-row">' + _healthChip(it.status) + '<span class="health-issue-main"><b>' + esc(name) + '</b><span class="meta">' + esc(it.detail || '') + '</span></span>' + src + ig + '</div>';
  }).join('');
}
async function healthRun() {
  if (_healthBusy) return;
  _healthBusy = true;
  const btn = $('healthRunBtn');
  if (btn) { btn.disabled = true; btn.textContent = '巡检中…'; }
  const prog = $('healthProgress');
  if (prog) { prog.style.display = ''; prog.textContent = '准备巡检…'; }
  try {
    const r = await window.keepsake.healthRun({ sampleN: 20 });
    if (prog) prog.style.display = 'none';
    if (r && r.ok && r.counts) toast('巡检完成：损坏 ' + r.counts.corrupt + ' · 丢失 ' + r.counts.missing);
    else if (r && r.offline) toast(r.reason || '库目录不可达，巡检已跳过');
    else if (r && !r.ok) toast('巡检失败：' + (r.reason || '未知错误'));
    await healthRefresh();
  } catch (e) {
    toast('巡检失败：' + e.message);
    if (prog) prog.style.display = 'none';
  } finally {
    _healthBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = '开始巡检'; }
  }
}
async function healthExport() {
  try {
    const r = await window.keepsake.healthExport();
    if (r && r.ok) toast('报告已保存：' + r.file);
    else if (r && r.reason && !r.cancelled) toast('导出失败：' + r.reason);
  } catch (e) { toast('导出失败：' + e.message); }
}
async function healthIgnore(p, on) {
  try {
    const r = await window.keepsake.healthSetIgnore(p, on);
    if (r && r.ok) { toast(on ? '已忽略，今后巡检跳过该文件' : '已恢复检查'); await healthRefresh(); }
    else toast('操作失败：' + ((r && r.reason) || '未知错误'));
  } catch (e) { toast('操作失败：' + e.message); }
}
async function healthRedownload(p) {
  const d = _healthData;
  const it = d && (d.issues || []).find(x => x.path === p);
  if (!it || !it.url) { toast('这条记录没有来源链接，无法自动重下'); return; }
  try {
    await window.keepsake.addTasks([it.url]);
    toast('已加入下载队列：' + (it.title || it.url));
  } catch (e) { toast('重下失败：' + e.message); }
}
// ===== 设置：下载目录 =====
let _loadSettingsSeq = 0;
async function loadSettings(opts) {
  const seq = ++_loadSettingsSeq;
  _fillForce = !!(opts && opts.force);
  const s = await window.keepsake.settingsGet();
  if (seq !== _loadSettingsSeq) return;   // 已有更新一轮在飞，本轮结果作废
  // 复审第三批 P3：secretErrors 渲染层不展示——解密失败字段（跨机迁移/
  // 换用户后密文解不开）此前只进主进程日志，用户只看到密钥「消失」。
  // 设置页顶部横幅点名字段并指路重填（只显示字段名+原因，不含密钥本体）。
  {
    const banner = $('secretErrorsBanner');
    const errs = Array.isArray(s.secretErrors) ? s.secretErrors : [];
    if (banner) {
      banner.hidden = !errs.length;
      banner.innerHTML = errs.length
        ? '<b>⚠ 有 ' + errs.length + ' 项密钥解密失败</b>（可能来自其他机器/用户）：'
          + errs.map(e => esc(e.field || '')).join('、')
          + '。原密文已保留未覆盖——请在下方对应设置里重新填写后保存。'
        : '';
    }
  }
  // P2 degraded 死锁显形：数据文件只读保护（保存被拒）此前无 UI 提示。
  // 横幅点名文件+原因并给处置入口（恢复备份/解除保护后自动重启重新加载）。
  {
    const banner = $('degradedBanner');
    const deg = Array.isArray(s.degradedFiles) ? s.degradedFiles : [];
    if (banner) {
      banner.hidden = !deg.length;
      banner.innerHTML = deg.length
        ? '<b>⚠ 有 ' + deg.length + ' 个数据文件处于只读保护</b>（读取失败，为防覆盖原数据已禁止保存，相关设置/订阅改动暂时存不上）：<br>'
          + deg.map(d => '· ' + esc(d.name || '') + '：' + esc(d.reason || '') + (d.state === 'recovered-pending-restart' ? '（已恢复，重启后生效）' : '')).join('<br>')
          + '<br><button type="button" class="btn-mini" onclick="recoverDegradedUi()">尝试恢复并重启</button>'
          + ' <span class="hint">将优先用备份文件恢复（损坏现场另存 .bad 保留），恢复后自动重启重新加载；主文件已隔离且无可用备份时，确认即接受空值重置（.bad/.bak 现场保留）；主文件仍在但不可读则如实报错、不动原文件。只读保护跨重启保留，未处置前相关改动存不上。</span>'
        : '';
    }
  }
  // P2 第四批⑧：损坏恢复/回退事件横幅——回滚一代/回退空值不再静默
  {
    const banner = $('recoveryBanner');
    const recs = Array.isArray(s.recoveryEvents) ? s.recoveryEvents : [];
    if (banner) {
      banner.hidden = !recs.length;
      const kindZh = { 'recovered-bak': '主文件损坏，已用上一代备份恢复（最近一次改动可能丢失）', 'corrupt-fallback': '主文件损坏且无可用备份，已回退空值', 'stale-bak': '主文件损坏且备份陈旧，已拒绝用旧备份覆盖（见上方只读保护处置）', 'io-error': '读取失败，已进入只读保护（见上方处置）', 'write-fallback-copy': '原子写入失败，已退化为直接覆盖写入', 'restore-write-failed': '备份恢复内容回写主文件失败，已只读保护（见上方处置）' };
      banner.innerHTML = recs.length
        ? '<b>⚠ 本次运行有 ' + recs.length + ' 个数据文件发生损坏恢复/回退</b>，请核对相关设置/订阅是否缺失最近改动：<br>'
          + recs.map(x => '· ' + esc(x.name || '') + '：' + esc(kindZh[x.kind] || x.kind || '') + (x.count > 1 ? '（×' + x.count + '）' : '') + (x.quarantined ? '<br><span class="hint">损坏现场已隔离保留：' + esc(x.quarantined) + '</span>' : '')).join('<br>')
        : '';
    }
  }
  currentUi = s.ui || currentUi; applyUiAppearance(currentUi);
  _setVal('uiThemeSel', currentUi.theme || 'light');
  _setVal('uiAccentSel', currentUi.accent || 'brand');
  _setChk('uiMotionReduce', !!currentUi.motionReduce);
  _setChk('uiOpacitySolid', !!currentUi.opacitySolid);
  _setVal('outDirInput', s.outDir);
  _setVal('proxyInput', s.proxy || '');
  _setVal('updateUrlInput', s.updateUrl || '');
  _setChk('notifyChk', s.notifyDone !== false);
  _setVal('notifyModeSel', s.notifyMode === 'batch' ? 'batch' : 'each');
  {
    const nr = s.notifyRemote || {};
    _setChk('nrEnableChk', !!nr.enable);
    _setVal('nrChannelSel', nr.channel || 'serverchan');
    _setVal('nrWebhookInput', nr.webhookUrl || '');
    $('nrTokenInput').placeholder = nr.hasToken ? '已存 Token（留空不改动，填新值替换）' : (nr.channel === 'pushplus' ? 'PushPlus token（pushplus.plus 申请）' : 'Server酱 SendKey（sct.ftqq.com 申请）');
    if ($('nrTokenClearBtn')) $('nrTokenClearBtn').style.display = nr.hasToken ? '' : 'none';
    if ($('nrWebhookClearBtn')) $('nrWebhookClearBtn').style.display = nr.hasWebhook ? '' : 'none';
    // V07-05：静音时段 + SMTP 邮件回填（密码不回显，只显清除按钮）
    _setVal('nrQuietFrom', nr.quietFrom || '');
    _setVal('nrQuietTo', nr.quietTo || '');
    const nm = nr.mail || {};
    _setVal('nrMailHost', nm.host || '');
    _setVal('nrMailPort', nm.port ? String(nm.port) : '');
    _setChk('nrMailSecure', !!nm.secure);
    _setVal('nrMailUser', nm.user || '');
    _setVal('nrMailFrom', nm.from || '');
    _setVal('nrMailTo', nm.to || '');
    if ($('nrMailPassClearBtn')) $('nrMailPassClearBtn').style.display = nm.hasPass ? '' : 'none';
    const ev = nr.events || {};
    _setChk('nrEvGone', ev.gone !== false);
    _setChk('nrEvSubNew', ev.subNew !== false);
    _setChk('nrEvQueueDone', ev.queueDone !== false);
    _setChk('nrEvSubPaused', ev.subPaused !== false);
    _setChk('nrEvBackupFailed', ev.backupFailed !== false);
    _setChk('nrEvDiskDown', ev.diskDown !== false);
    _setChk('nrEvQuotaFull', ev.quotaFull !== false);
    _setChk('nrEvHealthBad', ev.healthBad !== false);
    nrChannelUi(); nrEnableUi();
  }
  _setChk('autoStartChk', !!s.autoStart);
  _setVal('minFreeInput', s.minFreeMB !== undefined ? s.minFreeMB : 1000); window._minFreeMB = s.minFreeMB !== undefined ? s.minFreeMB : 1000;
  // V07-01 W2：备份与恢复设置回填（目录/保留份数/包含内容）+ 刷新备份列表
  _setVal('bkDirInput', s.backupDir || '');
  _setVal('bkKeepInput', s.backupRetentionCount !== undefined ? s.backupRetentionCount : 5);
  _setChk('bkIncMedia', !!s.backupIncludeMedia);
  _setChk('bkIncAsr', !!s.backupIncludeAsr);
  _setChk('bkIncThumbs', !!s.backupIncludeThumbs);
  try { loadBackupList(); } catch (e) {}
  // V07-02 W3：存储治理回填（配额/用量/保护计数）
  _setVal('stgQuotaInput', s.storageQuotaMB !== undefined ? s.storageQuotaMB : 0);
  // V07-08b：风控设置回填 + 停手状态刷新
  _setVal('rkNightFrom', s.rkNightFrom || '');
  _setVal('rkNightTo', s.rkNightTo || '');
  _setVal('rkHourCap', s.rkHourCap !== undefined ? s.rkHourCap : 0);
  try { loadRiskState(); } catch (e) {}
  if ($('stgProtCount')) $('stgProtCount').textContent = (Array.isArray(s.storageProtected) && s.storageProtected.length) ? ('已保护 ' + s.storageProtected.length + ' 个文件') : '';
  try { loadStorageUsage(); } catch (e) {}
  try { loadRecycle(); } catch (e) {}   // V07-09 回收站摘要与保留期回填
  { const el = $('appUpdateLast'); if (el && s.appUpdateLastCheckAt) el.textContent = '上次检查：' + new Date(s.appUpdateLastCheckAt).toLocaleString('zh-CN', { hour12: false }) + (s.appUpdateLastResult ? ' · ' + s.appUpdateLastResult : ''); }
  _queueConcurrency = Number.isFinite(+s.maxConcurrent) ? +s.maxConcurrent : null;
  _backfillParallel = Math.min(6, Math.max(1, Number(s.backfillParallel) || 3));
  try { renderP2(); } catch (e) {}
  _setVal('maxConcurrentSel', String(Math.min(5, Math.max(1, s.maxConcurrent || 2))));
  _setVal('rateLimitInput', s.rateLimitMB || 0);
  _setVal('cookieBrowserSel', s.cookieBrowser || '');
  _setVal('biliLineSel', s.biliLine || '');
  _setVal('backfillParallelSel', String(Math.min(6, Math.max(1, s.backfillParallel || 3))));
  _setChk('autoCbzChk', !!s.autoCbz);
  _setChk('mediaLibChk', !!s.mediaLibMode);
  _setChk('danmakuChk', s.biliDanmaku !== false);
  _setChk('autoSubtitleChk', !!s.autoSubtitle);
  if ($('srtKeepSel')) _setVal('srtKeepSel', ['all','bilingual','zh','original'].includes(s.srtKeep) ? s.srtKeep : 'all');
  _setChk('autoSummaryChk', !!s.autoSummary);
  _setChk('readerAiOutlineChk', !!s.readerAiOutline);
  _setChk('autoTagChk', !!s.autoTagOn);
  _setVal('autoTagPromptBox', s.autoTagPrompt || '');
  _setVal('aiPriceIn', s.aiPriceIn ? String(s.aiPriceIn) : '');
  _setVal('aiPriceOut', s.aiPriceOut ? String(s.aiPriceOut) : '');
  refreshAiUsage();
  _setChk('ocrChk', s.ocrOn !== false);
  _setChk('diarizeChk', !!s.diarizeOn);
  _setChk('clipChk', !!s.clipboardWatch);
  loadAiConfig();
  _setChk('engineAutoChk', s.engineAutoUpdate !== false);
  document.querySelectorAll('.dlSourceSel').forEach(sel => { sel.value = ['auto','direct','mirror'].includes(s.downloadSource) ? s.downloadSource : 'auto'; });
  if (window.keepsake.mirrorStatus) window.keepsake.mirrorStatus().then(renderMirrorStatus).catch(() => {});
  const _av = await window.keepsake.appVersion();
  if (seq !== _loadSettingsSeq) return;
  $('appVer').textContent = '当前 ' + _av;
  const _abv = $('aboutVer'); if (_abv) _abv.textContent = _av;
  const _abp = $('aboutPlatform'); if (_abp) _abp.textContent = ' · ' + (/Windows NT/.test(navigator.userAgent) ? 'Windows' : /Mac OS X|Macintosh/.test(navigator.userAgent) ? 'macOS' : '桌面端');
  refreshCookieUI();
  if (seq === _loadSettingsSeq) _fillForce = false;
}
// #70① 数据安全包
async function saveMinFree() {
  const r = await saveCall(() => window.keepsake.settingsSetMinFree(Number($('minFreeInput').value) || 0));
  if (saveFailed(r)) return;
  toast(r.minFreeMB === 0 ? '磁盘保护已关闭' : `磁盘保护已设为 ${r.minFreeMB} MB ✓`);
}
// v0.1.9 并发/限速（队列参数进设置页）
async function saveQueue() {
  const r = await saveCall(() => window.keepsake.settingsSetQueue(Number($('maxConcurrentSel').value) || 2, Number($('rateLimitInput').value) || 0));
  if (saveFailed(r)) return;
  _queueConcurrency = r.maxConcurrent; try { renderP2(); } catch (e) {}
  toast(`已保存：同时 ${r.maxConcurrent} 个任务${r.rateLimitMB ? ' · 限速 ' + r.rateLimitMB + ' MB/s' : ' · 不限速'} ✓`);
}
// #30 回溯并发数（设置页可调，持久化；范围 1-6）
async function saveBackfillParallel() {
  const r = await saveCall(() => window.keepsake.settingsSetBackfillParallel(Number($('backfillParallelSel').value) || 3));
  if (saveFailed(r)) return;
  _backfillParallel = r.backfillParallel; try { renderP2(); } catch (e) {}
  toast(`已保存：回溯并发 ${r.backfillParallel} 个 ✓`);
}
// 删帖清单导出（CSV，Excel 可直接打开）
async function exportGone() {
  const r = await window.keepsake.subsExportGone();
  if (!r.ok) { if (r.reason !== '已取消') toast(r.reason); return; }
  toast(`删帖清单已导出 ✓（${r.count} 条）— ${r.path}`);
}
async function doExport() {
  const includeSourceIndex = confirm('迁移包默认包含订阅清单、本地路径、归档标题与原文案（不含 AI Key）。\n点“确定”包含来源索引；点“取消”导出不含来源索引的包。');
  const r = await window.keepsake.settingsExport({ includeSourceIndex });
  if (!r.ok) { if (r.reason !== '已取消') toast('导出失败：' + r.reason + '——检查目标文件夹权限'); return; }
  toast(`迁移包已导出 ✓（${r.counts.subs} 个订阅，${r.counts.settings} 项设置）— 不含 AI Key，但含订阅与路径信息，请妥善保管`);
  if (r.warning) toast('⚠ ' + r.warning);   // P2：导出超限警告显形
}
async function doImport() {
  const r = await window.keepsake.settingsImport();
  if (!r.ok) { if (r.reason !== '已取消') toast('导入失败：' + (r.reason || '') + '——确认是本应用导出的 JSON 文件'); return; }
  toast(`导入完成 ✓ 设置 ${r.settingsApplied} 项 · 订阅 +${r.subsAdded}${r.subsMerged ? ` · 合并增量 ${r.subsMerged}` : ''}${r.subsSkipped ? `（跳过已有 ${r.subsSkipped}）` : ''}${r.errors && r.errors.length ? ` · ${r.errors.length} 条失败` : ''}${r.needRestart && r.needRestart.length ? ` · 需重启生效：${r.needRestart.join('、')}` : ''}`);
  refreshSettingsCards();   // P2 第四批⑥：全部设置卡刷新到导入后真值
  // P2：导入后订阅与媒体库缓存失效——旧实现只刷设置，订阅页/媒体库仍是旧数据
  try { await loadSubs(); } catch (e) {}
  libDirty = true; scheduleLibRefresh();
}
async function recoverDegradedUi() {
  if (!confirm('尝试恢复只读保护中的数据文件？\n将优先用备份恢复（损坏现场另存 .bad 保留），成功后 Keepsake 自动重启重新加载。')) return;
  const r = await window.keepsake.recoverDegraded().catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  toast(r && r.ok ? '数据文件已恢复，正在重启…' : '恢复失败：' + ((r && r.reason) || '未知原因') + '（原文件未动，可按横幅路径人工处理）');
  if (!r || !r.ok) loadSettings();
}
async function saveUpdateUrl() {
  const r = await saveCall(() => window.keepsake.setUpdateUrl($('updateUrlInput').value.trim()));
  if (saveFailed(r)) return;
  toast('更新源已保存');
}
async function checkAppUpdate() {
  const el = $('appUpdateResult');
  el.textContent = '检查中…';
  const r = await window.keepsake.appCheckUpdate().catch(e => ({ ok: false, reason: '检查失败：' + String((e && e.message) || e) }));
  const lastEl = $('appUpdateLast'); if (lastEl && r.lastCheckAt) lastEl.textContent = '上次检查：' + new Date(r.lastCheckAt).toLocaleString('zh-CN', { hour12: false });
  const pill = $('appUpdatePill');
  if (!r.ok) { el.textContent = r.reason; if (pill) pill.innerHTML = '<span class="tag warn">检查失败</span>'; return; }
  if (!r.hasUpdate) { el.textContent = `已是最新（${r.current}）`; if (pill) pill.innerHTML = '<span class="tag ok">已是最新</span>'; return; }
  if (pill) pill.innerHTML = '<span class="tag warn">发现新版</span>';
  window._pendingAppUpdate = { url: r.url, sha256: r.sha256 || '' };   // 签名清单的哈希，安装前核对
  // 更新内容（notes 在签名清单内，防篡改）+ 两条升级路径：GitHub 手动下载（推荐，私有仓库期软件内下载可能 404）/ 软件内直接安装
  const notesHtml = r.notes ? `<div class="hint" style="margin:6px 0 8px;line-height:1.7">${esc(r.notes).replace(/\n/g, '<br>')}</div>` : '';
  el.innerHTML = `发现新版本 <b>${esc(r.version)}</b>（当前 ${esc(r.current)}）${notesHtml}
    <span class="btn-mini" style="color:var(--acc2)" onclick="openSrc('${escAttr(r.page || 'https://github.com/guanyafei00/Keepsake/releases')}')" title="打开 GitHub 发布页，手动下载安装包">去 GitHub 下载</span>
    <button type="button" class="btn-mini" style="color:var(--txt2)" onclick="applyAppUpdate()" title="软件内下载并静默安装（私有仓库期可能因无登录态失败）">软件内安装</button>`;
}
async function applyAppUpdate() {
  const u = window._pendingAppUpdate;
  if (!u || !u.url) return toast('请先检查更新');
  if (!confirm('下载新版本并安装？\n安装时 Keepsake 会自动退出：Windows 完成后手动重新打开，Mac 会自动重启。')) return;
  // 进度条（2026-12-17 收敛「三处同显」→ 卡内单条 + 离开设置页右下角 chip 兜底）：
  // 复用设置卡常驻条 appUpdateProg，不再注入重复的内联条（旧实现 appUpProg 与
  // appUpdateProg 只隔一行「上次检查」，同屏两条相同进度条）
  const wrap = $('appUpdateProg');
  if (wrap) { wrap.style.display = 'block'; const _b = $('appUpdateProgBar'); if (_b) _b.style.width = '2%'; const _t = $('appUpdateProgTxt'); if (_t) _t.textContent = '连接中…'; }
  const r = await window.keepsake.appApplyUpdate(u.url, u.sha256);
  if (!r.ok) {
    if (wrap) wrap.style.display = 'none';
    const el = $('appUpdateResult');
    if (el) el.innerHTML = '更新失败：' + esc(r.reason || '') + ' <button type="button" class="btn-mini" style="color:var(--acc2)" onclick="checkAppUpdate()">重试检查</button>';
    return toast('更新失败：' + (r.reason || ''));
  }
  toast(r.restarting ? '安装完成，正在重启…' : '安装已启动，Keepsake 即将退出…重新打开就是新版本');
}
// ===== 引擎更新（双通道：稳定版 / 开发版，用户反馈：提案）=====
// 渲染层小版本比较（与主进程 autoupdate.cmpVer 同规则，只取数字段）
function _verKey(v) {
  const m = String(v || '').replace(/^v/, '').match(/(\d+(?:\.\d+)+)/);
  return m ? m[1].split('.').map(Number) : null;
}
function _cmpVer(a, b) {
  const pa = _verKey(a), pb = _verKey(b);
  if (!pa || !pb) return String(a) === String(b) ? 0 : null;
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x > y) return 1; if (x < y) return -1; }
  return 0;
}
// 悬停提示文案：版本 + 更新内容（截 500 字符，转义进 title）
function _engTip(label, ch) {
  if (!ch) return label || '';   // 通道对象缺失时给空提示，绝不再让它炸渲染（0.2.12 实测实锤 reading 'notes'）
  const notes = String(ch.notes || '').trim();
  const built = ch.built ? `\n构建日期：${ch.built}` : '';
  const tail = notes ? `\n---- 更新内容 ----\n${notes.slice(0, 500)}` : '';
  const page = ch.page ? `\n（详情页：${ch.page}）` : '';
  return `${label}${built}${tail}${page}`.replace(/"/g, "'");
}
// 通道候选收集：稳定/开发里与本地不同的才进下拉；本地比目标新 = 回退
function _engChannels(u) {
  const local = u.local || '';
  const s = u.stable || { version: u.remote, url: u.url, notes: '' };
  const out = [];
  // P2 第五批①：upToDate（清单哈希同一性已证装的就是清单构建）不给
  // 通道；同版不同构建（needUpdate 且版本相等）给同步更新入口。
  if (s.version && !u.upToDate && (s.version !== local || u.needUpdate)) {
    const c = local ? _cmpVer(s.version, local) : 1;
    const back = c !== null && c < 0;
    const sync = s.version === local;
    out.push({ key: 'stable', ch: s, back, local, version: s.version, label: '稳定 ' + s.version.replace(/^v/, '') + (back ? '（回退）' : sync ? '（同步清单构建）' : '') });
  }
  const d = u.dev;
  if (d && d.version && d.version !== local) {
    const c = local ? _cmpVer(d.version, local) : 1;
    out.push({ key: 'dev', ch: d, back: c !== null && c < 0, local, version: d.version, label: '开发 ' + d.version + (c !== null && c < 0 ? '（回退）' : '') });
  }
  return out;
}
// 下拉选中项变化 → 换悬停提示（option 的 title 各浏览器不可靠，挂到 select 上）
function engSelChange(engine) {
  const sel = $('engSel-' + engine);
  const pool = (window._engineCh || {})[engine] || {};
  const pick = pool[sel.value];
  if (pick && pick.ch) sel.title = _engTip(pick.label, pick.ch);   // ch 缺失跳过（防渲染崩）
}
let _engRetryUsed = false;   // loadEngines 失败自动重试只用一次（渲染错误类重试无意义，防循环）
let _loadEnginesSeq = 0;
async function loadEngines() {
  const seq = ++_loadEnginesSeq;
  try {
    const listRaw = await window.keepsake.checkUpdate();
    if (seq !== _loadEnginesSeq) return;   // 旧轮晚到不覆盖新轮渲染（2026-12-16 前端批 seq 守卫）
    const list = Array.isArray(listRaw) ? listRaw : [];   // 形状守卫：后端异常返回不炸渲染
    window._engineCh = window._engineCh || {};
    // 回填跳过 active/dirty（2026-12-16 前端批）：重渲染前记下用户已选通道与焦点，
    // 渲染后恢复——刷新不把用户选的开发版打回稳定版、不丢键盘焦点
    const _prevSel = {}, _prevFocusId = document.activeElement && document.activeElement.id;
    document.querySelectorAll('[id^="engSel-"]').forEach(sel => { _prevSel[sel.id] = sel.value; });
    $('engineList').innerHTML = '<table class="eng-tbl" aria-label="下载引擎"><thead><tr><th>引擎</th><th>本地版本</th><th>远端版本</th><th>状态</th><th>通道</th><th>操作</th></tr></thead><tbody>' + list.map(u => {
      const local = u.local || '';
      const s = u.stable || { version: u.remote, url: u.url, notes: '' };
      const chans = _engChannels(u);
      window._engineCh[u.engine] = {};
      chans.forEach(x => { window._engineCh[u.engine][x.key] = x; });
      const localShown = u.localLabel || local;
      const remoteShown = s.version ? String(s.version).replace(/^v/, '') : '?';
      const hasUpdate = chans.some(x => !x.back);
      const onlyBack = chans.length && !hasUpdate;
      const status = !local ? '<span class="tag warn">未安装</span>' : !s.version ? '<span class="tag warn">远端未知</span>' : hasUpdate ? '<span class="tag warn">可更新</span>' : onlyBack ? '<span class="tag ok">本地较新</span>' : '<span class="tag ok">最新</span>';
      const chanCell = chans.length
        ? `<select id="engSel-${escHtmlAttr(u.engine)}" onchange="engSelChange('${escAttr(u.engine)}')" aria-label="版本通道" style="max-width:170px;padding:6px 9px;border:1px solid var(--line);border-radius:var(--r-md);font:inherit;background:var(--panel2);color:var(--txt);outline:none">${chans.map(x => `<option value="${escHtmlAttr(x.key)}">${esc(x.label)}</option>`).join('')}</select>`
        : '<span class="meta">' + (local ? '已是稳定版' : '稳定版') + '</span>';
      const op = chans.length
        ? `<span id="engBtns-${escHtmlAttr(u.engine)}"><button type="button" class="btn-ghost" onclick="applyEngineUpdateSel('${escAttr(u.engine)}')" title="下载所选版本并替换（悬停通道下拉看更新内容）">${hasUpdate ? '更新' : onlyBack ? '回退…' : '下载'}</button></span>`
        : `<button type="button" class="btn-ghost" data-eng="${escHtmlAttr(u.engine)}" onclick="redownloadEngine(this)" title="重新下载稳定版并替换（文件损坏/想刷新构建时用，哈希校验不变）">下载</button>`;
      return `<tr><td><b>${esc(String(u.engine || '').replace('.exe', ''))}</b></td><td>${esc(localShown || '未安装')}</td><td>稳定版 ${esc(s.version ? String(s.version).replace(/^v/, '') : '?')}${u.dev ? ' · 开发 ' + esc(u.dev.version) : ''}</td><td>${status}</td><td>${chanCell}</td><td>${op}</td></tr>
      <tr id="engProg-${escHtmlAttr(u.engine)}" style="display:${(window._engProgState || {})[u.engine] ? 'table-row' : 'none'}"><td colspan="6"><div style="height:6px;border-radius:var(--r-xs);background:var(--panel2);overflow:hidden"><i id="engProgBar-${escHtmlAttr(u.engine)}" style="display:block;height:100%;width:${((window._engProgState || {})[u.engine] || {}).pct || 0}%;background:var(--acc2);transition:width .2s"></i></div><div class="d" id="engProgTxt-${escHtmlAttr(u.engine)}" style="margin-top:3px">${esc(((window._engProgState || {})[u.engine] || {}).txt || '正在下载新引擎…')}</div></td></tr>`;
    }).join('') + '</tbody></table>' + (navigator.userAgent.includes('Mac')
      ? `<div class="d" style="opacity:.65;margin-top:4px">macOS：五个引擎均可在此更新——yt-dlp 用官方 mac 版资产（官方校验和）；其余由 Keepsake CI 构建/分发（清单 pin/签名锚定+sha256 校验，失败保留旧版）。更新进度在行内显示。</div>`
      : `<div class="d" style="opacity:.65;margin-top:4px">更新进度在行内显示（下载 MB / 百分比）· 开发版 = 上游最新代码，稳定版 = 正式发布；降级回退需显式确认。</div>`);
    // 恢复用户已选通道（选项还在才恢复）+ 焦点，再挂悬停提示
    document.querySelectorAll('[id^="engSel-"]').forEach(sel => { const v = _prevSel[sel.id]; if (v && [...sel.options].some(o => o.value === v)) sel.value = v; });
    if (_prevFocusId && $(_prevFocusId)) { try { $(_prevFocusId).focus({ preventScroll: true }); } catch (e) {} }
    // 渲染完给每个下拉挂上初始悬停提示
    list.forEach(u => { if ($('engSel-' + u.engine)) engSelChange(u.engine); });
    _engRetryUsed = false;
  } catch (e) {
    if (seq !== _loadEnginesSeq) return;   // 旧轮失败不盖新轮结果、不触发重试
    // 不再吞异常统一谎称「直连和镜像都不通」——真实错误显示出来才能对症（0.2.8 ok:true 乌龙同教训）：
    // 用户反馈设置页报失败而右下角状态卡能查成功，两入口同一 IPC，必须看到真因才能定位
    const msg = esc(String((e && e.message) || e)).slice(0, 140);
    // stack 首帧带文件+行号：错误类异常（非网络）再崩时一眼定位（0.2.12 reading 'notes' 无行号瞎猜的教训）
    const frame = esc(String((e && e.stack) || '').split('\n').map(s => s.trim()).find(s => /index\.html:\d+/.test(s)) || '').slice(0, 90);
    $('engineList').innerHTML = `<div class="empty">检查失败：${msg}${frame ? `<br><span style="opacity:.6;font-size:12px">${frame}</span>` : ''}<br><button class="btn-mini" style="color:var(--acc2);margin-top:8px" onclick="loadEngines()">重试</button></div>`;
    // 瞬时网络抖动自愈：自动重试一次（只重试一次，防错误类异常无限循环）
    if (!_engRetryUsed) { _engRetryUsed = true; setTimeout(loadEngines, 3000); }
  }
}
async function applyEngineUpdateSel(engine) {
  const sel = $('engSel-' + engine);
  if (!sel) return toast('先在下拉框里选一个版本');
  // P2 防降级：选中的是回退版（目标低于本地）必须显式确认才传 allowDowngrade，
  // 取消则什么都不做；主进程 updateEngine 双闸兜底，未确认的降级一律拒绝
  const pick = ((window._engineCh || {})[engine] || {})[sel.value];
  let allowDowngrade = false;
  if (pick && pick.back) {
    if (!confirm('这是降级回退：本地 ' + (pick.local || '?') + ' → ' + String(pick.version || '').replace(/^v/, '') + '。\n确定要回退到旧版吗？')) return;
    allowDowngrade = true;
  }
  // R1.6：url/哈希以主进程受信清单为准，渲染层只传通道意图（stable/dev）
  return applyEngineUpdate(engine, sel.value, allowDowngrade);
}
async function checkEngines() { toast('检查引擎版本中…'); loadEngines(); }
async function redownloadEngine(btn) {
  const engine = btn && btn.dataset.eng; if (!engine) return;
  if (!confirm('重新下载 ' + engine.replace('.exe', '') + ' 稳定版并替换当前文件？\n下载进度显示在该引擎行内；校验失败会保留旧版。')) return;
  return applyEngineUpdate(engine, 'stable', false);
}
async function saveDownloadSource(mode) {
  const r = await saveCall(() => window.keepsake.setDownloadSource(mode));
  if (!r || r.ok === false) { toast((r && r.reason) || '下载源保存失败'); try { loadSettings({ force: true }); } catch (e) {} return; }   // 失败回滚下拉到落盘真值
  document.querySelectorAll('.dlSourceSel').forEach(sel => { sel.value = r.downloadSource; });
  toast('下载源已设为：' + ({ auto: '自动（按可用性/速度选源）', mirror: '国内镜像优先', direct: '只直连官方' }[r.downloadSource] || r.downloadSource));
}
function renderMirrorStatus(st) {
  const el = $('mirrorStatus'); if (!el || !st || !st.sources) return;
  const probed = st.lastProbeAt ? ' · 上次检测 ' + new Date(st.lastProbeAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : ' · 尚未检测';
  el.textContent = st.sources.map(x => x.name + (x.dead ? ' 不可用' : (x.latencyMs != null ? ' ' + x.latencyMs + 'ms' : ' 未检测'))).join(' · ')
    + '（按可用性/速度排序，源无效或太慢自动切换）' + probed;
}
async function probeMirrorsUI(btn) {
  if (btn) btn.disabled = true;
  const el = $('mirrorStatus'); if (el) el.textContent = '检测中…';
  try { renderMirrorStatus(await window.keepsake.probeMirrors()); }
  catch (e) { if (el) el.textContent = '检测失败，下载时仍会自动切换可用源'; }
  if (btn) btn.disabled = false;
}
async function pickLocalEngine() {
  const sel = $('localEngineSel');
  const base = sel ? sel.value : 'gallery-dl';
  const n = navigator.userAgent.includes('Mac') ? base : base + '.exe';
  toast('选择 ' + n + ' 文件后自动安装…');
  const r = await window.keepsake.pickLocalEngine(n);
  if (!r.ok) return toast('安装失败：' + (r.reason || ''));
  toast('引擎已安装 ✓ ' + (r.version ? '(' + r.version + ') ' : '') + (r.dest || ''));   // V07-10a 版本回显
  loadEngines();
}
async function aiPackFile(p) {
  toast('正在组装…');
  const r = await window.keepsake.aiPack(p);
  if (!r || !r.ok) return toast('发给 AI 失败：' + ((r && r.reason) || '未知原因'));
  toast(`已复制 ✓ ${r.chars} 字${r.frames ? ' · ' + r.frames + ' 张关键帧路径' : ''}${r.hasScript ? ' · 含文字稿' : ''}——贴进 AI 对话即可`);
}

async function applyEngineUpdate(engine, channel, allowDowngrade) {
  const prog = $('engProg-' + engine), bar = $('engProgBar-' + engine), txt = $('engProgTxt-' + engine);
  const btns = $('engBtns-' + engine);
  if (btns) btns.style.display = 'none';         // 防连点重复触发更新
  if (prog) prog.style.display = 'table-row';
  if (txt) txt.textContent = '正在下载新引擎…';
  try {
    const r = await window.keepsake.applyUpdate(engine, channel, allowDowngrade === true);
    if (prog) prog.style.display = 'none';
    if (!r || !r.ok) {
      if (btns) btns.style.display = '';
      return toast('引擎更新失败：' + ((r && r.reason) || '未知原因'));
    }
    if (r.probeError) toast('引擎已换装，但启动探测失败：' + r.probeError + (r.rolledBack && !/回滚/.test(r.probeError) ? '（已回滚旧版）' : '') + '——请截图反馈给开发者');   // 2026-12-09：探测失败不再谎报成功
    else if (r.downgraded) toast(`引擎已回退到 ${r.newVersion || '旧版'}（原 ${r.fromVersion || '?'}，显式回退）✓`);   // P2 降级显形，不冒充更新
    else toast(`引擎已更新到 ${r.newVersion || '新版'} ✓ 之后的下载立即用上新引擎`);
    loadEngines();
  } catch (e) {
    if (prog) prog.style.display = 'none';
    if (btns) btns.style.display = '';
    toast('引擎更新失败：' + (e && e.message ? e.message : e));
  }
}
// ===== 全局下载进度 chip（2026-12-09 统一进度条）：所有主进程下载的兜底可视点 =====
// 卡内行内条（engProgBar-*/任务行 row-progress）优先；卡不在视野（boot 引擎/静默自动更新/
// 不在设置页时的应用更新）进度落这里。按 key 聚合，done 清除。
window._dlChips = {};
window._dlHidden = new Set();   // 用户手动隐藏的进度卡（下载继续，done 时清除隐藏记账）
window._dlChipEls = new Map();  // key -> 卡 DOM（增量更新复用节点，不整栈 innerHTML 重建）
// 增量渲染（P2）：旧实现每次进度事件 innerHTML 全量重建——隐藏按钮
// 焦点被打掉、aria-live 逐次播报、卡片闪烁。现按 key 复用 DOM 节点，
// 只改 pct/sub/进度条属性；新增/移除才动结构。
function dlChipRender() {
  const wrap = $('dlChips');
  if (!wrap) return;
  const keys = Object.keys(window._dlChips).filter(k => !window._dlHidden.has(k));
  for (const [k, el] of [...window._dlChipEls]) {
    if (!keys.includes(k)) { el.remove(); window._dlChipEls.delete(k); }
  }
  for (const k of keys) {
    const c = window._dlChips[k];
    const pct = c.pct != null && Number.isFinite(Number(c.pct)) ? Math.max(0, Math.min(100, Math.round(Number(c.pct)))) : null;
    let el = window._dlChipEls.get(k);
    if (!el) {
      el = document.createElement('div');
      el.className = 'status-card dl-chip run';
      el.innerHTML = '<div class="dl-head"><b></b><span class="dl-pct"></span></div><span class="status-sub"></span>'
        + '<button type="button" class="status-x" aria-label="隐藏下载进度（下载继续）">✕</button>'
        + '<div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100"><i></i></div>';
      el.querySelector('b').textContent = k;
      el.querySelector('.status-x').setAttribute('aria-label', '隐藏 ' + k + ' 下载进度（下载继续）');
      el.querySelector('.status-x').onclick = () => dlChipHide(k);
      el.querySelector('.bar').setAttribute('aria-label', k + ' 下载进度');
      window._dlChipEls.set(k, el);
      wrap.appendChild(el);
    }
    const pctEl = el.querySelector('.dl-pct');
    pctEl.textContent = pct != null ? pct + '%' : '';
    pctEl.style.display = pct != null ? '' : 'none';
    const subEl = el.querySelector('.status-sub');
    subEl.textContent = c.sub || '';
    subEl.style.display = c.sub ? '' : 'none';
    const bar = el.querySelector('.bar');
    if (pct != null) {
      bar.classList.remove('indet');
      bar.setAttribute('aria-valuenow', String(pct));
      bar.querySelector('i').style.width = Math.max(2, pct) + '%';
    } else {
      bar.classList.add('indet');
      bar.removeAttribute('aria-valuenow');
      bar.querySelector('i').style.width = '';
    }
  }
}
function dlChipSet(key, pct, sub, opts) {
  const prev = window._dlChips[key] || {};
  window._dlChips[key] = { pct, sub: sub || prev.sub, boot: opts && opts.boot !== undefined ? !!opts.boot : !!prev.boot };
  dlChipRender();
}
function dlChipHide(key) { window._dlHidden.add(key); dlChipRender(); }
function dlChipClear(key) { window._dlHidden.delete(key); if (key in window._dlChips) { delete window._dlChips[key]; } dlChipRender(); }
// 引擎下载进度（主进程 engine:progress 事件）：行内进度条 + MB 计数；卡不在视野 → 全局 chip
window.keepsake.onEngineProgress(d => {
  window._engProgState = window._engProgState || {};
  const bar = $('engProgBar-' + d.engine), txt = $('engProgTxt-' + d.engine);
  const progRow = $('engProg-' + d.engine); if (progRow && !d.done) progRow.style.display = 'table-row';
  const mb = b => (b / 1048576).toFixed(1);
  if (d.engine === '_boot_clear') { Object.keys(window._dlChips).filter(k => window._dlChips[k].boot).forEach(dlChipClear); for (const k of Object.keys(window._engProgState)) if (window._engProgState[k].boot) delete window._engProgState[k]; const _el = $('engineList'); if (_el && _el.querySelector('.eng-tbl')) loadEngines(); return; }   // boot 结束只清 boot 卡（旧实现全清，误杀新版安装包/转写模型等无关进度卡）+ 引擎表已渲染则刷新
  if (d.done) { delete window._engProgState[d.engine]; dlChipClear(d.engine); if (txt) txt.textContent = '正在替换引擎文件…（若正被任务调用会稍等）'; return; }
  if (bar && bar.offsetParent !== null) { dlChipClear(d.engine); if (d.pct != null) bar.style.width = d.pct + '%'; }   // 行内条在视野 → chip 让位并清旧
  else if (d.pct != null || d.total != null) dlChipSet(d.engine, d.pct, d.total ? `下载中 ${mb(d.received)} / ${mb(d.total)} MB` : `下载中 ${mb(d.received)} MB…`, { boot: !!d.boot });   // 行内条不在视野 → 右下角状态卡
  const _ptxt = d.total
    ? `下载中 ${mb(d.received)} / ${mb(d.total)} MB（${d.pct}%）`
    : `下载中 ${mb(d.received)} MB…`;
  window._engProgState[d.engine] = { pct: d.pct || 0, txt: _ptxt, boot: !!d.boot };   // 表格重渲染（loadEngines）后进度从此恢复，不重置
  if (txt) txt.textContent = _ptxt;
  if (!bar || bar.offsetParent === null) dlChipSet(d.engine, d.pct != null ? d.pct : null, _ptxt.replace(/（\d+%）$/, ''), { boot: !!d.boot });   // 行内条不在视野才上状态卡
});
// 应用更新下载进度：设置页更新卡内联条（唯一卡内条，2026-12-17 收敛旧「三处同显」）+
// 全局 chip 兜底（卡内条不在视野/不在设置页时才显示，与引擎下载同规则）
window.keepsake.onAppUpdateProgress(d => {
  const mb = b => (b / 1048576).toFixed(1);
  const label = d.pct != null ? `下载中 ${mb(d.received)} / ${mb(d.total)} MB（${d.pct}%）` : `下载中 ${mb(d.received)} MB…`;
  const wrap = $('appUpdateProg'), bar = $('appUpdateProgBar'), txt = $('appUpdateProgTxt');
  if (d.done) { if (wrap) wrap.style.display = 'none'; dlChipClear('新版安装包'); return; }
  if (wrap) {
    wrap.style.display = 'block';
    if (bar && d.pct != null) bar.style.width = Math.max(2, d.pct) + '%';
    if (txt) txt.textContent = label;
  }
  if (wrap && wrap.offsetParent !== null) dlChipClear('新版安装包');   // 卡内条在视野 → chip 让位
  else dlChipSet('新版安装包', d.pct, label.replace(/（\d+%）$/, ''));
});
async function saveEngineAuto(on) {
  const r = await saveCall(() => window.keepsake.setEngineAuto(on));
  if (saveFailed(r)) return;
  toast(on ? '已开启引擎每日自动更新' : '已关闭引擎自动更新');
}
window.keepsake.onToast(d => toast(d.msg));
if (window.keepsake.onTrayGotoUpdate) window.keepsake.onTrayGotoUpdate(() => { _gotoSettingsCard('set-update'); });
// ★★#5 剪贴板监听回填：主进程检测到新链接 → 填进输入框（绝不自动入队，入队必须点按钮）
window.keepsake.onClipboardUrl(({ url }) => {
  // v4 双粘贴框：优先当前页可见的顶栏框（tbUrl），任务页填批量粘贴台（urls）
  const box = $('tbUrl');
  if (!box || box.value.includes(url)) return;   // 已在输入框里，不重复填
  // 夜审计⑥：顶栏框是单行 <input>，旧实现无条件以 '\n' 拼接旧内容——
  // 换行被 input 吞掉，两条链接粘连成一条坏 URL。单行框已有内容时不填、
  // 不覆盖，明示用户；多行批量台才按行追加。
  if (box.tagName === 'INPUT' && box.value.trim()) {
    toast('检测到剪贴板链接，但输入框已有内容，未填入（清空后重新复制即可）');
    return;
  }
  box.value = (box.value.trim() ? box.value.trimEnd() + '\n' : '') + url;
  box.dispatchEvent(new Event('input', { bubbles: true }));   // 触发识别提示/探测，与手动粘贴同口径
  toast('检测到剪贴板链接，已填入——确认后点「归档」');
});
// ★★#6 输入框探测：停止输入 600ms 后识别首条链接亮预览
function bindUrlsProbe() {
  const u = $('tbUrl'); if (!u || u.dataset.probeBound) return;
  u.dataset.probeBound = '1';
  u.addEventListener('input', probeUrls);
}
bindUrlsProbe();
// 浏览器登录态来源：引擎 --cookies-from-browser 直读，改完即时生效。
// 主进程会顺带检测浏览器状态（未安装/正在运行会被 Windows 锁 Cookie），有警告优先展示警告
// ===== MCP 设置（功能②）：开关 + Claude Desktop 配置片段 =====
let _mcpBusy = false;   // MCP 开关防双击：保存未落盘前禁用相关控件，二次点击不发出反向保存
function _mcpSetBusy(busy) {
  _mcpBusy = busy;
  ['mcpOnChk', 'mcpTriggerChk'].forEach(id => { const el = $(id); if (el) el.disabled = busy || (id === 'mcpTriggerChk' && !($('mcpOnChk') && $('mcpOnChk').checked)); });
  document.querySelectorAll('[data-mcp-tool]').forEach(cap => { cap.disabled = busy || !($('mcpOnChk') && $('mcpOnChk').checked); });
  if (typeof syncSettingToggles === 'function') syncSettingToggles();
}
async function saveMcpOn(on) {
  if (_mcpBusy) return;
  _mcpSetBusy(true);
  try {
    const r = await saveCall(() => window.keepsake.mcpSet(on));
    if (saveFailed(r)) { initMcpCard(); return; }
    toast(on ? 'MCP 服务器已启用——AI 客户端连接后即可使用' : 'MCP 服务器已关闭——AI 客户端看不到任何工具');
  } finally { _mcpSetBusy(false); }
}
async function saveMcpTrigger(on) {
  if (_mcpBusy) return;
  if (!window.keepsake.mcpSetTool) return toast('当前版本不支持该设置');
  _mcpSetBusy(true);
  try {
    const r = await saveCall(() => window.keepsake.mcpSetTool('trigger_check', !!on));
    if (saveFailed(r)) { initMcpCard(); return; }
    toast(on ? '已允许 AI 触发检查' : '已禁止 AI 触发检查');
  } finally { _mcpSetBusy(false); }
}
async function toggleMcpTool(btn) {
  if (_mcpBusy || btn.disabled) return;
  const tool = btn.dataset.mcpTool, on = !btn.classList.contains('on');
  _mcpSetBusy(true);
  try {
    const r = await saveCall(() => window.keepsake.mcpSetTool(tool, on));
    if (saveFailed(r)) return;
    btn.classList.toggle('on', on); btn.setAttribute('aria-pressed', String(on));
    if (tool === 'trigger_check') { const t = $('mcpTriggerChk'); if (t) t.checked = on; syncSettingToggles(); }
    toast('工具 ' + tool + (on ? ' 已启用' : ' 已单独关闭'));
  } finally { _mcpSetBusy(false); }
}
let _mcpConfs = null;
const MCP_CLIENT_HINTS = {
  // 配置框是完整 JSON（顶层 mcpServers）：空文件整段粘贴；已有配置只合并 keepsake 一项，
  // 整段嵌进顶层 {} 会变成 mcpServers.mcpServers，客户端读不到（2026-12-16 前端批改对文案）
  claude: '在 Claude Desktop → 设置 → 开发者 → 编辑配置（claude_desktop_config.json）：文件为空就整段粘贴；已有内容则把 keepsake 一项合并进现有的 mcpServers 里，不要整段嵌套。',
  cursor: '在 Cursor → Settings → MCP → Add new MCP server，或编辑 ~/.cursor/mcp.json：空文件整段粘贴，已有配置只把 keepsake 一项合并进现有的 mcpServers。',
  workbuddy: '在 WorkBuddy / DSH 等工具的 MCP 设置里加同一段 JSON：已有 mcpServers 时只合并 keepsake 一项，不要整段嵌套。',
  codex: '在 Codex 配置文件 ~/.codex/config.toml 末尾加下面这一段。注意：文件里若已有 [mcp_servers.keepsake] 段，不要重复添加——重复段会让 Codex 配置解析失败；先删掉旧段，再粘这一段。',
  claudeCode: '在终端执行这一条命令（装好后 claude mcp list 应能看到 keepsake）：',
};
function _mcpConfFor(v) {
  if (!_mcpConfs) return '';
  return (v === 'codex' || v === 'claudeCode') ? (_mcpConfs[v] || _mcpConfs.json || '') : (_mcpConfs.json || '');
}
function switchMcpClient(v) {
  const box = $('mcpConfBox'), hint = $('mcpClientHint');
  if (hint) hint.textContent = (v === 'claudeCode' && _mcpConfs && _mcpConfs.note) ? _mcpConfs.note : (MCP_CLIENT_HINTS[v] || MCP_CLIENT_HINTS.claude);
  const val = _mcpConfFor(v);
  if (box && val && box.value !== val) box.value = val;   // 同值不重写，保住用户在框里的选区
}
async function copyMcpConf() {
  const box = $('mcpConfBox'), sel = $('mcpClientSel');
  try {
    let text = box && box.value ? box.value : '';
    if (!text) {   // 框里没内容（init 失败/未加载）：按当前所选客户端现取，不默认复制 JSON
      const r = await window.keepsake.mcpConf();
      _mcpConfs = r.confs || { json: r.conf };
      text = _mcpConfFor(sel ? sel.value : 'claude');
      if (box && text) box.value = text;
    }
    if (!text) throw new Error('配置为空');
    await navigator.clipboard.writeText(text);
    if (window.keepsake.markClipboardSelf) window.keepsake.markClipboardSelf('mcp-conf');
    const client = sel ? sel.value : 'claude';
    const nextStep = {
      claude: '粘进 claude_desktop_config.json 后重启 Claude Desktop',
      cursor: '粘进 Cursor 的 MCP 配置后重启 Cursor',
      workbuddy: '粘进 WorkBuddy / DSH 的 MCP 设置后重启该工具',
      codex: '粘到 ~/.codex/config.toml 末尾（已有 keepsake 段先删旧段，勿重复）后重启 Codex',
      claudeCode: '在终端执行这一条命令，再用 claude mcp list 确认能看到 keepsake',
    }[client] || '按上方说明粘贴后重启 AI 工具';
    const mcpOff = $('mcpOnChk') && !$('mcpOnChk').checked;
    toast(mcpOff
      ? '配置已复制，但 MCP 服务器还没启用——先打开上方「启用 MCP 服务器」开关，AI 客户端才能看到工具；然后' + nextStep
      : '配置已复制 ✓ ' + nextStep);
  } catch (e) {
    // 剪贴板被拒/配置取不到：选中框内文本让用户手动复制，不静默失败
    if (box && box.value) { box.focus(); box.select(); }
    toast('复制失败：' + ((e && e.message) || '未知错误') + '——已选中配置文本，按 Ctrl+C 手动复制');
  }
}
let _initMcpSeq = 0, _mcpRecentSeq = 0, _mcpRecentLoaded = false, _mcpRecentAt = 0;   // 记录懒加载 + 30s 缓存：切段/搜索显形不反复读日志
function _mcpRecordVisible() {
  const page = $('page-settings'), card = $('set-mcplog');
  if (!page || !card || !page.classList.contains('on')) return false;
  if (card.hidden || card.style.display === 'none') return false;
  const panel = card.closest('[data-set-panel]');
  return !panel || !panel.hidden;
}
async function initMcpCard(opts) {
  const seq = ++_initMcpSeq;
  const sel = $('mcpClientSel');
  let r = null;
  try { r = await window.keepsake.mcpConf(); }
  catch (e) {
    // 取配置失败兜底：按当前所选客户端保留已有片段/说明并显形，不让卡片停在空白假状态
    if (seq !== _initMcpSeq) return;
    switchMcpClient(sel ? sel.value : 'claude');
    const hint = $('mcpClientHint');
    if (hint && !_mcpConfs) hint.textContent = '配置读取失败：' + ((e && e.message) || '未知错误') + '——重启 Keepsake 后再打开本页重试。';
    console.warn('[mcp] initMcpCard failed:', e && e.message);
  }
  if (r) {
    if (seq !== _initMcpSeq) return;   // 旧轮晚到不覆盖新轮回填
    if (!_mcpBusy) {   // 保存进行中不回填开关，避免把用户刚拨的状态打回去
      _setChk('mcpOnChk', !!r.mcpOn);
      const tchk = $('mcpTriggerChk'); if (tchk) { if (document.activeElement !== tchk) tchk.checked = r.triggerCheck !== false; tchk.disabled = !r.mcpOn; }   // MCP 关闭时子开关不可操作（防死控件误导）
      document.querySelectorAll('[data-mcp-tool]').forEach(cap => { const on = !r.mcpTools || r.mcpTools[cap.dataset.mcpTool] !== false; cap.classList.toggle('on', on); cap.setAttribute('aria-pressed', String(on)); cap.disabled = !r.mcpOn; cap.title = r.mcpOn ? (on ? '已启用，点击单独关闭' : '已单独关闭，点击启用') : '先启用 MCP 服务器'; });
      if (typeof syncSettingToggles === 'function') syncSettingToggles();
    }
    _mcpConfs = r.confs || { json: r.conf };
    switchMcpClient(sel ? sel.value : 'claude');   // 按当前所选客户端回填，不重置用户选择
    const exe = $('mcpExePath');
    if (exe && r.exePath) { exe.textContent = 'Keepsake 程序：' + r.exePath; exe.title = r.exePath; }
  }
  // 调用记录懒加载（2026-12-16 前端批）：记录卡不可见时不读日志、不渲染；
  // 切到「AI 与 MCP」段（switchSet）或强制刷新（清空后）才加载
  if ((opts && opts.forceRecord) || _mcpRecordVisible()) loadMcpRecent({ force: !!(opts && opts.forceRecord) });
  else if (!_mcpRecentLoaded) { const el = $('mcpRecent'); if (el && !el.innerHTML) el.innerHTML = '<b style="font-weight:600">AI 调用记录</b> · 打开本段时加载'; }
}
async function loadMcpRecent(opts) {
  const el = $('mcpRecent'); if (!el) return;
  if (!(opts && opts.force) && _mcpRecentLoaded && Date.now() - _mcpRecentAt < 30000 && el.innerHTML) return;   // 30s 内复用已渲染记录
  const seq = ++_mcpRecentSeq;
  try {
    const rec = await window.keepsake.mcpPage();
    if (seq !== _mcpRecentSeq) return;
    _mcpRecentLoaded = true; _mcpRecentAt = Date.now();
    if (!rec.ok) { el.textContent = '调用记录读取失败'; }
    else if (!rec.groups.length) { el.innerHTML = '<b style="font-weight:600">AI 调用记录</b> · 暂无调用记录'; }
    else {
      const TOOL_CN = { library_query: '搜本地归档', subs_list: '看订阅状态', tasks_status: '看下载队列', export_paths: '导出文件路径', trigger_check: '触发订阅检查' };
      const WRITE_TOOLS = { trigger_check: true };
      const ST_CN = { ok: '成功', denied: '已拒绝', error: '失败', accepted: '已受理' };
      const ARG_CN = { kw: '关键词', site: '站点', limit: '条数上限', key: '作者组', subId: '指定订阅' };
      const stColor = s2 => (s2 === 'ok' || s2 === 'accepted') ? 'var(--acc)' : s2 === 'denied' ? 'var(--txt3)' : '#e5484d';
      const line = c => {
        const t = c.at ? new Date(c.at).toLocaleTimeString('zh-CN', { hour12: false }) : '';
        const args = (c.argKeys && c.argKeys.length) ? '（' + c.argKeys.map(k => esc(ARG_CN[k] || String(k))).join('、') + '）' : '';   // P1 argKeys 是 MCP 客户端可控键名，拼 innerHTML 前必须转义
        const who = c.client ? esc(String(c.client)) + ' ' : '';
        return `<span style="white-space:nowrap">${t} · ${who}${esc(TOOL_CN[c.tool] || String(c.tool || '?'))}${args} <span class="tag ${WRITE_TOOLS[c.tool] ? 'warn' : 'neutral'}">${WRITE_TOOLS[c.tool] ? '写' : '只读'}</span> · <b style="color:${stColor(c.status)};font-weight:600">${esc(ST_CN[c.status] || String(c.status || '?'))}</b>${Number.isFinite(Number(c.ms)) && c.ms != null ? ' · ' + Number(c.ms) + 'ms' : ''}</span>`;
      };
      const todayN = (() => { const d0 = new Date(); const g = rec.groups.find(x => x.day === d0.getFullYear() + '-' + String(d0.getMonth() + 1).padStart(2, '0') + '-' + String(d0.getDate()).padStart(2, '0')); return g ? g.calls.length : 0; })();
      // 渲染截断 200 条（最新在前）：全量渲染长日志卡设置页；总数照报，超出显形指路导出
      let budget = 200;
      const groupsHtml = rec.groups.map(g => {
        if (budget <= 0) return '';
        const take = g.calls.slice(0, budget); budget -= take.length;
        return `<div style="font-weight:600;margin:6px 0 3px;color:var(--txt)">${esc(g.day)} · ${g.calls.length} 条</div>` + take.map(line).join('<br>');
      }).filter(Boolean).join('<div style="height:4px"></div>');
      el.innerHTML = '<b style="font-weight:600">AI 调用记录</b> · 今日 ' + todayN + ' 条 · 共 ' + rec.total + ' 条' + (rec.total > 200 ? '（仅显示最近 200 条，全部记录点下方「导出记录」）' : '') + (rec.truncated ? '（文件超 5MB，只显示最近部分）' : '') +
        '<div style="max-height:220px;overflow-y:auto;margin-top:6px;border:1px solid var(--line);border-radius:var(--r-md);padding:8px;background:var(--panel2)">' +
        groupsHtml +
        '</div>' +
        '<div style="margin-top:6px;display:flex;gap:8px;align-items:center">' +
        '<button class="btn-mini" onclick="mcpExportLog()">导出记录</button>' +
        '<button class="btn-mini" style="color:var(--sem-err)" onclick="mcpClearLog()">清空记录</button>' +
        '<span style="font-size:11px;color:var(--txt3)">原始日志在本机 mcp-calls.jsonl</span></div>';
    }
  } catch (e) {
    if (seq === _mcpRecentSeq) { el.textContent = '调用记录读取失败：' + ((e && e.message) || '未知错误'); }
  }
}
// C6 页化操作：导出（另存对话框）/ 清空（二次确认）
async function mcpExportLog() {
  const r = await window.keepsake.mcpExport();
  if (r.ok) toast('已导出到 ' + r.path + ' ✓');
  else if (!r.canceled) toast('导出失败：' + (r.reason || '未知错误'));
}
async function mcpClearLog() {
  if (!confirm('确定清空全部 AI 调用记录？此操作不可恢复（建议先导出留底）。')) return;
  const r = await window.keepsake.mcpClear();
  _mcpRecentAt = 0;   // 清空后缓存作废，强制重读
  toast(r.ok ? '调用记录已清空 ✓' : '清空失败：' + (r.reason || '未知错误'));
  initMcpCard({ forceRecord: true });
}
initMcpCard();

// ===== 浏览器插件桥设置（功能① D1）：开关 + 一次性配对码 + 撤销 =====
async function saveBridgeOn(on) {
  const r = await saveCall(() => window.keepsake.bridgeSetOn(on));
  if (!r || !r.ok) { toast((on ? '桥接开启失败：' : '桥接关闭失败：') + ((r && r.reason) || '未知原因')); refreshBridgeCard(); return; }
  toast(on ? '浏览器插件桥已开启（127.0.0.1:' + r.port + '）——生成配对码给插件 ✓' : '浏览器插件桥已关闭——插件推链接会被拒收');
  refreshBridgeCard();
}
async function newBridgePairToken() {
  const r = await saveCall(() => window.keepsake.bridgePairToken(), { noRetry: true });   // 配对码一次性：不得成为「重试保存」目标（重跑会作废已显示的码）
  if (!r || !r.ok || !r.token) { toast('配对码生成失败：' + ((r && r.reason) || '未知原因')); refreshBridgeCard(); return; }
  const box = $('bridgeTokenBox');
  if (box) { box.textContent = r.token; box.style.display = 'inline-block'; box.style.opacity = '1'; }
  toast('配对码已生成，10 分钟内有效——粘进浏览器插件配对框');
  refreshBridgeCard();
}
async function bridgeRevokeNow() {
  if (!confirm('撤销已配对的浏览器？\n所有已配对插件的凭据立即失效，需要重新配对。')) return;
  const r = await saveCall(() => window.keepsake.bridgeRevoke(), { noRetry: true });
  if (!r || !r.ok) { toast('撤销失败：' + ((r && r.reason) || '未知原因')); refreshBridgeCard(); return; }
  toast('已撤销——已配对浏览器全部失效');
  refreshBridgeCard();
}
async function refreshBridgeCard() {
  const s = await window.keepsake.bridgeState();
  const chk = $('bridgeOnChk');
  if (chk) chk.checked = !!s.on;
  const txt = $('bridgeStateTxt');
  if (txt) txt.textContent = s.on
    ? (s.running ? '运行中 · 127.0.0.1:' + s.port : '已开启但未监听（重启应用或重新开关）')
    : '默认关闭——插件推链接会被拒收';
  const tb = $('bridgeTokenBox'); if (tb && !tb.textContent) { tb.textContent = '配对码生成后显示在这里'; tb.style.display = 'inline-block'; }
  const meta = $('bridgeMeta');
  if (meta) meta.textContent = '监听 127.0.0.1:' + s.port + '（配对页端口填这个）· ' + (s.paired ? '已配对 ✓ ' + (s.origins.length ? '来源：' + s.origins.join('、') : '') : '尚未配对') + (s.hasPairToken ? ' · 配对码待使用' : '');
}
refreshBridgeCard();

// ===== V09-01 手机访问（只读）设置：开关 + 监听范围 + 访问令牌 =====
async function saveMobileOn(on) {
  // 无令牌时开启必失败（服务端不自动生成——自动生成的明文用户看不到）：
  // 先引导生成一次令牌（明文显示一次），再开服务，一次点击完成
  if (on) {
    const st0 = await window.keepsake.mobileState();
    if (st0 && !st0.hasToken) {
      const tr = await saveCall(() => window.keepsake.mobileRenewToken(false), { noRetry: true });
      if (tr && tr.ok && tr.token) {
        const box = $('mobileTokenBox');
        if (box) { box.textContent = tr.token; box.style.display = 'inline-block'; box.style.opacity = '1'; }
        toast('已生成访问令牌（只显示这一次）——服务即将开启');
      } else { toast('令牌生成失败：' + ((tr && tr.reason) || '未知原因')); refreshMobileCard(); return; }
    }
  }
  const r = await saveCall(() => window.keepsake.mobileSetOn(on));
  if (!r || !r.ok) { toast((on ? '手机访问开启失败：' : '关闭失败：') + ((r && r.reason) || '未知原因')); refreshMobileCard(); return; }
  toast(on ? '手机访问已开启（端口 ' + r.port + '）——令牌填入手机端即可访问 ✓' : '手机访问已关闭——服务已停止');
  refreshMobileCard();
}
async function saveMobileBind(bind) {
  const r = await saveCall(() => window.keepsake.mobileSetBind(bind));
  if (!r || !r.ok) { toast('监听范围保存失败：' + ((r && r.reason) || '未知原因')); refreshMobileCard(); return; }
  toast(bind === 'lan' ? '已切换为局域网监听——同一 Wi-Fi 下设备可直接访问，务必保管好令牌' : '已切换为仅本机监听');
  refreshMobileCard();
}
async function mobileRenewNow() {
  if (!confirm('生成新访问令牌？\n旧令牌立即失效（已连接的手机端需要重新填入）。')) return;
  const r = await saveCall(() => window.keepsake.mobileRenewToken(false), { noRetry: true });   // 明文只显示一次：不得成为「重试保存」目标
  if (!r || !r.ok || !r.token) { toast('令牌生成失败：' + ((r && r.reason) || '未知原因')); return; }
  const box = $('mobileTokenBox');
  if (box) { box.textContent = r.token; box.style.display = 'inline-block'; box.style.opacity = '1'; }
  toast('新令牌已生成——只显示这一次，立即填入手机端');
  refreshMobileCard();
}
async function refreshMobileCard() {
  const s = await window.keepsake.mobileState();
  const chk = $('mobileOnChk');
  if (chk) chk.checked = !!s.on;
  const sel = $('mobileBindSel');
  if (sel) sel.value = s.bind || 'loopback';
  const txt = $('mobileStateTxt');
  if (txt) txt.textContent = s.on
    ? (s.running ? '运行中 · ' + (s.bind === 'lan' ? '0.0.0.0' : '127.0.0.1') + ':' + s.port : '已开启但未监听（重启应用或重新开关）')
    : '默认关闭——未监听任何端口';
  const tb = $('mobileTokenBox'); if (tb && !tb.textContent) { tb.textContent = '生成后显示在这里（只显示一次）'; tb.style.display = 'inline-block'; }
  const meta = $('mobileMeta');
  if (meta) meta.textContent = s.running
    ? '监听 ' + (s.bind === 'lan' ? '0.0.0.0（局域网可访问）' : '127.0.0.1（仅本机）') + ':' + s.port + (s.hasToken ? ' · 令牌已生成' : ' · 尚无令牌（点「生成新令牌」）')
    : (s.hasToken ? '服务未运行 · 令牌已存在（开关开启后生效）' : '服务未运行');
}
refreshMobileCard();

// ===== V09-03 同步（元数据）：目标配置 + 立即同步 + 冲突报告 =====
function syncKindChanged() {
  const k = ($('syncKindSel') || {}).value || 'local';
  const lr = $('syncLocalRow'), dr = $('syncDavRow'), ur = $('syncUserRow');
  if (lr) lr.style.display = k === 'local' ? '' : 'none';
  if (dr) dr.style.display = k === 'webdav' ? '' : 'none';
  if (ur) ur.style.display = k === 'webdav' ? '' : 'none';
}
async function refreshSyncCard() {
  try {
    const s = await window.keepsake.syncState();
    const kind = (s && s.kind) || 'local';
    const ks = $('syncKindSel'); if (ks) ks.value = kind;
    const di = $('syncDirInput'); if (di && !di.value) di.value = s.dir || '';
    const ui = $('syncUrlInput'); if (ui && !ui.value) ui.value = s.url || '';
    const un = $('syncUserInput'); if (un && !un.value) un.value = s.username || '';
    const ps = $('syncPolicySel'); if (ps) ps.value = s.conflictPolicy || 'merge';
    const txt = $('syncStateTxt');
    if (txt) txt.textContent = (s.last ? ('上次同步：' + new Date(s.last.at).toLocaleString() + '（冲突 ' + (s.last.conflicts || 0) + '）') : '尚未同步过');
    syncKindChanged();
  } catch (e) {}
}
async function saveSyncTarget() {
  const kind = ($('syncKindSel') || {}).value || 'local';
  const patch = { kind: kind };
  if (kind === 'local') patch.dir = (($('syncDirInput') || {}).value || '').trim();
  else {
    patch.url = (($('syncUrlInput') || {}).value || '').trim();
    patch.username = (($('syncUserInput') || {}).value || '').trim();
    const pw = (($('syncPassInput') || {}).value || '').trim();
    if (pw) patch.password = pw;   // 留空 = 不改密码（避免把密码抹掉）
  }
  patch.conflictPolicy = ($('syncPolicySel') || {}).value || 'merge';
  const r = await saveCall(() => window.keepsake.syncConfigure(patch));
  if (!r || !r.ok) { toast('同步目标保存失败：' + ((r && r.reason) || '未知原因')); return; }
  toast('同步目标已保存');
  refreshSyncCard();
}
async function runSyncNow() {
  const rep = $('syncReport');
  if (rep) rep.textContent = '同步中…';
  const r = await saveCall(() => window.keepsake.syncRun({}));
  if (!r || !r.ok) {
    toast('同步失败：' + ((r && r.reason) || '未知原因'));
    if (rep) rep.textContent = '同步失败：' + ((r && r.reason) || '未知原因');
    return;
  }
  const lines = ['同步完成：条目 ' + r.entries + ' 个 · 拉取 ' + (r.pulled || 0) + ' · 推送 ' + (r.pushed || 0) + ' · ' + (r.conflictSummary || '无冲突')];
  for (const c of (r.conflicts || [])) lines.push('· ' + c.key + ' ' + c.field + '：' + c.reason);
  if (rep) rep.textContent = lines.join('\n');
  toast('同步完成' + (r.conflicts && r.conflicts.length ? '（' + r.conflicts.length + ' 处冲突，详见卡片）' : ''));
  refreshSyncCard();
}
refreshSyncCard();

// V08：软件内保存浏览器插件包（zip）——随包 extension/ 现场打包，不用去 GitHub
async function downloadExtensionPkg() {
  try {
    const r = await window.keepsake.bridgeDownloadExt();
    if (!r || r.ok === false) { if (r && r.canceled) return; toast('插件包保存失败：' + ((r && r.reason) || '未知原因')); return; }
    toast('插件包已保存：' + r.file + '（解压后到 chrome://extensions 开开发者模式 → 加载解压缩的扩展）', { kind: 'ok' });
  } catch (e) { toast('插件包保存失败：' + ((e && e.message) || e)); }
}

async function saveCookieBrowser() {
  const r = await saveCall(() => window.keepsake.settingsSetCookieBrowser($('cookieBrowserSel').value));
  if (saveFailed(r)) { refreshCookieUI(); return; }
  if (r.warning) { toast(r.warning); refreshCookieUI(); return; }
  toast(r.cookieBrowser ? '已切换：自动读取 ' + r.cookieBrowser + ' 登录态 ✓' : '已关闭浏览器直读（用 cookies.txt）✓');
  refreshCookieUI();
}
// 图站任务自动打包 CBZ
async function saveAutoCbz(on) {
  const r = await saveCall(() => window.keepsake.settingsSetCbz(on));
  if (saveFailed(r)) return;
  toast(on ? '已开启：图站下载完成自动打包 .cbz 漫画册 ✓' : '已关闭漫画册自动打包');
}
// 媒体库兼容模式：视频完成写 nfo/poster/fanart sidecar（默认关）
async function saveMediaLib(on) {
  const r = await saveCall(() => window.keepsake.settingsSetMediaLib(on));
  if (saveFailed(r)) return;
  toast(on ? '已开启：新视频完成自动生成 nfo + 海报（Emby/Jellyfin 免刮削）✓' : '已关闭媒体库兼容模式');
}
// B站弹幕转 ASS（默认开：弹幕不可补采）
async function saveDanmaku(on) {
  const r = await saveCall(() => window.keepsake.settingsSetDanmaku(on));
  if (saveFailed(r)) return;
  toast(on ? '已开启：B站视频完成自动生成弹幕 .ass 字幕轨 ✓' : '已关闭弹幕转字幕');
}
// 自动字幕总开关：抓官方字幕 + 无字幕兜底本地转写
async function saveAutoSubtitle(on) {
  const r = await saveCall(() => window.keepsake.settingsSetAutoSubtitle(on));
  if (saveFailed(r)) return;
  toast(on ? '已开启：新视频自动抓字幕，无字幕则本地转写 ✓' : '已关闭自动字幕');
}
// 双语字幕保留选项：生成后按选择清理未保留版本，默认全部保留
async function saveSrtKeep(keep) {
  const r = await saveCall(() => window.keepsake.settingsSetSrtKeep(keep));
  if (saveFailed(r)) return;
  const names = { all: '全部保留', bilingual: '只留双语版', zh: '只留中文版', original: '只留原文' };
  if ($('srtKeepSel')) $('srtKeepSel').value = r.srtKeep;
  if ($('transSrtKeep')) $('transSrtKeep').value = r.srtKeep;
  toast('双语字幕保留已设为：' + (names[r.srtKeep] || r.srtKeep) + ' ✓');
}
// 归档后自动 AI 总结（默认关）：有文本源才跑，产物 .ai.md
async function saveAutoSummary(on) {
  const r = await saveCall(() => window.keepsake.settingsSetAutoSummary(on));
  if (saveFailed(r)) return;
  toast(on ? '已开启：新归档自动生成 .ai.md 摘要（需已配 AI 接口）' : '已关闭自动 AI 总结');
}
// AI 写阅读器大纲标题与摘要（V08-05，默认关）：开启后生成时间戳大纲时用 AI 改写每段标题/摘要，失败自动回退规则式
async function saveReaderAiOutline(on) {
  const r = await saveCall(() => window.keepsake.settingsSetReaderAiOutline(on));
  if (saveFailed(r)) return;
  toast(on ? '已开启：生成时间戳大纲时由 AI 写标题与摘要（需已配 AI 接口，失败回退规则式）' : '已关闭：大纲标题与摘要用规则式');
}
// 截图/封面 OCR（V08-03a，默认开）：本地识别图片文字加入全文搜索；关闭后图片文字不参与搜索
async function saveOcr(on) {
  const r = await saveCall(() => window.keepsake.settingsSetOcr(on));
  if (saveFailed(r)) return;
  toast(on ? '已开启截图 OCR：扫描后后台识别图片文字并加入全文搜索 ✓' : '已关闭截图 OCR：图片文字不再进入搜索');
}
// 说话人分离（V08-03b，默认关）：开启时主进程探测本机 FunASR；未装只提示不阻断保存
async function saveDiarize(on) {
  const r = await saveCall(() => window.keepsake.settingsSetDiarize(on));
  if (saveFailed(r)) return;
  if (!on) { toast('已关闭说话人分离：新转写不再自动分离'); return; }
  if (r && r.probe && r.probe.ok === false) toast('已开启，但本机暂不可用：' + String((r.probe.reason || '未检测到 FunASR')).slice(0, 90), { kind: 'warn' });
  else toast('已开启说话人分离：转写完成后自动区分说话人，字幕工作台可改名/标注 ✓');
}
// 剪贴板监听（复制链接自动填输入框，不自动入队）
async function saveClipboardWatch(on) {
  const r = await saveCall(() => window.keepsake.settingsSetClipboardWatch(on));
  if (saveFailed(r)) return;
  toast(on ? '已开启：复制链接后自动填入输入框 ✓' : '已关闭剪贴板监听');
}
async function saveProxy() {
  const r = await saveCall(() => window.keepsake.settingsSetProxy($('proxyInput').value));
  if (saveFailed(r)) return;
  toast(r.proxy ? '代理已保存 ✓ 新任务立即生效' : '代理已清除');
}
async function saveNotify() {
  const r = await saveCall(() => window.keepsake.setNotify({ on: $('notifyChk').checked, mode: $('notifyModeSel').value }));
  if (saveFailed(r)) return;
  toast($('notifyChk').checked ? ($('notifyModeSel').value === 'batch' ? '已设为：全部完成后统一通知' : '已设为：每个任务完成即通知') : '已关闭下载完成通知');
}
// 开机自启动（用户反馈）：注册系统 login item；未完成任务开机自动续跑
async function saveAutoStart() {
  const on = $('autoStartChk').checked;
  const r = await saveCall(() => window.keepsake.setAutoStart(on));
  if (!r || r.ok === false) { $('autoStartChk').checked = !on; return toast('自启动设置失败：' + ((r && r.reason) || '未知原因')); }
  toast(on ? '已开启开机自启动 ✓（开机自动运行，继续订阅检查与未完成任务）' : '已关闭开机自启动');
}
// 手机推送（2026-12-04 通知渠道增强）：渠道切换换输入行/占位符；token 留空=不更新已存密文
function nrEnableUi() {   // 手机推送关闭时子控件全部禁用，避免改了不生效的死控件
  const on = $('nrEnableChk').checked;
  for (const id of ['nrChannelSel','nrTokenInput','nrWebhookInput','nrEvGone','nrEvSubNew','nrEvQueueDone','nrEvSubPaused','nrEvBackupFailed','nrEvDiskDown','nrEvQuotaFull','nrEvHealthBad','nrTestBtn','nrTokenClearBtn','nrWebhookClearBtn','nrQuietFrom','nrQuietTo','nrMailHost','nrMailPort','nrMailSecure','nrMailUser','nrMailFrom','nrMailPass','nrMailTo','nrMailPassClearBtn']) { const el = $(id); if (el) el.disabled = !on; }
}
// V07-05：七渠道显隐 + Token 栏语义提示随渠道切换
function nrChannelUi() {
  const ch = $('nrChannelSel').value;
  const tokenHide = ch === 'webhook' || ch === 'smtp';
  $('nrTokenRow').style.display = tokenHide ? 'none' : '';
  $('nrWebhookRow').style.display = (ch === 'webhook' || ch === 'dingtalk') ? '' : 'none';
  $('nrMailRow').style.display = ch === 'smtp' ? '' : 'none';
  const ph = {
    serverchan: 'Server酱 SendKey（sct.ftqq.com 申请）',
    pushplus: 'PushPlus token（pushplus.plus 申请）',
    telegram: '格式：botToken|chatId（@BotFather 建 bot；chatId 问 @userinfobot）',
    bark: 'Bark device key（App 内复制）',
    dingtalk: '加签密钥 SEC…（可选；留空=机器人安全设置为自定义关键词）',
  }[ch] || 'Token';
  $('nrTokenInput').placeholder = ph;
}
async function saveNotifyRemote(clear) {
  // 复审 P2：未改动的密钥不传（token 不回显、webhook 掩码回显，空串曾被误当清空）；
  // 只有填了新值才传 token/webhookUrl，只有显式点清除按钮才传 clearToken/clearWebhook。
  const cfg = {
    enable: $('nrEnableChk').checked,
    channel: $('nrChannelSel').value,
    events: { gone: $('nrEvGone').checked, subNew: $('nrEvSubNew').checked, queueDone: $('nrEvQueueDone').checked, subPaused: $('nrEvSubPaused').checked, backupFailed: $('nrEvBackupFailed').checked, diskDown: $('nrEvDiskDown').checked, quotaFull: $('nrEvQuotaFull').checked, healthBad: $('nrEvHealthBad').checked },
    // V07-05：静音时段（空串=不静音）+ SMTP 邮件字段
    quietFrom: ($('nrQuietFrom').value || '').trim(),
    quietTo: ($('nrQuietTo').value || '').trim(),
    mail: {
      host: ($('nrMailHost').value || '').trim(),
      port: Number(($('nrMailPort').value || '').trim()) || 0,
      secure: $('nrMailSecure').checked,
      user: ($('nrMailUser').value || '').trim(),
      from: ($('nrMailFrom').value || '').trim(),
      to: ($('nrMailTo').value || '').trim(),
    },
  };
  const _tok = $('nrTokenInput').value.trim();
  if (_tok) cfg.token = _tok;
  const _hook = $('nrWebhookInput').value.trim();
  if (_hook && !_hook.includes('…')) cfg.webhookUrl = _hook;
  const _mp = $('nrMailPass').value;
  if (_mp) cfg.mail.pass = _mp;
  if (clear && clear.clearToken) cfg.clearToken = true;
  if (clear && clear.clearWebhook) cfg.clearWebhook = true;
  if (clear && clear.clearMailPass) cfg.mail.clearPass = true;
  nrEnableUi();
  const r = await saveCall(() => window.keepsake.settingsSetNotifyRemote(cfg));
  if (saveFailed(r)) return r;   // 夜审计⑪：回传结果，调用方（测试推送）据此停手
  toast(clear && clear.clearToken ? '已存 Token 已清除' : clear && clear.clearWebhook ? '已存 Webhook 已清除'
    : clear && clear.clearMailPass ? '已存邮箱密码已清除'
    : $('nrEnableChk').checked ? '手机推送已开启 ✓（配置后点「发送测试推送」验证）' : '手机推送已关闭');
  $('nrTokenInput').value = '';   // 密文不回显，清输入防误认为明文未存
  $('nrMailPass').value = '';
  if (clear && clear.clearToken && $('nrTokenClearBtn')) $('nrTokenClearBtn').style.display = 'none';
  if (clear && clear.clearWebhook) { $('nrWebhookInput').value = ''; if ($('nrWebhookClearBtn')) $('nrWebhookClearBtn').style.display = 'none'; }
  if (clear && clear.clearMailPass && $('nrMailPassClearBtn')) $('nrMailPassClearBtn').style.display = 'none';
  return r;
}
async function testNotifyPush() {
  // 夜审计⑪：保存失败必须停手——旧实现不理结果，拿旧配置测出「已送达」谎报新配置可用
  const saved = await saveNotifyRemote();
  if (!saved || saved.ok === false) { toast('配置保存失败，未发送测试推送（避免拿旧配置误报送达）'); return; }
  toast('测试推送发送中…');
  const r = await window.keepsake.notifyTestPush();
  toast(r && r.ok ? '测试推送已送达 ✓ 请看手机' : '推送失败：' + ((r && r.reason) || '未知原因') + ((r && r.skipped) ? '（未开启或事件关闭时不发）' : ''));
}
// ===== V07-01 W2：备份与恢复（设置卡 + 恢复向导） =====
// 与主进程 backup:* 通道对接：保存配置 / 立即备份 / 列表 / 校验 / 恢复向导（校验 → 选目标+勾选确认 → 执行+结果）。
let _bkBusy = false;      // 备份任务进行中（防连点）
let _bkList = [];         // 最近一次 backup:list 结果（按钮按索引取用，避免把路径拼进内联 JS）
let _bkWizard = null;     // 恢复向导状态 { backupDir, verified, manifest, errors, reason, targetDir, acked, running, prog, pct, result }
function _bkFmtBytes(n) { const v = Number(n) || 0; if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB'; if (v >= 1024) return (v / 1024).toFixed(1) + ' KB'; return v + ' B'; }
function _bkFmtTime(iso) { if (!iso) return '时间未知'; const d = new Date(iso); return isNaN(d.getTime()) ? String(iso) : d.toLocaleString('zh-CN', { hour12: false }); }
function _bkProgPhase(op, phase) {
  const map = op === 'restore'
    ? { verify: '校验备份包', stage: '复制到暂存区并复核', rollback: '建立回滚点', switch: '切换到恢复目录', recheck: '复核恢复结果', done: '完成' }
    : { prepare: '准备', copy: '复制文件', db: '快照数据库', verify: '自检备份', rotate: '轮转旧备份', done: '完成' };
  return map[phase] || phase || '处理中';
}
function _bkProgPct(d) { return (d && d.total > 0) ? Math.max(2, Math.min(100, Math.round(d.current / d.total * 100))) : 8; }
function _bkShowProg(op, d) {
  const wrap = $('bkProg'), bar = $('bkProgBar'), txt = $('bkProgTxt');
  if (!wrap) return;
  if (d && d.phase === 'done') { wrap.style.display = 'none'; return; }
  wrap.style.display = 'block';
  const label = _bkProgPhase(op, d && d.phase);
  if (txt) txt.textContent = label + ((d && d.total > 0) ? ` ${d.current}/${d.total}` : '…');
  if (bar) bar.style.width = _bkProgPct(d) + '%';
}
if (window.keepsake && window.keepsake.onBackupProgress) {
  window.keepsake.onBackupProgress(d => {
    try {
      _bkShowProg(d && d.op, d);
      if (_bkWizard && _bkWizard.running) {   // 恢复向导运行中：只更新进度节点，不整块重绘（避免按钮焦点丢失）
        const w = _bkWizard;
        w.pct = _bkProgPct(d);
        w.prog = _bkProgPhase('restore', d && d.phase) + ((d && d.total > 0) ? ` ${d.current}/${d.total}` : '…');
        const txt = $('bkWizProgTxt'), bar = $('bkWizProgBar');
        if (txt) txt.textContent = w.prog;
        if (bar) bar.style.width = w.pct + '%';
      }
    } catch (e) { /* 进度渲染失败不影响主进程任务 */ }
  });
}
async function saveBackupSettings() {
  const dir = (($('bkDirInput') && $('bkDirInput').value) || '').trim();
  const rawKeep = parseInt(($('bkKeepInput') && $('bkKeepInput').value) || '', 10);
  const cfg = { dir, keepN: Number.isFinite(rawKeep) ? rawKeep : 5, includeMedia: !!($('bkIncMedia') && $('bkIncMedia').checked), includeAsr: !!($('bkIncAsr') && $('bkIncAsr').checked), includeThumbs: !!($('bkIncThumbs') && $('bkIncThumbs').checked) };
  const r = await window.keepsake.backupSetConfig(cfg).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('备份设置保存失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return r; }
  if ($('bkDirInput')) $('bkDirInput').value = r.backupDir || '';
  if ($('bkKeepInput')) $('bkKeepInput').value = r.backupRetentionCount;
  toast('备份设置已保存 ✓', { kind: 'ok' });
  loadBackupList();
  return r;
}
async function pickBackupDir() {
  const r = await window.keepsake.backupPickDir('backupRoot').catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { if (!(r && r.cancel)) toast('选择目录失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  if ($('bkDirInput')) $('bkDirInput').value = r.path || '';
  toast('已填入备份目录，点「保存备份设置」后生效');
}
async function loadBackupList() {
  const host = $('bkList'); if (!host || !window.keepsake.backupList) return;
  const r = await window.keepsake.backupList().catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { _bkList = []; host.innerHTML = '<div class="note">读取备份列表失败：' + esc((r && r.reason) || '未知原因') + '</div>'; return; }
  const eff = $('bkEffective'); if (eff) eff.textContent = '当前生效备份目录：' + (r.destRoot || '') + ((r.warnings && r.warnings.length) ? '（' + r.warnings.join('；') + '）' : '');
  _bkList = Array.isArray(r.backups) ? r.backups : [];
  if (!_bkList.length) { host.innerHTML = '<div class="note">还没有备份。配置好上方选项后点「立即备份」创建第一份。</div>'; return; }
  host.innerHTML = _bkList.map((b, i) => {
    const t = b.totals || {};
    return '<div class="row" style="align-items:center;gap:8px;padding:6px 0;border-top:1px solid var(--line)">'
      + '<div style="flex:1;min-width:0"><b>' + esc(_bkFmtTime(b.createdAt)) + '</b>'
      + (b.label ? ' · ' + esc(b.label) : '')
      + ' <span class="tag ' + (b.manifestOk ? 'ok' : 'warn') + '">' + (b.manifestOk ? '完好' : '包损坏') + '</span>'
      + '<div class="note" style="margin:2px 0 0">' + (Number(t.files) || 0) + ' 个文件 · ' + _bkFmtBytes(t.bytes) + ' · ' + esc(b.dir || '') + '</div></div>'
      + '<button type="button" class="btn-mini" onclick="verifyBackupUi(' + i + ')">校验</button>'
      + '<button type="button" class="btn-mini" style="color:var(--acc2)" onclick="openRestoreWizard(' + i + ')">恢复…</button>'
      + '</div>';
  }).join('');
}
async function doBackupNow() {
  if (_bkBusy) return;
  const btn = $('bkNowBtn'), res = $('bkResult');
  _bkBusy = true; if (btn) btn.disabled = true;
  if (res) res.textContent = '备份中…';
  try {
    const r = await window.keepsake.backupCreate({}).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
    const reason = (r && r.reason) || '';
    if (r && r.ok) {
      const t = r.totals || {};
      if (res) res.textContent = '备份完成 ✓ ' + (Number(t.files) || 0) + ' 个文件（' + _bkFmtBytes(t.bytes) + '，含 ' + (Number(t.dbFiles) || 0) + ' 个数据库）· ' + (r.backupDir || '') + ((r.warnings && r.warnings.length) ? ' · 提示：' + r.warnings.join('；') : '');
      toast('备份完成 ✓（' + (Number(t.files) || 0) + ' 文件 · ' + _bkFmtBytes(t.bytes) + '）— ' + (r.backupDir || '见列表最新一项'), { kind: 'ok' });
    } else {
      if (res) res.textContent = '备份失败：' + (reason || '未知原因');
      // 失败的 toast/系统通知/手机推送由主进程统一发出（避免前台双重 toast）；仅「已有任务进行中」这类未通知的拒绝在这里提示
      if (/进行中/.test(reason)) toast('备份失败：' + reason, { kind: 'err' });
    }
    loadBackupList();
  } finally {
    _bkBusy = false; if (btn) btn.disabled = false;
    if ($('bkProg')) $('bkProg').style.display = 'none';
  }
}
// 入参可为列表索引（按钮用，路径不经内联 JS）或备份包目录字符串（兼容直接调用）
function _bkDirArg(arg) { return typeof arg === 'number' ? ((_bkList[arg] && _bkList[arg].dir) || '') : String(arg || ''); }
async function verifyBackupUi(i) {
  const dir = _bkDirArg(i); if (!dir) { toast('列表已刷新，请重试'); return null; }
  toast('正在校验备份包…', { kind: 'run' });
  const r = await window.keepsake.backupVerify(dir).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  const res = $('bkResult');
  if (r && r.ok) {
    const m = r.manifest || {}; const t = m.totals || {};
    if (res) res.textContent = '校验通过 ✓（' + _bkFmtTime(m.createdAt) + ' 的备份 · ' + (Number(t.files) || 0) + ' 个文件 · ' + _bkFmtBytes(t.bytes) + '）';
    toast('备份包校验通过 ✓', { kind: 'ok' });
  } else {
    const errs = Array.isArray(r && r.errors) ? r.errors : [];
    const head = (r && r.reason) || '未知原因';
    if (res) res.textContent = '校验未通过：' + head + (errs.length ? ' —— ' + errs.slice(0, 5).map(e => (e.path || '') + ' ' + (e.reason || '')).join('；') : '');
    toast('备份包校验未通过：' + head, { kind: 'err' });
  }
  return r;
}
// ---- 恢复向导（3 步）：① 校验备份包 ② 选恢复目标 + 勾选确认 ③ 执行并展示结果/回滚点/切换指引 ----
function _bkWizardOpen(w) {
  _bkWizard = w;
  openModal('恢复向导 · 从备份包恢复', '<div id="bkWizBody"></div>');
  _bkWizardRender();
  _bkWizardVerify();
}
function openRestoreWizard(i) {
  const dir = _bkDirArg(i); if (!dir) { toast('列表已刷新，请重试'); return; }
  _bkWizardOpen({ backupDir: dir, verified: false, manifest: null, errors: [], reason: '', targetDir: '', acked: false, running: false, prog: '', pct: 8, result: null });
}
async function pickRestorePackage() {
  const p = await window.keepsake.backupPickDir('restoreSource').catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!p || !p.ok) { if (!(p && p.cancel)) toast('选择备份包失败：' + ((p && p.reason) || '未知原因'), { kind: 'err' }); return; }
  _bkWizardOpen({ backupDir: p.path || '', verified: false, manifest: null, errors: [], reason: '', targetDir: '', acked: false, running: false, prog: '', pct: 8, result: null });
}
async function _bkWizardVerify() {
  const w = _bkWizard; if (!w) return;
  const r = await window.keepsake.backupVerify(w.backupDir).catch(e => ({ ok: false, reason: String(e && e.message || e), errors: [] }));
  if (_bkWizard !== w) return;   // 用户已关闭或换了备份包
  w.verified = !!(r && r.ok);
  w.reason = (r && r.reason) || '';
  w.manifest = (r && r.manifest) || null;
  w.errors = (r && Array.isArray(r.errors)) ? r.errors : [];
  _bkWizardRender();
}
function _bkWizardRender() {
  const w = _bkWizard; if (!w) return;
  const host = $('bkWizBody'); if (!host) return;
  if (w.running && $('bkWizProgTxt')) {   // 运行中只刷新进度条文本
    const txt = $('bkWizProgTxt'), bar = $('bkWizProgBar');
    if (txt) txt.textContent = w.prog || '正在恢复…';
    if (bar) bar.style.width = (w.pct || 8) + '%';
    return;
  }
  const m = w.manifest || {}; const t = m.totals || {};
  let body = '';
  if (w.result) {
    const rr = w.result;
    if (rr.ok) {
      const t2 = rr.restored || {}; const rb = rr.rollback || {};
      body = '<div><b style="color:var(--acc2)">恢复完成 ✓</b> ' + (Number(t2.files) || 0) + ' 个文件（' + _bkFmtBytes(t2.bytes) + '）</div>'
        + '<div class="note" style="margin:6px 0 0">恢复位置：' + esc(w.targetDir) + '</div>'
        + (rb.userDataDir ? '<div class="note" style="margin:4px 0 0">回滚点（原内容）：' + esc(rb.userDataDir) + '</div>' : '')
        + (rb.outDir ? '<div class="note" style="margin:4px 0 0">归档目录回滚点：' + esc(rb.outDir) + '</div>' : '')
        + ((rr.warnings && rr.warnings.length) ? '<div class="note" style="margin:4px 0 0">提示：' + esc(rr.warnings.join('；')) + '</div>' : '')
        + '<div class="note" style="margin:8px 0 0">如需使用恢复后的数据：退出 Keepsake → 将当前数据目录改名保留 → 把恢复后的目录内容移到当前数据目录位置 → 重新启动。当前界面不会自动切换。</div>'
        + '<div style="text-align:right;margin-top:10px"><button class="btn-mini" type="button" onclick="closeModal()">关闭</button></div>';
    } else {
      body = '<div><b style="color:var(--err,#d33)">恢复失败</b>：' + esc(rr.reason || '未知原因') + '</div>'
        + '<div class="note" style="margin:6px 0 0">失败已由主进程通过前台提示/系统通知/手机推送告知。</div>'
        + '<div style="text-align:right;margin-top:10px"><button class="btn-mini" type="button" onclick="wizardRetry()">返回重试</button> <button class="btn-mini" type="button" onclick="closeModal()">关闭</button></div>';
    }
  } else if (!w.verified) {
    const waiting = !w.reason && !(w.errors && w.errors.length);
    const errs = (w.errors || []).slice(0, 6).map(e => '<li>' + esc((e.path || '') + ' ' + (e.reason || '')) + '</li>').join('');
    body = '<div>备份包：<code>' + esc(w.backupDir) + '</code></div>'
      + (waiting ? '<div class="note" style="margin:8px 0 0">正在校验备份包…</div>'
        : '<div class="note" style="margin:8px 0 0">校验未通过：' + esc(w.reason || '未知原因') + '</div>' + (errs ? '<ul class="note">' + errs + '</ul>' : ''))
      + '<div style="text-align:right;margin-top:10px"><button class="btn-mini" type="button" onclick="closeModal()">关闭</button></div>';
  } else {
    const ready = !!w.targetDir && !!w.acked && !w.running;
    body = '<div><b>1 · 备份包已校验 ✓</b> <span class="note">' + esc(_bkFmtTime(m.createdAt)) + (m.label ? ' · ' + esc(m.label) : '') + ' · ' + (Number(t.files) || 0) + ' 个文件（' + _bkFmtBytes(t.bytes) + '，' + (Number(t.dbFiles) || 0) + ' 个数据库）</span></div>'
      + '<div style="margin-top:10px"><b>2 · 选择恢复位置</b> <button class="btn-mini" type="button" id="bkPickTargetBtn" onclick="wizardPickTarget()"' + (w.running ? ' disabled' : '') + '>选择恢复位置…</button>'
      + (w.targetDir ? '<div class="note" style="margin:4px 0 0">恢复目标：' + esc(w.targetDir) + '</div>' : '<div class="note" style="margin:4px 0 0">请选一个新文件夹（不要选正在使用的数据目录或下载目录）。</div>') + '</div>'
      + '<div class="row" style="margin-top:10px;align-items:flex-start"><input type="checkbox" id="bkRestoreAck" ' + (w.acked ? 'checked' : '') + (w.running ? ' disabled' : '') + ' onchange="wizardSetAck(this.checked)"><span class="note">我知道：所选文件夹将写入恢复数据；若文件夹非空，现有内容会先被移到同级的 <code>.rollback-*</code> 目录作为回滚点；不会覆盖当前正在使用的数据目录。</span></div>'
      + (w.running ? '<div style="margin-top:10px"><div style="height:6px;border-radius:var(--r-xs);background:var(--panel2);overflow:hidden"><i id="bkWizProgBar" style="display:block;height:100%;width:' + (w.pct || 8) + '%;background:var(--acc2);transition:width .2s"></i></div><div class="note" id="bkWizProgTxt" style="margin:4px 0 0">' + esc(w.prog || '正在恢复…') + '</div></div>' : '')
      + '<div style="text-align:right;margin-top:10px"><button class="btn-mini" type="button" onclick="closeModal()"' + (w.running ? ' disabled' : '') + '>取消</button> <button class="ks-btn pri" type="button" id="bkRestoreGoBtn" onclick="wizardStartRestore()"' + (ready ? '' : ' disabled') + '>开始恢复</button></div>';
  }
  host.innerHTML = body;
}
async function wizardPickTarget() {
  const w = _bkWizard; if (!w || w.running) return;
  const p = await window.keepsake.backupPickDir('restoreTarget').catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (_bkWizard !== w) return;
  if (!p || !p.ok) { if (!(p && p.cancel)) toast('选择恢复位置失败：' + ((p && p.reason) || '未知原因'), { kind: 'err' }); _bkWizardRender(); return; }
  w.targetDir = p.path || ''; w.acked = false; _bkWizardRender();
}
function wizardSetAck(on) { const w = _bkWizard; if (!w || w.running) return; w.acked = !!on; _bkWizardRender(); }
async function wizardStartRestore() {
  const w = _bkWizard; if (!w || w.running) return;
  if (!w.targetDir || !w.acked) { toast('请先选择恢复位置并勾选确认'); return; }
  w.running = true; w.pct = 8; w.prog = '准备恢复…'; _bkWizardRender();
  const r = await window.keepsake.backupRestore({ backupDir: w.backupDir, targetUserDataDir: w.targetDir, overwrite: true }).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (_bkWizard !== w) return;
  w.running = false; w.result = r || { ok: false, reason: '未知原因' };
  _bkWizardRender();
  try { loadBackupList(); } catch (e) {}
}
function wizardRetry() { const w = _bkWizard; if (!w) return; w.result = null; w.running = false; _bkWizardRender(); }
async function pickOutDir() {
  const r = await window.keepsake.settingsPickDir();
  if (!r.ok) { if (r.reason !== '已取消') toast('更改失败：' + r.reason); return; }
  $('outDirInput').value = r.outDir;
  toast('下载目录已更新 ✓ 新任务将保存到新位置');
  // P2：换目录后媒体库缓存失效重扫（订阅清单不变，无需 loadSubs）
  libDirty = true; scheduleLibRefresh();
}

// ===== V07-02 W3：存储治理（配额/用量/清理预览/保护清单） =====
let _stgLastRule = null;          // 最近一次预览用的规则（执行清理与预览同规则，防止改条件后误删）
let _stgLastPreview = [];         // 最近一次预览的候选（执行清理只删用户勾选确认的，防 TOCTOU）
function _stgRule() {
  const kinds = [];
  if ($('stgKVideo') && $('stgKVideo').checked) kinds.push('video');
  if ($('stgKAudio') && $('stgKAudio').checked) kinds.push('audio');
  if ($('stgKImage') && $('stgKImage').checked) kinds.push('image');
  if ($('stgKArticle') && $('stgKArticle').checked) kinds.push('article');
  const age = parseInt(($('stgAgeDays') && $('stgAgeDays').value) || '0', 10);
  const minSize = parseInt(($('stgMinSize') && $('stgMinSize').value) || '0', 10);
  const rule = { kinds };
  if (Number.isFinite(age) && age > 0) rule.maxAgeDays = age;
  if (Number.isFinite(minSize) && minSize > 0) rule.minSizeMB = minSize;
  if ($('stgHasText') && $('stgHasText').checked) rule.hasText = true;
  return rule;
}
function _stgFmtBytes(n) { const v = Number(n) || 0; if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB'; if (v >= 1024) return (v / 1024).toFixed(1) + ' KB'; return v + ' B'; }
async function loadStorageUsage() {
  if (!window.keepsake.storageUsage) return;
  const r = await window.keepsake.storageUsage().catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  const el = $('stgUsageTxt'); if (!el) return;
  if (!r || !r.ok) { el.textContent = '读取失败：' + ((r && r.reason) || '未知原因'); return; }
  const q = r.quotaMB > 0 ? ('，配额 ' + r.quotaMB + ' MB（已用 ' + Math.round(r.bytes / 1048576) + ' MB' + (r.over ? '，已超限——新任务将挂起' : '') + '）') : '，未设配额';
  el.textContent = (r.exists ? (_stgFmtBytes(r.bytes) + ' / ' + r.files + ' 个文件') : '目录不存在') + q + (r.freeMB != null ? ('，盘剩余 ' + r.freeMB + ' MB') : '');
}
// ---- V07-09 应用回收站 ----
async function loadRecycle() {
  if (!window.keepsake.recycleList) return;
  const r = await window.keepsake.recycleList().catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  const el = $('rcSummaryTxt'); if (!el) return;
  if (!r || !r.ok) { el.textContent = '回收站读取失败：' + ((r && r.reason) || '未知原因'); return; }
  el.textContent = r.items.length
    ? ('回收站 ' + r.items.length + ' 项 / ' + _stgFmtBytes(r.bytes) + '，保留 ' + r.retainDays + ' 天（0=不自动清）。到期自动清入系统回收站兜底。')
    : ('回收站为空。清理的文件先进回收站（保留 ' + r.retainDays + ' 天，0=不自动清），到期清入系统回收站兜底。');
  const inp = $('rcRetainDays'); if (inp && document.activeElement !== inp && r.retainDays != null) inp.value = r.retainDays;
}
async function saveRecycleRetain() {
  const raw = ($('rcRetainDays') && $('rcRetainDays').value) || '';
  const days = Number(String(raw).trim());
  if (!Number.isInteger(days) || days < 0 || days > 3650) { toast('保留期须为 0-3650 的整数天（0=永不自动清理）', { kind: 'err' }); return; }   // 非法输入如实拒绝，不静默归一
  const r = await window.keepsake.settingsSetRecycleRetain(days).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('保留期保存失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  toast('回收站保留期已设为 ' + r.days + ' 天' + (r.days === 0 ? '（永不自动清理）' : '') + ' ✓', { kind: 'ok' });
  loadRecycle();
}
async function openRecycleModal() {
  if (!window.keepsake.recycleList) return;
  const r = await window.keepsake.recycleList().catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('回收站读取失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  const rows = r.items.map(it => {
    const exp = it.expireAt ? new Date(it.expireAt).toLocaleDateString('zh-CN') : '不自动清';
    const noRe = !!it.noRedownload;
    return `<div class="gone-row" style="cursor:default">` +
      `<span class="g-tag" style="color:var(--sem-warn)">已回收</span>` +
      (noRe ? `<span class="g-tag" style="color:var(--acc2)" title="订阅检查/回溯不再自动下载这条内容">不再下载</span>` : '') +
      `<span class="g-title" title="${escHtmlAttr(it.origPath || '')}">${esc(it.origPath || it.name || '')}</span>` +
      `<span class="g-date">${_stgFmtBytes(it.size || 0)} · 删于 ${it.deletedAt ? new Date(it.deletedAt).toLocaleDateString('zh-CN') : ''} · 到期 ${exp}</span>` +
      `<span class="g-ok"><button type="button" class="ks-btn sm" onclick="recycleToggleNoDownload('${escAttr(it.id)}',${noRe ? 'false' : 'true'})">${noRe ? '取消不再下载' : '不再下载'}</button>` +
      `<button type="button" class="ks-btn sm" onclick="recycleRestoreOne('${escAttr(it.id)}')">恢复</button>` +
      `<button type="button" class="ks-btn sm" onclick="recycleRemoveOne('${escAttr(it.id)}')">彻底删</button></span></div>`;
  }).join('');
  openModal('应用回收站 · ' + r.items.length + ' 项（' + _stgFmtBytes(r.bytes) + '）',
    `<div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:8px">清理任务移出的文件在此缓冲（保留 ${r.retainDays} 天，0=不自动清）。恢复回到原路径；被占用/冲突时自动换名不覆盖。到期自动转入系统回收站兜底——彻底删除前任何一步都可找回。点「不再下载」会记住该内容的来源链接：订阅检查/回溯不再把它下回来（彻底删/到期清理后记忆仍在；恢复或取消标记即撤销）。</div>` +
    `<div class="gone-list">${rows || '回收站为空'}</div>` +
    (r.items.length ? `<div style="margin-top:10px"><button type="button" class="ks-btn sm" onclick="recyclePurgeNow()">立即清理已到期</button></div>` : ''));
  loadRecycle();
}
async function recycleRestoreOne(id) {
  const r = await window.keepsake.recycleRestore(id).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('恢复失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  toast('已恢复 ✓' + (r.restoredPath ? ' → ' + r.restoredPath.split(/[\\/]/).pop() : ''), { kind: 'ok' });
  openRecycleModal();
}
async function recycleRemoveOne(id) {
  const r = await window.keepsake.recycleRemoveForever(id).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('彻底删除失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  toast('已彻底删除（转入系统回收站兜底）✓', { kind: 'ok' });
  openRecycleModal();
}
async function recyclePurgeNow() {
  const r = await window.keepsake.recyclePurgeExpired().catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('清理失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  toast(r.purged && r.purged.length ? ('已清理 ' + r.purged.length + ' 项过期文件 ✓') : '没有已到期的项', { kind: 'ok' });
  openRecycleModal();
}
// V08-E1 删除记忆：开/关「不再下载」（主进程负责记忆来源 URL；这里只触发与如实提示）
async function recycleToggleNoDownload(id, on) {
  if (!window.keepsake.recycleSetNoRedownload) return;
  const r = await window.keepsake.recycleSetNoRedownload(id, on === true).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('设置失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  if (on) toast((r.urls && r.urls.length) ? ('已标记不再下载 ✓（记住 ' + r.urls.length + ' 条来源链接）') : '已标记不再下载（此文件无来源记录：对无链接的老文件不生效，仅对有来源记录的内容生效）', { kind: 'ok' });
  else toast('已取消「不再下载」✓（订阅可重新发现这条内容）', { kind: 'ok' });
  openRecycleModal();
}
// V07-10c 一键脱敏诊断包：密钥剔除+路径脱敏由主进程 diagbundle 保证，这里只触发与透出落点
async function exportDiagBundle() {
  if (!window.keepsake.diagExport) return;
  toast('正在生成诊断包…');
  const r = await window.keepsake.diagExport().catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) return toast('诊断包生成失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' });
  toast('诊断包已导出 ✓ ' + (r.path || '') + '（已剔除密钥并脱敏路径，可放心附在反馈里）', { kind: 'ok' });
}
async function saveStorageQuota() {
  const raw = parseInt(($('stgQuotaInput') && $('stgQuotaInput').value) || '0', 10);
  const mb = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  const r = await window.keepsake.settingsSetStorageQuota(mb).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('配额保存失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  toast(mb > 0 ? ('存储配额已设为 ' + mb + ' MB ✓') : '存储配额已关闭（不限）✓', { kind: 'ok' });
  loadStorageUsage();
}
// ---- V07-08b 账号风控设置面板 ----
async function saveRiskCfg() {
  const cfg = {
    rkNightFrom: ($('rkNightFrom') && $('rkNightFrom').value) || '',
    rkNightTo: ($('rkNightTo') && $('rkNightTo').value) || '',
    rkHourCap: Number(($('rkHourCap') && $('rkHourCap').value) || 0),
  };
  const r = await window.keepsake.settingsSetRiskCfg(cfg).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('风控设置保存失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  const p = r.patch || {};
  const parts = [];
  if (p.rkNightFrom !== undefined) parts.push('夜间 ' + p.rkNightFrom + '–' + (p.rkNightTo !== undefined ? p.rkNightTo : (($('rkNightTo') && $('rkNightTo').value) || '?')));
  if (p.rkHourCap !== undefined) parts.push('小时上限 ' + p.rkHourCap + (p.rkHourCap === 0 ? '（不限）' : '/h'));
  toast('风控设置已保存 ✓（' + (parts.join('，') || '无变更') + '）', { kind: 'ok' });
  loadRiskState();
}
async function loadRiskState() {
  const stEl = $('rkStopTxt'), sitesEl = $('rkSitesTxt'), btn = $('rkResumeBtn');
  if (!stEl || !window.keepsake.riskState) return;
  const r = await window.keepsake.riskState().catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { stEl.textContent = '读取失败：' + ((r && r.reason) || '未知原因'); if (btn) btn.style.display = 'none'; return; }
  const st = r.state || {};
  const cooling = (st.sites || []).filter(s => s.cooling);
  if (st.stop) {
    const mins = Math.max(1, Math.ceil((st.stop.remainMs || 0) / 60000));
    stEl.textContent = '⛔ 验证码停手中（第 ' + st.stop.level + ' 档，约 ' + (mins >= 60 ? Math.ceil(mins / 60) + ' 小时' : mins + ' 分钟') + '后自动恢复）';
    if (btn) btn.style.display = '';
  } else {
    stEl.textContent = '✓ 无全站停手';
    if (btn) btn.style.display = 'none';
  }
  if (sitesEl) sitesEl.textContent = cooling.length
    ? ('站点冷却中：' + cooling.map(s => s.host + '（第 ' + s.level + ' 档）').join('、'))
    : (st.hourlyCap > 0 ? ('当前小时已检查 ' + (st.hourCount || 0) + '/' + st.hourlyCap + ' 次') : '');
}
async function riskResumeNow() {
  const r = await window.keepsake.riskResume().catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('恢复失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  toast('已手动恢复：全站停手已清除 ✓（站点自身冷却不受影响）', { kind: 'ok' });
  loadRiskState();
}
async function previewStorageCleanup() {
  if (!window.keepsake.storageCleanupPreview) return;
  const rule = _stgRule();
  if (!rule.kinds.length) { toast('请先勾选至少一种要清理的文件类型'); return; }
  const r = await window.keepsake.storageCleanupPreview(rule).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  const host = $('stgPreview'); if (!host) return;
  _stgLastRule = rule; _stgLastPreview = Array.isArray(r.candidates) ? r.candidates : [];
  if (!r || !r.ok) { host.innerHTML = '<div class="note">预览失败：' + esc((r && r.reason) || '未知原因') + '</div>'; return; }
  if (!$('stgRunBtn')) return;
  $('stgRunBtn').style.display = r.candidateCount > 0 ? '' : 'none';
  if (!r.candidates.length) {
    host.innerHTML = '<div class="note">没有符合条件的候选（共扫到 ' + r.entryCount + ' 个文件' + (r.skippedProtectedCount ? ('，' + r.skippedProtectedCount + ' 个受保护已排除') : '') + '）。预览不物理删，可放心操作。</div>';
    return;
  }
  host.innerHTML = '<div class="note">候选 <b>' + r.candidateCount + '</b> 个文件，合计 <b>' + _stgFmtBytes(r.totalBytes) + '</b>' + (r.skippedProtectedCount ? ('（另有 ' + r.skippedProtectedCount + ' 个受保护文件已排除）') : '') + '。预览不物理删。取消勾选的文件不会删除：</div>'
    + '<label class="row" style="gap:6px;margin:6px 0"><input type="checkbox" id="stgNoRedownload"><span>删除后<b>不再自动下载</b>这些内容（记住来源链接，订阅检查/回溯跳过；对有来源记录的下载生效）</span></label>'
    + '<div style="max-height:260px;overflow:auto;margin-top:6px">'
    + r.candidates.map((f, i) => '<label class="row" style="gap:6px;margin:0 0 2px"><input type="checkbox" class="stg-pick" data-i="' + i + '" checked><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(f.path) + '">' + esc(f.path.split(/[\\\\/]/).pop()) + '</span><span class="note">' + esc(_stgFmtBytes(f.size)) + '</span></label>').join('')
    + '</div>';
}
async function runStorageCleanup() {
  if (!window.keepsake.storageCleanup || !_stgLastRule) return;
  const picks = [...document.querySelectorAll('.stg-pick')];
  if (!picks.length || !_stgLastPreview.length) { toast('请先做清理预览'); return; }
  // 预览列表里取消勾选的 → 加入保护清单（本次与今后都不删）；勾选的才进实删名单
  const keep = [], kill = [];
  for (const c of picks) {
    const i = Number(c.dataset.i); const f = _stgLastPreview[i];
    if (!f) continue;
    if (c.checked) kill.push(f.path); else keep.push(f.path);
  }
  if (!kill.length) { toast('没有勾选要删除的文件'); return; }
  if (keep.length) {
    const r = await window.keepsake.storageSetProtected(keep, []).catch(() => null);
    if (!r || !r.ok) { toast('保护清单保存失败，清理已中止', { kind: 'err' }); return; }
    toast('已把 ' + keep.length + ' 个文件加入保护清单（今后清理都不会碰它们）', { kind: 'ok' });
  }
  const noRe = !!($('stgNoRedownload') && $('stgNoRedownload').checked);
  if (!confirm('确认把所选 ' + kill.length + ' 个文件移入应用回收站？' + (noRe ? '\n并标记「不再下载」：记住其来源链接，后续订阅检查/回溯不再下回来。' : '') + '\n移入后可在回收站保留期内恢复。')) return;
  const r = await window.keepsake.storageCleanup(_stgLastRule, true, kill, { noRedownload: noRe }).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) { toast('清理失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' }); return; }
  const host = $('stgPreview'); if (host) host.innerHTML = '<div class="note">已移入回收站 <b>' + r.deleted.length + '</b> 个文件，释放 <b>' + _stgFmtBytes(r.freedBytes) + '</b>' + (r.failed.length ? ('；失败 ' + r.failed.length + ' 个（占用中的文件下次再试）') : '') + (noRe ? ('；已记住 <b>' + (r.remembered || 0) + '</b> 条来源链接不再下载') : '') + '。</div>';
  $('stgRunBtn').style.display = 'none';
  toast('清理完成：释放 ' + _stgFmtBytes(r.freedBytes), { kind: 'ok' });
  loadStorageUsage();
}

// ===== Cookie 管理 =====
async function loadCookieInfo() {
  try {
    const r = await window.keepsake.cookieInfo();
    const _cd = r.domains || [];
    $('cookieDomains').innerHTML = _cd.length
      ? `<span class="chip2">已存 ${_cd.length} 个站点</span>` + _cd.slice(0,8).map(d => `<span class="chip2">${esc(d)}</span>`).join('')
        + (_cd.length > 8 ? `<details class="cookie-more"><summary>其余 ${_cd.length-8} 个站点（展开查看）</summary><div class="cookie-more-list">${_cd.slice(8).map(d => `<span class="chip2">${esc(d)}</span>`).join('')}</div></details>` : '')
      : '<span class="chip2">（暂无，B 站登录后自动出现 bilibili.com）</span>';
  } catch (e) {}
}
async function importCookies() {
  const r = await window.keepsake.cookieImport();
  if (!r.ok) { if (r.reason !== '已取消') toast('导入失败：' + r.reason); return; }
  toast('Cookie 导入成功 ✓ 共 ' + r.count + ' 条');
  loadCookieInfo();
}
async function openCookieDir() {
  const r = await window.keepsake.cookieOpenDir();
  if (r && !r.ok) toast('打开失败：' + r.reason);
}
// B站 线路/CDN 手动选线（#15）：即时生效，热更新进下载参数
async function saveBiliLine() {
  const r = await saveCall(() => window.keepsake.settingsSetBiliLine($('biliLineSel').value));
  if (saveFailed(r)) return;
  toast(r.biliLine ? ('已设为 B站 线路：' + r.biliLine + ' ✓（新任务生效）') : '已恢复 B站 线路：自动 ✓');
}
// ===== 浏览器登录态一键读取闭环（#12，不做 VSS）=====
// 依据主进程返回的浏览器状态刷新提示与按钮：未选浏览器→整段隐藏；
// 已选→展示按钮，并按「未安装/正在运行(锁文件)/已就绪」给出人话提示（运行时提示里带「已退出？点此一键读取」）
async function refreshCookieUI() {
  const sel = $('cookieBrowserSel').value;
  const row = $('cookieReadRow'); const hint = $('cookieBrowserHint');
  if (!sel) { row.style.display = 'none'; hint.style.display = 'none'; return; }
  row.style.display = 'flex';
  try {
    const st = await window.keepsake.cookieState();
    if (st.warning) {
      hint.style.display = 'block'; hint.style.color = 'var(--warn, #c97a00)';
      hint.textContent = st.warning + '（已退出浏览器？点上方「一键读取并保存登录态」即可把登录态存进 cookies.txt）';
    } else {
      hint.style.display = 'block'; hint.style.color = 'var(--txt2)';
      hint.textContent = '已就绪：点「一键读取并保存登录态」可把 ' + (st.name || sel) + ' 的登录态导出存为 cookies.txt（下载/订阅都能直接用）';
    }
  } catch (e) { hint.style.display = 'none'; }
}
// 一键读取并保存：主进程用 yt-dlp --cookies-from-browser 导出浏览器登录态到现有 cookies.txt
async function readBrowserCookies() {
  const state = $('cookieReadState');
  state.textContent = '读取中…';
  try {
    const r = await window.keepsake.cookieReadBrowser();
    if (!r.ok) { state.textContent = ''; toast('读取失败：' + (r.reason || '未知原因')); return; }
    state.textContent = '✓ 已保存 ' + (r.count || 0) + ' 条';
    toast('浏览器登录态已读取并保存到 cookies.txt ✓');
    loadCookieInfo();
  } catch (e) { state.textContent = ''; toast('读取异常：' + e.message); }
}

// ===== Pixiv OAuth 授权 =====
async function loadPixivState() {
  try {
    const r = await window.keepsake.pixivState();
    const el = $('pixivState');
    if (!el) return;
    el.textContent = r.authorized ? '✓ 已授权' + (r.userName ? '：' + r.userName : '') : '未授权';
    el.style.color = r.authorized ? 'var(--green)' : 'var(--txt2)';
  } catch (e) {}
}
async function pixivAuthorize() {
  toast('已打开 Pixiv 官方登录窗，登录成功后自动完成授权…');
  const r = await window.keepsake.pixivLogin();
  if (r.ok) { toast('Pixiv 授权成功 ✓（' + (r.userName || '已登录') + '）'); loadPixivState(); }
  else if (r.reason !== '已取消') toast('Pixiv 授权失败：' + r.reason);
}

// ===== 订阅 =====
let subsItems = [];
let _goneFilesMap = {};   // subId -> { goneId: [本地文件路径...] }
let _goneFilesKey = {};   // subId -> 缓存键（gone 清单未变则跳过重扫，防 renderSubs 并发重复走查）
// ===== C2 上手清单（侧栏底部四步；状态全走现有数据，不新增后端接口；关后不纠缠）=====
const OBC_OFF_KEY = 'keepsake-obc-off';        // 关闭标记（与 onboarded 同走 localStorage）
const OBC_ENGINE_KEY = 'ks-obc-engine-ok';     // 引擎就绪缓存：probe 要 spawn 三个 exe（~1s），就绪是稳定态只探一次
const OBC_STEPS = [
  { id: 'engine', lb: '下载引擎就绪' },
  { id: 'login',  lb: '登录一个平台', go: 'openLogin()' },
  { id: 'sub',    lb: '添加第一个订阅', go: "libViewGo('subs')" },
  { id: 'back',   lb: '完成第一次回溯' },
];
function dismissOnboard() {
  try { localStorage.setItem(OBC_OFF_KEY, '1'); } catch (e) {}
  const c = $('obCard'); if (c) c.style.display = 'none';
}
async function refreshSideLogin() {
  const el = $('sideLoginTxt'); if (!el) return;
  try { const ls = await window.keepsake.loginState(); el.textContent = ls && ls.loggedIn ? '已登录 B站 · 下载走账号通道' : '未登录 B站（设置里扫码）'; }
  catch (e) { el.textContent = '登录态未知'; }
}
async function renderOnboard() {
  refreshSideLogin();
  const card = $('obCard'); if (!card) return;
  try { if (localStorage.getItem(OBC_OFF_KEY) === '1') return; } catch (e) { return; }
  // ① 引擎就绪
  let stEngine = false;
  try { stEngine = localStorage.getItem(OBC_ENGINE_KEY) === '1'; } catch (e) {}
  if (!stEngine) {
    try {
      const p = await window.keepsake.probe();
      stEngine = !!(p && p.ytDlp && p.ytDlp.ok && p.galleryDl && p.galleryDl.ok && p.ffmpeg && p.ffmpeg.ok);
      if (stEngine) { try { localStorage.setItem(OBC_ENGINE_KEY, '1'); } catch (e) {} }
    } catch (e) {}
  }
  // ② 登录只认明确登录 API；hasCaptured 仅代表归档过内容，不冒充登录成功
  let stLogin = false;
  try { const ls = await window.keepsake.loginState(); stLogin = !!(ls && ls.loggedIn); } catch (e) {}
  // ③ 订阅 / ④ 回溯：subsList 现有数据（lastCheck 只在成功检查后写入）
  let subs = [], stBack = false;
  try {
    subs = await window.keepsake.subsList() || [];
    stBack = subs.some(s => s && s.lastCheck > 0);
  } catch (e) {}
  const done = { engine: stEngine, login: stLogin, sub: subs.length > 0, back: stBack };
  const states = OBC_STEPS.map(s => done[s.id] ? 'done' : '');
  const firstTodo = states.findIndex(s => !s);
  if (firstTodo >= 0) states[firstTodo] = 'now';
  const html = OBC_STEPS.map((s, i) => {
    const cls = states[i] || 'wait';
    const mk = cls === 'done' ? '✓' : cls === 'now' ? '●' : '○';
    return `<div class="obc-i ${cls}"><span class="mk">${mk}</span><span class="lb">${s.lb}</span>${cls === 'now' && s.go ? `<span class="go" onclick="${s.go}">去完成</span>` : ''}</div>`;
  }).join('');
  $('obcItems').innerHTML = html;
  const _doneN = states.filter(x => x === 'done').length;
  const _oc = $('obcCount'); if (_oc) _oc.textContent = ' · ' + _doneN + '/' + OBC_STEPS.length;
  const _ob = $('obcBarFill'); if (_ob) _ob.style.width = Math.round(_doneN / OBC_STEPS.length * 100) + '%';
  card.style.display = 'block';
}
async function loadSubs() {
  subsItems = await window.keepsake.subsList();
  await refreshSubsObservability();
  renderSubs();
  refreshNavCounts();
}
// 侧栏角标常驻刷新（用户反馈：订阅/媒体库不点开就永远显示 0）
function _fmtWhen(ms) {
  if (!ms) return '无记录';
  try { return new Date(ms).toLocaleString(); } catch (e) { return '时间不可用'; }
}
function _fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '不可用';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n, i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value.toFixed(i ? 1 : 0)} ${units[i]}`;
}
async function refreshSubsObservability() {
  const capacityEl = $('subsCapacity');
  try {
    const [statuses, capacity] = await Promise.all([
      window.keepsake.subsGetStatus(),
      window.keepsake.storageGetDownloadCapacity()
    ]);
    const byId = new Map((statuses || []).map(s => [s.id, s]));
    subsItems = subsItems.map(s => ({ ...s, _observability: byId.get(s.id) || null }));
    // 巡检 KPI「磁盘余量」格的数据源（renderDash 同步渲染，只能读缓存）
    window._dlCapacity = capacity || null;
    try { if (typeof renderDash === 'function' && libData) renderDash(); } catch (e) {}
    if (!capacityEl) return;
    const capBar = $('capBar'), capFill = $('capBarFill'), capPill = $('capPill'), capTh = $('capThreshold');
    if (!capacity || !capacity.available) {
      capacityEl.textContent = `下载目录容量暂不可用 · ${capacity && capacity.unavailableReason ? capacity.unavailableReason : '查询失败'} · 查询时间 ${capacity && capacity.measuredAt ? _fmtWhen(capacity.measuredAt) : '未知'}`;
      if (capBar) capBar.hidden = true; if (capPill) capPill.innerHTML = '';
    } else {
      capacityEl.textContent = `已用 ${_fmtBytes(capacity.usedBytes)} / 共 ${_fmtBytes(capacity.totalBytes)}，剩余 ${_fmtBytes(capacity.freeBytes)} · 查询时间 ${_fmtWhen(capacity.measuredAt)}`;
      capacityEl.title = capacity.path || '';
      const pct = capacity.totalBytes > 0 ? Math.min(100, Math.round(capacity.usedBytes / capacity.totalBytes * 100)) : 0;
      const tight = capacity.freeBytes < 5 * 1024 * 1024 * 1024;
      if (capBar && capFill) { capBar.hidden = false; capFill.style.width = pct + '%'; capFill.className = tight ? 'tight' : ''; }
      if (capPill) capPill.innerHTML = tight ? '<span class="tag warn">空间紧张</span>' : '<span class="tag ok">空间充足</span>';
    }
    if (capTh) { const mf = window._minFreeMB; capTh.textContent = mf ? `磁盘保护阈值：剩余低于 ${mf} MB 时任务自动暂停（在「迁移与磁盘保护」调整）` : '磁盘保护已关闭（在「迁移与磁盘保护」开启）'; }
  } catch (e) {
    if (capacityEl) capacityEl.textContent = '下载目录容量暂不可用 · ' + String(e.message || e).slice(0, 100);
  }
}
// 巡检红点接线：待处置（删帖/检查失败/观察档/冷却）或失败·中断任务存在时点亮，计数进 title
function refreshGuardDot() {
  const dot = $('guardDot'); if (!dot) return;
  let n = 0;
  try {
    n += (subsItems || []).filter(s => ((s.sourceDeleted || 0) > 0 && (localStorage.getItem('ks-gone-ack:' + s.id) || '') !== String(s.sourceDeleted)) || s.observe
      || (s.lastError && (!s.lastCheck || (s.lastFailAt || 0) > (s.lastCheck || 0)) && !s.paused && !s.userPaused)
      || (s._observability && s._observability.cooldownUntil > Date.now())).length;
    n += (typeof items !== 'undefined' && Array.isArray(items) ? items : []).filter(t => t.status === 'error' || t.status === 'interrupted').length;
  } catch (e) {}
  dot.style.display = n ? '' : 'none';
  dot.title = n ? n + ' 项待处置' : '';
  const btn = dot.closest('.side-item'); if (btn) btn.title = n ? '巡检：' + n + ' 项待处置' : '归档总览、待处置告警与引擎状态';
}
function refreshNavCounts() {
  const s = $('sideSubCnt'); if (s) s.textContent = subsItems.length;
  // 档案角标 l-fileAll=档案总量（手动数 l-fileManual 隐藏保留），由 renderLibrary 维护
  try { refreshGuardDot(); } catch (e) {}
  // 六视图改版：数据变化时同步刷新守护台/转写页（页在后台也刷，切过去即最新；空数据渲染出诚实空态）
  try { if (typeof renderDash === 'function') renderDash(); } catch (e) {}
  try { if (typeof renderTrans === 'function') renderTrans(); } catch (e) {}
}
// 订阅检查失败原因 → 人话（gallery-dl 原始报错对用户是黑话：HttpError 401、AuthenticationError…）
// 顺序敏感：refresh-token 必须在 cookie 映射前（Pixiv 报错也含 login 字样）；401 在 403 前
function friendlySubFail(m) {
  const s = String(m || '');
  // 先剥命令行噪音（exited with code / 退出码 前缀后面的才是真错因），剥完拿主干去匹配规则
  const core = s
    .replace(/^.*?(?:exited with code \d+\s*[:.]?|Command failed[^:]*:|gallery-dl\s*退出码\s*\d+\s*[:：]?)\s*/i, '')
    .replace(/\[[^\]]*\]\[error\]\s*/gi, '')
    .replace(/\s+/g, ' ').trim();
  const k = core || s;   // 剥噪后的主干优先，剥秃了才用原文
  // 报错自带 [站点] 前缀 → 出站点名定制话术（实测：X/IG 的 AuthRequired 直出英文没人看得懂）
  // 注意要先从原文抓 [xxx][error] 标签：剥噪一步会把标签吃掉，exited with code 前缀型的站点名就丢了
  const siteRaw = (s.match(/^\[(\w+)\]/i) || s.match(/\[(\w+)\]\[error\]/i) || (k.match(/^\[(\w+)\]/i) || []))[1];
  const siteName = siteRaw ? ({ twitter: 'X（推特）', instagram: 'Instagram', pixiv: 'Pixiv', weibo: '微博', bilibili: 'B站', youtube: 'YouTube' }[siteRaw.toLowerCase()] || siteRaw) : '';
  const who = siteName ? siteName : '该站点';
  if (/refresh-token/i.test(k)) return '需要 Pixiv 授权（高级 → Cookie 管理 → Pixiv 授权，一次性操作）';   // Pixiv 专用：它的报错是 'refresh-token' required，与 cookie 无关
  if (/AuthRequired|authenticated cookies|需要登录/i.test(k)) return who + '需要登录才能看：到 高级 → Cookie 管理 导入它的 cookies.txt（或在设置页选一个已登录的浏览器）';
  if (/NotFoundError|could not be found|user not found/i.test(k)) return (siteName ? siteName + ' 上' : '') + '找不到这个账号：可能已改名或注销（点订阅 ⚙ 核对链接）；Instagram 也可能要登录后才可见';
  // Instagram 2026-09 起 graphql 接口频繁变更（KeyError: 'data' / missing_required_variable_value），上游 gallery-dl 跟进中——与 Cookie/账号无关（官方账号同报错已实证）
  if (/KeyError:\s*'data'|missing_required_variable_value|Failed to load API data/i.test(k)) return who + ' 的接口临时变更，下载器官方正在跟进适配（不是 Cookie 或账号的问题），出修复版引擎后更新即恢复';
  if (/401|Unauthorized|AuthenticationError|PHPSESSID|cookies?\s*(required|expired|invalid)|login/i.test(k)) return (siteName ? siteName + ' ' : '') + '需要登录 Cookie（高级 → Cookie 管理，导入该站点 cookies.txt）';
  if (/403|Forbidden/i.test(k)) return '站点拒绝访问：需要登录 Cookie，或站点在挡程序（高级 → Cookie 管理）';
  if (/404|not found|No extractor/i.test(k)) return '订阅地址失效或站点不支持（检查订阅链接）';
  if (/HTTP Error 5\d\d|Internal Server Error|Bad Gateway|Service Unavailable/i.test(k)) return '站点服务器开小差，稍后自动重试';
  if (/ENOTFOUND|getaddrinfo|EAI_AGAIN/i.test(k)) return '域名打不开：断网、站点被墙或站点挂了';
  if (/SSL|TLS|certificate|CERT_/i.test(k)) return 'HTTPS 连接异常：网络被劫持或站点证书问题';
  if (/timed?\s?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|socket hang up/i.test(k)) return '网络超时或中断，稍后自动重试';
  if (/\b429\b|rate.?limit|Too Many/i.test(k)) return '触发站点限流，冷却后自动重试';
  if (/ENOENT|spawn/i.test(k)) return '下载引擎缺失：到 设置 → 下载引擎 检查或重装';
  if (!core && /退出码|exited with code/i.test(s)) return '站点拉取失败（网络波动或 Cookie 失效），下轮自动重试';   // 剥完没剩主干 = 只有退出码，无具体错因；别误导用户去重装引擎
  const tail = k.replace(/^[（(]+/, '').replace(/[）)]+$/, '').trim();   // 只剩括号备注时去掉括号壳，避免「其他错误：（...）（悬停…」双括号
  return '其他错误：' + (tail || k).slice(0, 50) + '（悬停看原始报错）';
}
// 管理页已撤（2026-11-25 主人拍板）：订阅列表/批量操作随页砍掉，这里只做计数同步与侧栏刷新
function renderSubs() {
  const cnt = $('sideSubCnt'); if (cnt) cnt.textContent = (subsItems || []).length;
  if (typeof renderSideSubs === 'function') renderSideSubs();
  // P2：订阅主页（renderSubsGallery，经 renderLibrary）此前不在 loadSubs 重绘范围内，
  // 检查/暂停/删帖状态长期 stale，直到切视图才刷新。仅主页视图重绘，不打断组内/档案浏览。
  try {
    if (typeof libData !== 'undefined' && libData && typeof libView !== 'undefined' && libView === 'subs'
      && !(typeof libGroup !== 'undefined' && libGroup) && typeof renderLibrary === 'function') renderLibrary();
  } catch (e) {}
}

// #70② 订阅设置模态：暂停 / 分组 / 检查频率 / 自动转写
function editSubOpts(id) {
  const s = subsItems.find(x => x.id === id); if (!s) return;
  openModal('订阅设置 · ' + s.name, `
    <div style="display:flex;flex-direction:column;gap:12px;font-size:13px">
      <div>
        <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:5px">订阅名称（最多 40 字；改名后队列里的历史任务标题同步更新）</div>
        <input id="soName" value="${escHtmlAttr(s.name || '')}" placeholder="如：徐珺大哥" style="width:100%;box-sizing:border-box;padding:8px 11px;border:1px solid var(--line);border-radius:var(--r-md);font:inherit;background:var(--panel2);color:var(--txt)">
      </div>
      ${s.swapSuspect ? '<div style="font-size:12px;line-height:1.6;color:var(--txt2)">清单与已知内容零重叠且条数剧变，疑似登录账号已更换，同步已暂停。<button type="button" class="btn-mini" onclick="acceptSwapSub(\'' + escAttr(id) + '\')">确认换号，接受新清单</button>（旧记录作废重建基线，本地文件保留）</div>' : ''}
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="soPaused" ${s.userPaused ? 'checked' : ''}> ⏸ 暂停此订阅（不自动检查、不自动下载，已下载文件保留）</label>
      <div>
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="soTranscribe" ${s.autoTranscribe ? 'checked' : ''} onchange="refreshSubTranscribeHint()"> 新下载自动转写（下载完成即后台转写出字幕和文稿）</label>
        <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin:4px 0 0 24px">本地转写占用 CPU（低优先级后台运行），文稿可供 AI 助手整理成知识库；已有官方字幕时自动跳过，不重复消耗。</div>
        <div id="soTranscribeHint" style="font-size:12px;line-height:1.6;color:var(--txt2);margin:4px 0 0 24px"></div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="soSubs" ${s.autoSubs ? 'checked' : ''}> 新下载抓官方字幕（B站/YouTube 等有字幕源才有效；拿不到不阻塞下载）</label>
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input type="checkbox" id="soAudio" ${s.autoAudio ? 'checked' : ''}> 仅音频（新下载只存 mp3，体积小；图文/文章不受影响）</label>
      <div>
        <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:5px">分组（留空 = 未分组，最多 20 字）</div>
        <input id="soGroup" value="${escHtmlAttr(s.group || '')}" placeholder="如：追更 / 学习 / 保存" style="width:100%;box-sizing:border-box;padding:8px 11px;border:1px solid var(--line);border-radius:var(--r-md);font:inherit;background:var(--panel2);color:var(--txt)">
      </div>
      <div>
        <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:5px">${s.kind === 'weread' ? '检查频率（公众号追更下限 30 分钟，间隔越长越稳）' : '检查频率（间隔越长越省请求，也更稳）'}</div>
        <select id="soInterval" style="width:100%;padding:8px 11px;font:inherit;background:var(--panel2);color:var(--txt);border:1px solid var(--line);border-radius:var(--r-md);outline:none">
          ${s.manualOnly
            ? '<option value="-1" ' + (s.intervalMin === -1 ? 'selected' : '') + '>仅手动同步（高风险清单默认）</option><option value="60" ' + (s.intervalMin === 60 ? 'selected' : '') + '>每 60 分钟（显式开启自动）</option>'
            : (s.listSemantics === 'collection' || s.gdlForm)
            ? '<option value="30" ' + (s.intervalMin === 30 ? 'selected' : '') + '>每 30 分钟</option><option value="60" ' + (s.intervalMin === 60 ? 'selected' : '') + '>每 60 分钟（清单默认）</option><option value="-1" ' + (s.intervalMin === -1 ? 'selected' : '') + '>仅手动同步</option>'
            : s.kind === 'weread'
            ? '<option value="30" ' + (s.intervalMin === 30 ? 'selected' : '') + '>每 30 分钟</option><option value="60" ' + (s.intervalMin === 60 ? 'selected' : '') + '>每 60 分钟</option>'
            : `<option value="0" ${!s.intervalMin ? 'selected' : ''}>跟随全局（10 分钟）</option>
          <option value="10" ${s.intervalMin === 10 ? 'selected' : ''}>每 10 分钟</option>
          <option value="30" ${s.intervalMin === 30 ? 'selected' : ''}>每 30 分钟</option>
          <option value="60" ${s.intervalMin === 60 ? 'selected' : ''}>每 60 分钟</option>`}
        </select>
      </div>
      <div>
        <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:5px">只下最新（追更连载只留最新几话时用；开启后跳过的旧增量不再补下）</div>
        <select id="soLatestN" style="width:100%;padding:8px 11px;font:inherit;background:var(--panel2);color:var(--txt);border:1px solid var(--line);border-radius:var(--r-md);outline:none">
          <option value="0" ${!s.latestN ? 'selected' : ''}>不限制（新内容全下）</option>
          <option value="1" ${s.latestN === 1 ? 'selected' : ''}>只下最新 1 条</option>
          <option value="3" ${s.latestN === 3 ? 'selected' : ''}>只下最新 3 条</option>
          <option value="5" ${s.latestN === 5 ? 'selected' : ''}>只下最新 5 条</option>
          <option value="10" ${s.latestN === 10 ? 'selected' : ''}>只下最新 10 条</option>
        </select>
      </div>
      <div>
        <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:5px">回溯条数上限（点 ⤓ 全量回溯时，从最新往回数只取 N 条；后续追新增量不受影响）</div>
        <select id="soMaxBackfill" style="width:100%;padding:8px 11px;font:inherit;background:var(--panel2);color:var(--txt);border:1px solid var(--line);border-radius:var(--r-md);outline:none">
          <option value="0" ${!s.maxBackfill ? 'selected' : ''}>不限（回溯全部历史）</option>
          <option value="10" ${s.maxBackfill === 10 ? 'selected' : ''}>最新 10 条</option>
          <option value="20" ${s.maxBackfill === 20 ? 'selected' : ''}>最新 20 条</option>
          <option value="50" ${s.maxBackfill === 50 ? 'selected' : ''}>最新 50 条</option>
          <option value="100" ${s.maxBackfill === 100 ? 'selected' : ''}>最新 100 条</option>
        </select>
      </div>
      <div>
        <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:5px">只保留最新 N 期（播客订阅用：新一期下完，超出的旧期音频移入回收站，可随时恢复；不影响文章类订阅）</div>
        <select id="soKeepLatestN" style="width:100%;padding:8px 11px;font:inherit;background:var(--panel2);color:var(--txt);border:1px solid var(--line);border-radius:var(--r-md);outline:none">
          <option value="0" ${!s.keepLatestN ? 'selected' : ''}>不限制（全部保留）</option>
          <option value="1" ${s.keepLatestN === 1 ? 'selected' : ''}>只保留最新 1 期</option>
          <option value="3" ${s.keepLatestN === 3 ? 'selected' : ''}>只保留最新 3 期</option>
          <option value="5" ${s.keepLatestN === 5 ? 'selected' : ''}>只保留最新 5 期</option>
          <option value="10" ${s.keepLatestN === 10 ? 'selected' : ''}>只保留最新 10 期</option>
          <option value="20" ${s.keepLatestN === 20 ? 'selected' : ''}>只保留最新 20 期</option>
        </select>
      </div>
    </div>
    <div style="text-align:right;margin-top:14px"><button class="btn-mini" style="color:var(--acc2)" onclick="saveSubOpts('${escAttr(id)}')">保存</button></div>`);
  refreshSubTranscribeHint();
}
// 自动转写引导：引擎未就绪（mac 首启下载中/失败）时提示可重启重试；未下载模型时给一键下载推荐模型 Small
async function refreshSubTranscribeHint() {
  const box = $('soTranscribe'), hint = $('soTranscribeHint');
  if (!box || !hint) return;
  if (!box.checked) { hint.innerHTML = ''; return; }
  try {
    const r = await window.keepsake.asrModels();
    window._asrData = r;
    if (r.engineReady === false) { hint.textContent = '转写引擎尚未就绪（首次运行自动下载中，或下载失败——重启软件可重试）；官方字幕不受影响。'; return; }
    hint.innerHTML = r.activeModel ? '' : `尚未下载转写模型，自动转写不会生效。<button type="button" class="btn-mini" onclick="downloadRecommendedModel()">一键下载推荐模型 Small（466MB）</button>`;
  } catch (e) { hint.textContent = ''; }
}
async function downloadRecommendedModel() {
  const hint = $('soTranscribeHint');
  if (hint) hint.textContent = '正在下载 Small 模型…';
  try {
    const r = await window.keepsake.asrDownload('small');
    if (r && r.ok === false) { toast('模型下载未开始：' + (r.reason || '正在下载或取消中')); refreshSubTranscribeHint(); return; }
    toast('Small 转写模型已下载 ✓');
  } catch (e) { toast('模型下载失败：' + ((e && e.message) || '网络问题，可到设置页重试')); }
  refreshSubTranscribeHint();
}
async function saveSubOpts(id) {
  const r = await window.keepsake.subsUpdate(id, {
    name: $('soName').value,
    userPaused: $('soPaused').checked,
    autoTranscribe: $('soTranscribe').checked,
    autoSubs: $('soSubs').checked,
    autoAudio: $('soAudio').checked,
    group: $('soGroup').value,
    intervalMin: Number($('soInterval').value),
    latestN: Number($('soLatestN').value),
    maxBackfill: Number($('soMaxBackfill').value),
    keepLatestN: Number($('soKeepLatestN').value),
  });
  if (!r.ok) return toast(r.reason || '保存失败');
  closeModal(); toast(r.renamed ? '已改名：' + r.renamed + ' ✓' : '订阅设置已保存 ✓'); loadSubs();
}

// 删帖回链：B站 opus/视频、YouTube 视频、X 推文（从文件名前缀提推文 id，尽力而为）、gdl 型退订阅主页
function goneLinkUrl(s, id) {
  if (s.kind === 'bilibili') return /^\d+$/.test(id) ? `https://www.bilibili.com/opus/${id}` : `https://www.bilibili.com/video/${id}`;
  if (s.kind === 'youtube') return `https://www.youtube.com/watch?v=${id}`;
  if (s.kind === 'x') { const m = /^(\d{5,})/.exec(String(id)); return m ? `https://x.com/i/web/status/${m[1]}` : (s.url || ''); }
  return s.url || '';   // gdl 型：文件名无稳定回链，退订阅主页
}
// 源头已删除明细：可展开，逐条链回源 + 对应本地文件（gallery-dl 用动态 id 命名、BV 号在视频名里，能搜到）
function goneBadge(s) {
  const gone = s.gone || [];
  if (!s.sourceDeleted) return '';
  const fmap = _goneFilesMap[s.id] || {};
  const items = gone.map(id => {
    const url = goneLinkUrl(s, id);
    let html = url ? `<a href="#" onclick="openSrc('${escAttr(url)}');return false">${esc(id)}</a>` : esc(id);
    const local = fmap[id] || [];
    if (local.length) {
      html += ` — <a href="#" onclick="locateGoneFile('${escAttr(s.id)}','${escAttr(id)}');return false" style="color:var(--acc2)">本地文件</a>`;
    }
    return `<li>${html}</li>`;
  }).join('');
  return ` · <details style="display:inline"><summary style="display:inline;cursor:pointer;color:var(--red)">⚠ 源头已删除 ${s.sourceDeleted} 条（本地文件保留）</summary><ul style="margin:6px 0 0 16px;font-size:12px">${items || '<li>明细将在下轮检查后同步</li>'}</ul></details>`;
}
function locateGoneFile(subId, gid) {
  const f = (_goneFilesMap[subId] || {})[gid];
  if (f && f.length) window.keepsake.openFolder(f[0]);
  else toast('未找到对应本地文件');
}

// ===== UI v4（2026-11-27 定稿规格 §5.1/§5.3/§5.4）=====
const coolFmt = ms => { const t = Math.max(0, Math.ceil(ms / 1000)); const m = Math.floor(t / 60), s = t % 60; return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0'); };
// 源地址图标（全站统一组件 §5.4）：单个链环图标，点击系统浏览器打开，不显示 URL 文本；dead=true 删帖态变红
function srcIc(url, dead) {
  if (!url) return '';
  return '<button type="button" class="src-ic' + (dead ? ' dead' : '') + '" onclick="event.stopPropagation();openSrc(\'' + escAttr(url) + '\')" title="' + escHtmlAttr(url) + '" aria-label="打开源地址">' + ico('link', 15) + '</button>';
}
// 夜审计④ gone id 边界匹配（纯函数供单测）：旧实现裸子串 includes——
// 短数字 id 会命中无关文件名里的数字串、id 作为更长 id 的前缀也误命中，
// 错认「本地文件」进而谎报完好。现要求 id 长度 ≥5 且在文本中两侧均为
// 非字母数字边界（[BV…]、id_标题、标题-id、/status/id 等真实命名形态），
// 并允许命中来源记录 URL。宁可漏配（显「未匹配」）不可错配。
function goneIdInText(id, text) {
  const n = String(id || '');
  if (n.length < 5) return false;
  const hay = String(text || '');
  const alnum = c => /[A-Za-z0-9]/.test(c);
  let i = hay.indexOf(n);
  while (i >= 0) {
    const before = i > 0 ? hay[i - 1] : '';
    const after = i + n.length < hay.length ? hay[i + n.length] : '';
    if (!alnum(before) && !alnum(after)) return true;
    i = hay.indexOf(n, i + 1);
  }
  return false;
}
function goneFileMatches(f, id) {
  return goneIdInText(id, f && f.name) || goneIdInText(id, f && f.src && f.src.url);
}
// gone id → 本地文件匹配（原扫描走查在早期重构中遗失，就地重建：在订阅归属组的文件清单里按 id 匹配文件名）
function matchGoneFiles(s) {
  const g = findGroupForSub(s); if (!g) return {};
  const out = {};
  for (const id of (s.gone || [])) {
    out[id] = (g.files || []).filter(f => goneFileMatches(f, id)).map(f => f.path);
  }
  return out;
}
// 删帖三层 · 账本层（§5.3）：点红徽章出清单，整行可点进对比弹层
function openGoneCompare(subId) {
  const s = subsItems.find(x => x.id === subId); if (!s) return;
  if (!s.sourceDeleted && !(s.gone || []).length) { toast('没有检测到源头删除'); return; }
  const fmap = matchGoneFiles(s);
  const rows = (s.gone || []).map(id => {
    const local = fmap[id] || [];
    const gAt = s.goneAt && s.goneAt[id] ? new Date(s.goneAt[id]).toLocaleDateString('zh-CN') : '';
    return `<button type="button" class="gone-row" onclick="openGoneItem('${escAttr(subId)}','${escAttr(id)}')">` +
      `<span class="g-tag">源头已删</span><span class="g-title">${esc(id)}</span>` +
      `<span class="g-date">${local.length ? local.length + ' 个本地文件' : '本地文件未匹配'}${gAt ? ' · ' + gAt + ' 检测到删除' : ''}</span>` +
      `<span class="g-ok">${local.length ? '本地留存（未验完整性）' : ''}</span></button>`;
  }).join('');
  openModal('源头已删清单 · ' + s.name, `<div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:8px">这些源帖连续 3 轮检查未再出现（含窗口滑动宽容与部分返回冻结），判定为源头删除；本地文件不受影响。点任意一行看源头与本地对照。<button type="button" class="btn-mini" style="color:var(--acc2);margin-left:8px" onclick="exportGone()">导出 CSV</button></div><div class="gone-list">${rows || '明细将在下轮检查后同步'}</div>`);
}
// A1 证据分级：疑似消失抽屉（橙）——未达确认阈值，只陈述观察事实不判定删帖
function openGoneSuspected(subId) {
  const s = (typeof subsItems !== 'undefined' ? subsItems : []).find(x => x.id === subId);
  if (!s) return;
  const sus = s.goneSuspected || {};
  const rows = Object.keys(sus).map(id => {
    const e = sus[id];
    const t = e.t ? new Date(e.t).toLocaleString('zh-CN', { hour12: false }) : '';
    return `<div class="gone-row" style="cursor:default">` +
      `<span class="g-tag" style="color:var(--sem-warn)">疑似消失</span><span class="g-title">${esc(id)}</span>` +
      `<span class="g-date">连续 ${e.n || 1} 轮未观察到${t ? ' · 最近判定 ' + t : ''}</span>` +
      `<span class="g-ok">等待复核</span></div>`;
  }).join('');
  openModal('疑似消失 · ' + s.name, `<div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:8px">这些源帖连续多轮未在检查列表中观察到，但未达确认阈值（${3} 轮）——可能是删帖，也可能是窗口滑动或接口瞬断。系统继续复核，达到阈值后转入「源头已删」；本地文件不受影响。</div><div class="gone-list">${rows || '下轮检查后同步'}</div>`);
}
// V07-08a 改名审计明细：源站清单条目 ids 不变但标题变化 → 审计账本（renameEvents 最近 50 条随 subs:list 下发）
function openRenamedModal(subId) {
  const s = (typeof subsItems !== 'undefined' ? subsItems : []).find(x => x.id === subId);
  if (!s) return;
  const evs = (s.renameEvents || []).slice().reverse();   // 最新在前
  const total = s.renameTotal || evs.length;
  const rows = evs.map(e => `<div class="gone-row" style="cursor:default">` +
    `<span class="g-tag" style="color:var(--sem-info)">已改名</span>` +
    `<span class="g-title" title="${escHtmlAttr(String(e.from || ''))} → ${escHtmlAttr(String(e.to || ''))}">${esc(String(e.from || ''))} → ${esc(String(e.to || ''))}</span>` +
    `<span class="g-date">${e.at ? new Date(e.at).toLocaleString('zh-CN', { hour12: false }) : ''}</span></div>`).join('');
  openModal('改名明细 · ' + (s.name || ''), `<div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:8px">源站清单条目标题变化的审计账本（条目 id 不变）。改名≠移出：本地文件不受影响、不触发重下。${evs.length < total ? '当前显示最近 ' + evs.length + ' 条（账本共 ' + total + ' 条）。' : ''}</div><div class="gone-list">${rows || '暂无改名记录'}</div>`);
}
// 删帖三层 · 证据层（§5.3）：左「源头（已删除）」vs 右「本地存档」
// 老数据降级（规格 §7 允许）：源封面/原文案快照旧版本未落库，左栏用帖子 ID + 源链接 + 检测说明交代，不留空
// v4 §5.3 证据层：gone 文件对象视图（带 src 快照/大小/kind），供对比弹层左右栏渲染
function goneFileObjs(s) {
  const g = findGroupForSub(s); if (!g) return {};
  const out = {};
  for (const id of (s.gone || [])) {
    out[id] = (g.files || []).filter(f => goneFileMatches(f, id));   // 夜审计④ 边界匹配，同 matchGoneFiles
  }
  return out;
}
function openGoneItem(subId, gid) {
  const s = subsItems.find(x => x.id === subId); if (!s) return;
  const objs = goneFileObjs(s)[gid] || [];
  const local = objs.map(f => f.path);
  const first = local[0] || '';
  const f0 = objs[0] || null;
  const src = f0 && f0.src || null;
  const snap = src && src.snap || null;
  const url = goneLinkUrl(s, gid);
  const isVideo = /\.(mp4|mkv|webm|mov|avi|flv)$/i.test(first);
  const isImg = /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(first);
  const delAt = s.goneAt && s.goneAt[gid] ? s.goneAt[gid] : null;
  const delDate = delAt ? new Date(delAt).toLocaleDateString('zh-CN') : '';
  // 原标题：来源记录 title 剥「[订阅]/[订阅回溯] 名 · 」前缀（快照字段就是归档时抓的标题）
  const rawTitle = String((src && src.title) || gid || '');
  const origTitle = rawTitle.replace(/^\[(订阅|订阅回溯)\][^·]*·\s*/, '') || gid;
  // 封面：快照封面（视频=归档时抽帧/图集=首图）→ 降级第一张本地文件（抽帧不可能了，用本地图）→ 再降级标注
  const coverPath = snap && snap.cover ? snap.cover : first;
  const coverIsImg = /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(coverPath || '');
  const coverNoSnap = !(snap && snap.cover);
  const thumbSize = snap && snap.dur ? Math.round(snap.dur / 60) + ':' + String(Math.round(snap.dur % 60)).padStart(2, '0') : '';
  const box = (cls) => `<div style="flex:1;min-width:0;background:${cls === 'src' ? 'var(--redbg)' : 'var(--panel2)'};border-radius:var(--r-md);padding:12px 14px">`;
  const coverHtml = coverPath && coverIsImg
    ? `<div style="position:relative;width:120px;flex:none">
         <img src="${localImgUrl(coverPath)}" style="width:120px;border-radius:var(--r-sm);display:block" onerror="this.style.display='none'">
         <span style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--red);font-weight:700;font-size:15px;transform:rotate(-18deg);text-shadow:0 0 4px var(--panel);pointer-events:none">已删除</span>
       </div>`
    : '';
  const coverNote = coverNoSnap
    ? `<div style="font-size:11px;color:var(--txt3);margin-top:6px">源封面快照未保存（${first ? '左图取自本地文件' : '无可用封面'}）</div>`
    : '';
  // 左栏：封面斜印 / 原标题 / 作者 / 发布时间 / 划线链接+红字 / 原文案快照
  const leftHtml = `
    ${box('src')}
      <div style="display:flex;gap:10px;margin-bottom:10px">${coverHtml}
        <div style="flex:1;min-width:0">
          <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px"><b style="color:var(--red)">源头（已删除）</b></div>
          <div style="font-size:13px;font-weight:600;color:var(--txt);line-height:1.4">${esc(origTitle)}</div>
          <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-top:4px">${esc(s.name)}${snap && snap.date ? ' · 发布 ' + esc(String(snap.date).slice(0, 10)) : (f0 && f0.mtime ? ' · 发布 ' + timeAgo(f0.mtime) : '')}</div>
        </div>
      </div>
      <div style="font-size:12px;color:var(--txt2);line-height:1.8">
        ${url ? `<div style="margin-top:2px"><span style="text-decoration:line-through;word-break:break-all">${esc(url)}</span></div>
        <div style="color:var(--red);margin-top:4px">${ico('warn',12)} 此链接已无法访问${delDate ? ' · ' + delDate + ' 检测到删除' : ''}</div>` : ''}
        ${snap && snap.text ? `<div style="margin-top:8px;padding:7px 9px;background:var(--panel);border-radius:var(--r-sm);border:1px solid var(--line);max-height:110px;overflow-y:auto;font-size:12px;line-height:1.6;color:var(--txt2);white-space:pre-wrap">${esc(snap.text)}</div><div style="font-size:11px;color:var(--txt3);margin-top:2px">原文案快照（归档时保存）</div>`
          : `<div style="margin-top:8px;padding:7px 9px;background:var(--panel);border-radius:var(--r-sm);border:1px dashed var(--line);color:var(--txt3)">原文案快照未保存（旧版本归档数据）</div>`}
      </div></div>`;
  // 右栏：可播放预览 / 文件名 / 大小·张数·时长 / 归档时间 / 字幕文稿 / 绿字结论
  const previewHtml = first && isVideo
    ? `<video src="${localImgUrl(first)}" controls style="width:100%;max-height:180px;border-radius:var(--r-sm);background:#000" onerror="this.style.display='none'"></video>`
    : first && isImg
      ? `<img src="${localImgUrl(first)}" style="width:100%;max-height:180px;object-fit:cover;border-radius:var(--r-sm)" onerror="this.style.display='none'">`
      : '';
  const snapCount = snap && snap.count;
  // 夜审计④：完整性结论必须有验证依据——本地时长从未实测，不得报
  // 「文件完整/与源头时长一致」；张数是实数可报，其余只陈述留存事实。
  const verdict = !local.length ? '未匹配到本地文件（可能已移动/改名，或文件名不含帖子 ID）'
    : (snapCount && objs.filter(f => f.kind === 'image').length === snapCount) ? '张数与源图集一致（未验文件内容）'
    : '本地留存（未验完整性）';
  const rightHtml = `
    ${box()}
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px"><b style="color:var(--green)">${local.length ? '本地存档' : '本地未匹配到文件'}</b></div>
      ${previewHtml}
      <div style="font-size:12px;color:var(--txt2);line-height:1.9;margin-top:8px">
        <div style="word-break:break-all;color:var(--txt)">${esc(first ? first.split(/[\\\\/]/).pop() : '')}</div>
        ${local.length > 1 ? `<div>… 共 ${local.length} 个文件</div>` : ''}
        <div>${f0 && f0.sizeText ? esc(f0.sizeText) + (local.length > 1 ? ' · 全部 ' + fmtBytes(objs.reduce((a, o) => a + (o.size || 0), 0)) : '') : ''}${snapCount ? ' · 源图集 ' + snapCount + ' 张' : ''}${thumbSize ? ' · 时长 ' + thumbSize : ''}</div>
        ${src && src.at ? `<div>归档于 ${new Date(src.at).toLocaleDateString('zh-CN')}（${timeAgo(src.at)}）</div>` : ''}
        ${f0 && f0.hasText ? `<div>${ico('text',12)} 已转写 / 有文稿</div>` : ''}
      </div>
      <div style="margin-top:8px;color:var(--green);font-size:12px;font-weight:600">${ico('check',12)} ${verdict}</div></div>`;
  const foot = `
    <div style="display:flex;align-items:center;gap:10px;margin-top:14px;flex-wrap:wrap">
      <span style="font-size:12px;line-height:1.6;color:var(--txt2)">帖子 ID ${esc(gid)} · 本地文件 ${local.length} 个${delAt && src && src.at ? ' · 归档早于删除 ' + Math.max(0, Math.ceil((delAt - src.at) / 86400000)) + ' 天' : ''}</span>
      <span style="flex:1"></span>
      ${first && isVideo ? `<button type="button" class="btn-mini" style="color:var(--acc2)" onclick="openPath('${escAttr(first)}')">${ico('play',13)} 播放本地文件</button>` : ''}
      ${first ? `<button type="button" class="btn-mini" style="color:var(--acc2)" onclick="window.keepsake.openFolder('${escAttr(first).replace(/\\/g, '\\\\')}')">${ico('folder-open',13)} 打开所在文件夹</button>` : ''}
      ${url ? `<button type="button" class="btn-mini" style="color:var(--acc2)" onclick="copyGoneUrl('${escAttr(subId)}','${escAttr(gid)}')">${ico('link',13)} 复制源链接</button>` : ''}
    </div>`;
  openModal('源头对比 · ' + s.name, `<div style="display:flex;gap:12px;align-items:stretch">${leftHtml}${rightHtml}</div>${foot}`);
}
async function copyGoneUrl(subId, gid) {
  const s = subsItems.find(x => x.id === subId); if (!s) return;
  const url = goneLinkUrl(s, gid); if (!url) return toast('无源链接');
  try { await navigator.clipboard.writeText(url); window.keepsake.markClipboardSelf && window.keepsake.markClipboardSelf(url); toast('源链接已复制'); } catch (e) { toast('复制失败'); }
}
// 订阅卡 ··· 菜单（§5.1 恒三件之第三件）：低频项收进菜单，不占卡面
function subMoreMenu(id, ev) {
  ev.stopPropagation();
  const existed = document.querySelector('.sg-menu');
  closeSubMenus();
  if (existed) return;   // 再点同一个菜单按钮=收起
  const s = subsItems.find(x => x.id === id); if (!s) return;
  const grp = findGroupForSub(s);
  const paused = !!(s.userPaused || s.paused);
  const wrap = ev.currentTarget.closest('.row-actions');
  if (!wrap) return;
  const menu = document.createElement('div');
  menu.className = 'sg-menu open';
  const items = [];
  items.push(grp && grp.key ? `<button onclick="closeSubMenus();event.stopPropagation();openLibDrawer('${escAttr(grp.key)}')">查看归档</button>` : `<button disabled title="还没有归档内容">查看归档</button>`);
  items.push(grp && grp.files && grp.files[0] ? `<button onclick="closeSubMenus();event.stopPropagation();openPath('${escAttr(grp.files[0].path)}')">打开文件夹</button>` : `<button disabled title="还没有本地文件">打开文件夹</button>`);
  items.push(s.url ? `<button onclick="copySubUrl('${escAttr(id)}')">复制源地址</button>` : `<button disabled title="无源地址">复制源地址</button>`);
  items.push(`<button onclick="closeSubMenus();event.stopPropagation();${paused ? `resumeSub('${escAttr(id)}')` : `pauseSub('${escAttr(id)}')`}">${paused ? '恢复订阅' : '暂停订阅'}</button>`);
  items.push(`<button onclick="closeSubMenus();event.stopPropagation();removeSub('${escAttr(id)}')" class="danger">取消订阅</button>`);
  menu.innerHTML = items.join('');
  // 2026-12-09 实锤修复：菜单原来 append 进 .row-actions，被 .inset-group 的 overflow:clip
  // 裁得只剩一项（订阅行高 42px）——「取消订阅」看起来凭空消失。改为 portal 到 body，
  // fixed 定位锚在按钮下方；底部放不下就翻转到按钮上方。任何容器裁剪都影响不到它
  const btnRect = ev.currentTarget.getBoundingClientRect();
  menu.style.position = 'fixed';
  menu.style.right = Math.max(8, window.innerWidth - btnRect.right) + 'px';
  menu.style.zIndex = 300;
  document.body.appendChild(menu);
  const mh = menu.offsetHeight || 200;
  menu.style.top = (btnRect.bottom + mh + 12 < window.innerHeight ? btnRect.bottom + 6 : Math.max(8, btnRect.top - mh - 6)) + 'px';
  _portalMenu = menu; _portalAnchor = ev.currentTarget;   // 滚动时跟随锚点重新定位
  if (ev.currentTarget && ev.currentTarget.blur) ev.currentTarget.blur();   // 防鼠标点击后焦点环残留盖在菜单上
}
function closeSubMenus() { document.querySelectorAll('.sg-menu').forEach(m => m.remove()); _portalMenu = null; _portalAnchor = null; }
// 菜单 portal 到 body 后是 fixed 定位——滚动时不粗暴关闭（后台重扫/程序滚动会把菜单误关），
// 而是跟随锚点按钮重新定位；锚点没了（行被重渲染）才关闭
let _portalMenu = null, _portalAnchor = null;
window.addEventListener('scroll', () => {
  if (_portalMenu && _portalAnchor && _portalAnchor.isConnected) {
    const r = _portalAnchor.getBoundingClientRect();
    _portalMenu.style.right = Math.max(8, window.innerWidth - r.right) + 'px';
    const mh = _portalMenu.offsetHeight || 200;
    _portalMenu.style.top = (r.bottom + mh + 12 < window.innerHeight ? r.bottom + 6 : Math.max(8, r.top - mh - 6)) + 'px';
  } else if (_portalMenu) closeSubMenus();
}, { capture: true, passive: true });
window.addEventListener('resize', () => closeSubMenus());
document.addEventListener('click', e => { if (!e.target.closest('.sg-menu') && !e.target.closest('.sgc-more')) closeSubMenus(); });
async function copySubUrl(id) {
  const s = subsItems.find(x => x.id === id); if (!s || !s.url) return;
  try { await navigator.clipboard.writeText(s.url); window.keepsake.markClipboardSelf && window.keepsake.markClipboardSelf(s.url); toast('源地址已复制'); } catch (e) { toast('复制失败'); }
  closeSubMenus();
}
// 冷却倒计时心跳：卡上冷却 chip / 禁用按钮每秒刷新，到期自动刷新订阅状态
let _coolRefreshing = false;
setInterval(() => {
  const now = Date.now();
  let expired = false;
  // P2 第四批③：选择器按属性匹配不认 class——旧选择器写死 btn-28 类
  // 与实际按钮 class 'ks-btn' 不匹配，倒计时永不刷新、到期永不重拉，按钮永久 disabled
  document.querySelectorAll('[data-cool-until], .badge-cool[data-until]').forEach(el => {
    const until = +(el.dataset.until || el.dataset.coolUntil || 0);
    const left = until - now;
    const b = el.querySelector('b');
    if (left <= 0) {
      // 到期触发重拉；同一元素 10s 内只触发一次，防后端仍冷却/重拉失败时每秒 IPC 风暴
      if (now - (+el.dataset.coolRetryAt || 0) >= 10000) { el.dataset.coolRetryAt = String(now); expired = true; }
      return;
    }
    if (b) b.textContent = coolFmt(left);
  });
  if (expired && !_coolRefreshing) { _coolRefreshing = true; loadSubs().catch(() => {}).finally(() => { _coolRefreshing = false; }); }
}, 1000);

// ===== 通用弹窗 =====
let _modalReturnFocus = null;
// 夜审计⑧：模态内嵌 video/audio（删帖对比预览等）关闭/替换内容前必须
// 显式停播并卸 src——仅 display:none 时声音在后台继续。
function stopModalMedia() {
  const body = $('modalBody'); if (!body) return;
  body.querySelectorAll('video,audio').forEach(v => {
    try { v.pause(); } catch (e) {}
    try { v.removeAttribute('src'); v.load(); } catch (e) {}
  });
}
function openModal(title, bodyHtml, opts) {
  stopModalMedia();   // 夜审计⑧：替换内容前停掉上一模态的媒体
  const m = $('modal');
  // A4 无障碍（审计 P0-5）：role/aria-modal/焦点进入/关闭回焦——键盘与读屏用户不再丢焦点
  _modalReturnFocus = document.activeElement;
  m.setAttribute('aria-label', title); document.querySelectorAll('body > *:not(#modal):not(script)').forEach(el=>{try{el.inert=true}catch(e){}});
  $('modalTitle').textContent = title;
  const _cr = $('modalCloseRow'); if (_cr) _cr.style.display = (opts && opts.hideClose) ? 'none' : '';   // 自带取消钮的模态（如确认下载）不再叠通用关闭钮
  $('modalBody').innerHTML = bodyHtml;
  m.style.display = 'flex';
  setTimeout(() => { const btns=[...m.querySelectorAll('button')]; const safe=btns.find(b=>/取消|等待|关闭/.test(b.textContent)) || m.querySelector('input,select,textarea') || btns[0]; if (safe) { try { safe.focus(); } catch (e) {} } }, 30);
}
function closeModal() {
  // P3 确认卡取消丢链接：addUrls 在弹确认卡前已清空输入框，取消/Esc/点遮罩
  // 关闭后链接无处找回。只要确认卡仍挂起（未点开始下载，doConfirmAdd 会先
  // 清 _confirm）就把链接恢复回来源输入框（框内已有新输入则不覆盖）。
  if (typeof _confirm !== 'undefined' && _confirm && _confirm.url) {
    const srcId = _confirm.fromId === 'subPage' ? 'rvSubUrl' : _confirm.fromId === 'task' ? 'taskUrl' : 'tbUrl';
    const el = $(srcId);
    if (el && !el.value) el.value = _confirm.url;
    _confirm = null;
  }
  // 主页二选一取消同样恢复链接（输入框在弹卡前已清空，取消不得丢链接）
  if (window._profileChoiceUrl) {
    const el = $('tbUrl');
    if (el && !el.value) el.value = window._profileChoiceUrl;
    window._profileChoiceUrl = null;
  }
  stopModalMedia();   // 夜审计⑧：关闭即停播，声音不后台继续
  $('modal').style.display = 'none'; document.querySelectorAll('body > *').forEach(el=>{try{el.inert=false}catch(e){}});
  if (_modalReturnFocus && document.contains(_modalReturnFocus)) { try { _modalReturnFocus.focus(); } catch (e) {} }
  _modalReturnFocus = null;
}

// ===== 订阅关键词过滤 =====
function editKw(id) {
  const s = subsItems.find(x => x.id === id); if (!s) return;
  openModal('关键词过滤 · ' + s.name, `
    <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:8px">多个关键词用逗号或空格分隔；<b>留空 = 全部下载</b>。新内容的标题/文件名含任一关键词才会自动下载（跟踪计数照常更新）。</div>
    <input id="kwInput" value="${esc((s.kw || []).join(', '))}" style="width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid var(--line);border-radius:var(--r-md);font:inherit;font-size:13px;background:var(--panel2);color:var(--txt)">
    <div style="text-align:right;margin-top:10px"><button class="btn-mini" style="color:var(--acc2)" onclick="saveKw('${escAttr(id)}')">保存</button></div>`);
  setTimeout(() => { const i = $('kwInput'); if (i) i.focus(); }, 60);
}
async function saveKw(id) {
  const r = await window.keepsake.subsSetKw(id, $('kwInput').value);
  if (!r.ok) return toast(r.reason || '保存失败');
  closeModal(); toast('关键词过滤已保存 ✓'); loadSubs();
}

// ===== V08-E2 订阅级媒体类型过滤（视频/图片/文本）=====
const _MT_LB = { video: '视频', image: '图片', text: '文本' };
function editMediaTypes(id) {
  const s = subsItems.find(x => x.id === id); if (!s) return;
  const cur = Array.isArray(s.mediaTypes) ? s.mediaTypes : [];
  const row = (v, lb) => `<label class="row" style="gap:6px;margin:4px 0"><input type="checkbox" class="mt-pick" value="${v}"${cur.includes(v) ? ' checked' : ''}><span>${lb}</span></label>`;
  openModal('媒体类型 · ' + s.name, `
    <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:8px">只自动下载勾选的类型；<b>全不勾 = 全部接收</b>。被过滤掉的新内容记为已见、不下载（与关键词过滤同口径，回溯也生效）。</div>
    ${row('video', '视频（yt-dlp）')}
    ${row('image', '图片（图站/图集）')}
    ${row('text', '文本/文章（专栏、公众号、RSS 文章）')}
    <div style="text-align:right;margin-top:10px"><button class="btn-mini" style="color:var(--acc2)" onclick="saveMediaTypes('${escAttr(id)}')">保存</button></div>`);
}
async function saveMediaTypes(id) {
  const picks = [...document.querySelectorAll('.mt-pick')].filter(c => c.checked).map(c => c.value);
  const r = await window.keepsake.subsUpdate(id, { mediaTypes: picks });
  if (!r || !r.ok) return toast((r && r.reason) || '保存失败', { kind: 'err' });
  closeModal(); toast(picks.length ? ('媒体类型过滤已保存 ✓（只收：' + picks.map(v => _MT_LB[v] || v).join('/') + '）') : '已恢复全部类型 ✓', { kind: 'ok' });
  loadSubs();
}

// ===== AI 文稿助理 =====
let _loadAiConfigSeq = 0;
async function loadAiConfig() {
  const seq = ++_loadAiConfigSeq;
  try {
    const c = await window.keepsake.aiGetConfig();
    if (seq !== _loadAiConfigSeq) return;   // seq 守卫：旧轮晚到不覆盖（2026-12-16 前端批）
    _setVal('aiUrl', c.url || ''); _setVal('aiKey', ''); $('aiKey').placeholder = c.hasKey ? '已保存（留空不修改）' : 'sk-...'; _setVal('aiModel', c.model || '');
    // 复位「下拉 / 手动输入」切换态：默认隐藏下拉、显示手动输入，按已存模型回填
    $('aiModelSel').style.display = 'none';
    $('aiModel').style.display = 'block';
    $('aiModelHint').textContent = '填好接口地址 + API Key 后直接点「拉取模型」——会自动保存配置再拉取，不用先点保存；拉取失败可手动填模型名，再点「保存 AI 配置」落盘。';
    $('aiCfgState').textContent = '';   // 状态只由徽章表达，不再三处重复「未配置」
    const ab = $('aiCfgBadge'); if (ab) ab.innerHTML = c.ready ? '<span class="tag ok">已就绪</span>' + (c.hasKey ? ' <span class="tag neutral">Key 已加密存本机</span>' : '') : '<span class="tag warn">未配置完整</span>';
    const sum = document.querySelector('#set-ai > summary'); if (sum && !sum.querySelector('.ai-ready-badge')) { const sp = document.createElement('span'); sp.className = 'ai-ready-badge'; sp.style.marginLeft = '8px'; sum.appendChild(sp); }
    const rb = document.querySelector('#set-ai .ai-ready-badge'); if (rb) rb.innerHTML = c.ready ? '<span class="tag ok">已就绪</span>' : '<span class="tag warn">未配置</span>';
  } catch (e) {}
}
async function saveAiConfig(silent) {
  const r = await saveCall(() => window.keepsake.aiSaveConfig({ url: $('aiUrl').value, key: $('aiKey').value, model: $('aiModel').value }));
  if (!r || r.ok === false) { $('aiCfgState').textContent = '保存失败'; if (!silent) toast((r && r.reason) || 'AI 配置保存失败——检查磁盘空间与权限后重试'); return r; }
  ['aiUrl','aiKey','aiModel'].forEach(id => { const el = $(id); if (el) delete el.dataset.dirty; });   // 已落盘，清 dirty 让回填能清掉 Key 明文框
  $('aiCfgState').textContent = ''; loadAiConfig();   // 保存后刷新徽章（标题+按钮旁），不再叠一行状态字
  if (!silent) toast(r.ready ? 'AI 配置已保存 ✓' : '已保存（信息不完整，暂不可用）');
  return r;
}
// 「拉取模型」：从 OpenAI 兼容端点的 /models 拉取模型列表填充下拉框；失败/空则回退手动输入
async function fetchAiModels() {
  const url = $('aiUrl').value.trim();
  const key = $('aiKey').value.trim();
  // Key 框常为空（安全回填清屏），已存 Key 时放行走主进程 settings——只拦接口地址缺失
  // （2026-12-17 真机：保存成功后框被清，再点拉取误报「请先填写 API Key」）
  if (!url) { toast('请先填写接口地址——填好后再拉取模型'); return; }
  // 先把 aiUrl/aiKey 落盘，确保主进程 settings 最新（ai:fetchModels 只读 settings）；silent 不弹「已保存」toast，成功后统一提示
  const _sv = await saveAiConfig(true);
  if (!_sv || _sv.ok === false) return;   // 保存失败已显形，不拿旧配置去拉模型谎报
  $('aiCfgState').textContent = '拉取模型中…';
  try {
    const ids = await window.keepsake.aiFetchModels();
    if (Array.isArray(ids) && ids.length) {
      const cur = $('aiModel').value.trim();
      const sel = $('aiModelSel');
      sel.innerHTML = ids.map(id => `<option value="${escHtmlAttr(id)}">${esc(id)}</option>`).join('');
      sel.onchange = () => { $('aiModel').value = sel.value; };   // 选下拉即同步到 input（save 读 input）
      sel.style.display = 'block';
      $('aiModel').style.display = 'none';
      if (cur && ids.indexOf(cur) >= 0) sel.value = cur;
      else { sel.value = ids[0]; $('aiModel').value = ids[0]; }   // 默认选中第一项
      $('aiModelHint').textContent = `已保存配置并拉取 ${ids.length} 个模型，可在下拉中选择。`;
      $('aiCfgState').textContent = '✓ 已拉取模型';
      toast(`配置已自动保存，拉取到 ${ids.length} 个模型 ✓`);
    } else {
      // 接口正常但无模型（空数组）：回退手动输入
      $('aiModelSel').style.display = 'none';
      $('aiModel').style.display = 'block';
      $('aiModelHint').textContent = '该接口未返回模型列表，已切换为手动填写。';
      $('aiCfgState').textContent = '未拉到模型';
      toast('该接口未返回模型列表，已切换为手动输入');
    }
  } catch (e) {
    // 拉取失败：回退手动输入
    $('aiModelSel').style.display = 'none';
    $('aiModel').style.display = 'block';
    $('aiModelHint').textContent = '拉取失败，已切换为手动填写。';
    $('aiCfgState').textContent = '拉取失败';
    toast('拉取模型失败：' + (e && e.message ? e.message : String(e)) + '——已切换为手动填写');
  }
}
let _aiBusy = false;
function aiPanel(p) {
  const fname = p.split(/[\\/]/).pop();
  window._aiPanelPath = p; window._aiPanelText = '';
  openModal('AI 内容助理 · ' + esc(fname), `
    <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:10px">对该内容的文本（视频转写稿 / 笔记正文 / 文章正文）运行 AI，单次最多送入 <b>24k 字符</b>（超长自动截断前段）。结果自动保存为同名 <code>.ai.md</code>，也可复制。较长内容约需一两分钟。</div>
    <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap">
      <button class="btn-mini" style="color:var(--acc2)" onclick="aiRun('${escAttr(p)}','summary')">摘要要点</button>
      <button class="btn-mini" style="color:var(--acc2)" onclick="aiRun('${escAttr(p)}','translate')">翻译成中文</button>
      <span class="sp"></span>
      <button class="btn-mini" id="aiCopyBtn" onclick="aiCopyResult()" disabled>复制结果</button>
    </div>
    <div id="aiOut" style="display:none;font-size:13px;line-height:1.7;background:rgba(127,127,127,.08);border-radius:var(--r-sm);padding:12px;max-height:44vh;overflow:auto"></div>
    <div id="aiSavedTo" class="meta" style="margin-top:8px"></div>`);
}
function aiRenderText(text) {
  // 要点列表排版：先转义再把 - / • / 数字. 行转列表、# 行转小标题，纯文本不注入 HTML
  const lines = String(text || '').split(/\n/);
  let html = '', inList = false;
  for (const raw of lines) {
    const line = raw.trim();
    const m = line.match(/^(?:[-*•]|\d+[.、)])\s+(.*)$/);
    if (m) { if (!inList) { html += '<ul style="margin:4px 0 4px 18px;padding:0">'; inList = true; } html += '<li>' + esc(m[1].replace(/\*\*/g, '')) + '</li>'; continue; }
    if (inList) { html += '</ul>'; inList = false; }
    if (!line) continue;
    if (/^#{1,3}\s/.test(line)) html += '<div style="font-weight:700;margin:10px 0 4px">' + esc(line.replace(/^#{1,3}\s*/, '').replace(/\*\*/g, '')) + '</div>';
    else html += '<p style="margin:4px 0">' + esc(line.replace(/\*\*/g, '')) + '</p>';
  }
  if (inList) html += '</ul>';
  return html || '<p style="margin:4px 0">' + esc(String(text || '')) + '</p>';
}
async function aiCopyResult() {
  if (!window._aiPanelText) return;
  await navigator.clipboard.writeText(window._aiPanelText);
  if (window.keepsake.markClipboardSelf) window.keepsake.markClipboardSelf('ai-result');
  toast('AI 结果已复制 ✓');
}
async function aiRun(p, task) {
  if (_aiBusy) return toast('AI 正在处理中，稍等…');
  _aiBusy = true;
  const out = $('aiOut');
  out.style.display = 'block';
  out.textContent = 'AI 思考中…';
  const r = await window.keepsake.aiRun(p, task).catch(e => ({ ok: false, reason: String(e) }));
  _aiBusy = false;
  if (!r.ok) { out.textContent = '失败：' + (r.reason || '未知错误'); return; }
  window._aiPanelText = r.text || '';
  out.innerHTML = aiRenderText(r.text);
  const cb = $('aiCopyBtn'); if (cb) cb.disabled = !window._aiPanelText;
  const st = $('aiSavedTo'); if (st) st.textContent = r.file ? '已保存到 ' + r.file : '已保存为同名 .ai.md';
}

// ===== V08-06 本地 Ollama / AI 用量与单价 / 自动标签与结构化笔记设置 =====
function useLocalOllama() {
  const u = $('aiUrl'), k = $('aiKey');
  if (u) { u.value = 'http://127.0.0.1:11434/v1'; u.dataset.dirty = '1'; }
  if (k) { k.placeholder = '本地 Ollama 无需 Key（留空即可）'; k.dataset.dirty = '1'; }
  const hint = $('aiModelHint'); if (hint) hint.textContent = '已填入本地 Ollama 地址（无需 API Key）：点「拉取模型」会列出本机已安装模型，选一个再点「保存 AI 配置」。';
  toast('已填入本地 Ollama 地址：点「拉取模型」选择本机模型');
}
async function refreshAiUsage() {
  const el = $('aiUsageStat'); if (!el || !window.keepsake.autotagStatus) return;
  try {
    const r = await window.keepsake.autotagStatus();
    if (!r || !r.ok) { el.textContent = '统计读取失败'; return; }
    const u = r.usage || {}; const t = u.totals || {}; const td = u.today || {};
    const costTxt = u.priced ? (' · 估算费用 ¥' + Number(t.cost || 0).toFixed(4)) : ' · 未配置单价（只统计 token）';
    el.textContent = '累计调用 ' + (t.calls || 0) + ' 次（成功 ' + (t.ok || 0) + ' / 失败 ' + (t.fail || 0) + '）· 输入 ' + (t.promptTokens || 0) + ' / 输出 ' + (t.completionTokens || 0) + ' tokens' + costTxt
      + '；今日 ' + (td.calls || 0) + ' 次' + (u.priced ? '（¥' + Number(td.cost || 0).toFixed(4) + '）' : '');
  } catch (e) { el.textContent = '统计读取失败'; }
}
async function saveAiPricing() {
  const pin = Number($('aiPriceIn').value || 0), pout = Number($('aiPriceOut').value || 0);
  if (!Number.isFinite(pin) || pin < 0 || !Number.isFinite(pout) || pout < 0) { toast('单价须为非负数字（元/百万 tokens）'); return; }
  const r = await saveCall(() => window.keepsake.settingsSetAutoTagCfg({ priceIn: pin, priceOut: pout }));
  if (saveFailed(r)) return;
  const e1 = $('aiPriceIn'), e2 = $('aiPriceOut');
  if (e1) e1.value = r.aiPriceIn ? String(r.aiPriceIn) : '';
  if (e2) e2.value = r.aiPriceOut ? String(r.aiPriceOut) : '';
  toast('AI 单价已保存 ✓'); refreshAiUsage();
}
async function saveAutoTagCfg(fromBtn) {
  const chk = $('autoTagChk');
  const on = !!(chk && chk.checked);
  const prompt = $('autoTagPromptBox') ? $('autoTagPromptBox').value : '';
  const r = await saveCall(() => window.keepsake.settingsSetAutoTagCfg({ on, prompt }));
  if (saveFailed(r)) { if (chk) chk.checked = !on; return r; }   // 保存失败回滚开关，避免界面与落盘不一致
  const st = $('autoTagCfgState'); if (st) st.textContent = on ? '已开启（会用 AI 产生费用）' : '已关闭';
  if (fromBtn) toast(on ? '自动标签与结构化笔记已开启 ✓' : '自动标签与结构化笔记已关闭');
  return r;
}
async function rebuildAllAutoTags() {
  if (typeof libData === 'undefined' || !libData || !Array.isArray(libData.groups)) return toast('先到媒体库刷新列表再重建');
  const items = [];
  for (const g of libData.groups) {
    for (const f of (g.files || [])) {
      if (!f || !f.path || !f.hasText) continue;
      const ext = /\.([^.]+)$/.exec(f.name || '');
      items.push({ path: f.path, title: String(f.name || '').replace(/\.[^.]+$/, ''), uploader: g.uploader || '', site: g.site || '', kind: f.kind || (ext ? '' : 'article') });
      if (items.length >= 50) break;
    }
    if (items.length >= 50) break;
  }
  if (!items.length) return toast('媒体库里还没有带文本源的条目（先转写或归档正文）');
  const btn = $('autoTagRebuildAllBtn');
  if (btn) { btn.disabled = true; btn.textContent = '重建中…'; }
  try {
    const r = await window.keepsake.autotagRun(items, {});
    if (!r || r.ok === false) { toast((r && r.reason) || '重建失败', { kind: 'warn' }); return; }
    try { await loadTagData(); } catch (e) {}
    refreshAiUsage();
    try { renderLibrary(); } catch (e) {}
    toast('重建完成：成功 ' + r.okCount + ' 条' + (r.errorCount ? ('，失败 ' + r.errorCount + ' 条（可在档案抽屉逐条重试）') : ''), { kind: r.errorCount ? 'warn' : 'ok' });
  } catch (e) { toast('重建异常：' + ((e && e.message) || e)); }
  finally { if (btn) { btn.disabled = false; btn.textContent = '重建全部（有文本源的前 50 条）'; } }
}

async function openSubFolder(id) {
  let r;
  try { r = await window.keepsake.subsOpenFolder(id); } catch (e) { return toast('打开文件夹失败：' + translateError(e && e.message)); }
  if (r && r.ok === false) toast('打开文件夹失败：' + (r.reason || '未知原因'));
}
async function acceptSwapSub(id) {
  try { const r = await window.keepsake.subsUpdate(id, { acceptSwap: true });
    if (r && r.ok === false) return toast('操作失败：' + (r.reason || '未知原因'));
    closeModal(); toast('已接受新清单，下轮同步重建基线（只记不下，存量可手动回溯）'); await loadSubs(); renderLibrary();
  } catch (e) { toast('操作失败：' + translateError(e && e.message || e)); }
}
// UI v4：从 URL 直接建订阅的核心（顶栏粘贴识别/订阅页粘贴框共用）
// 订阅添加处三选项（自动获取字幕/仅音频/转写）：状态存 localStorage，添加成功后写入新订阅
let _subAddOpts = { subs:true, audio:false, trans:false };   // 默认选中「自动获取字幕」带颜色
try { Object.assign(_subAddOpts, JSON.parse(localStorage.getItem('keepsake-sub-add-opts') || '{}')); } catch (e) {}
function syncSubAddOpts() { document.querySelectorAll('[data-sub-opt]').forEach(b => { const on = !!_subAddOpts[b.dataset.subOpt]; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }); }
function toggleSubAddOpt(key, btn) { _subAddOpts[key] = !_subAddOpts[key]; try { localStorage.setItem('keepsake-sub-add-opts', JSON.stringify(_subAddOpts)); } catch (e) {} syncSubAddOpts(); }
setTimeout(syncSubAddOpts, 0);
async function addSubFromUrl(url, maxBackfill) {
  if (!url) return { ok:false, mode:'invalid', reason:'先粘贴 UP 主页、频道或 RSS feed 链接' };
  let r;
  try { r = await window.keepsake.subsAdd(url, null, Number(maxBackfill) || 0); }
  catch (e) { const reason = translateError(e && e.message || e); toast(reason); return { ok:false, mode:'fail', reason }; }
  if (r && r.needChoice === 'youtube-watch-list') {
    // watch?v=&list= 让用户选（批次④）：单视频走下载入队，整列表以无歧义链接建清单订阅
    return await new Promise(resolve => {
      window._ytWatchListChoice = async (key) => {
        closeModal();
        if (key === 'video') {
          try { const t = await window.keepsake.addTasks([r.videoUrl], currentOpts()); toast('已加入队列 ' + ((t && t.added && t.added.length) || 0) + ' 个任务'); }
          catch (e) { toast('入队失败：' + translateError(e && e.message || e)); }
          resolve({ ok:true, mode:'task' });
        } else resolve(await addSubFromUrl(r.playlistUrl, maxBackfill));
      };
      openModal('单个视频还是整列表？', `
        <div style="font-size:13px;line-height:1.8;color:var(--txt2)">这个链接同时带一个视频和一个播放列表。订阅整列表后，列表新增会自动下载、移出不删本地文件。</div>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:14px">
          <button type="button" class="ks-btn pri" onclick="_ytWatchListChoice('playlist')">订阅整列表</button>
          <button type="button" class="ks-btn" onclick="_ytWatchListChoice('video')">只下这个视频</button>
        </div>`, { hideClose: true });
    });
  }
  if (!r || !r.ok) { const reason = friendlySubFail(r && r.reason || '添加订阅失败'); toast(reason); return { ok:false, mode:'fail', reason }; }
  // 添加处三选项写入新订阅（自动字幕/仅音频/转写）；写失败显形不静默
  if (r.sub && r.sub.id && (_subAddOpts.subs || _subAddOpts.audio || _subAddOpts.trans)) {
    try { const ur = await window.keepsake.subsUpdate(r.sub.id, { autoSubs: !!_subAddOpts.subs, autoAudio: !!_subAddOpts.audio, autoTranscribe: !!_subAddOpts.trans });
      if (ur && ur.ok === false) toast('订阅已添加，但默认选项保存失败：' + (ur.reason || '可在订阅设置里改')); } catch (e) { toast('订阅已添加，但默认选项保存失败，可在订阅设置里改'); }
  }
  toast(r.sub && r.sub.kind === 'rss' ? '订阅成功，正在拉取 feed 记录已发布文章…' : '订阅成功，正在记录内容清单…');
  if (r.warning) toast('⚠ ' + r.warning);
  // 夜审计⑦：loadSubs 必须 await——旧实现不等待，确认框读的是刷新前
  // stale subsItems（新订阅不在表里，条数恒报 0/旧值）；首检失败被
  // catch 吞掉还报「完成，已记录 N 条」。现等刷新落地、首检 ok:false
  // 与抛错都显形，条数未知时明说未知不编 0。
  try { await loadSubs(); } catch (e) {}
  try { renderLibrary(); } catch (e) {}
  let checkErr = '';
  try {
    const rs = await window.keepsake.subsCheck(r.sub.id);
    const bad = (Array.isArray(rs) ? rs : []).find(x => x && x.ok === false);
    if (bad) checkErr = friendlySubFail(bad.reason || '检查失败');
  } catch (e) { checkErr = friendlySubFail(e && e.message || e); }
  try { await loadSubs(); } catch (e) {}
  try { renderLibrary(); } catch (e) {}
  const info = subsItems.find(s => s.id === r.sub.id) || {};
  const subName = info.name || (r.sub && r.sub.name) || '新订阅';
  const countTxt = info.knownCount == null ? '条数未知（清单尚未同步）' : `已记录 ${info.knownCount} 条内容`;
  const head = checkErr
    ? `订阅「${subName}」已添加，但首检失败：${checkErr}\n${countTxt}，可能不完整——可稍后在订阅卡点「同步」重试。`
    : `订阅「${subName}」完成，${countTxt}。`;
  if (r.sub && r.sub.listSemantics === 'collection' && !checkErr) {
    // 清单语义首次三选一（批次②）：条数预检=首检 knownCount，大清单全部下载二次确认
    const total = info.knownCount == null ? null : info.knownCount;
    const big = total != null && total > 500;
    window._collFirstChoice = async (key) => {
      closeModal();
      if (key === 'newOnly') return toast('只追踪今后新增；存量想下时点订阅卡回溯');
      if (key === 'all' && big && !confirm(`清单共 ${total} 条，全部下载会入队 ${total} 个任务（按限流慢慢下）。确定全部下载？`)) return toast('已取消全部下载，可改选最近 50 条或稍后回溯');
      try { await window.keepsake.subsUpdate(r.sub.id, { maxBackfill: key === 'recent' ? 50 : 0 }); } catch (e) {}
      await backfillSub(r.sub.id, { skipConfirm: true });
    };
    openModal('清单订阅 · 存量怎么处理', `
      <div style="font-size:13px;line-height:1.8;color:var(--txt2)">
        「${esc(subName)}」已添加，清单共 <b style="color:var(--txt1)">${total == null ? '未知' : total}</b> 条。
        移出清单的内容不会删本地文件；之后新增自动下载。
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;margin-top:14px">
        <button type="button" class="ks-btn pri" onclick="_collFirstChoice('all')">下载现有全部${total == null ? '' : '（' + total + ' 条）'}${big ? ' · 大清单需确认' : ''}</button>
        <button type="button" class="ks-btn" onclick="_collFirstChoice('recent')">只下载最近 50 条</button>
        <button type="button" class="ks-btn" onclick="_collFirstChoice('newOnly')">只追踪今后新增</button>
      </div>`, { hideClose: true });
  } else if (confirm(`${head}\n\n要把 TA 已发布的内容现在就全部下载吗？`)) await backfillSub(r.sub.id);
  else toast('之后 TA 有更新会自动下载；存量想下时点订阅卡「查看」里的「全部加入下载队列」');
  return { ok:true, mode:'sub', sub:r.sub };
}
async function addSub() {
  const urlEl = $('subUrl'); const url = urlEl ? urlEl.value.trim() : '';
  if (!url) return toast('先粘贴 UP 主页、频道或 RSS feed 链接');
  const max = $('subMaxBackfill') ? Number($('subMaxBackfill').value) || 0 : 0;
  if (urlEl) urlEl.value = '';
  await addSubFromUrl(url, max);
}
// ===== M-A5 公众号追更（独立区块；与 RSS 订阅共用 renderSubs 卡片，徽标/频率档区分）=====
// 登录状态卡刷新：进订阅页 / 登录登出后调用；U6.5 同步刷新设置页那张状态卡
async function loadWereadState() {
  const card = $('wrStateCard');
  let st = null;
  try { st = await window.keepsake.wereadState(); } catch (e) { st = null; }
  if (card) {
    if (!st) {
      card.className = 'hint';
      card.textContent = '公众号追更状态查询失败，可点右侧「扫码登录」重试。';
    } else if (st.loggedIn && !st.expired) {
      card.className = 'hint wr-ok';
      card.innerHTML = '当前状态：<b style="color:var(--green)">已登录</b>' + (st.nickname ? '（' + esc(st.nickname) + '）' : '') + ' · 每 ≥30 分钟自动检查；<b>该来源只提供最新一篇</b>，历史文章可在订阅抽屉里用「公众号历史回溯」。'
        + (st.riskAt ? '<br><b style="color:var(--sem-warn)">最近触发了接口频控（-2041）</b>，历史列表暂时受限。恢复方法：① 手机打开微信读书 App → 我 → 设置 → 登录管理，退出旧的网页端登录设备；② 在 App 内正常打开一篇公众号文章；③ 回到这里重新扫码登录换新会话。不要连续重试，会延长冷却。' : '');
      const loginBtn = $('wrLoginBtn'), outBtn = $('wrLogoutBtn');
      if (loginBtn) loginBtn.style.display = 'none';
      if (outBtn) outBtn.style.display = '';
    } else {
      card.className = 'hint wr-bad';
      card.innerHTML = st.expired
        ? '<b style="color:var(--red)">登录已过期 · 追更检查已暂停</b>（其他订阅不受影响）。<span class="act" style="cursor:pointer;text-decoration:underline" onclick="wereadLoginFlow()">重新扫码登录</span> 或 <span class="act" style="cursor:pointer;text-decoration:underline" onclick="wereadClearExpiredFlow()">我已重新登录，重试检查</span>'
        : '<b style="color:var(--sem-warn)">未登录</b> · 先扫码登录才能追更公众号（不影响其他订阅）。';
      const loginBtn = $('wrLoginBtn'), outBtn = $('wrLogoutBtn');
      if (loginBtn) { loginBtn.style.display = ''; loginBtn.textContent = st.expired ? '重新扫码登录' : '扫码登录'; }
      if (outBtn) outBtn.style.display = 'none';
    }
  }
  const cnt = $('wr-cnt'); if (cnt) cnt.textContent = subsItems.filter(s => s.kind === 'weread').length;
  loadWereadSetState(st);
}
// 设置页「公众号追更」状态卡：与订阅页共用一次查询结果，不重复发 IPC
function loadWereadSetState(st) {
  const el = $('wrSetState'); if (!el) return;
  if (st === undefined) {
    window.keepsake.wereadState().then(s => loadWereadSetState(s)).catch(() => { el.textContent = '状态查询失败，点「扫码登录」重试'; });
    return;
  }
  if (!st) { el.textContent = '状态查询失败，点「扫码登录」重试'; return; }
  el.innerHTML = (st.loggedIn && !st.expired)
    ? '<b style="color:var(--green)">已登录</b>' + (st.nickname ? '（' + esc(st.nickname) + '）' : '') + ' · 自动追更运行中'
    : '<b style="color:var(--red)">' + (st.expired ? '登录已过期，检查已暂停' : '未登录') + '</b> · 点右侧「扫码登录」恢复';
}
// U6.5 批量补文章：历史列表接口不可用时的可行路径，复用首页多链接入队能力（article 引擎）
async function wereadBulkAdd() {
  const box = $('wrBulkUrls'), state = $('wrBulkState');
  const urls = String((box && box.value) || '').split(/\s+/).map(s => s.trim()).filter(Boolean);
  if (!urls.length) return toast('先粘贴至少一条公众号文章链接（每行一条）');
  const ok = urls.filter(u => /^https:\/\/mp\.weixin\.qq\.com\/s\//i.test(u));
  const bad = urls.length - ok.length;
  if (!ok.length) return toast('链接需为 https://mp.weixin.qq.com/s/ 开头的文章页');
  if (state) state.textContent = '正在加入 ' + ok.length + ' 条…';
  try {
    await _doAddTasks(ok, {});
    if (box) box.value = '';
    if (state) state.textContent = '已提交 ' + ok.length + ' 条' + (bad ? '，跳过 ' + bad + ' 条非公众号文章链接' : '');
  } catch (e) {
    if (state) state.textContent = '加入失败：' + String(e.message || e).slice(0, 80);
    toast('加入失败：' + String(e.message || e).slice(0, 60));
  }
}
// 扫码登录：阻塞至成功/窗口关闭/5 分钟超时；成功后刷新状态卡并触发一轮补检（主进程侧）
async function wereadLoginFlow() {
  toast('正在打开扫码窗口…（完成扫码后自动关闭）');
  let r;
  try { r = await window.keepsake.wereadLogin(); } catch (e) { toast('登录失败：' + String(e.message || e).slice(0, 60)); return; }
  if (r && r.ok) { toast('公众号追更登录成功 ✓'); loadWereadState(); }
  else if (r && /已打开/.test(r.reason || '')) { toast('登录窗口已在前面，完成扫码即可'); }
  else { toast('登录未完成：' + (r && r.reason || '窗口已关闭')); loadWereadState(); }
}
async function wereadLogoutFlow() {
  if (!confirm('退出公众号追更登录？\n已添加的公众号订阅会保留，但检查会暂停，重新登录后自动恢复。')) return;
  let _wr;
  try { _wr = await window.keepsake.wereadLogout(); } catch (e) { return toast('退出登录失败：' + translateError(e && e.message) + '——重试一次'); }
  if (_wr && _wr.ok === false) { loadWereadState(); return toast('退出登录失败：' + (_wr.reason || '未知原因')); }
  toast('已退出登录');
  loadWereadState();
}
// 用户在失效提示条点「重试检查」：主进程清失效标记并立即补一轮
async function wereadClearExpiredFlow() {
  let _cr;
  try { _cr = await window.keepsake.wereadClearExpired(); } catch (e) { return toast('重试检查失败：' + translateError(e && e.message)); }
  if (_cr && _cr.ok === false) { loadWereadState(); return toast('重试检查失败：' + (_cr.reason || '公众号追更未开启')); }
  toast('已重试检查');
  loadSubs(); loadWereadState();
}
// ===== 公众号历史回溯（公众平台后台路线）=====
let _mpBackfillPaused = false;
let _mpGuideSubId = null;   // 当前抽屉公众号 id：进度事件/异步状态只认本号，防串号渲染
async function loadMpGuideState(subId) {
  _mpGuideSubId = subId;
  const el = $('mpGuideState'); if (!el) return;
  let st = null, bf = null, wr = null;
  try { st = await window.keepsake.mpadminState(); } catch (e) {}
  try { wr = await window.keepsake.wereadState(); } catch (e) {}
  try { bf = await window.keepsake.mpadminBackfillState(subId); } catch (e) {}
  if (_mpGuideSubId !== subId || $('mpGuideState') !== el) return;   // 抽屉已关闭/切换到别的号
  el.innerHTML = !st ? '公众平台登录状态查询失败，可点「扫码登录公众平台」重试。'
    : (st.loggedIn && !st.expired)
      ? '公众平台状态：<b style="color:var(--green)">已登录</b>' + (st.quota ? ` · 今日接口请求 ${st.quota.used}/${st.quota.cap}` : '')
      : '公众平台状态：<b style="color:var(--sem-warn)">' + (st.expired ? '登录已过期' : '未登录') + '</b> · 点「扫码登录公众平台」用自己的公众号扫码一次。';
  if (wr && wr.riskAt) el.innerHTML += '<br><b style="color:var(--sem-warn)">增量追更最近触发接口频控（-2041）</b>。恢复方法：① 手机微信读书 App → 我 → 设置 → 登录管理，退出旧网页端登录设备；② App 内正常打开一篇公众号文章；③ 回到 Keepsake 重新扫码登录。不要连续重试，会延长冷却。';
  renderMpBackfillProgress(bf);
}
function renderMpBackfillProgress(bf) {
  const el = $('mpGuideProgress'), btn = $('mpPauseBtn');
  if (!el || !bf) return;
  _mpBackfillPaused = !!bf.paused;
  if (btn) { btn.style.display = bf.running ? '' : 'none'; btn.textContent = bf.paused ? '继续回溯' : '暂停回溯'; }
  el.textContent = bf.running
    ? `回溯${bf.paused ? '已暂停' : '进行中'}：已扫描到第 ${bf.begin}${bf.total ? ' / ' + bf.total : ''} 条发布，已入队 ${bf.added} 篇，跳过已存 ${bf.skipped} 篇。`
    : bf.done ? `上次回溯已完成：入队 ${bf.added} 篇，跳过已存 ${bf.skipped} 篇。再点「开始历史回溯」可补拉新发布的历史。`
    : bf.begin ? `上次回溯停在第 ${bf.begin} 条，点「开始历史回溯」断点续传（已存文章自动跳过）。` : '';
}
async function mpAdminLoginFlow(subId) {
  toast('正在打开公众平台扫码窗口…（用自己的公众号扫码，完成后自动关闭）');
  let r;
  try { r = await window.keepsake.mpadminLogin(); } catch (e) { toast('登录失败：' + String(e.message || e).slice(0, 60)); return; }
  if (r && r.ok) toast('公众平台登录成功 ✓ 可以开始历史回溯');
  else if (r && /已打开/.test(r.reason || '')) toast('登录窗口已在前面，完成扫码即可');
  else toast('登录未完成：' + ((r && r.reason) || '窗口已关闭'));
  loadMpGuideState(subId);
}
async function mpBackfillFlow(subId) {
  if (!confirm('开始回溯这个公众号的全部历史文章？\n\n将用你登录的公众平台账号低频分页拉取，未存过的逐篇加入下载队列；已存的自动跳过，可暂停、断点续传。')) return;
  toast('正在拉取历史文章清单…');
  try {
    const r = await window.keepsake.mpadminBackfill(subId);
    if (!r.ok) toast('回溯未完成：' + (r.reason || '未知原因'));
    else if (r.paused) toast(`回溯已暂停：已入队 ${r.added} 篇，再点「开始历史回溯」可断点续传`);
    else toast(`回溯完成：入队 ${r.added} 篇，跳过已存 ${r.skipped} 篇，按队列限速自动下载`);
  } catch (e) { toast('回溯失败：' + String(e.message || e).slice(0, 80)); }
  loadMpGuideState(subId); loadSubs();
}
async function mpBackfillPauseFlow(subId) {
  const r = await window.keepsake.mpadminBackfillPause(subId, !_mpBackfillPaused);
  renderMpBackfillProgress(r);
  if (!_mpBackfillPaused) mpBackfillFlowResume(subId);
}
async function mpBackfillFlowResume(subId) {
  // 暂停后继续：同一运行器已退出循环，重新触发即从断点 begin 续传
  try { const r = await window.keepsake.mpadminBackfill(subId); if (r && !r.ok) toast('回溯未完成：' + (r.reason || '未知原因')); } catch (e) {}
  loadMpGuideState(subId); loadSubs();
}
if (window.keepsake.onMpBackfillProgress) window.keepsake.onMpBackfillProgress(d => { if (d && d.id === _mpGuideSubId) renderMpBackfillProgress(d); });
// 添加追更：文章链接（含 __biz）走直加路径；按昵称搜索已停用（微信读书没有这个接口），保留候选控件与点击添加。
// 2026-11 端点校准：bookId 由 __biz 离线算出，不再经搜索定位。
const WR_NO_SEARCH_HINT = '微信读书不支持按名字搜公众号。粘贴该公众号任意一篇文章链接，点＋即可添加；也可直接粘贴微信文章短链';
async function wereadAddFlow() {
  const v = $('wrKw').value.trim();
  if (!v) return toast('先粘贴该公众号的一篇文章链接');
  if (/mp\.weixin\.qq\.com/i.test(v)) {
    toast('正在识别公众号…');
    const r = await window.keepsake.wereadAdd({ url: v });
    if (r && r.ok) { $('wrKw').value = ''; toast('已添加追更：' + ((r.sub && r.sub.name) || '公众号') + ' ✓ 首次检查中…'); loadSubs(); }
    else toast('添加失败：' + ((r && r.reason) || '未知原因'));
  } else {
    toast('查询中…');
    const box = $('wrCandidates');
    box.style.display = 'block'; box.textContent = '查询中…';
    let r;
    try { r = await window.keepsake.wereadSearch(v); } catch (e) { box.textContent = WR_NO_SEARCH_HINT; return; }
    if (!r.ok) { box.textContent = WR_NO_SEARCH_HINT; return; }
    if (!r.candidates || !r.candidates.length) { box.textContent = WR_NO_SEARCH_HINT; return; }
    box.innerHTML = '找到 ' + r.candidates.length + ' 个候选，点击添加：' +
      r.candidates.map(c => `<span class="act" style="cursor:pointer;margin-left:8px;color:var(--acc2)" onclick="wereadPickCandidate('${escAttr(String(c.mpId))}','${escAttr(String(c.title || c.mpId))}')">＋ ${esc(String(c.title || c.mpId))}</span>`).join('');
  }
}
async function wereadPickCandidate(mpId, title) {
  const r = await window.keepsake.wereadAdd({ mpId, name: title });
  if (r && r.ok) { $('wrCandidates').style.display = 'none'; $('wrKw').value = ''; toast('已添加追更：' + title + ' ✓ 首次检查中…'); loadSubs(); }
  else toast('添加失败：' + ((r && r.reason) || '未知原因'));
}
async function removeSub(id) {
  const s = (subsItems || []).find(x => x.id === id);
  const who = s ? `「${s.name}」（${subKindLabel(s.kind)}${s.url ? ' · ' + s.url : ''}）` : '这条订阅';
  if (!confirm(`取消订阅${who}？\n（不再追更；已下载的文件全部保留）`)) return;
  // P3 夜审计渲染①：subsRemove 返回 false=没删成（不存在/落盘失败回滚），
  // 旧实现不判结果照样关抽屉刷列表，用户以为已取消其实还在追更
  let _rr;
  try { _rr = await window.keepsake.subsRemove(id); } catch (e) { return toast('取消订阅失败：' + translateError(e && e.message) + '——重试一次'); }
  if (_rr === false || (_rr && _rr.ok === false)) { loadSubs(); return toast('取消订阅失败：订阅不存在或保存失败，仍在追更——重试一次'); }
  if (isLibDrawerOpen()) closeLibDrawer();   // P3：抽屉内取消订阅后关闭抽屉，不展示已取消订阅的管理区
  loadSubs();
  try { renderLibrary(); } catch (e) {}   // 订阅主页卡墙即时移除该卡
}
async function resumeSub(id) {
  // 乐观更新试点（v2 落地）：低风险开关先改本地态立即出 UI，IPC 失败回滚+toast——回滚绝不静默
  const rollback = _applyOptimisticSub(id, { userPaused: false });
  const r = await window.keepsake.subsResume(id);
  if (r && r.ok === false) { rollback(); return toast((r.reason || '恢复失败') + '——已恢复原状态'); }
  toast('已恢复检查');
}
async function backfillSub(id, opts) {
  if (!(opts && opts.skipConfirm) && !confirm('把这个订阅已发布的全部内容（视频+图文，含历史）加入下载队列？\n内容多时清单要拉一会儿，入队后按限流策略自动限速慢慢下。')) return;
  toast('正在拉取内容清单…');
  try {
    const r = await window.keepsake.subsBackfill(id);
    if (!r.ok) return toast(r.reason);
    if (r.queued) return toast('队列正忙，已排入待回溯队列——当前任务完成后自动开始');
    if (!r.added && !r.skipped) return toast('未发现可下载的内容（纯文字动态无媒体）');
    toast(`已入队 ${r.added} 个任务${r.skipped ? `（${r.skipped} 个已在队列跳过）` : ''}，按限流策略自动限速下载${r.partial ? '。注意：本轮清单不完整（公众号文章列表接口暂不可用，仅最新一篇），接口恢复后请再回溯补齐' : ''}`);
  } catch (e) { toast('回溯失败：' + (e.message || e)); }
  loadSubs();
}
if (window.keepsake && window.keepsake.onTrayCheckAll) window.keepsake.onTrayCheckAll(() => { if (typeof checkAllSubs === 'function') checkAllSubs(); });
async function checkAllSubs() {
  // R2 全部同步预览（§3.5）：点击前显形「将检查 N 个平台 / M 个订阅 / X 轮错峰 / Y 个冷却中将跳过」，确认才跑
  let p = null;
  try { p = await window.keepsake.subsCheckPreview(); } catch (e) { return toast('同步预览失败，已停止：请重试'); } if (!p) return toast('同步预览失败，已停止：请重试');
  if (p && p.subs >= 0) {
    openModal('全部同步 · 执行预览', `
      <div style="font-size:12px;line-height:1.8;color:var(--txt2)">
        将检查 <b style="color:var(--txt1)">${p.platforms}</b> 个平台 / <b style="color:var(--txt1)">${p.subs}</b> 个订阅。
        每轮每站最多 ${p.quota} 个（超出顺延下一轮，轮间隔约 ${p.intervalMin} 分钟）；同站订阅之间自动错峰。
        ${p.coolingSkip||p.budgetSkip||p.intervalSkip||p.paused||p.loginSkip ? `<div style="margin-top:8px;color:var(--err,#c0504d)">将跳过：冷却 ${p.coolingSkip||0} · 预算达限 ${p.budgetSkip||0} · 间隔未到 ${p.intervalSkip||0} · 暂停 ${p.paused||0} · 登录/功能关闭 ${p.loginSkip||0}；观察档 ${p.observeSkip||0} 个只发现不入队。</div>` : ''}
        <div style="margin-top:8px;opacity:.75">本轮按配额执行，超出部分顺延后续轮次。检查只拉清单，下载由队列限速进行。</div>
      </div>
      <div style="text-align:right;margin-top:14px;display:flex;gap:8px;justify-content:flex-end">
        <button type="button" class="ks-btn" onclick="closeModal()">取消</button>
        <button type="button" class="ks-btn pri" onclick="closeModal();doCheckAllConfirmed()">确认开始</button>
      </div>`);
    return;
  }
  doCheckAllConfirmed();
}
async function doCheckAllConfirmed() {
  toast('检查全部订阅中…');
  const rs = await window.keepsake.subsCheck(null);
  loadSubs();
  const list = Array.isArray(rs) ? rs : [];
  const bad = list.filter(r => r.ok === false && r.name && !/间隔未到|已暂停/.test(r.reason || ''));
  const warns = [...new Set(list.filter(r => r.warning).map(r => String(r.warning)))];
  const wTail = warns.length ? '；⚠ ' + warns.join('；⚠ ') : '';
  if (bad.length) toast(`检查完毕：${bad.length} 个失败（${bad.slice(0, 2).map(b => b.name).join('、')}${bad.length > 2 ? ' 等' : ''}）— 卡片上红字就是原因，悬停看技术详情${wTail}`);
  else toast('检查完毕，全部正常 ✓' + wTail);
  renderRiskSummary().catch(() => {});
}
// ===== R2 手动覆盖纪律：熔断中的手动单查确认（确认后放行并写本地审计）=====
let _riskConfirmSub = null;
async function checkSub(id) {
  toast('检查中…');
  const rs = await window.keepsake.subsCheck(id);
  const list = Array.isArray(rs) ? rs : [];
  const nc = list.find(r => r.needConfirm);
  if (nc) {
    _riskConfirmSub = id;
    openModal('站点冷却中 · 手动检查确认', `
      <div style="font-size:12px;line-height:1.8;color:var(--txt2)">
        「${esc(nc.name)}」所在站点正在冷却中（剩约 ${nc.remainMin} 分钟）。冷却解除前立即检查可能加重站点风控。
        <div style="margin-top:8px">本次确认会作为手动绕闸记录在本地审计日志（不遥测）。</div>
      </div>
      <div style="text-align:right;margin-top:14px;display:flex;gap:8px;justify-content:flex-end">
        <button type="button" class="ks-btn" onclick="closeModal()">等待冷却</button>
        <button type="button" class="ks-btn pri" onclick="doRiskBypassCheck()">仍然检查</button>
      </div>`);
    return;
  }
  loadSubs();
  const bad = list.filter(r => r.ok === false && r.name && !/间隔未到|已暂停/.test(r.reason || ''));
  // 浏览器登录态警告：Set 去重（同浏览器多个订阅命中同一条文案）拼进同一条 toast，防连弹覆盖/刷屏
  const warns = [...new Set(list.filter(r => r.warning).map(r => String(r.warning)))];
  const wTail = warns.length ? '；⚠ ' + warns.join('；⚠ ') : '';
  if (bad.length) toast(`「${bad[0].name}」检查失败：${friendlySubFail(bad[0].reason)}（卡片上有详情）${wTail}`);
  else toast('检查完成 ✓' + wTail);
}
function doRiskBypassCheck() {
  const id = _riskConfirmSub; _riskConfirmSub = null;
  closeModal();
  if (!id) return;
  toast('检查中…（已确认绕过冷却，本地审计已留痕）');
  window.keepsake.subsCheck(id, true).then(r => {
    loadSubs();
    if (r && r.ok === false) toast('检查未执行：' + (r.reason || '未知原因'));
  }).catch(e => { loadSubs(); toast('检查失败：' + translateError(e && e.message) + '——重试一次'); });
}
// ===== R4 观察档批准 + 账号风险摘要 =====
async function approveObserve(id) {
  const r = await window.keepsake.subsUpdate(id, { observe: false });
  if (r && r.ok) { toast('已批准执行：下轮检查发现的新内容将正常入库'); loadSubs(); renderRiskSummary().catch(() => {}); }
  else toast((r && r.reason) || '操作失败');
}
let _riskAt = 0, _riskInflight = false;
async function renderRiskSummary(force) {
  const head = $('riskHead'), box = $('dashRisk');
  if (!head || !box) return;
  if (!force && (_riskInflight || Date.now() - _riskAt < 5000)) return;   // 渲染热路径合并
  _riskInflight = true; _riskAt = Date.now();
  let d = null;
  try { d = await window.keepsake.riskSummary(); } catch (e) { _riskInflight = false; return; }
  _riskInflight = false;
  const hosts = (d && Array.isArray(d.hosts)) ? d.hosts : [];
  const audit = (d && Array.isArray(d.audit)) ? d.audit : [];
  const observeN = (d && Array.isArray(d.observeSubs)) ? d.observeSubs.length : 0;
  const interesting = hosts.some(h => h.breaker || h.dayCool || (h.used > 0)) || audit.length || observeN;
  if (!interesting) { head.style.display = 'none'; box.style.display = 'none'; return; }
  const tierName = { low: '低', mid: '中', high: '高' };
  const rows = hosts.map(h => {
    const pct = h.budget ? Math.min(100, Math.round(h.used / h.budget * 100)) : 0;
    const st = h.dayCool ? '<span class="tag err">全日冷却</span>'
      : h.breaker ? `<span class="tag warn">冷却 ${h.breakerRemainMin} 分</span>`
      : h.trips ? `<span class="tag warn">今日熔断 ${h.trips} 次</span>` : '<span class="tag ok">正常</span>';
    const clearBtn = h.dayCool ? `<button type="button" class="ks-btn" onclick="clearDayCool('${escAttr(h.key)}')">确认解除</button>` : '';
    return `<div class="ks-row"><span class="row-ico" style="grid-column:1/2"></span>
      <span class="row-main" style="grid-column:2/4"><b>${esc(h.key)}</b> <span class="row-meta">${tierName[h.tier] || '中'}风险 · 今日检查计数 ${h.used}${h.budget ? '/' + h.budget : ''}（不含下载请求）${h.fails && Object.keys(h.fails).length ? ' · 失败 ' + Object.entries(h.fails).map(([k,v])=>k+':'+v).join(' ') : ''}${h.level ? ' · 退避档 +' + h.level : ''}</span></span>
      <span style="grid-column:4/6">${st}${h.budget ? ` <span class="row-meta">预算 ${pct}%</span>` : ''} ${clearBtn}</span></div>`;
  }).join('');
  const auditRows = audit.slice(0, 20).map(a => {
    const t = a.t ? new Date(a.t).toLocaleString('zh-CN', { hour12: false }) : '';
    const txt = a.action === 'manual-check-bypass' ? `手动绕闸检查「${esc(a.sub || '')}」（${esc(a.host || '')}）` : a.action === 'daycool-clear' ? `确认解除 ${esc(a.host || '')} 全日冷却` : esc(a.action || '');
    return `<div class="ks-row" style="height:34px"><span class="row-meta" style="grid-column:2/6">${t} · ${txt}</span></div>`;
  }).join('');
  head.style.display = ''; box.style.display = '';
  box.innerHTML = rows + (auditRows ? `<div class="d-ops-hint" style="margin-top:8px">手动覆盖审计（近 ${Math.min(audit.length, 20)} 条，只存本机）</div>` + auditRows : '');
}
async function clearDayCool(host) {
  const r = await window.keepsake.riskClearDayCool(host);
  if (r && r.ok) { toast('已确认解除该站点全日冷却（已留痕）'); renderRiskSummary(true).catch(() => {}); loadSubs(); }
  else toast('该站点当前没有全日冷却');
}
// ===== GAP-08 修复（2026-12-07 会审定性）：高频推送单飞合并 =====
// 旧行为：main 端回溯/检查循环逐条 fire subs:changed，每条都全量 loadSubs()（3 次 IPC + 全列表重渲染），
//         N 条推送 = N 次扫库级负载 + 渲染抖动。
// 新行为：单飞锁 + 尾随合并——进行中只记 pending，收尾后最多补跑一次；N 条推送塌缩成 ≤2 次全量刷新。
let _subsSyncInflight = false, _subsSyncPending = false;
function scheduleSubsSync() {
  if (_subsSyncInflight) { _subsSyncPending = true; return; }
  _subsSyncInflight = true;
  setTimeout(async () => {
    try { await loadSubs(); } catch (e) {}
    _subsSyncInflight = false;
    if (_subsSyncPending) { _subsSyncPending = false; scheduleSubsSync(); }
  }, 400);
}
window.keepsake.onSubs(() => { scheduleSubsSync(); });

// ===== 媒体库 =====
let libData = null;
let expandedKey = null;
let libDirty = false;

const siteIcon = s => s === 'bilibili' ? ico('video',14) : s === 'youtube' ? ico('play',14) : s === 'article' ? ico('doc',14) : s === '未分类' ? ico('box',14) : ico('globe',14);
const timeAgo = ms => {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return m + ' 分钟前';
  if (m < 1440) return Math.round(m / 60) + ' 小时前';
  return Math.round(m / 1440) + ' 天前';
};
const kindIcon = k => k === 'video' ? ico('video',15) : k === 'image' ? ico('image',15) : ico('doc',15);
// 抽屉用 SVG 版图标（P1 设计语言统一）；kindSvg 供文件行，siteSvg 供来源行
const kindSvg = k => k === 'video' ? ico('video',15) : k === 'image' ? ico('image',15) : k === 'subtitle' ? ico('text',15) : k === 'article' ? ico('doc',15) : ico('doc',15);
const siteSvg = s => s === 'bilibili' ? ico('video',14) : s === 'youtube' ? ico('play',14) : s === 'article' ? ico('doc',14) : s === '未分类' ? ico('box',14) : ico('globe',14);
const kindZh = k => ({ video:'视频', image:'图片', article:'文章', subtitle:'字幕' })[k] || '文件';
// 封面统一取数：图片用自身，视频/音频用归档快照封面（源站原封面优先、抽帧兜底，snap.cover）
const fileCover = f => {
  if (!f) return null;
  if (f.kind === 'image') return f.path;
  const c = f.src && f.src.snap && f.src.snap.cover;
  return c && /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(c) ? c : null;
};
const coverHash = s => { let h = 0; for (const c of String(s || '')) h = (h * 31 + c.codePointAt(0)) % 997; return h % 6 + 1; };
const dfThumb = f => { const c = fileCover(f); return c
  ? '<img class="df-thumb" loading="lazy" alt="" onerror="this.style.display=\'none\'" src="' + localImgUrl(c) + '">'
  : kindSvg(f.kind); };

let _libScanSeq = 0, _libScanning = false, _libScanAgain = false, _libScanError = '';
async function loadLibrary(force) {
  if (libData && !force) { renderLibrary(); return; }
  if (_libScanning) { _libScanAgain = true; return; }
  _libScanning = true;
  const seq = ++_libScanSeq;
  // P3 重扫骨架闪烁：已有数据时保留旧列表后台重扫（只清错误态），
  // 首次加载才骨架；失败保留旧数据 + 错误横幅，不停在骨架/无声吞错。
  if (!libData) { try { renderLibrary(); } catch (e) {} }
  try {
    const data = await window.keepsake.libraryScan();
    if (seq !== _libScanSeq) return;
    // V07-03 掉盘保护：扫描返回 offline（下载目录不可达）→ 保留旧 libData 继续显形，
    // 只出提示横幅。绝不拿 offline 的空结果当「库已清空」渲染（拔盘不清库）。
    if (data && data.offline) { _libScanError = data.offlineReason || '下载目录不可达'; try { renderLibrary(); } catch (e) {} return; }
    _libScanError = '';
    libData = data; renderLibrary();
  } catch (e) {
    if (seq === _libScanSeq) {
      _libScanError = '媒体库扫描失败：' + String((e && e.message) || e).slice(0, 120);
      try { renderLibrary(); } catch (e2) {}
    }
  } finally {
    _libScanning = false;
    if (_libScanAgain) { _libScanAgain = false; loadLibrary(true); }
  }
}

let libKw = '';
let _txtHits = {};   // #70③ 文稿全文检索结果：path → {snippet}（随搜索词防抖更新）
let _txtTrunc = false;   // P2：文稿命中超 50 条截断显形（多探 1 条判定，不静默吞）
let _txtSearchTimer = null;
// 文稿命中：精确 path（文章目录/视频 .mp4）或图组目录前缀（小红书图组按笔记目录建一条 doc）
function txtHit(f) {
  if (_txtHits[f.path]) return _txtHits[f.path];
  const dir = f.path.replace(/[\\/][^\\/]+$/, '');
  return dir && dir !== f.path ? _txtHits[dir] : null;
}
function setLibKw(v) {
  libKw = String(v || '').trim();
  if (libKw) libGroup = null;   // 搜索是全库行为，退出组内视图
  try { renderP2(); } catch (e) {}   // UI v4：搜索态顶栏切搜索框
  clearTimeout(_txtSearchTimer);
  // P2：新查询先清旧命中再渲染——旧实现防抖窗口内旧结果残留，新词下混显上个查询的文稿
  _txtHits = {}; _txtTrunc = false;
  if (!libKw) { renderLibrary(); return; }
  // 标题过滤立即反馈；文稿内容检索防抖 400ms（避免每敲一键扫索引）
  renderLibrary();
  _txtSearchTimer = setTimeout(async () => {
    const q = libKw;   // 闭包捕获本次查询词，在途旧查询返回后不再覆盖新输入的结果
    try {
      const r = await window.keepsake.textSearch(q, 51);   // 多探 1 条：>50 即确知截断
      if (libKw !== q) return;
      const all = (r && r.results) || [];
      _txtTrunc = all.length > 50;
      _txtHits = {};
      for (const it of all.slice(0, 50)) _txtHits[it.path] = it;
      renderLibrary();
    } catch (e) { if (libKw === q) { _txtHits = {}; _txtTrunc = false; renderLibrary(); } }
  }, 400);
}

// 本地图片/媒体直链（V09-08）：file:// 页面在 sandbox+webSecurity 下引用 file:// 子资源被
// 按跨源拦截（CSP 加 file: 也救不了，实测 onerror 静默移除）——改走主进程注册的
// ksimg:// 内部协议（main.js installKsimgProtocol：仅放行 outDir 内路径，按扩展名回 MIME）
function localImgUrl(p) {
  try { return 'ksimg://local/' + encodeURIComponent(String(p).replace(/\\/g, '/')); } catch (e) { return ''; }
}
// 来源视图筛选：all / manual（手动添加视图 = 缺口①，入口在侧栏；页内另有 libKind 类型分段）
let libView = 'subs';          // 侧栏视图：subs（订阅主页，默认）/ only（仅文件名）/ manual（手动添加）；「所有归档」入口已于 2026-11-25 撤除
let libGrid = false;           // 档案库列表/网格双视图（2026-12-07 拍板）；localStorage 记忆
function toggleLibGrid(){
  libGrid=!libGrid;
  try { localStorage.setItem('keepsake-libgrid', libGrid?'1':'0'); } catch(e){}
  syncLibGridBtn(); renderLibrary();
}
function syncLibGridBtn(){
  const b=$('rvLibGridBtn'); if(!b)return;
  const lb=$('rvLibListBtn'); if(lb)lb.classList.toggle('active',!libGrid); b.classList.toggle('active',libGrid);
  b.setAttribute('aria-pressed',libGrid?'true':'false');
}
try { libGrid = localStorage.getItem('keepsake-libgrid')==='1'; } catch(e){}
if (typeof syncLibGridBtn === 'function' && document.getElementById('rvLibGridBtn')) syncLibGridBtn();
let libKind = 'all';           // 页内类型分段：all / video / image（与侧栏视图正交）
let libGroup = null;           // 所有归档组内视图：null=组卡网格；=组 key 时显示该组全部内容（点组卡进入，2026-11-23 拍板）
// 设计稿色板：订阅头像色（按名哈希）+ 平台色点
const SUB_COLORS = ['#46688F', '#3E7C7B', '#6B5B95', '#7A5C7E', '#546E7A', '#3F5E8C']; // 终稿§8 低饱和六色，剔红/绿/橙状态色相，白字 4.80–6.58:1
const subColor = name => SUB_COLORS[[...String(name)].reduce((a, c) => a + (c.codePointAt(0) || 0), 0) % SUB_COLORS.length];
const PLAT_COLOR = { bilibili: '#FB7299', xhs: '#FF2442', xiaohongshu: '#FF2442', youtube: '#FF0000', weread: '#07C160', weixin: '#07C160', rss: '#FF8800', pixiv: '#0096FA', x: '#1d1d1f', twitter: '#1d1d1f' };
const platColor = s2 => PLAT_COLOR[String(s2).toLowerCase()] || '#8E8E93';
const SITE_LABEL = { bilibili: 'B站', xhs: '小红书', xiaohongshu: '小红书', youtube: 'YouTube', weread: '公众号', weixin: '公众号', rss: 'RSS', pixiv: 'Pixiv', x: 'X', twitter: 'X' };
const siteLabel = s2 => SITE_LABEL[String(s2).toLowerCase()] || s2;
// 订阅主页视图：kind → 平台标签/色点映射（与订阅页 kindLabel 同口径）
const SUB_CONTENT_LABEL = { bilibili: '视频与动态', 'bili-collection': '视频合集', 'bili-favorites': '收藏视频', 'bili-watchlater': '稍后看视频', 'youtube-playlist': '播放列表视频', 'bili-articles': '专栏文章', x: '图文与视频', youtube: '视频', rss: '文章', weread: '公众号文章', 'xhs-user': '图文笔记', 'kuaishou-user': '视频', 'zhihu-user': '文章与回答', gdl: '图文' };
const SUB_KIND_LABEL = { bilibili: 'B站', 'bili-collection': '合集', 'bili-favorites': 'B站收藏夹', 'bili-watchlater': 'B站稍后再看', 'youtube-playlist': 'YouTube 播放列表', 'bili-articles': 'B站专栏', x: 'X', youtube: 'YouTube', rss: 'RSS', weread: '公众号', 'xhs-user': '小红书', 'kuaishou-user': '快手', 'zhihu-user': '知乎', gdl: '图站' };
const subKindLabel = k => SUB_KIND_LABEL[String(k).toLowerCase()] || '订阅';
const subKindPlat = k => ({ 'xhs-user': 'xiaohongshu', 'kuaishou-user': 'kuaishou', 'zhihu-user': 'zhihu', 'bili-collection': 'bilibili', 'bili-favorites': 'bilibili', 'bili-watchlater': 'bilibili', weread: 'weread' })[k] || k;
const SUB_SUBBOX = '';   // UI v4 §6：添加订阅走顶栏粘贴识别，订阅主页不再放页内粘贴框（回溯条数上限在订阅抽屉设置里）

// ===== C3 空状态直接可试入口（2026-12-01）：空订阅页示例卡片 + 空任务页双入口 =====
// 示例选稳定源：两个 RSS（公开稳定无需登录）+ 一个 B 站 UP（游客可下 ≤1080P，登录后更高清）。
// 点卡片直接走现有 addSubFromUrl 流程——试订成功 loadSubs() 重渲染，卡片自然消失。
const EMPTY_SUB_TRY = `<section class="try-empty-card"><div class="chead"><h2 class="sec">试订一下</h2><span class="meta">点任一公开来源一键试订，之后的新内容自动归档到本地；也可以在上方粘贴主页地址添加</span></div>
  <div class="try-grid">
    <button type="button" class="try-card2" onclick="addSubFromUrl('https://sspai.com/feed',0)" title="少数派的公开 RSS feed，订阅后自动收新文章"><b>少数派</b><span>RSS · 文章</span><span>科技生活方式</span></button>
    <button type="button" class="try-card2" onclick="addSubFromUrl('https://www.ruanyifeng.com/blog/atom.xml',0)" title="阮一峰的网络日志 Atom feed"><b>阮一峰周刊</b><span>RSS · 文章</span><span>科技爱好者周刊</span></button>
    <button type="button" class="try-card2" onclick="addSubFromUrl('https://space.bilibili.com/94697492',0)" title="影视飓风的 B 站主页，游客可收 ≤1080P"><b>影视飓风</b><span>B站 · 视频</span><span>影像与器材评测</span></button>
  </div></section>`;
const EMPTY_QUEUE_CTA = `<div class="empty">队列空空如也
  <div style="display:flex;gap:10px;justify-content:center;margin-top:12px">
    <button type="button" class="btn-mini" onclick="libViewGo('subs')">去添加订阅（自动追更）</button>
    <button type="button" class="btn-mini" onclick="focusPasteBox()">粘贴一条链接</button>
  </div></div>`;
// 空任务页「粘贴一条链接」：聚焦顶栏粘贴框（任务页时顶栏就是粘贴识别；兜底批量粘贴台）
function focusPasteBox() {
  const onTasks = document.getElementById('page-tasks')?.classList.contains('on');
  const i = document.getElementById(onTasks ? 'taskUrl' : 'tbUrl') || document.getElementById('tbUrl');
  if (!i) return;
  i.focus(); i.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
// 订阅 ↔ 归档组匹配（P1 v0.4.5 审查⑤：只许精确匹配——旧双向包含模糊匹配
// 会把同名跨站/子串作者认错，下钻/抽屉/整组删除/取消订阅全吃错结果）
function subGroupIndex() {
  if (!libData || !Array.isArray(libData.groups)) return new Map();
  if (libData._subIdx) return libData._subIdx;
  const m = new Map();
  for (const g of libData.groups) for (const f of (g.files || [])) {
    const sid = f.src && f.src.subId;
    if (sid && !m.has(sid)) m.set(sid, g);   // 来源索引记录的 subId 是权威归属，优先于名字猜测
  }
  libData._subIdx = m;
  return m;
}
// 订阅站点键：kind 映射 + 主页 URL host 推导 → 归档组 site 目录名别名集
function subSiteKeys(s) {
  const byKind = { bilibili: ['bilibili'], 'bili-collection': ['bilibili'], 'bili-favorites': ['bilibili'], 'bili-watchlater': ['bilibili'], 'bili-articles': ['bilibili'],
    x: ['x', 'twitter'], youtube: ['youtube'], 'youtube-playlist': ['youtube'], weread: ['weread', 'weixin', '公众号'],
    'xhs-user': ['xiaohongshu', 'xhs', '小红书'], 'kuaishou-user': ['kuaishou', '快手'],
    'zhihu-user': ['zhihu', '知乎'], rss: ['rss'] };
  const keys = new Set(byKind[s && s.kind] || []);
  const host = String((s && s.url) || '').toLowerCase();
  const byHost = [[/bilibili\.com/, 'bilibili'], [/(^|\.)x\.com|twitter\.com/, 'twitter'],
    [/youtube\.com|youtu\.be/, 'youtube'], [/xiaohongshu\.com|xhslink\.com/, 'xiaohongshu'],
    [/kuaishou\.com/, 'kuaishou'], [/zhihu\.com/, 'zhihu'], [/mp\.weixin\.qq\.com/, 'weread'],
    [/pixiv\.net/, 'pixiv'], [/weibo\.com/, 'weibo'], [/instagram\.com/, 'instagram']];
  for (const [re, k] of byHost) if (re.test(host)) { keys.add(k); if (k === 'twitter') keys.add('x'); if (k === 'weread') keys.add('weixin'); }
  return keys;
}
// 作者 handle 精确标识（主页 URL 与条目 URL 都带 handle 的站点：X/Instagram）
function authorHandleFromUrl(url) {
  const m = /^https?:\/\/(?:www\.)?(?:x\.com|twitter\.com|instagram\.com)\/@?([A-Za-z0-9_\.]+)(?:[\/?#]|$)/i.exec(String(url || ''));
  if (!m) return null;
  const h = m[1].toLowerCase();
  return ['i', 'home', 'explore', 'search', 'p', 'reel', 'stories'].includes(h) ? null : h;
}
// 精确匹配（纯函数供单测）：① files src.subId 权威归属 ② 站点兼容 +
// uploader 与订阅名全等（或作者 handle 全等）且候选唯一。子串包含不再
// 匹配；候选 >1（同名跨站、或另一订阅也同名同站）判歧义不自动匹配，
// 返回 ambiguous 供 UI 显形让用户确认。删除/取消订阅只吃精确结果。
function matchGroupForSub(s, groups, allSubs) {
  if (!s || !Array.isArray(groups)) return { group: null, via: null, ambiguous: [] };
  for (const g of groups) {
    if ((g.files || []).some(f => f.src && f.src.subId === s.id)) return { group: g, via: 'subId', ambiguous: [] };
  }
  const nm = String(s.name || '').trim().toLowerCase();
  const handle = authorHandleFromUrl(s.url);
  const siteKeys = subSiteKeys(s);
  const candidates = groups.filter(g => {
    const site = String(g.site || '').trim().toLowerCase();
    if (siteKeys.size && site && !siteKeys.has(site)) return false;   // 站点不兼容直接排除（同名跨站）
    const gHandles = new Set((g.files || []).map(f => authorHandleFromUrl(f.src && f.src.url)).filter(Boolean));
    if (handle && gHandles.size && !gHandles.has(handle)) return false;   // handle 明确不一致排除
    const nameHit = !!nm && String(g.uploader || '').trim().toLowerCase() === nm;
    const handleHit = !!handle && gHandles.has(handle);
    return nameHit || handleHit;
  });
  if (candidates.length === 1) {
    // 另一条订阅也精确命中同一组（同名同站双订阅）→ 归属歧义，不自动认领
    const rivals = (allSubs || []).filter(o => o && o.id !== s.id
      && matchGroupForSub(o, groups, []).group === candidates[0]);
    if (rivals.length) return { group: null, via: null, ambiguous: candidates };
    return { group: candidates[0], via: 'exact', ambiguous: [] };
  }
  return { group: null, via: null, ambiguous: candidates };
}
function findGroupForSub(s) {
  if (!s) return null;
  const groups = (typeof libData !== 'undefined' && libData && Array.isArray(libData.groups)) ? libData.groups : [];
  const subs = typeof subsItems !== 'undefined' ? subsItems : [];
  // 渲染期同订阅多次查询（行/claimed/抽屉）：按 libData 对象 + 订阅集签名缓存
  if (typeof libData !== 'undefined' && libData) {
    // 夜审计⑤：签名只含 id 时改名/改址/改 kind 后缓存不失效，旧认领
    // 结果 stale 持续（下钻/抽屉/整组删除吃错组）——签名含匹配输入全集
    const sig = JSON.stringify(subs.map(x => [x.id, x.name || '', x.url || '', x.kind || '']));
    if (!libData._matchCache || libData._matchSig !== sig) { libData._matchCache = new Map(); libData._matchSig = sig; }
    if (libData._matchCache.has(s.id)) return libData._matchCache.get(s.id).group;
    const r = matchGroupForSub(s, groups, subs);
    libData._matchCache.set(s.id, r);
    return r.group;
  }
  return matchGroupForSub(s, groups, subs).group;
}
function matchForSubCached(s) {
  const groups = (typeof libData !== 'undefined' && libData && Array.isArray(libData.groups)) ? libData.groups : [];
  const subs = typeof subsItems !== 'undefined' ? subsItems : [];
  findGroupForSub(s);   // 填充缓存
  return (libData && libData._matchCache && libData._matchCache.get(s.id)) || matchGroupForSub(s, groups, subs);
}
let subStatusFilter = 'all';
// 订阅主页排列（2026-12-27 主人拍板：参考图卡片网格作为可选排列）：list=发丝线行列表（默认）/ cards=卡片网格
let subLayout = 'list';
try { subLayout = localStorage.getItem('keepsake.subLayout') === 'cards' ? 'cards' : 'list'; } catch (e) {}
function setSubLayout(v) {
  subLayout = v === 'cards' ? 'cards' : 'list';
  try { localStorage.setItem('keepsake.subLayout', subLayout); } catch (e) {}
  syncSubLayoutSeg();
  renderSubsGallery();
}
function syncSubLayoutSeg() {
  const l = $('subLayoutListBtn'), c = $('subLayoutCardsBtn');
  if (l) { l.classList.toggle('active', subLayout !== 'cards'); l.setAttribute('aria-pressed', String(subLayout !== 'cards')); }
  if (c) { c.classList.toggle('active', subLayout === 'cards'); c.setAttribute('aria-pressed', String(subLayout === 'cards')); }
}
// ===== GAP-02 修复（2026-12-07 会审定性）：三槽正交状态机 =====
// 旧缺陷：paused/冷却/检查失败互斥串行判定排在删帖警报之前——删帖红警被「已暂停/冷却中/检查失败」掩盖，
//         且筛「需关注」看不到暂停+删帖的订阅；首检失败时 meta 文案误判「尚未检查」。
// 新模型：健康槽（paused>失败>冷却>待首检>正常）+ 删帖警报槽（正交，有删帖强制升 attention/err，不随健康态消失）+ 新鲜度槽（meta 文案区分首检失败/从未检查）。
function subUiState(s, now = Date.now()) {
  const paused = !!(s.userPaused || s.paused);
  const coolLeft = Math.max(0, (s._observability?.cooldownUntil || 0) - now);
  const recentFail = !!(s.lastError && (!s.lastCheck || (s.lastFailAt || 0) > (s.lastCheck || 0)));
  const goneN = s.sourceDeleted || 0;
  let health;
  if (paused) health = { bucket:'paused', tone:'', label:'已暂停' };
  else if (recentFail) health = { bucket:'attention', tone:'err', label:/登录|过期|扫码|cookie/i.test(String(s.lastError||'')) ? '需重新登录' : '检查失败' };
  else if (coolLeft > 0) health = { bucket:'attention', tone:'warn', label:'冷却中' };
  else if (!s.lastCheck) health = { bucket:'ok', tone:'', label:'待首检' };
  else health = { bucket:'ok', tone:'ok', label:'已对齐' };
  if (goneN > 0) {   // 删帖警报槽：正交升位，绝不被健康态掩盖
    health.bucket = 'attention';
    health.tone = 'err';
    if (health.label !== '检查失败') health.label = health.label === '已对齐' || health.label === '待首检' ? '源站已删' : `源站已删·${health.label}`;
  } else if (s.goneSuspected && Object.keys(s.goneSuspected).length) {   // A1：疑似消失次级警报（低于确认删除）
    health.bucket = 'attention';
    if (health.tone !== 'err') health.tone = 'warn';
    if (health.label === '已对齐' || health.label === '待首检') health.label = '疑似消失';
  }
  return { ...health, coolLeft, gone: goneN > 0, recentFail, paused };   // P3：paused 正交透出——删帖升 attention 后 bucket 不再是 paused，按钮/筛选不得据 bucket 判暂停
}
// 收藏夹游客态徽章：accessMode 由后端坐实后写在 sub 上（guest=公开夹游客读、auth=私密夹登录态读）
function accessModeBadge(s) {
  if (!s || (s.accessMode !== 'guest' && s.accessMode !== 'auth')) return '';
  const at = s.accessProbeAt ? new Date(s.accessProbeAt).toLocaleDateString('zh-CN') : '';
  return s.accessMode === 'guest'
    ? `<span class="tag ok" title="公开收藏夹：检查走游客态、不带登录 Cookie（保号）${at ? ' · ' + at + ' 坐实' : ''}">游客态</span>`
    : `<span class="tag warn" title="私密收藏夹：游客读不到，检查走登录态；满 7 天自动复探游客（转公开自动切回保号）${at ? ' · ' + at + ' 坐实' : ''}">登录态</span>`;
}
function renderSubsGallery() {
  const el = $('libList'); if (!el) return;
  syncSubLayoutSeg();
  if (libSelSet.size) { libSelSet.clear(); syncLibBulk(); }   // 多选只在档案视图有意义：切走即清，bulk-bar 不跨视图悬挂
  const subs = (subsItems || []).slice().sort((a, b) => (b.lastCheck || 0) - (a.lastCheck || 0));
  const kpi = $('subKpi');
  if (kpi) {
    const totalArc = subs.reduce((a, s) => a + (s.knownCount || 0), 0);
    const totalGone = subs.reduce((a, s) => a + (s.sourceDeleted || 0), 0);
    const week = (items || []).filter(t => t.status === 'done' && (t.endTs || t.ts || t.doneAt || 0) > Date.now() - 7 * 864e5).length;
    const fmtN = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    kpi.innerHTML = '<span>订阅 <b>' + subs.length + '</b></span><i>·</i><span>已归档 <b>' + fmtN(totalArc) + '</b></span><i>·</i><span>本周新增 <b>' + week + '</b></span><i>·</i><span class="del">源头已删 <b>' + totalGone + '</b></span>';
  }
  const counts = { all:subs.length, ok:0, attention:0, paused:0 };
  subs.forEach(s => { const ui = subUiState(s); counts[ui.bucket]++; if (ui.paused && ui.bucket !== 'paused') counts.paused++; });   // 暂停+删帖同时计入两档（正交）
  document.querySelectorAll('#rvSubFilters [data-sub-filter]').forEach(chip => {
    const n = counts[chip.dataset.subFilter] || 0;
    chip.setAttribute('aria-pressed', chip.dataset.subFilter === subStatusFilter ? 'true' : 'false');
    const num = chip.querySelector('.rv-chip__n'); if (num) num.textContent = n;
  });
  const kw = libKw.toLowerCase();
  const list = subs.filter(s => { const ui = subUiState(s); return (subStatusFilter === 'all' || ui.bucket === subStatusFilter || (subStatusFilter === 'paused' && ui.paused)) && (!kw || String(s.name || '').toLowerCase().includes(kw)); });
  if (!subs.length) {
    // P3 空订阅不得遮住本地归档：已有本地档案时试订卡下方给出直达入口
    const localN = (libData && Array.isArray(libData.groups)) ? libData.groups.reduce((a, g) => a + (g.fileCount || (g.files || []).length), 0) : 0;
    el.innerHTML = EMPTY_SUB_TRY + (localN
      ? `<div class="rv-state" style="margin-top:14px"><div class="rv-state__title">本地已有 ${localN} 件归档</div><div class="rv-state__desc">还没有订阅不等于没有档案——手动保存与历史归档都在档案库里。</div><div class="rv-state__actions"><button class="rv-btn rv-btn--primary" onclick="libViewGo('manual')">查看本地归档</button></div></div>`
      : '');
    return;
  }
  if (!list.length) {
    el.innerHTML = '<div class="rv-state"><div class="rv-state__title">没有匹配的订阅</div><div class="rv-state__desc">当前状态筛选或搜索条件下没有结果，换一个条件即可。</div><div class="rv-state__actions"><button class="rv-btn" onclick="rvSubFilterGo(\'all\')">查看全部订阅</button></div></div>';
    return;
  }
  // 1:1 preview 订阅行：inset-group 内 ks-row 发丝线列表（site-badge + 标题 + meta + 删帖 tag + 状态 tag + 三件套动作）
  // 2026-12-27：同一份数据同时产出 row（列表）与 card（卡片网格）两种排列，动作/徽章零逻辑分叉
  const toneCls = t => t === 'ok' ? 'ok' : t === 'err' ? 'err' : t === 'warn' ? 'warn' : 'neutral';
  const cells = list.map((s, i) => {
    const ui = subUiState(s), paused = ui.paused, grp = findGroupForSub(s), bf = subBackfillState(s.id), delN = s.sourceDeleted || 0;   // P3：暂停+删帖按钮须是「恢复追更」而非「同步」（与 subSmartAct 实际动作一致）
    let pri;
    if (bf) pri = `<button type="button" class="ks-btn pri" onclick="pauseBackfill('${escAttr(s.id)}',event)">暂停回溯</button>`;
    else if (ui.coolLeft > 0) pri = `<button type="button" class="ks-btn" disabled data-cool-until="${s._observability.cooldownUntil}" title="站点冷却中：防止连点触发连续失败自动暂停，${coolFmt(ui.coolLeft)}后自动恢复">冷却 ${coolFmt(ui.coolLeft)}</button>`;
    else pri = `<button type="button" class="ks-btn" onclick="subSmartAct('${escAttr(s.id)}',event)">${paused ? '恢复追更' : /需重新登录/.test(ui.label) ? '重新登录' : '同步'}</button>`;
    // A1 证据分级：疑似消失（橙，未达确认阈值）与确认删除（红）分列；徽章 title 展示证据依据（轮数/时间）
    const susIds = s.goneSuspected ? Object.keys(s.goneSuspected) : [];
    const renEvs = s.renameEvents || [];   // V07-08a 改名审计显形（去重 id 数；账本截断时 ≥ 前缀防低估）
    const renN = new Set(renEvs.map(e => e.id)).size;
    const renTotal = s.renameTotal || renEvs.length;
    const renTag = renN ? `<span class="tag" role="button" tabindex="0" onclick="event.stopPropagation();openRenamedModal('${escAttr(s.id)}')" style="cursor:pointer" title="源站清单改名审计：累计 ${renTotal} 次改名记录（ids 不变，点击查看明细）——改名≠移出，本地文件不受影响">${renTotal > renEvs.length ? '≥' : ''}${renN} 条已改名</span>` : '';
    const susMaxN = susIds.reduce((m, id) => Math.max(m, (s.goneSuspected[id].n || 0)), 0);
    const sus = susIds.length ? `<span class="tag warn" role="button" tabindex="0" onclick="event.stopPropagation();openGoneSuspected('${escAttr(s.id)}')" style="cursor:pointer" title="连续 ${susMaxN} 轮检查未在列表中观察到（不足 ${3} 轮确认阈值）——可能删帖、可能窗口滑动/接口瞬断，等待复核">疑似消失 ${susIds.length}</span>` : '';
    const goneAckedN = (() => { try { return Number(localStorage.getItem('ks-gone-ack:' + s.id)) || 0; } catch (e) { return 0; } })();
    // 删帖徽章：未确认=红色警报；已确认=静音成中性样式但仍可点开对照（随时可查），删除数增长恢复红色
    const gone = !delN ? '' : delN > goneAckedN
      ? `<span class="tag gone" role="button" tabindex="0" onclick="event.stopPropagation();openGoneCompare('${escAttr(s.id)}')" style="cursor:pointer">已删 ${delN}</span>`
      : `<span class="tag" role="button" tabindex="0" onclick="event.stopPropagation();openGoneCompare('${escAttr(s.id)}')" style="cursor:pointer" title="删帖记录（已确认过，静音中）——点击随时查看对照清单">已删 ${delN}</span>`;
    // P1：公众号待基线中间篇待补显形——articles 接口不可用期间只追最新篇，中间篇等接口恢复自动补
    const gap = s.baselineGapPending ? `<span class="tag warn" title="公众号文章列表接口暂不可用：当前只追到最新一篇，中间篇将在接口恢复后自动补齐">中间篇待补</span>` : '';
    // 夜审计②⑥①：增量断档/回溯窗口拉满/自动回溯连续失败显形，不静默假完成
    const gapTag = s.gapPending ? `<span class="tag warn" title="本轮检查窗口与已知内容零重叠，中间可能有漏下条目——可补的平台已自动补回溯，补不了的请手动回溯确认">疑似断档</span>` : '';
    const bfTag = s.backfillWindowCapped ? `<span class="tag warn" title="公众号回溯已拉满 5 页（约 100 篇）且仍有更早文章，未确认拉完——更早历史请用公众平台后台回溯">回溯未拉完</span>`
      : s.backfillFailedAt ? `<span class="tag warn" title="自动回溯连续失败已停自动重试${s.backfillLastError ? '：' + escHtmlAttr(s.backfillLastError) : ''}——排查后可手动回溯重试">回溯失败</span>` : '';
    // P2（第三批⑦）：确定性失败条目显形——退避中/已达上限不再每轮重打站点，
    // 手动点「同步」可立即重试；不显形用户只会以为内容没更新。
    const failTag = s.failedCount ? `<span class="tag warn" title="${s.failedExhausted ? s.failedExhausted + ' 条已达自动重试上限、其余退避中' : '失败条目退避重试中'}——点「同步」可立即重试">${s.failedExhausted ? '下载失败 ' + s.failedCount + '（已停自动重试）' : '下载失败 ' + s.failedCount + '（退避中）'}</span>` : '';
    // 订阅健康度=数字对（借鉴 Sonarr have/total，clean-room）：已归档总数 + 近 7 天新增（真实 mtime 统计）
    const sGrp = findGroupForSub(s);
    const week7 = Date.now() - 7 * 864e5;
    const sWeek = sGrp && Array.isArray(sGrp.files) ? sGrp.files.filter(f => (f.mtime || 0) > week7).length : 0;
    const absSync = s.lastCheck ? new Date(s.lastCheck).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
    const stateMeta = paused ? '已暂停：不自动检查、不自动下载，点「恢复追更」继续'
      : ui.coolLeft > 0 ? '站点冷却中，约 ' + coolFmt(ui.coolLeft) + ' 后自动恢复检查'
      : ui.recentFail ? (/登录|过期|扫码|cookie/i.test(String(s.lastError || '')) ? '登录已过期：重新登录后点「同步」' : '上次检查失败：' + esc(friendlySubFail(s.lastError)).slice(0, 60))
      : s.lastCheck ? '上次同步 ' + absSync + '（' + esc(timeAgo(s.lastCheck)) + '）'
      : '尚未检查：添加后首轮检查会自动进行';
    const meta = `${esc(subKindLabel(s.kind))} · ${esc(SUB_CONTENT_LABEL[String(s.kind).toLowerCase()] || '内容')} · 已归档 ${s.knownCount == null ? '–' : s.knownCount} 件${sWeek ? ' · 近 7 天新增 ' + sWeek : ''}${bf ? ' · 回溯 ' + bf.pct + '%' : ''} · ${stateMeta}${delN ? ' · 检测到 ' + delN + ' 件源站已删，本地副本已保留' : ''}${s.removedCount && s.kind !== 'bili-watchlater' ? ' · ' + s.removedCount + ' 条已移出清单，本地保留' : ''}${s.accessMode === 'auth' && s.accessProbeAt ? ' · 游客复探 ' + new Date(s.accessProbeAt + 7 * 864e5).toLocaleDateString('zh-CN') : ''}${s.ownerMismatch ? ' · 登录账号不一致，同步已暂停' : ''}${s.swapSuspect ? ' · 疑似换号，同步已暂停（订阅设置里确认）' : ''}`;
    const bar = bf ? `<div class="row-progress"><i style="transform:scaleX(${Math.max(0.02, bf.pct / 100)})"></i></div>` : '';
    const healthBadge = `<span class="tag ${toneCls(ui.tone)}">${esc(ui.label)}${delN && /源站已删/.test(ui.label) ? ' ' + delN : ''}</span>`;
    const invalidN = Array.isArray(s.invalidIds) ? s.invalidIds.length : 0;
    const invalidTag = invalidN ? `<span class="tag warn" title="源站列表中 ${invalidN} 条为失效占位（已下架/不可见），未入队、不判移出——源站恢复可见后下轮检查自动处理">失效占位 ${invalidN}</span>` : '';
    const extraBadges = [gap, gapTag, bfTag, failTag, renTag, invalidTag, accessModeBadge(s)].join('');
    const pauseBtn = paused ? `<button type="button" class="ks-btn sm" disabled title="已暂停：点「恢复追更」继续">暂停</button>` : `<button type="button" class="ks-btn sm" onclick="event.stopPropagation();pauseSub('${escAttr(s.id)}')">暂停</button>`;
    const backBtn = `<button type="button" class="ks-btn sm" onclick="event.stopPropagation();backfillSub('${escAttr(s.id)}')">回溯</button>`;
    // 立即复探走现有单查入口；auth 未满 7 天后端仍走登录态（无强制复探 IPC），title 如实说明不谎报
    const reprobeBtn = (s.accessMode === 'guest' || s.accessMode === 'auth')
      ? `<button type="button" class="ks-btn sm" onclick="event.stopPropagation();checkSub('${escAttr(s.id)}')" title="${s.accessMode === 'auth' ? '立即检查一次；距上次坐实未满 7 天时仍走登录态，满 7 天自动复探游客' : '立即检查一次（游客态）'}">立即复探</button>` : '';
    const priSm = pri.replace('ks-btn pri', 'ks-btn sm');
    const row = `<div class="subrow" role="button" tabindex="0" onclick="enterSubGroup('${escAttr(s.id)}')" title="进入「${escHtmlAttr(s.name)}」的归档" onkeydown="if(event.key==='Enter'){this.click()}">${authorAvatar(s.name,34)}<div class="sub-main"><div class="sub-name">${esc(s.name || '—')} ${healthBadge}${sus}${extraBadges}</div><div class="meta">${meta}</div></div><span class="row-actions">${priSm.replace('ks-btn','ks-btn sm')}${pauseBtn}${backBtn}${reprobeBtn}<button type="button" class="ks-btn sm sgc-more" onclick="subMoreMenu('${escAttr(s.id)}',event)" aria-label="更多操作" title="查看归档 / 打开文件夹 / 复制源地址 / 暂停 · 取消订阅">···</button></span>${bar}</div>`;
    // 卡片排列（2026-12-27 主人参考图）：头像+名称+来源、状态徽章右上、删帖/异常徽章次行、健康 meta、动作区
    const card = `<div class="subcard" role="button" tabindex="0" onclick="enterSubGroup('${escAttr(s.id)}')" title="进入「${escHtmlAttr(s.name)}」的归档" onkeydown="if(event.key==='Enter'){this.click()}"><div class="subcard-top">${authorAvatar(s.name,38)}<div class="subcard-id"><div class="subcard-name">${esc(s.name || '—')}</div><div class="subcard-src">${esc(subKindLabel(s.kind))}</div></div><span class="subcard-status">${healthBadge}</span></div>${(sus || extraBadges) ? `<div class="subcard-badges">${sus}${extraBadges}</div>` : ''}${bar}<div class="meta subcard-meta">${meta}</div><div class="subcard-acts">${priSm}${pauseBtn}${backBtn}${reprobeBtn}<button type="button" class="ks-btn sm" onclick="event.stopPropagation();enterSubGroup('${escAttr(s.id)}')">查看归档</button><button type="button" class="ks-btn sm sgc-more" onclick="subMoreMenu('${escAttr(s.id)}',event)" aria-label="更多操作" title="打开文件夹 / 复制源地址 / 暂停 · 取消订阅">···</button></div></div>`;
    return { row, card };
  });
  const rows = cells.map(c => c.row).join('');
  // P2 第四批⑤：归属判定用全部订阅而非筛选后 list——旧实现筛选（状态/
  // 关键词）掉的订阅其归档组被误标「没有订阅归属的本地文件」
  const claimed = new Set(subs.map(s => { const g = findGroupForSub(s); return g ? g.key : null; }).filter(Boolean));
  const others = (libData?.groups || []).filter(g => !claimed.has(g.key) && (!kw || String(g.uploader || '').toLowerCase().includes(kw) || String(g.site || '').toLowerCase().includes(kw)));
  const othersCard = '<section class="card dash-card"><div class="chead"><h2 class="sec">其他归档</h2><span class="meta">无订阅归属的本地文件组</span></div>' +
    (others.length ? others.map(g => `<div class="orow" role="button" tabindex="0" onclick="enterLibGroup('${escAttr(g.key)}')" onkeydown="if(event.key==='Enter'){this.click()}"><span class="adot a${(String(g.uploader||'').length % 6) + 1}"></span><span class="tt">${esc(g.uploader || '—')}</span><span class="meta">${g.fileCount || 0} 件${g.sizeText ? ' · ' + esc(g.sizeText) : ''}</span><button type="button" class="btn-ghost" onclick="event.stopPropagation();openLibDrawer('${escAttr(g.key)}')">查看 ›</button></div>`).join('')
      : '<div class="orow"><span class="tt meta">暂无无归属文件组</span></div>') + '</section>';
  // 排列切换：cards=卡片网格（2026-12-27 主人拍板可选排列），list=默认发丝线行列表
  el.innerHTML = subLayout === 'cards'
    ? '<div class="sub-cards">' + cells.map(c => c.card).join('') + '</div>' + othersCard
    : '<div class="card sub-list-card">' + rows + '</div>' + othersCard;   // 试订只在订阅页空白（无订阅）时显示，添加订阅后自动消失
}
function rvSubFilterGo(v) { subStatusFilter = v; renderSubsGallery(); }
// 订阅卡点击：原地下钻进该订阅的归档（2026-11-25 拍板：不再跳「所有归档」视图）
function enterSubGroup(id) {
  const s = (subsItems || []).find(x => x.id === id);
  if (!s) return;
  const g = findGroupForSub(s);
  if (!g) {
    // P1⑤ 同名歧义：不自动认领，列候选组（站点/文件数）让用户确认进哪组
    const amb = matchForSubCached(s).ambiguous || [];
    if (amb.length) {
      openModal('同名归档组 · 请选择', `<div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:10px">「${esc(s.name)}」有 ${amb.length} 个同名归档组，无法自动判定归属（为防认错作者）。请选择要进入的一组：</div>` +
        amb.map(x => `<button type="button" class="gone-row" onclick="closeModal();enterLibGroup('${escAttr(x.key)}')"><span class="g-title">${esc(x.uploader || '—')}</span><span class="g-date">${esc(siteLabel(x.site))} · ${x.fileCount || 0} 个文件</span></button>`).join(''));
      return;
    }
    // 名字匹配不到归档文件夹：不谎报「没有内容」——订阅明明有计数，多半是目录名与订阅名对不上
    if ((s.knownCount || 0) > 0 && confirm(`「${s.name}」有 ${s.knownCount} 条已归档，但没能精确匹配到归档文件夹。\n要打开下载目录找一下吗？`)) openSubFolder(s.id);
    else toast('「' + s.name + '」还没有归档内容——追更下载后自动出现在这里');
    return;
  }
  libGroup = g.key; authorKind = 'all'; authorTab = 'all'; try { markSide('lib', libView); } catch (e) {}
  _clearLibFilterState();   // 进组不继承顶层筛选（作者/站点 facet 会把组内容滤空）
  try { renderLibrary(); } catch (e) {}
  window.scrollTo(0, 0); const mc = document.querySelector('.main'); if (mc) mc.scrollTop = 0;
}
// 暂停订阅（管理页「订阅设置」用；恢复走 resumeSub）
async function pauseSub(id) {
  // 乐观更新试点（v2 落地）：同 resumeSub——本地先行，失败回滚绝不静默
  const rollback = _applyOptimisticSub(id, { userPaused: true });
  const r = await window.keepsake.subsUpdate(id, { userPaused: true });
  if (r && r.ok === false) { rollback(); return toast((r.reason || '暂停失败') + '——已恢复原状态'); }
  toast('已暂停自动检查与下载（已下载文件保留）');
}
// 乐观更新共用：改本地 subsItems → 直渲染（不走 loadSubs 重拉，否则会被后端旧值冲掉）；返回回滚函数
function _applyOptimisticSub(id, patch) {
  const it = (subsItems || []).find(x => x.id === id);
  if (!it) return () => {};
  const snap = { ...it };
  Object.assign(it, patch);
  renderSubs(); refreshNavCounts();
  return () => { Object.assign(it, snap); renderSubs(); refreshNavCounts(); };
}
// 订阅卡单一智能按钮（2026-11-25 拍板）：检查+下载+暂停+恢复合并为一个按钮，按状态出对应动作
// 正常态：追更 = 立即检查，后端检查时新内容自动入队下载；暂停态：恢复追更 = 恢复 + 立即查一轮
// UI v4 §5.1 回溯态：回溯本质是「拉清单入队」，进度/暂停都从队列任务推算（复用现有 snapshot/cancel，零后端改动）
// gdl/x 型回溯 = 单个 [订阅回溯] 全量任务（用其下载 progress）；逐条型 = _subId 匹配的一组任务（已完成/总数）
function subBackfillState(id) {
  const list = (typeof items === 'undefined' ? [] : (items || [])).filter(t => t && t._subId === id && String(t.title || '').startsWith('[订阅回溯]'));
  if (!list.length) return null;
  const act = list.filter(t => t.status === 'queued' || t.status === 'downloading' || t.status === 'held');   // P2 第四批②：held=限流冷却挂起也是未完成回溯——旧实现排除 held，暂停漏取消、冷却到期自动续跑且 toast 谎报已暂停；全 held 时连暂停按钮都不出
  if (!act.length) return null;
  const dl = act.find(t => t.status === 'downloading');
  const doneN = list.filter(t => t.status === 'done').length;
  const pct = dl ? Math.min(99, Math.max(1, Math.round(dl.progress || 0))) : Math.min(99, Math.max(1, Math.round(doneN / list.length * 100)));
  return { pct, ids: act.map(t => t.id) };
}
async function pauseBackfill(id, ev) {
  ev.stopPropagation();
  const bf = subBackfillState(id);
  if (!bf) return;
  let okN = 0, badN = 0;
  for (const tid of bf.ids) {
    try { const r = await window.keepsake.cancel(tid); (r && r.ok === false) ? badN++ : okN++; }
    catch (e) { badN++; }
  }
  // P2 第四批②：取消结果如实报——有失败不谎报已暂停（失败项仍会继续/冷却后自动续跑）
  toast(badN ? `暂停回溯未完全成功：已取消 ${okN} 项，${badN} 项取消失败仍会继续——稍后再点一次暂停` : '已暂停回溯：未下载的回溯任务已取消（含冷却挂起项），已完成的文件保留');
  try { items = await window.keepsake.snapshot(); } catch (e) {}
  if (libView === 'subs') { try { renderLibrary(); } catch (e) {} }
}
function loginCardForSub(s) {
  const k = String((s && s.kind) || '').toLowerCase(), u = String((s && s.url) || '').toLowerCase();
  if (k.startsWith('bili') || u.includes('bilibili.com')) return 'set-bili';
  if (k === 'weread' || u.includes('weixin.qq.com')) return 'set-weread';
  if (k.includes('pixiv') || u.includes('pixiv.net')) return 'set-pixiv';
  if (/xhs|xiaohongshu|douyin|kuaishou|zhihu/.test(k + ' ' + u)) return 'set-native';
  return 'set-cookies';
}
async function subSmartAct(id, ev) {
  ev.stopPropagation();
  const s = (subsItems || []).find(x => x.id === id);
  const wasPaused = !!(s && (s.userPaused || s.paused));
  // 「重新登录」按钮必须真去登录：跳对应站点通行证卡，不再只做一次注定失败的同步
  if (s && !wasPaused && /登录|过期|扫码|cookie/i.test(String(s.lastError || '')) && s.lastError && (!s.lastCheck || (s.lastFailAt || 0) > (s.lastCheck || 0))) {
    _gotoSettingsCard(loginCardForSub(s));
    toast('在「站点通行证」重新登录后，回到订阅页点「同步」');
    return;
  }
  const btn = ev.currentTarget;
  btn.classList.add('busy');
  btn.innerHTML = ico('retry', 13) + ' 处理中…';
  try {
    if (wasPaused) await resumeSub(id);      // toast「已恢复检查」+ loadSubs
    await checkSub(id);                       // toast「检查中…」+ 结果反馈；新内容后端自动入队
  } catch (e) { toast('操作失败：' + (e.message || e)); }
  finally {
    btn.classList.remove('busy');
    if (libView === 'subs') { try { renderLibrary(); } catch (e) {} }   // 暂停/恢复后卡片立即重绘（按钮/徽标随状态切换）
  }
}
let libManualOnly = false, libSortAsc = false;
let authorTab = 'all';
let authorKind = 'all';   // 作者作品类型钮：all/video/image/text（与源站已删页签正交）
let authorGrid = true;    // 作者页默认封面网格（参考图03），与档案页列表/网格偏好独立
// 作者作品封面卡（参考图03：封面+类型角标+时长/图数+标题+日期大小+状态徽章+左上勾选）
function workCard(it, gone, sus) {
  const { g, f } = it, stem = f.name.replace(/\.[^.]+$/, '');
  const snapCover = f.src && f.src.snap && f.src.snap.cover;
  const cover = f.kind === 'image' ? f.path : (snapCover && /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(snapCover) ? snapCover : null);
  let h = 0; const nm = String(g.uploader || stem); for (const c of nm + stem) h = (h * 31 + c.codePointAt(0)) % 997;
  const kindZh2 = f.kind === 'video' ? '视频' : f.kind === 'image' ? '图文' : f.kind === 'audio' ? '音频' : '文章';
  const dur = f.src && f.src.snap && f.src.snap.dur;
  const snap = (f.src && f.src.snap) || {};
  const imgN = snap.count || snap.imgCount || snap.imageCount || f.imgCount || f.imageCount;
  const readMin = snap.readMin || snap.readingMin || (f.article && (f.article.readMin || f.article.readingMin || (f.article.textLength ? Math.max(1, Math.round(f.article.textLength / 400)) : null))) || (snap.words ? Math.max(1, Math.round(snap.words / 400)) : (snap.text ? Math.max(1, Math.round(String(snap.text).length / 400)) : null));
  const durTxt = dur ? Math.floor(dur / 60) + ':' + String(Math.round(dur % 60)).padStart(2, '0')
    : (f.kind === 'image' && imgN) ? imgN + ' 图'
    : (f.kind === 'article' && readMin) ? '约 ' + readMin + ' 分钟' : '';
  const d = f.mtime ? new Date(f.mtime) : null;
  const dateTxt = d ? (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日' : '—';
  const asrSt = (typeof asrStates !== 'undefined' && asrStates[f.path]) ? asrStates[f.path].state : null;
  const asrPend = !asrSt && window._asrQueueState && (window._asrQueueState.pending || []).some(x => x.mediaPath === f.path);
  const pill = gone ? '<span class="tag gone">源站已删 · 本地保留</span>'
    : sus ? '<span class="tag warn" title="连续多轮未在源站列表观察到，未达确认删除阈值">疑似消失 · 本地保留</span>'
    : (asrSt === 'running' || asrSt === 'preparing' || asrPend) ? '<span class="tag run">转写待处理</span>'
    : asrSt === 'error' ? '<span class="tag err">转写失败</span>'
    : (f.article && f.article.editedAt) ? '<span class="tag warn" title="原文与存档不一致，本地存档未改动">内容有编辑</span>'
    : f.hasText ? '<span class="tag run">文稿已生成</span>' : '<span class="tag ok">已归档</span>';
  return `<div class="work-card${libSelSet.has(f.path) ? ' sel' : ''}" role="button" tabindex="0" onclick="openFileDrawer('${escAttr(g.key)}','${escAttr(f.path)}')" onkeydown="if(event.key==='Enter'){this.click()}">
    <div class="work-cover a${h % 6 + 1}">${cover ? `<img loading="lazy" alt="" src="${localImgUrl(cover)}" onerror="this.remove()">` : ''}
      <label class="work-sel" onclick="event.stopPropagation()"><input type="checkbox" ${libSelSet.has(f.path) ? 'checked' : ''} onchange="toggleLibSel('${escAttr(f.path)}',this.checked,this)" onclick="event.stopPropagation()" title="多选"></label>
      <span class="work-kind">${kindZh2}</span>${durTxt ? `<span class="work-dur">${durTxt}</span>` : ''}</div>
    <div class="work-body"><div class="work-title" title="${escHtmlAttr(stem)}">${esc(stem)}</div>
    <div class="meta">${esc(g.uploader || '')} · ${dateTxt} · ${esc(f.sizeText || '—')}${f.src && f.src.via && f.src.via !== 'sub' ? ' · 手动保存' : ''}</div><div class="work-pill">${pill}</div></div></div>`;
}
let libUnfold = new Set();     // 档案库按人分组：展开中的人名集合（默认全折叠，点组头展开——2026-12-06 主人拍板）
function toggleLibFold(up) { if (libUnfold.has(up)) libUnfold.delete(up); else libUnfold.add(up); renderLibrary(); }
let libFacets = { site:'', kind:'', tag:'', author:'', time:'all', tagsFilter:[], starred:false };   // V07-07 +tagsFilter/starred
function libraryItems() {
  const out = [];
  for (const g of (libData?.groups || [])) for (const f of (g.files || [])) {
    const only = !['video','image','article'].includes(f.kind);
    const manual = !!(f.src && f.src.via && f.src.via !== 'sub');
    out.push({g,f,only,manual});
  }
  return out;
}
function libFacetSet(key, value) { libFacets[key] = value; renderLibrary(); }
function toggleManualOnly() { libManualOnly = !libManualOnly; const b=$('rvManualChip');if(b)b.setAttribute('aria-pressed',String(libManualOnly)); renderLibrary(); }
function toggleLibSort() { libSortAsc=!libSortAsc; const b=$('rvLibSort');if(b)b.textContent=libSortAsc?'最早归档 ↑':'最新归档 ↓';renderLibrary(); }
function libFacetHTML(items) {
  const base = libGroup ? items.filter(it=>it.g.key===libGroup) : items;
  const tally = fn => {const m=new Map();base.forEach(it=>{const k=fn(it);if(k)m.set(k,(m.get(k)||0)+1);});return [...m].sort((a,b)=>a[0].localeCompare(b[0],'zh-CN'));};
  const row = (key,label,pairs) => `<h2>${label}</h2>${pairs.map(([name,n])=>`<button class="rv-facet__item" data-facet-key="${escHtmlAttr(key)}" data-facet-value="${escHtmlAttr(name)}" aria-pressed="${libFacets[key]===name?'true':'false'}" onclick="libFacetSet('${escAttr(key)}','${libFacets[key]===name?'':escAttr(name)}')"><span>${esc(name)}</span><b class="rv-num">${n}</b></button>`).join('')}`;
  const tags=[];
  if(base.some(it=>it.f.hasText))tags.push(['有文稿',base.filter(it=>it.f.hasText).length]);
  if(base.some(it=>it.manual))tags.push(['手动保存',base.filter(it=>it.manual).length]);
  return `<aside class="rv-facet" aria-label="档案分面">${row('site','站点',tally(it=>it.g.site||'未分类'))}<hr>${row('kind','形态',tally(it=>kindZh(it.f.kind)))}<hr>${row('tag','标记',tags)}</aside>`;
}
function rvLibEmpty(title,desc,action='switchPage(\'tasks\')',label='去任务队列') {
  return `<div class="rv-state"><div class="rv-state__title">${esc(title)}</div><div class="rv-state__desc">${esc(desc)}</div><div class="rv-state__actions"><button class="rv-btn rv-btn--primary" onclick="${action}">${esc(label)}</button></div></div>`;
}
// ===== 档案库卡片同位多选（preview 终态：0 位移复选框 + 吸顶 bulk-bar）=====
const libSelSet = new Set();
let libVisibleItems = [];   // P1④ 当前渲染可见集（筛选后 + 400 上限内），renderLibrary 每轮刷新；组头全选只许选这里的项
// 夜审计② 幽灵选中清理（纯函数供单测）：文件已被删/移走后 libSelSet
// 里的旧 path 永不清理——bulk-bar 假计数、失败项永清不掉。渲染拿到
// 全库清单时按现存 path 集剪除；扫描不完整时调用方不剪（防把暂时
// 没扫到的文件误清出选中集）。
function pruneLibSel(items) {
  if (!libSelSet.size) return 0;
  const valid = new Set((items || []).map(it => it.f.path));
  let n = 0;
  for (const path of [...libSelSet]) if (!valid.has(path)) { libSelSet.delete(path); n++; }
  return n;
}
function syncLibBulk() {
  const bar = $('libBulkBar'), n = $('libBulkN'), list = $('libList');
  if (n) n.textContent = libSelSet.size;
  if (bar) bar.classList.toggle('open', libSelSet.size > 0 && !libGroup);   // 作者页批量条在作者名称栏下方（内嵌 #authorBulkBar），全局条不重复出现
  const ab = $('authorBulkBar'); if (ab) { ab.classList.toggle('open', libSelSet.size > 0); const an = $('authorBulkN'); if (an) an.textContent = libSelSet.size;
    const asz = $('authorBulkSize'); if (asz && libData && Array.isArray(libData.groups)) { let sum = 0; for (const g of libData.groups) for (const f of (g.files || [])) if (libSelSet.has(f.path)) sum += Number(f.size) || 0; asz.textContent = fmtBytes(sum); } }
  if (list) list.classList.toggle('multi-active', libSelSet.size > 0);
}
function toggleLibSel(path, on, el) {
  // P2：on 必须是布尔（this.checked）——曾传 this 元素恒真，取消勾选失效、批量删除误删已取消文件
  if (on === true) libSelSet.add(path); else libSelSet.delete(path);
  if (el) { const c = el.closest('.ks-row, .lcard, .lib-card'); if (c) c.classList.toggle('sel', on === true); }
  syncLibBulk();
}
// P1④ 组头「全选」只选当前可见集（筛选后 + 渲染上限内）中该作者的项——
// 旧实现按作者全量选，筛选/上限外没看见的文件也被批量删。纯函数供单测。
function libVisibleSelectPaths(up, visibleItems) {
  return (visibleItems || []).filter(it => (it.g.uploader || '—') === up).map(it => it.f.path);
}
function libGroupSelectAll(up, ev) {
  if (ev) ev.stopPropagation();
  // 夜审计③：折叠组内文件不在可见集——点折叠组头「全选」先展开再选，
  // 选中项全部摆在用户眼前，不再静默选入没看见的文件
  if (!libUnfold.has(up)) { libUnfold.add(up); renderLibrary(); }
  const paths = libVisibleSelectPaths(up, libVisibleItems);
  paths.forEach(path => libSelSet.add(path));
  syncLibBulk(); renderLibrary();
  toast(`已选当前可见的 ${paths.length} 项（筛选与展示上限之外的未选）`);
}
// P1④ 批量删除确认范围文案（纯函数供单测）：按作者/站点列明构成，
// 并显形其中不在当前可见集的项数（改筛选后旧选择仍在时防误删没看见的）
function libSelScopeText(selPaths, items, visiblePaths) {
  const byPath = new Map((items || []).map(it => [it.f.path, it]));
  const visible = new Set(visiblePaths || []);
  const groups = new Map();
  let hidden = 0, unknown = 0;
  for (const path of selPaths || []) {
    const it = byPath.get(path);
    if (!it) { unknown++; continue; }
    const label = `${it.g.uploader || '—'}（${it.g.site || '未分类'}）`;
    groups.set(label, (groups.get(label) || 0) + 1);
    if (!visible.has(path)) hidden++;
  }
  const parts = [...groups.entries()].sort((a, b) => b[1] - a[1]).map(([label, n]) => `${label} ×${n}`);
  if (unknown) parts.push(`未知来源 ×${unknown}`);
  let text = `范围：${parts.join('、') || '无'}`;
  if (hidden) text += `\n注意：其中 ${hidden} 项不在当前展示范围内（被筛选/折叠/展示上限挡住，之前选的），也会一并移入回收站`;
  return text;
}
function clearLibSel() { libSelSet.clear(); syncLibBulk(); try { renderLibrary(); } catch (e) {} }
async function bulkLibTranscribe() {
  const paths = [...libSelSet].filter(p => /\.(mp4|mkv|webm|mov|avi|flv|m4a|mp3|wav)$/i.test(p));
  if (!paths.length) return toast('已选条目里没有可转写的音视频');
  try { const r = await window.keepsake.asrBatch(paths);
    toast(r && r.ok === false ? '批量转写未加入：' + (r.reason || '未知原因') : '已加入转写队列 ' + paths.length + ' 件（本地串行转写）');
  } catch (e) { toast('批量转写失败：' + translateError(e && e.message)); }
}
async function bulkLibAi() {
  const paths = [...libSelSet];
  if (!paths.length) return;
  let ok = 0; for (const p of paths) { try { const r = await window.keepsake.aiPack(p); if (r && r.ok) ok++; } catch (e) {} }
  toast(ok ? '已组装 ' + ok + '/' + paths.length + ' 件发给 AI（剪贴板为最后一件，贴进 AI 对话即可）' : '发给 AI 失败：所选条目暂无可组装的文稿/原文案');
}
let _bulkDeleting = false;
async function bulkLibDelete() {
  if (_bulkDeleting) return;   // P3 忙碌守卫：执行中重复点击不重入
  // 夜审计②：确认前先剪幽灵选中，计数与范围只报现存文件
  if (libData && libData.complete !== false) { pruneLibSel(libraryItems()); syncLibBulk(); }
  if (!libSelSet.size) return;
  const scope = libSelScopeText([...libSelSet], libraryItems(), libVisibleItems.map(it => it.f.path));
  if (!confirm(`确定把选中的 ${libSelSet.size} 项移入系统回收站？（可从回收站找回）\n${scope}`)) return;
  const paths = [...libSelSet];
  _bulkDeleting = true;
  const bar = $('libBulkBar');
  if (bar) bar.querySelectorAll('button').forEach(b => { b.disabled = true; });
  let ok = 0, skipped = 0; const failed = [], succeeded = [];
  try {
    for (const p of paths) {
      // 夜审计①：执行中取消勾选必须生效——逐项删除前复核选中集，
      // 已取消勾选的跳过不删（旧实现按启动快照删，取消勾选形同虚设）
      if (!libSelSet.has(p)) { skipped++; continue; }
      try { const r = await window.keepsake.libTrash(p); if (r && r.ok !== false) { ok++; succeeded.push(p); } else failed.push(p); }
      catch (e) { failed.push(p); }
    }
  } finally {
    _bulkDeleting = false;
    if (bar) bar.querySelectorAll('button').forEach(b => { b.disabled = false; });
  }
  toast(`已移入回收站 ${ok}/${paths.length} 项${failed.length ? `，${failed.length} 项失败（已保留选中，可重试）` : ''}${skipped ? `，${skipped} 项已取消勾选未删除` : ''}`);
  // 只移除成功项；失败项保留选中（旧实现无条件清空，失败项被假装处理完）
  for (const p of succeeded) libSelSet.delete(p);
  syncLibBulk();
  libDirty = true; loadLibrary(true);
}

function markKw(text, kw) {
  const s = String(text || ''); if (!kw) return esc(s);
  const i = s.toLowerCase().indexOf(String(kw).toLowerCase()); if (i < 0) return esc(s);
  return esc(s.slice(0, i)) + '<mark>' + esc(s.slice(i, i + kw.length)) + '</mark>' + esc(s.slice(i + kw.length));
}
function relDateTxt(ms) {
  if (!ms) return '—'; const d = new Date(ms); if (isNaN(d)) return '—';
  const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const today = new Date(); today.setHours(0, 0, 0, 0);
  if (ms >= today.getTime()) return '今天 ' + hm;
  if (ms >= today.getTime() - 864e5) return '昨天 ' + hm;
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
// 大库滚动加载（2026-12-17）：档案列表初始只渲染最新 LIB_PAGE 条，滚近底部自动续载一页——
// 数据全量在库，上限只约束 DOM 卡片数（渲染性能保护保留）；筛选/搜索/下钻/排序/视图
// 任一变化时重置回首页（新口径从最新开始翻）。哨兵 = 底部 .lib-more 提示条，
// IntersectionObserver 提前 600px 触发；进度 tick 的重渲染会重挂哨兵，天然防泄漏。
const LIB_PAGE = 400;
let _libLimit = LIB_PAGE, _libLimitSig = '', _libSentinelObs = null;
function _libFilterSig() {
  return [libView, libKind, libGroup, libKw, libSortAsc, authorTab, authorKind, authorGrid, libGrid, libManualOnly, JSON.stringify(libFacets)].join('|');
}
function _libMoreHtml(total, limit) {
  const shownN = Math.min(total, limit);
  const main = total > limit
    ? `<span class="tag warn">已展示最新 ${shownN} / ${total} 条</span> 继续滚动自动加载更多；也可用上方搜索直接定位（文件名 / 作者 / 站点 / 文稿全文）。`
    : (total > LIB_PAGE ? `<span class="tag ok">已展示全部 ${total} 条</span>` : '');
  return `<div class="lib-more">${main}<span class="sp"></span><span class="meta">档案为只读扫描，不会自动删除本地文件 · 空格预览 · Enter 打开抽屉</span></div>`;
}
function _libObserveMore(el, hasMore) {
  if (_libSentinelObs) { _libSentinelObs.disconnect(); _libSentinelObs = null; }
  if (!hasMore) return;
  const sentinel = el.querySelector('.lib-more');
  if (!sentinel) return;
  _libSentinelObs = new IntersectionObserver(entries => {
    if (!entries.some(en => en.isIntersecting)) return;
    if (_libSentinelObs) { _libSentinelObs.disconnect(); _libSentinelObs = null; }
    _libLimit += LIB_PAGE;
    const sy = window.scrollY;
    requestAnimationFrame(() => { renderLibrary(); if (window.scrollY !== sy) window.scrollTo(0, sy); });
  }, { rootMargin: '600px' });
  _libSentinelObs.observe(sentinel);
}
function renderLibrary() {
  const _sig = _libFilterSig();
  if (_sig !== _libLimitSig) { _libLimitSig = _sig; _libLimit = LIB_PAGE; }
  const el=$('libList'); if(!el)return;
  _captureFocus(el);   // 夜审计⑩：转写进度 tick 触发的档案重建不打回键盘焦点
  // V08-04 感知去重视图（独立于 libData）：只有「未搜索/未下钻」才驻留；顶栏搜索有关键词时让位给正常结果列表
  if (libView === 'dup' && !libKw && !libGroup) { renderDupView(); return; }
  const _bb = $('libBulkBar'); if (_bb) _bb.style.display = '';   // renderDupView 会行内隐藏批量条；回普通视图必须撤销（行内样式优先于 .bulk-bar.open）
  if(!libData){
    if(_libScanError){el.innerHTML='<div class="banner-strip warn" style="margin-bottom:10px"><span class="tag warn">扫描失败</span><span>'+esc(_libScanError)+'——本地文件完整无损，未受影响。</span><button type="button" class="ks-btn" onclick="loadLibrary(true)">重试扫描</button></div>';return;}
    el.innerHTML='<div class="inset-group"><div class="ks-row" style="height:42px"><span class="skel" style="height:10px;width:38%;margin:auto 14px"></span></div><div class="ks-row" style="height:42px"><span class="skel" style="height:10px;width:26%;margin:auto 14px"></span></div><div class="ks-row" style="height:42px"><span class="skel" style="height:10px;width:33%;margin:auto 14px"></span></div></div>';return;
  }
  syncLibHead();
  try { renderTagBar(); } catch (e) {}   // V07-07：筛选态变化同步标签条 chip 激活态
  // 复审第三批 P3：扫描不完整 UI 不提示——complete=false 此前只影响索引
  // 对账，用户看到残缺清单以为文件丢了。顶部横幅明示不完整+原因。
  const _scanWarn = libData.complete === false
    ? '<div class="banner-strip warn" style="margin-bottom:10px"><span class="tag warn">扫描不完整</span><span>本次媒体库扫描未扫全（'
      + ({ files: '文件数达上限', depth: '目录层级过深', errors: '部分目录读取失败', symlink: '含未跟随的符号链接目录/文件', article: '有文章存档目录损坏（meta 不可读）' }[libData.truncatedBy] || '原因未知')
      + '），下方清单可能缺项——文件本身未受影响，可稍后重新扫描。</span></div>'
    : '';
  const _errWarn = _libScanError
    ? '<div class="banner-strip warn" style="margin-bottom:10px"><span class="tag warn">扫描失败</span><span>' + esc(_libScanError) + '——本地文件完整无损，下方为上次扫描结果。</span><button type="button" class="ks-btn" onclick="loadLibrary(true)">重试扫描</button></div>'
    : '';
  const _hitN = libKw ? Object.keys(_txtHits || {}).length : 0;
  const _hitBanner = libKw ? '<div class="hit-banner"><span class="tag run">文稿全文命中 ' + _hitN + ' 条</span><span>关键词「' + esc(libKw) + '」已在文件名、作者与文稿正文中搜索，片段标亮如下。</span><span class="sp"></span><span class="meta">命中超过 50 条时只展示前 50 条并在此提示缩小范围</span><button type="button" class="btn-ghost" onclick="setLibKw(\'\');const b=$(\'libKw\');if(b)b.value=\'\'">清除搜索</button></div>' : '';
  const _txtWarn = (libKw && _txtTrunc)
    ? '<div class="banner-strip warn" style="margin-bottom:10px"><span class="tag warn">文稿命中过多</span><span>文稿全文检索只展示前 50 条命中，还有更多未展示——把关键词写得更具体可缩小范围。</span></div>'
    : '';
  const items=libraryItems(), onlyCnt=items.filter(it=>it.only).length, manualCnt=items.filter(it=>it.manual).length;
  const _gonePaths = new Set();
  for (const s of (subsItems || [])) if ((s.sourceDeleted || 0) > 0) { try { const fm = matchGoneFiles(s); for (const [gid, ps] of Object.entries(fm)) if (String(gid).length >= 5) for (const fp of ps) _gonePaths.add(fp); } catch (e) {} }
  const fileGone = f => (f.article && f.article.status === 'deleted') || _gonePaths.has(f.path);
  // 夜审计②：扫描完整时剪除幽灵选中并同步计数（不完整不剪，防误清）
  if (libData.complete !== false) pruneLibSel(items);
  syncLibBulk();
  if($('l-fileAll'))$('l-fileAll').textContent=items.length;
  if($('l-fileOnly'))$('l-fileOnly').textContent=onlyCnt;
  if($('l-fileManual'))$('l-fileManual').textContent=manualCnt;
  if(libView==='subs'&&!libGroup&&!libKw){libVisibleItems=[];renderSubsGallery();if(_errWarn||_scanWarn||_txtWarn)el.innerHTML=_errWarn+_scanWarn+_txtWarn+el.innerHTML;return;}   // P2 第四批④：有关键词=全库文件搜索，订阅视图也直达文件结果（旧实现恒渲染订阅画廊，Ctrl+K/顶栏搜索在订阅视图搜不到文件）；V07-03 补：_errWarn（掉盘 offline 横幅）单独存在时也要拼，否则订阅画廊视图掉盘完全静默
  const kw=libKw.toLowerCase();
  let list=items.filter(it=>!kw||it.f.name.toLowerCase().includes(kw)||String(it.g.uploader||'').toLowerCase().includes(kw)||String(it.g.site||'').toLowerCase().includes(kw)||txtHit(it.f));
  if(libView==='only')list=list.filter(it=>it.only);
  else if(libManualOnly)list=list.filter(it=>it.manual);
  if(libGroup)list=list.filter(it=>it.g.key===libGroup);
  if(libFacets.site)list=list.filter(it=>it.g.site===libFacets.site);
  if(libFacets.kind)list=list.filter(it=>kindZh(it.f.kind)===libFacets.kind);
  if(libFacets.author)list=list.filter(it=>it.g.uploader===libFacets.author);
  if(libFacets.tag==='text')list=list.filter(it=>it.f.hasText);
  if(libFacets.tag==='manual')list=list.filter(it=>it.manual);
  if(libFacets.tag==='only')list=list.filter(it=>it.only);
  if(libFacets.time!=='all')list=list.filter(it=>it.f.mtime>=Date.now()-(+libFacets.time*86400000));
  if(libFacets.starred)list=list.filter(it=>_tagStarSet.has(it.f.path));   // V07-07 星标筛选
  if(libFacets.tagsFilter&&libFacets.tagsFilter.length)list=list.filter(it=>{const ts=_tagKeyTags.get(it.f.path);if(!ts)return false;return libFacets.tagsFilter.some(id=>ts.has(id));});   // V07-07 标签筛选（多选 OR）
  if (libCollId) { const _c = ((tagData && tagData.collections) || []).find(x => x.id === libCollId); const _ks = _c ? new Set(_c.keys) : new Set(); list = list.filter(it => _ks.has(it.f.path)); }   // W8① 合集浏览：按合集 keys 聚合过滤
  if(libKind==='video')list=list.filter(it=>it.f.kind==='video');
  else if(libKind==='image')list=list.filter(it=>['image','article'].includes(it.f.kind));
  list.sort((a,b)=>libSortAsc?((a.f.mtime||0)-(b.f.mtime||0)):((b.f.mtime||0)-(a.f.mtime||0)));
  const LIMIT=_libLimit, shown=list.slice(0,LIMIT);
  const _collBanner = libCollBannerHtml(list.length);   // W8① 合集视图横幅（未浏览=空串）
  // 夜审计③：可见集 = 实际渲染出的文件，逐分支赋值——折叠组内文件
  // 没渲染就不算可见（旧实现一律 =shown，全选选入不可见文件、删除
  // 确认的隐藏项计数被自身口径绕过低报）
  libVisibleItems = [];
  const count=$('rvLibResult');if(count)count.textContent=`${list.length} / ${items.length} 条`;
  const author=$('rvLibAuthor');if(author){const names=[...new Set(items.map(it=>it.g.uploader||'—'))].sort((a,b)=>a.localeCompare(b,'zh-CN'));author.innerHTML='<option value="">全部作者</option>'+names.map(n=>`<option value="${escHtmlAttr(n)}" ${libFacets.author===n?'selected':''}>${esc(n)}</option>`).join('');}
  if(!items.length){el.innerHTML=_errWarn+_scanWarn+_txtWarn+rvLibEmpty('还没有本地档案','粘贴链接收一条，或添加订阅自动追更。');return;}
  if(!shown.length){el.innerHTML=_errWarn+_scanWarn+_txtWarn+rvLibEmpty('没有符合条件的档案','清空筛选即可回到全部。','resetLibFilters()','清空筛选');return;}
  const date=f=>{if(!f.mtime)return '—';const d=new Date(f.mtime);return isNaN(d)?'—':d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');};
  // 1:1 preview file-row：slot-22 同位多选复选框 + 文件名 + meta + 文稿/仅文件名 tag + 打开/详情/文件夹
  const row=it=>{
    const {g,f,manual}=it, stem=f.name.replace(/\.[^.]+$/, '');
    const hit = txtHit(f);
    const snip = hit && hit.snippet ? '文稿片段：…' + markKw(hit.snippet, libKw) + '…' : manual ? '手动保存 · ' + esc(siteLabel(g.site)) : (!['video','image','article'].includes(f.kind) ? '无可预览封面 · 仅文件名视图可定位' : esc(g.uploader || '') + ' · ' + esc(siteLabel(g.site)));
    const tags = (fileGone(f)?'<span class="tag gone">源站已删</span>':'') + ((f.article && f.article.editedAt)?'<span class="tag warn">内容有编辑</span>':'') + (f.hasText?'<span class="tag ok">有文稿</span>':'') + (manual?'<span class="tag neutral">手动保存</span>':(!['video','image','article'].includes(f.kind)?'<span class="tag neutral">仅文件名</span>':'')) + (tagData && tagData.notes && tagData.notes[f.path]?'<span class="tag neutral" title="'+escHtmlAttr(tagData.notes[f.path])+'">有备注</span>':'');   // W8② 有备注徽标（悬停看全文）
    let h=0; for (const c of String(stem)) h=(h*31+c.codePointAt(0))%997;
    const dur = f.src && f.src.snap && f.src.snap.dur;
    const snap2 = (f.src && f.src.snap) || {};
    const imgN2 = snap2.count || snap2.imgCount || f.imgCount;
    const readMin2 = snap2.readMin || (f.article && f.article.readMin);
    const durTxt = dur ? Math.floor(dur/60)+':'+String(Math.round(dur%60)).padStart(2,'0') : (f.kind==='image' && imgN2) ? imgN2 + ' 图' : (f.kind==='article' && readMin2) ? '约' + readMin2 + '分钟' : f.kind==='article' ? '文章' : f.kind==='image' ? '图集' : '';
    const snapCover=f.src&&f.src.snap&&f.src.snap.cover;
    const cover=f.kind==='image'?f.path:(snapCover&&/\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(snapCover)?snapCover:null);
    return `<div class="filerow${libSelSet.has(f.path)?' sel':''}" role="button" tabindex="0" title="${escHtmlAttr(f.name)} · 点开详情抽屉" onclick="openFileDrawer('${escAttr(g.key)}','${escAttr(f.path)}')" onkeydown="if(event.key==='Enter'){this.click()}">
      <input type="checkbox" class="task-check" ${libSelSet.has(f.path)?'checked':''} onchange="toggleLibSel('${escAttr(f.path)}',this.checked,this)" onclick="event.stopPropagation()" title="多选" aria-label="多选">
      <span class="file-thumb a${h%6+1}">${cover?`<img loading="lazy" alt="" src="${localImgUrl(cover)}" onerror="this.remove()">`:''}${durTxt?`<span class="work-dur">${durTxt}</span>`:''}</span>
      <div class="file-main"><div class="task-title" title="${escHtmlAttr(stem)}">${esc(stem)}</div><div class="meta file-snip">${snip}</div></div>
      <span class="file-tags">${tags}</span><span class="meta file-size">${esc(f.sizeText||'—')}</span><span class="meta file-date" title="${date(f)}">${relDateTxt(f.mtime)}</span>
      <span class="row-actions"><button type="button" class="btn-ghost row-star${_tagStarSet.has(f.path) ? ' starred' : ''}" title="${_tagStarSet.has(f.path) ? '取消星标' : '加星标'}" onclick="event.stopPropagation();starOne('${escAttr(f.path)}',this)">${_tagStarSet.has(f.path) ? '★' : '☆'}</button><button type="button" class="btn-ghost" onclick="event.stopPropagation();openMediaFile('${escAttr(f.path)}','${escAttr(f.kind)}')">打开</button><button type="button" class="btn-ghost" onclick="event.stopPropagation();openFileDrawer('${escAttr(g.key)}','${escAttr(f.path)}')">详情</button><button type="button" class="btn-ghost" onclick="event.stopPropagation();openPath('${escAttr(f.path)}')">文件夹</button></span></div>`;
  };
  // 网格卡（瀑布流）：封面 16:10 cover 裁切——图片用自身；视频用归档快照封面（snap.cover 抽帧，P1-7）；
  // 无快照的老数据降级为类型图标卡（§7 数据前提约定）；标题两行省略
  const card=it=>{
    const {g,f}=it, stem=f.name.replace(/\.[^.]+$/, '');
    const snapCover=f.src&&f.src.snap&&f.src.snap.cover;
    const cover=f.kind==='image'?f.path:(snapCover&&/\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(snapCover)?snapCover:null);
    const thumb=cover
      ?`<img loading="lazy" alt="" src="${localImgUrl(cover)}" onerror="this.remove()">`
      :`${ico(f.kind==='video'?'video':'doc',26)}`;
    return `<div class="lib-card${libSelSet.has(f.path)?' sel':''}" role="button" tabindex="0" title="${escHtmlAttr(f.name)} · 点开详情抽屉" onclick="openFileDrawer('${escAttr(g.key)}','${escAttr(f.path)}')" onkeydown="if(event.key==='Enter'){this.click()}"><label class="lib-card__sel" onclick="event.stopPropagation()"><input type="checkbox" ${libSelSet.has(f.path)?'checked':''} onchange="toggleLibSel('${escAttr(f.path)}',this.checked,this)" onclick="event.stopPropagation()" title="多选"></label><div class="lib-card__thumb">${thumb}</div><div class="lib-card__body"><div class="lib-card__name">${esc(stem)}</div><div class="lib-card__meta">${esc(f.sizeText||'—')} · ${date(f)}</div></div></div>`;
  };
  const listHtml=arr=>libGrid?'<div class="works-grid lib-works">'+arr.map(it=>workCard(it,false)).join('')+'</div>':'<div class="card sub-list-card">'+arr.map(it=>row(it)).join('')+'</div>';
  if(libView==='only'){
    libVisibleItems = shown;
    el.innerHTML=_errWarn+_scanWarn+_txtWarn+_hitBanner+_collBanner+listHtml(shown)+_libMoreHtml(list.length,LIMIT);_libObserveMore(el,list.length>LIMIT);return;
  }
  // 组内下钻（libGroup）/ 关键词搜索：直接平铺命中文件，不折叠进作者组
  // （P2 第四批④：搜索结果曾藏在折叠组里，看起来像搜不到）
  if (libGroup || kw) {
    const moreIn=_libMoreHtml(list.length,LIMIT);
    if (libGroup && !kw) {
      const g = libData.groups.find(x => x.key === libGroup);
      const sub = (subsItems || []).find(x => { const gg = findGroupForSub(x); return gg && gg.key === libGroup; });
      const all = items.filter(it => it.g.key === libGroup);
      const goneSet = new Set();
      if (sub && sub.sourceDeleted) { try { const fm = matchGoneFiles(sub); for (const [gid, ps] of Object.entries(fm)) if (String(gid).length >= 5) for (const fp of ps) goneSet.add(fp); } catch (e) {} }
      const isGone = it => (it.f.article && it.f.article.status === 'deleted') || goneSet.has(it.f.path);
      const susN = sub && sub.goneSuspected ? Object.keys(sub.goneSuspected).length : 0;
      const susSet = new Set();
      if (sub && susN) { try { const fm2 = matchGoneFiles({ ...sub, gone: Object.keys(sub.goneSuspected) }); for (const [gid, ps] of Object.entries(fm2)) if (String(gid).length >= 5) for (const fp of ps) susSet.add(fp); } catch (e) {} }
      const isSus = it => susSet.has(it.f.path);
      const weekNewN = all.filter(it => (it.f.mtime || 0) > Date.now() - 7 * 864e5).length;
      const goneN = all.filter(isGone).length || (sub ? (sub.sourceDeleted || 0) : 0);
      let view = shown;
      if (authorTab === 'gone') view = shown.filter(isGone);
      if (authorTab === 'sus') view = shown.filter(isSus);
      if (authorKind === 'video') view = view.filter(it => it.f.kind === 'video');
      else if (authorKind === 'image') view = view.filter(it => it.f.kind === 'image');
      else if (authorKind === 'text') view = view.filter(it => it.f.kind === 'article');
      libVisibleItems = view;
      const vN = all.filter(it => it.f.kind === 'video').length, iN = all.filter(it => it.f.kind === 'image').length, aN = all.filter(it => it.f.kind === 'article').length;
      const ui = sub ? subUiState(sub) : null;
      const head = `<section class="card author-head">${authorAvatar(g ? g.uploader : '', 52)}<div class="author-main"><div class="author-name">${esc(g ? g.uploader : '')} ${ui ? `<span class="tag ${ui.tone === 'ok' ? 'ok' : ui.tone === 'err' ? 'err' : ui.tone === 'warn' ? 'warn' : 'neutral'}">${esc(ui.label)}${goneN && /源站已删/.test(ui.label) ? ' ' + goneN : ''}</span>` : ''}${goneN && !(ui && /源站已删/.test(ui.label)) ? `<span class="tag gone">源站已删 ${goneN}</span>` : ''}</div><div class="meta author-meta-1">${esc(siteLabel(g ? g.site : ''))} · 已归档 ${all.length} 件${g && g.sizeText ? ' · 占用 ' + esc(g.sizeText) : ''}${weekNewN ? ' · 近 7 天 +' + weekNewN : ''}</div><div class="meta author-meta-2">视频 ${vN} · 图文 ${iN} · 文章 ${aN}${sub && sub.lastCheck ? ' · 上次同步 ' + new Date(sub.lastCheck).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) + '（' + esc(timeAgo(sub.lastCheck)) + '）' : ''}</div></div><span class="sp"></span>${g && g.files && g.files[0] ? `<button type="button" class="ks-btn" onclick="openPath('${escAttr(g.files[0].path)}')">打开文件夹</button>` : ''}${sub ? `<button type="button" class="ks-btn" onclick="editSubOpts('${escAttr(sub.id)}')">订阅设置</button><button type="button" class="ks-btn pri" onclick="subSmartAct('${escAttr(sub.id)}',event)">同步</button>` : ''}</section>`;
      const kindBtn = (k, lb) => `<button type="button" class="libseg-item${authorKind===k?' active':''}" aria-pressed="${authorKind===k}" data-kind="${k}" onclick="authorKind=this.dataset.kind;renderLibrary()">${lb}</button>`;
      const kindSeg = `<span class="libseg author-kind-seg" role="group" aria-label="按类型筛选">${kindBtn('all','全部')}${kindBtn('video','视频')}${kindBtn('image','图片')}${kindBtn('text','文本')}</span>`;
      const bulkBar = `<div class="bulk-bar" id="authorBulkBar" role="toolbar" aria-label="已选批量操作" style="margin-bottom:12px"><b>已选 <span id="authorBulkN" class="rv-num">${libSelSet.size}</span> 件</b><span class="meta">共 <span id="authorBulkSize">${esc(fmtBytes(all.filter(it => libSelSet.has(it.f.path)).reduce((a, it) => a + (Number(it.f.size) || 0), 0)))}</span></span><span class="rv-spacer"></span><button type="button" class="rv-btn rv-btn--sm" onclick="bulkLibTranscribe()">批量转写</button><button type="button" class="rv-btn rv-btn--sm" onclick="bulkLibAi()">发给 AI</button><button type="button" class="rv-btn rv-btn--sm" onclick="bulkLibCollMenu(event)">加入合集</button><button type="button" class="rv-btn rv-btn--sm rv-btn--danger" onclick="bulkLibDelete()">移入回收站</button><button type="button" class="rv-btn rv-btn--sm" onclick="clearLibSel()">取消选择</button></div>`;
      const tabs = `<div class="author-tabs"><button type="button" class="atab${authorTab==='all'?' on':''}" onclick="authorTab='all';renderLibrary()">全部 ${all.length}</button><button type="button" class="atab${authorTab==='gone'?' on':''}" onclick="authorTab='gone';renderLibrary()">源站已删 ${goneN}</button><button type="button" class="atab${authorTab==='sus'?' on':''}" onclick="authorTab='sus';renderLibrary()">疑似消失 ${susN}</button><span class="sp"></span><span class="libseg"><button type="button" class="libseg-item${!authorGrid?' active':''}" onclick="authorGrid=false;renderLibrary()">列表</button><button type="button" class="libseg-item${authorGrid?' active':''}" onclick="authorGrid=true;renderLibrary()">网格</button></span><button type="button" class="btn-ghost" onclick="toggleLibSort()">${libSortAsc ? '最早归档 ↑' : '最新归档 ↓'}</button></div>`;
      const susNote = authorTab === 'sus' ? `<div class="card dash-card" style="margin-bottom:12px"><div class="trow"><span class="tag warn">疑似消失 ${susN}</span><span class="tt">连续多轮未在源站列表观察到、尚未达确认阈值的作品等待复核，本地副本完整保留。${view.length ? '下方为已匹配到本地文件的条目。' : '暂未匹配到本地文件（明细见订阅行「疑似消失」徽章）。'}</span></div></div>` : '';
      const body = susNote + (authorGrid ? '<div class="works-grid">' + view.map(it => workCard(it, isGone(it), isSus(it))).join('') + '</div>'
        : '<div class="inset-group">' + view.map(it => row(it)).join('') + '</div>');
      el.innerHTML = _errWarn + _scanWarn + _txtWarn + head.replace('<span class="sp"></span>', '<span class="sp"></span>' + kindSeg) + bulkBar + tabs + body + moreIn;   // 已选条在作者名称栏下方、主内容上方
      _libObserveMore(el, list.length > LIMIT);
      syncLibBulk();
      return;
    }
    libVisibleItems = shown;
    el.innerHTML=_errWarn+_scanWarn+_txtWarn+_hitBanner+_collBanner+listHtml(shown)+moreIn;
    _libObserveMore(el,list.length>LIMIT);
    return;
  }
  // 2026-12-06 主人拍板：按人名分文件夹；1:1 preview 组头——sticky 吸顶 + 组名/站点 + 条数/大小/时间 + 全选/收起
  const byUp=new Map();
  shown.forEach(it=>{const k=it.g.uploader||'—';if(!byUp.has(k))byUp.set(k,[]);byUp.get(k).push(it);});
  const sizeSum=its=>{let s=0;its.forEach(x=>{const n=parseFloat(x.f.sizeText)||0;s+=n;});return s;};
  const sections=[...byUp].map(([up,its])=>{
    const sites=[...new Set(its.map(x=>siteLabel(x.g.site)))].join(' / ');
    const newest=Math.max(...its.map(x=>x.f.mtime||0));
    const dstr=mt=>{if(!mt)return '';const d=new Date(mt);return isNaN(d)?'':d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');};
    const open=libUnfold.has(up);
    const gSize = its[0] && its[0].g.sizeText ? ' · ' + esc(its[0].g.sizeText) : '';
    const selN = its.filter(x => libSelSet.has(x.f.path)).length;
    const selTxt = selN === its.length && its.length ? '已全选本组' : selN ? '已选 ' + selN + '/' + its.length : '全选本组可见项';
    return `<div class="lib-group${open?'':' collapsed'}"><div class="lib-group-head" role="button" tabindex="0" aria-expanded="${open}" title="${open?'点击收起':'点击展开'}「${escHtmlAttr(up)}」的归档" onclick="toggleLibFold('${escAttr(up)}')" onkeydown="if(event.key==='Enter'){this.click()}"><input type="checkbox" class="task-check" ${selN === its.length && its.length ? 'checked' : ''} data-indeterminate="${selN > 0 && selN < its.length ? '1' : ''}" onclick="event.stopPropagation();libGroupSelectAll('${escAttr(up)}',event)" title="全选本组可见项" aria-label="全选本组可见项">${authorAvatar(up,30)}<span class="row-title">${esc(up)} <span class="meta" style="display:inline">${esc(sites)}&nbsp;&nbsp;${its.length} 件${gSize} · 最近更新 ${esc(relDateTxt(newest))}</span></span><span class="sp"></span><span class="meta">${selTxt} ${open?'▾ 收起':'▸ 展开'}</span></div>${open?(libGrid?`<div class="works-grid lib-works" style="padding:12px">${its.map(it=>workCard(it,false)).join('')}</div>`:`<div class="lib-files">${its.map(it=>row(it)).join('')}</div>`):''}</div>`;
  }).join('');
  libVisibleItems = shown.filter(it => libUnfold.has(it.g.uploader || '—'));   // 夜审计③：只有展开组的文件真渲染
  el.innerHTML=_errWarn+_scanWarn+_txtWarn+_hitBanner+_collBanner+sections+_libMoreHtml(list.length,LIMIT);
  _libObserveMore(el,list.length>LIMIT);
  el.querySelectorAll('input[data-indeterminate="1"]').forEach(c => { c.indeterminate = true; });
  syncLibBulk();
}
// P3 筛选残留：清空筛选须覆盖全部维度（旧实现漏 libKind 类型分段、
// subStatusFilter 订阅状态、作者 select），且控件与状态同步复位。
function _clearLibFilterState() {
  libKw=''; _txtHits={}; _txtTrunc=false; libManualOnly=false;
  libFacets={site:'',kind:'',tag:'',author:'',time:'all',tagsFilter:[],starred:false};
  libCollId = 0;   // W8①：清筛选同时退出合集浏览
  libKind='all'; subStatusFilter='all';
  const kw=$('libKw'); if(kw)kw.value='';
  const mc=$('rvManualChip'); if(mc)mc.setAttribute('aria-pressed','false');
  const tm=$('rvLibTime'); if(tm)tm.value='all';
  const tg=$('rvLibTag'); if(tg)tg.value='';
  const au=$('rvLibAuthor'); if(au)au.value='';
  try { syncKindSeg(); } catch(e) {}
}
function resetLibFilters(){_clearLibFilterState();renderLibrary();}
// ===== V07-07 知识组织（标签/星标/合集/备注/保存搜索；tags.db 只读派生集，prune 只在完整在线扫描后调用） =====
let tagData = null;
let _tagStarSet = new Set();
let _tagKeyTags = new Map();   // path → Set(tagId)
let libCollId = 0;   // W8① 合集浏览视图：0=未浏览合集，>0=当前合集 id
function tagDeriveSets() {
  _tagStarSet = new Set(tagData ? tagData.stars || [] : []);
  _tagKeyTags = new Map();
  if (tagData) for (const [k, ids] of Object.entries(tagData.entryTags || {})) _tagKeyTags.set(k, new Set(ids));
}
async function loadTagData() {
  try {
    const r = await window.keepsake.tagsData();
    if (r && r.ok) { tagData = r.data; tagDeriveSets(); renderTagBar(); }
  } catch (e) {}
}
async function tagMutate(op, args, okMsg) {
  try {
    const r = await window.keepsake.tagsMutate(op, args);
    if (r && r.ok) { tagData = r.data; tagDeriveSets(); renderTagBar(); renderLibrary(); if (okMsg) toast(okMsg); return true; }
    toast((r && r.reason) ? r.reason : '操作失败'); return false;
  } catch (e) { toast('操作异常: ' + e.message); return false; }
}
function renderTagBar() {
  const bar = $('libTagBar'); if (!bar) return;
  if (!tagData) { bar.style.display = 'none'; return; }
  const tags = tagData.tags || [], searches = tagData.searches || [], colls = tagData.collections || [];
  const sel = libFacets.tagsFilter || [];
  const starOn = !!libFacets.starred;
  const chip = (active, onclick, label) => '<button type="button" class="libseg-item' + (active ? ' active' : '') + '" aria-pressed="' + active + '" onclick="' + onclick + '">' + label + '</button>';
  const chips = chip(starOn, 'tagToggleStar()', '★ 星标（' + (tagData.stars || []).length + '）')
    + tags.map(t => chip(sel.includes(t.id), 'tagToggleFacet(' + Number(t.id) + ')', esc(t.name) + ' <b class="rv-num">' + t.count + '</b>')).join('');
  const searchSel = searches.length ? '<select id="tagSearchSel" aria-label="保存的搜索" onchange="tagApplySearch(this.value)" style="max-width:160px"><option value="">保存的搜索…</option>' + searches.map(s => '<option value="' + s.id + '">' + esc(s.name) + '</option>').join('') + '</select>' : '';
  // W8① 合集浏览：下拉选中即进入合集视图（renderLibrary 按合集 keys 聚合过滤）
  const collSel = colls.length ? '<select id="tagCollSel" aria-label="合集浏览" onchange="libCollGo(this.value)" style="max-width:170px"><option value="">合集…</option>' + colls.map(c => '<option value="' + c.id + '"' + (libCollId === c.id ? ' selected' : '') + '>' + esc(c.name) + '（' + c.keys.length + '）</option>').join('') + '</select>' : '';
  const filtered = !!(libKw || sel.length || starOn || libFacets.tag || libFacets.time !== 'all' || libFacets.kind || libFacets.site || libFacets.author || libCollId);
  const saveInput = filtered ? '<input type="text" id="tagSearchName" placeholder="搜索名" maxlength="30" style="width:120px;padding:4px 8px;border:1px solid var(--line);border-radius:var(--r-sm);font:inherit;background:var(--panel2);color:var(--txt)"><button type="button" class="btn-ghost" onclick="tagSaveSearch()">保存搜索</button>' : '';
  const hasAny = tags.length || searches.length || colls.length || starOn || sel.length || libCollId;
  bar.style.display = hasAny ? '' : 'none';
  bar.innerHTML = '<div class="libseg tag-filter-seg" role="group" aria-label="标签筛选">' + chips + '</div>'
    + '<span class="rv-spacer"></span>' + collSel + searchSel + saveInput
    + (sel.length || starOn || libCollId ? '<button type="button" class="btn-ghost" onclick="resetLibFilters()">清除标签筛选</button>' : '');
}
function libCollGo(v) {
  libCollId = Number(v) || 0;
  renderTagBar(); renderLibrary();
  if (libCollId) { const c = ((tagData && tagData.collections) || []).find(x => x.id === libCollId); if (c) toast('合集浏览：「' + c.name + '」（' + c.keys.length + ' 件）'); }
}
// W8① 合集视图横幅：拼在结果列表上方（未浏览合集=空串，各渲染分支直接拼接）
function libCollBannerHtml(listLen) {
  if (!libCollId) return '';
  const c = ((tagData && tagData.collections) || []).find(x => x.id === libCollId);
  if (!c) { libCollId = 0; return ''; }   // 合集刚被删：状态自愈回落
  return '<div class="card dash-card" style="margin-bottom:12px"><div class="trow"><span class="tag ok">合集</span><span class="tt">正在浏览合集「<b>' + esc(c.name) + '</b>」——库内命中 ' + listLen + ' 件（合集共 ' + c.keys.length + ' 项，已移出库的条目不再显示）</span><span class="sp"></span><button type="button" class="btn-ghost" onclick="libCollGo(\'\')">退出合集</button></div></div>';
}
function tagToggleFacet(id) {
  const cur = (libFacets.tagsFilter || []).slice();
  const i = cur.indexOf(Number(id));
  if (i >= 0) cur.splice(i, 1); else cur.push(Number(id));
  libFacets.tagsFilter = cur;
  renderTagBar(); renderLibrary();
}
function tagToggleStar() { libFacets.starred = !libFacets.starred; renderTagBar(); renderLibrary(); }
function tagApplySearch(v) {
  const s = (tagData.searches || []).find(x => String(x.id) === String(v));
  if (!s) return;
  const f = s.filter || {};
  const box = $('libKw'); if (box) box.value = f.kw || '';
  setLibKw(f.kw || '');
  libFacets.tagsFilter = Array.isArray(f.tagsFilter) ? f.tagsFilter : [];
  libFacets.starred = !!f.starred;
  // 复核修复 B1：保存搜索时 libKind='all' 曾被原样写进 libFacets.kind（筛选口径是
  // kindZh(kind)===libFacets.kind），'all' 非空恒过滤 → 应用搜索后列表恒空。
  // 'all' 语义归 libKind，facet 一律空串；保存记录若带 site/author 一并恢复（旧记录=清残留）。
  libFacets.kind = (f.kind && f.kind !== 'all') ? f.kind : '';
  libFacets.site = f.site || ''; libFacets.author = f.author || '';
  libFacets.tag = f.tag || ''; libFacets.time = f.time || 'all';
  libKind = f.kind || 'all';
  // 控件与状态同步复位（与 _clearLibFilterState 同口径）：类型分段/时间/内置标签下拉
  try { syncKindSeg(); } catch (e) {}
  const tm = $('rvLibTime'); if (tm) tm.value = libFacets.time;
  const tg = $('rvLibTag'); if (tg) tg.value = libFacets.tag;
  renderTagBar(); renderLibrary();
}
async function tagSaveSearch() {
  const el = $('tagSearchName'); const name = el ? el.value.trim() : '';
  if (!name) { toast('先填搜索名'); return; }
  const okF = await tagMutate('searchSave', { name, filter: { kw: libKw, tagsFilter: libFacets.tagsFilter || [], starred: !!libFacets.starred, tag: libFacets.tag, time: libFacets.time, kind: libKind, site: libFacets.site || '', author: libFacets.author || '' } }, '搜索已保存 ✓');
  if (okF && el) el.value = '';
}
async function starOne(path, el) {
  const on = !_tagStarSet.has(path);
  if (el) { el.textContent = on ? '★' : '☆'; el.classList.toggle('starred', on); }
  await tagMutate('star', { keys: [path], on }, on ? '已加星标 ★' : '已取消星标');
}
async function bulkLibStar(on) {
  if (!libSelSet.size) { toast('先勾选条目'); return; }
  const n = libSelSet.size;
  await tagMutate('star', { keys: [...libSelSet], on }, on ? '已为 ' + n + ' 条加星标 ★' : '已取消 ' + n + ' 条星标');
  clearLibSel();
}
let _tagMenuEl = null;
function _tagMenuClose() { if (_tagMenuEl) { _tagMenuEl.remove(); _tagMenuEl = null; document.removeEventListener('click', _tagMenuClose); } }
function bulkLibTagMenu(ev) {
  _tagMenuClose();
  if (!libSelSet.size) { toast('先勾选条目'); return; }
  const tags = (tagData && tagData.tags) || [];
  const menu = document.createElement('div');
  menu.style.cssText = 'position:fixed;z-index:999;background:var(--panel);border:1px solid var(--line);border-radius:var(--r-md);padding:8px;box-shadow:0 8px 24px rgba(0,0,0,.25);min-width:180px;max-height:260px;overflow:auto';
  menu.innerHTML = '<div class="meta" style="padding:2px 6px 6px">打标签 → 已选 ' + libSelSet.size + ' 条</div>'
    + (tags.length ? tags.map(t => '<button type="button" class="rv-btn rv-btn--sm" style="display:block;width:100%;margin:2px 0" onclick="assignTagToSelection(' + Number(t.id) + ')">' + esc(t.name) + '（' + t.count + '）</button>').join('') : '<div class="meta" style="padding:4px 6px">还没有标签，先在下面新建</div>')
    + '<div style="display:flex;gap:4px;margin-top:6px"><input type="text" id="tagNewName" placeholder="新标签名" maxlength="40" style="flex:1;min-width:0;padding:4px 8px;border:1px solid var(--line);border-radius:var(--r-sm);font:inherit;background:var(--panel2);color:var(--txt)"><button type="button" class="rv-btn rv-btn--sm" onclick="createTagAndAssign()">新建</button></div>';
  document.body.appendChild(menu);
  const r = (ev && ev.currentTarget && ev.currentTarget.getBoundingClientRect) ? ev.currentTarget.getBoundingClientRect() : { left: 100, bottom: 100 };
  menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 220)) + 'px';
  menu.style.top = Math.min(r.bottom + 4, window.innerHeight - 280) + 'px';
  _tagMenuEl = menu;
  setTimeout(() => document.addEventListener('click', _tagMenuClose), 0);
}
async function createTagAndAssign() {
  const el = $('tagNewName'); const name = el ? el.value.trim() : '';
  if (!name) { toast('先填标签名'); return; }
  const r = await window.keepsake.tagsMutate('createTag', { name, color: '' });
  if (!(r && r.ok)) { toast((r && r.reason) || '创建失败'); return; }
  tagData = r.data; tagDeriveSets();
  await assignTagToSelection(r.result.id);
}
async function assignTagToSelection(tagId) {
  const keys = [...libSelSet];
  const t = ((tagData && tagData.tags) || []).find(x => x.id === Number(tagId));
  await tagMutate('assign', { tagId, keys, on: true }, '已打标签「' + (t ? t.name : tagId) + '」→ ' + keys.length + ' 条');
  _tagMenuClose();
  clearLibSel();
}
// ===== W8① 批量加入/移出合集（浮层与打标签菜单同构，共用 _tagMenuClose 关闭机制） =====
function bulkLibCollMenu(ev) {
  _tagMenuClose();
  if (!libSelSet.size) { toast('先勾选条目'); return; }
  const colls = (tagData && tagData.collections) || [];
  const menu = document.createElement('div');
  menu.style.cssText = 'position:fixed;z-index:999;background:var(--panel);border:1px solid var(--line);border-radius:var(--r-md);padding:8px;box-shadow:0 8px 24px rgba(0,0,0,.25);min-width:180px;max-height:260px;overflow:auto';
  menu.innerHTML = '<div class="meta" style="padding:2px 6px 6px">加入合集 → 已选 ' + libSelSet.size + ' 条</div>'
    + (colls.length ? colls.map(c => '<button type="button" class="rv-btn rv-btn--sm" style="display:block;width:100%;margin:2px 0" onclick="collAddToSelection(' + Number(c.id) + ')">' + esc(c.name) + '（' + c.keys.length + '）</button>').join('') : '<div class="meta" style="padding:4px 6px">还没有合集，先在下面新建</div>')
    + '<div style="display:flex;gap:4px;margin-top:6px"><input type="text" id="collNewName" placeholder="新合集名" maxlength="40" style="flex:1;min-width:0;padding:4px 8px;border:1px solid var(--line);border-radius:var(--r-sm);font:inherit;background:var(--panel2);color:var(--txt)"><button type="button" class="rv-btn rv-btn--sm" onclick="collCreateAndAdd()">新建</button></div>';
  document.body.appendChild(menu);
  const r = (ev && ev.currentTarget && ev.currentTarget.getBoundingClientRect) ? ev.currentTarget.getBoundingClientRect() : { left: 100, bottom: 100 };
  menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 220)) + 'px';
  menu.style.top = Math.min(r.bottom + 4, window.innerHeight - 280) + 'px';
  _tagMenuEl = menu;
  setTimeout(() => document.addEventListener('click', _tagMenuClose), 0);
}
async function collCreateAndAdd() {
  const el = $('collNewName'); const name = el ? el.value.trim() : '';
  if (!name) { toast('先填合集名'); return; }
  const r = await window.keepsake.tagsMutate('collCreate', { name });
  if (!(r && r.ok)) { toast((r && r.reason) || '创建失败'); return; }
  tagData = r.data; tagDeriveSets(); renderTagBar();
  await collAddToSelection(r.result.id);
}
async function collAddToSelection(collId) {
  const keys = [...libSelSet];
  const c = ((tagData && tagData.collections) || []).find(x => x.id === Number(collId));
  await tagMutate('collAdd', { id: collId, keys }, '已加入合集「' + (c ? c.name : collId) + '」→ ' + keys.length + ' 条');
  _tagMenuClose();
  clearLibSel();
}
async function bulkLibCollRemove() {
  if (!libSelSet.size) { toast('先勾选条目'); return; }
  if (!libCollId) { toast('先在合集浏览中选中一个合集（标签条「合集…」下拉）'); return; }
  const c = ((tagData && tagData.collections) || []).find(x => x.id === libCollId);
  const n = libSelSet.size;
  await tagMutate('collRemove', { id: libCollId, keys: [...libSelSet] }, '已从合集「' + (c ? c.name : libCollId) + '」移出 ' + n + ' 条');
  clearLibSel();
}
// ===== W8② 备注编辑框（详情抽屉内）：保存走 tagsMutate('note')，空串=清空 =====
async function drawerNoteSave(gKey, p) {
  const ta = $('dNoteBox'); if (!ta) return;
  const v = ta.value;
  const ok = await tagMutate('note', { key: p, text: v }, v.trim() ? '备注已保存 ✓' : '备注已清空');
  if (ok) { const m = $('dNoteMeta'); if (m) m.textContent = v.trim() ? '已保存备注' : '尚无备注'; }
}
// ===== V08-06 自动标签与结构化笔记（档案抽屉：状态 / 标签 / 结构化笔记 + 引用可点击定位 / 生成·重建·重试）=====
let _drawerMeta = null;
let _drawerATSeq = 0;
let _drawerATBusy = false;
let _drawerATNote = null;
async function drawerAutoTagLoad() {
  const m = _drawerMeta; const box = $('dAutoTagBox'); if (!m || !box) return;
  const seq = ++_drawerATSeq;
  box.innerHTML = '<span class="meta">加载中…</span>';
  let r = null;
  try { r = await window.keepsake.autotagStatus(m.path); } catch (e) { r = null; }
  if (seq !== _drawerATSeq || !_drawerMeta || _drawerMeta.path !== m.path) return;
  if (!r || r.ok === false) { box.innerHTML = '<span class="meta">状态读取失败：' + esc((r && r.reason) || '未知错误') + '</span>'; return; }
  _drawerATNote = r.note || null;
  drawerAutoTagPaint(r);
}
function autoTagRefBtn(label) {
  return '<button type="button" class="at-ref" onclick="openAutoTagRef(this.dataset.ref)" data-ref="' + escAttr(label) + '" title="打开阅读页对照原文">' + esc(label) + '</button>';
}
function drawerAutoTagPaint(r) {
  const m = _drawerMeta; const box = $('dAutoTagBox'); if (!m || !box) return;
  const rec = (Array.isArray(r.entries) && r.entries[0]) || null;
  const note = _drawerATNote;
  let html = '';
  let stText = '', stCls = 'meta';
  if (rec && rec.status === 'error') {
    stText = '✗ 生成失败：' + (rec.error || '未知原因') + (rec.attempts ? '（第 ' + rec.attempts + ' 次）' : '') + ' · 旧笔记与手动标签保留，可重试';
    stCls = 'at-err';
  } else if (rec && rec.status === 'ok' && rec.ai) {
    stText = '✓ 已生成结构化笔记' + (rec.model ? '（模型 ' + rec.model + '）' : '') + ' · 引用 ' + (rec.refs || 0) + ' 条'
      + (rec.droppedRefs ? ' · 丢弃无法定位引用 ' + rec.droppedRefs + ' 条' : '') + (rec.note ? ' · ' + rec.note : '');
    stCls = 'at-ok';
  } else if (rec && rec.status === 'ok') {
    stText = '✓ 已生成规则标签' + (rec.note ? ' · ' + rec.note : '') + (((rec.tags || []).length) ? ' · 标签：' + rec.tags.join('、') : '');
    stCls = 'at-ok';
  } else {
    stText = '尚未生成（' + (r.enabled ? '自动开关已开：新入库 / 转写完成会自动生成' : '自动开关未开：可点下方按钮手动生成') + '）';
  }
  html += '<div class="at-stat ' + stCls + '" id="dAutoTagStat">' + esc(stText) + '</div>';
  if (rec && rec.tags && rec.tags.length) html += '<div class="at-tags">' + rec.tags.map(t => '<span class="at-tag">' + esc(t) + '</span>').join('') + '</div>';
  html += '<div class="at-ops"><button type="button" class="ks-btn sm" id="dAutoTagRunBtn" onclick="drawerAutoTagRun()"' + (_drawerATBusy ? ' disabled' : '') + '>' + (rec ? '重建' : '生成') + '</button>'
    + (rec && rec.status === 'error' ? '<button type="button" class="ks-btn sm at-retry" id="dAutoTagRetryBtn" onclick="drawerAutoTagRun()"' + (_drawerATBusy ? ' disabled' : '') + '>重试</button>' : '')
    + '<span class="meta">' + (r.aiReady ? 'AI 已就绪：摘要 / 要点 / 实体 + 可点击引用' : '未配置 AI 接口：只生成规则标签') + '</span></div>';
  if (note) {
    html += '<div class="at-note" id="dStructNote">';
    if (note.summary) html += '<div class="at-summary">' + esc(note.summary) + '</div>';
    if (Array.isArray(note.points) && note.points.length) {
      html += '<ul class="at-points">' + note.points.map(p => '<li>' + esc(p.text || '') + ((p.refs || []).length ? ' ' + p.refs.map(rf => autoTagRefBtn(rf)).join(' ') : ' <span class="meta">（无引用）</span>') + '</li>').join('') + '</ul>';
    }
    if (Array.isArray(note.entities) && note.entities.length) {
      html += '<div class="at-ents">' + note.entities.map(e => '<span class="at-ent">' + esc(e.name || '') + '<span class="meta">（' + esc(e.kind || '其他') + '）</span>' + ((e.refs || []).length ? ' ' + e.refs.map(rf => autoTagRefBtn(rf)).join(' ') : '') + '</span>').join('') + '</div>';
    }
    if (note.truncated) html += '<div class="meta">原文较长已截断，引用仅覆盖前半部分；点「重建」可重新生成。</div>';
    html += '</div>';
  } else if (r.aiReady) {
    html += '<div class="meta" style="margin-top:4px">还没有结构化笔记——点「' + (rec ? '重建' : '生成') + '」生成摘要、要点与实体（每条带 [mm:ss] / [¶n] 引用，点击引用可打开阅读页定位）。</div>';
  }
  box.innerHTML = html;
}
async function drawerAutoTagRun() {
  const m = _drawerMeta; if (!m || _drawerATBusy) return;
  _drawerATBusy = true;
  const box = $('dAutoTagBox'); if (box) box.innerHTML = '<span class="meta">生成中…（规则标签立即出，AI 结构化笔记需几秒到几十秒）</span>';
  try {
    const r = await window.keepsake.autotagRun([{ path: m.path, title: m.title, uploader: m.uploader, site: m.site, kind: m.kind }], {});
    const res = r && Array.isArray(r.results) ? r.results[0] : null;
    if (!r || r.ok === false) toast((r && r.reason) || '生成失败', { kind: 'warn' });
    else if (!res || res.ok === false) toast('生成失败：' + ((res && res.reason) || '未知原因') + '（已保留旧笔记，可重试）', { kind: 'warn' });
    else toast(res.ai ? '结构化笔记已生成 ✓' : '规则标签已生成 ✓');
    try { await loadTagData(); } catch (e) {}
    try { renderLibrary(); } catch (e) {}
    refreshAiUsage();
  } catch (e) { toast('生成异常：' + ((e && e.message) || e)); }
  finally { _drawerATBusy = false; }
  await drawerAutoTagLoad();
}
async function openAutoTagRef(label) {
  const m = _drawerMeta; if (!m) return;
  let r = null;
  try { r = await rdrOpenDoc(m.path); } catch (e) { r = null; }
  if (!r || !r.ok) return;
  const tm = /^\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]$/.exec(String(label || ''));
  if (tm) {
    const ms = (tm[3] !== undefined ? (Number(tm[1]) * 3600 + Number(tm[2]) * 60 + Number(tm[3])) : (Number(tm[1]) * 60 + Number(tm[2]))) * 1000;
    setTimeout(() => { try { rdrSeekMs(ms); } catch (e) {} }, 80);
  } else if (/^\[¶\d+\]$/.test(String(label || ''))) {
    toast('已打开正文，可按段落号 ' + label + ' 对照查看');
  }
}
function renderLibraryLegacy() {
  const el = $('libList');
  if (!libData) return;
  syncLibHead();
  // 内容级清单（设计稿口径：每条内容一张卡）；顺带算三组侧栏计数
  let onlyCnt = 0, manualCnt = 0;
  const items = [];
  for (const g of libData.groups) {
    for (const f of g.files) {
      const only = !['video', 'image', 'article'].includes(f.kind);
      const manual = !!(f.src && f.src.via && f.src.via !== 'sub');
      if (only) onlyCnt++;
      if (manual) manualCnt++;
      items.push({ g, f, only, manual });
    }
  }
  const fa = $('l-fileAll'), fo = $('l-fileOnly'), fm = $('l-fileManual');
  if (fa) fa.textContent = items.length;
  if (fo) fo.textContent = onlyCnt;
  if (fm) fm.textContent = manualCnt;
  // 订阅主页视图顶层（无搜索/类型过滤/未下钻）：订阅卡 + 其他归档；搜索或类型过滤时穿透到内容卡
  const kw = libKw.toLowerCase();
  if (libView === 'subs' && !libGroup) { renderSubsGallery(); return; }
  let list = items;
  if (kw) list = list.filter(it =>
    it.f.name.toLowerCase().includes(kw) || it.g.uploader.toLowerCase().includes(kw) ||
    it.g.site.toLowerCase().includes(kw) || txtHit(it.f));
  if (libView === 'manual') list = list.filter(it => it.manual);   // 诚实边界：老文件无来源索引不冒充手动
  else if (libView === 'only') list = list.filter(it => it.only);
  if (libKind === 'video') list = list.filter(it => it.f.kind === 'video');
  else if (libKind === 'image') list = list.filter(it => it.f.kind === 'image' || it.f.kind === 'article');
  // 大库保护：最新优先，最多渲染 400 张卡，其余引导用顶栏搜索
  list = list.slice().sort((a, b) => (b.f.mtime || 0) - (a.f.mtime || 0));
  const LIMIT = 400;
  const truncated = list.length > LIMIT;
  const shown = truncated ? list.slice(0, LIMIT) : list;
  if (!items.length) {
    el.innerHTML = '<div class="empty">还没有下载任何媒体——到「任务队列」粘贴链接单独收一条，或添加订阅自动追更</div>';
    return;
  }
  // 卡片 HTML（平铺/组内两个分支共用）：点卡直接打开内容（2026-11-23 拍板），ℹ 主动索取才出信息层
  const cardHTML = (it, i) => {
    const { g, f, only, manual } = it;
    const kindPill = f.kind === 'video'
      ? '<span class="lpill kind-video">▶ 视频</span>'
      : '<span class="lpill">' + (f.kind === 'image' ? ico('image',12) : ico('doc',12)) + ' 图文</span>';
    let cover;
    if (f.kind === 'image' && /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(f.name)) cover = '<img src="' + localImgUrl(f.path) + '" alt="" loading="lazy">';
    else if (f.kind === 'video' && fileCover(f)) cover = '<img src="' + localImgUrl(fileCover(f)) + '" alt="" loading="lazy" onerror="this.remove()">';
    else if (f.kind === 'video') cover = '<div class="ccard-ph video"><span class="ph-play"></span></div>';
    else cover = '<div class="ccard-ph">' + kindIcon(f.kind) + '</div>';
    const onlyPill = only ? '<span class="lpill only">仅文件名</span>' : '';
    const originPill = manual
      ? '<span class="lpill origin manual">⤓ 手动添加</span>'
      : (f.src && f.src.via === 'sub' ? '<span class="lpill origin"><span class="dot-mini" style="background:' + subColor(g.uploader) + '"></span>' + esc(g.uploader) + '</span>' : '');
    const plat = '<span class="lpill" style="background:rgba(0,0,0,.42)">' + esc(siteLabel(g.site)) + '</span>';
    const stem = f.name.replace(/\.[^.]+$/, '');
    const d = new Date(f.mtime || Date.now());
    const date = isNaN(d) ? '' : d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const openTip = f.kind === 'article' ? '阅读这篇存档' : '用系统默认程序打开';
    return '<article class="lcard" style="animation-delay:' + Math.min(i, 12) * 32 + 'ms" onclick="openMediaFile(\'' + escAttr(f.path) + '\',\'' + escAttr(f.kind) + '\')" title="' + escHtmlAttr(stem) + ' · ' + escHtmlAttr(openTip) + '">' +
      '<div class="lthumb">' + cover +
        '<button type="button" class="lcard-info" onclick="event.stopPropagation();openFileDrawer(\'' + escAttr(g.key) + '\',\'' + escAttr(f.path) + '\')" title="这条内容的详情与操作（转写/AI/来源/删除检测）" aria-label="这条内容的详情与操作">' + ico('info',14) + '</button>' +
        '<div class="lbadge-tl">' + kindPill + onlyPill + '</div>' +
        '<div class="lbadge-bl">' + originPill + plat + '</div>' +
      '</div>' +
      '<div class="lcard-body">' +
        '<div class="lcard-title" title="' + escHtmlAttr(stem) + '">' + esc(stem) + '</div>' +
        '<div class="lcard-meta"><span class="platform-dot" style="background:' + platColor(g.site) + '"></span>' + esc(g.uploader) + '<span class="sep">·</span>' + date + '</div>' +
      '</div>' +
    '</article>';
  };
  // 组内视图：点组卡进入，平铺该组内容（类型分段在组内继续生效：list 已按 kind/manual/only 过滤）；
  // 仍保留 400 上限防超大组卡死；订阅主页下钻与搜索穿透共用
  if (!kw && libGroup) {
    const g = libData.groups.find(x => x.key === libGroup);
    if (!g) { libGroup = null; renderLibrary(); return; }
    const gItems = list.filter(it => it.g === g).sort((a, b) => (b.f.mtime || 0) - (a.f.mtime || 0));
    const truncated = gItems.length > LIMIT;
    const shownG = truncated ? gItems.slice(0, LIMIT) : gItems;
    el.innerHTML = '<div class="libgrid">' + shownG.map((it, i) => cardHTML(it, i)).join('') + '</div>' +
      (truncated ? '<div class="lib-more">还有 ' + (gItems.length - LIMIT) + ' 条更早的内容——用顶栏搜索快速定位</div>' : '');
    try { if (typeof renderP2 === 'function') renderP2(); } catch (e) {}
    return;
  }
  // 「所有归档」组卡网格已撤（2026-11-25）：组浏览收进订阅主页视图（订阅卡下钻 + 底部「其他归档」）
  if (!shown.length) {
    let msg;
    if (kw) msg = '没有匹配「' + esc(libKw) + '」的媒体';
    else if (libView === 'manual' && libKind === 'video') msg = '手动保存的内容里还没有视频';
    else if (libView === 'manual' && libKind === 'image') msg = '手动保存的内容里还没有图文';
    else if (libView === 'manual') msg = '还没有手动保存的内容——到「任务队列」粘贴链接收一条；更早版本下载的内容没有来源标记，在订阅主页底部「其他归档」按主页分组显示';
    else if (libView === 'only') msg = '没有仅文件名的内容——每条内容都有可预览的封面';
    else if (libKind === 'video') msg = '没有视频';
    else if (libKind === 'image') msg = '没有图文';
    else msg = '没有匹配的媒体';
    el.innerHTML = '<div class="empty">' + msg + '</div>';
    return;
  }
  const cards = shown.map((it, i) => cardHTML(it, i)).join('');
  el.innerHTML = '<div class="libgrid">' + cards + '</div>' + (truncated ? '<div class="lib-more">还有 ' + (list.length - LIMIT) + ' 个更早的内容——用顶栏搜索快速定位</div>' : '');
  try { if (typeof renderP2 === 'function') renderP2(); } catch (e) {}
}

// 页头标题/副标题随视图切换（设计稿 viewTitle/viewSub）
function syncLibHead() {
  const t = $('libTitle'), s2 = $('libSub');
  if (!t || !s2) return;
  const isSubs = libView === 'subs';
  // 1:1 preview：标题只在顶栏 viewHeading；仅下钻组内时显示组名作层级导航
  const tw = t.parentElement; if (tw) tw.style.display = libGroup ? '' : 'none'; const lh = document.querySelector('.lib-head'); if (lh) lh.style.display = '';   // 2026-12-16 真机：组内曾整块隐藏 lib-head，返回钮随之消失无路可退
  const seg = $('libKindSeg'); if (seg) seg.style.display = (isSubs && !libKw && !libGroup) ? '' : 'none';
  const bk = $('libBackBtn'); if (bk) bk.style.display = (libGroup && !libKw) ? '' : 'none';
  const subTools = $('rvSubTools'); if (subTools) subTools.style.display = (isSubs && !libGroup && !libKw) ? '' : 'none';
  const filters = $('rvLibFilters'); if (filters) filters.style.display = (isSubs || libGroup) ? 'none' : '';
  const chip = $('rvManualChip'); if (chip) { chip.style.display = libView === 'manual' ? '' : 'none'; chip.setAttribute('aria-pressed', String(libManualOnly)); }
  if (isSubs && !libGroup && !libKw) { t.textContent = '订阅源'; s2.textContent = '贴一次主页，之后的新内容自动归档到本地'; const k = $('subKpi'); if (k) k.style.display = 'none'; return; }
  const kOff = $('subKpi'); if (kOff) kOff.style.display = 'none';
  if (libGroup && libData) {
    const g = libData.groups.find(x => x.key === libGroup);
    if (g) { t.textContent = g.uploader; s2.textContent = siteLabel(g.site) + ' · ' + g.fileCount + ' 条 · ' + (g.sizeText || '—'); return; }
  }
  if (libKw) { t.textContent = '搜索结果'; s2.textContent = '关键词「' + libKw + '」的命中内容'; return; }
  if (libView === 'manual') { t.textContent = '档案库'; s2.textContent = '按发布时间排序 · 本地文件原位保存'; }
  else if (libView === 'only') { t.textContent = '仅文件名'; s2.textContent = '没有可预览封面的本地内容'; }
  else if (libKind === 'video') { t.textContent = '视频'; s2.textContent = '本地已归档的视频内容'; }
  else if (libKind === 'image') { t.textContent = '图文'; s2.textContent = '图片与文章存档'; }
  else { t.textContent = '档案库'; s2.textContent = '按发布时间排序 · 本地文件原位保存'; }
}
// ===== 组内视图导航 + 点卡直接打开（2026-11-23 拍板）=====
function enterLibGroup(key) { libGroup = key; _clearLibFilterState(); try { renderP2(); } catch (e) {} try { markSide('lib', libView); } catch (e) {} try { renderLibrary(); } catch (e) {} window.scrollTo(0, 0); const mc = document.querySelector('.main'); if (mc) mc.scrollTop = 0; }
function backLibGroup() {
  libGroup = null; try { markSide('lib', libView); } catch (e) {}
  _clearLibFilterState();   // 返回顶层清组内筛选（类型分段/facet/关键词都不残留）
  try { renderP2(); } catch (e) {} try { renderLibrary(); } catch (e) {}
}
async function openMediaFile(p, kind) {
  if (kind === 'article') { openArticle(p); return; }
  const r = await window.keepsake.openFileLocal(p);
  if (r && !r.ok) toast('打开失败：' + (r.reason || '未知原因') + '——可点卡片右上角 ℹ 找到文件后再打开');
}


// ===== 阶段一：双语字幕 / 烧字幕状态 =====
const jobStates = {};
function jobStatus(f) {
  const s = jobStates[f.path];
  if (!s) return '';
  if (s.state === 'running') return ' · ' + esc(s.note || '处理中');   // note 统一过 esc，防文件名/错误信息注入
  if (s.state === 'done') return ' · 完成（' + esc((s.note || '').replace(/^.*[\\/]/, '')) + '）';
  if (s.state === 'error') return ' · <span style="color:var(--red)">失败：' + esc((s.note || '').slice(0, 60)) + '</span>';
  return '';
}
window.keepsake.onLibJob(d => {
  jobStates[d.filePath] = { state: d.state, note: d.note };
  // P2：running 只局部渲染状态文案；done/error 才经 scheduleLibRefresh 合并重扫
  if (d.state === 'running') { if (document.getElementById('page-lib').classList.contains('on')) renderLibrary(); }
  else { libDirty = true; scheduleLibRefresh(); }
});
function translateFile(p) {
  window.keepsake.srtTranslate(p).then(r => { if (r && !r.ok) toast(r.reason); else if (r && r.ok) toast('已加入双语字幕队列（串行处理，可继续浏览）'); });
}
function burnFile(p) {
  window.keepsake.srtBurn(p).then(r => { if (r && !r.ok) toast(r.reason); else if (r && r.ok) toast('已加入烧字幕队列（视频重编码较慢，请耐心等待）'); });
}
function transcribeGroup(key) {
  const g = (libData.groups || []).find(x => x.key === key);
  if (!g) return;
  const paths = g.files.filter(f => /\.(mp4|mkv|webm|mov|avi|flv|m4a|mp3|wav)$/i.test(f.name)).map(f => f.path);
  if (!paths.length) return toast('该组没有可转写的音视频');
  window.keepsake.asrBatch(paths).then(r => {
    if (r && r.ok === false) toast('批量转写未加入：' + (r.reason || '未知原因'));
  }).catch(e => toast('批量转写失败：' + translateError(e && e.message) + '——重试一次'));
}

// #37 媒体库一键成册：把图片所在目录的散图打包成 .cbz 漫画册（成功 toast 显示册子路径）
async function makeCbz(p) {
  toast('正在打包漫画册…');
  const r = await window.keepsake.libraryMakeCbz(p);
  if (r && r.ok) toast((r.skipped ? '漫画册已存在：' : '已打包漫画册：') + r.cbz);
  else toast('成册失败：' + ((r && r.reason) || '未知错误'));
}

// #70④ 组级 AI 摘要：组内文稿交给 AI 做结构化总结，结果存组目录 AI摘要-日期.md
async function summarizeGroup(key) {
  const g = (libData.groups || []).find(x => x.key === key);
  if (!g) return;
  openModal('专题总结 · ' + esc(g.uploader), `
    <div style="font-size:12px;line-height:1.6;color:var(--txt2);margin-bottom:10px">正在把组内可总结文本（转写稿 / 笔记正文 / 文章正文，最多 20 篇）交给 AI 做专题综述，长内容约需一两分钟…</div>
    <div id="gsumOut" style="white-space:pre-wrap;font-size:13px;line-height:1.7;background:rgba(127,127,127,.08);border-radius:var(--r-sm);padding:12px;max-height:46vh;overflow:auto">⏳ 生成中…</div>`);
  try {
    // 文件清单由前端 libData 提供，主进程不再全量重扫媒体库
    const r = await window.keepsake.libSummarize(key, g.files.map(f => f.path));
    if (!r.ok) { $('gsumOut').textContent = '失败：' + (r.reason || '未知错误'); return; }
    $('gsumOut').textContent = r.md;
    const div = document.createElement('div');
    div.style.cssText = 'text-align:right;margin-top:10px;font-size:12px;color:var(--green)';
    div.textContent = `✓ 已保存到 ${r.out}（${r.docs} 篇文稿）`;
    $('gsumOut').after(div);
  } catch (e) { const o = document.getElementById('gsumOut'); if (o) o.textContent = '失败：' + e.message; }
}

// 来源徽标：站点 + 单条/订阅 + 一键打开来源链接（老文件无索引记录 → 不显示，不撒谎）
function srcBadge(f) {
  const s = f.src;
  if (!s || !s.url) return '';
  const via = s.via === 'sub'
    ? '<span style="font-size:12px;color:var(--info);background:var(--infobg);border-radius:var(--r-xs);padding:1px 6px">订阅</span>'
    : '<span style="font-size:12px;line-height:1.6;color:var(--txt2);background:var(--panel2);border-radius:var(--r-xs);padding:1px 6px">单条</span>';
  return ` · ${via} <a href="#" onclick="openSrc('${escAttr(s.url)}');return false" title="打开来源页面：${escHtmlAttr(s.url)}" style="text-decoration:none">来源</a>`;
}
async function openSrc(u) {
  const r = await window.keepsake.openExternal(u);
  if (r && !r.ok) toast(r.reason);
}

// 文章存档（kind=article）状态徽标：删除态 / 内容有编辑 / 未本地化图片数（诚实降级提示）
function articleBadge(f) {
  const a = f.article;
  if (!a) return '';
  let s = '';
  if (a.status === 'deleted') s += ' · <span style="color:var(--red);font-weight:600" title="重新检查时原文已被删除或无法查看；本地存档未受影响">源头已删除</span>';
  else if (a.editedAt) s += ' · <span style="color:var(--yellow)" title="重新检查时原文与存档不一致——原文可能被编辑过；本地存档未改动">内容有编辑</span>';
  if (a.imagesFailed) s += ` · <span title="这些图片下载失败保留了原链接，联网可看">${a.imagesFailed} 图未本地化</span>`;
  return s;
}
async function openArticle(p) {
  // V08-05 续：存档文章统一并入独立阅读页（不再 shell.openPath 调外部浏览器）
  return rdrOpenDoc(p);
}
async function recheckArticle(p) {
  toast('正在重新检查原文…（会重新加载一次原文页面）');
  const r = await window.keepsake.articleRecheck(p).catch(e => ({ ok: false, reason: String(e) }));
  if (!r.ok) return toast('检查失败：' + (r.reason || '未知错误'));
  if (r.status === 'deleted') toast('原文已被删除或无法查看——已在文章卡片标记（本地存档不受影响）');
  else if (r.edited) toast('原文内容与存档时不一致：可能被编辑过，已在卡片标记');
  else toast('原文正常 ✓');
  loadLibrary(true);
}

function fmtBytes(b) {
  if (b >= 1 << 30) return (b / (1 << 30)).toFixed(2) + ' GB';
  if (b >= 1 << 20) return (b / (1 << 20)).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(0) + ' KB';
  return b + ' B';
}
// 补双引号转义（HTML 属性逃逸），单引号/反斜杠转 JS 字符串层
function escHtmlAttr(s) { return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }
function escAttr(s) {
  // P3：换行/回车/U+2028/U+2029 必须转义为 JS 字符串转义序列——escAttr 大量用在
  // onclick="fn('${escAttr(x)}')" 的单引号字符串里，字面换行会让 handler 语法错误、按钮失效
  //（含换行的文件名/标题/URL 触发）。顺序：先转义反斜杠，再把换行写成 \\n（新插入的反斜杠不再二次转义）。
  return String(s ?? '').replace(/&/g, '&amp;').replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
    .replace(/'/g, "\\'").replace(/"/g, '&quot;').replace(/</g, '&lt;');
}
function toggleGroup(key) { expandedKey = expandedKey === key ? null : key; renderLibrary(); }
async function openPath(p) {
  const r = await window.keepsake.openFolder(p);
  if (r && !r.ok) toast('打开失败：' + r.reason);
}
async function trashFile(p) {
  const name = p.split('\\').pop().split('/').pop();
  if (!confirm(`把「${name}」移入系统回收站？\n（可在回收站恢复；订阅/任务记录不受影响）`)) return;
  const r = await window.keepsake.libTrash(p);
  if (!r.ok) return toast('删除失败：' + (r.reason || '') + '——重试一次，或检查文件占用');
  toast('已移入回收站');
  if (isLibDrawerOpen()) closeLibDrawer();   // P3：抽屉里删文件后抽屉不关闭，仍展示已删文件且操作钮可点
  loadLibrary(true);
}
// W3 收尾②：档案抽屉单条「保护」快捷入口——与存储治理页保护清单同一份（storage:setProtected）。
// 加入后任何存储清理都会跳过它；回收站删除/订阅不受影响，移除仍去守护页存储治理。
async function protectFile(p) {
  const name = p.split('\\').pop().split('/').pop();
  const r = await window.keepsake.storageSetProtected([p], []).catch(e => ({ ok: false, reason: String(e && e.message || e) }));
  if (!r || !r.ok) return toast('加入保护清单失败：' + ((r && r.reason) || '未知原因'), { kind: 'err' });
  toast('「' + name + '」已加入保护清单 ✓ 今后清理不会碰它', { kind: 'ok' });
}
// 整组一键删除（2026-12-08 用户要求）：{站点}/{UP主} 文件夹整体移入回收站，可恢复
async function trashGroupAsk(key, uploader, count) {
  const site = String(key || '').split('|')[0];
  if (!confirm(`把「${uploader}」（${siteLabel(site)}）的全部 ${count} 个文件移入系统回收站？\n整个文件夹一次性进回收站，可在回收站恢复；\n订阅和追更不受影响，之后有新内容会重新下载。`)) return;
  const r = await window.keepsake.libTrashGroup(key);
  if (!r.ok) return toast('删除失败：' + (r.reason || '') );
  toast(`「${uploader}」已移入回收站`);
  if (isLibDrawerOpen()) closeLibDrawer();
  libGroup = null;
  loadLibrary(true);
}
async function transcribeFile(p) {
  toast('已加入转写队列…');
  const r = await window.keepsake.asrTranscribe(p);
  if (!r.ok) toast('转写失败：' + r.reason);
}
// ===== GAP-08 修复：library:changed 单飞合并（原逻辑每条推送全盘 libraryScan）=====
// 语义保持：当前在档案库页 → 立即重扫（libDirty 清零）；不在页但有未建索引 → 后台补扫一次只为角标。
let _libSyncInflight = false, _libSyncPending = false;
async function _runLibRefresh() {
  if (document.getElementById('page-lib').classList.contains('on')) { libDirty = false; await loadLibrary(true); }
  else if (!libData) await loadLibrary(true);   // 后台补扫：只为更新侧栏媒体库角标（不打断当前页）
}
function scheduleLibRefresh() {
  if (_libSyncInflight) { _libSyncPending = true; return; }
  _libSyncInflight = true;
  setTimeout(async () => {
    try { await _runLibRefresh(); } catch (e) {}
    _libSyncInflight = false;
    if (_libSyncPending) { _libSyncPending = false; scheduleLibRefresh(); }
  }, 600);
}
window.keepsake.onLibraryRefresh(() => {
  libDirty = true;
  scheduleLibRefresh();
});

// ===== 策略页 =====
function loadStrategySoon() { setTimeout(loadStrategy, 1200); }

async function loadStrategy() {
  try {
    const [snap, ver] = await Promise.all([window.keepsake.strategySnapshot(), window.keepsake.strategyVersion()]);
    $('st-version').textContent = ver.version ? `线上 v${ver.version}` : '未拉取到线上版本';
    $('strategyList').innerHTML = `
      <div class="task" style="display:block;padding:12px 16px">
        <div style="overflow-x:auto">
        <table class="stg">
          <tr><th>站点</th><th>基础间隔</th><th>熔断阈值</th><th>冷却时长</th><th>退避档位</th><th>来源</th></tr>
          ${snap.defaults.map(d => `
          <tr>
            <td style="font-weight:600">${esc(d.host)}${d.note ? `<div style="font-weight:400;font-size:12px;line-height:1.6;color:var(--txt2)">${esc(d.note)}</div>` : ''}</td>
            <td>${Number(d.sleep) || 0}s</td>
            <td>${Number(d.breakerThreshold) || 0} 连败</td>
            <td>${Math.round(d.breakerCooldownMs / 60000)} 分钟</td>
            <td style="color:var(--txt2)">${(d.backoffLevels || []).map(x => Number(x) || 0).join(' → ')}</td>
            <td>${d._src === 'remote'
              ? '<span style="background:var(--greenbg);color:var(--green);border-radius:var(--r-xs);padding:1px 7px;font-size:12px">远程</span>'
              : '<span style="background:var(--panel2);color:var(--txt2);border-radius:var(--r-xs);padding:1px 7px;font-size:12px">内置</span>'}</td>
          </tr>`).join('')}
        </table>
        </div>
      </div>`;

    const learned = Object.entries(snap.learned || {}).filter(([k]) => k !== '_hosts');
    $('st-learned').textContent = learned.length;
    $('learnedList').innerHTML = learned.length ? learned.map(([host, s]) => {
      const breakerLeft = s.breakerUntil && Date.now() < s.breakerUntil
        ? `<span style="color:var(--yellow)">⛔ 熔断冷却中（剩 ${heldMin(s.breakerUntil - Date.now())} 分钟）</span>` : '';
      return `
      <div class="task">
        <div class="t-thumb" style="font-size:18px">${siteIcon(host.includes('bilibili') ? 'bilibili' : host.includes('youtube') ? 'youtube' : '未分类')}</div>
        <div class="t-info">
          <div class="name">${esc(host)}</div>
          <div class="meta">当前档位 ${Number(s.level) || 0}（间隔 ${Number((snap.defaults.find(d => host.includes(d.host))?.backoffLevels || [])[s.level]) || '-'}s）· 累计失败 ${Number(s.failures) || 0} 次 ${breakerLeft}</div>
        </div>
        <div class="st ${s.level ? 'held' : 'flat'}">档位 ${s.level || 0}</div>
      </div>`;}).join('') : `<div class="empty">还没积累到学习数据——限流退避/熔断发生后这里会出现各站状态</div>`;
  } catch (e) { toast('策略加载失败：' + e.message); }
}

async function checkUpd() {
  toast('正在检查引擎更新…');
  try {
    const list = await window.keepsake.checkUpdate();
    const need = list.filter(u => u.needUpdate);
    if (!need.length) return toast('引擎全部是最新版 ✓');
    window._updList = need;
    toast(need.map(u => u.engine + ' ' + u.local + ' → ' + u.remote).join('；'));
    $('updBadge').style.display = 'inline';
  } catch (e) { toast('检查失败：' + e.message); }
}
async function doUpdate() {
  const list = window._updList || [];
  for (const u of list) {
    toast('正在更新 ' + u.engine + ' …');
    try {
      // applyUpdate 失败返回 {ok:false,reason} 而非抛异常，必须判 r.ok，否则失败也提示成功
      const r = await window.keepsake.applyUpdate(u.engine, 'stable');
      if (!r || !r.ok) return toast('更新失败：' + ((r && r.reason) || '未知原因'));
      toast(u.engine + ' 已更新到 ' + u.remote);
    }
    catch (e) { return toast('更新失败：' + e.message); }
  }
  $('updBadge').style.display = 'none';
  toast('更新完成，之后的下载立即用上新引擎');
}

// ===== 限流规则 / B 站登录 =====
async function refreshRules() {
  toast('正在更新限流规则…');
  const r = await window.keepsake.strategyRefresh();
  if (r.ok) { toast(`限流策略已更新 ✓ ${r.applied}/${r.total} 条规则 · 版本 ${r.version || '未知'}`); $('rulesVer').textContent = 'v' + (r.version || '?'); }
  else toast('策略更新失败（已沿用现有策略）：' + (r.reason || ''));
}
async function refreshLoginBadge() {
  const s = await window.keepsake.loginState();
  const b = $('loginBadge');
  if (b) b.textContent = s.loggedIn ? '已登录 B 站' : '登录 B 站';
  if (b) b.onclick = s.loggedIn ? logoutBili : openLogin;
  const bt = $('biliStateTxt'); if (bt) bt.innerHTML = s.loggedIn ? '<span class="tag ok">已登录</span> 下载走账号通道' : '<span class="tag warn">未登录</span> 部分内容可能受站点限流';
}
async function openLogin() {
  toast('已打开登录窗口，用 B 站 App 扫码或直接登录');
  const r = await window.keepsake.openLogin();
  if (r.ok) { toast('登录成功！下载走账号通道，更高清也更稳定'); refreshLoginBadge(); try { renderOnboard(); } catch (e) {} }   // C2：登录态变了刷清单
  else if (r.reason && r.reason !== '已取消') toast('登录失败：' + r.reason);
}
async function logoutBili() {
  if (!confirm('确定退出 B 站登录吗？退出后部分内容的下载可能受站点限流。')) return;
  let _lr;
  try { _lr = await window.keepsake.logout(); } catch (e) { refreshLoginBadge(); return toast('退出登录失败：' + translateError(e && e.message) + '——重试一次'); }
  refreshLoginBadge();
  if (_lr && _lr.ok === false) return toast('退出登录未完成：' + (_lr.reason || '未知原因'));
  toast('已退出 B 站登录');
}
refreshLoginBadge();
async function probeBiliLogin() { const s2 = await window.keepsake.loginState().catch(() => null); refreshLoginBadge(); toast(s2 && s2.loggedIn ? 'B站登录态有效 ✓ 下载走账号通道' : 'B站未登录或登录已失效——点「重新登录」扫码'); }
let _lastBfRender = 0;   // v4 §5.1：订阅卡回溯进度重绘节流
let _queuePushSeen = false;
window.keepsake.onQueue(snap => { _queuePushSeen = true; items = snap; render(); refreshInterruptBanner();
  // 回溯进度在队列任务上（subBackfillState 推算）：有回溯任务且在订阅主页时限时节流重绘，卡上 pct 实时推进
  const hasBf = snap.some(t => t._subId && String(t.title || '').startsWith('[订阅回溯]') && ['queued', 'downloading', 'held'].includes(t.status));
  if (hasBf && libView === 'subs') {
    const now = Date.now();
    if (now - _lastBfRender > 2000) { _lastBfRender = now; try { renderLibrary(); } catch (e) {} }
  }
});

// ===== #39 异常退出恢复横幅 =====
// 快照里存在 interrupted 任务即显示（渲染层重载也能恢复显示，不依赖启动时的一次性事件；
// 主进程启动时的 queue:interrupted 事件只作为 toast 快路径，状态权威在快照里）
function refreshInterruptBanner() {
  const n = items.filter(t => t.status === 'interrupted').length;
  const el = $('interruptBanner');
  if (!el) return;
  const onTasks = document.getElementById('page-tasks')?.classList.contains('on');   // 任务页已有崩溃恢复横幅，全局条不重复出现
  el.style.display = (n && !onTasks) ? 'flex' : 'none';
  if (n) $('interruptMsg').textContent = '⚠ 上次未正常退出，有 ' + n + ' 个任务未完成';
}
function resumeInterrupted() {
  window.keepsake.resumeInterrupted().then(r => {
    if (r && r.ok) toast(r.resumed ? '已恢复 ' + r.resumed + ' 个中断任务（已下载的文件会自动跳过）' : '没有可恢复的中断任务');
  });
}
async function dismissInterrupted() {
  const r = await window.keepsake.dismissInterrupted();
  if (r && r.ok) toast('已忽略中断任务——之后可在「已完成 / 失败」列表点 ⟳ 恢复');
}
window.keepsake.onInterrupted(d => { if (d && d.count) toast(document.getElementById('page-tasks')?.classList.contains('on') ? '上次未正常退出，有 ' + d.count + ' 个任务未完成——在粘贴栏下方的崩溃恢复横幅点「一键恢复」' : '上次未正常退出，有 ' + d.count + ' 个任务未完成——点顶部横幅恢复，或去任务页一键恢复'); });
window.keepsake.snapshot().then(s => { if (!_queuePushSeen) { items = s; render(); refreshInterruptBanner(); } });
// S5b：消费 queue:delta 增量广播（{changed,removed}）——高频进度 tick 下比整包快照反序列化轻；
// 全量 queue:snapshot 恒保留并权威覆盖（delta patch 幂等，两者任一到达都收敛到同一状态）。
// 2026-12-19 二轮性能：队列进度型 delta 只原位重绘变更行（原每帧 render() 全量重建最多 200 行 DOM）。
// 仅当状态等结构字段均未变、行已存在且未展开/未聚焦时才走快路径，其余情况回落全量 render()。
const _ROW_STRUCT_KEYS = ['status','title','uploader','error','filePath','_destPath','fileCount','totalFiles','engine','coverPath','cbz','_subs','_audio','_transcribe','retryCount','maxRetries','url','site','article'];
function _deltaRowsFast(d, prevById) {
  if (!Array.isArray(d.changed) || !d.changed.length) return null;
  if (d.removed && d.removed.length) return null;
  const body = document.getElementById('rvQueueRows');
  if (!body || !document.getElementById('page-tasks')?.classList.contains('on') || _taskGrouped) return null;
  const out = [];
  for (const c of d.changed) {
    const prev = prevById.get(String(c.id));
    if (!prev || prev.status !== c.status) return null;
    for (const k of _ROW_STRUCT_KEYS) {
      const a = prev[k], b = c[k];
      if (a === b) continue;
      if (JSON.stringify(a) !== JSON.stringify(b)) return null;
    }
    let row = null;
    try { row = body.querySelector('.taskrow[data-task-id="' + CSS.escape(String(c.id)) + '"]'); } catch (e) { return null; }
    if (!row || row.classList.contains('expanded') || row.contains(document.activeElement)) return null;
    out.push([c, row]);
  }
  return out;
}
window.keepsake.onQueueDelta(d => {
  if (!d || d.type !== 'queue-delta' || (!(d.changed && d.changed.length) && !(d.removed && d.removed.length))) return;
  const prevById = new Map(items.map(t => [String(t.id), t]));
  const map = new Map(items.map(t => [t.id, t]));
  for (const c of d.changed) map.set(c.id, c);
  for (const id of d.removed) map.delete(id);
  items = [...map.values()];
  _queuePushSeen = true;   // 2026-12-19：delta 为常规推送通道，避免启动 snapshot() 晚到覆盖较新状态
  const _fast = _deltaRowsFast(d, prevById);
  if (_fast) {
    for (const [c, row] of _fast) { try { row.outerHTML = renderTaskRow(c); } catch (e) { /* 单行失败回落全量 */ } }
    refreshInterruptBanner();
    return;
  }
  render(); refreshInterruptBanner();
  // 回溯进度节流重绘（与 onQueue 口径一致）
  const hasBf = items.some(t => t._subId && String(t.title || '').startsWith('[订阅回溯]') && ['queued', 'downloading', 'held'].includes(t.status));
  if (hasBf && libView === 'subs') {
    const now = Date.now();
    if (now - _lastBfRender > 2000) { _lastBfRender = now; try { renderLibrary(); } catch (e) {} }
  }
});
// 侧栏角标首刷（用户反馈：不点开订阅/媒体库就看不到现有数量）
// 订阅数立即取（读 json 秒回）；媒体库后台静默全扫一次（大目录不卡界面，扫完角标自然更新）
window.keepsake.subsList().then(async list => { subsItems = list || []; await refreshSubsObservability(); refreshNavCounts(); renderSubs(); }).catch(() => {});
// 启动卡顿修复：媒体库全扫延后到首屏安静后（首屏是巡检页，角标晚几秒无感；
// 用户先点进媒体库时 switchPage 会立即触发扫描，此延后任务见 libData 已有即跳过）
setTimeout(() => { if (!libData) loadLibrary(true).catch(() => {}); }, 3000);

// ===== U6.5 设置页重新规划：13 张卡全部收编 + 5 组语义分组 + 搜索 =====
// 旧版只认 10 张卡（漏了「外观」「本土平台受控浏览」），漏网的卡片一直悬在导航外 → 页面显得乱。
// 现在按 h3 文本归组，认不出的卡片统一归入「其他」，绝不留在导航外面。
// ===== 设置页拆分（2026-11-25 主人拍板「设置选项太多，分拆出来」）：两页制 =====
// 「设置」只留常用 6 卡；引擎/代理/凭据/本地 AI/维护挪「高级」页（侧栏独立入口）。
// 卡片 DOM 全部写在 page-settings 里，initSettingsPages() 按 h3 匹配后 appendChild 迁入各自页。
const SET_GROUPS = [   // 设置页（六视图改版 2026-12-06：单页制，高级页并入；策略卡随 page-strategy 内容迁入）
  { name: '主题与配色', hint: '主题、强调色', items: [
    ['set-appearance', 'palette', '外观', '主题 / 配色'],
  ]},
  { name: '下载与传输', hint: '保存位置与速度', items: [
    ['set-downloads', 'gear', '下载设置', '保存目录'],
    ['set-subs', 'feed', '订阅追更', '删帖清单'],
    ['set-conc', 'gauge', '并发与限速', '速度'],
  ]},
  { name: '系统', hint: '通知与版本', items: [
    ['set-notify', 'bell', '通知与常驻', '托盘 / 自启'],
    ['set-update', 'up', '软件更新', '版本'],
  ]},
  { name: '引擎与网络', hint: '下载引擎、代理与限流规则', items: [
    ['set-strategy', 'shield', '限流策略', '远程规则'],
    ['set-engines', 'wrench', '下载引擎', '引擎更新'],
    ['set-proxy', 'globe', '网络代理', '代理地址'],
  ]},
  { name: '账号与登录', hint: '各站点登录态与受控浏览', items: [
    ['set-cookies', 'key', 'Cookie 管理', '登录态'],
    ['set-bili', 'window', 'B站登录态', '扫码登录'],
    ['set-native', 'window', '受控浏览窗口', '小红书 抖音 快手 知乎 受控窗口'],
    ['set-weread', 'doc', '公众号追更', '登录状态'],
  ]},
  { name: '本地 AI', hint: '离线转写与自备 Key 的文稿助理', items: [
    ['set-asr', 'text', '本地转写', 'Whisper'],
    ['set-automation', 'text', '字幕与文稿自动化', '自动字幕 / AI 自动总结'],
    ['set-ai', 'spark', 'AI 文稿助理', 'BYOK'],
    ['set-mcp', 'bot', 'AI 助手接入 (MCP)', 'Claude/Cursor'],
  ]},
  { name: '本地连接', hint: '浏览器与本地设备的联动入口', items: [
    ['set-bridge', 'link', '浏览器插件', '配对 / 一键保存'],
    ['set-mobile', 'up', '手机访问（只读）', '局域网 / 令牌'],
    ['set-pixiv', 'key', 'Pixiv 授权', 'OAuth'],
    ['set-direct', 'key', '浏览器登录态直读', '直读'],
    ['set-localeng', 'wrench', '本地文件安装引擎', '手动安装'],
    ['set-mcplog', 'bot', 'AI 调用记录', '审计'],
  ]},
  { name: '维护', hint: '备份与迁移', items: [
    ['set-sync', 'link', '同步（元数据）', '本地目录 / WebDAV'],
    ['set-data', 'db', '数据安全', '备份迁移'],
    ['set-backup', 'db', '备份与恢复', '整库快照'],
    ['set-storage', 'db', '存储治理', '配额 / 清理'],
    ['set-health', 'shield', '完整性巡检', '健康'],
    ['set-io', 'folder', '导出与导入', 'CSV/MD/OPML'],
    ['set-risk', 'shield', '账号风控', '夜间静默 / 停手恢复'],
    ['set-about', 'doc', '关于 Keepsake', '版本 / 更新日志'],
  ]},
];
// ADV_GROUPS 已并入 SET_GROUPS（六视图改版 2026-12-06 拍板：策略/高级不再独立成页）；保留空数组避免外部引用炸
const ADV_GROUPS = [];
const SET_PAGES = [
  { page: 'page-settings', groups: SET_GROUPS, key: 'keepsake.setSection' },
];
const SET_ALL = SET_PAGES.flatMap(p => p.groups.flatMap(g => g.items));
const SET_IDS = new Set(SET_ALL.map(x => x[0]));
const _setGroupIds = {};   // pageId → 组名 → 卡 id 集合（组标题点击=整组显示）
function switchSet(id, pageId, scroll=true) {
  // 2026-12-27 三页制：未显式给页时按卡/段反查所属页（知识/守护分离后 set-asr 等不再在 page-settings）
  if(!pageId){
    const gid='rvgroup:'+(id.startsWith('rvgroup:')?id.slice(8):id.startsWith('group:')?(id.slice(6)==='其他'?'其他设置':id.slice(6)):'');
    pageId=(typeof SET_GROUP_PAGE!=='undefined'&&SET_GROUP_PAGE[id])||(gid&&typeof SET_GROUP_PAGE!=='undefined'&&SET_GROUP_PAGE[gid])||(typeof SET_CARD_PAGE!=='undefined'&&SET_CARD_PAGE[id])||'page-settings';
  }
  const page=document.getElementById(pageId);if(!page)return;
  const rvName=id.startsWith('rvgroup:')?id.slice(8):null;
  const legacyName=id.startsWith('group:')?(id.slice(6)==='其他'?'其他设置':id.slice(6)):null;   // legacy orphan 组名映射到现行「其他设置」段
  let groupName=rvName||legacyName;
  // 旧入口名兼容（2026-12-27 晚：转写与 AI 段拆分为系统「AI 与集成」+ 守护「引擎与限流」）
  if(groupName==='AI 与 MCP'||groupName==='转写与 AI'){groupName='AI 与集成';}
  if(typeof applyAiVariant==='function')applyAiVariant(window._aiVariant||'13');
  if(!groupName&&id!=='__all__'){const host=SET_RV_ALL.find(g=>g.items.includes(id));if(host)groupName=host.name;}   // 单卡直达：反查所属段并切到该子页
  const group=groupName?(typeof SET_RV_ALL!=='undefined'?SET_RV_ALL:RV_SET_GROUPS).find(g=>g.name===groupName):null;
  // 1:1 preview 系统视图：seg 子页制——只显示目标段 panel（未知 id 兜底显示全部，不白屏）
  page.querySelectorAll('[data-set-panel]').forEach(p=>{p.hidden=!!groupName&&p.dataset.setPanel!==groupName;});   // groupName 命中但不在 RV_SET_GROUPS（如 orphan「其他设置」段）也只显该段
  const targets=[];
  // orphan 段（rvgroup:其他设置）不在 RV_SET_GROUPS：group 为空时不得拿含冒号的 id 拼 '#'+id 选择器（非法伪类直接抛错、chip 点了没反应）
  if(group)group.items.forEach(x=>{const c=document.getElementById(x);if(c&&page.contains(c))targets.push(c);});
  else if(!groupName&&id!=='__all__'){const c=document.getElementById(id);if(c&&page.contains(c))targets.push(c);}
  page.querySelectorAll('.rv-search-hit').forEach(c=>c.classList.remove('rv-search-hit'));
  // 2026-12-07 蓝条修复：段切换（groupName 命中或 __all__）不打高亮——只有单卡直达（搜索/策略跳转）才闪 2s
  const singleCard = !groupName && id !== '__all__';
  targets.forEach(c=>{if(c.tagName==='DETAILS')c.open=true;let p=c.parentElement;while(p&&p!==page){if(p.tagName==='DETAILS')p.open=true;p=p.parentElement;}if(singleCard)c.classList.add('rv-search-hit');});
  if(singleCard&&targets.length)setTimeout(()=>targets.forEach(c=>c.classList.remove('rv-search-hit')),2000);
  const navName=groupName;
  page.querySelectorAll('.setNavItem').forEach(d=>d.classList.toggle('on',!!groupName&&d.dataset.set==='rvgroup:'+navName));
  if(typeof syncSettingToggles==='function')syncSettingToggles();
  if(typeof syncSettingsColumns==='function')syncSettingsColumns(page);
  if(typeof _mcpRecordVisible==='function'&&_mcpRecordVisible())loadMcpRecent();   // MCP 记录懒加载：切到可见段才读日志
  if((id==='set-health'||groupName==='数据与保护')&&typeof healthRefreshSoon==='function')healthRefreshSoon();   // V07-04 健康巡检懒加载：切到守护「数据与保护」才读状态
  try{const _conf=typeof SET_PAGE_CONF!=='undefined'?SET_PAGE_CONF.find(p=>p.page===pageId):null;localStorage.setItem(_conf?_conf.key:'keepsake.setSection',id);}catch(e){}
  if(scroll&&targets.length)setTimeout(()=>targets[0].scrollIntoView({block:'center',behavior:'smooth'}),50);
}
// 搜索：只过滤本页左列导航项，不改动卡片内容；回车直达第一个匹配
let _setSearchTimer = null;
function _setSearchDebounced(v, pageId) { clearTimeout(_setSearchTimer); _setSearchTimer = setTimeout(() => filterSetNav(v, pageId), 180); }   // 输入 debounce：逐字全量过滤+记录懒加载曾卡设置页
function filterSetNav(q,pageId){
  pageId=pageId||'page-settings';const page=document.getElementById(pageId);if(!page)return null;
  const s=String(q||'').trim().toLowerCase();let hit=0,first=null;
  page.querySelectorAll('.setCard[data-set-id]').forEach(c=>{const ok=!s||(c.dataset.kw||c.textContent||'').toLowerCase().includes(s);c.hidden=!ok;if(ok&&s)c.style.display='';if(ok){hit++;if(!first)first=c.id;if(c.tagName==='DETAILS')c.open=true;let p=c.parentElement;while(p&&p!==page){if(p.tagName==='DETAILS')p.open=true;p=p.parentElement;}}});
  page.querySelectorAll('[data-set-panel]').forEach(p=>{p.hidden=!!s&&!p.querySelector('.setCard[data-set-id]:not([hidden])');});
  page.querySelectorAll('.set-bottom-strip').forEach(d=>{d.style.display=s?'none':'';});
  page.querySelectorAll('.setNavSec').forEach(sec=>{let vis=0;sec.querySelectorAll('.setNavItem').forEach(d=>{if(d.dataset.set==='__all__')return;const ok=!s||(d.dataset.kw||d.textContent||'').toLowerCase().includes(s);d.style.display=ok?'':'none';if(ok){vis++;if(!first)first=d.dataset.set;}});sec.style.display=vis?'':'none';});
  const empty=page.querySelector('.setNavEmpty');if(empty)empty.style.display=hit?'none':'';
  const searchEmpty=$('rvSetEmpty');if(searchEmpty)searchEmpty.hidden=hit>0;
  const count=$('rvSetSearchCount');if(count)count.textContent=s?`匹配 ${hit} 项`:`${page.querySelectorAll('.setCard[data-set-id]').length} 项设置`;
  if(typeof syncSettingsColumns==='function')syncSettingsColumns(page);
  if(!s){const cur=page.querySelector('.setNavItem.on');if(cur&&cur.dataset.set)switchSet(cur.dataset.set,pageId,false);}
  if(typeof _mcpRecordVisible==='function'&&_mcpRecordVisible())loadMcpRecent();   // 搜索显形记录卡时同样懒加载
  return first;
}
const RV_SET_GROUPS = [
  // 2026-12-27 主人拍板：知识（转写与 AI）与守护（引擎/限流/数据保护）分离成侧栏独立页；
  // 系统页只留站点通行证 + 通用偏好（外观/通知/软件更新/关于）。
  // 2026-12-27 晚：知识页改为「知识库」筹备页，转写与 AI 卡分流——AI/MCP/调用记录/插件桥归系统「AI 与集成」，
  // Whisper/字幕自动化（本地引擎属性）归守护「引擎与限流」。
  // 2027-01-02 V10-02：撤掉 columns 固定分列与旧通栏槽位字段，改两列 masonry 自动排布。
  //   items=段内全集（切换/搜索/直达用，也是默认流动顺序）；flow=可选的版面流动顺序（缺省同 items）；
  //   full=通栏整行（grid-column:1 / -1）；槽位高度由 syncSettingsColumns 量测后写 grid-row-end: span N。
  {name:'站点通行证',hint:'登录态、Cookie 与公众号 · 设置即时保存，保存失败自动回滚并提示',items:['set-bili','set-native','set-cookies','set-direct','set-pixiv','set-proxy','set-weread']},
  {name:'AI 与集成',hint:'AI 接口、MCP、调用记录与浏览器插件桥 · 设置即时保存，保存失败自动回滚并提示',items:['set-ai','set-mcp','set-mcplog','set-bridge']},
  {name:'通用',hint:'外观、通知与版本 · 设置即时保存，保存失败自动回滚并提示',items:['set-appearance','set-notify','set-update','set-about']},
];
// 守护页：引擎健康、并发限速、限流策略（账号风险预算）+ 保存目录容量保护、删帖账本、备份迁移
const GUARD_SET_GROUPS = [
  {name:'引擎与限流',hint:'下载引擎、并发限速、本地转写（Whisper/字幕自动化）与账号风险预算 · 设置即时保存，保存失败自动回滚并提示',items:['set-conc','set-engines','set-asr','set-automation','set-strategy','set-risk'],flow:['set-conc','set-asr','set-automation','set-risk','set-engines','set-strategy'],full:['set-engines','set-strategy']},
  {name:'数据与保护',hint:'保存目录与容量保护、存储治理、删帖账本、备份恢复与迁移 · 设置即时保存，保存失败自动回滚并提示',items:['set-downloads','set-storage','set-subs','set-data','set-backup','set-health','set-io'],flow:['set-downloads','set-storage','set-subs','set-data','set-backup','set-health','set-io'],full:['set-health','set-io']},
];
// 三页配置（2026-12-27 晚起为两页）：卡 DOM 源在 page-settings，initSettingsPages 按 conf 迁移建板；switchSet/_gotoSettingsCard 按 SET_CARD_PAGE 路由
// 知识页不再是设置页（改「知识库」筹备页，见 renderKnowledge），转写/AI 卡分流至守护与系统。
const SET_PAGE_CONF = [
  { page:'page-settings', groups:RV_SET_GROUPS, view:'settings', key:'keepsake.setSection' },
  { page:'page-guardian', groups:GUARD_SET_GROUPS, view:'guardian', key:'keepsake.guardianSection' },
];
const SET_RV_ALL = SET_PAGE_CONF.flatMap(p=>p.groups);   // 全部段（单卡直达反查所属段）
const SET_CARD_PAGE = {};   // 卡 id → 所在页 id（initSettingsPages 填充）
const SET_GROUP_PAGE = {};  // 'rvgroup:段名' → 所在页 id（initSettingsPages 填充）
const SET_MASONRY_GAP = 14;   // 垂直间距：与 .rv-set-content column-gap 一致，计入 span 尾部
const SET_MASONRY_ROW = 4;    // 行网格粒度：与 .rv-set-content grid-auto-rows 一致
let _setMasonryRO = null, _setMasonryMO = null, _setMasonryWinBound = false;
function _setPanel(group, primary) {
  // 2026-12-06 主人截图反馈「扩展卡只剩标题+大片空白」：根因是 ext 卡用 <details> 默认收起，
  // 等高网格把卡撑到 360px 只见一条 summary。统一改为常开 section + h2 标题，与主卡同构。
  const panel=document.createElement('section');panel.className='rv-set';panel.dataset.setPanel=group.name;
  const h=document.createElement('h2');h.textContent=group.name;panel.appendChild(h);
  const p=document.createElement('div');p.className='rv-meta';p.textContent=group.hint;p.style.marginBottom='8px';panel.appendChild(p);
  const content=document.createElement('div');content.className='rv-set-content';panel.appendChild(content);
  // 2027-01-02 V10-02：两列 masonry 自动排布（原 columns 固定分列整套撤下）。
  // 槽位按 flow（缺省 items）平铺，full 里的卡通栏；槽高由 layoutSettingsMasonry 量测后写 grid-row-end: span N。
  const full=new Set(group.full||[]);
  const order=(group.flow&&group.flow.length?group.flow:group.items)||[];
  order.forEach(id=>{
    const d=document.createElement('div');
    d.className='rv-set-slot'+(full.has(id)?' rv-set-full':'');
    d.dataset.setSlot=id;
    content.appendChild(d);
  });
  return{panel,content};
}
// 两列 masonry：量测每个可见槽位的实际高度 → grid-row-end: span N（4px 一行），配 grid-auto-flow:dense 自动填最短列
function layoutSettingsMasonry(content){
  const cs=getComputedStyle(content);
  if(cs.display!=='grid')return;   // 隐藏面板（display:none）量不出高度，等显形后由 syncSettingsColumns / ResizeObserver 再算
  content.querySelectorAll(':scope > .rv-set-slot').forEach(slot=>{
    if(slot.hidden||!slot.getBoundingClientRect().height){   // 通栏槽同样量高：span 为其留出整行纵向空间，否则固定 4px 行会被撑爆、相邻通栏卡叠在一起
      if(slot.style.gridRowEnd)slot.style.removeProperty('grid-row-end');
      return;
    }
    const h=slot.getBoundingClientRect().height;
    const span=Math.max(1,Math.ceil((h+SET_MASONRY_GAP)/SET_MASONRY_ROW));
    const val='span '+span;
    if(slot.style.gridRowEnd!==val)slot.style.gridRowEnd=val;   // 同值不重写：QS 不产生属性变更，避免喂回 MutationObserver
  });
}
// 卡片高度异步变化（模型列表加载、details 展开、文案换行、窗口缩放跨断点）→ 自动重排
function initSettingsMasonry(){
  // 三重触发，均直接同步重排（不用 requestAnimationFrame：窗口被遮挡/最小化时 rAF 与 RO 投递会暂停，span 滞留旧高度导致卡片重叠）：
  //   ① ResizeObserver 观察每个槽位（可见窗口里窗口缩放/字号变化/内容撑高）
  //   ② MutationObserver 观察各段子树（异步数据回填、innerHTML 重绘等高度变化，不依赖窗口是否可见）
  //   ③ window resize（跨 1100px 断点切单列）
  // 安全：重排只写槽位 grid-row-end，且同值不重写，不改变槽位自身尺寸（align-items:start），不会自激循环。
  if(typeof ResizeObserver!=='undefined'&&!_setMasonryRO){
    _setMasonryRO=new ResizeObserver(entries=>{
      const touched=new Set();
      entries.forEach(en=>{const c=en.target.closest&&en.target.closest('.rv-set-content');if(c)touched.add(c);});
      touched.forEach(c=>{if(c.isConnected)layoutSettingsMasonry(c);});
    });
  }
  if(typeof MutationObserver!=='undefined'&&!_setMasonryMO){
    _setMasonryMO=new MutationObserver(records=>{
      const touched=new Set();
      records.forEach(r=>{
        const t=r.target.nodeType===1?r.target:(r.target.parentElement||null);
        if(!t||(t.classList&&t.classList.contains('rv-set-slot')))return;   // 槽位自身属性变更是重排产物，忽略
        const c=t.closest&&t.closest('.rv-set-content');if(c)touched.add(c);
      });
      touched.forEach(c=>{if(c.isConnected)layoutSettingsMasonry(c);});
    });
  }
  document.querySelectorAll('.rv-set-content').forEach(content=>{
    if(_setMasonryRO)content.querySelectorAll(':scope > .rv-set-slot').forEach(slot=>{
      if(slot.dataset.masonryObs)return;
      slot.dataset.masonryObs='1';_setMasonryRO.observe(slot);
    });
    if(_setMasonryMO&&!content.dataset.masonryMo){
      content.dataset.masonryMo='1';
      _setMasonryMO.observe(content,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['class','hidden','open','style']});
    }
  });
  if(!_setMasonryWinBound){
    _setMasonryWinBound=true;
    window.addEventListener('resize',()=>{document.querySelectorAll('.rv-set-content').forEach(layoutSettingsMasonry);},{passive:true});
  }
  syncSettingsColumns(document);
}
// 搜索隐藏卡片后：空槽收起（显示:none 的槽不参与 grid 排布），其余自动重新填列
function syncSettingsColumns(root){
  (root||document).querySelectorAll('.rv-set-content').forEach(content=>{
    const visible=el=>[...el.querySelectorAll(':scope > .setCard')].some(c=>!c.hidden&&c.style.display!=='none');
    content.querySelectorAll(':scope > .rv-set-slot').forEach(slot=>{slot.hidden=!visible(slot);});
    layoutSettingsMasonry(content);
  });
}
function applyAiVariant(v) {
  window._aiVariant = '13';   // 单一排版（旧 10 变体已撤）
  // 2026-12-27 晚：AI/MCP/调用记录/插件桥归系统页「AI 与集成」段；Whisper/字幕自动化归守护页（见 GUARD_SET_GROUPS）
  const panel = document.querySelector('[data-set-panel="AI 与集成"]');
  if (!panel) return;
  panel.dataset.aiVariant = window._aiVariant;
  const content = panel.querySelector(':scope > div:last-child'); if (!content) return;
  // 底条=转写队列状态（队列本体在守护页，但状态条跟随 AI 段展示，调用点不变）
  const strip = document.getElementById('aiBottomStrip');
  const log = document.getElementById('set-mcplog');
  if (log) log.style.display = '';   // 调用记录全显
  if (strip) {
    content.appendChild(strip);
    const st = window._asrQueueState, cur = st && st.current, pend = (st && st.pending) || [];
    strip.innerHTML = '<span class="tag run">转写队列</span><span>' + (cur ? '正在转写《' + esc(cur.name) + '》' + (cur.pct != null ? ' ' + cur.pct + '%' : '') + ' · 待转 ' + pend.length + ' 条' : '转写队列空闲 · 待转 ' + pend.length + ' 条') + '</span>' + (cur && cur.pct != null ? '<span class="task-prog" style="flex:1;max-width:220px;margin:0"><i style="width:' + cur.pct + '%"></i></span>' : '') + '<span class="sp"></span><button type="button" class="ks-btn sm" onclick="toggleAsrQueuePause(' + (st && st.paused ? 'false' : 'true') + ')">' + (st && st.paused ? '恢复转写' : '暂停转写') + '</button>';
  }
  syncSettingsColumns(panel);
}
// 设置 toggle 化：checkbox 保留为状态源（隐藏），旁置 44×24 蓝色 switch 同步
function initSettingToggles() {
  document.querySelectorAll('#page-settings input[type="checkbox"],#page-knowledge input[type="checkbox"],#page-guardian input[type="checkbox"]').forEach(chk => {
    if (chk.dataset.toggled || /^nrEv/.test(chk.id || '')) return;
    chk.dataset.toggled = '1'; chk.classList.add('chk-hidden');
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'ks-switch'; b.dataset.forChk = chk.id || '';
    b.setAttribute('aria-label', (chk.closest('.row')?.querySelector('label')?.textContent || '开关').trim());
    b.onclick = () => { if (chk.disabled) return; chk.checked = !chk.checked; chk.dispatchEvent(new Event('change', { bubbles: true })); syncSettingToggles(); };
    chk.after(b);
  });
  syncSettingToggles();
}
function syncSettingToggles() {
  document.querySelectorAll('#page-settings .ks-switch[data-for-chk],#page-knowledge .ks-switch[data-for-chk],#page-guardian .ks-switch[data-for-chk]').forEach(b => {
    const chk = b.dataset.forChk && document.getElementById(b.dataset.forChk);
    if (chk) { b.classList.toggle('on', !!chk.checked); b.setAttribute('aria-pressed', String(!!chk.checked)); b.disabled = !!chk.disabled; }
  });
}
function initSettingsPages() {
  const srcPage=$('page-settings'),pool=[...srcPage.querySelectorAll(':scope > .card')],consumed=new Set(),byId=new Map();
  for(const c of pool){const h3=(c.querySelector('h3')||{}).textContent||'';const meta=SET_ALL.find(x=>h3.includes(x[2]));if(meta&&!byId.has(meta[0]))byId.set(meta[0],c);}
  const TITLE_MAP={'set-ai':'AI 接口（自带 Key）','set-mcp':'MCP 服务器','set-bridge':'浏览器插件桥','set-mobile':'手机访问（只读）','set-sync':'同步（元数据）','set-asr':'本地转写模型（Whisper）','set-automation':'字幕与文稿自动化','set-bili':'B站登录态','set-native':'受控浏览窗口','set-cookies':'Cookie 导入','set-direct':'浏览器登录态直读','set-pixiv':'Pixiv 授权','set-proxy':'网络代理','set-engines':'下载引擎','set-conc':'并发与限速','set-localeng':'本地文件安装引擎','set-mcplog':'AI 调用记录','set-appearance':'外观','set-notify':'通知与自启','set-downloads':'数据目录与容量','set-update':'软件更新','set-subs':'删帖账本与迁移','set-backup':'备份与恢复','set-storage':'存储治理','set-data':'迁移与磁盘保护','set-about':'关于 Keepsake','set-strategy':'限流策略 · 远程规则 · 运行自适应','set-weread':'公众号追更','set-health':'完整性巡检','set-io':'导出与导入','set-risk':'账号风控'};
  // 三页循环（2026-12-27）：系统 / 知识 / 守护；卡 DOM 源都在 page-settings，appendChild 迁入各自页
  for(const conf of SET_PAGE_CONF){
    const page=document.getElementById(conf.page);if(!page)continue;
    let navHost,nav;
    if(conf.page==='page-settings'){
      navHost=$('rvSetNavHost');nav=document.createElement('div');nav.className='seg';nav.id='rvSetNav';navHost.appendChild(nav);
      const segHint=document.createElement('span');segHint.className='set-seg-hint';segHint.textContent='设置即时保存 · 保存失败自动回滚并提示';navHost.appendChild(segHint);
    }else{
      navHost=document.createElement('div');navHost.className='rv-set-navhost';page.appendChild(navHost);
      nav=document.createElement('div');nav.className='seg';nav.id='rvSetNav-'+conf.page;navHost.appendChild(nav);
      const segHint=document.createElement('span');segHint.className='set-seg-hint';segHint.textContent='设置即时保存 · 保存失败自动回滚并提示';navHost.appendChild(segHint);
    }
    const setSearch=document.createElement('input');setSearch.id='rvSetSearch'+(conf.page==='page-settings'?'':'-'+conf.page);setSearch.className='setSearch';setSearch.type='search';setSearch.placeholder='搜索设置项';setSearch.setAttribute('aria-label','搜索设置项');setSearch.style.cssText='flex:0 1 200px;min-width:120px;width:200px;margin:0 0 0 auto';
    setSearch.oninput=()=>_setSearchDebounced(setSearch.value,conf.page);
    setSearch.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){clearTimeout(_setSearchTimer);const f=filterSetNav(setSearch.value,conf.page);if(f&&!String(f).startsWith('rvgroup:'))switchSet(f,conf.page);}};
    navHost.appendChild(setSearch);
    const setCount=document.createElement('span');setCount.id='rvSetSearchCount'+(conf.page==='page-settings'?'':'-'+conf.page);setCount.className='set-seg-hint';navHost.appendChild(setCount);
    for(const group of conf.groups){
      SET_GROUP_PAGE['rvgroup:'+group.name]=conf.page;
      const chip=document.createElement('button');chip.className='setNavItem';chip.type='button';chip.dataset.set='rvgroup:'+group.name;chip.textContent=group.name;chip.onclick=()=>switchSet('rvgroup:'+group.name,conf.page,false);nav.appendChild(chip);
    }
    _setGroupIds[conf.page]={};
    const grid=document.createElement('div');grid.className='rv-set-grid';grid.id='rvSetGrid'+(conf.page==='page-settings'?'':'-'+conf.page);
    for(const group of conf.groups){
      const primary=!group.ext,{panel,content}=_setPanel(group,primary);
      for(const id of group.items){
        SET_CARD_PAGE[id]=conf.page;
        const c=byId.get(id);if(!c)continue;c.id=id;c.classList.add('setCard');c.dataset.setId=id;
        const h3=c.querySelector('h3'),title=(h3||{}).textContent||id;
        const details=document.createElement('details');details.className='setCard';details.id=id;details.dataset.setId=id;details.open=true;   // 2026-12-06 主人要求：条目不折叠，内容直接可见，超高的靠卡内滚动
        const summary=document.createElement('summary');
        summary.textContent=TITLE_MAP[id]||title;
        if(h3)for(const node of [...h3.children])if(node.id)summary.appendChild(node);   // 保留版本号等标题内真实状态挂点
        details.appendChild(summary);
        const inner=document.createElement('div');inner.className='setCardInner';
        for(const node of [...c.childNodes])if(node.tagName!=='H3')inner.appendChild(node);
        details.appendChild(inner);
        details.dataset.kw=((TITLE_MAP[id]||title)+' '+id+' '+(c.textContent||'').slice(0,400)).toLowerCase();
        const slotEl=content.querySelector('[data-set-slot="'+id+'"]');
        (slotEl||content).appendChild(details);consumed.add(c);c.remove();
      }
      grid.appendChild(panel);
    }
    page.appendChild(grid);
    if(conf.page==='page-settings'){
      // 1:1 preview 系统视图：seg 四段=子页显隐切换（无「全部设置」聚合页、无第二网格）；单列 inset-group 平铺
      const setScroll=document.createElement('div');setScroll.id='rvSetScroll';
      while(page.lastChild&&page.lastChild.id!=='rvSetNavHost'&&page.lastChild.id!=='rvSetEmpty')setScroll.prepend(page.lastChild);
      page.appendChild(setScroll);
    }
    let last=null;try{last=localStorage.getItem(conf.key);}catch(e){}
    const validIds=[...conf.groups.flatMap(g=>g.items),...conf.groups.map(g=>'rvgroup:'+g.name),'rvgroup:AI 与 MCP','rvgroup:其他设置'];
    if(last&&validIds.includes(last))switchSet(last,conf.page,false);
    else switchSet('rvgroup:'+conf.groups[0].name,conf.page,false);   // 默认亮第一段
  }
  // orphan 卡保留+warn（2026-12-16 前端批）：未被任何段认领的卡旧实现直接 remove，
  // 设置项静默消失无从排查；改收进「其他设置」段保留可见，并 console.warn 点名
  const orphans=pool.filter(c=>!consumed.has(c));
  if(orphans.length){
    console.warn('[settings] orphan cards retained in 其他设置:',orphans.map(c=>((c.querySelector('h3')||{}).textContent||'').trim()));
    const {panel,content}=_setPanel({name:'其他设置',hint:'未归入上方分段的设置卡（保留可见，待归组）',items:orphans.map((c,i)=>'set-other-'+i)},true);
    orphans.forEach((c,i)=>{c.id='set-other-'+i;c.classList.add('setCard');c.dataset.setId=c.id;c.dataset.kw=(c.textContent||'').slice(0,400).toLowerCase();(content.querySelector('[data-set-slot="'+c.id+'"]')||content).appendChild(c);});
    const g0=$('rvSetGrid');if(g0)g0.appendChild(panel);
    SET_GROUP_PAGE['rvgroup:其他设置']='page-settings';
    const chip=document.createElement('button');chip.className='setNavItem';chip.type='button';chip.dataset.set='rvgroup:其他设置';chip.textContent='其他设置';chip.onclick=()=>switchSet('rvgroup:其他设置','page-settings',false);
    const nav0=$('rvSetNav');if(nav0)nav0.appendChild(chip);
  }
  // 底部条：11 登录失效怎么办 / 10 专题条 / 13 转写队列条（同一 strip 元素按排版换文案）
  const passPanel=document.querySelector('#page-settings [data-set-panel="站点通行证"] > div:last-child');
  if(passPanel&&!passPanel.querySelector('.set-bottom-strip')){const d=document.createElement('div');d.className='set-bottom-strip';d.innerHTML='<b>登录失效怎么办</b><span class="meta">巡检页会以徽章提醒重新登录，本地档案完整无损、不会被删除；其余作者不受影响。</span><span class="sp"></span><span class="meta">密钥解密失败会在此显形并提示重填，原密文保留</span>';passPanel.appendChild(d);}
  const aiPanel=document.querySelector('#page-settings [data-set-panel="AI 与集成"]');
  if(aiPanel&&!aiPanel.querySelector('.set-bottom-strip')){const d=document.createElement('div');d.className='set-bottom-strip';d.id='aiBottomStrip';aiPanel.querySelector(':scope > div:last-child').appendChild(d);}
  initSettingToggles(); applyAiVariant(window._aiVariant||'13'); syncSettingsColumns(document); initSettingsMasonry();
  loadWereadSetState();loadXhsState();loadNativeStates();
}
function initSettingsPagesLegacy() {
  const pool = [...document.querySelectorAll('#page-settings > .card')];   // 卡片作者区（DOM 迁移源头）
  const consumed = new Set();
  for (const cfg of SET_PAGES) {
    const page = document.getElementById(cfg.page);
    if (!page) continue;
    _setGroupIds[cfg.page] = {};
    const byId = new Map();
    for (const c of pool) {
      if (consumed.has(c)) continue;
      const h3 = (c.querySelector('h3') || {}).textContent || '';
      const meta = cfg.groups.flatMap(g => g.items).find(x => h3.includes(x[2]));
      if (meta && !byId.has(meta[0])) byId.set(meta[0], c);
    }
    const wrap = document.createElement('div'); wrap.className = 'setWrap';
    const nav = document.createElement('div'); nav.className = 'setNav';
    const navInner = document.createElement('div'); navInner.className = 'setNavInner';
    const main = document.createElement('div'); main.className = 'setMain';
    const head = document.createElement('div'); head.className = 'setHead';
    const search = document.createElement('input');
    search.className = 'setSearch'; search.type = 'text';
    search.placeholder = '搜索设置项，如「代理」「转写」';
    search.oninput = () => _setSearchDebounced(search.value, cfg.page);
    search.onkeydown = e => { if (e.key === 'Enter') { const f = filterSetNav(search.value, cfg.page); if (f) switchSet(f, cfg.page); } };
    navInner.appendChild(search);
    const all = document.createElement('div');
    all.className = 'setNavItem'; all.dataset.set = '__all__';
    all.innerHTML = '<span class="setIco">' + ico('box', 14) + '</span>全部设置';
    all.onclick = () => switchSet('__all__', cfg.page);
    navInner.appendChild(all);
    for (const g of cfg.groups) {
      const sec = document.createElement('div'); sec.className = 'setNavSec';
      const t = document.createElement('div'); t.className = 'setNavGroup grp-click'; t.textContent = g.name;
      t.title = '点击显示「' + g.name + '」整组设置';
      t.onclick = () => switchSet('group:' + g.name, cfg.page);
      sec.appendChild(t);
      _setGroupIds[cfg.page][g.name] = new Set(g.items.map(x => x[0]));
      for (const [id, icon, name, key] of g.items) {
        const c = byId.get(id); if (!c) continue;
        const d = document.createElement('div');
        d.className = 'setNavItem'; d.dataset.set = id;
        d.dataset.kw = name + ' ' + key + ' ' + g.name + ' ' + c.textContent.slice(0, 160);
        d.innerHTML = '<span class="setIco">' + ico(icon, 14) + '</span>' + esc(name) + '<span class="setHint">' + esc(key) + '</span>';
        d.onclick = () => switchSet(id, cfg.page);
        sec.appendChild(d);
        c.id = id; c.classList.add('setCard'); main.appendChild(c);   // appendChild 把卡片从 page-settings 迁入本页
        consumed.add(c);
      }
      navInner.appendChild(sec);
    }
    // 未被任何组认领的孤儿卡（兜底：认「其他」组，保证不丢设置）
    const orphans = pool.filter(c => !consumed.has(c));
    if (orphans.length && cfg.page === 'page-settings') {
      const sec = document.createElement('div'); sec.className = 'setNavSec';
      const t = document.createElement('div'); t.className = 'setNavGroup grp-click'; t.textContent = '其他';
      t.title = '点击显示整组设置';
      t.onclick = () => switchSet('group:其他', cfg.page);
      sec.appendChild(t);
      _setGroupIds[cfg.page]['其他'] = new Set();
      orphans.forEach((c, i) => {
        const h3 = (c.querySelector('h3') || {}).textContent || ('设置 ' + (i + 1));
        const id = 'set-other-' + i;
        _setGroupIds[cfg.page]['其他'].add(id);
        const d = document.createElement('div');
        d.className = 'setNavItem'; d.dataset.set = id;
        d.dataset.kw = h3 + ' ' + c.textContent.slice(0, 160);
        d.innerHTML = '<span class="setIco">•</span>' + esc(h3.trim().slice(0, 18));
        d.onclick = () => switchSet(id, cfg.page);
        sec.appendChild(d);
        c.id = id; c.classList.add('setCard'); main.appendChild(c);
        consumed.add(c);
      });
      navInner.appendChild(sec);
    }
    const empty = document.createElement('div');
    empty.className = 'setNavEmpty'; empty.style.display = 'none';
    empty.textContent = '没有匹配的设置项';
    navInner.appendChild(empty);
    nav.appendChild(navInner);
    main.insertBefore(head, main.firstChild);
    wrap.appendChild(nav); wrap.appendChild(main); page.appendChild(wrap);
    let last = null; try { last = localStorage.getItem(cfg.key); } catch (e) {}
    const valid = last && (last === '__all__' || last.startsWith('group:') || cfg.groups.some(g => g.items.some(m => m[0] === last)));
    switchSet(valid ? last : cfg.groups[0].items[0][0], cfg.page);
  }
  // 双页都认领后仍未消费的卡（防御：映射漏配）→ 藏掉并提示，不让它裸露在页面上
  pool.filter(c => !consumed.has(c)).forEach(c => { c.style.display = 'none'; console.warn('[settings] orphan card hidden:', (c.querySelector('h3') || {}).textContent); });
  loadWereadSetState();
}
initSettingsPages();

// ===== 首启引导（#28）：只在首次启动弹 3 步引导浮层；标记 onboarded 后不再烦 =====
// 兼容历史品牌名遗留标记（dgo-onboarded），老用户也算已引导过，不重复弹
function obShow() { const m = $('onboardMask'); if (m) m.style.display = 'flex'; obEngTick(); }
// V07-10d 引导第 4 步引擎就绪回显：复用 refreshEngineState（10s 热路径合并缓存），
// 缺引擎时给本地导入入口（断网首启的自救路径）；未就绪态如实显形绝不默认就绪
function obEngTick() {
  const el = $('obEngState'); if (!el) return;
  const paint = () => {
    const e = $('obEngState'); if (!e) return;
    if (!_engState) { e.textContent = '引擎状态检测中…'; return; }
    if (_engState.ready) { e.textContent = '✓ 引擎就绪：yt-dlp · gallery-dl · ffmpeg'; e.style.color = 'var(--sem-ok, #3a9)'; }
    else { e.textContent = '⚠ 引擎缺失：' + ((_engState.missing || []).join(' / ') || '未知') + '——下方「本地安装引擎」可离线导入'; e.style.color = 'var(--sem-warn, #c73)'; }
  };
  paint();
  refreshEngineState().then(() => setTimeout(paint, 50)).catch(() => {});
  setTimeout(paint, 4000);   // 引擎引导探活是后台活，给一次迟到回填
}
function obClose(mark) {
  const m = $('onboardMask'); if (m) m.style.display = 'none';
  if (mark) { try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {} }
}
// obGo：关闭浮层并跳转到对应入口（订阅主页 / 任务页 / 设置-高级页分段）
function obGo(target) {
  obClose(true);
  if (target === 'rss') { libViewGo('subs'); }   // 管理页已撤：订阅直达订阅主页（添加订阅）
  else if (/^set-/.test(target)) {
    // 2026-12-27 三页制：按卡所属页路由（知识/守护分离后 set-asr 等不在系统页）
    const pid=(typeof SET_CARD_PAGE!=='undefined'&&SET_CARD_PAGE[target])||'page-settings';
    switchPage(pid==='page-knowledge'?'knowledge':pid==='page-guardian'?'guardian':'settings');
    switchSet(target);
  }
  else switchPage(target);
}
try {
  let _onb = null, _legacy = null;
  try { _onb = localStorage.getItem('keepsake-onboarded'); } catch (e) {}
  try { _legacy = localStorage.getItem('dgo-onboarded'); } catch (e) {}
  // 首次启动（无订阅且未看过引导）→ 稍候等首屏渲染完再弹，避免抢在初始快照/toast 前
  if (!_onb && !_legacy) setTimeout(obShow, 700);
} catch (e) {}
// C2：上手清单启动首刷（probe 要 spawn 引擎 ~1s，延迟到首屏安静后跑；后续由 loadSubs/登录钩子刷新）
// 启动卡顿修复：1.8s→6s，避开引擎引导探活/首扫窗口（引擎就绪已缓存时本就不 spawn）
setTimeout(() => { try { renderOnboard(); } catch (e) {} }, 6000);
// ===== 融合版骨架挂点（2026-11-22）：⌘K 万能指令面板 + 媒体库详情抽屉 + 工具栏主题/侧栏 =====
// 纯视觉挂点适配：动作全部映射到既有函数（switchPage / p2FocusUrls / p2FocusSub / loadLibrary /
// setLibKw / refreshRules / saveUiAppearance / renderLibrary / toggleGroup / transcribeGroup /
// summarizeGroup / openPath），不新增业务路径、不新增 IPC。
const cmdkOverlay = $('cmdkOverlay');
const cmdkInput = $('cmdkInput');
const cmdkList = $('cmdkList');
let cmdkResults = [];   // {type:'action'|'group', ...}
let cmdkSel = 0;

function isCmdkOpen() { return cmdkOverlay.classList.contains('open'); }
function openCmdk(prefill) {
  const _m = $('modal');
  if (_m && _m.style.display === 'flex') return;   // 模态打开时其余层 inert，CmdK 开了也点不动——不假开
  cmdkOverlay.classList.add('open');
  cmdkInput.value = prefill || '';
  renderCmdk(prefill || '');
  setTimeout(() => cmdkInput.focus(), 50);
}
function closeCmdk() { cmdkOverlay.classList.remove('open'); cmdkInput.blur(); }

// 主题快捷切换：走设置页同一条持久化路径（settingsSetUi → applyUiAppearance），三档语义不变
async function setUiTheme(theme) {
  const sel = $('uiThemeSel');
  if (sel) { sel.value = theme; await saveUiAppearance(); return; }   // 成功/失败 toast 由 saveUiAppearance 统一报，不叠加谎报
  applyUiAppearance({ theme: theme, accent: currentUi.accent });
  toast('已切换：' + ({ light: '浅色', dark: '深色', auto: '跟随系统' }[theme] || theme));
}
function cycleUiTheme() {
  const order = ['light', 'dark', 'auto'];
  setUiTheme(order[(order.indexOf(currentUi.theme) + 1) % 3]);
}

const CK_ICONS = {
  tasks: 'dl', rss: 'feed', lib: 'folder-open', strategy: 'shield', settings: 'gear',
  paste: 'link', sub: 'feed', moon: 'moon', sun: 'sun', auto: 'auto', rescan: 'sync', rules: 'shield'
};
const CK_ACTIONS = [
  { ic: 'tasks',    label: '任务队列',     hint: '切换到任务页',              run: () => { closeCmdk(); switchPage('tasks'); } },
  { ic: 'rss',      label: '订阅管理',     hint: '删帖清单/容量/频率说明',      run: () => { closeCmdk(); _gotoSettingsCard('set-subs'); } },
  { ic: 'lib',      label: '媒体库',       hint: '浏览本地已归档媒体',        run: () => { closeCmdk(); switchPage('lib'); } },
  { ic: 'lib',      label: '手动添加',     hint: '单独下载的内容都收在这里',  run: () => { closeCmdk(); libViewGo('manual'); } },
  { ic: 'strategy', label: '限流策略',     hint: '查看限流与学习状态',        run: () => { closeCmdk(); switchPage('strategy'); } },
  { ic: 'settings', label: '设置',         hint: '打开设置页',                run: () => { closeCmdk(); switchPage('settings'); } },
  { ic: 'gear',     label: '高级设置',     hint: '引擎/代理/凭据/本地 AI/维护', run: () => { closeCmdk(); switchPage('adv'); } },
  { ic: 'paste',    label: '粘贴链接下载', hint: '在顶栏粘贴，自动识别入队', run: () => { closeCmdk(); setTimeout(() => { const i = document.getElementById('tbUrl'); if (i) i.focus(); }, 150); } },
  { ic: 'sub',      label: '添加订阅',     hint: '到订阅源页粘贴主页地址',   run: () => { closeCmdk(); libViewGo('subs'); setTimeout(() => { const i = document.getElementById('rvSubUrl'); if (i) i.focus(); }, 200); } },
  { ic: 'sun',      label: '切浅色',       hint: '外观 · 浅色主题',           run: () => { closeCmdk(); setUiTheme('light'); } },
  { ic: 'moon',     label: '切深色',       hint: '外观 · 深色主题',           run: () => { closeCmdk(); setUiTheme('dark'); } },
  { ic: 'auto',     label: '跟随系统',     hint: '外观 · 深浅跟随系统',       run: () => { closeCmdk(); setUiTheme('auto'); } },
  { ic: 'rescan',   label: '重新扫描媒体库', hint: '全量重扫本地文件',        run: () => { closeCmdk(); switchPage('lib'); loadLibrary(true); } },
  { ic: 'rules',    label: '刷新限流规则', hint: '拉取线上规则并应用',        run: () => { closeCmdk(); refreshRules(); } },
];

function ckHl(text, q) {
  text = String(text ?? '');
  if (!q) return esc(text);
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return esc(text);
  return esc(text.slice(0, idx)) + '<mark>' + esc(text.slice(idx, idx + q.length)) + '</mark>' + esc(text.slice(idx + q.length));
}
function ckActionRow(a, i, q) {
  return `<button class="ck-item${i === cmdkSel ? ' sel' : ''}" role="option" aria-selected="${i === cmdkSel}" data-i="${i}">
    <span class="ck-ic">${CK_ICONS[a.ic] ? ico(CK_ICONS[a.ic], 14) : '•'}</span>
    <span class="ck-main"><span class="ck-title">${ckHl(a.label, q)}</span><span class="ck-sub">${esc(a.hint)}</span></span>
    <span class="ck-enter">↵ 执行</span>
  </button>`;
}
function _cmdkKey(r) { return !r ? '' : r.type === 'action' ? 'a:' + r.a.label : r.type === 'file' ? 'f:' + r.f.path : 'g:' + r.g.key; }
function renderCmdk(raw, keepSel) {
  const prevKey = keepSel ? _cmdkKey(cmdkResults[cmdkSel]) : '';
  if (!keepSel) cmdkSel = 0;
  const q = raw.trim();
  // 指令模式：> 前缀（映射到真实函数）
  if (raw.startsWith('>')) {
    const aq = raw.slice(1).trim().toLowerCase();
    const acts = CK_ACTIONS.filter(a => !aq || a.label.toLowerCase().includes(aq) || a.hint.toLowerCase().includes(aq));
    cmdkResults = acts.map(a => ({ type: 'action', a }));
    cmdkList.innerHTML = cmdkResults.length
      ? '<div class="ck-label">指令</div>' + cmdkResults.map((r, i) => ckActionRow(r.a, i, aq)).join('')
      : '<div class="ck-empty">没有匹配「' + esc(raw.slice(1).trim()) + '」的指令</div>';
    return;
  }
  if (q) {
    const ql = q.toLowerCase();
    // 16 复合态：快速操作（匹配）+ 文件/文稿命中 + 媒体库兜底同屏
    const quickActs = CK_ACTIONS.filter(a => a.label.toLowerCase().includes(ql) || a.hint.toLowerCase().includes(ql)).slice(0, 4);
    // 文稿命中片段：异步 textSearch 防抖并入（同词才回填，防旧结果串扰）
    if (window._cmdkTxtQ !== q) {
      window._cmdkTxtQ = q; window._cmdkTxtHits = {};
      clearTimeout(window._cmdkTxtTimer);
      window._cmdkTxtTimer = setTimeout(async () => {
        try { const r = await window.keepsake.textSearch(q, 20); if (window._cmdkTxtQ !== q || !isCmdkOpen()) return;
          window._cmdkTxtHits = {}; for (const it of ((r && r.results) || [])) window._cmdkTxtHits[it.path] = it;
          renderCmdk(cmdkInput.value, true);   // 异步文稿命中回填保留用户已选中的项，Enter 不执行错项
        } catch (e) {}
      }, 350);
    }
    const allGroups = (libData && Array.isArray(libData.groups) ? libData.groups : []);
    const groups = allGroups.filter(g =>
      String(g.uploader || '').toLowerCase().includes(ql) || String(g.site || '').toLowerCase().includes(ql) ||
      (g.files || []).some(f => String(f.name || '').toLowerCase().includes(ql)));
    // P2 第四批④：文件级结果直达——旧实现只出主页组，搜文件名只能看到
    // 作者组再自己翻；订阅视图下点「媒体库搜索」又落回订阅画廊搜不到文件
    const fileHits = [];
    const txtHits = window._cmdkTxtHits || {};
    for (const g of allGroups) {
      for (const f of (g.files || [])) {
        const hit = txtHits[f.path] || txtHits[f.path.replace(/[\\/][^\\/]+$/, '')];
        if (String(f.name || '').toLowerCase().includes(ql) || (hit && hit.snippet)) { fileHits.push({ type: 'file', g, f, snippet: hit && hit.snippet }); if (fileHits.length >= 8) break; }
      }
      if (fileHits.length >= 8) break;
    }
    cmdkResults = [...quickActs.map(a => ({ type: 'action', a })), ...fileHits, ...groups.slice(0, 6).map(g => ({ type: 'group', g }))];
    let html = '';
    if (quickActs.length) html += '<div class="ck-label">快速操作</div>' + quickActs.map((a, i) => ckActionRow(a, i, q)).join('');
    if (fileHits.length) {
      html += '<div class="ck-label">文件 · ' + fileHits.length + (fileHits.length >= 8 ? '+' : '') + ' 个命中</div>';
      html += fileHits.map((r, fi) => { const i = quickActs.length + fi; return `
      <button class="ck-item${i === cmdkSel ? ' sel' : ''}" role="option" aria-selected="${i === cmdkSel}" data-i="${i}">
        <span class="ck-ic">${ico(r.f.kind === 'video' ? 'video' : r.f.kind === 'image' ? 'image' : 'doc', 14)}</span>
        <span class="ck-main"><span class="ck-title">${ckHl(String(r.f.name || ''), q)}</span><span class="ck-sub">${r.snippet ? '文稿片段：' + ckHl(String(r.snippet).slice(0, 90), q) : esc(r.g.uploader || '—') + ' · ' + esc(siteLabel(r.g.site))}</span></span>
        <span class="ck-enter">↵ 打开</span>
      </button>`; }).join('');
    }
    const _unscanned = !libData || !Array.isArray(libData.groups);
    html += '<div class="ck-label">媒体库 · ' + (_unscanned ? '尚未扫描完成' : groups.length + ' 个主页') + '</div>';
    html += groups.length ? groups.slice(0, 6).map((g, gi) => { const i = quickActs.length + fileHits.length + gi; return `
      <button class="ck-item${i === cmdkSel ? ' sel' : ''}" role="option" aria-selected="${i === cmdkSel}" data-i="${i}">
        <span class="ck-ic">${siteIcon(g.site)}</span>
        <span class="ck-main"><span class="ck-title">${ckHl(String(g.uploader || ''), q)}</span><span class="ck-sub">${esc(g.site)} · ${g.fileCount} 个文件 · ${esc(g.sizeText || '')}</span></span>
        <span class="ck-enter">↵ 打开</span>
      </button>`; }).join('')
      : ((fileHits.length || quickActs.length) ? '' : _unscanned ? '<div class="ck-empty">媒体库尚未扫描完成，暂不能判断有没有匹配「' + esc(q) + '」的内容——稍后再搜，或用下方入口去媒体库搜索</div>' : '<div class="ck-empty">媒体库中没有匹配「' + esc(q) + '」的文件或主页</div>');
    // 关键词直达媒体库搜索（映射到现有 setLibKw 文稿/文件名检索）
    const act = { ic: 'lib', label: '在媒体库搜索「' + q + '」', hint: '按 UP主 / 站点 / 文件名 / 文稿过滤', run: () => { closeCmdk(); switchPage('lib'); const box = $('libKw'); if (box) box.value = q; setLibKw(q); } };
    cmdkResults.push({ type: 'action', a: act });
    if (keepSel && prevKey) { const _pi = cmdkResults.findIndex(r => _cmdkKey(r) === prevKey); if (_pi >= 0) cmdkSel = _pi; }
    cmdkSel = Math.max(0, Math.min(cmdkSel, cmdkResults.length - 1));
    html += ckActionRow(act, cmdkResults.length - 1, '');
    cmdkList.innerHTML = html;
    cmdkList.querySelectorAll('.ck-item').forEach(el => { const on = +el.dataset.i === cmdkSel; el.classList.toggle('sel', on); el.setAttribute('aria-selected', String(on)); });   // 回填恢复选中后视觉与 Enter 目标一致
    return;
  }
  // 空态：快速操作
  cmdkResults = CK_ACTIONS.map(a => ({ type: 'action', a }));
  cmdkList.innerHTML = '<div class="ck-label">快速操作 · ' + CK_ACTIONS.length + ' 条指令</div><div class="ck-grid">' + cmdkResults.map((r, i) => ckActionRow(r.a, i, '')).join('') + '</div>';
}
function cmdkMove(dir) {
  if (!cmdkResults.length) return;
  cmdkSel = (cmdkSel + dir + cmdkResults.length) % cmdkResults.length;
  const rows = [...cmdkList.querySelectorAll('.ck-item')];
  rows.forEach((el, i) => { el.classList.toggle('sel', i === cmdkSel); el.setAttribute('aria-selected', i === cmdkSel); });
  if (rows[cmdkSel]) rows[cmdkSel].scrollIntoView({ block: 'nearest' });
}
function cmdkTrigger() {
  const r = cmdkResults[cmdkSel];
  if (!r) return;
  if (r.type === 'action') { r.a.run(); return; }
  closeCmdk();
  switchPage('lib');
  // P2 第四批④：文件命中直达单文件详情抽屉；主页命中开整组抽屉
  if (r.type === 'file') { openFileDrawer(r.g.key, r.f.path); return; }
  openLibDrawer(r.g.key);
}

// ===== 媒体库详情抽屉（毛玻璃固定面 4/4）=====
let _drawerRetryTimer = null, _drawerReturnFocus = null, _drawerRetryN = 0;
// ===== 空格键快速预览（借鉴 Eagle QuickLook，clean-room）=====
// 范围：多选集（libSelSet）优先，否则当前组，否则最后点开详情的那条；←/→ 循环切换，Esc 关闭
let _qpList = [], _qpIdx = 0;
function qpEnsureOverlay() {
  if (!$('quickPreview')) { const d = document.createElement('div'); d.id = 'quickPreview'; d.tabIndex = -1; document.body.appendChild(d); }
  return $('quickPreview');
}
function qpCandidates() {
  let its = [];
  try { its = libraryItems() || []; } catch (e) { return []; }
  if (libSelSet.size) { const set = libSelSet; its = its.filter(it => set.has(it.f.path)); }
  else if (libGroup) its = its.filter(it => it.g.key === libGroup);
  return its.filter(it => ['image', 'video', 'audio'].includes(it.f.kind));
}
function openQuickPreview(path) {
  const cand = qpCandidates();
  const target = path || _lastLibClick;
  if (!target && !cand.length) return;
  _qpList = cand;
  _qpIdx = _qpList.findIndex(it => it.f.path === target);
  // 目标不在候选里（组态下最后点开的是别组文件/多选集外/非媒体条目）：
  // 退化预览目标单文件，绝不悄悄打开候选集第一条冒充用户点的那条；
  // 目标本身非图/视频/音频则不开（空格不该预览文本条目）
  if (_qpIdx < 0) {
    const all = (function(){ try { return libraryItems() || []; } catch (e) { return []; } })();
    const hit = all.find(it => it.f.path === target);
    if (!hit || !['image', 'video', 'audio'].includes(hit.f.kind)) { _qpList = []; return; }
    _qpList = [hit]; _qpIdx = 0;
  }
  qpEnsureOverlay();
  renderQuickPreview();
  const ov = $('quickPreview');
  ov.style.display = 'flex';
  try { ov.focus(); } catch (e) {}
}
function renderQuickPreview() {
  const ov = $('quickPreview'); if (!ov || !_qpList.length) return;
  ov.querySelectorAll('video,audio').forEach(v => { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {} });   // 切条先停播，旧条声音不串到新条
  const it = _qpList[_qpIdx];
  const src = localImgUrl(it.f.path);
  const stem = it.f.name.replace(/\.[^.]+$/, '');
  const snapCover = it.f.src && it.f.src.snap && /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(it.f.src.snap.cover || '') ? it.f.src.snap.cover : null;
  const coverSrc = it.f.kind === 'image' ? src : (snapCover ? localImgUrl(snapCover) : null);
  let h = 0; for (const c of stem) h = (h * 31 + c.codePointAt(0)) % 997;
  const dur = it.f.src && it.f.src.snap && it.f.src.snap.dur;
  const durTxt = dur ? Math.floor(dur / 60) + ':' + String(Math.round(dur % 60)).padStart(2, '0') : '';
  const isAv = it.f.kind === 'video' || it.f.kind === 'audio';
  const media = `<div class="qp-cover a${h % 6 + 1}">${coverSrc ? `<img src="${escAttr(coverSrc)}" alt="" onerror="this.remove()">` : ''}</div>` +
    (isAv ? `<button type="button" class="qp-play" onclick="qpPlay(this)" aria-label="播放预览">${ico('play', 22)}</button>` : '') +
    `<div class="qp-cap"><b>${esc(stem)}</b><span>${it.f.kind === 'video' ? '视频预览 · 关闭即停播，不在后台出声' : it.f.kind === 'audio' ? '音频预览 · 关闭即停播' : '图片预览'}${durTxt ? ' · ' + durTxt : ''}</span>${isAv ? '<div class="qp-prog"><i></i></div>' : ''}</div>`;
  ov.innerHTML = `<div class="qp-card">
    <div class="qp-head"><b>QuickLook 预览</b><span class="meta">${_qpIdx + 1} / ${_qpList.length}</span><span class="qp-name" title="${escHtmlAttr(it.f.path)}">${esc(it.f.name)}</span><span class="sp"></span><span class="meta">空格 / Esc 关闭</span><button type="button" class="btn-ghost" onclick="closeQuickPreview()" aria-label="关闭预览">✕</button></div>
    <div class="qp-media" data-qp-src="${escHtmlAttr(src)}" data-qp-kind="${escHtmlAttr(it.f.kind)}">${media}</div>
    <div class="qp-foot"><button type="button" class="ks-btn sm" onclick="qpNav(-1)">‹ 上一个</button><button type="button" class="ks-btn sm" onclick="qpNav(1)">下一个 ›</button><span class="meta">← / → 循环切换 · 多选集优先</span>
    <div class="qp-thumbs" role="listbox" aria-label="预览条目">${_qpList.map((x, i2) => { const c = x.f.kind === 'image' ? x.f.path : (x.f.src && x.f.src.snap && /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(x.f.src.snap.cover || '') ? x.f.src.snap.cover : null); let hh = 0; for (const ch of x.f.name) hh = (hh * 31 + ch.codePointAt(0)) % 997; return `<button type="button" class="qp-thumb a${hh % 6 + 1}" data-on="${i2 === _qpIdx ? 1 : 0}" data-qp-i="${i2}" onclick="qpJump(this)" title="${escHtmlAttr(x.f.name)}" aria-selected="${i2 === _qpIdx}">${c ? `<img alt="" src="${localImgUrl(c)}" onerror="this.remove()">` : ''}</button>`; }).join('')}</div><span class="meta">图 / 视频 / 音频</span></div>
  </div>`;
  const on = ov.querySelector('.qp-thumb[data-on="1"]'); if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function qpPlay(btn) {
  const box = btn.closest('.qp-media'); if (!box) return;
  const src = box.dataset.qpSrc, kind = box.dataset.qpKind;
  box.innerHTML = kind === 'audio'
    ? `<audio src="${escAttr(src)}" controls autoplay style="width:min(60vw,420px)"></audio>`
    : `<video src="${escAttr(src)}" controls autoplay style="width:100%;height:100%;max-height:68vh;background:#000" onerror="this.style.display='none'"></video>`;
}
function qpJump(btn) { const i = Number(btn && btn.dataset.qpI); if (Number.isFinite(i) && _qpList[i]) { _qpIdx = i; renderQuickPreview(); } }
function qpNav(d) { if (!_qpList.length) return; _qpIdx = (_qpIdx + d + _qpList.length) % _qpList.length; renderQuickPreview(); }
function closeQuickPreview() {
  _qpList = []; _qpIdx = 0;
  const ov = $('quickPreview');
  if (ov) {
    ov.querySelectorAll('video,audio').forEach(v => { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {} });   // 夜审计⑧同类：关闭即停播
    ov.style.display = 'none'; ov.innerHTML = '';
  }
}

function isLibDrawerOpen() { return $('libDrawer').classList.contains('open'); }
function closeLibDrawer() {
  clearTimeout(_drawerRetryTimer); _drawerRetryTimer = null; _drawerRetryN = 0;   // P3：关闭即取消待重试，防抽屉稍后自行弹开
  const wasOpen=isLibDrawerOpen();$('libDrawer').classList.remove('open');$('libDrawerScrim').classList.remove('show');
  if(wasOpen&&_drawerReturnFocus&&document.contains(_drawerReturnFocus))try{_drawerReturnFocus.focus();}catch(e){}
  if (wasOpen) { try { _drawerATSeq++; _drawerMeta = null; _drawerATNote = null; } catch (e) {} }
}
function setDrawerTab(tab) {
  document.querySelectorAll('#libDrawerBody [data-drawer-tab]').forEach(b=>b.setAttribute('aria-selected',String(b.dataset.drawerTab===tab)));
  const file=$('rvDrawerFile'),text=$('rvDrawerText'),cm=$('rvDrawerComments');
  if(file)file.hidden=tab!=='file';if(text)text.hidden=tab!=='text';if(cm)cm.hidden=tab!=='comments';
  if(tab==='comments')drawerCommentsOpen();   // V09-08：懒加载，首次点开才渲染
}
// 抽屉文件行操作挂点（与旧展开行一致：阅读/检查原文/AI/转写/双语/烧字幕/成册/来源/文件夹/删除）
function dFileOps(f) {
  const btn = (ic, fn, tip, extra, label) => `<button type="button" class="op-tile" onclick="event.stopPropagation();${fn}('${escAttr(f.path)}')" title="${tip}" aria-label="${escHtmlAttr(tip)}"${extra || ''}>${ic}<span>${label || tip}</span></button>`;
  const isAv = /\.(mp4|mkv|webm|mov|avi|flv|m4a|mp3|wav)$/i.test(f.name);
  // 顺序对齐参考图08：发给 AI / 阅读 / AI 摘要 / 转写 / 双语字幕 / 烧字幕 / 成册 / 来源 / 删除（按类型过滤，不写死格数）
  let h = '';
  h += btn(ico('spark',16), 'aiPackFile', '发给 AI：文字稿/原文案/关键帧组装进剪贴板，贴进 AI 对话即可', '', '发给 AI');
  if (f.kind === 'article') h += btn(ico('doc',16), 'openArticle', '阅读（独立文章阅读页：正文 / 高亮批注 / Side 问答，离线可看）', '', '阅读');
  if (f.kind === 'article' || isAv || (f.kind === 'image' && f.hasText)) h += btn(ico('spark',16), 'aiPanel', 'AI 摘要', '', 'AI 摘要');
  if (isAv) h += btn(ico('doc',16), 'openReaderFor', '文章阅读页：整篇阅读 + 时间戳大纲 + 高亮批注 + Side 问答', '', '阅读');
  if (isAv) h += btn(ico('text',16), 'transcribeFile', '本地转写出 SRT 字幕', '', '转写') + btn(ico('globe',16), 'translateFile', '生成中英双语字幕（无字幕会先自动转写；需在设置页配置 AI）', '', '双语字幕') + btn(ico('text',16), 'subWorkbench', '字幕工作台：逐句播放校对、拆分合并、搜索替换、术语表、AI 润色 diff、导出双语', '', '字幕工作台') + btn(ico('video',16), 'burnFile', '把字幕硬烧进视频（生成新视频文件）', '', '烧字幕');
  if (f.kind === 'image') h += btn(ico('doc',16), 'makeCbz', '把该图片所在目录的散图打包成 .cbz 漫画册（含 ComicInfo 元数据）', '', '成册 .cbz');
  h += btn(ico('link',16), 'openLibSource', '打开来源链接（浏览器）', '', '来源') + btn(ico('shield',16), 'protectFile', '加入存储保护清单：今后任何存储清理都不会碰它（回收站删除不受影响）', '', '保护') + btn(ico('trash',16), 'trashFile', '删除（移入回收站，可恢复）', ' style="color:var(--sem-err)"', '删除');
  return h;
}

// 单文件详情抽屉（2026-11-25 反馈：进文件夹后点内容卡 ℹ，要出这条内容自己的详情，不是整组的）
let _lastLibClick = null;   // 空格键预览（Eagle 式 QuickLook）：记住最后点开详情的那一条
// 发帖时间：源站快照日期优先，其次文章发布时间；都没有显形「未记录」不拿归档时间冒充
function postTimeTxt(f) {
  const raw = (f.src && f.src.snap && (f.src.snap.date || f.src.snap.uploadDate)) || (f.article && f.article.publishTime) || null;
  if (!raw) return '未记录（源站未提供）';
  // yt-dlp upload_date 是 YYYYMMDD 裸串，new Date('20260102') 无效——先归一成 ISO 日期
  const rawNorm = (typeof raw === 'string' && /^\d{8}$/.test(raw.trim()))
    ? raw.trim().slice(0, 4) + '-' + raw.trim().slice(4, 6) + '-' + raw.trim().slice(6, 8) : raw;
  const d = new Date(typeof rawNorm === 'number' && rawNorm < 1e12 ? rawNorm * 1000 : rawNorm);
  if (isNaN(d)) return String(raw).slice(0, 16);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}
function openFileDrawer(gKey, p) {
  _lastLibClick = p;
  const g = ((typeof libData !== 'undefined' && libData && Array.isArray(libData.groups)) ? libData.groups : []).find(x => x.key === gKey);
  const f = g ? (g.files || []).find(x => x.path === p) : null;
  if (!f) { openLibDrawer(gKey); return; }   // 文件已被移动/删除：退回整组档案，不白屏
  const stem = String(f.name).replace(/\.[^.]+$/, '');
  const d = new Date(f.mtime || 0);
  const date = isNaN(d) || !f.mtime ? '—' : d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const dir = String(f.path).replace(/[\\/][^\\/]+$/, '');
  _drawerReturnFocus = document.activeElement;
  const snapCover = f.src && f.src.snap && f.src.snap.cover;
  const cover = f.kind === 'image' ? f.path : (snapCover && /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(snapCover) ? snapCover : null);
  let _h = 0; for (const c of String(g.uploader || stem)) _h = (_h * 31 + c.codePointAt(0)) % 997;
  const dur = f.src && f.src.snap && f.src.snap.dur;
  const durTxt = dur ? Math.floor(dur / 60) + ':' + String(Math.round(dur % 60)).padStart(2, '0') : '';
  const grpFiles = (g.files || []).slice(0, 60);
  const noteVal = (typeof tagData !== 'undefined' && tagData && tagData.notes && tagData.notes[f.path]) ? tagData.notes[f.path] : '';   // W8② 备注回填
  _drawerMeta = { path: f.path, title: stem, uploader: g.uploader || '', site: g.site || '', kind: f.kind || '' };
  _drawerATNote = null;
  _drawerCm = null;   // V09-08：抽屉重开时评论区状态复位（懒加载，点页签才渲染）
  // V09-08：评论区页签仅 B站/YouTube 且文件名带来源 ID（yt-dlp「标题 [ID].ext」口径）时显示
  const cmTab = (g.site === 'bilibili' || g.site === 'youtube') && /\[[A-Za-z0-9_-]{1,20}\]\s*$/.test(stem);
  $('libDrawerBody').innerHTML = `
    <div class="drawer-top">
      <span class="drawer-cover a${_h % 6 + 1}">${cover ? `<img alt="" src="${localImgUrl(cover)}" onerror="this.remove()">` : ''}${durTxt ? `<span class="work-dur">${durTxt}</span>` : ''}</span>
      <div style="flex:1;min-width:0">
        <h2 class="d-title">${esc(stem)}</h2>
        <div class="meta" style="margin-top:3px">${esc(g.uploader)} · ${esc(siteLabel(g.site))}${f.src && f.src.via === 'sub' ? '' : ' · 手动保存'}</div>
        <div class="meta drawer-path" title="${escHtmlAttr(f.path)}">${esc(f.path)}</div>
      </div>
      <button type="button" class="btn-ghost" onclick="closeLibDrawer()" aria-label="关闭详情">✕</button>
    </div>
    <div class="rv-drawer__tabs" role="tablist" aria-label="详情类型">
      <button type="button" class="rv-drawer__tab" role="tab" data-drawer-tab="file" aria-selected="true" onclick="setDrawerTab('file')">文件</button>
      <button type="button" class="rv-drawer__tab" role="tab" data-drawer-tab="text" aria-selected="false" onclick="setDrawerTab('text')">文稿 ${f.hasText ? '<span class="tag ok">已生成</span>' : '· 无'}</button>
      ${cmTab ? `<button type="button" class="rv-drawer__tab" role="tab" data-drawer-tab="comments" aria-selected="false" onclick="setDrawerTab('comments')">评论</button>` : ''}
      <span class="sp"></span><span class="meta">Esc 关闭 · 焦点归还</span>
    </div>
    <div id="rvDrawerFile" role="tabpanel">
      <div class="d-rows">
        <div class="d-row"><span class="k">类型</span><span class="v">${kindZh(f.kind)}${f.name.includes('.') ? ' ' + esc(f.name.split('.').pop().toUpperCase()) : ''}</span></div>
        <div class="d-row"><span class="k">大小</span><span class="v">${esc(f.sizeText || '—')}</span></div>
        <div class="d-row"><span class="k">发帖时间</span><span class="v rv-num" style="white-space:normal;overflow:visible">${esc(postTimeTxt(f))}</span></div>
        <div class="d-row"><span class="k">归档</span><span class="v rv-num">${date}${f.mtime ? '（' + esc(timeAgo(f.mtime)) + '）' : ''}</span></div>
        <div class="d-row"><span class="k">文件夹</span><span class="v" title="${escHtmlAttr(dir)}">${esc(dir.split(/[\\/]/).pop() || dir)}/</span></div>
      </div>
      <div class="drawer-sec" style="margin-top:14px">备注</div>
      <textarea id="dNoteBox" rows="3" placeholder="给这条档案写点备注（剪辑思路、来源说明、待办…）" style="width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid var(--line);border-radius:var(--r-md);font:inherit;font-size:13px;background:var(--panel2);color:var(--txt);resize:vertical">${esc(noteVal)}</textarea>
      <div style="display:flex;align-items:center;gap:8px;margin-top:8px"><button type="button" class="ks-btn sm" onclick="drawerNoteSave('${escAttr(g.key)}','${escAttr(f.path)}')">保存备注</button><span class="meta" id="dNoteMeta">${noteVal ? '已保存备注' : '尚无备注（保存空内容=清空）'}</span></div>
      <div class="drawer-sec">自动标签与结构化笔记</div>
      <div id="dAutoTagBox" class="at-box"><span class="meta">加载中…</span></div>
      <div class="archive-card" id="dRowArchive"><span class="meta">归档清单 …</span></div>
      <div class="d-actions">
        <button type="button" class="ks-btn drawer-primary" onclick="openMediaFile('${escAttr(f.path)}','${escAttr(f.kind)}')">打开文件</button>
        <button type="button" class="ks-btn" onclick="openPath('${escAttr(f.path)}')">打开文件夹</button>
        ${f.kind === 'article' ? `<button type="button" class="ks-btn" onclick="recheckArticle('${escAttr(f.path)}')">检查原文</button>` : ''}
        <button type="button" class="ks-btn" onclick="openLibDrawer('${escAttr(g.key)}')">定位订阅源</button>
      </div>
      <div class="drawer-sec">文件操作</div>
      <div class="op-grid">${dFileOps(f)}</div>
      <div class="meta">删除 = 移入回收站，可恢复 · 发给 AI 复制文稿与关键帧路径</div>
      <div class="drawer-sec">整组操作（${esc(g.uploader)} · ${g.fileCount || grpFiles.length} 件）</div>
      <div class="d-actions">
        <button type="button" class="ks-btn sm" onclick="openPath('${escAttr(grpFiles[0] ? grpFiles[0].path : g.key)}')">打开组文件夹</button>
        <button type="button" class="ks-btn sm" onclick="transcribeGroup('${escAttr(g.key)}')">全组转写</button>
        <button type="button" class="ks-btn sm" onclick="summarizeGroup('${escAttr(g.key)}')">专题总结（≤20 篇）</button>
        <button type="button" class="ks-btn sm danger-btn" onclick="trashGroupAsk('${escAttr(g.key)}','${escAttr(g.uploader)}',${g.fileCount || 0})">一键删除整组</button>
      </div>
      <div class="meta">整组删除进回收站，订阅不受影响，新内容会重新下载。</div>
      <div class="drawer-sec">组内文件（前 60 条）</div>
      <div>${grpFiles.map(x => `<div class="drawer-file" role="button" tabindex="0" onclick="openFileDrawer('${escAttr(g.key)}','${escAttr(x.path)}')" onkeydown="if(event.key==='Enter'){this.click()}"><span class="file-thumb a${coverHash(x.name)}" style="width:44px;height:28px">${fileCover(x) ? `<img loading="lazy" alt="" src="${localImgUrl(fileCover(x))}" onerror="this.remove()">` : ''}</span><span class="tt">${esc(x.name)}</span><span class="meta">${x.src && x.src.snap && x.src.snap.dur ? Math.floor(x.src.snap.dur / 60) + ':' + String(Math.round(x.src.snap.dur % 60)).padStart(2, '0') + ' · ' : ''}${esc(x.sizeText || '')}</span></div>`).join('')}</div>
    </div>
    <div id="rvDrawerText" role="tabpanel" hidden><p class="rv-drawer__text" id="rvDrawerTextBody">${f.hasText ? '文稿正文加载中…' : '这条内容还没有文稿。音视频可用文件操作里的「转写」在本地生成字幕与文字稿。'}</p></div>
    ${cmTab ? '<div id="rvDrawerComments" role="tabpanel" hidden><div id="rvDrawerCommentsBody" class="cm-body"></div></div>' : ''}`;
  $('libDrawer').classList.add('open');$('libDrawerScrim').classList.add('show');
  setTimeout(()=>$('libDrawerClose')?.focus(),60);
  // A2 第二步：归档清单五问（源头/何时抓/应有几件/现有几件/最后验证）。异步补行，无清单显形「未记录」不伪造
  fillArchiveRow(f.path);
  drawerAutoTagLoad();
  if (f.hasText && window.keepsake.archiveReadText) {
    const _tp = f.path;
    window.keepsake.archiveReadText(_tp).then(r => {
      const el = $('rvDrawerTextBody'); if (!el || _lastLibClick !== _tp) return;
      el.textContent = r && r.ok ? r.text + (r.truncated ? '\n\n…（正文过长，仅显示前 200KB，完整文稿在同目录文件中）' : '') : '文稿正文读取失败：' + ((r && r.reason) || '未知原因');
    }).catch(() => { const el = $('rvDrawerTextBody'); if (el && _lastLibClick === _tp) el.textContent = '文稿正文读取失败'; });
  }
}

// V09-08 评论区归档：抽屉「评论」页签（B站/YouTube）。抓取→UP主回复筛选→评论图片落盘
// （comments-img/{stem}/，媒体库刷新后可见）；归档 Markdown 自动写媒体同目录供全文检索。
let _drawerCm = null;
function drawerCommentsOpen() {
  const box = $('rvDrawerCommentsBody'); if (!box || !_drawerMeta) return;
  if (_drawerCm && _drawerCm.path === _drawerMeta.path) { drawerCommentsPaint(); return; }
  _drawerCm = { path: _drawerMeta.path, loading: false, res: null, err: '', onlyUp: false };
  drawerCommentsPaint();
}
function drawerCommentsFetch() {
  if (!_drawerCm || _drawerCm.loading) return;
  const imgsEl = $('dCmImgs');
  _drawerCm.loading = true; _drawerCm.err = ''; _drawerCm.res = null;
  const imgsOn = !!(imgsEl && imgsEl.checked);
  drawerCommentsPaint();
  window.keepsake.commentsFetch(_drawerCm.path, { downloadImages: imgsOn }).then(r => {
    if (!_drawerCm || _drawerCm.path !== _lastLibClick) return;   // 抽屉已切到别的文件：丢弃旧结果
    _drawerCm.loading = false;
    if (r && r.ok) {
      _drawerCm.res = r;
      if ((r.imageCount || 0) > 0) { try { loadLibrary(true); } catch (e) {} }   // 图片入库后刷新媒体库
    } else {
      _drawerCm.err = (r && r.reason) || '抓取失败';
    }
    drawerCommentsPaint();
  }).catch(e => {
    if (!_drawerCm || _drawerCm.path !== _lastLibClick) return;   // 抽屉已切到别的文件：旧请求失败不得污染新评论区
    _drawerCm.loading = false; _drawerCm.err = String((e && e.message) || e);
    drawerCommentsPaint();
  });
}
function drawerCommentsOnlyUp(on) { if (_drawerCm) { _drawerCm.onlyUp = !!on; drawerCommentsPaint(); } }
function drawerCommentsPaint() {
  const box = $('rvDrawerCommentsBody'); if (!box || !_drawerCm) return;
  const s = _drawerCm;
  const ctrl = `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px">
    <button type="button" class="ks-btn sm" id="dCmFetchBtn" onclick="drawerCommentsFetch()" ${s.loading ? 'disabled' : ''}>${s.loading ? '抓取中…' : (s.res ? '重新抓取' : '抓取评论')}</button>
    <label class="meta" style="display:flex;align-items:center;gap:4px"><input type="checkbox" id="dCmImgs" checked>同时下载评论图片</label>
    ${s.res ? `<label class="meta" style="display:flex;align-items:center;gap:4px"><input type="checkbox" id="dCmOnlyUp" ${s.onlyUp ? 'checked' : ''} onchange="drawerCommentsOnlyUp(this.checked)">只看UP主回复</label>` : ''}
  </div>`;
  if (s.loading) { box.innerHTML = ctrl + '<div class="meta">正在拉取评论（页间有限流防风控，评论多时约十几秒；评论区已关闭的视频会失败）…</div>'; return; }
  if (s.err && !s.res) { box.innerHTML = ctrl + `<div class="meta" style="color:var(--sem-err)">抓取失败：${esc(s.err)}</div><div class="meta">常见原因：评论区已关闭 / 视频已失效 / 风控限频（稍后再试）。</div>`; return; }
  if (!s.res) {
    box.innerHTML = ctrl + `<div class="meta">还没抓取过这条内容的评论。抓取后会在媒体同目录生成「${esc((s.path || '').split(/[\\/]/).pop().replace(/\.[^.]+$/, ''))}.comments.md」归档（可全文搜索），评论图片存入 comments-img/ 子目录。</div><div class="meta">B站支持：评论、楼中楼、UP主回复标记、评论图片下载。YouTube：仅评论文本（评论图片多为外链，本期不下载）。</div>`;
    return;
  }
  const r = s.res;
  const list = (r.comments || []).filter(c => !s.onlyUp || c.isUp || (c.replies || []).some(x => x.isUp));
  const imgMap = new Map();
  for (const fp of r.imageFiles || []) { const m = String(fp).match(/(\d\d)_([^.]+)\./); if (m) imgMap.set(m[2], (imgMap.get(m[2]) || []).concat(fp)); }
  const card = (c, depth) => {
    const imgs = depth === 0 ? (imgMap.get(c.id) || []).map(fp => `<span class="cm-imgs"><img loading="lazy" alt="" title="评论图片（已存档）" src="${localImgUrl(fp)}" onerror="this.remove()"></span>`).join('') : '';
    return `<div class="cm-item${depth ? ' cm-reply' : ''}">
      <span class="cm-head"><b>${esc(c.author || '匿名')}</b>${c.isUp ? '<span class="tag ok">UP主</span>' : ''}<span class="meta">${esc(c.time || '')}${c.likes ? ' · 赞 ' + c.likes : ''}</span></span>
      <div class="cm-text">${esc(c.content || '')}</div>
      ${imgs}
      ${(c.replies || []).map(x => card(x, depth + 1)).join('')}
    </div>`;
  };
  const listHtml = list.length ? list.map(c => card(c, 0)).join('') : '<div class="meta">该筛选下没有评论。</div>';
  box.innerHTML = ctrl
    + (r.anon ? '<div class="meta" style="color:var(--sem-warn);margin-bottom:6px">未导入 B站 cookie，本次为匿名抓取：部分评论（需登录可见）可能获取不全，风控限频也更敏感。</div>' : '')
    + `<div class="meta" style="margin-bottom:6px">${esc(r.title || '')} · 共 ${r.commentCount || 0} 条（UP主回复 ${r.upCount || 0} 条）${r.imageCount ? ' · 图片已存 ' + r.imageCount + ' 张' : ''}${r.archivePath ? ' · 归档已写入' : ''}</div>`
    + listHtml
    + (r.imageCount ? '<div class="meta" style="margin-top:8px">评论图片已存入 comments-img/ 子目录并入库，媒体库已刷新。</div>' : '');
}

async function fillArchiveRow(p) {
  const el = $('dRowArchive');
  if (el) el.dataset.forPath = p;
  if (!el) return;
  try {
    const r = await keepsake.archiveGetByPath(p);
    if (!$('dRowArchive') || $('dRowArchive').dataset.forPath !== p) return;   // 抽屉已切换文件，旧结果丢弃
    const m = r && r.manifest;
    if (!m) { el.innerHTML = '<b>归档清单</b> <span class="meta">未记录（来源索引建立前的老文件），不伪造完整性</span>'; return; }
    const cap = m.capturedAt ? _fmtWhen(m.capturedAt) : '—';
    const ver = Math.max(0, ...(m.files || []).map(x => x.verifiedAt || 0));
    const exp = m.expectedFiles || (m.files || []).length;
    const act = m.actualFiles != null ? m.actualFiles : (m.files || []).filter(x => x.verifiedAt).length;
    const mismatch = act < exp;
    const compOf = rp => { const n = String(rp || '').toLowerCase();
      if (/\.ai\.md$|summary|摘要/.test(n)) return 'AI 摘要';
      if (/\.(srt|txt|md|ass)$/.test(n)) return '文稿';
      if (/cover|poster|fanart|thumb|封面/.test(n) && /\.(jpe?g|png|webp)$/.test(n)) return '封面';
      if (/snapshot|快照|\.html$|meta\.json$/.test(n)) return '源站快照';
      if (/\.(mp4|mkv|webm|mov|avi|flv)$/.test(n)) return '视频';
      if (/\.(mp3|m4a|wav|flac)$/.test(n)) return '音频';
      if (/\.(jpe?g|png|webp|gif|bmp|avif)$/.test(n)) return '图片';
      return '其他文件'; };
    const comps = {};
    for (const x of (m.files || [])) { const c = compOf(x.rp); comps[c] = comps[c] || { n: 0, missing: 0 }; comps[c].n++; if (!x.verifiedAt || x.missing) comps[c].missing++; }
    const compRows = Object.entries(comps).map(([c, v]) => `<div class="trow"><span class="tag ${v.missing ? 'warn' : 'ok'}">${esc(c)}</span><span class="tt">${v.n} 件${v.missing ? ' · 缺 ' + v.missing : ' · 齐全'}</span></div>`).join('');
    el.innerHTML = `<div class="chead" style="margin:0"><b>归档清单</b><span class="tag ${mismatch ? 'warn' : 'ok'}">${mismatch ? '缺 ' + (exp - act) : '完整'}</span><span class="sp"></span><span class="meta">应有 ${exp} · 现有 ${act} · 缺失 ${Math.max(0, exp - act)}</span></div><div class="meta" style="margin-top:4px">抓取 ${cap}${ver ? ' · 核验 ' + _fmtWhen(ver) : ''} · 无清单时显示「未记录」，不伪造</div>${compRows}`;
  } catch (e) {
    const cur = $('dRowArchive');
    if (cur && cur.dataset.forPath === p) cur.innerHTML = '<b>归档清单</b> <span class="meta">未记录</span>';   // 已切文件则旧失败不串写新抽屉
  }
}

function openLibDrawer(key) {
  if (!libData || !Array.isArray(libData.groups)) {   // 数据未就绪（首次进库正在扫描）：短暂重试
    // P3 无限重试：扫描失败 libData 恒空时旧实现每 250ms 永续重试（定时器
    // 增殖+数据就绪后抽屉无故弹开）。上限 40 次（10s），超限明示放弃。
    if (_drawerRetryN >= 40) { _drawerRetryN = 0; toast('详情数据加载超时，请稍后重试'); return; }
    _drawerRetryN++;
    clearTimeout(_drawerRetryTimer);
    _drawerRetryTimer = setTimeout(() => openLibDrawer(key), 250);
    return;
  }
  _drawerRetryN = 0;
  const g = libData.groups.find(x => x.key === key);
  if (!g) { toast('详情数据不可用'); return; }
  const files = (g.files || []).slice(0, 60);
  const hasAv = (g.files || []).some(f => /\.(mp4|mkv|webm|mov|avi|flv|m4a|mp3|wav)$/i.test(f.name));
  // 订阅管理区（2026-11-25 管理页已撤：检查频率/回溯/分组/关键词/取消订阅收进档案抽屉）
  // 组 key ↔ 订阅反查：只认精确匹配（P1⑤）；同名歧义订阅不挂管理区，显形提示
  const sub = (subsItems || []).find(s => { const mg = findGroupForSub(s); return mg && mg.key === key; });
  const ambSubs = sub ? [] : (subsItems || []).filter(s => (matchForSubCached(s).ambiguous || []).some(x => x.key === key));
  const ambHint = ambSubs.length ? `<div class="d-ops-hint" style="margin-top:14px;color:var(--sem-warn)">有 ${ambSubs.length} 条同名订阅（${ambSubs.map(s => esc(s.name)).join('、')}）与本组归属歧义，未自动关联——取消订阅等操作请到订阅主页对对应订阅操作，避免认错作者。</div>` : '';
  const subMgmt = sub ? `
    <div class="d-ops-hint" style="margin-top:14px">${ico('gear',13)} 订阅管理（只对这条订阅生效）</div>
    ${(sub.sourceDeleted || (sub.gone || []).length) ? `
      <div style="margin-top:10px">
        <div style="font-size:12px;font-weight:600;color:var(--red)">${ico('warn',12)} 源头已删 ${sub.sourceDeleted || sub.gone.length} 条（本地文件保留）</div>
        <div class="gone-list">${(sub.gone || []).map(id => {
          const local = matchGoneFiles(sub)[id] || [];
          return `<button type="button" class="gone-row" onclick="openGoneItem('${escAttr(sub.id)}','${escAttr(id)}')">` +
            `<span class="g-tag">源头已删</span><span class="g-title">${esc(id)}</span>` +
            `<span class="g-date">${local.length ? local.length + ' 个本地文件' : '本地文件未匹配'}</span>` +
            `<span class="g-ok">${local.length ? '本地留存（未验完整性）' : ''}</span></button>`;
        }).join('') || '<div style="padding:8px 10px;font-size:12px;line-height:1.6;color:var(--txt2)">明细将在下轮检查后同步</div>'}</div>
      </div>` : ''}
    <div class="d-actions">
      <button type="button" class="btn-mini" style="color:var(--acc2)" onclick="editSubOpts('${escAttr(sub.id)}')">${ico('gear',14)} 订阅设置</button>
      <button type="button" class="btn-mini" style="color:var(--acc2)" onclick="editKw('${escAttr(sub.id)}')">${ico('tag',14)} 关键词过滤</button>
      <button type="button" class="btn-mini" style="color:var(--acc2)" onclick="editMediaTypes('${escAttr(sub.id)}')">${ico('tag',14)} 媒体类型${Array.isArray(sub.mediaTypes) && sub.mediaTypes.length ? '（' + sub.mediaTypes.map(v => _MT_LB[v] || v).join('/') + '）' : ''}</button>
      <button type="button" class="btn-mini" style="color:var(--acc2)" onclick="backfillSub('${escAttr(sub.id)}')">${ico('dl',14)} 全部加入下载队列</button>
      <button type="button" class="btn-mini" style="color:var(--acc2)" onclick="openSubLink('${escAttr(sub.id)}')">${ico('link',14)} 原链接</button>
      <button type="button" class="btn-mini" style="color:var(--red-strong)" onclick="removeSub('${escAttr(sub.id)}')">取消订阅</button>
    </div>
    <div class="d-ops-hint">${ico('info',13)} 检查频率/暂停/分组/自动转写在「订阅设置」里；来源已删除的内容本地文件不会被动</div>
    ${sub.kind === 'weread' ? `
    <div id="mpGuideCard" style="margin-top:12px;border:1px solid var(--line);border-left:3px solid var(--acc);border-radius:var(--r-md);padding:10px 12px;line-height:1.7;background:var(--panel)">
      <div style="font-size:13px;font-weight:600">公众号历史回溯</div>
      <div style="font-size:12px;color:var(--txt2)">增量追更只能拿到最新文章。想把这个号的<b>历史文章</b>也存下来，需要你有一个<b>自己的公众号</b>（免费注册，个人订阅号即可），扫码登录公众平台后台一次，Keepsake 借后台接口分页拉取历史并逐篇归档。</div>
      <div style="font-size:12px;color:var(--txt2)">没有公众号也没关系：不回溯也能正常增量追更。理论上存在账号被限制的风险，建议用小号；回溯低频串行、单日有配额护栏，触发频控会自动暂停。</div>
      <div id="mpGuideState" style="font-size:12px;color:var(--txt2)">正在查询公众平台登录状态…</div>
      <div class="d-actions" style="margin-top:8px">
        <button type="button" class="btn-mini" style="color:var(--acc2)" onclick="mpAdminLoginFlow('${escAttr(sub.id)}')">${ico('link',14)} 扫码登录公众平台</button>
        <button type="button" class="btn-mini" style="color:var(--acc2)" onclick="mpBackfillFlow('${escAttr(sub.id)}')">${ico('dl',14)} 开始历史回溯</button>
        <button type="button" class="btn-mini" id="mpPauseBtn" style="display:none" onclick="mpBackfillPauseFlow('${escAttr(sub.id)}')">暂停回溯</button>
      </div>
      <div id="mpGuideProgress" style="font-size:12px;color:var(--txt2)"></div>
    </div>` : ''}` : '';
  $('libDrawerBody').innerHTML = `
    <div class="drawer-top">
      ${authorAvatar(g.uploader, 52)}
      <div style="flex:1;min-width:0">
        <h2 class="d-title">${esc(g.uploader)} ${sub && sub.url ? srcIc(sub.url) : ''}</h2>
        <div class="meta" style="margin-top:3px">${esc(siteLabel(g.site))} · ${g.fileCount} 个文件 · ${esc(g.sizeText || '')}</div>
      </div>
      <button type="button" class="btn-ghost" onclick="closeLibDrawer()" aria-label="关闭详情">✕</button>
    </div>
    <div class="d-rows">
      <div class="d-row"><span class="k">文件总数</span><span class="v">${g.fileCount} 个</span></div>
      <div class="d-row"><span class="k">构成</span><span class="v">${g.videoCount} 视频 · ${g.imageCount} 图片${g.articleCount ? ' · ' + g.articleCount + ' 文章' : ''}</span></div>
      <div class="d-row"><span class="k">占用空间</span><span class="v">${esc(g.sizeText || '')}</span></div>
      <div class="d-row"><span class="k">最近更新</span><span class="v">${timeAgo(g.lastMtime)}</span></div>
    </div>
    <div class="drawer-sec">整组操作（${esc(g.uploader)} · ${g.fileCount} 件）</div>
    <div class="d-actions">
      <button type="button" class="ks-btn drawer-primary" onclick="openPath('${escAttr(g.files[0] ? g.files[0].path : g.key)}')">打开组文件夹</button>
      ${hasAv ? `<button type="button" class="ks-btn" onclick="transcribeGroup('${escAttr(g.key)}')">全组转写</button>` : ''}
      <button type="button" class="ks-btn" onclick="summarizeGroup('${escAttr(g.key)}')">专题总结（≤20 篇）</button>
      <button type="button" class="ks-btn danger-btn" onclick="trashGroupAsk('${escAttr(g.key)}','${escAttr(g.uploader)}',${g.fileCount || 0})">一键删除整组</button>
    </div>
    <div class="meta">整组删除进回收站，订阅不受影响，新内容会重新下载。点下方文件行打开单文件详情（文件操作在那里）。</div>
    ${subMgmt}${ambHint}
    <div class="drawer-sec">组内文件（前 60 条）</div>
    <div>${files.map(f => `<div class="drawer-file" role="button" tabindex="0" onclick="openFileDrawer('${escAttr(g.key)}','${escAttr(f.path)}')" onkeydown="if(event.key==='Enter'){this.click()}"><span class="file-thumb a${coverHash(f.name)}" style="width:44px;height:28px">${fileCover(f) ? `<img loading="lazy" alt="" src="${localImgUrl(fileCover(f))}" onerror="this.remove()">` : ''}${f.src && f.src.snap && f.src.snap.dur ? `<span class="work-dur">${Math.floor(f.src.snap.dur / 60)}:${String(Math.round(f.src.snap.dur % 60)).padStart(2, '0')}</span>` : ''}</span><span class="tt" title="${escHtmlAttr(f.path)}">${esc(f.name)}</span><span class="meta">${kindZh(f.kind)} · ${esc(f.sizeText || '')} · ${relDateTxt(f.mtime)}</span></div>`).join('')}${(g.files || []).length > 60 ? `<div class="d-more">其余 ${(g.files || []).length - 60} 个文件在媒体库列表展开查看</div>` : ''}</div>`;
  _drawerReturnFocus = document.activeElement;
  $('libDrawer').classList.add('open');
  $('libDrawerScrim').classList.add('show');
  setTimeout(()=>$('libDrawerClose')?.focus(),60);
  if (sub && sub.kind === 'weread') loadMpGuideState(sub.id);
}

// ===== 全局键：Ctrl/Cmd+K 唤起 + Esc 分层关闭（⌘K > 模态 > 抽屉）=====
document.addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 'k') {
    e.preventDefault();
    if (isCmdkOpen()) closeCmdk(); else openCmdk();
    return;
  }
  if (e.key === 'Escape') {
    if ($('quickPreview') && $('quickPreview').style.display === 'flex') { closeQuickPreview(); return; }   // 0. 空格预览浮层
    if (isCmdkOpen()) { closeCmdk(); return; }                     // 1. ⌘K 面板
    const m = $('modal');
    if (m && m.style.display === 'flex') { closeModal(); return; } // 2. 通用模态
    if (isLibDrawerOpen()) { closeLibDrawer(); return; }           // 3. 媒体库详情抽屉
  }
  // 空格键快速预览（借鉴 Eagle QuickLook，clean-room）：仅档案库页，输入态/面板打开时不抢键
  if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const tag = (e.target.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select'].includes(tag) || e.target.isContentEditable) return;
    // 夜审计⑨：焦点在按钮/链接/组头等交互元素上时空格归其激活行为
    // （旧实现 preventDefault 劫持成 QuickLook，键盘用户无法空格操作）；
    // 文件行/卡片本身保留空格快速预览（Eagle 交互）
    const _qpRow = e.target.closest && e.target.closest('.filerow,.work-card');   // 真实文件行类名 filerow/work-card（旧守卫只认不存在的 .file-row，空格被行点击劫持）
    if (!_qpRow && e.target.closest && e.target.closest('button,a,summary,[role="button"]:not(.file-row):not(.lib-card)')) return;
    // 浮层已开：空格关闭（标题文案真值）；焦点在浮层按钮上时上面的守卫已放行给按钮激活
    if ($('quickPreview') && $('quickPreview').style.display === 'flex') { e.preventDefault(); closeQuickPreview(); return; }
    const page = document.querySelector('.page.on');
    if (!page || page.id !== 'page-lib') return;
    if (isCmdkOpen() || ($('modal') && $('modal').style.display === 'flex') || isLibDrawerOpen()) return;
    const target = libSelSet.size ? [...libSelSet][0] : _lastLibClick;
    if (!target && !libGroup) return;
    e.preventDefault();
    openQuickPreview(target);
  }
  // ←/→ 在预览浮层内循环切换
  if (($('quickPreview') && $('quickPreview').style.display === 'flex')
    && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
    e.preventDefault(); qpNav((e.key === 'ArrowLeft' || e.key === 'ArrowUp') ? -1 : 1);
  }
});
cmdkInput.addEventListener('input', e => renderCmdk(e.target.value));
cmdkInput.addEventListener('keydown', e => {
  if (e.key === 'ArrowDown') { e.preventDefault(); cmdkMove(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); cmdkMove(-1); }
  else if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); cmdkTrigger(); }   // 中文输入法候选确认不误触发（评审必修项）
});
cmdkList.addEventListener('click', e => {
  const it = e.target.closest('.ck-item');
  if (!it) return;
  cmdkSel = +it.dataset.i;
  cmdkTrigger();
});
cmdkOverlay.addEventListener('mousedown', e => { if (e.target === e.currentTarget) closeCmdk(); });

// UI v4 §4：顶栏状态簇（引擎就绪点 · 正在下载 N · 站点冷却 chip 橙）；每秒心跳同步冷却倒计时
function renderTbStatus() {
  const el = $('tbStatus'); if (!el) return;
  let act = [];
  try { act = (typeof items !== 'undefined' && Array.isArray(items)) ? items.filter(t => t.status === 'downloading') : []; } catch (e) {}
  try { if (typeof refreshEngineState === 'function') refreshEngineState(); } catch (e) {}
  const engChip = (typeof _engState === 'undefined' || !_engState)
    ? '<span class="tb-chip"><span class="tb-dot"></span>引擎检测中…</span>'
    : _engState.ready ? '<span class="tb-chip"><span class="tb-dot"></span>引擎就绪</span>'
    : '<span class="tb-chip" role="button" tabindex="0" onclick="_gotoSettingsCard(\'set-engines\')" title="点击去引擎设置" style="cursor:pointer;color:var(--sem-warn)"><span class="tb-dot"></span>引擎缺失：' + esc((_engState.missing || []).join(' / ') || '未知') + '</span>';
  let html = engChip + (act.length ? '<span class="tb-chip">正在下载 ' + act.length + '</span>' : '');
  try {
    const cool = (subsItems || []).map(s => ({ s, u: s._observability && s._observability.cooldownUntil }))
      .filter(x => x.u > Date.now()).sort((a, b) => a.u - b.u)[0];
    if (cool) html += '<span class="tb-cool">' + esc(subKindLabel(cool.s.kind)) + '冷却 <b>' + coolFmt(cool.u - Date.now()) + '</b></span>';
  } catch (e) {}
  // P3 夜审计渲染④：内容不变不重写 innerHTML——旧实现每秒重写触发
  // MutationObserver + 布局，静止状态也 churn。冷却倒计时变化时才写。
  if (el._tbHtml !== html) { el._tbHtml = html; el.innerHTML = html; }
}
setInterval(renderTbStatus, 1000);

// 工具栏挂点：搜索触发框 / 主题切换 / 侧栏折叠 / 抽屉关闭
// UI v4：主题钮/侧栏折叠钮已从顶栏撤除（定稿顶栏只有粘贴框+归档+Ctrl+K+状态簇），挂点判空保留兼容
if ($('themeToggleBtn')) $('themeToggleBtn').addEventListener('click', cycleUiTheme);
if ($('sidebarToggle')) $('sidebarToggle').addEventListener('click', () => {
  // C5：窄窗切浮层（sidebar-open），桌面维持原 collapse 行为
  if (window.innerWidth <= 900) toggleSideSheet();
  else document.getElementById('app').classList.toggle('sidebar-collapsed');
});
// C5：窄窗浮层开关（true=开，false=关，缺省翻转）；遮罩点击关闭也走这里
function toggleSideSheet(force) {
  const app = document.getElementById('app');
  if (force === true) { app.classList.add('sidebar-open'); return; }
  if (force === false) { app.classList.remove('sidebar-open'); return; }
  app.classList.toggle('sidebar-open');
}
// C5：窄窗下点导航项选完即收（浮层不该占着主内容区）
(function () {
  const sb = document.querySelector('.sidebar');
  if (!sb) return;
  sb.addEventListener('click', e => {
    if (e.target.closest('.nav') && window.innerWidth <= 900) toggleSideSheet(false);
  });
})();
if ($('tbCmdk')) $('tbCmdk').addEventListener('click', openCmdk);
$('libDrawerClose').addEventListener('click', closeLibDrawer);
$('libDrawerScrim').addEventListener('click', closeLibDrawer);

// 主题图标随 data-theme 同步（设置页切换 / 跟随系统联动都覆盖）
const CK_SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><line x1="12" y1="2" x2="12" y2="4.5"/><line x1="12" y1="19.5" x2="12" y2="22"/><line x1="2" y1="12" x2="4.5" y2="12"/><line x1="19.5" y1="12" x2="22" y2="12"/><line x1="4.9" y1="4.9" x2="6.7" y2="6.7"/><line x1="17.3" y1="17.3" x2="19.1" y2="19.1"/><line x1="4.9" y1="19.1" x2="6.7" y2="17.3"/><line x1="17.3" y1="6.7" x2="19.1" y2="4.9"/></svg>';
const CK_MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>';
function ckSyncThemeIcon() {
  const el = $('themeToggleIcon');
  if (el) el.innerHTML = document.documentElement.dataset.theme === 'dark' ? CK_MOON : CK_SUN;
}
new MutationObserver(ckSyncThemeIcon).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
ckSyncThemeIcon();


// 窄屏默认折叠侧栏（390px 等小窗不横向溢出；用户可点工具栏按钮展开）
if (window.innerWidth <= 820) document.getElementById('app').classList.add('sidebar-collapsed');

// ===== 媒体库来源分段（原模态层已撤：入口收敛到订阅管理页/任务队列页粘贴框，⌘K 命令跳页聚焦）=====
// 媒体库类型分段（全部 / 视频 / 图文）——来源导航完全交给侧栏，页内不重复
function moveLibSegThumb() {
  const act = document.querySelector('#libKindSeg .libseg-item.active');
  const th = $('libSegThumb');
  if (!act || !th) return;
  th.style.width = act.offsetWidth + 'px';
  th.style.transform = 'translateX(' + (act.offsetLeft - 3) + 'px)';
}
function syncKindSeg() {
  document.querySelectorAll('#libKindSeg [data-kind], #libKindSeg2 [data-kind]').forEach(x => { const on = x.dataset.kind === libKind; x.classList.toggle('on', on); x.classList.toggle('active', on); x.setAttribute('aria-selected', on); x.setAttribute('aria-pressed', on); });
  moveLibSegThumb();
}
$('rvSubFilters').addEventListener('click', e => { const chip = e.target.closest('[data-sub-filter]'); if (!chip) return; subStatusFilter = chip.dataset.subFilter; renderSubsGallery(); });
$('rvSubFilters').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { const chip = e.target.closest('[data-sub-filter]'); if (chip) { e.preventDefault(); subStatusFilter = chip.dataset.subFilter; renderSubsGallery(); } } });
$('libKindSeg2').addEventListener('click', e => { const b = e.target.closest('[data-kind]'); if (!b) return; libKind = b.dataset.kind; syncKindSeg(); renderLibrary(); });
$('libKindSeg').addEventListener('click', e => {
  const b = e.target.closest('[data-kind]');
  if (!b) return;
  libKind = b.dataset.kind;
  // 2026-11-29 反馈修复：组内切类型不再弹出组——旧行为强制 libGroup=null 导致点视频/图文
  // 显示的是全站内容且丢失返回按钮。现在组内继续过滤该订阅的类型；组外（订阅顶层）行为不变
  syncKindSeg();
  try { renderLibrary(); } catch (err) {}
});
// ===== 第三阶段：侧栏设计图化 —— 手动添加入口 + 订阅主页单入口 =====
// 侧栏视图高亮（视图项 data-nav / 媒体库默认项 data-page）——switchPage('lib') 与 libViewGo 共用
function syncLibNav() {
  markSide('lib', libView);   // preview 五工作区侧栏：档案/订阅共用 data-view，由 markSide 归一
}
function libViewGo(v) {
  switchPage('lib');
  libView = v === 'all' ? 'manual' : v === 'manual' ? 'manual' : v === 'only' ? 'only' : 'subs';
  if (libView === 'subs') subStatusFilter = 'all';
  // 修 bug（用户 2026-11-23 反馈）：切视图清顶栏搜索词——残留关键词会把订阅主页/手动视图过滤到只剩 1 个/0 个
  if (libKw) { libKw = ''; const kwBox = $('libKw'); if (kwBox) kwBox.value = ''; }
  libGroup = null;   // 侧栏切视图回顶层，不残留组内视图
  _clearLibFilterState();   // 全部筛选维度+控件同步复位，不残留到新视图
  syncLibNav();
  if (typeof renderSideSubs === 'function') renderSideSubs();
  try { renderP2(); } catch (e) {}   // UI v4：视图切换同步顶栏粘贴框/搜索框
  try { renderLibrary(); } catch (err) {}
  swapAnim($('libList'));   // 主人反馈：订阅↔档案视图切换要有过渡
}
// 侧栏订阅主页单入口后，这里只负责同步计数（详细名称在右侧订阅主页视图出）
function renderSideSubs() {
  const cnt = $('sideSubCnt'); if (cnt) cnt.textContent = (subsItems || []).length;
}

window.addEventListener('resize', moveLibSegThumb);
requestAnimationFrame(() => requestAnimationFrame(moveLibSegThumb));



// ===== V08-02 字幕工作台（逐句播放校对 / 拆分合并 / 搜索替换 / 术语表 / AI 润色 diff / 导出双语）=====
let _swb = null;
function swbTimeLabel(ms) { const s = Math.max(0, Math.floor(Number(ms || 0) / 1000)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }
function swbIsAudio(p) { return /\.(mp3|m4a|wav|flac|aac|ogg)$/i.test(String(p || '')); }
function swbJoinText(a, b) {
  const x = String(a == null ? '' : a), y = String(b == null ? '' : b);
  if (!x) return y; if (!y) return x;
  const cjk = /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/;
  return (cjk.test(x.slice(-1)) || cjk.test(y[0])) ? x + y : x + ' ' + y;
}
function openSubWorkbench(filePath) { return subWorkbench(filePath); }   // 语义别名（抽屉按钮 fn 名为 subWorkbench）
async function subWorkbench(filePath) {
  let r;
  try { r = await window.keepsake.subOpen(filePath); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (!r || !r.ok) { toast('打不开字幕工作台：' + ((r && r.reason) || '未知错误')); return; }
  _swb = { srtPath: r.srtPath, mediaPath: r.mediaPath || '', cues: Array.isArray(r.cues) ? r.cues : [], past: [], future: [], savedAt: r.savedAt || 0, recovered: !!r.recovered, staleDraft: !!r.staleDraft, glossary: r.glossary || [], speakers: r.speakers || null, words: Array.isArray(r.words) ? r.words : null, spkTarget: r.mediaPath || r.srtPath, dirty: false, timer: null, lastPushAt: 0, polish: null, busy: '', caret: null, glossOpen: false, stopAt: null, editSeq: 0 };
  swbRenderShell();
  swbRenderSpks();
  swbRenderList();
  swbRenderGloss();
  if (_swb.recovered) toast('已恢复上次未导出的编辑草稿 ✓');
  else if (_swb.staleDraft) toast('字幕文件在外部被改过，旧草稿已作废（以磁盘字幕为准）', { kind: 'warn' });
}
function swbRenderShell() {
  const w = _swb; const ov = $('subwb'); if (!w || !ov) return;
  const srtName = String(w.srtPath).split(/[\\/]/).pop();
  const mediaHtml = w.mediaPath
    ? (swbIsAudio(w.mediaPath)
      ? `<audio id="swbPlayer" src="${escAttr(localImgUrl(w.mediaPath))}" controls style="width:100%"></audio>`
      : `<video id="swbPlayer" src="${escAttr(localImgUrl(w.mediaPath))}" controls style="width:100%;max-height:52vh;background:#000"></video>`)
    : '<div class="meta">未找到同名字幕对应的音视频文件——仍可纯文本校对与导出。</div>';
  ov.innerHTML = `<div class="swb-card" role="dialog" aria-label="字幕工作台">
    <div class="swb-head"><b>字幕工作台</b><span class="swb-file" title="${escHtmlAttr(w.srtPath)}">${esc(srtName)}</span><span id="swbSaved" class="meta"></span><span class="sp"></span>
      <button type="button" class="ks-btn sm" onclick="swbUndo()" title="撤销（Ctrl+Z）">撤销</button>
      <button type="button" class="ks-btn sm" onclick="swbRedo()" title="重做">重做</button>
      <button type="button" class="ks-btn sm" onclick="swbSaveNow()">保存草稿</button>
      <button type="button" class="ks-btn sm" onclick="swbExport('src')" title="把校对后的原文写回 .srt（首次自动备份 .bak）">保存字幕</button>
      <button type="button" class="ks-btn sm" onclick="swbExport('bilingual')" title="导出原文+译文双语 .zh.srt">导出双语 SRT</button>
      <button type="button" class="ks-btn sm" onclick="swbExport('txt')">导出文字稿</button>
      <button type="button" class="ks-btn sm" onclick="swbOpenReader()" title="在独立阅读页打开（正文阅读 / 时间戳大纲 / 高亮批注 / Side 问答）">阅读</button>
      <button type="button" class="btn-ghost" onclick="swbClose()" aria-label="关闭字幕工作台">✕</button>
    </div>
    <div class="swb-tools">
      <input id="swbQ" class="swb-inp" placeholder="查找…" aria-label="查找">
      <input id="swbR" class="swb-inp" placeholder="替换为…" aria-label="替换为">
      <label class="meta"><input type="checkbox" id="swbRegex"> 正则</label>
      <label class="meta"><input type="checkbox" id="swbCase"> 区分大小写</label>
      <select id="swbScope" class="swb-inp" aria-label="替换范围"><option value="both">原文+译文</option><option value="src">仅原文</option><option value="dst">仅译文</option></select>
      <button type="button" class="ks-btn sm" onclick="swbReplaceAll()">全部替换</button>
      <span class="swb-sep"></span>
      <button type="button" class="ks-btn sm" onclick="swbPolish()" title="AI 逐句润色：先看 diff 再决定接受哪些">AI 润色</button>
      <button type="button" class="ks-btn sm" onclick="swbTranslate()" title="AI 批量翻译还没有译文的句子">AI 翻译待译</button>
      <button type="button" class="ks-btn sm" onclick="swbToggleGloss()">术语表</button>
      <span id="swbBusy" class="meta"></span>
    </div>
    <div id="swbGloss" class="swb-panel" hidden></div>
    <div id="swbPolish" class="swb-panel" hidden></div>
    <div id="swbSpks" class="swb-spks"></div>
    <div class="swb-body">
      <div class="swb-left">${mediaHtml}<div class="meta" style="margin-top:8px">点时间码跳播；每句可单独编辑原文与译文，改动自动存草稿（崩溃/断电不丢）。</div></div>
      <div id="swbList" class="swb-list"></div>
    </div>
  </div>`;
  ov.hidden = false;
  swbBindVideo();
  swbSetSavedTxt();
}
function swbBindVideo() {
  const v = $('swbPlayer'); if (!v) return;
  v.addEventListener('timeupdate', () => {
    if (!_swb) return;
    const t = (v.currentTime || 0) * 1000; let act = -1;
    for (let i = 0; i < _swb.cues.length; i++) { const c = _swb.cues[i]; if (t >= c.start && t < c.end) { act = i; break; } }
    // 到句尾立即自动暂停（timeupdate ≈250ms 一次，作为定时器的第二道闸；后台节流时也能停）
    if (_swb.stopAt && v.currentTime >= _swb.stopAt) swbStopNow();
    const list = $('swbList'); if (!list) return;
    list.querySelectorAll('.swb-cue.on').forEach(n => { if (Number(n.dataset.i) !== act) n.classList.remove('on'); });
    if (act >= 0) { const n = list.querySelector('.swb-cue[data-i="' + act + '"]'); if (n) n.classList.add('on'); }
  });
  v.addEventListener('ended', () => { swbClearStop(); });
  // 用户手动暂停（含空格/控件）＝接管播放，撤销单句自动停；自动停由 _swbStopHit 标记豁免
  v.addEventListener('pause', () => { if (_swb && _swb.stopAt && !_swbStopHit) swbClearStop(); });
  // 用户自己拖动进度条（排除 swbPlay/swbSeek 触发的程序 seek）：撤销自动停，按普通播放继续
  v.addEventListener('seeking', () => { if (!_swbSelfSeek && _swb && _swb.stopAt) swbClearStop(); });
}
let _swbStopTimer = null;
let _swbStopHit = false;
let _swbSelfSeek = false;
function swbStopNow() {
  const cur = _swb; const v = $('swbPlayer');
  if (cur) cur.stopAt = null;
  if (_swbStopTimer) { clearInterval(_swbStopTimer); _swbStopTimer = null; }
  if (!v) return;
  _swbStopHit = true;
  try { v.pause(); } catch (e) {}
  _swbStopHit = false;
}
function swbClearStop() {
  if (_swb) _swb.stopAt = null;
  if (_swbStopTimer) { clearInterval(_swbStopTimer); _swbStopTimer = null; }
}
function swbArmStop() {
  if (_swbStopTimer) { clearInterval(_swbStopTimer); _swbStopTimer = null; }
  const w = _swb; if (!w || !w.stopAt) return;
  _swbStopTimer = setInterval(() => {
    const cur = _swb; const v = $('swbPlayer');
    if (!cur || !cur.stopAt || !v) { swbClearStop(); return; }
    // 注意：不能按 v.paused 判断「用户暂停」——play() 是异步的，刚点▶时 paused 仍可能是 true
    if ((Number(v.currentTime) || 0) >= cur.stopAt - 0.01) swbStopNow();
  }, 30);
}
// ===== V08-03b 说话人标注（speakers.cues 为时间锚点段：按重叠最大对齐当前字幕；改名/标注立即落盘 .speakers.json）=====
// 与主进程 diarize.spkSort 同口径：SPK<n> 按数字比较，''（未标注）最小，未知编号最后
function swbSpkRank(id) { const s = String(id == null ? '' : id); if (!s) return -1; const m = /^SPK(\d+)$/.exec(s); return m ? Number(m[1]) : 100000; }
function swbSpkLess(a, b) { const ra = swbSpkRank(a), rb = swbSpkRank(b); return ra < rb || (ra === rb && String(a) < String(b)); }
function swbSpkOf(cue) {
  const w = _swb; const sp = w && w.speakers;
  if (!sp || !Array.isArray(sp.cues) || !sp.cues.length || !cue) return '';
  const s = Number(cue.start) || 0, e = Math.max(s, Number(cue.end) || 0);
  const sum = new Map();
  for (const t of sp.cues) { const ov = Math.min(e, t.end) - Math.max(s, t.start); if (ov > 0) sum.set(t.spk, (sum.get(t.spk) || 0) + ov); }
  if (sum.size) { let best = null, bo = -1; for (const [id, ov] of sum) { if (best === null || ov > bo || (ov === bo && swbSpkLess(id, best))) { best = id; bo = ov; } } return String(best || ''); }
  let best = null, bd = Infinity; const mid = (s + e) / 2;
  for (const t of sp.cues) { const tm = (t.start + t.end) / 2; const d = t.end <= s ? (s - t.end) : (t.start >= e ? (t.start - e) : Math.abs(tm - mid)); if (best === null || d < bd || (d === bd && swbSpkLess(t.spk, best))) { bd = d; best = t.spk; } }
  return String(best || '');
}
function swbSpkOptions(cur) {
  const sp = _swb && _swb.speakers;
  const spks = (sp && Array.isArray(sp.spks)) ? sp.spks : [];
  const names = (sp && sp.names) || {};
  return `<option value=""${cur ? '' : ' selected'}>—</option>` + spks.map(id => `<option value="${escAttr(id)}"${id === cur ? ' selected' : ''}>${esc(names[id] || id)}</option>`).join('') + '<option value="__new__">＋ 新说话人</option>';
}
function swbRenderSpks() {
  const w = _swb; const box = $('swbSpks'); if (!w || !box) return;
  const sp = w.speakers;
  const diarBtn = '<button type="button" class="ks-btn sm" onclick="swbDiarize()" title="用本机 FunASR（需已装 funasr）自动分离说话人，结果存到同目录 .speakers.json；首次运行需下载约 2.2GB 模型">自动分离说话人</button>';
  if (!sp || !Array.isArray(sp.spks) || !sp.spks.length) {
    box.innerHTML = '<span class="meta">说话人：未分离 / 未标注（可在每句旁手工指定，或点右侧自动分离）</span> ' + diarBtn;
    return;
  }
  box.innerHTML = '<span class="meta">说话人（改名直接保存到 .speakers.json）：</span>' + sp.spks.map(id =>
    `<span class="swb-spk"><input class="swb-spk-inp" data-spk="${escAttr(id)}" value="${escAttr((sp.names && sp.names[id]) || '')}" aria-label="说话人 ${escAttr(id)} 名称" onchange="swbRenameSpk(this.dataset.spk, this.value)"></span>`
  ).join('') + ' ' + diarBtn;
}
async function swbRenameSpk(id, name) {
  const w = _swb; if (!w || !w.speakers) return;
  let r; try { r = await window.keepsake.subSpeakersRename(w.spkTarget, id, name); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_swb !== w) return;
  if (!r || !r.ok) { toast('说话人改名失败：' + ((r && r.reason) || '未知错误')); swbRenderSpks(); swbRenderList(); return; }
  w.speakers = r.speakers; swbRenderSpks(); swbRenderList();
  toast('已改名为「' + ((r.speakers.names && r.speakers.names[id]) || id) + '」');
}
async function swbSetCueSpk(i, spk) {
  const w = _swb; if (!w || !w.cues[i]) return;
  const cue = { start: w.cues[i].start, end: w.cues[i].end };
  let r; try { r = await window.keepsake.subSpeakersSetCue(w.spkTarget, cue, spk); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_swb !== w) return;
  if (!r || !r.ok) { toast('标注说话人失败：' + ((r && r.reason) || '未知错误')); swbRenderSpks(); swbRenderList(); return; }
  w.speakers = r.speakers; swbRenderSpks(); swbRenderList();
}
async function swbDiarize() {
  const w = _swb; if (!w) return;
  if (w.busy) { toast('正在处理：' + w.busy); return; }
  // 重新分离会按新聚类覆盖现有分段：已有说话人数据先确认（改名按 SPK 编号保留）
  if (w.speakers && Array.isArray(w.speakers.cues) && w.speakers.cues.length) {
    let ok = true; try { ok = typeof window.confirm === 'function' ? window.confirm('重新分离会覆盖当前的说话人分段与手工标注（已改的名字按编号保留）。继续？') : true; } catch (e) {}
    if (!ok) return;
  }
  w.busy = '说话人分离中…'; swbSetBusy();
  let r; try { r = await window.keepsake.subDiarize(w.spkTarget); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_swb !== w) return;
  w.busy = ''; swbSetBusy();
  if (!r || !r.ok) { toast('说话人分离未完成：' + ((r && r.reason) || '未知错误'), { kind: 'warn' }); return; }
  w.speakers = r.speakers; swbRenderSpks(); swbRenderList();
  toast('说话人分离完成：' + ((r.speakers && r.speakers.spks) || []).length + ' 位说话人，可改名或手工调整');
}
// ===== V08-03b 词级时间戳（<媒体名>.words.json）：每句下方词块；点击跳播 / 双击设句首 / Shift+点击设句尾 =====
function swbWordsOfCue(c) {
  const w = _swb; if (!w || !Array.isArray(w.words) || !w.words.length || !c) return [];
  const out = [];
  for (let k = 0; k < w.words.length; k++) {
    const wd = w.words[k];
    if (wd.start < c.end && wd.end > c.start) out.push(k);
  }
  return out;
}
function swbWordSeek(i, k) {
  const w = _swb; const v = $('swbPlayer'); const wd = w && w.words && w.words[k];
  if (!wd || !v) return;
  swbClearStop();
  try { _swbSelfSeek = true; v.currentTime = Math.max(0, (Number(wd.start) || 0) / 1000); } catch (e) {} finally { setTimeout(() => { _swbSelfSeek = false; }, 120); }
}
function swbWordEdge(i, k, edge) {
  const w = _swb; const wd = w && w.words && w.words[k]; const c = w && w.cues[i];
  if (!wd || !c) return;
  if (edge === 'end') {
    const ne = Math.max(0, Number(wd.end) || 0);
    if (ne <= c.start) { toast('这个词在本句开头之前，不能设为本句结尾', { kind: 'warn' }); return; }
    if (ne === c.end) return;
    c.end = ne;
  } else {
    const ns = Math.max(0, Number(wd.start) || 0);
    if (ns >= c.end) { toast('这个词在本句结尾之后，不能设为本句开头', { kind: 'warn' }); return; }
    if (ns === c.start) return;
    c.start = ns;
  }
  swbPushHistory(true); w.editSeq++; w.caret = null; swbTouch(); swbRenderList();
}
function swbWordClick(i, k, ev) {
  const e = ev || window.event || {};
  if (e.shiftKey) { swbWordEdge(i, k, 'end'); return; }
  if (Number(e.detail) >= 2) { swbWordEdge(i, k, 'start'); return; }
  swbWordSeek(i, k);
}
function swbRenderList() {
  const w = _swb; const box = $('swbList'); if (!w || !box) return;
  if (!w.cues.length) { box.innerHTML = '<div class="meta">没有可编辑的字幕句。</div>'; return; }
  box.innerHTML = w.cues.map((c, i) => {
    const wds = swbWordsOfCue(c);
    const wordRow = wds.length ? `<div class="swb-words">${wds.map(k => `<button type="button" class="swb-word" data-k="${k}" onclick="swbWordClick(${i},${k},event)" title="点击跳到该词 · 双击设为本句开头 · Shift+点击设为本句结尾">${esc(w.words[k].word)}</button>`).join('')}</div>` : '';
    return `<div class="swb-cue" data-i="${i}">
    <button type="button" class="swb-time" onclick="swbSeek(${i})" title="跳到这句">${i + 1} · ${swbTimeLabel(c.start)}</button>
    <select class="swb-spk-sel" aria-label="第${i + 1}句说话人" title="这一句是谁说的" onchange="swbSetCueSpk(${i}, this.value)">${swbSpkOptions(swbSpkOf(c))}</select>
    <textarea class="swb-ta" rows="1" spellcheck="false" aria-label="第${i + 1}句原文" oninput="swbEdit(${i},'src',this.value)" onfocus="swbCaret(${i},this)" onkeyup="swbCaret(${i},this)" onclick="swbCaret(${i},this)">${esc(c.src)}</textarea>
    <textarea class="swb-ta swb-dst" rows="1" spellcheck="false" placeholder="译文（可留空）" aria-label="第${i + 1}句译文" oninput="swbEdit(${i},'dst',this.value)">${esc(c.dst || '')}</textarea>
    <span class="swb-ops"><button type="button" class="btn-mini" onclick="swbPlay(${i})" title="试听本句（播到句尾自动停）">▶</button><button type="button" class="btn-mini" onclick="swbSplit(${i})" title="在原文光标处拆分（未定位光标则取中间）">拆分</button><button type="button" class="btn-mini" onclick="swbMerge(${i})" title="与下一句合并">合并</button></span>
    ${wordRow}
  </div>`;
  }).join('');
}
function swbSeek(i) { const w = _swb; const v = $('swbPlayer'); if (!w || !w.cues[i] || !v) return; swbClearStop(); try { _swbSelfSeek = true; v.currentTime = Math.max(0, (Number(w.cues[i].start) || 0) / 1000); } catch (e) {} finally { setTimeout(() => { _swbSelfSeek = false; }, 120); } }
function swbPlay(i) {
  const w = _swb; const v = $('swbPlayer'); if (!w || !w.cues[i] || !v) return;
  const c = w.cues[i];
  const start = Math.max(0, (Number(c.start) || 0) / 1000);
  const end = Math.max(0, (Number(c.end) || 0) / 1000);
  if (_swbStopTimer) { clearInterval(_swbStopTimer); _swbStopTimer = null; }
  w.stopAt = end > start ? end : null;   // 播到句尾（end）自动暂停
  try { _swbSelfSeek = true; v.currentTime = start; } catch (e) {} finally { setTimeout(() => { _swbSelfSeek = false; }, 120); }
  swbArmStop();
  try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
}
function swbSetSavedTxt(txt) {
  const el = $('swbSaved'); if (!el || !_swb) return;
  el.textContent = txt || (_swb.dirty ? '有未保存改动…' : (_swb.savedAt ? '草稿已保存 ' + new Date(_swb.savedAt).toLocaleTimeString() : '尚未修改'));
}
function swbPushHistory(force) {
  const w = _swb; if (!w) return;
  const now = Date.now();
  if (!force && now - w.lastPushAt < 600 && w.past.length) { w.lastPushAt = now; return; }
  w.past.push(JSON.stringify(w.cues)); if (w.past.length > 80) w.past.shift();
  w.future = []; w.lastPushAt = force ? 0 : now;   // 结构操作切断打字合并：紧接着的输入必须另起一步撤销
}
function swbTouch() { const w = _swb; if (!w) return; w.dirty = true; swbSetSavedTxt('保存中…'); swbScheduleSave(); }
function swbScheduleSave() { const w = _swb; if (!w) return; clearTimeout(w.timer); w.timer = setTimeout(() => { swbSaveNow(); }, 800); }
async function swbSaveNow() {
  const w = _swb; if (!w) return { ok: false, reason: '未打开字幕工作台' };
  clearTimeout(w.timer); w.timer = null;
  let r; try { r = await window.keepsake.subSaveDraft(w.srtPath, w.cues); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (!_swb || _swb !== w) return r;   // 保存期间窗口已被关闭
  if (r && r.ok) { w.savedAt = r.savedAt; w.dirty = false; swbSetSavedTxt(); }
  else { swbSetSavedTxt('草稿保存失败：' + ((r && r.reason) || '未知错误')); toast('草稿保存失败：' + ((r && r.reason) || '未知错误'), { kind: 'err' }); }
  return r;
}
function swbEdit(i, field, val) { const w = _swb; if (!w || !w.cues[i]) return; swbPushHistory(); w.cues[i] = { ...w.cues[i], [field]: val }; w.editSeq++; swbTouch(); }
function swbCaret(i, el) { if (!_swb) return; _swb.caret = { i, pos: el.selectionStart == null ? 0 : el.selectionStart }; }
function swbUndo() {
  const w = _swb; if (!w || !w.past.length) { toast('没有可撤销的改动'); return; }
  w.future.push(JSON.stringify(w.cues)); w.cues = JSON.parse(w.past.pop()); w.lastPushAt = 0; w.caret = null; w.editSeq++; swbRenderList(); swbTouch();
}
function swbRedo() {
  const w = _swb; if (!w || !w.future.length) { toast('没有可重做的改动'); return; }
  w.past.push(JSON.stringify(w.cues)); w.cues = JSON.parse(w.future.pop()); w.lastPushAt = 0; w.caret = null; w.editSeq++; swbRenderList(); swbTouch();
}
function swbSplit(i) {
  const w = _swb; if (!w || !w.cues[i]) return;
  const c = w.cues[i]; const src = String(c.src || '');
  const pos = (w.caret && w.caret.i === i && w.caret.pos > 0 && w.caret.pos < src.length) ? w.caret.pos : Math.floor(src.length / 2);
  if (pos <= 0 || pos >= src.length) { toast('这一句太短，无法再拆'); return; }
  const ls = src.slice(0, pos).trim(), rs = src.slice(pos).trim();
  if (!ls || !rs) { toast('拆分位置落在空白处，换一个字之间再试'); return; }
  const start = Number(c.start) || 0, end = Number(c.end) || 0;
  const mid = start + Math.round((end - start) * pos / src.length);
  if (mid - start < 200 || end - mid < 200) { toast('这一句太短，无法再拆（每段至少 200 毫秒）'); return; }
  swbPushHistory(true);
  const dst = String(c.dst || ''); let ld = '', rd = '';
  if (dst) { const dp = Math.round(dst.length * pos / src.length); ld = dst.slice(0, dp).trim(); rd = dst.slice(dp).trim(); }
  const next = w.cues.slice(); next.splice(i, 1, { start, end: mid, src: ls, dst: ld }, { start: mid, end, src: rs, dst: rd });
  w.cues = next; w.caret = null; w.editSeq++; swbRenderList(); swbTouch();
}
function swbMerge(i) {
  const w = _swb; if (!w || !w.cues[i] || !w.cues[i + 1]) { toast('最后一句没有可合并的下一句'); return; }
  swbPushHistory(true);
  const a = w.cues[i], b = w.cues[i + 1];
  const merged = { start: a.start, end: Math.max(a.end, b.end), src: swbJoinText(a.src, b.src), dst: swbJoinText(a.dst, b.dst) };
  const next = w.cues.slice(); next.splice(i, 2, merged);
  w.cues = next; w.caret = null; w.editSeq++; swbRenderList(); swbTouch();
}
function swbReplaceAll() {
  const w = _swb; if (!w) return;
  const q = ($('swbQ') && $('swbQ').value) || '';
  if (!q) { toast('先在「查找」框里填要替换的内容'); return; }
  const rep = ($('swbR') && $('swbR').value) || '';
  const useRe = !!($('swbRegex') && $('swbRegex').checked);
  const cs = !!($('swbCase') && $('swbCase').checked);
  const scope = ($('swbScope') && $('swbScope').value) || 'both';
  let re;
  try { re = new RegExp(useRe ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g' + (cs ? '' : 'i')); }
  catch (e) { toast('正则表达式无效：' + ((e && e.message) || e)); return; }
  let count = 0;
  const doRep = s => String(s == null ? '' : s).replace(re, (...args) => {
    count++;
    if (!useRe) return rep;
    const m = args[0]; const tail = typeof args[args.length - 1] === 'object' ? 3 : 2; const groups = args.slice(1, args.length - tail);
    return rep.replace(/\$(\$|&|\d{1,2})/g, (all, g) => g === '$' ? '$' : g === '&' ? m : (groups[Number(g) - 1] != null ? groups[Number(g) - 1] : all));
  });
  const next = w.cues.map(c => ({ ...c, src: scope === 'dst' ? c.src : doRep(c.src), dst: scope === 'src' ? c.dst : doRep(c.dst) }));
  if (!count) { toast('没有找到「' + q + '」'); return; }
  swbPushHistory(true); w.cues = next; w.caret = null; w.editSeq++; swbRenderList(); swbTouch(); toast('已替换 ' + count + ' 处');
}
function swbToggleGloss() {
  const w = _swb; if (!w) return;
  w.glossOpen = !w.glossOpen; const p = $('swbGloss');
  if (p) { p.hidden = !w.glossOpen; if (w.glossOpen) swbRenderGloss(); }
}
function swbRenderGloss() {
  const w = _swb; const p = $('swbGloss'); if (!w || !p) return;
  const txt = (w.glossary || []).map(t => t.from + '=' + t.to).join('\n');
  p.innerHTML = `<div class="meta" style="margin-bottom:6px">术语表（每行一条：原词=替换词；应用时按长词优先、英文不分大小写，不做连锁替换）</div>
    <textarea id="swbGlossTa" class="swb-gloss-ta" rows="4" spellcheck="false" placeholder="例如：&#10;NLP=自然语言处理&#10;AI=人工智能">${esc(txt)}</textarea>
    <div style="margin-top:6px;display:flex;gap:8px;align-items:center"><button type="button" class="ks-btn sm" onclick="swbSaveGlossary(false)">保存术语表</button><button type="button" class="ks-btn sm" onclick="swbSaveGlossary(true)">保存并应用到全部</button><span class="meta">应用到原文与译文</span></div>`;
}
function swbParseGloss() {
  const ta = $('swbGlossTa'); const out = [];
  for (const line of String((ta && ta.value) || '').split(/\r?\n/)) {
    const s = line.trim(); if (!s) continue;
    const k = s.search(/[=＝]/); if (k <= 0) continue;
    const from = s.slice(0, k).trim(), to = s.slice(k + 1).trim();
    if (from && from.length <= 50 && to.length <= 50 && !out.some(t => t.from.toLowerCase() === from.toLowerCase())) out.push({ from, to });
  }
  return out.slice(0, 200);
}
async function swbSaveGlossary(apply) {
  const w = _swb; if (!w) return;
  const terms = swbParseGloss();
  let r; try { r = await window.keepsake.subGlossarySet(terms); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_swb !== w) return;
  if (!r || !r.ok) { toast('术语表保存失败：' + ((r && r.reason) || '未知错误')); return; }
  w.glossary = r.terms || terms;
  if (!apply) { toast('术语表已保存（' + w.glossary.length + ' 条）'); return; }
  swbApplyGlossary(w.glossary);
}
function swbApplyGlossary(terms) {
  const w = _swb; if (!w) return;
  const list = (terms || w.glossary || []).filter(t => t && t.from);
  if (!list.length) { toast('术语表为空'); return; }
  const sorted = list.slice().sort((a, b) => b.from.length - a.from.length);
  const map = new Map(sorted.map(t => [t.from.toLowerCase(), t.to]));
  const re = new RegExp(sorted.map(t => t.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  let count = 0;
  const doRep = s => String(s == null ? '' : s).replace(re, m => { count++; return map.has(m.toLowerCase()) ? map.get(m.toLowerCase()) : m; });
  const next = w.cues.map(c => ({ ...c, src: doRep(c.src), dst: doRep(c.dst) }));
  if (!count) { toast('没有命中任何术语'); return; }
  swbPushHistory(true); w.cues = next; w.caret = null; w.editSeq++; swbRenderList(); swbTouch(); toast('术语表已应用：替换 ' + count + ' 处');
}
function swbSetBusy() { const el = $('swbBusy'); if (el && _swb) el.textContent = _swb.busy || ''; }
async function swbPolish() {
  const w = _swb; if (!w) return;
  if (w.busy) { toast('正在处理：' + w.busy); return; }
  if (!w.cues.length) return;
  w.busy = 'AI 润色中…'; swbSetBusy();
  const seq0 = w.editSeq; const snap = w.cues.map(c => String(c.src == null ? '' : c.src));
  let r; try { r = await window.keepsake.subAiPolish(w.cues, w.cues.map((_, i) => i), w.glossary || []); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_swb !== w) return;   // 等待期间工作台已关闭/重开：结果作废，绝不写进新会话
  w.busy = ''; swbSetBusy();
  if (!r || !r.ok) { toast('AI 润色失败：' + ((r && r.reason) || '未知错误')); return; }
  if (w.editSeq !== seq0) { toast('字幕在 AI 润色期间被改动过，本次建议已作废，请重新点「AI 润色」', { kind: 'warn' }); return; }
  const kept = (r.items || []).filter(it => w.cues[it.id] && String(w.cues[it.id].src == null ? '' : w.cues[it.id].src) === it.before && it.before === snap[it.id]);
  if (!kept.length && (r.items || []).length) { toast('字幕在 AI 润色期间被改动过，本次建议已作废，请重新点「AI 润色」', { kind: 'warn' }); return; }
  w.polish = { items: kept, failed: r.failed || 0, chosen: {} };
  (w.polish.items || []).forEach(it => { w.polish.chosen[it.id] = true; });
  swbRenderPolish();
  if (w.polish.failed) toast('AI 润色完成，但有 ' + w.polish.failed + ' 句未返回（可重试）', { kind: 'warn' });
}
function swbDiffHtml(diff) {
  return (diff || []).map(x => x.op === 'add' ? `<ins class="swb-add">${esc(x.text)}</ins>` : x.op === 'del' ? `<del class="swb-del">${esc(x.text)}</del>` : `<span>${esc(x.text)}</span>`).join('');
}
function swbRenderPolish() {
  const w = _swb; const p = $('swbPolish'); if (!w || !p) return;
  if (!w.polish) { p.hidden = true; p.innerHTML = ''; return; }
  const items = w.polish.items || [];
  p.hidden = false;
  p.innerHTML = `<div class="meta" style="margin-bottom:6px">AI 润色建议 ${items.length} 条${w.polish.failed ? '（' + w.polish.failed + ' 句未返回）' : ''} · 红色删除、绿色新增；勾选后接受才会写入</div>
    <div class="swb-polish-list">${items.map(it => `<label class="swb-polish-row"><input type="checkbox" ${w.polish.chosen[it.id] ? 'checked' : ''} onchange="swbPolishChk(${it.id}, this.checked)"><span class="swb-polish-txt"><b>#${it.id + 1}</b> ${swbDiffHtml(it.diff)}</span></label>`).join('')}</div>
    <div style="margin-top:8px;display:flex;gap:8px"><button type="button" class="ks-btn sm" onclick="swbAcceptPolish()">接受勾选</button><button type="button" class="ks-btn sm" onclick="swbClosePolish()">全部放弃</button></div>`;
}
function swbPolishChk(id, on) { if (_swb && _swb.polish) _swb.polish.chosen[id] = !!on; }
function swbAcceptPolish() {
  const w = _swb; if (!w || !w.polish) return;
  const items = (w.polish.items || []).filter(it => w.polish.chosen[it.id]);
  if (!items.length) { toast('没有勾选任何建议'); return; }
  swbPushHistory(true);
  const next = w.cues.map(c => ({ ...c }));
  let applied = 0;
  for (const it of items) { if (next[it.id] && String(next[it.id].src == null ? '' : next[it.id].src) === it.before) { next[it.id] = { ...next[it.id], src: it.after }; applied++; } }
  if (!applied) { w.polish = null; swbRenderPolish(); toast('建议已过期（句子被改过），请重新润色', { kind: 'warn' }); return; }
  w.cues = next; w.caret = null; w.editSeq++; w.polish = null; swbRenderPolish(); swbRenderList(); swbTouch();
  toast('已采用 ' + applied + ' 条润色建议' + (applied < items.length ? '（' + (items.length - applied) + ' 条已过期跳过）' : ''));
}
function swbClosePolish() { if (_swb) { _swb.polish = null; swbRenderPolish(); } }
async function swbTranslate() {
  const w = _swb; if (!w) return;
  if (w.busy) { toast('正在处理：' + w.busy); return; }
  const need = w.cues.filter(c => !String(c.dst || '').trim()).length;
  if (!need) { toast('所有句子都有译文了'); return; }
  w.busy = 'AI 翻译 ' + need + ' 句…'; swbSetBusy();
  const snap = w.cues.map(c => ({ src: String(c.src == null ? '' : c.src), dst: String(c.dst == null ? '' : c.dst) }));
  let r; try { r = await window.keepsake.subAiTranslate(w.cues); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_swb !== w) return;
  w.busy = ''; swbSetBusy();
  if (!r || !r.ok) { toast('AI 翻译失败：' + ((r && r.reason) || '未知错误')); return; }
  // 只把译文合并回「请求时那一句：原文没变、译文仍为空」的位置——等待期间的编辑/拆分/撤销不被覆盖
  const got = Array.isArray(r.cues) ? r.cues : [];
  let applied = 0, gotAny = 0;
  const next = w.cues.map((c, i) => {
    const g = got[i]; const s = snap[i];
    if (g && String(g.dst || '').trim()) gotAny++;
    if (g && s && String(g.dst || '').trim() && String(c.src == null ? '' : c.src) === s.src && !String(c.dst || '').trim() && !s.dst) { applied++; return { ...c, dst: String(g.dst) }; }
    return c;
  });
  if (!applied) { toast('AI 翻译完成，但字幕在等待期间被改过，译文没有写入，请重新点一次', { kind: 'warn' }); return; }
  swbPushHistory(true); w.cues = next; w.caret = null; w.editSeq++; swbRenderList(); swbTouch();
  toast('AI 翻译完成：' + applied + ' 句' + (r.failed ? '（' + r.failed + ' 句未返回，可再点一次补译）' : '') + (gotAny > applied ? '（' + (gotAny - applied) + ' 句因等待期间改动已跳过）' : ''));
}
async function swbExport(mode) {
  const w = _swb; if (!w) return;
  let r; try { r = await window.keepsake.subExport(w.srtPath, w.cues, mode); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (!r || !r.ok) { toast('导出失败：' + ((r && r.reason) || '未知错误')); return; }
  w.dirty = false; w.savedAt = 0; clearTimeout(w.timer); w.timer = null; swbSetSavedTxt('已导出');
}
async function swbClose() {
  const w = _swb; if (!w) return;
  clearTimeout(w.timer); w.timer = null;
  const ov = $('subwb'); const v = $('swbPlayer');
  swbClearStop();
  if (v) { try { v.pause(); } catch (e) {} }
  let pending = null;
  if (w.dirty) { try { pending = await swbSaveNow(); } catch (e) { pending = { ok: false }; } }
  _swb = null;
  if (ov) { ov.hidden = true; ov.innerHTML = ''; }
  if (pending && pending.ok === false) toast('草稿保存失败，请重试', { kind: 'err' });
}

// ===== V08-05 阅读器（独立文章阅读页：正文 / 时间戳大纲 / 高亮批注 / Side 问答 / 截图 / 导出；数据存 <base>.notes.json）=====
let _rd = null;   // 当前打开的文档：{ srtPath, mediaPath, title, cues, notes, tab, busy, hlQ, hlColor, hlDraft, draftQ, paras }
let _rdList = { loaded: false, loading: false, pending: false, items: [], q: '', err: '', capped: false };
let _rdListTimer = null;
function rdrFmt(ms) {
  const s = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const p = n => String(n).padStart(2, '0');
  return h > 0 ? h + ':' + p(m) + ':' + p(ss) : p(m) + ':' + p(ss);
}
function rdrNotes() {
  const w = _rd; if (!w) return null;
  if (!w.notes || typeof w.notes !== 'object') w.notes = { v: 1, at: 0, outline: null, highlights: [], qa: [] };
  if (!Array.isArray(w.notes.highlights)) w.notes.highlights = [];
  if (!Array.isArray(w.notes.qa)) w.notes.qa = [];
  return w.notes;
}
function rdrIsAudio(p) { return /\.(mp3|m4a|wav|flac|aac|ogg|opus)$/i.test(String(p || '')); }
// 正文段落：按句间停顿 ≥1.5s / 累计偏长切段（文章阅读观感；时间码锚到段首句）
function rdrBuildParas(cues) {
  const out = []; let cur = null;
  const SENT_END = /[。！？!?；;.…]["'”’）)】」』]*$/;
  for (let i = 0; i < (cues || []).length; i++) {
    const c = cues[i] || {};
    const s = String(c.src == null ? '' : c.src).trim();
    const st = Math.max(0, Number(c.start) || 0), ed = Math.max(st, Number(c.end) || 0);
    if (!cur) { cur = { from: i, to: i, startMs: st, endMs: ed, text: s, chars: s.length }; continue; }
    const gap = st - cur.endMs;
    if (gap >= 1500 || cur.chars >= 170 || (SENT_END.test(cur.text) && cur.chars >= 70)) {
      out.push(cur); cur = { from: i, to: i, startMs: st, endMs: ed, text: s, chars: s.length };
    } else {
      const sp = (/[A-Za-z0-9.,!?;:]$/.test(cur.text) && /^[A-Za-z0-9]/.test(s)) ? ' ' : '';
      cur.to = i; cur.endMs = Math.max(cur.endMs, ed); cur.text += sp + s; cur.chars += s.length + sp.length;
    }
  }
  if (cur) out.push(cur);
  return out;
}
async function rdrOpenDoc(filePath) {
  let r; try { r = await window.keepsake.readerOpen(filePath); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (!r || !r.ok) { toast('打开阅读页失败：' + ((r && r.reason) || '未知错误'), { kind: 'warn' }); return r; }
  _rd = { srtPath: r.srtPath, mediaPath: r.mediaPath || '', title: r.title || '', cues: Array.isArray(r.cues) ? r.cues : [], notes: r.notes || null, tab: 'body', busy: '', hlQ: '', hlColor: 'yellow', hlDraft: null, draftQ: '', paras: null, kind: r.kind === 'article' ? 'article' : 'subtitle', article: r.article || null };
  _rd.paras = _rd.kind === 'article' ? ((_rd.article && _rd.article.blocks) || []) : rdrBuildParas(_rd.cues);
  switchPage('reader');
  return r;
}
function openReaderFor(filePath) { return rdrOpenDoc(filePath); }   // 档案抽屉按钮入口
async function swbOpenReader() {
  const w = _swb; if (!w) return;
  const p = w.srtPath;
  try { if (w.dirty) await swbSaveNow(); } catch (e) {}
  await swbClose();
  await rdrOpenDoc(p);
}
function rdrBackToList() {
  const v = $('rdrPlayer'); if (v) { try { v.pause(); } catch (e) {} }
  _rd = null; _rdList.loaded = false;
  renderReaderPage();
}
function rdrSetBusy() { const el = $('rdrBusy'); if (el && _rd) el.textContent = _rd.busy || ''; }
function rdrSetTab(which) {
  const w = _rd; if (!w) return;
  if (w.kind === 'article' && which === 'outline') which = 'body';
  w.tab = ['body', 'outline', 'hl', 'qa'].includes(which) ? which : 'body';
  const el = $('page-reader');
  if (el) el.querySelectorAll('.rdr-tabs .ks-btn').forEach(b => { const on = b.dataset.tab === w.tab; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
  rdrRenderTab();
}
function rdrToggle(which) {
  if (!_rd) return;
  rdrSetTab(which);   // 标签页语义：重复点同一标签保持不动
}
function renderReaderPage() {
  const el = $('page-reader'); if (!el) return;
  if (!_rd) { renderReaderList(el); return; }
  const w = _rd;
  let durMs = 0;
  for (const c of w.cues) { const e = Number(c && c.end) || 0; if (e > durMs) durMs = e; }
  const isArt = w.kind === 'article';
  const player = isArt ? '' : (w.mediaPath
    ? (rdrIsAudio(w.mediaPath)
      ? `<audio id="rdrPlayer" class="rdr-player-a" src="${escAttr(localImgUrl(w.mediaPath))}" controls></audio>`
      : `<video id="rdrPlayer" class="rdr-player-v" src="${escAttr(localImgUrl(w.mediaPath))}" controls></video>`)
    : '<div class="meta">未找到对应的音视频文件——仍可阅读正文与笔记。</div>');
  const tabs = isArt ? [['body', '正文'], ['hl', '高亮批注'], ['qa', 'Side 问答']] : [['body', '正文'], ['outline', '时间戳大纲'], ['hl', '高亮批注'], ['qa', 'Side 问答']];
  const stat = isArt
    ? '存档文章 · ' + (w.paras ? w.paras.length : 0) + ' 段'
    : w.cues.length + ' 句 · 约 ' + Math.max(1, Math.round(durMs / 60000)) + ' 分钟';
  el.innerHTML = `<div class="rdr-page">
    <div class="rdr-top">
      <button type="button" class="ks-btn sm" onclick="rdrBackToList()" title="返回全部文档">← 全部文档</button>
      <h2 class="rdr-doc-title">${esc(w.title || '')}</h2>
      <span class="meta">${stat}</span>
      <span class="sp"></span>
      <span id="rdrBusy" class="meta">${esc(w.busy || '')}</span>
    </div>
    ${player ? '<div class="rdr-player">' + player + '</div>' : ''}
    <div class="rdr-tabs" role="tablist" aria-label="阅读视图">
      ${tabs.map(t => `<button type="button" class="ks-btn sm${w.tab === t[0] ? ' on' : ''}" data-tab="${escAttr(t[0])}" id="rdrTab-${escAttr(t[0])}" aria-pressed="${w.tab === t[0]}" onclick="rdrSetTab('${escAttr(t[0])}')">${t[1]}</button>`).join('')}
    </div>
    <div id="rdrBody" class="rdr-panel"></div>
  </div>`;
  const v = $('rdrPlayer');
  if (v) v.addEventListener('timeupdate', () => { if (_rd !== w) return; rdrMarkCueAt((v.currentTime || 0) * 1000); });
  rdrRenderTab();
}
function rdrRenderTab() {
  const w = _rd; const box = $('rdrBody'); if (!w || !box) return;
  if (w.tab === 'outline') rdrRenderOutline();
  else if (w.tab === 'hl') rdrRenderHl();
  else if (w.tab === 'qa') rdrRenderQa();
  else rdrRenderBody();
}
// ---- 正文（字幕文章视图 / 存档文章 Markdown 视图）----
function rdrRenderBody() {
  const w = _rd; const box = $('rdrBody'); if (!w || !box) return;
  if (w.kind === 'article') { rdrRenderArticleBody(); return; }
  const paras = Array.isArray(w.paras) ? w.paras : (w.paras = rdrBuildParas(w.cues));
  if (!paras.length) { box.innerHTML = '<div class="meta" style="padding:8px 0">这个条目没有可阅读的字幕文本。</div>'; return; }
  box.innerHTML = '<div class="rdr-article">' + paras.map((p, i) =>
    '<p class="rdr-p" data-i="' + i + '">'
    + '<button type="button" class="rdr-ptime" onclick="rdrSeekMs(' + (Number(p.startMs) || 0) + ')" title="从这一段开始播">' + rdrFmt(p.startMs) + '</button>'
    + '<span class="rdr-ptext">' + esc(p.text) + '</span>'
    + '<button type="button" class="btn-mini rdr-phl" onclick="rdrHlPara(' + i + ')" title="把这一段带入高亮批注">高亮</button></p>'
  ).join('') + '</div>';
}
// 存档文章正文：标题/元信息/段落/本地图片；图片路径在 IPC 层已做白名单（仅文章目录内位图）
function rdrRenderArticleBody() {
  const w = _rd; const box = $('rdrBody'); if (!w || !box) return;
  const art = w.article || {}, blocks = Array.isArray(w.paras) ? w.paras : [];
  const info = art.info || {};
  const infoLine = [info.author, info.publishTime].filter(Boolean).join(' · ');
  const head = '<div class="rdr-art-head"><h1>' + esc(w.title || '') + '</h1>'
    + (infoLine ? '<div class="meta">' + esc(infoLine) + '</div>' : '')
    + (info.url ? '<div class="meta">原文：' + esc(info.url) + '</div>' : '') + '</div>';
  if (!blocks.length) { box.innerHTML = head + '<div class="meta" style="padding:8px 0">这篇文章没有可阅读的正文。</div>'; return; }
  const tag = { h1: 'h2', h2: 'h3', h3: 'h4', quote: 'blockquote', list: 'p', p: 'p' };
  box.innerHTML = head + '<div class="rdr-article rdr-art-body">' + blocks.map((b, i) => {
    const cls = 'rdr-p rdr-art-b-' + escAttr(b.kind || 'p');
    const op = '<button type="button" class="btn-mini rdr-phl" onclick="rdrHlPara(' + i + ')" title="把这一段带入高亮批注">高亮</button>';
    if (b.kind === 'img') {
      return '<div class="' + cls + '" data-i="' + i + '"><img class="rdr-art-img" src="' + escAttr(localImgUrl(b.src)) + '" alt="' + escAttr(b.text || '') + '">' + op + '</div>';
    }
    const t = tag[b.kind] || 'p';
    return '<' + t + ' class="' + cls + '" data-i="' + i + '"><span class="rdr-ptext">' + esc(b.text || '') + '</span>' + op + '</' + t + '>';
  }).join('') + '</div>';
}
function rdrHighlightPara(i) {
  const w = _rd; if (!w || w.kind !== 'article') return;
  const n = boxQueryPara(i);
  if (n) { try { n.scrollIntoView({ block: 'center' }); } catch (e) {} n.classList.add('rdr-hl-flash'); setTimeout(() => n.classList.remove('rdr-hl-flash'), 1600); }
}
function boxQueryPara(i) {
  const box = $('rdrBody');
  return box ? box.querySelector('.rdr-p[data-i="' + i + '"]') : null;
}
function rdrHlPara(i) {
  const w = _rd; if (!w || !w.paras || !w.paras[i]) return;
  const p = w.paras[i];
  if (w.kind === 'article') {
    w.hlDraft = { para: i, startMs: 0, endMs: 0, text: p.kind === 'img' ? (p.text || '图片') : (p.text || ''), note: '' };
  } else {
    w.hlDraft = { startMs: p.startMs, endMs: p.endMs, text: p.text, note: '' };
  }
  w.hlColor = w.hlColor || 'yellow';
  rdrSetTab('hl');
}
function rdrMarkCueAt(t) {
  const w = _rd; const box = $('rdrBody'); if (!w || !box || w.tab !== 'body') return;
  const paras = w.paras || [];
  let idx = -1;
  for (let i = 0; i < paras.length; i++) { if (t >= paras[i].startMs && t <= paras[i].endMs) { idx = i; break; } }
  if (idx < 0) { for (let i = 0; i < paras.length; i++) { if (paras[i].startMs >= t) { idx = i; break; } } if (idx < 0 && paras.length) idx = paras.length - 1; }
  box.querySelectorAll('.rdr-p.on').forEach(n => { if (Number(n.dataset.i) !== idx) n.classList.remove('on'); });
  if (idx >= 0) { const n = box.querySelector('.rdr-p[data-i="' + idx + '"]'); if (n) { n.classList.add('on'); try { n.scrollIntoView({ block: 'nearest' }); } catch (e) {} } }
}
function rdrSeekMs(ms) {
  const w = _rd; if (!w) return;
  const t = Math.max(0, Number(ms) || 0);
  const v = $('rdrPlayer') || $('swbPlayer');
  if (v) {
    try { if (typeof swbClearStop === 'function') swbClearStop(); } catch (e) {}
    try { _swbSelfSeek = true; v.currentTime = t / 1000; } catch (e) {} finally { setTimeout(() => { _swbSelfSeek = false; }, 120); }
    try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
  }
  rdrMarkCueAt(t);
}
// ---- 时间戳大纲 ----
function rdrRenderOutline() {
  const w = _rd; const box = $('rdrBody'); if (!w || !box) return;
  const n = rdrNotes(); const o = n.outline;
  const segs = (o && Array.isArray(o.segments)) ? o.segments : [];
  const aiTxt = o && o.ai ? 'AI 标题/摘要' : '规则式标题/摘要';
  const head = '<div class="rdr-head"><button type="button" class="ks-btn sm" onclick="rdrGenOutline()" title="按停顿与句末标点把字幕切段（30 分钟素材约 12 段）；设置页可开「AI 写大纲标题摘要」">' + (segs.length ? '重新生成大纲' : '生成时间戳大纲') + '</button><span class="meta">' + (segs.length ? segs.length + ' 段 · ' + aiTxt + ' · 点击时间码跳播；可在段首截图存档' : '根据字幕自动分段，每段带标题与摘要，可截图存档') + '</span></div>';
  if (!segs.length) { box.innerHTML = head + '<div class="meta" style="padding:8px 0">还没有大纲——点「生成时间戳大纲」。</div>'; return; }
  box.innerHTML = head + '<div class="rdr-list">' + segs.map((s, i) => {
    const st = Number(s.startMs) || 0;
    const shot = s.shot ? '<img class="rdr-shot" src="' + escAttr(localImgUrl(s.shot)) + '" alt="第 ' + (i + 1) + ' 段画面" title="' + escHtmlAttr(s.shot) + '" onclick="rdrSeekMs(' + st + ')">' : '';
    return '<div class="rdr-seg" data-i="' + i + '">'
      + '<button type="button" class="rdr-time" onclick="rdrSeekMs(' + st + ')" title="跳到这一段并播放">' + (i + 1) + ' · ' + rdrFmt(s.startMs) + ' – ' + rdrFmt(s.endMs) + '</button>'
      + '<div class="rdr-seg-main"><div class="rdr-seg-title">' + esc(s.title || ('第 ' + (i + 1) + ' 段')) + '</div>' + (s.summary ? '<div class="rdr-seg-sum">' + esc(s.summary) + '</div>' : '') + '</div>'
      + '<button type="button" class="btn-mini" onclick="rdrShot(' + i + ')" title="截取这一段开头的画面">截图</button>' + shot + '</div>';
  }).join('') + '</div>';
}
async function rdrGenOutline() {
  const w = _rd; if (!w) return;
  if (w.busy) { toast('正在处理：' + w.busy); return; }
  w.busy = '生成大纲中…'; rdrSetBusy();
  let r; try { r = await window.keepsake.readerGenOutline(w.srtPath, w.cues); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_rd !== w) return;
  w.busy = ''; rdrSetBusy();
  if (!r || !r.ok) { toast('生成大纲失败：' + ((r && r.reason) || '未知错误'), { kind: 'warn' }); return; }
  w.notes = r.notes || w.notes; rdrNotes();
  rdrSetTab('outline');
  if (r.aiNote) toast(r.aiNote, { kind: 'warn' });
  else toast('已生成时间戳大纲：' + r.count + ' 段' + (r.ai ? '（AI 标题与摘要）' : ''));
}
// ---- 高亮批注 ----
function rdrHlSync() {
  const w = _rd; if (!w || w.tab !== 'hl') return;
  const taT = $('rdrHlText'), taN = $('rdrHlNote');
  if (!taT && !taN) return;
  const d = w.hlDraft || { startMs: 0, endMs: 0, text: '', note: '' };
  w.hlDraft = { ...d, text: taT ? taT.value : (d.text || ''), note: taN ? taN.value : (d.note || '') };
}
function rdrRenderHl() {
  const w = _rd; const box = $('rdrBody'); if (!w || !box) return;
  const d = w.hlDraft || {};
  const colors = [['yellow', '黄'], ['green', '绿'], ['blue', '蓝'], ['pink', '粉']];
  let opts = '';
  for (const pr of colors) opts += '<option value="' + pr[0] + '"' + ((w.hlColor || 'yellow') === pr[0] ? ' selected' : '') + '>' + pr[1] + '色</option>';
  box.innerHTML = '<div class="rdr-head">'
    + '<input id="rdrHlQ" class="swb-inp" placeholder="搜索高亮/批注…" aria-label="搜索高亮" value="' + escAttr(w.hlQ || '') + '" oninput="rdrHlSearch(this.value)">'
    + '<button type="button" class="ks-btn sm" onclick="rdrExportHl()" title="导出同名 .highlights.md；保存高亮时也会自动同步到媒体库全文搜索">导出高亮 Markdown</button>'
    + '<span id="rdrHlCount" class="meta"></span></div>'
    + '<div class="rdr-hl-form">'
    + '<div class="rdr-hl-row"><span class="rdr-hl-range">' + (w.kind === 'article'
      ? (d.para != null ? '第 ' + (Number(d.para) + 1) + ' 段' : '未指定段落')
      : (rdrFmt(d.startMs || 0) + ' – ' + rdrFmt(d.endMs || 0))) + '</span>'
    + '<select id="rdrHlColor" class="swb-inp" aria-label="高亮颜色" onchange="rdrHlSetColor(this.value)">' + opts + '</select>'
    + '<span class="meta">' + (w.kind === 'article' ? '在「正文」段落点「高亮」可带入该段文字' : '在「正文」段落点「高亮」可带入该段文字与时间') + '</span></div>'
    + '<textarea id="rdrHlText" class="rdr-hl-ta" rows="2" placeholder="高亮文本（可留空只写批注）" aria-label="高亮文本" oninput="rdrHlOnInput()">' + esc(d.text || '') + '</textarea>'
    + '<textarea id="rdrHlNote" class="rdr-hl-ta" rows="2" placeholder="批注（可选）" aria-label="批注" oninput="rdrHlOnInput()">' + esc(d.note || '') + '</textarea>'
    + '<div class="rdr-hl-row"><button type="button" class="ks-btn sm" id="rdrHlSaveBtn" onclick="rdrHlSave()">' + (d.id ? '更新高亮' : '保存高亮') + '</button>' + (d.id ? '<button type="button" class="ks-btn sm" onclick="rdrHlEditCancel()">取消编辑</button>' : '') + '</div></div>'
    + '<div id="rdrHlList" class="rdr-list"></div>';
  rdrRenderHlList();
}
function rdrRenderHlList() {
  const w = _rd; const box = $('rdrHlList'); if (!w || !box) return;
  const all = rdrNotes().highlights || [];
  const kw = String(w.hlQ || '').trim().toLowerCase();
  const list = kw ? all.filter(h => String(h.text || '').toLowerCase().includes(kw) || String(h.note || '').toLowerCase().includes(kw)) : all;
  const cnt = $('rdrHlCount'); if (cnt) cnt.textContent = list.length + ' / ' + all.length + ' 条';
  if (!list.length) { box.innerHTML = '<div class="meta" style="padding:8px 0">' + (all.length ? '没有匹配的高亮' : '还没有高亮——在「正文」段落点「高亮」，或在上面填写后点「保存高亮」。') + '</div>'; return; }
  let html = '';
  for (const h of list) {
    const id = escAttr(h.id);
    const isArt = w.kind === 'article';
    const loc = isArt
      ? (h.para != null ? '<button type="button" class="rdr-time" onclick="rdrHighlightPara(' + (Number(h.para) || 0) + ')" title="跳到正文这一段">第 ' + (Number(h.para) + 1) + ' 段</button>' : '<span class="rdr-hl-range">▸</span>')
      : '<button type="button" class="rdr-time" onclick="rdrSeekMs(' + (Number(h.startMs) || 0) + ')" title="跳到这一处">' + rdrFmt(h.startMs) + ' – ' + rdrFmt(h.endMs) + '</button>';
    html += '<div class="rdr-hl" data-id="' + id + '">'
      + '<span class="rdr-hl-dot rdr-c-' + escAttr(h.color || 'yellow') + '" aria-hidden="true"></span>'
      + loc
      + '<div class="rdr-seg-main"><div class="rdr-hl-text">' + esc(h.text || '') + '</div>' + (h.note ? '<div class="rdr-hl-note">批注：' + esc(h.note) + '</div>' : '') + '</div>'
      + '<span class="rdr-hl-ops"><button type="button" class="btn-mini" onclick="rdrHlEdit(\'' + id + '\')">编辑</button><button type="button" class="btn-mini" onclick="rdrHlDel(\'' + id + '\')">删除</button></span></div>';
  }
  box.innerHTML = html;
}
function rdrHlSearch(v) { const w = _rd; if (!w) return; w.hlQ = String(v == null ? '' : v); rdrRenderHlList(); }
function rdrHlOnInput() {
  const w = _rd; if (!w) return;
  const d = w.hlDraft || { startMs: 0, endMs: 0, text: '', note: '' };
  const taT = $('rdrHlText'), taN = $('rdrHlNote');
  w.hlDraft = { ...d, text: taT ? taT.value : (d.text || ''), note: taN ? taN.value : (d.note || '') };
}
function rdrHlSetColor(v) { const w = _rd; if (!w) return; w.hlColor = ['yellow', 'green', 'blue', 'pink'].includes(v) ? v : 'yellow'; }
function rdrHlCue(i) {
  const w = _rd; if (!w || !w.cues[i]) return;
  const c = w.cues[i];
  w.hlDraft = { startMs: Number(c.start) || 0, endMs: Number(c.end) || 0, text: String(c.src || ''), note: '' };
  w.hlColor = w.hlColor || 'yellow';
  rdrSetTab('hl');
}
function rdrHlEdit(id) {
  const w = _rd; if (!w) return;
  const h = (rdrNotes().highlights || []).find(x => x.id === id); if (!h) { toast('高亮不存在（可能已被删除）'); return; }
  w.hlDraft = { id: h.id, startMs: h.startMs, endMs: h.endMs, text: h.text || '', note: h.note || '' };
  if (h.para != null) w.hlDraft.para = h.para;
  w.hlColor = h.color || 'yellow';
  rdrSetTab('hl');
}
function rdrHlEditCancel() { const w = _rd; if (!w) return; w.hlDraft = null; rdrSetTab('hl'); }
async function rdrHlSave() {
  const w = _rd; if (!w) return;
  rdrHlSync();
  const d = w.hlDraft || {};
  const text = String(d.text == null ? '' : d.text), note = String(d.note == null ? '' : d.note);
  if (!text.trim() && !note.trim()) { toast('高亮文本与批注不能都为空', { kind: 'warn' }); return; }
  const hl = { startMs: Number(d.startMs) || 0, endMs: Number(d.endMs) || 0, text, note, color: w.hlColor || 'yellow' };
  if (d.para != null) hl.para = Number(d.para);
  const isEdit = !!d.id;
  if (isEdit) hl.id = d.id;
  let r; try { r = await window.keepsake.readerHlSave(w.srtPath, hl); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_rd !== w) return;
  if (!r || !r.ok) { toast('保存高亮失败：' + ((r && r.reason) || '未知错误'), { kind: 'warn' }); return; }
  w.notes = r.notes || w.notes; w.hlDraft = null; rdrSetTab('hl');
  toast(isEdit ? '高亮已更新' : ('已添加高亮' + (String(note).trim() ? '与批注' : '')));
}
async function rdrHlDel(id) {
  const w = _rd; if (!w) return;
  rdrHlSync();
  let r; try { r = await window.keepsake.readerHlDel(w.srtPath, id); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_rd !== w) return;
  if (!r || !r.ok) { toast('删除高亮失败：' + ((r && r.reason) || '未知错误'), { kind: 'warn' }); return; }
  w.notes = r.notes || w.notes; if (w.hlDraft && w.hlDraft.id === id) w.hlDraft = null; rdrSetTab('hl');
  toast('已删除高亮');
}
async function rdrExportHl() {
  const w = _rd; if (!w) return;
  let r; try { r = await window.keepsake.readerExportHl(w.srtPath); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_rd !== w) return;
  if (!r || !r.ok) { toast('导出高亮失败：' + ((r && r.reason) || '未知错误'), { kind: 'warn' }); return; }
  toast('已导出 ' + r.count + ' 条高亮与批注 ✓ ' + String(r.path).split(/[\\/]/).pop());
}
// ---- Side 问答 ----
function rdrAnswerHtml(txt, isArticle) {
  const s = String(txt == null ? '' : txt);
  if (isArticle) return esc(s).replace(/\r?\n/g, '<br>');
  const re = /\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]/g;
  let out = '', last = 0, m;
  while ((m = re.exec(s))) {
    out += esc(s.slice(last, m.index)).replace(/\r?\n/g, '<br>');
    let ms = -1;
    if (m[3] != null) { if (Number(m[2]) < 60) ms = ((Number(m[1]) * 3600) + (Number(m[2]) * 60) + Number(m[3])) * 1000; }
    else if (Number(m[2]) < 60) ms = ((Number(m[1]) * 60) + Number(m[2])) * 1000;
    out += ms >= 0 ? '<button type="button" class="rdr-cite" onclick="rdrSeekMs(' + ms + ')" title="跳到 ' + escAttr(m[0].slice(1, -1)) + '">' + esc(m[0]) + '</button>' : esc(m[0]);
    last = m.index + m[0].length;
  }
  out += esc(s.slice(last)).replace(/\r?\n/g, '<br>');
  return out;
}
function rdrRenderQa() {
  const w = _rd; const box = $('rdrBody'); if (!w || !box) return;
  const qa = (rdrNotes().qa || []).slice().reverse();
  let listHtml = '';
  const isArt = w.kind === 'article';
  for (const it of qa) listHtml += '<div class="rdr-qa"><div class="rdr-qa-q">问：' + esc(it.q) + '</div><div class="rdr-qa-a">' + rdrAnswerHtml(it.a, isArt) + '</div></div>';
  box.innerHTML = '<div class="rdr-head"><input id="rdrAskQ" class="swb-inp rdr-ask-inp" placeholder="' + (isArt ? '问这篇文章：例如「讲了哪几个重点？」' : '问这段视频：例如「讲了哪几个重点？」') + '" aria-label="Side 问答问题"><button type="button" class="ks-btn sm" id="rdrAskBtn" onclick="rdrAsk()"' + (w.busy ? ' disabled' : '') + '>提问</button><span class="meta">' + (isArt ? '基于文章正文回答 · 问答随笔记保存' : '回答里的 [mm:ss] 可点击跳播 · 问答随笔记保存') + '</span></div>'
    + '<div class="rdr-list">' + (listHtml || '<div class="meta" style="padding:8px 0">还没有问答。Side 问答需要先在设置页配置 AI 接口。</div>') + '</div>';
  const inp = $('rdrAskQ'); if (inp && w.draftQ) inp.value = w.draftQ;
}
async function rdrAsk() {
  const w = _rd; if (!w) return;
  if (w.busy) { toast('正在处理：' + w.busy); return; }
  const qEl = $('rdrAskQ'); const q = String((qEl && qEl.value) || '').trim();
  if (!q) { toast('先输入问题', { kind: 'warn' }); return; }
  w.draftQ = q;
  w.busy = 'AI 回答中…'; rdrSetBusy(); rdrRenderQa();
  let r; try { r = await window.keepsake.readerAsk(w.srtPath, q, w.cues, rdrNotes().outline); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_rd !== w) return;
  w.busy = ''; rdrSetBusy();
  if (!r || !r.ok) { rdrRenderQa(); toast('Side 问答失败：' + ((r && r.reason) || '未知错误'), { kind: 'warn' }); return; }
  w.notes = r.notes || w.notes; w.draftQ = '';
  rdrNotes(); rdrRenderQa();
  const nc = Array.isArray(r.citations) ? r.citations.length : 0;
  toast('已回答' + (nc ? '（' + nc + ' 处时间引用可点击跳播）' : ''));
}
// ---- 截图（按大纲段首抽帧到 <base>.shots/，路径回写 notes.outline）----
async function rdrShot(i) {
  const w = _rd; if (!w) return;
  const n = rdrNotes(); const seg = n.outline && Array.isArray(n.outline.segments) ? n.outline.segments[i] : null;
  if (!seg) return;
  if (w.busy) { toast('正在处理：' + w.busy); return; }
  w.busy = '截图保存中…'; rdrSetBusy();
  let r; try { r = await window.keepsake.readerShot(w.srtPath, seg.startMs); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  if (_rd !== w) return;
  w.busy = ''; rdrSetBusy();
  if (!r || !r.ok) { toast('截图失败：' + ((r && r.reason) || '未知错误'), { kind: 'warn' }); return; }
  seg.shot = r.path;
  let sv; try { sv = await window.keepsake.readerSaveNotes(w.srtPath, rdrNotes()); } catch (e) { sv = { ok: false, reason: String(e && e.message || e) }; }
  if (_rd !== w) return;
  if (sv && sv.ok && sv.notes) w.notes = sv.notes;
  if (w.tab === 'outline') rdrRenderTab();
  toast('截图已保存 ✓ ' + String(r.path).split(/[\\/]/).pop());
}
// ---- 文档列表（独立阅读页首页）----
function rdrListPaint() {
  const box = $('rdrList'); if (!box) return;
  const st = _rdList;
  if (st.loading && !st.loaded) { box.innerHTML = '<div class="meta" style="padding:8px 0">正在读取文档列表…</div>'; return; }
  if (st.err) { box.innerHTML = '<div class="meta" style="padding:8px 0">读取失败：' + esc(st.err) + '</div>'; return; }
  const items = st.items || [];
  if (!items.length) { box.innerHTML = '<div class="meta" style="padding:8px 0">' + (st.q ? '没有匹配「' + esc(st.q) + '」的文档' : '还没有可阅读的文档——先转写/添加字幕后回到这里。') + '</div>'; return; }
  box.innerHTML = items.map(it => {
    const meta = [it.kind === 'article' ? '存档文章' : (it.mediaPath ? '有音视频' : '纯文本'), it.segCount ? '大纲 ' + it.segCount + ' 段' : '', it.hlCount ? '高亮 ' + it.hlCount + ' 条' : '', it.at ? new Date(it.at).toLocaleString('zh-CN', { hour12: false }) : ''].filter(Boolean).join(' · ');
    return '<button type="button" class="rdr-doc-item" onclick="rdrOpenDoc(\'' + escAttr(it.srtPath) + '\')"><span class="rdr-doc-name">' + esc(it.title || '') + '</span><span class="meta">' + esc(meta) + '</span></button>';
  }).join('');
  const cnt = $('rdrListCnt'); if (cnt) cnt.textContent = items.length + ' 篇' + (st.capped ? '（列表已截断）' : '');
}
function renderReaderList(el) {
  const st = _rdList;
  el.innerHTML = `<div class="rdr-page">
    <div class="rdr-head"><b class="rdr-doc-title">阅读</b><input id="rdrListQ" class="swb-inp" placeholder="搜索文档标题…" aria-label="搜索文档" value="${escAttr(st.q || '')}" oninput="rdrListSearch(this.value)"><button type="button" class="ks-btn sm" onclick="rdrListLoad(true)">刷新</button><span id="rdrListCnt" class="meta"></span></div>
    <div class="meta" style="margin-bottom:8px">下载目录里的字幕/转写文稿、存档文章与阅读笔记（.notes.json），统一在此阅读。也可以从「字幕工作台」顶部点「阅读」或档案条目抽屉点「阅读」打开。</div>
    <div class="rdr-list" id="rdrList"></div>
  </div>`;
  rdrListPaint();
  if (!st.loaded && !st.loading) rdrListLoad(false);
}
async function rdrListLoad(force) {
  if (_rdList.loading) { _rdList.pending = true; return; }
  if (_rdList.loaded && !force) return;
  _rdList.loading = true; _rdList.err = '';
  if (force) rdrListPaint();
  let r; try { r = await window.keepsake.readerList(_rdList.q || ''); } catch (e) { r = { ok: false, reason: String(e && e.message || e) }; }
  _rdList.loading = false;
  if (r && r.ok) { _rdList.items = Array.isArray(r.items) ? r.items : []; _rdList.loaded = true; _rdList.capped = !!r.capped; _rdList.err = ''; }
  else { _rdList.err = (r && r.reason) || '读取失败'; _rdList.items = []; _rdList.loaded = true; }
  if (!_rd && $('page-reader')) rdrListPaint();
  if (_rdList.pending) { _rdList.pending = false; rdrListLoad(true); }
}
function rdrListSearch(v) {
  _rdList.q = String(v == null ? '' : v);
  clearTimeout(_rdListTimer);
  _rdListTimer = setTimeout(() => { _rdList.loaded = false; rdrListLoad(true); }, 200);
}

// ===== V08-04 感知去重（pHash 重复组；默认只提示，不删除/移动任何文件）=====
let _dup = { active: [], decided: [], loaded: false, status: null, at: 0, err: '', busy: false, poll: 0 };
const DUP_LEVEL_LABEL = { exact: '完全相同', high: '高度相似', medium: '中度相似', low: '轻度相似' };
function dupLevelTag(level) {
  const lb = DUP_LEVEL_LABEL[level] || level || '';
  const cls = level === 'exact' ? 'err' : level === 'high' ? 'warn' : level === 'medium' ? 'ok' : 'neutral';
  return '<span class="tag ' + cls + '">' + esc(lb) + '</span>';
}
function dupSizeTxt(n) { try { return fmtBytes(Number(n) || 0); } catch (e) { return String(n || 0); } }
function libDupGo() {
  switchPage('lib');
  libView = 'dup';
  libGroup = null;
  if (libKw) { libKw = ''; const kb = $('libKw'); if (kb) kb.value = ''; }
  try { syncLibNav(); } catch (e) {}
  try { renderP2(); } catch (e) {}
  try { renderLibrary(); } catch (e) {}
  dupPollList();
}
async function dupPollList() {
  let r = null;
  try { r = await window.keepsake.dedupList(); } catch (e) { r = { ok: false, reason: String((e && e.message) || e) }; }
  if (r && r.ok) {
    _dup.active = r.active || []; _dup.decided = r.decided || []; _dup.at = r.at || 0; _dup.err = '';
    if (r.status) _dup.status = r.status;
    _dup.loaded = true;
  } else if (r) _dup.err = r.reason || '读取重复列表失败';
  if (libView === 'dup') renderDupView();
  const st = _dup.status;
  clearTimeout(_dup.poll);
  if (st && st.running) _dup.poll = setTimeout(() => { if (libView === 'dup') dupPollList(); }, 900);
}
async function dupScan(force) {
  if (_dup.busy) return;
  _dup.busy = true;
  let r = null;
  try { r = await window.keepsake.dedupScan({ force: !!force }); } catch (e) { r = { ok: false, reason: String((e && e.message) || e) }; }
  _dup.busy = false;
  if (!r || !r.ok) { toast('扫描启动失败：' + ((r && r.reason) || '未知错误')); return; }
  _dup.status = Object.assign({}, _dup.status || {}, { running: true, phase: 'collect', done: 0, total: 0, totalFiles: 0, reused: 0, startedAt: Date.now() });
  if (libView === 'dup') renderDupView();
  clearTimeout(_dup.poll); _dup.poll = setTimeout(() => { if (libView === 'dup') dupPollList(); }, 500);
}
async function dupScanCancel() {
  try { const r = await window.keepsake.dedupScan({ cancel: true }); if (r && r.ok) toast(r.canceling ? '正在取消…' : '当前没有扫描任务'); } catch (e) {}
}
async function dupAct(groupId, action, primary) {
  if (action === 'merge' && !primary) { toast('合并需要指定主项文件'); return; }
  let r = null;
  try { r = await window.keepsake.dedupAct(groupId, action, primary || ''); } catch (e) { r = { ok: false, reason: String((e && e.message) || e) }; }
  if (!r || !r.ok) { toast('操作失败：' + ((r && r.reason) || '未知错误')); return; }
  toast(action === 'keep' ? '已标记为全部保留（不删除任何文件）'
    : action === 'ignore' ? '已忽略该组（不删除任何文件）'
      : action === 'merge' ? '已记录合并决定（仅标记主项，不删除任何文件）' : '已撤销决定');
  await dupPollList();
}
function renderDupView() {
  const el = $('libList'); if (!el) return;
  const t = $('libTitle'), s2 = $('libSub');
  const lh = document.querySelector('.lib-head'); if (lh) lh.style.display = '';
  const bk = $('libBackBtn'); if (bk) bk.style.display = 'none';
  if (t) t.textContent = '重复内容';
  if (s2) s2.textContent = '感知去重（pHash）· 只提示不自动删除文件';
  for (const id of ['rvSubTools', 'rvLibFilters', 'libBulkBar', 'libTagBar', 'subKpi']) { const n = $(id); if (n) n.style.display = 'none'; }
  const st = _dup.status || {};
  const running = !!st.running;
  const done = Number(st.done) || 0, total = Number(st.total) || 0;
  const pct = total ? Math.min(100, Math.round(done * 100 / total)) : 0;
  const phaseTxt = running
    ? (st.phase === 'group' ? '正在比对画面指纹…' : st.phase === 'collect' ? '正在清点媒体库…' : '正在抽取画面指纹…')
    : (st.phase === 'error' ? '扫描失败：' + esc(st.error || '') : st.phase === 'canceled' ? '上次扫描已取消' : st.finishedAt ? '上次扫描完成' : '尚未扫描');
  const prog = running
    ? '<div class="dup-prog"><div class="dup-prog__bar"><span style="width:' + pct + '%"></span></div><span class="meta">'
      + (st.phase === 'collect' ? '清点文件…' : ('已处理 ' + done + ' / ' + total + (st.reused ? ' · 复用缓存 ' + st.reused : '')))
      + '</span><button type="button" class="ks-btn sm" onclick="dupScanCancel()">取消</button></div>'
    : '';
  const head = '<div class="card dup-head">'
    + '<div class="dup-head__row"><div><div class="dup-head__title">重复与近似重复</div><div class="meta">按画面指纹（pHash）比对：完全相同 = 字节一致；高度相似 ≤6 位差异；中度 ≤12；轻度 ≤18。视频取 25 帧拼图比对。只提示，绝不自动删除或移动任何文件。</div></div><span class="sp"></span>'
    + '<button type="button" class="rv-btn rv-btn--primary" onclick="dupScan(false)"' + (running ? ' disabled' : '') + '>开始扫描</button>'
    + '<button type="button" class="ks-btn sm" onclick="dupScan(true)"' + (running ? ' disabled' : '') + ' title="忽略缓存，重新抽取全部指纹">强制重算</button></div>'
    + '<div class="dup-head__stat"><span class="meta">' + phaseTxt + (st.totalFiles ? ' · 库内媒体 ' + st.totalFiles + ' 件' : '') + '</span>'
    + (st.finishedAt && !running ? '<span class="meta">· ' + esc(new Date(st.finishedAt).toLocaleString('zh-CN', { hour12: false })) + '</span>' : '')
    + '<span class="sp"></span><span class="meta">待处置 ' + _dup.active.length + ' 组 · 已处置 ' + _dup.decided.length + ' 组</span></div>'
    + prog + '</div>';
  if (!_dup.loaded) {
    el.innerHTML = head + '<div class="empty">正在读取重复内容列表…</div>';
    return;
  }
  if (_dup.err) {
    el.innerHTML = head + '<div class="banner-strip warn"><span class="tag warn">读取失败</span><span>' + esc(_dup.err) + '</span><button type="button" class="ks-btn sm" onclick="dupPollList()">重试</button></div>';
    return;
  }
  if (!_dup.active.length && !_dup.decided.length) {
    el.innerHTML = head + '<div class="rv-state"><div class="rv-state__title">还没有发现重复内容</div><div class="rv-state__desc">点「开始扫描」按画面指纹比对本地视频与图片；首次会为每个文件抽指纹，之后增量复用缓存。扫描只读，不会修改或删除任何文件。</div><div class="rv-state__actions"><button class="rv-btn rv-btn--primary" onclick="dupScan(false)">开始扫描</button></div></div>';
    return;
  }
  const itemHtml = (g, it, isPrimary) => {
    const ev = it.evidence || it.path;
    const isVid = g.kind === 'video';
    const base = String(it.path).split(/[\\/]/).pop() || it.path;
    const thumb = '<img loading="lazy" alt="' + (isVid ? '证据帧拼图' : '图片缩略图') + '" src="' + localImgUrl(ev) + '" onerror="this.remove()">';
    return '<div class="dup-item"><span class="dup-thumb">' + thumb + (isVid ? '<span class="work-dur">25 帧</span>' : '') + '</span>'
      + '<div class="dup-item__main"><div class="dup-item__name" title="' + escHtmlAttr(it.path) + '">' + esc(base) + (isPrimary ? ' <span class="meta dup-primary">当前主项</span>' : '') + '</div>'
      + '<div class="meta dup-item__path" title="' + escHtmlAttr(it.path) + '">' + esc(it.path) + '</div>'
      + '<div class="meta">' + dupSizeTxt(it.size) + ' · 指纹 ' + esc(it.phash || '') + '</div></div>'
      + '<span class="dup-item__act"><button type="button" class="ks-btn sm" onclick="openPath(\'' + escAttr(it.path) + '\')">文件夹</button>'
      + (g.decision ? '' : '<button type="button" class="ks-btn sm" onclick="dupAct(\'' + escAttr(g.id) + '\',\'merge\',\'' + escAttr(it.path) + '\')" title="记录保留这一项为主项；不删除其他文件">以此为主项合并</button>')
      + '</span></div>';
  };
  const groupHtml = g => {
    const gid = escAttr(g.id);
    const d = g.decision;
    const primary = d && d.action === 'merge' ? d.primary : '';
    const headHtml = '<div class="dup-group__head">' + dupLevelTag(g.level)
      + '<b>' + (g.kind === 'video' ? '视频' : '图片') + '</b>'
      + '<span class="meta">' + g.count + ' 件 · 共 ' + dupSizeTxt(g.totalSize) + (g.minDist ? ' · 最小差异 ' + g.minDist + ' 位' : '') + '</span>'
      + (d ? '<span class="tag neutral">' + ({ keep: '已标记保留', merge: '已记录合并', ignore: '已忽略' }[d.action] || esc(d.action)) + '</span>' : '')
      + '<span class="sp"></span>'
      + (d
        ? '<button type="button" class="ks-btn sm" onclick="dupAct(\'' + gid + '\',\'reset\')">撤销决定</button>'
        : '<button type="button" class="ks-btn sm" onclick="dupAct(\'' + gid + '\',\'keep\')" title="都保留；仅关闭该组提示">全部保留</button>'
          + '<button type="button" class="ks-btn sm" onclick="dupAct(\'' + gid + '\',\'ignore\')" title="忽略该组（不再提示）">忽略</button>')
      + '</div>';
    const items = (g.items || []).map(it => itemHtml(g, it, primary === it.path)).join('');
    return '<div class="dup-group" data-id="' + gid + '">' + headHtml + '<div class="dup-items">' + items + '</div></div>';
  };
  let body = (_dup.status && _dup.status.truncated)
    ? '<div class="banner-strip warn" style="margin-bottom:10px"><span class="tag warn">组数过多</span><span>重复组超过 2000 组，只展示前 2000 组；先处置已列出的组再扫描。</span></div>'
    : '';
  if (_dup.active.length) body += '<div class="dup-section-title meta">待处置 ' + _dup.active.length + ' 组</div>' + _dup.active.map(groupHtml).join('');
  else body += '<div class="card"><div class="trow"><span class="tag ok">已全部处置</span><span class="tt">当前没有待处置的重复组；已处置的在下方可撤销。</span></div></div>';
  if (_dup.decided.length) body += '<div class="dup-section-title meta" style="margin-top:14px">已处置 ' + _dup.decided.length + ' 组</div>' + _dup.decided.map(groupHtml).join('');
  el.innerHTML = head + body + '<div class="lib-footnote">只读提示：本页不会删除、移动或重命名任何文件；「合并」仅记录主项，删除请到对应条目手动操作。</div>';
}
if (window.keepsake && typeof window.keepsake.onDedupStatus === 'function') {
  window.keepsake.onDedupStatus(st => {
    if (!st) return;
    _dup.status = st;
    if (libView === 'dup') {
      renderDupView();
      clearTimeout(_dup.poll);
      _dup.poll = setTimeout(() => { if (libView === 'dup') dupPollList(); }, st.running ? 900 : 300);
    }
  });
}
