#!/usr/bin/env node
// CI 打包冒烟专用：把 win-unpacked 测试副本的 EnableNodeCliInspectArguments
// fuse 翻回 true（仅此一位、仅 CI 构建出的 unpacked 副本，绝不碰出货包）。
//
// 为什么需要：生产配置 enableNodeCliInspectArguments=false（app/package.json
// electronFuses，防 --inspect 挂主进程调试器）。但 Playwright _electron.launch
// 固定以 --inspect=0 --remote-debugging-port=0 启动，并等 stdout 出现
// "Debugger listening on ws://..." 才返回；fuse 关闭时 Electron 静默吞掉
// --inspect，该行永不出现，launch 必然超时（2026-12-14 本地打包实测：
// inspect=off 无 Debugger 行、DevTools 行正常；翻回 on 后 Debugger 行出现）。
// 即打包冒烟与生产 fuse 天然冲突——不翻这一位，打包 E2E 永远红，且会掩盖
// 真正的打包故障（同批 grantFileProtocolExtraPrivileges=false 致 loadFile
// ERR_FILE_NOT_FOUND 就是被它挡在 launch 超时后面才发现的）。
// 翻位后其余 fuse（RunAsNode/NodeOptions 关、asar 完整性/OnlyLoadAppFromAsar
// 开、cookie 加密）与 asar 内容仍与出货包一致，冒烟结论对出货包成立；
// 唯一未覆盖的是 inspect fuse 本身，其生产值由 evals_bughunt_security
// 配置断言钉死为 false。
//
// 用法：node _tools/flip_inspect_fuse.js <Keepsake.exe 路径>
// @electron/fuses 是 electron-builder 的传递依赖（lockfile 锁定），从
// app/node_modules/app-builder-lib 的解析路径取，不新增直接依赖。
'use strict';
const fs = require('fs');
const path = require('path');

const exe = process.argv[2];
if (!exe || !fs.existsSync(exe)) {
  console.error('usage: node _tools/flip_inspect_fuse.js <packaged exe path>');
  process.exit(2);
}
const appDir = path.join(__dirname, '..', 'app');
const fusesPath = require.resolve('@electron/fuses', {
  paths: [path.join(appDir, 'node_modules', 'app-builder-lib'), appDir],
});
const { flipFuses, getCurrentFuseWire, FuseVersion, FuseV1Options } = require(fusesPath);

(async () => {
  const before = await getCurrentFuseWire(exe);
  const wire = w => [...Object.keys(FuseV1Options).filter(k => isNaN(Number(k)))]
    .map(k => k + '=' + String.fromCharCode(w[FuseV1Options[k]])).join(' ');
  console.log('[flip-inspect] before: ' + wire(before));
  await flipFuses(exe, {
    version: FuseVersion.V1,
    [FuseV1Options.EnableNodeCliInspectArguments]: true,
  });
  const after = await getCurrentFuseWire(exe);
  console.log('[flip-inspect] after:  ' + wire(after));
  if (String.fromCharCode(after[FuseV1Options.EnableNodeCliInspectArguments]) !== '1') {
    console.error('[flip-inspect] FAIL: EnableNodeCliInspectArguments 未翻为 1');
    process.exit(1);
  }
  console.log('[flip-inspect] OK（仅 CI 测试副本；出货包此 fuse 仍为 false）');
})().catch(e => { console.error('[flip-inspect] FAIL: ' + (e && e.message)); process.exit(1); });
