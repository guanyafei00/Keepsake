// V07-01 W2：备份与恢复 UI/接线静态契约测试（确定性、无 Electron、无网络；只读仓库文件）
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');
const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
const idx = read('app/index.html');
const ui = read('app/ui.js');
const pre = read('app/preload.js');
const main = read('app/main.js');
const ipcSettings = read('app/lib/ipc_settings.js');
const settings = read('app/lib/settings.js');
const baseline = read('_tools/ipc_channels_baseline.txt');
const testing = read('docs/TESTING.md');
const design = read('docs/system_design.md');
let n = 0; const ok = (c, m) => { assert(c, m); n++; };

// ---------- U1：index.html 备份卡 + 控件 + 通知事件 checkbox ----------
ok(/<h3>[\s\S]{0,160}备份与恢复[\s\S]{0,80}整库快照[\s\S]{0,40}<\/h3>/.test(idx), 'U1 备份与恢复卡标题');
// 迁移与磁盘保护卡（h3=「数据安全」，TITLE_MAP 标题为「迁移与磁盘保护」）之后、AI 文稿助理卡之前
ok(idx.indexOf('数据安全') > 0 && idx.indexOf('备份与恢复') > idx.indexOf('数据安全') && idx.indexOf('备份与恢复') < idx.indexOf('AI 文稿助理'), 'U1 备份卡在迁移与磁盘保护卡之后、AI 文稿助理卡之前');
for (const id of ['bkDirInput', 'bkPickBtn', 'bkKeepInput', 'bkIncMedia', 'bkIncAsr', 'bkIncThumbs', 'bkSaveBtn', 'bkNowBtn', 'bkRefreshBtn', 'bkPickPkgBtn', 'bkProg', 'bkProgBar', 'bkProgTxt', 'bkResult', 'bkEffective', 'bkList']) {
  ok(new RegExp('id="' + id + '"').test(idx), 'U1 控件存在 #' + id);
}
ok(/id="bkDirInput"[^>]*placeholder="留空使用默认：数据目录同级的 Keepsake-backups"/.test(idx), 'U1 备份目录 placeholder 写默认位置');
ok(/id="bkKeepInput"[^>]*type="number"[^>]*min="1"[^>]*max="30"[^>]*value="5"|id="bkKeepInput"[^>]*min="1"[^>]*max="30"[^>]*value="5"/.test(idx), 'U1 保留份数 number 1-30 默认 5');
ok(/onclick="pickBackupDir\(\)"/.test(idx), 'U1 bkPickBtn → pickBackupDir()');
ok(/onclick="saveBackupSettings\(\)"/.test(idx), 'U1 bkSaveBtn → saveBackupSettings()');
ok(/onclick="doBackupNow\(\)"/.test(idx), 'U1 bkNowBtn → doBackupNow()');
ok(/onclick="loadBackupList\(\)"/.test(idx), 'U1 bkRefreshBtn → loadBackupList()');
ok(/onclick="pickRestorePackage\(\)"/.test(idx), 'U1 bkPickPkgBtn → pickRestorePackage()');
// 三个包含开关都在 .row 内且带 label（initSettingToggles 用 closest('.row').querySelector('label') 取开关名）
for (const id of ['bkIncMedia', 'bkIncAsr', 'bkIncThumbs']) {
  const i = idx.indexOf('id="' + id + '"');
  const rowStart = idx.lastIndexOf('<div class="row"', i);
  ok(rowStart > 0 && idx.slice(rowStart, i).includes('<label>'), 'U1 #' + id + ' 在带 label 的 row 内（可 toggle 化）');
}
// 通知设置卡：推送事件 checkbox + 绑定 saveNotifyRemote；且只出现一次（防重复 id）
ok((idx.match(/id="nrEvBackupFailed"/g) || []).length === 1, 'U1 nrEvBackupFailed 唯一');
ok(/<input type="checkbox" id="nrEvBackupFailed" onchange="saveNotifyRemote\(\)">备份\/恢复失败<\/label>/.test(idx), 'U1 nrEvBackupFailed 绑定 saveNotifyRemote 且文案为备份/恢复失败');

