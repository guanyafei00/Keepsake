// V08-01 遗留收口（模型下载目录可配置 + 收口项查 bug）单测（离线确定性，不启 electron/不联网）：
//   ① settings.asrModelsDir：干净绝对路径入库、坏值洗空回默认、PUBLIC_KEYS/publicGet 透传
//   ② models_dir.listModelEntries：只认模型条目（ggml-*.bin / 子目录 / 链接），跳过 tmp-*/.part/杂文件；bytes 递归
//   ③ models_dir.moveEntries：同盘 rename、跨盘 EXDEV 复制后删除（文件+目录）、junction 重建且目标不动、同名跳过、单条失败继续
//   ④ asr.setModelsDir/modelsDir/busyReason：热切换只换 MODELS_DIR（不清 activeModel）、downloaded/listModels 跟随
//   ⑤ cleanupTempFiles 修 bug：插件带字母戳 tmp-<ts>-<rand>.wav、tmp-diar-*.wav/.speakers.json 也能清；模型/杂文件不动
//   ⑥ 收口 bug 修复：SenseVoice 插件英文句点分句（真实 python 跑 split_sentences/clean_segments）；安装完成清 diarize 探测缓存
//   ⑦ settings:pickModelsDir 处理器真实执行（假 ipcMain + 假对话框）：搬迁切换/仅切换/取消/恢复默认/busy 拒绝/相对路径拒绝
//   ⑧ 接线契约：IPC 基线 233（settings:pickModelsDir）、preload / HTML / ui.js / main 钩子
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const { spawnSync } = require('child_process');
const Module = require('module');
const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};
const lines = f => fs.readFileSync(path.join(ROOT, f), 'utf8').split(/\r?\n/).filter(Boolean);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-modelsdir-'));
  const MD = require('../app/lib/models_dir');
  const settings = require('../app/lib/settings');
  const asr = require('../app/lib/asr');

  // ① settings.asrModelsDir
  await t('① settings.asrModelsDir：干净绝对路径入库、相对/控制字符/坏值洗空回默认、PUBLIC_KEYS 透传', async () => {
    settings.configure({ file: path.join(tmp, 'settings.json'), defaultOutDir: path.join(tmp, 'out') });
    assert.ok(settings.PUBLIC_KEYS.includes('asrModelsDir'), 'PUBLIC_KEYS 含 asrModelsDir');
    assert.strictEqual(settings.publicGet().asrModelsDir, '');
    const abs = path.join(tmp, 'models-x');
    let r = settings.set({ asrModelsDir: '  ' + abs + '  ' });
    assert.strictEqual(r._saveOk, true);
    assert.strictEqual(r.asrModelsDir, abs);
    assert.strictEqual(settings.publicGet().asrModelsDir, abs);
    // 坏值：相对路径 / 控制字符 / 超长 / 非字符串 → 洗空回默认
    for (const bad of ['relative/dir', 'a\u0001b', 'x'.repeat(401), 123, null, { a: 1 }]) {
      settings.set({ asrModelsDir: bad });
      assert.strictEqual(settings.get().asrModelsDir, '', '坏值应洗空: ' + JSON.stringify(bad));
    }
    // 重启读回
    settings.set({ asrModelsDir: abs });
    settings.configure({ file: path.join(tmp, 'settings.json'), defaultOutDir: path.join(tmp, 'out') });
    assert.strictEqual(settings.get().asrModelsDir, abs, 'configure 读回自定义目录');
    settings.set({ asrModelsDir: '' });
    assert.strictEqual(settings.get().asrModelsDir, '');
  });

  // ② listModelEntries
  await t('② listModelEntries：只认模型条目（ggml-*.bin/子目录/链接），跳过 tmp-*/.part/其它文件；bytes 递归', async () => {
    const d = path.join(tmp, 'entries'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'ggml-small.bin'), Buffer.alloc(1000));
    fs.writeFileSync(path.join(d, 'tmp-1798728079988-ab12cd.wav'), Buffer.alloc(50));
    fs.writeFileSync(path.join(d, 'ggml-large.bin.part'), Buffer.alloc(50));
    fs.writeFileSync(path.join(d, 'readme.txt'), 'hi');
    fs.mkdirSync(path.join(d, 'faster-whisper', 'small'), { recursive: true });
    fs.writeFileSync(path.join(d, 'faster-whisper', 'small', 'model.bin'), Buffer.alloc(700));
    const target = path.join(tmp, 'linked-target'); fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'inside.bin'), Buffer.alloc(300));
    let linked = true;
    try { fs.symlinkSync(target, path.join(d, 'diarize'), process.platform === 'win32' ? 'junction' : 'dir'); } catch (e) { linked = false; }
    const list = MD.listModelEntries(d);
    const names = list.map(x => x.name);
    for (const must of ['ggml-small.bin', 'faster-whisper']) assert.ok(names.includes(must), '应包含 ' + must);
    for (const no of ['tmp-1798728079988-ab12cd.wav', 'ggml-large.bin.part', 'readme.txt']) assert.ok(!names.includes(no), '不应包含 ' + no);
    assert.strictEqual(list.find(x => x.name === 'ggml-small.bin').kind, 'file');
    assert.strictEqual(list.find(x => x.name === 'ggml-small.bin').bytes, 1000);
    assert.strictEqual(list.find(x => x.name === 'faster-whisper').bytes, 700, '子目录字节递归');
    if (linked) {
      const lk = list.find(x => x.name === 'diarize');
      assert.ok(lk && lk.kind === 'link', 'junction 识别为 link');
      assert.strictEqual(lk.bytes, 0, '链接不跟随、不把目标体积算进来');
    }
    assert.deepStrictEqual(names, names.slice().sort((a, b) => a.localeCompare(b)), '按名排序');
    assert.deepStrictEqual(MD.listModelEntries(path.join(tmp, 'no-such-dir')), [], '目录不存在返回空');
  });

  // ③ moveEntries
  await t('③ moveEntries：同盘 rename / 跨盘 EXDEV 复制后删源（文件+目录）/ junction 重建目标不动 / 同名跳过 / 单条失败继续', async () => {
    const oldD = path.join(tmp, 'mv-old'), newD = path.join(tmp, 'mv-new');
    fs.mkdirSync(oldD, { recursive: true });
    fs.writeFileSync(path.join(oldD, 'ggml-tiny.bin'), Buffer.alloc(1200, 1));
    fs.mkdirSync(path.join(oldD, 'sensevoice', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(oldD, 'sensevoice', 'sub', 'w.bin'), Buffer.alloc(800, 2));
    fs.writeFileSync(path.join(oldD, 'ggml-base.bin'), Buffer.alloc(400, 3));   // 目标已存在 → skipped
    const tgt = path.join(tmp, 'mv-link-target'); fs.mkdirSync(tgt, { recursive: true });
    fs.writeFileSync(path.join(tgt, 'keep.bin'), Buffer.alloc(64, 4));
    let linked = true;
    try { fs.symlinkSync(tgt, path.join(oldD, 'diarize'), process.platform === 'win32' ? 'junction' : 'dir'); } catch (e) { linked = false; }
    fs.mkdirSync(newD, { recursive: true });
    fs.writeFileSync(path.join(newD, 'ggml-base.bin'), Buffer.alloc(10, 9));

    // 跨盘模拟：renameImpl 一律抛 EXDEV，走复制删除分支
    const exdev = () => { const e = new Error('cross-device'); e.code = 'EXDEV'; throw e; };
    const names = MD.listModelEntries(oldD).map(x => x.name);
    const res = await MD.moveEntries(oldD, newD, names, { renameImpl: exdev });
    assert.deepStrictEqual(res.skipped, ['ggml-base.bin'], '同名跳过');
    assert.deepStrictEqual(res.failed, [], '无失败: ' + JSON.stringify(res.failed));
    assert.ok(res.moved.includes('ggml-tiny.bin') && res.moved.includes('sensevoice'));
    assert.strictEqual(fs.readFileSync(path.join(newD, 'ggml-tiny.bin')).length, 1200, '文件复制完整');
    assert.strictEqual(fs.readFileSync(path.join(newD, 'sensevoice', 'sub', 'w.bin')).length, 800, '目录递归复制');
    assert.ok(!fs.existsSync(path.join(oldD, 'ggml-tiny.bin')) && !fs.existsSync(path.join(oldD, 'sensevoice')), '源已删除');
    assert.strictEqual(fs.readFileSync(path.join(oldD, 'ggml-base.bin')).length, 400, '跳过的源保留');
    assert.strictEqual(fs.readFileSync(path.join(newD, 'ggml-base.bin')).length, 10, '跳过的目标不被覆盖');
    if (linked) {
      assert.ok(res.moved.includes('diarize'));
      const st = fs.lstatSync(path.join(newD, 'diarize'));
      assert.ok(st.isSymbolicLink(), '新位置重建链接');
      assert.strictEqual(fs.readFileSync(path.join(tgt, 'keep.bin')).length, 64, '链接目标数据未动');
      assert.ok(!fs.existsSync(path.join(oldD, 'diarize')), '旧链接已移除');
    }
    // 同盘 rename + 单条失败继续：对 ggml-tiny.bin 之外的某个文件注入 EACCES
    const old2 = path.join(tmp, 'mv-old2'), new2 = path.join(tmp, 'mv-new2');
    fs.mkdirSync(old2, { recursive: true });
    fs.writeFileSync(path.join(old2, 'a.bin'), Buffer.alloc(10));
    fs.writeFileSync(path.join(old2, 'locked.bin'), Buffer.alloc(10));
    const renameImpl = (s, d) => { if (/locked\.bin$/.test(s)) { const e = new Error('busy'); e.code = 'EACCES'; throw e; } fs.renameSync(s, d); };
    const r2 = await MD.moveEntries(old2, new2, ['a.bin', 'locked.bin'], { renameImpl });
    assert.deepStrictEqual(r2.moved, ['a.bin']);
    assert.strictEqual(r2.failed.length, 1);
    assert.strictEqual(r2.failed[0].name, 'locked.bin');
    assert.ok(fs.existsSync(path.join(old2, 'locked.bin')), '失败条目留在原处');
    assert.ok(fs.existsSync(path.join(new2, 'a.bin')));
  });

  // ④ asr.setModelsDir
  await t('④ asr.setModelsDir/modelsDir/busyReason：热切换只换模型目录，不清默认模型；downloaded/listModels 跟随新目录', async () => {
    const d1 = path.join(tmp, 'asr-d1'), d2 = path.join(tmp, 'asr-d2');
    fs.mkdirSync(d1, { recursive: true }); fs.mkdirSync(d2, { recursive: true });
    asr.configure({ binDir: path.join(tmp, 'bin'), modelsDir: d1 });
    assert.strictEqual(asr.modelsDir(), d1);
    assert.strictEqual(asr.busyReason(), '');
    // d1 放一个达标的 ggml-tiny.bin（>60MB 稀疏文件）并设为默认
    const f1 = path.join(d1, 'ggml-tiny.bin');
    fs.writeFileSync(f1, Buffer.alloc(1024));
    fs.truncateSync(f1, 61 * 1024 * 1024);
    assert.strictEqual(asr.downloaded('tiny'), true);
    assert.strictEqual(asr.setActive('tiny'), true);
    assert.strictEqual(asr.getActive(), 'tiny');
    assert.strictEqual(asr.anyModel(), 'tiny');
    assert.ok(asr.listModels().find(m => m.id === 'tiny').path.startsWith(d1));
    // 热切到 d2：模型目录变了、d2 里没有模型 → downloaded 跟随为 false；activeModelId 未被 configure 清掉
    asr.setModelsDir(d2);
    assert.strictEqual(asr.modelsDir(), d2);
    assert.strictEqual(asr.downloaded('tiny'), false);
    assert.strictEqual(asr.anyModel(), null);
    assert.ok(asr.listModels().find(m => m.id === 'tiny').path.startsWith(d2));
    assert.strictEqual(asr.getActive(), 'tiny', '热切换不清默认模型选择（搬过去后自动恢复生效）');
    // 空值/非字符串忽略
    asr.setModelsDir(''); assert.strictEqual(asr.modelsDir(), d2);
    asr.setModelsDir(null); assert.strictEqual(asr.modelsDir(), d2);
    // d2 放上同模型 → 默认选择重新生效
    fs.writeFileSync(path.join(d2, 'ggml-tiny.bin'), Buffer.alloc(1024));
    fs.truncateSync(path.join(d2, 'ggml-tiny.bin'), 61 * 1024 * 1024);
    assert.strictEqual(asr.anyModel(), 'tiny', '搬到新目录后默认模型继续可用');
  });

  // ⑤ cleanupTempFiles
  await t('⑤ cleanupTempFiles 修 bug：tmp-<ts>-<字母>.wav（插件戳）与 tmp-diar-* 也清掉；模型/杂文件不动', async () => {
    const d = path.join(tmp, 'cleanup'); fs.mkdirSync(d, { recursive: true });
    const tmpFiles = ['tmp-1798728079988.wav', 'tmp-1798728079988-ab12cd.wav', 'tmp-asr-1798728079988-a1b2.srt', 'tmp-asr-1798728079988-a1b2.words.json', 'tmp-diar-1798728079988-xy12.wav', 'tmp-diar-1798728079988-xy12.speakers.json'];
    for (const n of tmpFiles) fs.writeFileSync(path.join(d, n), Buffer.alloc(20));
    const keepFiles = ['ggml-small.bin', 'notes.txt'];
    for (const n of keepFiles) fs.writeFileSync(path.join(d, n), Buffer.alloc(20));
    fs.mkdirSync(path.join(d, 'tmp-123-dir'), { recursive: true });   // 目录不删
    asr.configure({ binDir: path.join(tmp, 'bin'), modelsDir: d });
    const r = asr.cleanupTempFiles();
    assert.strictEqual(r.removed, tmpFiles.length, '应清掉全部 ' + tmpFiles.length + ' 个临时件，实际 ' + r.removed);
    assert.strictEqual(r.failed, 0);
    assert.strictEqual(r.bytes, 20 * tmpFiles.length);
    for (const n of tmpFiles) assert.ok(!fs.existsSync(path.join(d, n)), '已删 ' + n);
    for (const n of keepFiles) assert.ok(fs.existsSync(path.join(d, n)), '保留 ' + n);
    assert.ok(fs.existsSync(path.join(d, 'tmp-123-dir')), '同名风格目录不删');
  });

  // ⑥ SenseVoice 插件 & 安装缓存
  await t('⑥ 收口 bug：SenseVoice 英文句点分句 + clean_segments 行为（真实 python）；安装完成清 diarize 探测缓存', async () => {
    const py = src('app/resources/asr_plugins/asr_plugin_sensevoice.py');
    assert.ok(/_EN_SENT_END/.test(py) && /split_sentences/.test(py), '插件含英文分句规则');
    const code = [
      'import importlib.util,sys,json',
      'spec=importlib.util.spec_from_file_location("sv", sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
      'print(json.dumps({"en":m.split_sentences("Hello world. This is a test! Done."),"zh":m.split_sentences("你好。今天天气不错！真的吗？"),"mix":m.split_sentences("第一句。Second one. Third."),"dec":m.split_sentences("Pi is 3.14 ok. Next."),"segs":m.clean_segments([[0,500],[400,900],[950,-1],[1000,1050]],2000)}, ensure_ascii=False))',
    ].join('\n');
    const pluginPath = path.join(ROOT, 'app', 'resources', 'asr_plugins', 'asr_plugin_sensevoice.py');
    let ran = false;
    for (const cand of [process.env.KS_TEST_PYTHON, 'python', 'python3'].filter(Boolean)) {
      const r = spawnSync(cand, ['-c', code, pluginPath], { encoding: 'utf8', timeout: 15000 });
      if (r && r.status === 0 && r.stdout && r.stdout.trim()) {
        const o = JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
        assert.deepStrictEqual(o.en, ['Hello world.', 'This is a test!', 'Done.']);
        assert.deepStrictEqual(o.zh, ['你好。', '今天天气不错！', '真的吗？']);
        assert.deepStrictEqual(o.mix, ['第一句。', 'Second one.', 'Third.']);
        assert.deepStrictEqual(o.dec, ['Pi is 3.14 ok.', 'Next.'], '小数 3.14 不被切开');
        assert.deepStrictEqual(o.segs, [[0, 500], [500, 900], [950, 2000]], 'VAD 段清洗：-1 视为到结尾、去重叠/碎段');
        ran = true; break;
      }
    }
    assert.ok(ran, '未能用本机 python 运行插件函数（需 python3）');
    const ipcAsr = src('app/lib/ipc_asr.js');
    assert.ok(/clearProbeCache\(\)/.test(ipcAsr) && /require\('\.\/diarize'\)\.clearProbeCache\(\)/.test(ipcAsr), '安装完成同步清说话人分离探测缓存');
  });

  // ⑦ settings:pickModelsDir 处理器真实执行
  await t('⑦ settings:pickModelsDir 处理器：搬迁切换/仅切换/弹框取消/恢复默认/同目录 no-op/busy 拒绝/相对路径与不可写目录拒绝', async () => {
    const sfile = path.join(tmp, 'ui-settings.json'), uData = path.join(tmp, 'ud-main');
    fs.mkdirSync(uData, { recursive: true });
    settings.configure({ file: sfile, defaultOutDir: path.join(uData, 'out') });
    const defDir = path.join(uData, 'asr-models');
    fs.mkdirSync(defDir, { recursive: true });
    fs.writeFileSync(path.join(defDir, 'ggml-tiny.bin'), Buffer.alloc(300, 1));
    asr.configure({ binDir: path.join(uData, 'bin'), modelsDir: defDir });
    // electron 桩：ipc_settings 顶层 require('electron') 只用到 app.isPackaged
    const origLoad = Module._load;
    Module._load = function (req) {
      if (req === 'electron') return { app: { isPackaged: false, getPath: () => uData, setLoginItemSettings() {}, getLoginItemSettings() { return {}; } }, shell: {}, BrowserWindow: function () {} };
      return origLoad.apply(this, arguments);
    };
    let ipcSettings;
    try { ipcSettings = require('../app/lib/ipc_settings'); } finally { Module._load = origLoad; }
    const handlers = {};
    const dialogLog = { open: [], box: [] };
    let openResp = { canceled: true, filePaths: [] }, boxResp = 0;
    const dialog = {
      showOpenDialog: async (w, o) => { dialogLog.open.push(o); return openResp; },
      showMessageBox: async (w, o) => { dialogLog.box.push(o); return { response: boxResp }; },
    };
    ipcSettings.configure(() => ({
      win: null, dialog, userData: uData,
      settingsSaveResult: r => (r && r._saveOk === false) ? { ok: false, reason: '保存失败' } : { ok: true },
      settingsDto: () => settings.publicGet(), applyClipboardWatch() {}, toastMsg() {},
      queue: { tick() {} }, _engineProxyReady: Promise.resolve(), _engineFetchImpl: async () => {},
      STORE_DRIVER: 'sqlite', applyEngineDownloadProxy: async () => {},
      asr, asrModelsDirNow: () => settings.get().asrModelsDir || path.join(uData, 'asr-models'),
    }));
    ipcSettings.registerIpc({ handle: (name, fn) => { handlers[name] = fn; } });
    const call = opts => handlers['settings:pickModelsDir']({}, opts);
    assert.ok(typeof handlers['settings:pickModelsDir'] === 'function', '处理器已注册');

    const newDir = path.join(tmp, 'ud-models-D');
    // 1) 直传目录 + move:true → 搬迁并切换
    let r = await call({ dir: newDir, move: true });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.dir, path.resolve(newDir));
    assert.deepStrictEqual(r.moved, ['ggml-tiny.bin']);
    assert.strictEqual(settings.get().asrModelsDir, path.resolve(newDir), '设置已落盘');
    assert.strictEqual(asr.modelsDir(), path.resolve(newDir), 'asr 运行时热生效');
    assert.ok(!fs.existsSync(path.join(defDir, 'ggml-tiny.bin')) && fs.existsSync(path.join(newDir, 'ggml-tiny.bin')), '文件搬到新目录');
    assert.strictEqual(fs.readFileSync(path.join(newDir, 'ggml-tiny.bin')).length, 300);
    // 2) 仅切换回默认（move:false）→ 文件留在新目录、设置洗回 ''
    r = await call({ dir: defDir, move: false });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.isDefault, true);
    assert.deepStrictEqual(r.moved, []);
    assert.strictEqual(settings.get().asrModelsDir, '', '切回默认目录存空串');
    assert.strictEqual(asr.modelsDir(), path.resolve(defDir));
    assert.ok(fs.existsSync(path.join(newDir, 'ggml-tiny.bin')), '不搬时旧文件留在原处');
    // 3) 同目录 no-op
    r = await call({ dir: defDir });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.unchanged, true);
    // 4) 原生对话框 + 确认框：默认目录有模型，选 dir3，点「搬迁并切换」(response 0)
    fs.writeFileSync(path.join(defDir, 'ggml-base.bin'), Buffer.alloc(200, 2));
    const dir3 = path.join(tmp, 'ud-models-E');
    openResp = { canceled: false, filePaths: [dir3] }; boxResp = 0;
    r = await call({});
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(dialogLog.box.length, 1, '旧目录有模型时弹确认框');
    assert.ok(/模型条目/.test(dialogLog.box[0].message), '确认框说明条目数');
    assert.deepStrictEqual(r.moved, ['ggml-base.bin']);
    assert.strictEqual(settings.get().asrModelsDir, path.resolve(dir3));
    // 5) 弹框取消（response 2）：设置与文件都不动
    openResp = { canceled: false, filePaths: [path.join(tmp, 'ud-models-F')] }; boxResp = 2;
    r = await call({});
    assert.strictEqual(r.ok, false); assert.strictEqual(r.canceled, true);
    assert.strictEqual(settings.get().asrModelsDir, path.resolve(dir3), '取消不改设置');
    assert.ok(fs.existsSync(path.join(dir3, 'ggml-base.bin')), '取消不搬文件');
    // 6) 恢复默认（reset + move:true）：从 dir3 搬回默认目录，设置洗回 ''
    r = await call({ reset: true, move: true });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.isDefault, true);
    assert.deepStrictEqual(r.moved, ['ggml-base.bin']);
    assert.strictEqual(settings.get().asrModelsDir, '');
    assert.strictEqual(asr.modelsDir(), path.resolve(defDir));
    assert.ok(fs.existsSync(path.join(defDir, 'ggml-base.bin')) && !fs.existsSync(path.join(dir3, 'ggml-base.bin')), '已搬回默认目录');
    // 7) busy 拒绝
    const origBusy = asr.busyReason;
    asr.busyReason = () => '正在转写';
    try {
      r = await call({ dir: path.join(tmp, 'ud-models-G'), move: true });
      assert.strictEqual(r.ok, false);
      assert.ok(/正在转写/.test(r.reason), 'busy 原因透传: ' + r.reason);
      assert.strictEqual(settings.get().asrModelsDir, '', 'busy 时不改设置');
    } finally { asr.busyReason = origBusy; }
    // 8) 相对路径拒绝
    r = await call({ dir: 'relative\\models' });
    assert.strictEqual(r.ok, false);
    assert.ok(/绝对路径/.test(r.reason));
    // 9) 不可写/非法目录拒绝（父路径是文件 → mkdir 失败）
    const blocker = path.join(tmp, 'blocker-file'); fs.writeFileSync(blocker, 'x');
    r = await call({ dir: path.join(blocker, 'sub'), move: true });
    assert.strictEqual(r.ok, false);
    assert.ok(/目录不可写/.test(r.reason), r.reason);
  });

  // ⑧ 接线契约
  await t('⑧ 接线契约：IPC 基线 233（settings:pickModelsDir）、preload / HTML / ui.js / main / ipc_asr 钩子', async () => {
    const base = lines('_tools/ipc_channels_baseline.txt');
    assert.strictEqual(base.length, 242, '基线 219 + 模型目录 1 通道 + 阅读器 8 通道 + 评论 1 + 手机访问 4 + 同步 3）');
    assert.ok(base.includes(" settings:pickModelsDir'"), '基线含 settings:pickModelsDir');
    const pre = src('app/preload.js');
    assert.ok(/pickModelsDir:\s*\(opts\)\s*=>\s*ipcRenderer\.invoke\('settings:pickModelsDir'/.test(pre), 'preload 暴露 pickModelsDir');
    const ipc = src('app/lib/ipc_settings.js');
    assert.ok(/ipcMain\.handle\('settings:pickModelsDir'/.test(ipc) && /modelsDirLib\.moveEntries\(/.test(ipc) && /asr\.setModelsDir\(/.test(ipc), 'ipc_settings 处理器 + 搬迁 + 热生效');
    const main = src('app/main.js');
    assert.ok(/function asrModelsDirNow\(\)/.test(main), 'main 定义 asrModelsDirNow');
    assert.ok(/modelsDir: asrModelsDirNow\(\)/.test(main), 'asr.configure 用可配置目录');
    assert.ok(/const workDir = asrModelsDirNow\(\)/.test(main), 'diarize 工作目录跟随');
    assert.ok(/insideDir\(p, asrModelsDirNow\(\)\)/.test(main), '自定义模型目录放行打开');
    assert.ok(/asrModelsDirNow\(\), asr \}/.test(main) || /asr, asrModelsDirNow \}/.test(main), 'settingsMod ctx 注入 asr/asrModelsDirNow');
    const ia = src('app/lib/ipc_asr.js');
    assert.ok(/modelsDir: asr\.modelsDir\(\)/.test(ia) && /defaultModelsDir:/.test(ia), 'asr:models 返回模型目录');
    const html = src('app/index.html');
    assert.ok(/id="asrModelsDirInput"/.test(html) && /onclick="pickModelsDir\(\)"/.test(html) && /onclick="resetModelsDir\(\)"/.test(html) && /onclick="openModelsDir\(\)"/.test(html), '设置页模型目录行');
    const ui = src('app/ui.js');
    for (const fn of ['async function pickModelsDir', 'async function resetModelsDir', 'function openModelsDir']) assert.ok(ui.includes(fn), 'ui.js 含 ' + fn);
    assert.ok(/\$\('asrModelsDirInput'\)/.test(ui), 'loadAsr 回填模型目录输入框');
    const md = src('app/lib/models_dir.js');
    assert.ok(!/require\('electron'\)/.test(md), 'models_dir.js 零 electron');
    const bk = src('app/lib/backup.js');
    assert.ok(/'kbOutDir', 'asrModelsDir'\]/.test(bk), '迁移包 SETTINGS_KEYS 覆盖 PUBLIC_KEYS 新增键');
    assert.ok(/NO_MIGRATE_KEYS = \['aiKey', 'backupDir', 'kbOutDir', 'asrModelsDir'\]/.test(bk), '模型目录为本机绝对路径不跨机迁移');
  });

  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) {}
  console.log(`\n${pass}/${pass + fail} PASS`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
