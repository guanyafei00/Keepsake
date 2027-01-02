const { contextBridge, ipcRenderer } = require('electron');

// ===== GAP-07 修复（2026-12-07 会审定性）：事件通道单例绑定 =====
// 旧行为：15 个 on* 通道每次调用都裸挂 ipcRenderer.on，渲染端重复初始化会叠加监听器——
// 永久泄漏 + 一次推送 N 倍触发，且无任何取消手段。
// 新行为：①同通道重绑自动替换旧监听（幂等，永远恰好一个监听器）；
//        ②配套 off* 取消函数族，渲染端可显式解绑。
const _evBinds = new Map();   // channel -> { cb, listener }
function evBind(channel, cb, pick) {
  const prev = _evBinds.get(channel);
  if (prev) ipcRenderer.removeListener(channel, prev.listener);
  const listener = (e, d) => cb(pick ? pick(e, d) : d);
  _evBinds.set(channel, { cb, listener });
  ipcRenderer.on(channel, listener);
}
function evUnbind(channel, cb) {
  const prev = _evBinds.get(channel);
  if (prev && (!cb || prev.cb === cb)) {
    ipcRenderer.removeListener(channel, prev.listener);
    _evBinds.delete(channel);
  }
}

contextBridge.exposeInMainWorld('keepsake', {
  // UI v4：Win 自绘标题栏窗口控制
  winCtrl: (act) => ipcRenderer.invoke('win:ctrl', act),
  onTrayCheckAll: (cb) => evBind('tray:checkAll', cb),
  onTrayGotoUpdate: (cb) => evBind('tray:gotoUpdate', cb),
  probe: () => ipcRenderer.invoke('engine:probe'),
  checkUpdate: () => ipcRenderer.invoke('engine:checkUpdate'),
  aiPack: (filePath) => ipcRenderer.invoke('ai:pack', { filePath }),   // 功能⑤ 发给 AI：文字稿+关键帧进剪贴板
  mcpSet: (on) => ipcRenderer.invoke('settings:setMcp', { on }),
  mcpSetTool: (tool, on) => ipcRenderer.invoke('settings:setMcpTool', { tool, on }),   // 功能② MCP 总开关
  mcpConf: () => ipcRenderer.invoke('mcp:conf'),   // MCP 客户端配置片段（含 exe 路径）
  mcpRecent: () => ipcRenderer.invoke('mcp:recent'),   // C6 降级版：审计日志尾部最近调用
  mcpPage: () => ipcRenderer.invoke('mcp:page'),       // C6 页化：全量按天归组（5MB 上限）
  mcpClear: () => ipcRenderer.invoke('mcp:clear'),     // C6 页化：清空审计日志
  mcpExport: () => ipcRenderer.invoke('mcp:export'),   // C6 页化：导出 jsonl（另存对话框）
  settingsSetAutoSummary: (on) => ipcRenderer.invoke('settings:setAutoSummary', { on }),
  settingsSetReaderAiOutline: (on) => ipcRenderer.invoke('settings:setReaderAiOutline', { on }),   // V08-05 AI 写大纲标题/摘要开关（默认关）
  settingsSetAutoTagCfg: (cfg) => ipcRenderer.invoke('settings:setAutoTagCfg', cfg || {}),   // V08-06 自动标签/结构化笔记配置（开关/Prompt/单价）
  autotagStatus: (p) => ipcRenderer.invoke('autotag:status', p ? { path: p } : {}),   // V08-06 自动标签状态 + AI 用量
  autotagRun: (items, opts) => ipcRenderer.invoke('autotag:run', { ...(opts || {}), items }),   // V08-06 生成/重建（失败可重试）
  commentsFetch: (p, opts) => ipcRenderer.invoke('comments:fetch', { path: p, opts: opts || {} }),   // V09-08 抓取评论区（B站/YouTube）
  mobileState: () => ipcRenderer.invoke('mobile:state'),                       // V09-01 移动只读服务状态
  mobileSetOn: (on) => ipcRenderer.invoke('mobile:setOn', { on }),             // V09-01 开关（默认关）
  mobileRenewToken: (startAfter) => ipcRenderer.invoke('mobile:renewToken', { startAfter: !!startAfter }),   // V09-01 重置访问令牌（明文只返回一次）
  mobileSetBind: (bind) => ipcRenderer.invoke('mobile:setBind', { bind }),     // V09-01 绑定地址 loopback/lan（变更自动重启监听）
  syncState: () => ipcRenderer.invoke('sync:state'),                          // V09-03 同步目标状态（脱敏，不含 WebDAV 明文密码）
  syncConfigure: (patch) => ipcRenderer.invoke('sync:configure', { patch: patch || {} }),   // V09-03 保存同步目标
  syncRun: (opts) => ipcRenderer.invoke('sync:run', { opts: opts || {} }),     // V09-03 立即同步一次
  settingsSetOcr: (on) => ipcRenderer.invoke('settings:setOcr', { on }),   // V08-03a 截图/封面 OCR 开关   // 归档后自动 AI 总结（默认关）
  settingsSetDiarize: (on) => ipcRenderer.invoke('settings:setDiarize', { on }),   // V08-03b 说话人分离开关（默认关）
  settingsSetPluginsBuiltinOnly: (on) => ipcRenderer.invoke('settings:setPluginsBuiltinOnly', { on }),   // V10-03 仅随包插件开关（禁用用户覆盖，一键回退）
  bridgeState: () => ipcRenderer.invoke('bridge:state'),           // 功能① D1 浏览器插件桥
  bridgePairToken: () => ipcRenderer.invoke('bridge:pairToken'),
  bridgeRevoke: () => ipcRenderer.invoke('bridge:revoke'),
  bridgeSetOn: (on) => ipcRenderer.invoke('bridge:setOn', { on }),
  bridgeDownloadExt: () => ipcRenderer.invoke('bridge:downloadExt'),   // V08：软件内保存浏览器插件包（zip）
  applyUpdate: (engine, channel, allowDowngrade) => ipcRenderer.invoke('engine:applyUpdate', { engine, channel: channel || 'stable', allowDowngrade: allowDowngrade === true }),   // R1.6 url/哈希以主进程清单为准；allowDowngrade 仅回退确认后显式传
  pickLocalEngine: (engine) => ipcRenderer.invoke('engine:pickLocal', { engine }),
  strategySnapshot: () => ipcRenderer.invoke('strategy:snapshot'),
  strategyRefresh: () => ipcRenderer.invoke('strategy:refresh'),
  strategyVersion: () => ipcRenderer.invoke('strategy:version'),
  identify: (url, timeoutMs) => ipcRenderer.invoke('link:identify', url, timeoutMs),
  confirmCard: (url, meta) => ipcRenderer.invoke('link:confirmCard', { url, meta }),   // #41 确认卡片数据组装（主进程纯函数 + 封面转 dataURL）
  markClipboardSelf: (url) => ipcRenderer.invoke('clipboard:markSelf', { url }),       // app 自己复制进剪贴板的 URL 标记（监听不提示）
  addTasks: (urls, opts) => ipcRenderer.invoke('queue:add', { urls, opts }),
  cancel: (id) => ipcRenderer.invoke('queue:cancel', { id }),
  retry: (id) => ipcRenderer.invoke('queue:retry', { id }),
  ignoreTask: (id) => ipcRenderer.invoke('queue:ignore', { id }),             // 忽略此条：入黑名单，订阅追新不再重推
  prioritize: (id) => ipcRenderer.invoke('queue:prioritize', { id }),         // 插队：下一个并发空位立即执行
  gracefulStop: (on) => ipcRenderer.invoke('queue:gracefulStop', { on }),     // 优雅停止：不再接新，已开始的跑完
  gracefulState: () => ipcRenderer.invoke('queue:gracefulState'),
  ignoredList: () => ipcRenderer.invoke('queue:ignoredList'),
  unignore: (url) => ipcRenderer.invoke('queue:unignore', { url }),           // 解除忽略：恢复可入队
  engineState: () => ipcRenderer.invoke('queue:engineState'),                 // 引擎就绪态（真实磁盘探测）
  removeTask: (id) => ipcRenderer.invoke('queue:remove', { id }),
  clearFinished: () => ipcRenderer.invoke('queue:clearFinished'),
  snapshot: () => ipcRenderer.invoke('queue:snapshot'),
  resumeInterrupted: () => ipcRenderer.invoke('queue:resumeInterrupted'),     // #39 一键恢复中断任务
  dismissInterrupted: () => ipcRenderer.invoke('queue:dismissInterrupted'),   // #39 忽略中断提示（清除标记）
  outDir: () => ipcRenderer.invoke('app:outDir'),
  subsList: () => ipcRenderer.invoke('subs:list'),
  subsGetStatus: () => ipcRenderer.invoke('subs:getStatus'),
  storageGetDownloadCapacity: () => ipcRenderer.invoke('storage:getDownloadCapacity'),
  subsAdd: (url, name, maxBackfill) => ipcRenderer.invoke('subs:add', { url, name, maxBackfill }),
  subsRemove: (id) => ipcRenderer.invoke('subs:remove', { id }),
  subsCheck: (id, bypass) => ipcRenderer.invoke('subs:check', { id, bypass: !!bypass }),
  openSubUrl: (id) => ipcRenderer.invoke('subs:openUrl', { id }),
  openLibSource: (filePath) => ipcRenderer.invoke('lib:openSource', { filePath }),
  archiveGetByPath: (filePath) => ipcRenderer.invoke('archive:getByPath', { filePath }),   // A2：归档清单五问
  archiveReadText: (filePath) => ipcRenderer.invoke('archive:readText', { filePath }),   // 08 文稿页签正文（只读）
  subsCheckPreview: () => ipcRenderer.invoke('subs:checkPreview'),   // R2：全部同步预览
  riskSummary: () => ipcRenderer.invoke('risk:summary'),             // R4：账号风险摘要
  riskClearDayCool: (host) => ipcRenderer.invoke('risk:clearDayCool', { host }),
  subsResume: (id) => ipcRenderer.invoke('subs:resume', { id }),
  subsBackfill: (id) => ipcRenderer.invoke('subs:backfill', { id }),
  subsOpenFolder: (id) => ipcRenderer.invoke('subs:openFolder', { id }),
  subsGoneFiles: (id) => ipcRenderer.invoke('subs:goneFiles', { id }),
  subsExportGone: () => ipcRenderer.invoke('subs:exportGone'),
  subsSetKw: (id, kw) => ipcRenderer.invoke('subs:setKw', { id, kw }),
  subsUpdate: (id, patch) => ipcRenderer.invoke('subs:update', { id, patch }),
  textSearch: (q, limit) => ipcRenderer.invoke('text:search', { q, limit }),
  // 知识库（2026-12-27 P1-P2）：问答 / 笔记清单 / 生成单条笔记 / 一键整理
  kbAsk: (q, k) => ipcRenderer.invoke('kb:ask', { q, k }),
  kbNotes: () => ipcRenderer.invoke('kb:notes'),
  kbNoteRun: (p) => ipcRenderer.invoke('kb:note:run', { p }),
  kbNotesGenerateAll: () => ipcRenderer.invoke('kb:notes:generateAll'),
  // V07.1 知识库对接（Obsidian 目录直连 / IMA / Notion / 导出 zip）
  kbSyncGet: () => ipcRenderer.invoke('kb:sync:get'),
  kbSyncSet: (cfg) => ipcRenderer.invoke('kb:sync:set', cfg || {}),
  kbSyncPickDir: () => ipcRenderer.invoke('kb:sync:pickDir'),
  kbSyncTest: (channel) => ipcRenderer.invoke('kb:sync:test', { channel }),
  kbSyncPush: () => ipcRenderer.invoke('kb:sync:push'),
  kbSyncExportZip: () => ipcRenderer.invoke('kb:sync:exportZip'),
  healthGet: () => ipcRenderer.invoke('health:get'),
  healthRun: (opts) => ipcRenderer.invoke('health:run', opts || {}),
  healthExport: () => ipcRenderer.invoke('health:export'),
  healthSetIgnore: (p, on) => ipcRenderer.invoke('health:ignore', { p, on }),
  onHealthProgress: (cb) => ipcRenderer.on('health:progress', (_e, p) => { try { cb(p); } catch (err) {} }),
  // V07-06 导出/导入
  exportRun: (kind) => ipcRenderer.invoke('export:run', { kind }),
  importRun: (kind) => ipcRenderer.invoke('import:run', { kind }),
  tagsData: () => ipcRenderer.invoke('tags:data'),
  tagsQuery: (filter) => ipcRenderer.invoke('tags:query', filter),
  tagsMutate: (op, args) => ipcRenderer.invoke('tags:mutate', { op, args }),
  // V07-08 风控
  riskState: () => ipcRenderer.invoke('risk:state'),
  riskResume: () => ipcRenderer.invoke('risk:resume'),
  libSummarize: (key, paths) => ipcRenderer.invoke('lib:summarize', { key, paths: Array.isArray(paths) ? paths : [] }),
  settingsExport: (opts) => ipcRenderer.invoke('settings:export', opts || {}),
  settingsImport: () => ipcRenderer.invoke('settings:import'),
  settingsSetMinFree: (mb) => ipcRenderer.invoke('settings:setMinFree', { mb }),
  settingsSetRiskCfg: (cfg) => ipcRenderer.invoke('settings:setRiskCfg', cfg || {}),   // V07-08b 夜间窗口/小时上限
  // V07-09 应用回收站
  recycleList: () => ipcRenderer.invoke('recycle:list'),
  recycleRestore: (id) => ipcRenderer.invoke('recycle:restore', { id }),
  recycleRemoveForever: (id) => ipcRenderer.invoke('recycle:removeForever', { id }),
  recyclePurgeExpired: () => ipcRenderer.invoke('recycle:purgeExpired'),
  recycleSetNoRedownload: (id, on) => ipcRenderer.invoke('recycle:setNoRedownload', { id, on: on === true }),   // V08-E1 删除记忆（不再下载）
  diagExport: () => ipcRenderer.invoke('diag:export'),   // V07-10c 一键脱敏诊断包
  settingsSetRecycleRetain: (days) => ipcRenderer.invoke('settings:setRecycleRetain', { days }),
  settingsSetQueue: (max, rate) => ipcRenderer.invoke('settings:setQueue', { max, rate }),
  settingsSetBackfillParallel: (n) => ipcRenderer.invoke('settings:setBackfillParallel', { n }),
  libTrash: (filePath) => ipcRenderer.invoke('lib:trash', { filePath }),
  libTrashGroup: (key) => ipcRenderer.invoke('lib:trashGroup', { key }),
  libraryScan: () => ipcRenderer.invoke('library:scan'),
  libraryMakeCbz: (p) => ipcRenderer.invoke('library:makeCbz', { p }),   // #37 媒体库一键成册（散图目录 → .cbz 漫画册）
  articleOpen: (filePath) => ipcRenderer.invoke('article:open', { filePath }),     // 文章引擎：浏览器打开本地存档
  articleRecheck: (filePath) => ipcRenderer.invoke('article:recheck', { filePath }), // 文章引擎：重新检查原文（删帖/编辑检测）
  openFolder: (p) => ipcRenderer.invoke('app:openFolder', p),
  openFileLocal: (p) => ipcRenderer.invoke('app:openFile', p),   // 直接打开本地文件（媒体库点卡即看）
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  aiGetConfig: () => ipcRenderer.invoke('ai:getConfig'),
  aiSaveConfig: (cfg) => ipcRenderer.invoke('ai:saveConfig', cfg),
  aiRun: (p, task) => ipcRenderer.invoke('ai:run', { p, task }),
  aiFetchModels: () => ipcRenderer.invoke('ai:fetchModels'),
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  recoverDegraded: () => ipcRenderer.invoke('settings:recoverDegraded'),   // P2 数据文件只读保护恢复+重启
  settingsPickDir: () => ipcRenderer.invoke('settings:pickDir'),
  settingsSetProxy: (proxy) => ipcRenderer.invoke('settings:setProxy', { proxy }),
  settingsSetCookieBrowser: (b) => ipcRenderer.invoke('settings:setCookieBrowser', { b }),
  settingsSetBiliLine: (l) => ipcRenderer.invoke('settings:setBiliLine', { line: l }),
  settingsSetCbz: (on) => ipcRenderer.invoke('settings:setCbz', { on }),
  settingsSetMediaLib: (on) => ipcRenderer.invoke('settings:setMediaLib', { on }),   // 媒体库兼容模式（批次⑥）
  settingsSetDanmaku: (on) => ipcRenderer.invoke('settings:setDanmaku', { on }),   // B站弹幕转 ASS（批次⑦）
  settingsSetNotifyRemote: (cfg) => ipcRenderer.invoke('settings:setNotifyRemote', cfg),   // 2026-12-04 通知渠道增强
  notifyTestPush: () => ipcRenderer.invoke('notify:testPush'),
  // V07-01 W2：备份中心（backup:* 六通道 + 进度事件）
  backupSetConfig: (cfg) => ipcRenderer.invoke('backup:setConfig', cfg || {}),
  backupPickDir: (purpose) => ipcRenderer.invoke('backup:pickDir', { purpose }),
  backupCreate: (opts) => ipcRenderer.invoke('backup:create', opts || {}),
  backupList: (opts) => ipcRenderer.invoke('backup:list', opts || {}),
  backupVerify: (backupDir) => ipcRenderer.invoke('backup:verify', { backupDir }),
  backupRestore: (opts) => ipcRenderer.invoke('backup:restore', opts || {}),
  onBackupProgress: (cb) => evBind('backup:progress', cb),
  offBackupProgress: (cb) => evUnbind('backup:progress', cb),
  // V07-02 W3：存储治理（storage:* 四通道）
  storageUsage: () => ipcRenderer.invoke('storage:usage'),
  storageCleanupPreview: (rule) => ipcRenderer.invoke('storage:cleanupPreview', rule || {}),
  storageCleanup: (rule, confirm, paths, opts) => ipcRenderer.invoke('storage:cleanup', { rule: rule || {}, confirm: confirm === true, paths: Array.isArray(paths) ? paths : undefined, noRedownload: !!(opts && opts.noRedownload) }),
  storageSetProtected: (add, remove) => ipcRenderer.invoke('storage:setProtected', { add: add || [], remove: remove || [] }),
  settingsSetStorageQuota: (mb) => ipcRenderer.invoke('settings:setStorageQuota', { mb }),
  settingsSetAutoSubtitle: (on) => ipcRenderer.invoke('settings:setAutoSubtitle', { on }),   // 自动字幕总开关（S2）
  settingsSetSrtKeep: (keep) => ipcRenderer.invoke('settings:setSrtKeep', { keep }),   // 双语字幕保留选项
  settingsSetUi: (ui) => ipcRenderer.invoke('settings:setUi', ui),   // U6 外观（theme/accent/layout）
  appVersion: () => ipcRenderer.invoke('app:version'),
  appCheckUpdate: () => ipcRenderer.invoke('app:checkUpdate'),
  appApplyUpdate: (url, sha256) => ipcRenderer.invoke('app:applyUpdate', { url, sha256 }),
  setUpdateUrl: (url) => ipcRenderer.invoke('settings:setUpdateUrl', { url }),
  setEngineAuto: (on) => ipcRenderer.invoke('settings:setEngineAuto', { on }),
  setDownloadSource: (mode) => ipcRenderer.invoke('settings:setDownloadSource', { mode }),
  mirrorStatus: () => ipcRenderer.invoke('settings:mirrorStatus'),
  probeMirrors: () => ipcRenderer.invoke('settings:probeMirrors'),
  setAutoStart: (on) => ipcRenderer.invoke('settings:setAutoStart', { on }),
  setNotify: (o) => ipcRenderer.invoke('settings:setNotify', o),
  setClipboardWatch: (on) => ipcRenderer.invoke('settings:setClipboard', { on }),
  settingsSetClipboardWatch: (on) => ipcRenderer.invoke('settings:setClipboard', { on }),   // 别名：与 settingsSetXxx 命名族一致（index.html 调用名），两写法等价
  onClipboardUrl: (cb) => evBind('clipboard:url', cb),
  offClipboardUrl: (cb) => evUnbind('clipboard:url', cb),
  onToast: (cb) => evBind('toast:event', cb),
  offToast: (cb) => evUnbind('toast:event', cb),
  cookieInfo: () => ipcRenderer.invoke('cookie:info'),
  cookieImport: () => ipcRenderer.invoke('cookie:import'),
  cookieOpenDir: () => ipcRenderer.invoke('cookie:openDir'),
  cookieState: () => ipcRenderer.invoke('cookie:state'),
  cookieReadBrowser: () => ipcRenderer.invoke('cookie:readBrowser'),
  pixivLogin: () => ipcRenderer.invoke('pixiv:login'),
  pixivState: () => ipcRenderer.invoke('pixiv:state'),
  pixivLogout: () => ipcRenderer.invoke('pixiv:logout'),
  asrModels: () => ipcRenderer.invoke('asr:models'),
  asrEngines: (fresh) => ipcRenderer.invoke('asr:engines', { fresh: !!fresh }),
  asrSetEngine: (id) => ipcRenderer.invoke('asr:setEngine', { id }),
  asrExportPlugins: () => ipcRenderer.invoke('asr:exportPlugins'),   // V08：导出两个 Python 插件脚本（.py）
  // V08-01b：一键安装 Python 引擎依赖（pip install 固定包列表，软件内完成）
  asrInstallDeps: (id) => ipcRenderer.invoke('asr:installDeps', { id }),
  asrInstallCancel: () => ipcRenderer.invoke('asr:installCancel'),
  onAsrInstallLog: (cb) => evBind('asr:installLog', cb),
  offAsrInstallLog: (cb) => evUnbind('asr:installLog', cb),
  asrSetMirror: (id) => ipcRenderer.invoke('asr:setMirror', { id }),
  // V08-01 遗留：模型下载目录选择/重置（opts.reset / opts.dir / opts.move 供测试直连；正常只传空对象弹系统目录框）
  pickModelsDir: (opts) => ipcRenderer.invoke('settings:pickModelsDir', opts || {}),
  // V09-06：engine 非空＝按引擎下载/选择该引擎的模型（引擎级二级选框）；runtimeEngine 非空＝下载该原生引擎的运行时；不传＝旧口径（内置 ggml 模型）
  asrDownload: (id, engine, runtimeEngine) => ipcRenderer.invoke('asr:download', { id, engine: engine || '', runtimeEngine: runtimeEngine || '' }),
  asrCancelDownload: (id, engine, runtimeEngine) => ipcRenderer.invoke('asr:cancelDownload', { id, engine: engine || '', runtimeEngine: runtimeEngine || '' }),
  asrSetModel: (id, engine) => ipcRenderer.invoke('asr:setModel', { id, engine: engine || '' }),
  asrDeleteModel: (id, engine, runtime) => ipcRenderer.invoke('asr:deleteModel', { id, engine: engine || '', runtime: !!runtime }),
  asrTranscribe: (filePath) => ipcRenderer.invoke('asr:transcribe', { filePath }),
  asrBatch: (paths) => ipcRenderer.invoke('asr:batch', { paths }),
  asrQueueState: () => ipcRenderer.invoke('asr:queueState'),
  asrQueuePause: (paused) => ipcRenderer.invoke('asr:queuePause', { paused }),
  asrQueueCancel: (id) => ipcRenderer.invoke('asr:queueCancel', { id }),
  // V08-02 字幕工作台（草稿/导出/术语表/AI 润色与翻译）
  subOpen: (filePath) => ipcRenderer.invoke('sub:open', { filePath }),
  subSaveDraft: (srtPath, cues) => ipcRenderer.invoke('sub:saveDraft', { srtPath, cues }),
  subExport: (srtPath, cues, mode) => ipcRenderer.invoke('sub:export', { srtPath, cues, mode }),
  subDiscardDraft: (srtPath) => ipcRenderer.invoke('sub:discardDraft', { srtPath }),
  subGlossaryGet: () => ipcRenderer.invoke('sub:glossaryGet'),
  subGlossarySet: (terms) => ipcRenderer.invoke('sub:glossarySet', { terms }),
  subAiPolish: (cues, ids, glossary) => ipcRenderer.invoke('sub:aiPolish', { cues, ids, glossary }),
  subAiTranslate: (cues, ids) => ipcRenderer.invoke('sub:aiTranslate', { cues, ids }),
  // V08-03b 说话人标注/改名/自动分离
  subSpeakersGet: (filePath) => ipcRenderer.invoke('sub:speakersGet', { filePath }),
  subSpeakersRename: (filePath, id, name) => ipcRenderer.invoke('sub:speakersRename', { filePath, id, name }),
  subSpeakersSetCue: (filePath, cue, spk) => ipcRenderer.invoke('sub:speakersSetCue', { filePath, cue, spk }),
  subDiarize: (filePath) => ipcRenderer.invoke('sub:diarize', { filePath }),
  onSubSpeakersReady: (cb) => evBind('sub:speakersReady', cb),
  offSubSpeakersReady: (cb) => evUnbind('sub:speakersReady', cb),
  // V08-05 阅读器（时间戳大纲/高亮批注/Side 问答/截图/导出）
  readerOpen: (filePath) => ipcRenderer.invoke('reader:open', { filePath }),
  readerSaveNotes: (filePath, notes) => ipcRenderer.invoke('reader:saveNotes', { filePath, notes }),
  readerGenOutline: (filePath, cues, maxSegments) => ipcRenderer.invoke('reader:genOutline', { filePath, cues, maxSegments }),
  readerHlSave: (filePath, highlight) => ipcRenderer.invoke('reader:hlSave', { filePath, highlight }),
  readerHlDel: (filePath, id) => ipcRenderer.invoke('reader:hlDel', { filePath, id }),
  readerAsk: (filePath, question, cues, outline) => ipcRenderer.invoke('reader:ask', { filePath, question, cues, outline }),
  readerShot: (filePath, ms) => ipcRenderer.invoke('reader:shot', { filePath, ms }),
  readerExportHl: (filePath, title) => ipcRenderer.invoke('reader:exportHl', { filePath, title }),
  readerList: (kw) => ipcRenderer.invoke('reader:list', { kw }),
  // V08-04 感知去重（pHash 重复组；只提示不删文件）
  dedupScan: (opts) => ipcRenderer.invoke('dedup:scan', opts || {}),
  dedupStatus: () => ipcRenderer.invoke('dedup:status'),
  dedupList: () => ipcRenderer.invoke('dedup:list'),
  dedupAct: (groupId, action, primary) => ipcRenderer.invoke('dedup:act', { groupId, action, primary }),
  onDedupStatus: (cb) => evBind('dedup:status', cb),
  offDedupStatus: (cb) => evUnbind('dedup:status', cb),
  srtTranslate: (filePath) => ipcRenderer.invoke('srt:translate', { filePath }),
  srtBurn: (filePath) => ipcRenderer.invoke('srt:burn', { filePath }),
  onLibJob: (cb) => evBind('lib:job', cb),
  offLibJob: (cb) => evUnbind('lib:job', cb),
  onAsrProgress: (cb) => evBind('asr:progress', cb),
  offAsrProgress: (cb) => evUnbind('asr:progress', cb),
  onAsrPhase: (cb) => evBind('asr:phase', cb),
  offAsrPhase: (cb) => evUnbind('asr:phase', cb),
  onAsrDownloadProgress: (cb) => evBind('asr:downloadProgress', cb),
  offAsrDownloadProgress: (cb) => evUnbind('asr:downloadProgress', cb),
  onAsrDone: (cb) => evBind('asr:done', cb),
  offAsrDone: (cb) => evUnbind('asr:done', cb),
  onAsrQueue: (cb) => evBind('asr:queue', cb),
  offAsrQueue: (cb) => evUnbind('asr:queue', cb),
  onAsrError: (cb) => evBind('asr:error', cb),
  offAsrError: (cb) => evUnbind('asr:error', cb),
  openLogin: () => ipcRenderer.invoke('login:open'),
  loginState: () => ipcRenderer.invoke('login:state'),
  logout: () => ipcRenderer.invoke('login:logout'),
  // ===== #32 本土平台受控浏览器（视频号 / 小红书）=====
  openChannels: (url) => ipcRenderer.invoke('channels:open', { url }),            // 打开视频号持久化受控窗口（可带分享页初始 URL）
  channelsState: () => ipcRenderer.invoke('channels:state'),
  clearChannelsSession: () => ipcRenderer.invoke('channels:clearSession'),
  openXhs: (url) => ipcRenderer.invoke('xhs:open', { url }),          // 打开小红书持久化受控窗口（可带初始页面）
  xhsState: () => ipcRenderer.invoke('xhs:state'),
  clearXhsSession: () => ipcRenderer.invoke('xhs:clearSession'),
  openDouyin: (url) => ipcRenderer.invoke('douyin:open', { url }),    // 功能⑦：抖音受控窗（登录态与隐形捕获窗共享）
  openKuaishou: (url) => ipcRenderer.invoke('ks:open', { url }),     // 平台扩展：快手受控窗（登录态与订阅检查隐藏窗共享 persist:kuaishou）
  openZhihu: (url) => ipcRenderer.invoke('zhihu:open', { url }),     // 图文源扩展：知乎受控窗（登录态与订阅检查隐藏窗共享 persist:zhihu）
  douyinState: () => ipcRenderer.invoke('douyin:state'),
  clearDouyinSession: () => ipcRenderer.invoke('douyin:clearSession'),
  clearNativeSession: (site) => ipcRenderer.invoke('nativeSession:clear', { site }),  // 统一会话清理入口
  nativeState: (site) => ipcRenderer.invoke('nativeSession:state', { site }),  // 受控窗状态（窗口开/关+已捕获）
  addDirect: (payload) => ipcRenderer.invoke('queue:addDirect', { payload }),         // 归档载荷免嗅探直落入队
  // ===== M-A5 公众号追更 =====
  wereadLogin: () => ipcRenderer.invoke('weread:login'),               // 打开扫码登录窗口（阻塞至成功/关闭/超时）
  wereadState: () => ipcRenderer.invoke('weread:state'),               // 登录状态探针（loggedIn/nickname/expired/lastRenewalAt）
  wereadLogout: () => ipcRenderer.invoke('weread:logout'),             // 清除会话（分区 storage + state 文件）
  wereadSearch: (keyword) => ipcRenderer.invoke('weread:search', { keyword }),   // 搜索公众号候选 [{mpId,title}]
  wereadAdd: (p) => ipcRenderer.invoke('weread:add', p || {}),         // 添加公众号订阅（{mpId,url,name} 二选一路径）
  wereadClearExpired: () => ipcRenderer.invoke('weread:clearExpired'), // 手动确认已重新登录：清失效标记并立即补检
  // ===== 公众号历史回溯（公众平台后台路线）=====
  mpadminState: () => ipcRenderer.invoke('mpadmin:state'),
  mpadminLogin: () => ipcRenderer.invoke('mpadmin:login'),
  mpadminLogout: () => ipcRenderer.invoke('mpadmin:logout'),
  mpadminBackfill: (id) => ipcRenderer.invoke('mpadmin:backfill', { id }),
  mpadminBackfillPause: (id, paused) => ipcRenderer.invoke('mpadmin:backfillPause', { id, paused }),
  mpadminBackfillState: (id) => ipcRenderer.invoke('mpadmin:backfillState', { id }),
  onMpBackfillProgress: (cb) => evBind('mpadmin:progress', cb),
  offMpBackfillProgress: (cb) => evUnbind('mpadmin:progress', cb),
  onChannelsEvent: (cb) => evBind('channels:event', cb),
  offChannelsEvent: (cb) => evUnbind('channels:event', cb),
  onXhsEvent: (cb) => evBind('xhs:event', cb),
  offXhsEvent: (cb) => evUnbind('xhs:event', cb),
  onLibraryRefresh: (cb) => evBind('library:changed', cb, () => undefined),
  offLibraryRefresh: (cb) => evUnbind('library:changed', cb),
  onInterrupted: (cb) => evBind('queue:interrupted', cb),
  offInterrupted: (cb) => evUnbind('queue:interrupted', cb),   // #39 异常退出中断提示
  onQueue: (cb) => evBind('queue:snapshot', cb),
  offQueue: (cb) => evUnbind('queue:snapshot', cb),
  onQueueDelta: (cb) => evBind('queue:delta', cb),   // S5b：增量 {changed,removed}（全量快照恒保留兜底）
  offQueueDelta: (cb) => evUnbind('queue:delta', cb),
  onSubs: (cb) => evBind('subs:changed', cb),
  offSubs: (cb) => evUnbind('subs:changed', cb),
  onEngineProgress: (cb) => evBind('engine:progress', cb),
  offEngineProgress: (cb) => evUnbind('engine:progress', cb),
  onAppUpdateProgress: (cb) => evBind('app:update-progress', cb),
  offAppUpdateProgress: (cb) => evUnbind('app:update-progress', cb)
});
