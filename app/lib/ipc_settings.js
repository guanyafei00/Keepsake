// 设置域 IPC（S3 B5b 从 main.js 原样迁出，2026-12-16）。
// settings:* 26 条（除 export/import 两条迁移包大块留守 main.js）+ app:outDir + notify:testPush = 28 条。
// 各 setter 的子系统联动：queue 模块级 configure/setCookieBrowser/setAutoCbz/setMediaLibMode/
// setDanmaku、subs 热更、backfillMod 补位、autostart login item——均直 require 或 ctx。
// 依赖：settings/queue/notify/secure/library/source/subs/credfile degradeds 直 require；
// win/dialog/userData/toastMsg/settingsSaveResult/settingsDto/applyClipboardWatch/
// setCookieBrowser/applyEngineDownloadProxy/_engineProxyReady/_engineFetchImpl/STORE_DRIVER/queue 实例走 ctx。
'use strict';
const settings = require('./settings');
const { configure, setBiliLine, setCookieBrowser, setAutoCbz, setMediaLibMode, setDanmaku } = require('./queue');
const { degradedFiles, recoverDegraded } = require('./jsonfile');
const notify = require('./notify');
const secure = require('./secure');
const library = require('./library');
const source = require('./source');
const subs = require('./subs');
const backfillMod = require('./ipc_backfill');
const modelsDirLib = require('./models_dir');   // V08-01 遗留：模型下载目录可配置（搬迁/列条目纯逻辑）
const installPaths = require('./install_paths');   // 2027-01-02：模型目录落在安装目录内 → 卸载会连模型一起删，需告警
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

let _getCtx = null;
function configure2(getCtx) { _getCtx = getCtx; }
function ctx() {
  if (!_getCtx) throw new Error('ipc_settings 未 configure（main.js 启动序错误）');
  return _getCtx();
}

// 开机自启动（用户反馈）：settings.autoStart → 系统 login item。
// dev 下 process.execPath 是 electron.exe，注册了也没意义 → 只记设置不注册（诚实返回）
function applyAutoStart() {
  if (!app.isPackaged) return;
  try { app.setLoginItemSettings({ openAtLogin: !!settings.get().autoStart, path: process.execPath, args: [] }); }
  catch (e) { console.warn('[autostart]', e.message); }
}

// 静音时段严格校验：H:MM/HH:MM 且 h≤23、m≤59；坏值返回 null（不写入，
// 防 25:00 之类手编/误输入落盘后与 riskguard/notify 口径打架或误全天静默）
function validHHMM(v) {
  const s = String(v === undefined || v === null ? '' : v).trim();
  if (!/^\d{1,2}:\d{2}$/.test(s)) return null;
  const [h, m] = s.split(':').map(Number);
  if (h > 23 || m > 59) return null;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}

