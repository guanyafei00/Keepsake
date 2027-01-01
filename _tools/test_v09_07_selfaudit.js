#!/usr/bin/env node
// V09-07 自查（先红后绿）：发版前抓出的 5 类真缺陷
// ① 取消引擎模型/运行时下载后立刻重下 → 旧下载 Promise 的 finally 误删新任务的
//    _engineDownloads controller 与 _asrDownloading 键（新下载变成不可取消、可重复下载）
// ② 删除引擎模型/原生运行时未挡在途下载（可删掉正在解压/下载中的目录）
// ③ deleteNativeRuntime 的 freedMB 只 stat 顶层文件 → 运行时主体在 node_modules 子目录里，
//    释放约 5MB 却提示「释放约 0MB」
// ④ dl_fetch 的 https.get 路径 abort 监听结束后不清理（跨重定向累积、对已结束 req 调 destroy）
// ⑤ 取消下载时 UI 弹两条冲突 toast（「已取消」+「下载失败：已取消——检查网络或代理后重试」）；
//    巡检页 ETA 秒数向上取整成分钟、模型落位路径硬编码 Windows 反斜杠
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0907-selfaudit-'));
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? '：' + extra : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 每组独立加载模块，避免红态下残留的下载锁污染后续组
function setup() {
  for (const rel of ['app/lib/asr', 'app/lib/ipc_asr', 'app/lib/dl_fetch', 'app/lib/asr_runtime']) {
    delete require.cache[require.resolve(path.join(ROOT, rel))];
  }
  const asr = require(path.join(APP, 'lib', 'asr'));
  const engines = require(path.join(APP, 'lib', 'asr_engines'));
  const dlFetch = require(path.join(APP, 'lib', 'dl_fetch'));
  const ipcAsr = require(path.join(APP, 'lib', 'ipc_asr'));
  const handlers = {};
  ipcAsr.configure(() => ({
    win: null, settingsSaveResult: () => ({ ok: true }),
    asrQueue: { state: () => ({}) }, toastMsg: () => {}, dialog: {},
    app: { getPath: () => TMP },
  }));
  ipcAsr.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });
  const dir = fs.mkdtempSync(path.join(TMP, 'asr-'));
  asr.configure({
    modelsDir: path.join(dir, 'models'), binDir: path.join(dir, 'engines'),
    enginesDir: path.join(dir, 'engines'),
    bundledPluginsDir: path.join(APP, 'resources', 'asr_plugins'),
    onPersist: () => ({ _saveOk: true }),
  });
  asr.setFetchImpl(fakeFetch);
  return { asr, engines, dlFetch, handlers, dir };
}

let fetchMode = 'hang';
function fakeFetch(url, init) {
  if (fetchMode === 'ok') return Promise.resolve({ status: 200, arrayBuffer: async () => new Uint8Array(0).buffer });
  return new Promise((resolve, reject) => {
    const s = init && init.signal;
    if (s && s.aborted) return reject(new Error('已取消'));
    if (s && s.addEventListener) s.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
  });
}

