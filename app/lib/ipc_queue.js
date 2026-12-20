// 队列与识别域 IPC（S3 B4 从 main.js 原样迁出，2026-12-16）。
// lib:summarize + link:* 2 + clipboard:1 + queue:* 16 + channels/xhs/douyin/ks/zhihu/nativeSession 12 = 32 条通道。
// 登录失效提示状态（xhs/ks/zhihu 三平台）原为 main.js let，与订阅检查循环共享——迁为模块
// toastState（同 ipc_weread.toastState 模式），main.js 经 toastState 引用同一份。
// 依赖：identify/settings/netguard/ai/log 直 require；queue 实例/embed 实例/win/insideOutDir/
// stripFileExt/aiTextSource/saveRemoteCover/markSelfCopiedUrl 走惰性 ctx。
// strategy:refresh/version 留守 main.js（规则域状态机 RULES_URL/_rulesVersion 与启动链路耦合）。
'use strict';
const identify = require('./identify');
const settings = require('./settings');
const netguard = require('./netguard');
const ai = require('./ai');
const log = require('./log');
const fs = require('fs');
const path = require('path');

let _getCtx = null;
function configure(getCtx) { _getCtx = getCtx; }
function ctx() {
  if (!_getCtx) throw new Error('ipc_queue 未 configure（main.js 启动序错误）');
  return _getCtx();
}

// 登录失效提示只弹一次（原 main.js 2814-2816；订阅检查循环与受控窗打开复位共享）
const toastState = { xhs: false, ks: false, zhihu: false };