function registerIpc(ipcMain) {
  const { win, dialog, userData, settingsSaveResult, settingsDto, applyClipboardWatch, toastMsg, queue, _engineProxyReady, _engineFetchImpl, STORE_DRIVER } = ctx();
  // 更新源配置（只许写 updateUrl 字段，防 renderer 被攻破时改其它配置）
  ipcMain.handle('settings:setUpdateUrl', (e, { url }) => {
    const u = String(url || '').trim();
    // P2：updateUrl 只收 https（http 仅 localhost），与迁移包导入同口径；空串=清空回预置源
    if (u && !settings.isHttpsOrLocalhost(u)) return { ok: false, reason: '更新源须为 https 地址（http 仅限 localhost），未保存' };
    return settingsSaveResult(settings.set({ updateUrl: u }));
  });
  ipcMain.handle('settings:setEngineAuto', (e, { on }) => settingsSaveResult(settings.set({ engineAutoUpdate: !!on })));
  // 下载源选择（引擎下载+软件更新共用）：auto 直连优先镜像兜底 / direct 只直连 / mirror 国内镜像优先
  ipcMain.handle('settings:setDownloadSource', (e, { mode }) => {
    const ds = require('./download_source');
    const m = ds.normalize(mode);
    const r = settingsSaveResult(settings.set({ downloadSource: m }));
    if (r && r.ok !== false) ds.setMode(m);
    return { ...r, downloadSource: m };
  });
  // 下载源可用性（设置页展示+手动检测）：三通道共用健康注册表
  ipcMain.handle('settings:mirrorStatus', () => require('./download_source').mirrorStatus());
  ipcMain.handle('settings:probeMirrors', async () => {
    await _engineProxyReady.catch(() => {});
    return require('./download_source').probeMirrors(_engineFetchImpl);
  });
  applyAutoStart();
  ipcMain.handle('settings:setAutoStart', (e, { on }) => {
    const _sr = settings.set({ autoStart: !!on });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);
    applyAutoStart();
    if (!app.isPackaged) return { ok: true, openAtLogin: false, dev: true };
    const cur = app.getLoginItemSettings();
    return { ok: cur.openAtLogin === !!on, openAtLogin: cur.openAtLogin };
  });
  // 通知设置：on=是否弹下载完成通知；mode=each 单项即通知 / batch 全部完成后统一通知
  ipcMain.handle('settings:setNotify', (e, { on, mode }) => {
    return settingsSaveResult(settings.set({ notifyDone: on !== false, notifyMode: mode === 'batch' ? 'batch' : 'each' }));
  });
  // 远程推送设置（2026-12-04 通知渠道增强；V07-05 扩展 telegram/bark/dingtalk/smtp + 静音时段 + 事件）：
  // token/webhookUrl/mail.pass 由 settings 落盘加密（enc:v1:），内存明文
  ipcMain.handle('settings:setNotifyRemote', (e, cfg = {}) => {
    const cur = settings.get().notifyRemote || {};
    const next = {
      enable: !!cfg.enable,
      channel: ['serverchan', 'pushplus', 'webhook', 'telegram', 'bark', 'dingtalk', 'smtp'].includes(cfg.channel) ? cfg.channel : cur.channel || 'serverchan',
      // 复审 P2：token 输入不回显——空串/未传=未改动保留现值（及 settings 保留密文），
      // 只有显式 clearToken 才传 null 真正清空；webhook 同理（掩码/空串保留，clearWebhook 清空）
      token: cfg.clearToken ? null : (typeof cfg.token === 'string' && cfg.token.trim() ? cfg.token.trim() : (cur.token || '')),
      webhookUrl: cfg.clearWebhook ? null : ((typeof cfg.webhookUrl === 'string' && cfg.webhookUrl.trim() && !cfg.webhookUrl.includes('…')) ? cfg.webhookUrl.trim() : (cur.webhookUrl || '')),
      events: { ...(cur.events || {}) },
      // V07-05：静音时段（严格 HH:MM 校验，坏值丢弃不静音）+ 脱敏开关（默认开）
      quietFrom: validHHMM(cfg.quietFrom) || (cur.quietFrom || ''),
      quietTo: validHHMM(cfg.quietTo) || (cur.quietTo || ''),
      sanitize: cfg.sanitize === undefined ? (cur.sanitize !== false) : !!cfg.sanitize,
      // V07-05：SMTP 邮件渠道配置；pass 同 token 口径（不回显，clearMailPass 显式清空）
      mail: (() => {
        const cm = cur.mail || {};
        const src = cfg.mail && typeof cfg.mail === 'object' ? cfg.mail : {};
        const m = {
          host: typeof src.host === 'string' ? src.host.trim().slice(0, 200) : (cm.host || ''),
          port: Math.min(65535, Math.max(1, Math.floor(Number(src.port) || Number(cm.port) || 0))),
          secure: src.secure === undefined ? !!cm.secure : !!src.secure,
          user: typeof src.user === 'string' ? src.user.trim().slice(0, 200) : (cm.user || ''),
          from: typeof src.from === 'string' ? src.from.trim().slice(0, 200) : (cm.from || ''),
          to: typeof src.to === 'string' ? src.to.trim().slice(0, 400) : (cm.to || ''),
          pass: src.clearPass ? null : (typeof src.pass === 'string' && src.pass ? src.pass : (cm.pass || '')),
        };
        // V07-05 复核修：from 空回落 user（SMTP 服务普遍要求 MAIL FROM=认证账号；UI 未填则用登录账号兜底，避免凭据检查恒失败）
        if (!m.from && m.user) m.from = m.user;
        return m;
      })(),
    };
    for (const k of ['gone', 'subNew', 'queueDone', 'subPaused', 'backupFailed', 'diskDown', 'diskRestore', 'quotaFull', 'healthBad']) if (cfg.events && cfg.events[k] !== undefined) next.events[k] = !!cfg.events[k];
    return settingsSaveResult(settings.set({ notifyRemote: next }));
  });
  ipcMain.handle('notify:testPush', () => notify.testPush({ settings, secure, log: require('./log') }));
  // #70① 磁盘挂起阈值设置（0=关闭检测）
  ipcMain.handle('settings:setMinFree', (e, { mb }) => {
    const mbN = Math.max(0, Math.floor(Number(mb) || 0));
    const _sr = settings.set({ minFreeMB: mbN });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);   // 落盘失败不热生效，运行时与磁盘保持一致
    configure({ minFreeMB: mbN });   // 热更新必须调模块级 configure——DownloadQueue 实例没有 reconfigure 方法
    return { ok: true, minFreeMB: mbN };
  });
  // V07-02 W3 存储配额（0=不限）：热生效进 queue 的 409 语义 held 判定
  ipcMain.handle('settings:setStorageQuota', (e, { mb }) => {
    const mbN = Math.min(10 * 1048576, Math.max(0, Math.floor(Number(mb) || 0)));   // 上限 10TB，防手滑
    const _sr = settings.set({ storageQuotaMB: mbN });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);
    configure({ storageQuotaMB: mbN });
    return { ok: true, storageQuotaMB: mbN };
  });
  // 并发数/限速设置（v0.1.9：队列参数进设置页，外部
  // 浏览器登录态：设了浏览器 → 引擎 --cookies-from-browser 直读（免导出 cookies.txt）；清空回落 cookies.txt
  ipcMain.handle('settings:setCookieBrowser', (e, { b }) => {
    const r = settings.set({ cookieBrowser: String(b || '') });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效（运行时与磁盘保持一致）
    setCookieBrowser(r.cookieBrowser);
    subs.setCookieBrowser(r.cookieBrowser);
    // 选了未安装/正在运行的浏览器 → 立刻口头提醒（切完等下载才暴露就太晚了）
    const warning = r.cookieBrowser ? require('./browsercookies').cookieBrowserWarning(r.cookieBrowser) : null;
    if (warning) toastMsg(warning);
    return { ok: true, cookieBrowser: r.cookieBrowser, warning: warning || undefined };
  });
  // B站 线路/CDN 手动选线（#15）：热更新进下载参数（前向兼容钩子，待 yt-dlp 支持 cdn extractor-arg 生效）
  ipcMain.handle('settings:setBiliLine', (e, { line }) => {
    const r = settings.set({ biliLine: String(line || '') });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效
    setBiliLine(r.biliLine);
    subs.setBiliLine(r.biliLine);
    return settingsSaveResult(r, { biliLine: r.biliLine });
  });
  // 图站任务完成后自动打包 CBZ（漫画归档）
  ipcMain.handle('settings:setCbz', (e, { on }) => {
    const r = settings.set({ autoCbz: !!on });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效
    setAutoCbz(r.autoCbz);
    return settingsSaveResult(r, { autoCbz: r.autoCbz });
  });
  // 媒体库兼容模式（批次⑥）：开→新下载带 info-json，完成后写 nfo/poster/fanart
  ipcMain.handle('settings:setMediaLib', (e, { on }) => {
    const r = settings.set({ mediaLibMode: !!on });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效
    setMediaLibMode(r.mediaLibMode);
    return settingsSaveResult(r, { mediaLibMode: r.mediaLibMode });
  });
  // B站弹幕转 ASS（批次⑦，默认开：弹幕不可补采）
  ipcMain.handle('settings:setDanmaku', (e, { on }) => {
    const r = settings.set({ biliDanmaku: !!on });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效
    setDanmaku(r.biliDanmaku);
    return settingsSaveResult(r, { biliDanmaku: r.biliDanmaku });
  });
  // 自动字幕总开关（S2）：开→新下载默认抓官方字幕，下载后无字幕则本地转写兜底
  ipcMain.handle('settings:setAutoSubtitle', (e, { on }) => {
    const r = settings.set({ autoSubtitle: !!on });
    return settingsSaveResult(r, { autoSubtitle: r.autoSubtitle });
  });
  // 归档后自动 AI 总结（2026-12-02 立项，默认关）：开→新归档有文本源时自动生成 .ai.md
  // 双语字幕保留选项（all/bilingual/zh/original，默认 all 不删文件）
  ipcMain.handle('settings:setSrtKeep', (e, { keep }) => {
    const r = settings.set({ srtKeep: String(keep || 'all') });
    return settingsSaveResult(r, { srtKeep: r.srtKeep });
  });
  ipcMain.handle('settings:setAutoSummary', (e, { on }) => {
    const r = settings.set({ autoSummary: !!on });
    return settingsSaveResult(r, { autoSummary: r.autoSummary });
  });
  // V08-05：AI 写阅读器大纲标题与摘要开关（默认关；开启后生成大纲时走 AI，失败自动回退规则式）
  ipcMain.handle('settings:setReaderAiOutline', (e, { on } = {}) => {
    const r = settings.set({ readerAiOutline: !!on });
    return settingsSaveResult(r, { readerAiOutline: r.readerAiOutline });
  });
  // V08-06：自动标签与结构化笔记配置（开关/自定义 Prompt/AI 单价），一次保存
  ipcMain.handle('settings:setAutoTagCfg', (e, cfg = {}) => {
    const c = (cfg && typeof cfg === 'object') ? cfg : {};
    const p = {};
    if (c.on !== undefined) p.autoTagOn = !!c.on;
    if (c.prompt !== undefined) p.autoTagPrompt = String(c.prompt == null ? '' : c.prompt);
    if (c.priceIn !== undefined) p.aiPriceIn = c.priceIn;
    if (c.priceOut !== undefined) p.aiPriceOut = c.priceOut;
    const r = settings.set(p);
    return settingsSaveResult(r, { autoTagOn: r.autoTagOn, autoTagPrompt: r.autoTagPrompt, aiPriceIn: r.aiPriceIn, aiPriceOut: r.aiPriceOut });
  });
  // U6 外观设置（theme/accent；layout 留给 U6.2）。渲染层负责即时生效，主进程只持久化
  ipcMain.handle('settings:setUi', (e, ui) => {
    const r = settings.set({ ui: ui || {} });
    return settingsSaveResult(r, { ui: r.ui });
  });
  // ★★#5 剪贴板监听开关（热启停：开=启动轮询，关=停止并丢弃实例）
  ipcMain.handle('settings:setClipboard', (e, { on }) => {
    const r = settings.set({ clipboardWatch: !!on });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效
    applyClipboardWatch(r.clipboardWatch);
    return settingsSaveResult(r, { clipboardWatch: r.clipboardWatch });
  });
  ipcMain.handle('settings:setQueue', (e, { max, rate }) => {
    const maxN = Math.min(5, Math.max(1, Math.floor(Number(max) || 2)));
    const rateN = Math.min(100, Math.max(0, Math.floor(Number(rate) || 0)));
    const _sr = settings.set({ maxConcurrent: maxN, rateLimitMB: rateN });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);
    configure({ maxConcurrent: maxN, rateLimitMB: rateN });
    try { queue.tick(); } catch (er) {}   // 调大并发立即补位启动排队任务（调小由 tick 自然收敛）
    return { ok: true, maxConcurrent: maxN, rateLimitMB: rateN };
  });
  // 回溯并发数设置（#30：设置页可调，持久化；范围 1-6，默认 3；回溯时实时读取 settings，无需模块级热更新）
  ipcMain.handle('settings:setBackfillParallel', (e, { n }) => {
    const parsed = Number(n);
    const nN = Math.min(6, Math.max(1, Number.isFinite(parsed) ? Math.floor(parsed) : 3));
    const _sr = settings.set({ backfillParallel: nN });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);
    try { backfillMod.drainBackfills(); } catch (er) {}   // 调大后立刻补位，无需等待其他回溯结束或下载队列变化
    return { ok: true, backfillParallel: nN };
  });
  ipcMain.handle('app:outDir', () => settings.get().outDir);
  // V08-01 遗留：模型下载目录选择（默认 userData/asr-models，可改到其它盘）。
  // opts.reset=true 回默认目录；opts.dir 直传目标目录（脚本/测试用，不走系统对话框）；
  // opts.move=true/false 跳过原生确认框（测试用）。旧目录有模型时默认弹框问「搬迁并切换 / 仅切换 / 取消」。
  // 2027-01-02：目标落在安装目录内时返回 warn——卸载/覆盖安装会连模型一起删（模型动辄 1~2GB）。
  const modelsDirInstallWarn = target => {
    try {
      const installDir = app.isPackaged ? path.dirname(process.execPath) : '';
      if (installDir && installPaths.isInsideDir(installDir, target)) {
        return '模型目录位于安装目录内（' + installDir + '）——卸载或覆盖安装会把模型一起删掉，建议改到安装目录之外，如 D:\\Keepsake-Models';
      }
    } catch (e) {}
    return '';
  };
  ipcMain.handle('settings:pickModelsDir', async (e, opts = {}) => {
    const { asr, asrModelsDirNow } = ctx();
    const defDir = path.resolve(path.join(userData, 'asr-models'));
    const curDir = path.resolve(asrModelsDirNow());
    let target = '';
    if (opts && opts.reset) target = defDir;
    else if (opts && typeof opts.dir === 'string' && opts.dir.trim()) {
      if (!path.isAbsolute(opts.dir.trim())) return { ok: false, reason: '模型目录须为绝对路径（如 D:\\Keepsake-models）' };
      target = opts.dir.trim();
    }
    else {
      if (win && !win.isDestroyed()) { win.show(); win.focus(); }
      const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: '选择模型下载目录', defaultPath: curDir });
      if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true, reason: '已取消' };
      target = r.filePaths[0];
    }
    target = path.resolve(String(target || ''));
    if (target === curDir) {
      // 目录没变；如果设置里存的是非空自定义值（恰好等于默认目录）顺手洗回 ''
      if (opts && opts.reset && settings.get().asrModelsDir) {
        const sr = settings.set({ asrModelsDir: '' });
        if (sr._saveOk === false) return { ok: false, reason: '保存失败：' + (sr._saveError || '磁盘写入失败') };
      }
      return { ok: true, dir: curDir, unchanged: true, move: false, moved: [], skipped: [], failed: [], count: 0, bytes: 0, warn: modelsDirInstallWarn(curDir) };
    }
    const busy = typeof asr.busyReason === 'function' ? asr.busyReason() : '';
    if (busy) return { ok: false, reason: busy + '，请等当前任务结束后再切换模型目录' };
    const v = settings.validateDir(target);
    if (!v.ok) return { ok: false, reason: '目录不可写：' + v.reason };
    const entries = modelsDirLib.listModelEntries(curDir);
    const bytes = entries.reduce((s, x) => s + (Number(x.bytes) || 0), 0);
    let move = false;
    if (entries.length) {
      if (typeof (opts && opts.move) === 'boolean') move = opts.move;
      else {
        const mb = Math.round(bytes / 1048576);
        const sizeTxt = mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb + ' MB';
        const dlg = await dialog.showMessageBox(win, {
          type: 'question', buttons: ['搬迁并切换', '仅切换（不搬）', '取消'], defaultId: 0, cancelId: 2,
          title: '切换模型目录',
          message: '旧目录里有 ' + entries.length + ' 个模型条目（约 ' + sizeTxt + '）',
          detail: '搬迁并切换：把已有模型移到新目录（跨盘会复制，大文件需要一会儿；新目录已有同名条目时跳过不覆盖）。\n仅切换（不搬）：旧模型留在原处，新目录视为空，需要时可重新下载。',
        });
        if (dlg.response === 2) return { ok: false, canceled: true, reason: '已取消' };
        move = dlg.response === 0;
      }
    }
    let mv = { moved: [], skipped: [], failed: [] };
    if (move && entries.length) mv = await modelsDirLib.moveEntries(curDir, target, entries.map(x => x.name));
    const isDefault = target === defDir;
    const sr = settings.set({ asrModelsDir: isDefault ? '' : target });
    if (sr._saveOk === false) return { ok: false, reason: '保存失败：' + (sr._saveError || '磁盘写入失败') };
    // 热生效：只切 asr 的模型目录（不重跑 asr.configure，避免清掉已选默认模型/引擎状态）
    asr.setModelsDir(target);
    return { ok: true, dir: target, isDefault, move, moved: mv.moved, skipped: mv.skipped, failed: mv.failed, count: entries.length, bytes, warn: modelsDirInstallWarn(target) };
  });
  ipcMain.handle('settings:get', () => settingsDto());
  // P2 degraded 处置入口：逐个尝试恢复只读保护的数据文件（主文件可读/恢复 .bak，
  // 现场另存 .bad），全部成功后重启重新加载——重启前写保护保持，退出刷盘不会
  // 把 fallback 空值覆盖刚恢复的数据。任一失败不重启、如实回报原因。
  ipcMain.handle('settings:recoverDegraded', async () => {
    const list = degradedFiles();
    if (!list.length) return { ok: true, results: [], reason: '无只读保护中的数据文件' };
    const results = list.map(x => ({ file: x.file, ...recoverDegraded(x.file) }));
    const failed = results.filter(r => !r.ok);
    if (failed.length) return { ok: false, results, reason: failed.map(r => r.reason).join('；') };
    require('./log').warn('boot', 'degraded 数据文件已恢复（' + results.map(r => r.action).join(',') + '），重启重新加载');
    setTimeout(() => { try { app.relaunch(); } catch (e) {} app.quit(); }, 800);
    return { ok: true, restarting: true, results };
  });
  ipcMain.handle('settings:pickDir', async () => {
    // 不绑主窗口（窗口可能处于托盘隐藏状态导致对话框弹不出），用顶层对话框
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: '选择下载保存目录', defaultPath: settings.get().outDir });
    if (r.canceled || !r.filePaths.length) return { ok: false, reason: '已取消' };
    const dir = r.filePaths[0];
    const v = settings.validateDir(dir);
    if (!v.ok) return { ok: false, reason: '目录不可写：' + v.reason };
    const _oldDir = settings.get().outDir; const s = settings.set({ outDir: dir }); if (s._saveOk === false) return { ok: false, reason: '保存失败: ' + s._saveError };
    // 即时切换新任务的输出目录（运行中任务沿用开始时的目录）。
    // 注意：必须调模块级 configure（支持 outDir/proxy/minFreeMB 热更新），不能调实例 queue.configure/reconfigure——DownloadQueue 没有实例方法
    configure({ outDir: dir });
    library.configure({ outDir: dir, sourceGet: p => source.get(p), cacheFile: path.join(userData, 'library-cache.db'), driver: STORE_DRIVER }); try { source.remapOutDir(_oldDir, dir); } catch(e) {}
    return { ok: true, outDir: s.outDir };
  });
  // 网络代理（YouTube 等被墙站点必需）：即时生效于探针/下载引擎/订阅检查
  ipcMain.handle('settings:setProxy', async (e, { proxy }) => {
    const { applyEngineDownloadProxy } = ctx();
    let p = String(proxy || '').trim();
    try { const nu = new URL(p), ou = new URL(settings.get().proxy || '');
      if (p && !nu.username && ou.username && nu.host === ou.host) { nu.username = ou.username; nu.password = ou.password; p = nu.toString(); } } catch (e) {}
    if (p && !/^https?:\/\/\S+|^socks5:\/\/\S+/i.test(p)) return { ok: false, reason: '格式示例：http://127.0.0.1:7890 或 socks5://127.0.0.1:7890' };
    const _sr = settings.set({ proxy: p });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);   // 落盘失败不热生效（旧实现运行时改了、重启又变回去且 toast 谎报）
    configure({ proxy: p });
    require('./identify').setProxy(p);
    subs.setProxy(p);
    await applyEngineDownloadProxy(p);   // setProxy 落地后才回报生效
    let _pubProxy = p, _hasAuth = false;
    try { const u = new URL(p); if (u.username || u.password) { _hasAuth = true; u.password = ''; u.username = ''; _pubProxy = u.toString(); } } catch (e) {}   // P3：仅用户名（token 式凭据）同样剥除
    return { ok: true, proxy: _pubProxy, hasProxyAuth: _hasAuth };   // 回包不带代理凭据明文
  });
  // ===== MCP 设置（功能②；conf/recent/page/clear/export 五条读通道在 ipc_mcp.js）=====
  ipcMain.handle('settings:setMcp', (e, { on }) => settingsSaveResult(settings.set({ mcpOn: !!on }), { on: !!on }));
  ipcMain.handle('settings:setMcpTool', (e, { tool, on }) => { const name = String(tool || ''); if (!require('./mcp').TOOLS.some(t => t.name === name)) return { ok: false, reason: '未知 MCP 工具：' + name }; const tools = { ...(settings.get().mcpTools || {}), [name]: !!on }; return settingsSaveResult(settings.set({ mcpTools: tools }), { mcpTools: tools }); });
  // V07-08b 风控设置面板：夜间窗口/小时上限（校验走 riskguard.validateCfg 纯函数，与单测同源）
  ipcMain.handle('settings:setRiskCfg', (e, cfg = {}) => {
    const rg = require('./riskguard');
    const r = rg.validateCfg(cfg);
    if (!r.ok) return { ok: false, reason: r.reason };
    const sr = settings.set(r.patch);
    if (sr && sr._saveOk === false) return { ok: false, reason: '设置保存失败（' + String(sr.reason || '未知') + '）' };
    rg.applySettingsCfg(settings.get());   // 保存后即时生效：risk:state 摘要/面板立即反映新值（不等下轮检查）
    return { ok: true, patch: r.patch, risk: rg.summary() };
  });
  // V07-09 回收站保留期：0=永不自动清，1-3650 天；非法值拒绝（宁可不变更也不静默归一）
  ipcMain.handle('settings:setRecycleRetain', (e, { days } = {}) => {
    const n = Number(days);
    if (!Number.isInteger(n) || n < 0 || n > 3650) return { ok: false, reason: '保留期须为 0-3650 的整数天（0=永不自动清）' };
    const sr = settings.set({ recycleRetainDays: n });
    if (sr && sr._saveOk === false) return { ok: false, reason: '设置保存失败（' + String(sr.reason || '未知') + '）' };
    return { ok: true, days: n };
  });
}

module.exports = { configure: configure2, registerIpc, validHHMM };
