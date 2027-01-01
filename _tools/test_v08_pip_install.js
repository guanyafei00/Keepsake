// V08-01b 一键安装 Python 转写依赖（先红后绿）：
//   ① 命令构造白名单（引擎 → 固定 pip 包列表，不接受任意包名/命令）
//   ② installDeps 注入 spawn 模拟：成功 / 非零退出 / 超时 / 取消 / 未知引擎拒绝
//   ③ runProcess 真实子进程：成功输出、非零退出、超时强杀
//   ④ 接线契约：IPC 2 新通道、preload、UI 按钮单引号 escAttr、基线 201
// 离线确定性：不跑真 pip、不联网。
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const { EventEmitter } = require('events');
const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};

// 假子进程：记录 kill 调用；由测试手动 emit 数据/关闭
function fakeSpawn(log) {
  const child = new EventEmitter();
  child.killed = false;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = (sig) => { child.killed = true; log.kills.push(sig || 'SIGTERM'); return true; };
  return child;
}

(async () => {
  const M = require('../app/lib/asr_install');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-pip-'));

  // ① 包列表与命令构造白名单
  await t('① 引擎白名单：faster-whisper / sensevoice 映射固定 pip 包；内置/未知/非法引擎一律拒绝', async () => {
    assert.ok(Array.isArray(M.packagesFor('faster-whisper')) && M.packagesFor('faster-whisper').includes('faster-whisper'));
    const sv = M.packagesFor('sensevoice');
    for (const p of ['funasr', 'torch', 'torchaudio', 'modelscope']) assert.ok(sv.includes(p), 'sensevoice 含 ' + p);
    for (const bad of ['whisper-cpp', '', null, undefined, 'nope', 'faster-whisper; rm -rf /', 'evil']) {
      assert.strictEqual(M.packagesFor(bad), null, '不应允许安装: ' + JSON.stringify(bad));
      assert.strictEqual(M.buildInstallCmd(bad, 'python'), null);
    }
    const c = M.buildInstallCmd('faster-whisper', 'python');
    assert.strictEqual(c.cmd, 'python');
    assert.deepStrictEqual(c.args.slice(0, 4), ['-m', 'pip', 'install', '--disable-pip-version-check']);
    assert.ok(c.args.includes('--no-input') && c.args.includes('faster-whisper'));
    assert.ok(!c.args.some(a => /[;&|`$><]/.test(a)), '参数中不得含 shell 元字符');
    // 自定义 python 路径原样作为 cmd（参数数组，不经 shell）
    assert.strictEqual(M.buildInstallCmd('sensevoice', 'C:\\Py\\python.exe').cmd, 'C:\\Py\\python.exe');
  });

  // ② installDeps 注入 spawn 模拟
  await t('② installDeps（模拟进程）：成功输出按行回调、被拆断的行重组、尾部含日志', async () => {
    const log = { kills: [], calls: [] };
    const lines = [];
    const r = M.installDeps({
      engineId: 'faster-whisper', pythonCmd: 'python', timeoutMs: 5000,
      spawnImpl: (cmd, args) => { log.calls.push({ cmd, args }); const c = fakeSpawn(log); setImmediate(() => {
        c.stdout.emit('data', Buffer.from('Collecting faster-whisper\nSuccessfully insta'));
        c.stdout.emit('data', Buffer.from('lled faster-whisper\n'));
        c.stderr.emit('data', Buffer.from('WARNING: pip root\n'));
        setTimeout(() => c.emit('close', 0), 10);
      }); return c; },
      onLine: s => lines.push(s),
    });
    assert.strictEqual(typeof r.promise.then, 'function');
    const res = await r.promise;
    assert.strictEqual(res.ok, true); assert.strictEqual(res.code, 0);
    assert.strictEqual(res.canceled, false); assert.strictEqual(res.timedOut, false);
    assert.ok(/Successfully installed faster-whisper/.test(res.tail), '尾部含完整输出: ' + res.tail);
    assert.ok(/WARNING: pip root/.test(res.tail), 'stderr 也进 tail');
    assert.ok(lines.includes('Collecting faster-whisper') && lines.includes('Successfully installed faster-whisper'), '按行回调（跨 chunk 重组）: ' + JSON.stringify(lines));
    assert.ok(log.calls.length === 1 && log.calls[0].args.includes('faster-whisper'));
  });

  await t('③ installDeps：非零退出 → ok:false + code + tail 含错误；不抛异常', async () => {
    const log = { kills: [] };
    const r = M.installDeps({
      engineId: 'sensevoice', pythonCmd: 'python', timeoutMs: 5000,
      spawnImpl: () => { const c = fakeSpawn(log); setImmediate(() => { c.stderr.emit('data', Buffer.from('ERROR: No matching distribution found for funasr\n')); c.emit('close', 1); }); return c; },
    });
    const res = await r.promise;
    assert.strictEqual(res.ok, false); assert.strictEqual(res.code, 1);
    assert.ok(/No matching distribution/.test(res.tail));
  });

  await t('④ installDeps 超时：强杀子进程、timedOut=true、ok:false、promise 不悬挂', async () => {
    const log = { kills: [] };
    let childRef = null;
    const r = M.installDeps({
      engineId: 'faster-whisper', pythonCmd: 'python', timeoutMs: 60,
      spawnImpl: () => { const c = fakeSpawn(log); childRef = c; setImmediate(() => c.stdout.emit('data', Buffer.from('Collecting ...\n'))); return c; },
    });
    const res = await r.promise;
    assert.strictEqual(res.timedOut, true); assert.strictEqual(res.ok, false);
    assert.strictEqual(childRef.killed, true, '超时必须 kill 子进程');
    assert.ok(log.kills.length >= 1 && /SIGKILL/.test(log.kills[0]));
  });

  await t('⑤ installDeps 取消：cancel() → killed + canceled=true + ok:false', async () => {
    const log = { kills: [] };
    const r = M.installDeps({
      engineId: 'faster-whisper', pythonCmd: 'python', timeoutMs: 60000,
      spawnImpl: () => { const c = fakeSpawn(log); return c; },
    });
    setTimeout(() => r.cancel(), 15);
    const res = await r.promise;
    assert.strictEqual(res.canceled, true); assert.strictEqual(res.ok, false);
    assert.ok(log.kills.length >= 1, '取消必须 kill 子进程');
    // 取消后重复 cancel 安全
    assert.doesNotThrow(() => r.cancel());
  });

  await t('⑥ installDeps 未知/内置引擎：直接失败且不启动任何子进程', async () => {
    let spawned = 0;
    for (const id of ['whisper-cpp', 'nope', '', undefined]) {
      const r = M.installDeps({ engineId: id, pythonCmd: 'python', spawnImpl: () => { spawned++; return fakeSpawn({ kills: [] }); } });
      const res = await r.promise;
      assert.strictEqual(res.ok, false); assert.ok(/不支持|未知/.test(res.error || ''), '给出拒绝原因: ' + (res.error || ''));
    }
    assert.strictEqual(spawned, 0, '白名单外引擎不得启动进程');
  });

  await t('⑦ spawn 报错（找不到 python 可执行文件）：ok:false + error 原因，不抛异常', async () => {
    const r = M.installDeps({
      engineId: 'faster-whisper', pythonCmd: 'python-not-exist-xyz', timeoutMs: 5000,
      spawnImpl: () => { const c = fakeSpawn({ kills: [] }); setImmediate(() => { const e = new Error('spawn python-not-exist-xyz ENOENT'); e.code = 'ENOENT'; c.emit('error', e); }); return c; },
    });
    const res = await r.promise;
    assert.strictEqual(res.ok, false);
    assert.ok(/ENOENT|找不到|Python/.test(res.error || ''), '错误透出: ' + (res.error || ''));
  });

  // ⑧ runProcess 真实子进程
  await t('⑧ runProcess 真实子进程：成功/非零退出/超时强杀 三条路径', async () => {
    const ok = await M.runProcess(process.execPath, ['-e', "console.log('hello-pip'); console.error('warn-pip');"]).promise;
    assert.strictEqual(ok.ok, true); assert.ok(/hello-pip/.test(ok.tail) && /warn-pip/.test(ok.tail), 'stdout+stderr 都收: ' + ok.tail);
    const bad = await M.runProcess(process.execPath, ['-e', "console.error('boom'); process.exit(3);"]).promise;
    assert.strictEqual(bad.ok, false); assert.strictEqual(bad.code, 3); assert.ok(/boom/.test(bad.tail));
    const t0 = Date.now();
    const slow = await M.runProcess(process.execPath, ['-e', "setInterval(()=>{}, 1000);"], { timeoutMs: 300 }).promise;
    assert.strictEqual(slow.timedOut, true); assert.strictEqual(slow.ok, false);
    assert.ok(Date.now() - t0 < 8000, '超时后及时结束: ' + (Date.now() - t0) + 'ms');
  });

  // ⑨ 接线契约
  await t('⑨ 契约：IPC 基线 201 含 asr:installDeps/asr:installCancel；preload 3 接口；ipc_asr 防重入 + 日志事件；UI 按钮单引号 escAttr + 取消', async () => {
    const base = src('_tools/ipc_channels_baseline.txt').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    assert.ok(base.includes("asr:installDeps'"), '基线含 asr:installDeps');
    assert.ok(base.includes("asr:installCancel'"), '基线含 asr:installCancel');
    assert.strictEqual(base.length, 241, '基线总数 220 + 阅读器 8 通道 + 评论 1 + 手机访问 4 + 同步 3）');

    const pre = src('app/preload.js');
    assert.ok(pre.includes("asrInstallDeps: (id) => ipcRenderer.invoke('asr:installDeps', { id })"), 'preload asrInstallDeps');
    assert.ok(pre.includes("asrInstallCancel: () => ipcRenderer.invoke('asr:installCancel')"), 'preload asrInstallCancel');
    assert.ok(/onAsrInstallLog:\s*\(cb\)\s*=>\s*evBind\('asr:installLog',\s*cb\)/.test(pre), 'preload onAsrInstallLog 单例绑定');
    assert.ok(/offAsrInstallLog:\s*\(cb\)\s*=>\s*evUnbind\('asr:installLog',\s*cb\)/.test(pre), 'preload offAsrInstallLog');

    const ipcAsr = src('app/lib/ipc_asr.js');
    assert.ok(/require\('\.\/asr_install'\)/.test(ipcAsr), 'ipc_asr require asr_install');
    assert.ok(/ipcMain\.handle\('asr:installDeps'/.test(ipcAsr), '注册 asr:installDeps');
    assert.ok(/ipcMain\.handle\('asr:installCancel'/.test(ipcAsr), '注册 asr:installCancel');
    assert.ok(/_asrInstalling/.test(ipcAsr) && /正在安装/.test(ipcAsr), '防重入：安装中再次调用直接拒绝');
    assert.ok(/asr:installLog/.test(ipcAsr), '安装日志推送 renderer');

    const ui = src('app/ui.js');
    assert.ok(/async function installAsrDeps\(/.test(ui), 'ui.js 定义 installAsrDeps');
    assert.ok(/async function cancelAsrDeps\(/.test(ui), 'ui.js 定义 cancelAsrDeps');
    assert.ok(/onclick="installAsrDeps\('\$\{escAttr\(e\.id\)\}'\)"/.test(ui), '安装按钮单引号包裹 escAttr');
    assert.ok(/onclick="cancelAsrDeps\(\)"/.test(ui), '取消按钮');
    assert.ok(/asrInstallDeps\(/.test(ui) && /asrInstallCancel\(/.test(ui), 'UI 调 preload 接口');
    assert.ok(/安装中/.test(ui), '安装中状态可见');

    const engine = src('app/lib/asr_engines.js');
    assert.ok(/pip install/.test(engine), '未就绪原因保留 pip 命令提示（供终端备用）');
  });

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  console.log(`\n${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
