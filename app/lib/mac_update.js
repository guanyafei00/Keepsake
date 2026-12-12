// Mac 应用自更新 bundle 替换（夜审计引擎⑨）：
// 旧实现先把运行中 bundle rename 成 .old，再 ditto 新 bundle 到原路径；
// ditto 中途失败（磁盘满/权限/源损坏）时原路径已是半成品新 bundle，
// rename(.old → 原路径) 因目标非空必失败且被吞，界面谎报「已回滚」，
// 实际 /Applications 里躺着半成品、旧版只剩 .old。
// 现流程（staging 两段式）：
//   ① ditto 到同目录 staging（name.new-<ts>），失败只删 staging，旧版未动；
//   ② 校验 staging 结构（Contents/Info.plist + Contents/MacOS 非空）；
//   ③ rename 旧 bundle → .old-<ts>；rename staging → 原路径；
//      第二步失败则 rename .old 回原路径并核实结果，如实报告回滚成败。
// run(cmd,args) 可注入（单测假 ditto）；默认走 spawn_timeout（超时+排空）。
'use strict';
const fs = require('fs');
const path = require('path');
const { runSpawn } = require('./spawn_timeout');

async function defaultRun(cmd, args) {
  const r = await runSpawn(cmd, args, { timeoutMs: 10 * 60 * 1000 });
  if (r.code !== 0) throw new Error(cmd + ' exit ' + r.code + (r.timedOut ? '（超时）' : '')
    + (r.err ? '：' + String(r.err).trim().slice(-160) : ''));
}

function verifyBundle(dir, fsImpl) {
  const f = fsImpl || fs;
  try {
    if (!f.existsSync(path.join(dir, 'Contents', 'Info.plist'))) return false;
    const macos = path.join(dir, 'Contents', 'MacOS');
    return f.existsSync(macos) && f.readdirSync(macos).length > 0;
  } catch (e) { return false; }
}

// 返回 {ok:true, bak} 或 {ok:false, reason, rolledBack:boolean}
async function installMacBundle({ srcApp, bundle, run, fsImpl, now } = {}) {
  const f = fsImpl || fs;
  const doRun = typeof run === 'function' ? run : defaultRun;
  const ts = (now || Date.now)();
  const parent = path.dirname(bundle);
  const name = path.basename(bundle);
  const staging = path.join(parent, name + '.new-' + ts);
  const bak = path.join(parent, name + '.old-' + ts);
  const rmStaging = () => { try { f.rmSync(staging, { recursive: true, force: true }); } catch (e) {} };

  // ① staging 拷贝：失败/半成品只清 staging，运行中旧版原样不动
  try {
    await doRun('ditto', [srcApp, staging]);
  } catch (e) {
    rmStaging();
    return { ok: false, rolledBack: true, reason: '复制新版本失败（' + String(e.message || e).slice(0, 80) + '），当前版本未受影响' };
  }
  // ② 结构校验：ditto 报成功但产物残缺同样不替换
  if (!verifyBundle(staging, f)) {
    rmStaging();
    return { ok: false, rolledBack: true, reason: '新版本拷贝不完整（bundle 结构校验未过），当前版本未受影响' };
  }
  // ③ 两段 rename 替换（同卷 rename 原子）；旧版让位失败即中止
  try { f.renameSync(bundle, bak); }
  catch (e) {
    rmStaging();
    return { ok: false, rolledBack: true, reason: '无法移动当前应用（' + String(e.message || e).slice(0, 80) + '）——请确认应用在 /Applications 且未被磁盘工具锁定' };
  }
  try {
    f.renameSync(staging, bundle);
  } catch (e) {
    // 原路径此刻不存在，.old 可干净回滚；核实回滚结果、如实报告，不谎报
    let rolledBack = false;
    try { f.renameSync(bak, bundle); rolledBack = f.existsSync(bundle); } catch (e2) {}
    rmStaging();
    return { ok: false, rolledBack, bak: rolledBack ? undefined : bak,
      reason: rolledBack
        ? '替换新版本失败已回滚旧版（' + String(e.message || e).slice(0, 80) + '）'
        : '替换新版本失败且回滚未成功（' + String(e.message || e).slice(0, 80) + '）——旧版保留在 ' + bak + '，请手动改回 ' + name };
  }
  return { ok: true, bak };
}

module.exports = { installMacBundle, verifyBundle };