function registerIpc(ipcMain) {
  const { queue, embed, win, insideOutDir, stripFileExt, aiTextSource, saveRemoteCover, markSelfCopiedUrl, queueEngine, _engineFetchImpl } = ctx();
  // P3 SSRF：netguard 逐跳校验协议/host/DNS（IPv4-mapped IPv6、DNS 解析内网全拒）
  // + 连接钉住已校验 IP 防重绑定；5s/2MB/重定向≤6/image-only 在 netguard 内
  const fetchCoverDataUrl = url => netguard.fetchPublicImageDataUrl(url);
  ipcMain.handle('lib:summarize', async (e, { key, paths }) => {
    if (!ai.ready()) return { ok: false, reason: '请先在设置页配置 AI 接口（地址 / Key / 模型）' };
    // 不再全量重扫媒体库——文件清单由渲染层传入，逐个过 insideOutDir 校验防路径注入
    const list = (Array.isArray(paths) ? paths : []).map(p => insideOutDir(p)).filter(Boolean);
    if (!list.length) return { ok: false, reason: '分组不存在或没有有效文件' };
    const txts = [];
    const seenSrc = new Set();   // 图组多张图共用目录 note.md，去重防同一篇喂 N 次
    for (const p of list) {
      const src0 = aiTextSource(p);
      const src = src0 ? insideOutDir(src0) : null;   // P2① 文本源本身也要在界内（符号链接 note.md 指向界外不读）
      if (!src || seenSrc.has(src)) continue;
      seenSrc.add(src);
      try { txts.push({ name: path.basename(src), text: fs.readFileSync(src, 'utf-8').slice(0, 8000) }); } catch (e2) {}
      if (txts.length >= 20) break;   // 防超长+费用失控
    }
    if (!txts.length) return { ok: false, reason: '该组还没有可总结的文本——先点「📝 全组转写」，或确认笔记/文章正文已归档（.md）' };
    const content = txts.map(t => `## ${stripFileExt(t.name)}\n${t.text}`).join('\n\n');
    const md = await ai.run('groupSummary', content, { fetchImpl: _engineFetchImpl || undefined });
    // 组目录取第一个有效 path 的 dirname
    const outFile = path.join(path.dirname(list[0]), `AI摘要-${new Date().toISOString().slice(0, 10)}.md`);
    fs.writeFileSync(outFile, md, 'utf-8');
    log.info('ai', `组级摘要完成（${key || '未分组'}，${txts.length} 篇）→ ${outFile}`);
    if (win && !win.isDestroyed()) win.webContents.send('library:changed');
    return { ok: true, out: outFile, md, docs: txts.length };
  });
  // 识别 / 队列
  // 封面图拉取转 dataURL（#41 确认卡片）：CSP img-src 只许 self/data:，远程图必须在主进程转 base64。
  // 5s 超时 + 2MB 上限 + 重定向跳数 ≤6（与 subs.js fetchFeed 同守卫），失败抛错由调用方降级为无图卡片——绝不阻塞确认卡片弹出
  ipcMain.handle('link:identify', async (e, url, timeoutMs) => identify.identify(url, timeoutMs));
  // #41 确认卡片数据组装 + 封面拉取：identify() 原始结果 → confirmCard() 纯函数 → 封面转 dataURL
  // （CSP img-src 只许 self/data:，远程封面必须在主进程转 base64，拉取失败降级为无图卡片）
  ipcMain.handle('link:confirmCard', async (e, { url, meta } = {}) => {
    const card = identify.confirmCard(String(url || ''), meta || {});
    if (card.cover && /^https?:\/\//i.test(card.cover)) {
      try { card.cover = await fetchCoverDataUrl(card.cover); } catch (e2) { card.cover = null; }
    }
    return card;
  });
  ipcMain.handle('clipboard:markSelf', (e, { url } = {}) => { markSelfCopiedUrl(url); return { ok: true }; });
  ipcMain.handle('queue:add', async (e, { urls, opts }) => {
    const added = [];
    const duplicates = [];
    const invalid = [];
    // 2026-12-19 二轮修复：识别/封面拉取（跨网络 await）移出批量段——只把最终同步 queue.add 循环包批，
    // 避免批上下文跨 await 抑制其他流程入队（与 queue.js 异步链隔离批次双保险）。
    const autoSubOn = !!settings.get().autoSubtitle;
    const prepared = [];
    for (const url of (Array.isArray(urls) ? urls : [urls])) {
      if (!url || !url.trim()) continue;
      const meta = await identify.identify(url.trim());
      if (meta.engine === 'invalid') {   // 识别失败的链接不再入队跑一遍注定失败的任务
        invalid.push({ url: url.trim(), reason: meta.reason || '无法识别' });
        continue;
      }
      if (meta.engine === 'feed') {   // feed 不是单篇内容：入队必然失败，提前指路订阅页
        invalid.push({ url: url.trim(), reason: '这是 RSS 订阅源：到「📡 订阅」页粘贴添加，更新即自动下载' });
        continue;
      }
      // 自动字幕总开关：全局开着时，手动下载默认也抓官方字幕（用户可再手动取消胶囊）
      const coverPath = meta.thumbnail ? await saveRemoteCover(meta.thumbnail) : null;
      prepared.push({ url: url.trim(), meta: { ...meta, coverPath, _subs: !!(opts && opts.subs) || autoSubOn, _audio: !!(opts && opts.audio), _transcribe: !!(opts && opts.trans), _playlistItems: (opts && opts.playlistItems) || null } });
    }
    if (prepared.length) {
      queue.beginBatch();
      try {
        for (const { url, meta } of prepared) {
          const item = queue.add(url, meta);
          if (!item) continue;
          if (item.duplicate) duplicates.push(url);
          else added.push(item.id);
        }
      } finally { queue.endBatch(); }
    }
    return { added, duplicates, invalid };
  });
  // P2：cancel/ignore/prioritize 统一 {ok,reason}（旧返回布尔，渲染层按 {ok} 判断失败也报成功）
  ipcMain.handle('queue:cancel', (e, { id }) => queue.cancel(id) ? { ok: true } : { ok: false, reason: '任务不存在或已结束，无法取消' });
  ipcMain.handle('queue:retry', (e, { id }) => queue.retryEx ? queue.retryEx(id) : { ok: !!queue.retry(id) });
  // 忽略/插队/优雅停止（借鉴 Tube Archivist 队列交互，clean-room）
  ipcMain.handle('queue:ignore', (e, { id }) => queue.ignore(id) ? { ok: true } : { ok: false, reason: '任务不存在或已忽略' });
  ipcMain.handle('queue:prioritize', (e, { id }) => queue.prioritize(id) ? { ok: true } : { ok: false, reason: '只有排队中的任务可以插队' });
  ipcMain.handle('queue:gracefulStop', (e, { on }) => queue.setGracefulStop(!!on));
  ipcMain.handle('queue:gracefulState', () => !!queue.stopNew);
  ipcMain.handle('queue:ignoredList', () => queue.ignoredList());
  ipcMain.handle('queue:unignore', (e, { url }) => queue.unignore(url));
  // 引擎就绪态（真实磁盘探测：yt-dlp/gallery-dl/ffmpeg 是否齐）
  ipcMain.handle('queue:engineState', () => queueEngine());
  // 删除任务记录（不动磁盘文件）/ 清空全部已完-失败记录
  ipcMain.handle('queue:remove', (e, { id }) => queue.remove(id));
  ipcMain.handle('queue:clearFinished', () => queue.clearFinished());
  ipcMain.handle('queue:snapshot', () => queue.snapshot());

  // ===== #39 中断任务恢复（异常退出后顶部横幅的两个按钮走这里）=====
  // 一键恢复：interrupted → queued（复用 retry 机制重置进度；引擎幂等跳过已存在文件，不重复下载）
  ipcMain.handle('queue:resumeInterrupted', () => {
    let n = 0;
    for (const it of [...queue.items.values()]) {
      if (it.status === 'interrupted' && queue.retry(it.id)) n++;
    }
    if (n) log.info('queue', '一键恢复 ' + n + ' 个中断任务');
    return { ok: true, resumed: n };
  });
  // 忽略：清除 interrupted 标记（状态归档为 canceled，不再弹横幅；磁盘文件不动，随时可 ⟳ 恢复）
  ipcMain.handle('queue:dismissInterrupted', () => {
    let n = 0;
    for (const it of queue.items.values()) {
      if (it.status === 'interrupted') { it.status = 'canceled'; it.error = '上次异常退出中断，已忽略——点 ⟳ 可恢复'; n++; }
    }
    if (n) { log.info('queue', '忽略 ' + n + ' 个中断任务'); queue.push(); }
    return { ok: true, dismissed: n };
  });

  // ===== #32 本土平台受控浏览器（视频号 / 小红书）=====
  ipcMain.handle('channels:open', (e, { url } = {}) => embed.open('channels', url));   // 可带分享页初始 URL（weixin.qq.com/sph 短链 / finder-preview 页）
  ipcMain.handle('channels:state', () => embed.state('channels'));
  ipcMain.handle('channels:clearSession', () => embed.clearSession('channels').then(ok => ({ ok })));
  ipcMain.handle('xhs:open', (e, { url } = {}) => { toastState.xhs = false; return embed.open('xhs', url); });   // 打开受控窗即复位登录失效提示（重新扫码后下一轮检查自然恢复）
  ipcMain.handle('xhs:state', () => embed.state('xhs'));
  ipcMain.handle('xhs:clearSession', () => embed.clearSession('xhs').then(ok => ({ ok })));
  // 功能⑦：抖音受控窗（persist:douyin 与 douyincapture 隐形捕获窗共享登录态）
  ipcMain.handle('douyin:open', (e, { url } = {}) => embed.open('douyin', url));
  ipcMain.handle('ks:open', (e, { url } = {}) => { toastState.ks = false; return embed.open('kuaishou', url); });   // 快手受控窗：打开即复位登录失效提示
  ipcMain.handle('zhihu:open', (e, { url } = {}) => { toastState.zhihu = false; return embed.open('zhihu', url); });   // 知乎受控窗：打开即复位登录/风控失效提示
  ipcMain.handle('douyin:state', () => embed.state('douyin'));
  ipcMain.handle('douyin:clearSession', () => embed.clearSession('douyin').then(ok => ({ ok })));
  // 统一会话清理入口：{ site: 'channels' | 'xhs' | 'douyin' | 'kuaishou' | 'zhihu' }
  ipcMain.handle('nativeSession:state', (e, { site } = {}) => {
    const key = ['xhs', 'channels', 'douyin', 'kuaishou', 'zhihu'].includes(site) ? site : null;
    return key ? embed.state(key) : { isOpen: false, hasCaptured: false, currentTitle: null };
  });
  ipcMain.handle('nativeSession:clear', (e, { site } = {}) => {
    const key = site === 'xhs' ? 'xhs' : site === 'channels' ? 'channels' : site === 'douyin' ? 'douyin' : site === 'kuaishou' ? 'kuaishou' : site === 'zhihu' ? 'zhihu' : null;
    if (!key) return Promise.resolve({ ok: false, reason: '未知会话: ' + site });
    return embed.clearSession(key).then(ok => ({ ok, reason: ok ? null : '清理失败（会话可能被占用）' }));
  });
  // 受控窗口浮条一键归档：载荷直接入队（跳过二次嗅探）
  ipcMain.handle('queue:addDirect', (e, { payload } = {}) => {
    const p0 = payload || {};
    // P1-2：与受控窗 dispatch 同闸——https 公网才放行（http 公网升 https、内网拒）
    const p = { site: String(p0.site || 'other').slice(0, 40), kind: p0.kind === 'images' ? 'images' : 'video',
      directUrl: typeof p0.directUrl === 'string' ? netguard.normalizeMediaUrl(p0.directUrl) : null,
      directUrls: Array.isArray(p0.directUrls) ? p0.directUrls.map(u => netguard.normalizeMediaUrl(u)).filter(Boolean).slice(0, 200) : null,
      title: String(p0.title || '').slice(0, 200), uploader: String(p0.uploader || '').slice(0, 100),
      vid: String(p0.vid || '').slice(0, 100), noteUrl: typeof p0.noteUrl === 'string' ? p0.noteUrl : null, pageUrl: typeof p0.pageUrl === 'string' ? p0.pageUrl : null };
    const url = p.directUrl || (Array.isArray(p.directUrls) && p.directUrls[0]) || '';
    if (!url) return { ok: false, reason: 'payload 缺少有效媒体直链（须 https 公网地址）' };
    const item = queue.add(url, { engine: 'direct', title: p.title || url, uploader: p.uploader || null, _directPayload: p, _pageUrl: p.noteUrl || p.pageUrl || null });
    return { ok: !!item, id: item && item.id };
  });
}

module.exports = { configure, registerIpc, toastState };