async function main() {
  fetchMode = 'hang';

  // ===== ① 取消 → 立即重下 → 再取消：旧 finally 不得清掉新任务的键 =====
  {
    const { handlers } = setup();
    const dl = () => handlers['asr:download'](null, { id: 'paraformer-zh', engine: 'sherpa-onnx' });
    const cancel = () => handlers['asr:cancelDownload'](null, { id: 'paraformer-zh', engine: 'sherpa-onnx' });

    const p1 = dl();
    if (p1 && typeof p1.catch === 'function') p1.catch(() => {});
    await sleep(15);
    const c1 = await cancel();
    ok('① 首次取消成功', c1 && c1.ok === true, JSON.stringify(c1));

    const p2 = dl();
    if (p2 && typeof p2.catch === 'function') p2.catch(() => {});
    await sleep(60);   // 让旧 Promise 的 finally 充分执行
    const dup = dl();
    ok('① 重下期间防重复下载锁仍在（旧 finally 未误删 _asrDownloading 键）',
      dup && dup.ok === false && /正在下载/.test(dup.reason || ''), JSON.stringify(dup));
    const c2 = await cancel();
    ok('① 取消后立刻重下，第二次取消仍有效（旧 finally 未误删新 controller）', c2 && c2.ok === true, JSON.stringify(c2));
  }

  // ===== ② 删除引擎模型/原生运行时必须挡在途下载 =====
  {
    const { asr, engines, handlers, dir } = setup();
    const eng = engines.engineById('sherpa-onnx');
    const m = eng.models.find(x => x.id === 'paraformer-zh');
    const mdir = path.join(dir, 'models', 'sherpa-onnx', 'paraformer-zh');
    fs.mkdirSync(mdir, { recursive: true });
    for (const f of m.files) fs.writeFileSync(path.join(mdir, f.name), 'x'.repeat(16));
    const p1 = handlers['asr:download'](null, { id: 'paraformer-zh', engine: 'sherpa-onnx' });
    if (p1 && typeof p1.catch === 'function') p1.catch(() => {});
    await sleep(15);
    const r = asr.deleteEngineModel('sherpa-onnx', 'paraformer-zh');
    ok('② 模型下载中拒删（目录仍在）', r && r.ok === false && /正在下载/.test(r.reason || '') && fs.existsSync(mdir), JSON.stringify(r));
    await handlers['asr:cancelDownload'](null, { id: 'paraformer-zh', engine: 'sherpa-onnx' });
    await sleep(30);

    const rtdir = path.join(dir, 'engines', 'sherpa-onnx');
    fs.mkdirSync(rtdir, { recursive: true });
    fs.writeFileSync(path.join(rtdir, 'index.js'), 'module.exports={};');
    fs.writeFileSync(path.join(rtdir, 'package.json'), '{"name":"sherpa-onnx","version":"2.0.4"}');
    const p2 = handlers['asr:download'](null, { runtimeEngine: 'sherpa-onnx' });
    if (p2 && typeof p2.catch === 'function') p2.catch(() => {});
    await sleep(15);
    const r2 = asr.deleteNativeRuntime('sherpa-onnx');
    ok('② 运行时下载中拒删', r2 && r2.ok === false && /正在下载/.test(r2.reason || '') && fs.existsSync(rtdir), JSON.stringify(r2));
    await handlers['asr:cancelDownload'](null, { runtimeEngine: 'sherpa-onnx' });
    await sleep(30);
  }

  // ===== ③ 删除运行时 freedMB 递归统计（子目录也要算）=====
  {
    const { asr, dir } = setup();
    const rtdir = path.join(dir, 'engines', 'sherpa-onnx');
    fs.mkdirSync(path.join(rtdir, 'node_modules', 'sherpa-onnx'), { recursive: true });
    fs.writeFileSync(path.join(rtdir, 'index.js'), 'module.exports={};');
    fs.writeFileSync(path.join(rtdir, 'package.json'), '{"name":"sherpa-onnx","version":"2.0.4"}');
    fs.writeFileSync(path.join(rtdir, 'node_modules', 'sherpa-onnx', 'big.bin'), Buffer.alloc(3 * 1048576, 1));
    const r = asr.deleteNativeRuntime('sherpa-onnx');
    ok('③ 运行时释放空间统计含子目录（≥3MB，不再报 0MB）',
      r && r.ok === true && r.freedMB >= 3, JSON.stringify(r));
  }

  // ===== ④ dl_fetch https.get 路径 abort 监听结束后必须清理 =====
  {
    const { dlFetch } = setup();
    let added = 0, removed = 0;
    const signal = { aborted: false, addEventListener() { added++; }, removeEventListener() { removed++; } };
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    const transport = (u, o, cb) => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      res.resume = () => {};
      setTimeout(() => { cb(res); res.emit('data', Buffer.from('ok')); res.emit('end'); }, 5);
      return req;
    };
    const buf = await dlFetch.fetchBytes('https://example.invalid/a', { signal, transport, timeoutMs: 1000 });
    ok('④ https.get 结束后移除 abort 监听（不累积泄漏）',
      buf.toString() === 'ok' && added === 1 && removed === 1, `added=${added} removed=${removed}`);
  }

  // ===== ⑤ 取消错误带 canceled 标记；UI 抑制重复失败提示 + 平台口径 =====
  {
    const { asr } = setup();
    const p = asr.downloadEngineModel('sherpa-onnx', 'paraformer-zh');
    await sleep(15);
    let err = null;
    try { const c = asr.cancelEngineModelDownload('sherpa-onnx', 'paraformer-zh'); ok('⑤ cancel 返回真', c === true); await p; }
    catch (e) { err = e; }
    ok('⑤ 取消异常带 canceled 标记（供 UI 区分用户取消与网络失败）',
      !!(err && err.canceled === true), err ? String(err.message) + ' / canceled=' + err.canceled : 'no error');

    const ui = fs.readFileSync(path.join(APP, 'ui.js'), 'utf8');
    const dlFn = ui.slice(ui.indexOf('async function dlAsrEngineModel'), ui.indexOf('// V09-07：取消按引擎下载的模型'));
    const rtFn = ui.slice(ui.indexOf('async function dlAsrRuntime'), ui.indexOf('// V09-06：按引擎下载模型'));
    ok('⑤ 引擎模型下载 catch 抑制用户取消后的重复「下载失败」提示', /e\.canceled/.test(dlFn));
    ok('⑤ 运行时下载 catch 抑制用户取消后的重复「下载失败」提示', /e\.canceled/.test(rtFn));
    ok('⑤ 巡检页 ETA 按秒/分钟同口径显示（不再把 20 秒说成 1 分钟）',
      /etaSec\s*>=\s*90\s*\?/.test(ui.slice(ui.indexOf('function renderDash'), ui.indexOf('function renderDash') + 16000)));
    ok('⑤ 模型落位路径分隔符不硬编码 Windows 反斜杠',
      !/模型保存到：[^`]*\\\\\$\{esc\(e\.id\)\}\\\\/.test(ui));
  }

  console.log(`\nRESULT ${pass}/${pass + fail} PASS`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
