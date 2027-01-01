// 本地转写（Whisper）+ 字幕域 IPC（S3 B2 从 main.js 原样迁出，2026-12-16）。
// asr:* 11 条 + srt:* 2 条通道 + 下载防并发状态 _asrDownloading/_asrCanceling
// （原 main.js 669-670 闭包 Set，仅在 handler 内读写——迁为模块内部状态）。
// 依赖：asr/settings/ai/fs 直 require；win/settingsSaveResult/insideOutDir/
// enqueueTranscribe/enqueueTranslate/enqueueBurn/asrQueue/toastMsg 走惰性 ctx（同 ipc_backfill 模式）。
'use strict';
const asr = require('./asr');
const asrEngines = require('./asr_engines');
const inappAssets = require('./inapp_assets');
const asrInstall = require('./asr_install');   // V08-01b 一键安装 Python 依赖（pip 白名单包，软件内完成）
const installPaths = require('./install_paths');   // 2027-01-02：模型目录在安装目录内 → 卸载会连模型一起删，需告警
const settings = require('./settings');
const ai = require('./ai');
const fs = require('fs');
const path = require('path');

let _getCtx = null;
function configure(getCtx) { _getCtx = getCtx; }
function ctx() {
  if (!_getCtx) throw new Error('ipc_asr 未 configure（main.js 启动序错误）');
  return _getCtx();
}

// 模型下载防双击并发状态（原 main.js 669-670）
const _asrDownloading = new Set();
const _asrCanceling = new Set();   // cancelDownload 关闭时 stream / 清理 .part 时被占用
// V09-07 自查：引擎模型/运行时取消只是 abort，旧下载 Promise 还要异步收尾（清 .part / _engineDownloads）。
// 记录 settle Promise，取消时等它真正结束再释放键——否则「取消后立刻重下」时旧 finally 会误删新任务键。
const _asrDownloadSettled = new Map();   // key -> Promise
let _asrInstalling = null;   // V08-01b 一键安装依赖进行中：{ id, cancel }（同一时刻只允许一个安装任务）

