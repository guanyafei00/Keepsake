// 订阅管理域 IPC（S3 B3 从 main.js 原样迁出，2026-12-16）。
// subs:* 12 条 + storage:1 + lib:openSource + archive:* 2 + risk:* 2 = 18 条通道。
// 块内自包含辅助（GDL_CATEGORY/subFolderCandidates/goneFilesOf，块外零引用）随之迁入。
// 依赖：subs/strategy/settings/source/asr/observability/exportGone 直 require；
// win/shell/dialog/queue/checkAllSubs/insideOutDir/CHECK_INTERVAL_MS/CHECK_ROUND_HOST_QUOTA/stripFileExt 走惰性 ctx。
'use strict';
const subs = require('./subs');
const strategy = require('./strategy');
const settings = require('./settings');
const source = require('./source');
const asr = require('./asr');
const observability = require('./observability');
const { exportGone } = require('./csv');
const log = require('./log');
const fs = require('fs');
const path = require('path');

let _getCtx = null;
function configure(getCtx) { _getCtx = getCtx; }
function ctx() {
  if (!_getCtx) throw new Error('ipc_subs 未 configure（main.js 启动序错误）');
  return _getCtx();
}

// 订阅卡片 📂：打开该订阅实际的下载子目录。
// yt-dlp 结构 {outDir}/{site}/{uploader}；gallery-dl 结构 {outDir}/{category}/{作者目录}（x→twitter/xxx、weibo→weibo/xxx…）
const GDL_CATEGORY = [
  [/pixiv\.net/i, 'pixiv'], [/weibo\./i, 'weibo'], [/danbooru/i, 'danbooru'], [/gelbooru/i, 'gelbooru'],
  [/yande\.re/i, 'yandere'], [/konachan/i, 'konachan'], [/artstation/i, 'artstation'], [/deviantart/i, 'deviantart'],
  [/imgur/i, 'imgur'], [/flickr/i, 'flickr'], [/pinterest/i, 'pinterest'], [/tumblr/i, 'tumblr'],
  [/reddit/i, 'reddit'], [/tiktok/i, 'tiktok'], [/instagram/i, 'instagram'],
];
function subFolderCandidates(s) {
  const { settings } = ctx();
  const base = settings.get().outDir;
  // P2 路径穿越：name/handle/kind 拼路径前剥分隔符（存量恶意名/导入名兜底，
  // 写入侧 subs.sanitizeSubName 已清洗，这里是第二道）
  const seg = v => subs.sanitizeSubName(v);
  if (s.kind === 'x') {
    // twitter 提取器的目录名 = 作者 name（观察=handle）；显示名/命名都可能是别的，逐个候选
    return [path.join(base, 'twitter', seg(s.handle)), path.join(base, 'twitter', seg(s.name)), path.join(base, 'twitter')];
  }
  if (s.kind === 'gdl') {
    const cat = (GDL_CATEGORY.find(([re]) => re.test(s.url)) || [null, null])[1];
    return [cat ? path.join(base, cat, seg(s.name)) : '', cat ? path.join(base, cat) : ''];
  }
  return [path.join(base, seg(s.kind) || 'other', seg(s.name))];
}
// 「源头已删除」明细 → 对应本地文件：gallery-dl 用动态 id 命名图片、BV 号在视频文件名里，按 id 搜订阅目录
// 抽成共用函数：UI 角标查询与删帖清单导出（CSV）同源，避免两套逻辑漂移
const goneFilesOf = (s) => {
  const { insideOutDir } = ctx();
  if (!s || !(s.gone || []).length) return {};
  // P2：根目录限下载目录内（insideOutDir realpath 闸），遍历不跟符号链接、
  // 文件逐个复核在目录内——订阅名/链接都不能把遍历带到目录外
  const roots = [...new Set(subFolderCandidates(s)
    .map(d => d && insideOutDir(d))
    .filter(d => { if (!d) return false; try { return fs.statSync(d).isDirectory(); } catch (e) { return false; } }))];
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 3 || files.length > 2000) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && insideOutDir(full)) files.push(full);
    }
  };
  roots.forEach(d => walk(d, 0));
  const map = {};
  for (const gid of s.gone) {
    const hit = files.filter(f => path.basename(f).includes(gid)).slice(0, 10);
    if (hit.length) map[gid] = hit;
  }
  return map;
};

