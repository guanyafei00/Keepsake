#!/usr/bin/env node
// V09-07：本轮 bug 修复 + 遗留项收口 的单测（先红后绿）
// 覆盖：
// ① 知识库目录在「允许打开」白名单内（打开笔记/打开知识库文件夹不再被误拦）
// ② 引擎模型可删除（释放磁盘、删后回落推荐模型、选中项清除并落盘）
// ③ 原生运行时可删除
// ④ 下载取消的并发键与下载侧一致（engine:id / rt:engine）——此前键不匹配，
//    取消无效且 _asrDownloading 键永不释放，模型从此下不了
// ⑤ 引擎模型下载可真的中止（AbortController 贯通到下载通道）
// ⑥ 巡检页接入转写队列状态（window._asrQueueState → dash 渲染）
// ⑦ 模型保存位置对用户可见（asr:models 暴露 enginesDir + UI 渲染路径说明）
// ⑧ 许可与来源随模型清单下发（FunASR 署名要求可见）
// ⑨ IPC 基线仍 241
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0907-'));
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra ? '：' + extra : '')); }
}

const asr = require(path.join(APP, 'lib', 'asr'));
const engines = require(path.join(APP, 'lib', 'asr_engines'));
const dlFetch = require(path.join(APP, 'lib', 'dl_fetch'));
const asrRuntime = require(path.join(APP, 'lib', 'asr_runtime'));

function freshAsr() {
  const dir = fs.mkdtempSync(path.join(TMP, 'asr-'));
  const saved = [];
  asr.configure({
    modelsDir: path.join(dir, 'models'),
    binDir: path.join(dir, 'engines'),
    enginesDir: path.join(dir, 'engines'),
    bundledPluginsDir: path.join(APP, 'resources', 'asr_plugins'),
    onPersist: (p) => { saved.push(p); return { _saveOk: true }; },
  });
  return { dir, saved };
}

// ===== ① 知识库目录在允许打开白名单内 =====
// main.js 的 insideAllowedDir 是闭包内私有函数，无法直接调用——用源码契约断言
// （与既有测试同口径）：白名单必须含 kbDir()。
{
  const src = fs.readFileSync(path.join(APP, 'main.js'), 'utf8');
  const fn = src.slice(src.indexOf('function insideAllowedDir'), src.indexOf('function insideAllowedDir') + 1200);
  ok('① 允许打开范围含知识库目录（kbDir() 放行）', /kbDir\(\)/.test(fn),
    'insideAllowedDir 里没找到 kbDir() —— 打开笔记仍会被白名单误拦');
}

// ===== ② 引擎模型可删除 =====
{
  const { dir } = freshAsr();
  // 造一个假的已下载模型（paraformer-zh 的文件清单）
  const eng = engines.engineById('sherpa-onnx');
  const m = eng.models.find(x => x.id === 'paraformer-zh');
  const mdir = path.join(dir, 'models', 'sherpa-onnx', 'paraformer-zh');
  fs.mkdirSync(mdir, { recursive: true });
  for (const f of m.files) fs.writeFileSync(path.join(mdir, f.name), 'x'.repeat(16));
  ok('② 引擎模型已下载态判定为真', asr.engineModelDownloaded('sherpa-onnx', 'paraformer-zh') === true);
  const r = asr.deleteEngineModel('sherpa-onnx', 'paraformer-zh');
  ok('② 引擎模型可删除', r && r.ok === true, JSON.stringify(r));
  ok('② 删除后模型目录已消失', !fs.existsSync(mdir));
  ok('② 删除后已下载态为假', asr.engineModelDownloaded('sherpa-onnx', 'paraformer-zh') === false);
}
// ②b 删除当前选中的模型 → 回落推荐模型 + 落盘清理
{
  const { dir, saved } = freshAsr();
  const eng = engines.engineById('sherpa-onnx');
  const m = eng.models.find(x => x.id === 'paraformer-zh');
  const mdir = path.join(dir, 'models', 'sherpa-onnx', 'paraformer-zh');
  fs.mkdirSync(mdir, { recursive: true });
  for (const f of m.files) fs.writeFileSync(path.join(mdir, f.name), 'x'.repeat(16));
  asr.setEngineModel('sherpa-onnx', 'paraformer-zh');
  ok('②b 选中模型已生效', asr.engineSelectedModel('sherpa-onnx') === 'paraformer-zh');
  const r = asr.deleteEngineModel('sherpa-onnx', 'paraformer-zh');
  ok('②b 删除选中模型成功', r && r.ok === true, JSON.stringify(r));
  ok('②b 删除后回落推荐模型', asr.engineSelectedModel('sherpa-onnx') === 'paraformer-zh' && engines.defaultModelOf(eng) === 'paraformer-zh');
  const last = saved[saved.length - 1] || {};
  ok('②b 落盘已清掉该引擎的选择', last.asrEngineModels && !last.asrEngineModels['sherpa-onnx'], JSON.stringify(last));
}
// ②c 未下载的模型拒绝删除
{
  freshAsr();
  const r = asr.deleteEngineModel('sherpa-onnx', 'whisper-base');
  ok('②c 未下载的模型拒绝删除', r && r.ok === false && /未下载/.test(r.reason || ''), JSON.stringify(r));
}
// ②d 未知引擎/模型拒绝删除
{
  freshAsr();
  ok('②d 未知引擎拒绝删除', asr.deleteEngineModel('nope', 'x').ok === false);
  ok('②d 未知模型拒绝删除', asr.deleteEngineModel('sherpa-onnx', 'nope').ok === false);
}

