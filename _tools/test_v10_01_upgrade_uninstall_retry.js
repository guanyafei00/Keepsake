#!/usr/bin/env node
// V10-01：升级时「卸载旧版失败 : 2」修复守卫（2027-01-02）
//
// 起因：用户升级 v0.9.0 时 NSIS 弹
//   "Failed to uninstall old application files. Please try running the installer again. : 2"
// 实测结论（见 docs/CHANGELOG.md v0.10 条目）：
//   - NSIS Rename 跨卷在本机可行（探针 D:\ → C:\ 成功；无修复对照组装 D 盘静默重装 exit 0）
//     → 跨卷不是原因，本脚本断言 nsh 里不再有按卷分支。
//   - 安装目录内文件被独占占用时，对照组安装器复现 exit 2、marker 残留
//     → 真因是「旧版文件被占用」，修法是在安装器/卸载器两侧清进程树 + 等待重试 + 中文指引。
// 本脚本锁住：install_paths.isInsideDir、installer.nsh 宏契约、应用接线、文档面。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ip = require(path.join(ROOT, 'app', 'lib', 'install_paths.js'));
let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('PASS | ' + name); }
  else { fail++; console.log('FAIL | ' + name + (detail ? ' | ' + detail : '')); }
};
const read = rel => { try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { return ''; } };
const cnt = (s, re) => (s.match(re) || []).length;

// ===== 一、install_paths.isInsideDir（模型目录落在安装目录内 → 告警）=====
ok('isInsideDir win: 安装目录内的子目录 → true', ip.isInsideDir('D:\\Programs\\Keepsake', 'D:\\Programs\\Keepsake\\models', { platform: 'win32' }) === true);
ok('isInsideDir win: 同前缀兄弟目录（Keepsake-Models）不算在内', ip.isInsideDir('D:\\Programs\\Keepsake', 'D:\\Programs\\Keepsake-Models', { platform: 'win32' }) === false);
ok('isInsideDir win: 相等也视为在内（大小写不敏感、尾斜杠忽略）', ip.isInsideDir('D:\\Programs\\Keepsake', 'd:\\programs\\keepsake\\', { platform: 'win32' }) === true);
ok('isInsideDir win: 空值不误判', ip.isInsideDir('', 'D:\\x', { platform: 'win32' }) === false && ip.isInsideDir('D:\\x', '', { platform: 'win32' }) === false);
ok('isInsideDir posix: 同前缀兄弟目录不算在内', ip.isInsideDir('/opt/ks', '/opt/ks2', { platform: 'linux' }) === false
  && ip.isInsideDir('/opt/ks', '/opt/ks/models', { platform: 'linux' }) === true);
ok('旧模块 update_paths.js 已移除（跨卷判断随误判一起下线）', !fs.existsSync(path.join(ROOT, 'app', 'lib', 'update_paths.js')));