function registerIpc(ipcMain) {
  const { win, shell, dialog, checkAllSubs, insideOutDir, CHECK_INTERVAL_MS, CHECK_ROUND_HOST_QUOTA, stripFileExt, queue } = ctx();
  ipcMain.handle('subs:getStatus', () => observability.subscriptionStatuses(subs.list(), strategy));
  ipcMain.handle('storage:getDownloadCapacity', () => observability.downloadCapacity(fs, settings.get().outDir));
  // V07-08a：titleMap（全量条目标题快照，可能上万条）不下发渲染层；renameEvents 下发最近 50 条供 UI 显形（renameTotal 透出账本总数，防 UI 低估）
  ipcMain.handle('subs:list', () => subs.list().map(s => { const c = { ...s }; delete c.titleMap; if (c.renameEvents) { c.renameTotal = c.renameEvents.length; c.renameEvents = c.renameEvents.slice(-50); } return c; }));
  // 一键直达订阅原链接：URL 由主进程按 id 从订阅表取，不信任渲染层传 URL（防注入钓鱼）；
  // 只放行 https（订阅都是 http(s)），不做站点白名单——订阅本来就是用户自己加的，打开自己的订阅页没有额外风险
  ipcMain.handle('subs:openUrl', (e, { id }) => {
    const sub = subs.list().find(s => s.id === id);
    const url = sub && sub.url;
    if (!url || !/^https:\/\//i.test(url)) return { ok: false, reason: '订阅链接缺失或不是 https，已在主进程拦截' };
    shell.openExternal(url);
    return { ok: true };
  });
  // 媒体库一键直达来源：URL 由主进程按文件路径查来源索引取得。
  // 索引只记录建档之后的下载（source.js 的诚实声明），老文件查不到要明说，别让用户以为按钮坏了
  ipcMain.handle('lib:openSource', (e, { filePath }) => {
    const src = source.get(String(filePath || ''));
    if (!src || !src.url) return { ok: false, reason: '这个文件没有来源记录：来源索引只记录建档之后的下载，老文件查不到' };
    if (!/^https:\/\//i.test(src.url)) return { ok: false, reason: '来源链接不是 https，已在主进程拦截' };
    shell.openExternal(src.url);
    return { ok: true };
  });
  // A2 第二步：按文件路径反查归档清单（五问数据）；无清单返回 null（UI 显形「未记录」，不伪造完整）
  ipcMain.handle('archive:getByPath', (e, { filePath }) => {
    if (!insideOutDir(String(filePath || ''))) return { ok: false, reason: '路径不在下载目录内', manifest: null };
    const m = source.archiveByPath(String(filePath || ''));
    if (!m) return { ok: true, manifest: null };
    const v = source.verifyArchive(m.archiveId || m.url); return { ok: true, manifest: { url: m.url, via: m.via, capturedAt: m.capturedAt, expectedFiles: m.expectedFiles, expectedKnown: m.expectedKnown, actualFiles: v && v.actualFiles != null ? v.actualFiles : m.actualFiles, missingFiles: v ? v.missingFiles : [], files: m.files } };
  });
  // 08 文稿页签正文：只读下载目录内同名文稿（txt/srt/note.md/md/文章 article.md），上限截断显形
  ipcMain.handle('archive:readText', (e, { filePath }) => {
    const p = insideOutDir(String(filePath || ''));
    if (!p) return { ok: false, reason: '路径不在下载目录内' };
    const _sub = asr.findSubtitle(p);
    const cands = [path.join(p, 'article.md'), stripFileExt(p) + '.txt', ...(_sub ? [_sub.path] : []), path.join(path.dirname(p), 'note.md'), stripFileExt(p) + '.md'];
    for (const cand of cands) {
      try {
        const st = fs.statSync(cand);
        if (!st.isFile() || !st.size) continue;
        const CAP = 200000;
        const fd = fs.openSync(cand, 'r');
        const buf = Buffer.alloc(Math.min(st.size, CAP));
        fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
        return { ok: true, src: cand, text: buf.toString('utf-8'), truncated: st.size > CAP, bytes: st.size };
      } catch (err) {}
    }
    return { ok: false, reason: '没有找到同名文稿文件' };
  });
  ipcMain.handle('subs:add', (e, { url, name, maxBackfill }) => {
    const r = subs.add(url, name, maxBackfill);
    // 添加即检查：首检建基线 → 自动全量回溯立刻开跑（不等 10 分钟轮询）
    if (r.ok) checkAllSubs(r.sub.id).catch(() => {});
    return r;
  });
  // 关键词过滤设置（空=全收）
  ipcMain.handle('subs:setKw', (e, { id, kw }) => {
    const s = subs.get(id);
    if (!s) return { ok: false, reason: '订阅不存在' };
    s.kw = String(kw || '').split(/[,，\s]+/).map(x => x.trim()).filter(Boolean).slice(0, 20);
    subs.save();
    if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
    return { ok: true, kw: s.kw };
  });
  ipcMain.handle('subs:remove', (e, { id }) => subs.remove(id));
  ipcMain.handle('subs:check', (e, { id, bypass }) => checkAllSubs(id || null, { bypassBreaker: !!bypass }));
  // R2 全部同步预览：点击前显形「将检查 N 个平台 / M 个订阅 / X 轮错峰 / Y 个冷却中将跳过」（§3.5）
  ipcMain.handle('subs:checkPreview', () => {
    const buckets = { willCheck:0, paused:0, intervalSkip:0, coolingSkip:0, budgetSkip:0, observeSkip:0, loginSkip:0 };
    const hosts = new Map(); const quota = new Map();
    for (const s of subs.list()) {
      if (s.userPaused || s.paused) { buckets.paused++; continue; }
      if (!subs.intervalDue(s, Date.now(), CHECK_INTERVAL_MS/60000)) { buckets.intervalSkip++; continue; }   // 夜审计⑦ 与检查轮同口径
      if (s.kind==='weread' && settings.get().wereadEnabled===false) { buckets.loginSkip++; continue; }
      if (strategy.isBreakered(s.url)) { buckets.coolingSkip++; continue; }
      if (strategy.budgetExceeded(s.url, s.kind)) { buckets.budgetSkip++; continue; }
      const h = subs.checkGapHost(s.url) || '_direct';
      if ((quota.get(h)||0) >= CHECK_ROUND_HOST_QUOTA) { buckets.coolingSkip++; continue; }
      quota.set(h,(quota.get(h)||0)+1); hosts.set(h,(hosts.get(h)||0)+1); buckets.willCheck++;
      if (s.observe) buckets.observeSkip++;
    }
    let rounds=1; for (const [,n] of hosts) rounds=Math.max(rounds, Math.ceil(n/CHECK_ROUND_HOST_QUOTA));
    return { platforms: hosts.size, subs: buckets.willCheck, cooling: buckets.coolingSkip, rounds, quota: CHECK_ROUND_HOST_QUOTA, intervalMin: Math.round(CHECK_INTERVAL_MS/60000), ...buckets };
  });
  // R4 账号风险摘要：各平台今日预算/冷却/全日冷却/失败类型 + 手动绕闸审计近 20 条（本地留痕，不遥测）
  ipcMain.handle('risk:summary', () => ({
    hosts: strategy.accountSummary(),
    audit: strategy.getAudit(20),
    observeSubs: subs.list().filter(s => s.observe).map(s => ({ id: s.id, name: s.name })),
  }));
  // R4 全日冷却用户确认解除（写审计；次日到期本就自动解除）
  ipcMain.handle('risk:clearDayCool', (e, { host }) => {
    const h = String(host || '');
    const ok = (strategy.clearDayCoolByHost ? strategy.clearDayCoolByHost(h) : strategy.clearDayCool(h.startsWith('http') ? h : 'https://' + h));
    let clearedObserve = 0;
    if (ok) { for (const s of subs.list()) { const real = subs.get(s.id); if (real && real.observe && (subs.checkGapHost(real.url) === h || real.url.includes(h))) { real.observe = false; real.observeFreshCount = 0; clearedObserve++; } } if (clearedObserve) subs.save(); strategy.auditLog({ action: 'daycool-clear', host: h, clearedObserve }); }
    return { ok, clearedObserve };
  });
  // #70② 订阅属性：暂停/分组/频率/自动转写（白名单见 subs.update）
  ipcMain.handle('subs:update', (e, { id, patch }) => {
    if (patch && patch.observe === false) { const real = subs.get(id); if (real) { const rec = strategy.approveRecovery(real.url, { force: !!patch.clearDayCool }); if (!rec.ok) return { ok:false, reason: rec.reason || '仍在全日冷却中', remainMin: rec.remainMin }; subs.approveObserve(id); } }
    const r = subs.update(id, patch);
    if (r.ok && patch && patch.observe === false) { const real=subs.get(id); if(real){real.observeFreshCount=0;} checkAllSubs(id).catch(()=>{}); }
    // 手动改名 → 队列历史任务标题同步（旧任务还挂着「订阅 N」，改名后追平；机制同 onNameChange）
    if (r.ok && r.renamed) {
      const n = queue.renameSub(id, r.renamed);
      if (n && win && !win.isDestroyed()) win.webContents.send('queue:snapshot', queue.snapshot());
    }
    if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
    return r;
  });
  ipcMain.handle('subs:openFolder', (e, { id }) => {
    const s = subs.get(id);
    if (!s) return { ok: false, reason: '订阅不存在' };
    // P2：候选必须 insideOutDir（realpath 闸）且是目录——订阅名穿越到 exe 等文件不再打开
    const hit = subFolderCandidates(s)
      .map(d => d && insideOutDir(d))
      .find(d => { if (!d) return false; try { return fs.statSync(d).isDirectory(); } catch (e2) { return false; } });
    const target = hit || insideOutDir(settings.get().outDir) || settings.get().outDir;   // 全没命中退回下载根目录
    return shell.openPath(target).then(err => err ? { ok: false, reason: err } : { ok: true });
  });
  ipcMain.handle('subs:goneFiles', (e, { id }) => {
    const s = subs.get(id);
    return { ok: true, files: goneFilesOf(s) };
  });
  // 删帖清单导出（v0.1.9）：全部订阅的 gone 明细 → CSV（带 BOM，Excel 直接打开中文不乱码）
  // 列：订阅名 / 类型 / 内容 ID / 源头链接 / 本地文件（; 分隔多文件）/ 本地是否还在
  ipcMain.handle('subs:exportGone', async () => {
    try {
      const result = await exportGone({
        subscriptions: subs.list(),
        getFiles: s => goneFilesOf(subs.get(s.id)),
        itemUrl: (s, item) => subs.itemUrl(s, item),
        showSaveDialog: async defaultPath => dialog.showSaveDialog(win, {
          title: '导出删帖清单', defaultPath,
          filters: [{ name: 'CSV 表格', extensions: ['csv'] }],
        }),
        writeFile: async (filePath, csv) => fs.writeFileSync(filePath, csv, 'utf8'),
      });
      if (result.ok) log.info('subs', `导出删帖清单 → ${result.path}（${result.count} 条）`);
      return result;
    } catch (e) {
      return { ok: false, reason: String(e && e.message || e).slice(0, 120) };
    }
  });
  ipcMain.handle('subs:resume', (e, { id }) => {   // 暂停的订阅可恢复（#70② 起同时清手动/自动两种暂停）
    const r = subs.get(id);
    if (!r) return { ok: false, reason: '订阅不存在' };
    r.paused = false; r.failStreak = 0; r.userPaused = false;
    subs.save();
    if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
    return { ok: true };
  });
}

module.exports = { configure, registerIpc, goneFilesOf, subFolderCandidates };