// ===== ③ 原生运行时可删除 =====
{
  const { dir } = freshAsr();
  const edir = path.join(dir, 'engines');
  fs.mkdirSync(path.join(edir, 'sherpa-onnx'), { recursive: true });
  fs.writeFileSync(path.join(edir, 'sherpa-onnx', 'index.js'), '// stub');
  fs.writeFileSync(path.join(edir, 'sherpa-onnx', 'package.json'), '{}');
  ok('③ 运行时已安装态为真', asr.nativeRuntimeReady('sherpa-onnx') === true);
  const r = asr.deleteNativeRuntime('sherpa-onnx');
  ok('③ 运行时可删除', r && r.ok === true, JSON.stringify(r));
  ok('③ 删除后已安装态为假', asr.nativeRuntimeReady('sherpa-onnx') === false);
  ok('③ 未安装时删除被拒', asr.deleteNativeRuntime('sherpa-onnx').ok === false);
}

// ===== ③b 运行时探测与安装判定口径一致 =====
// 此前 probeEngine 只判「运行时目录在不在」，nativeRuntimeReady 判「入口文件齐不齐」
// → 界面会同时出现「引擎可用」与「下载运行时」两个矛盾结论。
// 不变量：同一时刻两者的「就绪」结论必须一致（与入口文件的具体清单无关）。
{
  const { dir } = freshAsr();
  const rtDir = path.join(dir, 'engines', 'sherpa-onnx');
  fs.mkdirSync(rtDir, { recursive: true });
  // 目录在、入口文件不在 → 两边都应判未就绪
  let ready = asr.nativeRuntimeReady('sherpa-onnx');
  let pr = asr.probeEngine('sherpa-onnx');
  ok('③b 入口文件缺失时：ready=false 且探测也判未就绪（两套口径一致）',
    ready === false && pr.ready === false, 'ready=' + ready + ' probe=' + JSON.stringify(pr));
  // 补上入口文件 → 两边都应判就绪
  fs.writeFileSync(path.join(rtDir, 'index.js'), '// stub');
  ready = asr.nativeRuntimeReady('sherpa-onnx');
  pr = asr.probeEngine('sherpa-onnx');
  ok('③b 入口文件就位后：ready=true 且探测也判就绪',
    ready === true && pr.ready === true, 'ready=' + ready + ' probe=' + JSON.stringify(pr));
}

// ===== ④ 取消下载的并发键与下载侧一致 =====
// 真实缺陷：ipc_asr.js 里 asr:download 用 'engine:id'/'rt:engine'，
// asr:cancelDownload 此前只用裸 id → 键对不上。
{
  const src = fs.readFileSync(path.join(APP, 'lib', 'ipc_asr.js'), 'utf8');
  const dl = src.slice(src.indexOf("ipcMain.handle('asr:download'"), src.indexOf("ipcMain.handle('asr:download'") + 1400);
  const cd = src.slice(src.indexOf("ipcMain.handle('asr:cancelDownload'"), src.indexOf("ipcMain.handle('asr:cancelDownload'") + 1400);
  const dlKey = /const key = runtimeEngine \? \('rt:' \+ runtimeEngine\) : \(engine \? \(engine \+ ':' \+ id\) : id\)/.test(dl);
  const cdKey = /const key = runtimeEngine \? \('rt:' \+ runtimeEngine\) : \(engine \? \(engine \+ ':' \+ id\) : id\)/.test(cd);
  ok('④ 下载侧并发键为 engine:id / rt:engine', dlKey);
  ok('④ 取消侧并发键与下载侧完全一致（此前键不匹配 → 取消无效且键永不释放）', cdKey);
  ok('④ 取消侧会释放 _asrDownloading 的同名键', /_asrDownloading\.delete\(key\)/.test(cd));
}