function registerIpc(ipcMain) {
  const { win, settingsSaveResult, asrQueue, toastMsg, dialog, app } = ctx();
  // V09-05：byEngine 按引擎分组给模型清单（内置引擎的模型由 asr.js 管；其余引擎的模型由引擎
  // 自己在 --models-dir 内管理，框架只给描述）。只是加字段，不新增 IPC 通道（基线 241 不变）。
  // V09-06：byEngineView 是「引擎级模型二级选框」的数据源——每引擎带清单 + 当前选中模型 id。
  // 2027-01-02：模型目录落在安装目录内时（卸载/覆盖安装会连模型一起删）返回告警文案，空串=无问题
  const modelsDirWarnOf = mdir => {
    try {
      const installDir = app.isPackaged ? path.dirname(process.execPath) : '';
      if (installDir && mdir && installPaths.isInsideDir(installDir, mdir)) {
        return '模型目录位于安装目录内（' + installDir + '）——卸载或覆盖安装会把模型一起删掉，建议改到安装目录之外，如 D:\\Keepsake-Models';
      }
    } catch (e) {}
    return '';
  };
  ipcMain.handle('asr:models', () => ({ models: asr.listModels(), byEngine: asr.modelsByEngine(), byEngineView: asr.engineModelsView(), mirrors: asr.MIRRORS, mirror: asr.getMirror(), activeModel: asr.anyModel(), engineReady: asr.engineReady(), modelsDir: asr.modelsDir() || '', defaultModelsDir: path.join(app.getPath('userData'), 'asr-models'), enginesDir: asr.enginesDir() || '', modelsDirWarn: modelsDirWarnOf(asr.modelsDir() || '') }));
  // V08-01：转写引擎适配器（多引擎探测/切换；设备回退说明在 enginesStatus 内）
  // opts.fresh=true：跳过 python 探测缓存重新检测（「重新检测」按钮 / pip 安装完成后用）
  ipcMain.handle('asr:engines', (e, opts) => asr.enginesStatus({ fresh: !!(opts && opts.fresh) }));
  ipcMain.handle('asr:setEngine', (e, { id }) => {
    const r = asr.setActiveEngine(id);
    if (!r || !r.ok) return { ok: false, reason: (r && r.reason) || '切换失败' };
    return { ok: true, active: r.engine, status: asr.enginesStatus() };
  });
  // V08：软件内导出两个 Python 插件脚本（faster-whisper / SenseVoice），不用去 GitHub 取
  ipcMain.handle('asr:exportPlugins', async () => {
    try {
      return await inappAssets.exportPlugins({
        enginesMod: asrEngines,
        dirs: asrEngines.pluginsDirs(),
        downloadsDir: app.getPath('downloads'),
        showOpenDialog: o => dialog.showOpenDialog(win, o),
      });
    } catch (err) { return { ok: false, reason: String((err && err.message) || err).slice(0, 200) }; }
  });
  // V08-01b：一键安装 Python 转写引擎依赖（pip install 白名单包；输出按行推送 asr:installLog）
  ipcMain.handle('asr:installDeps', (e, { id } = {}) => {
    if (_asrInstalling) return { ok: false, reason: '正在安装其它转写引擎依赖，请稍候' };
    if (!asrInstall.packagesFor(id)) return { ok: false, reason: '该引擎不支持一键安装依赖' };
    const job = asrInstall.installDeps({
      engineId: id, pythonCmd: asrEngines.pythonCommand(),
      onLine: line => { if (win && !win.isDestroyed()) win.webContents.send('asr:installLog', { id, line }); },
    });
    _asrInstalling = { id, cancel: job.cancel };
    return job.promise.then(r => {
      asrEngines.clearProbeCache();   // 安装结束后清缓存，下次 fresh 探测看到新依赖
      try { require('./diarize').clearProbeCache(); } catch (e) {}   // 说话人分离的 30s 探测缓存同步作废（否则立即点分离仍报未装 FunASR）
      if (r && r.ok) return { ok: true, id };
      if (r && r.canceled) return { ok: false, canceled: true, reason: '已取消安装' };
      const tailLine = String((r && (r.tail || '')) || '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' / ').slice(0, 300);
      const head = r && r.error ? r.error : (r && r.timedOut ? '安装超时' : 'pip 退出码 ' + (r && r.code));
      return { ok: false, reason: (head + (tailLine ? ' · ' + tailLine : '')).slice(0, 500) };
    }).finally(() => { _asrInstalling = null; });
  });
  ipcMain.handle('asr:installCancel', () => {
    if (!_asrInstalling) return { ok: false, reason: '当前没有安装任务' };
    try { _asrInstalling.cancel(); } catch (e) {}
    return { ok: true };
  });
  ipcMain.handle('asr:setMirror', (e, { id }) => { const _prev = asr.getMirror(); asr.setMirror(id); const _sr = settings.set({ asrMirror: asr.getMirror() }); if (_sr._saveOk === false) { asr.setMirror(_prev); return settingsSaveResult(_sr); } return { ok: true, mirror: asr.getMirror() }; });   // 镜像选择持久化，重启不再退回默认；落盘失败回滚运行时不谎报
  // 设默认转写模型（已下载的模型可互相切换）
  // V09-06：带 engine 参数时＝设置「该引擎当前用哪个模型」（引擎级二级选框），落盘 asrEngineModels；
  // 不带 engine 时是旧口径（内置 whisper-cpp 的 ggml 默认模型）。同一通道复用，不新增 IPC。
  ipcMain.handle('asr:setModel', (e, { id, engine } = {}) => {
    if (engine) {
      const r = asr.setEngineModel(engine, id);
      if (!r || !r.ok) return { ok: false, reason: (r && r.reason) || '设置失败' };
      return { ok: true, engine: r.engine, model: r.model, byEngineView: asr.engineModelsView() };
    }
    const ok = asr.setActive(id);
    return ok ? { ok: true, activeModel: asr.anyModel() } : { ok: false, reason: '该模型尚未下载或不存在' };
  });
  ipcMain.handle('asr:deleteModel', (e, { id, engine, runtime } = {}) => {
    // V09-07：带 engine 时＝删除「按引擎下载的模型」目录；带 runtime 时＝删除该原生引擎的运行时。
    // 复用同一通道（不新增 IPC，基线仍 241）。
    if (runtime && engine) return asr.deleteNativeRuntime(engine);
    if (engine) return asr.deleteEngineModel(engine, id);
    return asr.deleteModel(id);
  });
  ipcMain.handle('asr:download', (e, { id, engine, runtimeEngine } = {}) => {
    // 防双击并发下载（同一模型同时只允许一个下载任务
    // V09-06：带 engine 参数时＝按引擎下载该引擎的模型（多文件，逐文件 sha256 校验）
    //         带 runtimeEngine 参数时＝下载该原生引擎的运行时（sherpa-onnx npm 包，按可信哈希校验）
    const key = runtimeEngine ? ('rt:' + runtimeEngine) : (engine ? (engine + ':' + id) : id);
    if (_asrDownloading.has(key) || _asrCanceling.has(key)) return { ok: false, reason: '该模型正在下载或取消中' };
    _asrDownloading.add(key);
    const p = runtimeEngine
      ? asr.installNativeRuntime(runtimeEngine, { onProgress: pct => {
          if (win && !win.isDestroyed()) win.webContents.send('asr:downloadProgress', { id: runtimeEngine, engine: runtimeEngine, runtime: true, pct });
        } })
      : engine
        ? asr.downloadEngineModel(engine, id, { onProgress: pct => {
            if (win && !win.isDestroyed()) win.webContents.send('asr:downloadProgress', { id, engine, pct });
          } })
        : asr.downloadModel(id, pct => {
            if (win && !win.isDestroyed()) win.webContents.send('asr:downloadProgress', { id, pct });
          });
    let settled;
    settled = p.finally(() => {
      _asrDownloading.delete(key);
      if (_asrDownloadSettled.get(key) === settled) _asrDownloadSettled.delete(key);
    });
    _asrDownloadSettled.set(key, settled);
    return settled;
  });
  ipcMain.handle('asr:cancelDownload', async (e, { id, engine, runtimeEngine } = {}) => {
    // V09-07：取消的并发键必须与 asr:download 完全一致（此前下载用 'engine:id'/'rt:engine'
    // 而取消只用裸 id → 键对不上：取消无效，且 _asrDownloading 的键永不释放，
    // 该模型从此再也下不了，直到重启）。
    const key = runtimeEngine ? ('rt:' + runtimeEngine) : (engine ? (engine + ':' + id) : id);
    if (_asrCanceling.has(key)) return { ok: false };
    _asrCanceling.add(key);   // 必须先锁住同键；下载 Promise rejection 会先触发 finally 删除 downloading
    try {
      let ok = false;
      if (runtimeEngine) ok = asr.cancelNativeRuntimeDownload(runtimeEngine);
      else if (engine) ok = asr.cancelEngineModelDownload(engine, id);
      else ok = await asr.cancelDownload(id);
      // 等旧下载 Promise 真正 settle（带超时兜底），再释放键，避免竞态误删新任务
      const settled = _asrDownloadSettled.get(key);
      if (settled) await Promise.race([settled.catch(() => {}), new Promise(r => setTimeout(r, 4000))]);
      _asrDownloading.delete(key);
      return { ok };
    } finally {
      _asrCanceling.delete(key);   // 文件流已 close 且 .part 已清理后，才允许重新下载
    }
  });
  ipcMain.handle('asr:transcribe', (e, { filePath }) => {
    const { insideOutDir, enqueueTranscribe } = ctx();
    const resolved = insideOutDir(filePath);   // 只许转写下载目录内的媒体（防任意文件读取/CPU 滥用）
    if (!resolved) return { ok: false, reason: '只允许转写下载目录内的文件' };
    if (!fs.existsSync(resolved)) return { ok: false, reason: '文件不存在' };
    enqueueTranscribe(resolved, 'manual');
    return { ok: true };
  });
  // 阶段一：全组批量转写——组内每个未转写的音视频入串行队列（已有 .srt 的跳过）
  ipcMain.handle('asr:batch', (e, { paths }) => {
    const { insideOutDir, enqueueTranscribe } = ctx();
    let added = 0, skipped = 0;
    for (const p of (Array.isArray(paths) ? paths : [])) {
      const resolved = insideOutDir(p);
      if (!resolved || !fs.existsSync(resolved)) continue;
      if (!/\.(mp4|mkv|webm|mov|avi|flv|m4a|mp3|wav)$/i.test(resolved)) continue;
      if (asr.hasSubtitle(resolved)) { skipped++; continue; }   // 官方语言后缀字幕也算已有
      enqueueTranscribe(resolved, 'batch');
      added++;
    }
    if (added) toastMsg(`已加入批量转写队列：${added} 个文件（${skipped} 个已有字幕跳过），逐个处理中`);
    else toastMsg(skipped ? '该组全部文件都已有字幕' : '没有可转写的媒体文件');
    return { ok: true, added, skipped };
  });
  // 转写队列状态/控制：待转数、当前文件与进度；取消只作用于待转项，暂停不中断正在转的
  ipcMain.handle('asr:queueState', () => asrQueue.state());
  ipcMain.handle('asr:queuePause', (e, { paused }) => ({ ok: true, paused: asrQueue.setPaused(!!paused), state: asrQueue.state() }));
  ipcMain.handle('asr:queueCancel', (e, { id }) => ({ ok: asrQueue.cancel(Number(id)), state: asrQueue.state() }));
  // 阶段一：双语字幕——无 SRT 自动先转写，再分块翻译合成中英对照（走用户已配置的 AI key）
  ipcMain.handle('srt:translate', (e, { filePath }) => {
    const { insideOutDir, enqueueTranslate } = ctx();
    const resolved = insideOutDir(filePath);
    if (!resolved) return { ok: false, reason: '只允许处理下载目录内的文件' };
    if (!fs.existsSync(resolved)) return { ok: false, reason: '文件不存在' };
    if (!ai.ready()) return { ok: false, reason: '请先在设置页配置 AI 接口（翻译用），转写不受影响' };
    enqueueTranslate(resolved);
    return { ok: true };
  });
  // 阶段一：烧字幕——ffmpeg 硬字幕，优先双语版
  ipcMain.handle('srt:burn', (e, { filePath }) => {
    const { insideOutDir, enqueueBurn } = ctx();
    const resolved = insideOutDir(filePath);
    if (!resolved) return { ok: false, reason: '只允许处理下载目录内的文件' };
    if (!fs.existsSync(resolved)) return { ok: false, reason: '文件不存在' };
    enqueueBurn(resolved);
    return { ok: true };
  });
}

module.exports = { configure, registerIpc };