// ===== 二、installer.nsh（安装器 / 卸载器钩子宏）=====
const nsh = read('app/build/installer.nsh');
{
  ok('nsh: app/build/installer.nsh 存在（electron-builder 默认 include 名命中 build/installer.nsh）', nsh.length > 0);
  ok('nsh: 定义 customRemoveFiles 与 customUnInstallCheck 两个宏',
    /!macro\s+customRemoveFiles/.test(nsh) && /!macro\s+customUnInstallCheck/.test(nsh)
    && cnt(nsh, /!macroend/g) === 2);
  ok('nsh: 不再按卷分支（无 StrCpy "$INSTDIR" 2 / cross-volume 残留；跨卷 Rename 实测可行）',
    !/StrCpy \$(R\d) "\$INSTDIR" 2/.test(nsh) && !/cross-?volume/i.test(nsh));

  // —— 卸载器侧 customRemoveFiles ——
  const rm = (nsh.split('!macro customRemoveFiles')[1] || '').split('!macroend')[0];
  ok('nsh[customRemoveFiles]: 搬运前 taskkill 清 Keepsake 进程树（/F /T /IM ${APP_EXECUTABLE_FILENAME}）',
    /taskkill\.exe" \/F \/T \/IM \$\{APP_EXECUTABLE_FILENAME\}/.test(rm));
  ok('nsh[customRemoveFiles]: 保留 ${isUpdated} 判定 + 两次 atomicRMDir（首次 + 等待重试）',
    /\$\{If\} \$\{isUpdated\}/.test(rm) && cnt(rm, /Call un\.atomicRMDir/g) === 2);
  ok('nsh[customRemoveFiles]: 失败后 Sleep 2000 再重试', /Sleep 2000/.test(rm));
  ok('nsh[customRemoveFiles]: 仍失败保留 restoreFiles + Abort 原逻辑',
    /Call un\.restoreFiles/.test(rm) && /Abort `Can't rename "\$INSTDIR" to "\$PLUGINSDIR\\old-install"\.`/.test(rm));
  ok('nsh[customRemoveFiles]: 结尾照旧 SetOutPath $TEMP + RMDir /r $INSTDIR',
    /SetOutPath \$TEMP[\s\S]*RMDir \/r \$INSTDIR/.test(rm));

  // —— 安装器侧 customUnInstallCheck ——
  const chk = (nsh.split('!macro customUnInstallCheck')[1] || '').split('!macroend')[0];
  ok('nsh[customUnInstallCheck]: 保留默认失败判定（IfErrors 0 +3 / $R0 != 0）与 SetErrorLevel 2 + Quit',
    /IfErrors 0 \+3/.test(chk) && /\$R0 != 0/.test(chk) && /SetErrorLevel 2/.test(chk) && /Quit/.test(chk));
  ok('nsh[customUnInstallCheck]: 自动补救最多 2 轮（计数器 < 2 回跳 + 标签 ks_uninstall_retry）',
    /StrCpy \$g_ksRetryCount 0/.test(chk) && /IntOp \$g_ksRetryCount \$g_ksRetryCount \+ 1/.test(chk)
    && /\$g_ksRetryCount < 2/.test(chk) && /ks_uninstall_retry:/.test(chk) && /Goto ks_uninstall_retry/.test(chk));
  ok('nsh[customUnInstallCheck]: 每轮 taskkill 进程树 + Sleep 2000 + 重新 Call uninstallOldVersion',
    /taskkill\.exe" \/F \/T \/IM \$\{APP_EXECUTABLE_FILENAME\}/.test(chk) && /Sleep 2000/.test(chk)
    && /Push "SHELL_CONTEXT"[\s\S]*?Call uninstallOldVersion/.test(chk));
  ok('nsh[customUnInstallCheck]: 仍失败弹中文重试框（MB_RETRYCANCEL / IDRETRY ks_uninstall_retry / /SD IDCANCEL）',
    /MB_RETRYCANCEL/.test(chk) && /IDRETRY ks_uninstall_retry/.test(chk) && /\/SD IDCANCEL/.test(chk));
  ok('nsh[customUnInstallCheck]: 文案给常见原因（占用/杀软）与处理步骤（退出 Keepsake / 重试 / 设置 → 应用卸载）',
    /无法自动卸载旧版/.test(chk) && /文件仍被占用/.test(chk) && /杀毒软件/.test(chk)
    && /完全退出 Keepsake/.test(chk) && /重试/.test(chk) && /设置 → 应用/.test(chk)
    && /数据不受影响/.test(chk));
  ok('nsh: Var g_ksRetryCount 声明一次且在宏外', /^Var g_ksRetryCount$/m.test(nsh) && cnt(nsh, /^Var g_ksRetryCount$/gm) === 1);

  // 宏内分支配平粗校验（真编译由 electron-builder 构建验证）
  ok('nsh: ${If}/${EndIf} 配平', cnt(nsh, /\$\{If\}/g) === cnt(nsh, /\$\{EndIf\}/g),
    'If=' + cnt(nsh, /\$\{If\}/g) + ' EndIf=' + cnt(nsh, /\$\{EndIf\}/g));
  ok('nsh: 每个 nsExec::Exec 都配 Pop（栈平衡）', cnt(nsh, /nsExec::Exec/g) === cnt(nsh, /^\s*Pop \$0$/gm));
  const pkg = JSON.parse(read('app/package.json'));
  ok('package.json: 未把 nsis.include 指到别处（靠默认 build/installer.nsh 命中）',
    !pkg.build.nsis.include && !(pkg.build.directories && pkg.build.directories.buildResources));
}

// ===== 三、应用接线（模型目录告警保留；跨卷拦截已撤）=====
{
  const mainSrc = read('app/main.js');
  ok('main.js: 不再有跨卷前缀拦截（无 appUpdateRisk / updateRisk / update_paths）',
    !/appUpdateRisk|updateRisk|update_paths/.test(mainSrc));
  const uiSrc = read('app/ui.js');
  ok('ui.js: 检查更新恢复「软件内安装」按钮（无 riskHtml 拦截）',
    /onclick="applyAppUpdate\(\)"[^\n]*软件内安装/.test(uiSrc) && !/riskHtml/.test(uiSrc));
  ok('ui.js: 模型目录告警渲染保留（asrPathsNote 的 modelsDirWarn + pickModelsDir 的 r.warn）',
    /d\.modelsDirWarn/.test(uiSrc) && /if \(r\.warn\) toast\(r\.warn/.test(uiSrc));
  const asrSrc = read('app/lib/ipc_asr.js');
  ok('ipc_asr.js: asr:models 返回 modelsDirWarn，走 install_paths.isInsideDir',
    /modelsDirWarn/.test(asrSrc) && /installPaths\.isInsideDir\(/.test(asrSrc)
    && /require\('\.\/install_paths'\)/.test(asrSrc));
  const setSrc = read('app/lib/ipc_settings.js');
  ok('ipc_settings.js: pickModelsDir 校验目标是否在安装目录内并返回 warn',
    /modelsDirInstallWarn/.test(setSrc) && /installPaths\.isInsideDir\(/.test(setSrc)
    && /require\('\.\/install_paths'\)/.test(setSrc));
}

// ===== 四、文档面（README / CHANGELOG）=====
{
  const rd = read('README.md');
  ok('README: 说明该报错的处置（退出 Keepsake 重试 / 手动卸载重装 / v0.10.0 起自动重试）',
    /Failed to uninstall old application files/.test(rd) && /占用/.test(rd)
    && /完全退出 Keepsake/.test(rd) && /手动卸载/.test(rd) && /v0\.10\.0/.test(rd));
  ok('README: 不再写「非系统盘跨盘必失败」', !/跨盘升级已修复|跨盘升级会被前置拦下|不支持跨盘升级/.test(rd));
  const ch = read('docs/CHANGELOG.md');
  ok('CHANGELOG: 记 V10-01 条目（报错原文 + 文件被占用真因 + 两侧修复 + 跨卷误判已推翻）',
    /V10-01/.test(ch) && /Failed to uninstall old application files/.test(ch)
    && /被[^。]{0,4}占用|占用/.test(ch) && /customUnInstallCheck/.test(ch) && /customRemoveFiles/.test(ch)
    && /跨卷/.test(ch));
  const mx = read('docs/PLATFORM_MATRIX.md');
  ok('PLATFORM_MATRIX: 自动更新一行不残留跨卷口径', !/跨卷升级已修复|跨盘/.test(mx));
}

console.log('----');
console.log('test_v10_01_upgrade_uninstall_retry: ' + pass + '/' + (pass + fail) + ' 通过');
process.exit(fail ? 1 : 0);