// ===== ⑤ 引擎模型下载可真的中止 =====
async function testAbort() {
  // 注入假 fetch：挂住不返回，收到 abort 即抛
  let aborted = false;
  const fakeFetch = (u, init) => new Promise((resolve, reject) => {
    if (init && init.signal) {
      init.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
    }
  });
  const { dir } = freshAsr();
  const p = asr.downloadEngineModel('sherpa-onnx', 'paraformer-zh', { fetchImpl: fakeFetch, timeoutMs: 60000 });
  // 等下载登记进 _engineDownloads 后取消
  await new Promise(r => setTimeout(r, 60));
  const cancelled = asr.cancelEngineModelDownload('sherpa-onnx', 'paraformer-zh');
  ok('⑤ 取消接口能命中进行中的引擎模型下载', cancelled === true);
  let caught = null;
  try { await p; } catch (e) { caught = e; }
  ok('⑤ 取消后下载 Promise 以错误结束', !!caught, '未抛错');
  ok('⑤ 取消后 AbortSignal 确实被触发', aborted === true);
  let parts = [];
  try { parts = fs.readdirSync(path.join(dir, 'models', 'sherpa-onnx', 'paraformer-zh')); } catch (e) {}
  ok('⑤ 取消后不留 .part 残件', !parts.some(f => f.endsWith('.part')));
}

// ===== ⑥ 巡检页接入转写队列状态 =====
{
  const src = fs.readFileSync(path.join(APP, 'ui.js'), 'utf8');
  ok('⑥ 巡检页读取转写队列状态', /window\._asrQueueState/.test(src.slice(src.indexOf('function renderDash'), src.indexOf('function renderDash') + 6000)));
  ok('⑥ 巡检页渲染「转写进行中」区块', /dashAsr/.test(src));
  const html = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
  ok('⑥ 巡检页有转写区块容器', /id="dashAsr"/.test(html));
  ok('⑥ 转写状态变化会刷新巡检页', /page-dash[\s\S]{0,200}renderDash/.test(src.slice(src.indexOf('function renderAsrQueue'), src.indexOf('function renderAsrQueue') + 1200)));
}

// ===== ⑦ 模型保存位置对用户可见 =====
{
  const src = fs.readFileSync(path.join(APP, 'lib', 'ipc_asr.js'), 'utf8');
  ok('⑦ asr:models 暴露引擎目录（运行时落位）', /enginesDir: asr\.enginesDir\(\)/.test(src));
  const ui = fs.readFileSync(path.join(APP, 'ui.js'), 'utf8');
  ok('⑦ UI 有模型保存位置说明块', /asrPathsNote/.test(ui));
  ok('⑦ UI 显示具体路径（模型目录 + 引擎目录）', /modelsDir/.test(ui.slice(ui.indexOf('function renderAsrPathsNote'), ui.indexOf('function renderAsrPathsNote') + 2000)) && /enginesDir/.test(ui.slice(ui.indexOf('function renderAsrPathsNote'), ui.indexOf('function renderAsrPathsNote') + 2000)));
}

// ===== ⑧ 许可与来源随模型清单下发 =====
{
  const view = asr.engineModelsView();
  const sv = view['sherpa-sensevoice'];
  ok('⑧ 模型清单带 license', !!(sv.models[0] && sv.models[0].license), JSON.stringify(sv.models[0]));
  ok('⑧ 模型清单带 source', !!(sv.models[0] && sv.models[0].source));
  ok('⑧ SenseVoice 署名要求写在许可里', /署名/.test(sv.models[0].license || ''), sv.models[0].license);
  const st = asr.enginesStatus();
  const sense = st.engines.find(e => e.id === 'sherpa-sensevoice');
  ok('⑧ 引擎状态带许可与来源', !!(sense && sense.license && sense.source));
  ok('⑧ 引擎状态带运行时许可', !!(sense && sense.runtimeLicense));
}

// ===== ⑨ IPC 基线仍 241 =====
{
  const base = path.join(ROOT, '_tools', 'ipc_channels_baseline.txt');
  const cur = fs.readFileSync(base, 'utf8').split(/\r?\n/).filter(x => x.trim());
  ok('⑨ IPC 基线仍为 241 条', cur.length === 241, '实际 ' + cur.length);
  const src = fs.readFileSync(path.join(APP, 'lib', 'ipc_asr.js'), 'utf8');
  const before = fs.readFileSync(path.join(ROOT, '_tools', 'ipc_channels_baseline.txt'), 'utf8').split(/\r?\n/).filter(x => x.trim());
  const asrChannels = before.filter(x => /^\s*['"]?(asr|srt):/.test(x));
  const handlers = (src.match(/ipcMain\.handle\('/g) || []).length;
  ok('⑨ asr 模块通道数与基线一致（未新增）', handlers === asrChannels.length,
    '实际 ' + handlers + '，基线 ' + asrChannels.length);
  ok('⑨ 基线里不含本轮新增的通道名', !before.some(x => /asr:(deleteEngine|deleteRuntime|cancelEngine)/.test(x)));
}

testAbort().then(() => {
  console.log('');
  console.log(fail === 0 ? pass + '/' + (pass + fail) + ' 通过' : pass + '/' + (pass + fail) + ' 通过（' + fail + ' 失败）');
  process.exit(fail === 0 ? 0 : 1);
}).catch(e => { console.error('测试异常', e); process.exit(1); });