// ---------- U2：ui.js 设置卡函数 + 向导状态机 + 注册 ----------
for (const fn of ['saveBackupSettings', 'pickBackupDir', 'loadBackupList', 'doBackupNow', 'verifyBackupUi', '_bkDirArg', '_bkWizardOpen', 'openRestoreWizard', 'pickRestorePackage', '_bkWizardVerify', '_bkWizardRender', 'wizardPickTarget', 'wizardSetAck', 'wizardStartRestore', 'wizardRetry', '_bkShowProg', '_bkProgPhase']) {
  ok(new RegExp('(async )?function ' + fn + '\\(|const ' + fn + ' =').test(ui), 'U2 ui.js 定义 ' + fn);
}
for (const m of ['backupSetConfig', 'backupPickDir', 'backupCreate', 'backupList', 'backupVerify', 'backupRestore', 'onBackupProgress']) {
  ok(ui.includes('window.keepsake.' + m), 'U2 ui.js 调用 window.keepsake.' + m);
}
ok(/backupPickDir\('backupRoot'\)/.test(ui), 'U2 选择备份目录用 purpose=backupRoot');
ok(/backupPickDir\('restoreSource'\)/.test(ui), 'U2 入口 B 用 purpose=restoreSource');
ok(/backupPickDir\('restoreTarget'\)/.test(ui), 'U2 向导选目标用 purpose=restoreTarget');
ok(/backupRestore\(\{ backupDir: w\.backupDir, targetUserDataDir: w\.targetDir, overwrite: true \}\)/.test(ui), 'U2 向导执行恢复带 overwrite:true');
ok(/if \(!w\.targetDir \|\| !w\.acked\)/.test(ui), 'U2 未选目标/未勾选不得开始恢复（函数闸）');
ok(/const ready = !!w\.targetDir && !!w\.acked && !w\.running;/.test(ui) && /id="bkRestoreGoBtn"[^']*' \+ \(ready \? '' : ' disabled'\)/.test(ui), 'U2 开始恢复按钮未就绪时 disabled');
ok(/所选文件夹将写入恢复数据；若文件夹非空，现有内容会先被移到同级的 <code>\.rollback-\*<\/code> 目录作为回滚点；不会覆盖当前正在使用的数据目录/.test(ui), 'U2 勾选确认文案（含回滚点与不覆盖当前数据目录）');
ok(ui.includes('恢复完成 ✓') && ui.includes('退出 Keepsake → 将当前数据目录改名保留 → 把恢复后的目录内容移到当前数据目录位置 → 重新启动。当前界面不会自动切换。'), 'U2 结果页：恢复完成 + 切换指引');
ok(/onclick="wizardRetry\(\)"[\s\S]{0,80}返回重试/.test(ui) && /function wizardRetry\(\)[\s\S]{0,160}w\.result = null/.test(ui), 'U2 失败可重试（wizardRetry 清 result 回第 2 步）');
ok(ui.includes('回滚点（原内容）') && ui.includes('归档目录回滚点'), 'U2 结果页展示回滚点路径');
ok(ui.includes('校验备份包') && ui.includes('复制到暂存区并复核') && ui.includes('建立回滚点') && ui.includes('轮转旧备份'), 'U2 进度 phase 中文映射');
ok(/if \(d && d\.phase === 'done'\) \{ wrap\.style\.display = 'none'; return; \}/.test(ui), 'U2 进度 done 隐藏');
ok(/esc\(/.test(ui.slice(ui.indexOf('function loadBackupList'), ui.indexOf('async function doBackupNow'))) && /esc\(w\.targetDir\)/.test(ui), 'U2 渲染路径/标签经 esc 转义');
ok(/if \(_bkBusy\) return;/.test(ui) && /_bkBusy = true; if \(btn\) btn\.disabled = true;/.test(ui) && /finally \{[\s\S]{0,120}_bkBusy = false; if \(btn\) btn\.disabled = false;/.test(ui), 'U2 立即备份防连点（禁用按钮 + 标志位在 finally 复位）');
// 分组/标题注册
ok(ui.includes("['set-backup', 'db', '备份与恢复', '整库快照']"), 'U2 SET_GROUPS 维护组登记 set-backup');
// 2026-12-27 v0.6.4 合入：设置三页制——set-backup/set-storage 归守护页 GUARD_SET_GROUPS「数据与保护」
ok(/const GUARD_SET_GROUPS = \[[\s\S]*?'set-backup'[\s\S]*?'set-storage'[\s\S]*?\]/.test(ui) && /items:\['set-downloads','set-storage','set-subs','set-data','set-backup','set-health','set-io'\]/.test(ui), '守护「数据与保护」items 含 set-backup/set-storage（V10-02 起 masonry 自动排布，无 columns 分列）');
// V07-02 W3：存储治理卡注册
ok(ui.includes("['set-storage', 'db', '存储治理', '配额 / 清理']"), 'W3 SET_GROUPS 维护组登记 set-storage');
ok(ui.includes("'set-storage':'存储治理'"), 'W3 TITLE_MAP 加 set-storage');
ok(ui.includes("'set-backup':'备份与恢复'"), 'U2 TITLE_MAP 加 set-backup');
// 设置回填与推送事件
ok(/_setVal\('bkDirInput', s\.backupDir \|\| ''\)/.test(ui), 'U2 loadSettings 回填 backupDir');
ok(/_setVal\('bkKeepInput', s\.backupRetentionCount !== undefined \? s\.backupRetentionCount : 5\)/.test(ui), 'U2 loadSettings 回填 backupRetentionCount');
for (const k of ['bkIncMedia', 'bkIncAsr', 'bkIncThumbs']) ok(new RegExp("_setChk\\('" + k + "', !!s\\.backupInclude" + ({ bkIncMedia: 'Media', bkIncAsr: 'Asr', bkIncThumbs: 'Thumbs' })[k] + "\\)").test(ui), 'U2 loadSettings 回填 ' + k);
ok(ui.includes("_setChk('nrEvBackupFailed', ev.backupFailed !== false)"), 'U2 loadSettings 回填 nrEvBackupFailed 默认开');
ok(ui.includes("backupFailed: $('nrEvBackupFailed').checked"), 'U2 saveNotifyRemote events 含 backupFailed');
ok(/for \(const id of \[[^\]]*'nrEvBackupFailed'[^\]]*\]\)/.test(ui), 'U2 nrEnableUi 禁用列表含 nrEvBackupFailed');
ok(/window\.keepsake\.onBackupProgress\(/.test(ui) && /if \(_bkWizard && _bkWizard\.running\)/.test(ui), 'U2 进度事件同时驱动设置卡与恢复向导');

// ---------- U3：preload 暴露 8 个备份方法 ----------
const calls = [['backupSetConfig', 'backup:setConfig'], ['backupPickDir', 'backup:pickDir'], ['backupCreate', 'backup:create'], ['backupList', 'backup:list'], ['backupVerify', 'backup:verify'], ['backupRestore', 'backup:restore']];
for (const [name, ch] of calls) ok(new RegExp(name + ':\\s*\\([^)]*\\)\\s*=>\\s*ipcRenderer\\.invoke\\(\\s*\'' + ch + '\'').test(pre), 'U3 preload ' + name + ' → ' + ch);
ok(/onBackupProgress:\s*\(cb\)\s*=>\s*evBind\('backup:progress',\s*cb\)/.test(pre) && /offBackupProgress:\s*\(cb\)\s*=>\s*evUnbind\('backup:progress',\s*cb\)/.test(pre), 'U3 preload onBackupProgress/offBackupProgress 走 evBind/evUnbind 绑定 backup:progress');
ok(/function evBind\(channel, cb, pick\)/.test(pre) && /ipcRenderer\.on\(channel/.test(pre) && /ipcRenderer\.removeListener\(channel/.test(pre), 'U3 evBind/evUnbind 底层为 ipcRenderer.on/removeListener');
// 契约：6 个 invoke 方法 + 1 对事件方法 = 8
ok((pre.match(/backup:[A-Za-z]+/g) || []).filter((v, i, a) => a.indexOf(v) === i).sort().join(',') === 'backup:create,backup:list,backup:pickDir,backup:progress,backup:restore,backup:setConfig,backup:verify', 'U3 preload 备份通道集合恰为 6 invoke + 1 事件');

// ---------- U4：main.js 接线 ----------
ok(/const backupMod = require\('\.\/lib\/ipc_backup'\);/.test(main), 'U4 main.js require ipc_backup');
ok(/backupMod\.configure\(\(\) => \(\{ win, dialog, userData, settings, toastMsg, notifyTray, pushEvent, log \}\)\)/.test(main), 'U4 main.js configure 注入依赖');
ok(/backupMod\.registerIpc\(ipcMain\);/.test(main), 'U4 main.js registerIpc');
ok(main.indexOf("backupMod.configure(") > main.indexOf('settingsMod.configure('), 'U4 backupMod.configure 在 settingsMod.configure 之后（settings 已就绪）');
ok(main.indexOf('backupMod.registerIpc(ipcMain);') > main.indexOf('settingsMod.registerIpc(ipcMain);'), 'U4 backupMod.registerIpc 在 settingsMod.registerIpc 之后');

// ---------- U5：通道基线 6 条备份通道 ----------
// 基线文件每行形如 ` backup:create'`（与 test_main_smoke.js 的采集格式一致），先归一化再比对
const blRaw = baseline.split(/\r?\n/).map(s => s.replace(/\r$/, '')).filter(s => s.length > 0);
ok(blRaw.length === 242, 'U5 基线总数 209→242（V10-03 +1）（v0.6.4 合入 +4 KB 通道；V07-04 +4 health:*；V07-06 +2 export:run/import:run；V07-07 +3 tags:data/query/mutate；V07-08 +2 risk:state/resume；V07-08b +1 settings:setRiskCfg；V07-09 +4 recycle:* +1 settings:setRecycleRetain；V07-10 +1 diag:export；V08-E1 +1 recycle:setNoRedownload；V07.1 +6 kb:sync:*；V08-01a +2 asr:engines/asr:setEngine；V08 应用内下载 +2 bridge:downloadExt/asr:exportPlugins；V08-01b +2 asr:installDeps/asr:installCancel；V08-02 字幕工作台 +8 sub:*；V08-03a +1 settings:setOcr；V08-03b +5 settings:setDiarize/sub:speakersGet/sub:speakersRename/sub:speakersSetCue/sub:diarize；V08-01 遗留 +1 settings:pickModelsDir；V08-05 阅读器 +8 reader:*；V08-05 续 +1 reader:list +1 settings:setReaderAiOutline；V08-06 +3 settings:setAutoTagCfg/autotag:status/autotag:run）+ 评论 1 + 手机访问 4 + 同步 3）');
ok(blRaw.includes(" asr:engines'"), 'U5 基线含 asr:engines');   // V08-01a
ok(blRaw.includes(" asr:setEngine'"), 'U5 基线含 asr:setEngine');   // V08-01a
ok(blRaw.includes(" diag:export'"), 'U5 基线含 diag:export');   // V07-10c
ok(blRaw.includes(" recycle:setNoRedownload'"), 'U5 基线含 recycle:setNoRedownload');   // V08-E1
for (const ch of ['health:run', 'health:get', 'health:export', 'health:ignore']) ok(blRaw.includes(" " + ch + "'"), 'U5 基线含 ' + ch);   // V07-04 W5
for (const ch of ['backup:create', 'backup:list', 'backup:pickDir', 'backup:restore', 'backup:setConfig', 'backup:verify']) ok(blRaw.includes(" " + ch + "'"), 'U5 基线含 ' + ch);
ok(blRaw.filter(x => x.includes('backup:')).length === 6, 'U5 基线备份通道恰 6 条');
for (const ch of ['storage:usage', 'storage:cleanupPreview', 'storage:cleanup', 'storage:setProtected', 'settings:setStorageQuota']) ok(blRaw.includes(" " + ch + "'"), 'U5 基线含 ' + ch);   // V07-02 W3
for (const ch of ['recycle:list', 'recycle:restore', 'recycle:removeForever', 'recycle:purgeExpired', 'settings:setRecycleRetain']) ok(blRaw.includes(" " + ch + "'"), 'U5 基线含 ' + ch);   // V07-09 回收站
ok(blRaw.includes(" recycle:setNoRedownload'"), 'U5 基线含 recycle:setNoRedownload');   // V08-E1 删除记忆
for (const ch of ['kb:sync:get', 'kb:sync:set', 'kb:sync:pickDir', 'kb:sync:test', 'kb:sync:push', 'kb:sync:exportZip']) ok(blRaw.includes(" " + ch + "'"), 'U5 基线含 ' + ch);   // V07.1 知识库对接

// ---------- U6：docs/TESTING.md 登记 2 新测试 ----------
ok(/\| `_tools\/test_ipc_backup\.js` \| unit \| 否 \| 否 \| [^|]+ \| 全平台 \| 秒级 \| 是 \|/.test(testing), 'U6 TESTING.md 登记 test_ipc_backup.js（unit/阻断=是）');
ok(/\| `_tools\/test_backup_ui_contract\.js` \| unit \| 否 \| 否 \| [^|]+ \| 全平台 \| 秒级 \| 是 \|/.test(testing), 'U6 TESTING.md 登记 test_backup_ui_contract.js（unit/阻断=是）');

// ---------- U7：settings / ipc_settings 层契约 ----------
ok(/events:\s*\[[^\]]*'backupFailed'[^\]]*\]|'backupFailed'/.test(ipcSettings), 'U7 ipc_settings 引用了 backupFailed 事件白名单');
for (const k of ['backupDir', 'backupRetentionCount', 'backupIncludeMedia', 'backupIncludeAsr', 'backupIncludeThumbs']) {
  const i = settings.indexOf('PUBLIC_KEYS');
  ok(settings.slice(i).includes("'" + k + "'"), 'U7 settings PUBLIC_KEYS 含 ' + k);
}
ok(/off:\(\)\s*=>|n\.r\.off|notifyRemote/.test(settings), 'U7 settings 结构自检');

// ---------- U8：system_design.md 文档化 ----------
for (const ch of ['backup:create', 'backup:list', 'backup:verify', 'backup:restore', 'backup:pickDir', 'backup:setConfig', 'backup:progress']) {
  ok(design.includes('`' + ch + '`'), 'U8 system_design.md 记录 ' + ch);
}

console.log(`backup ui contract: ${n} passed`);