// V08 应用内获取随包资源（先红后绿）：
//   ① 浏览器插件包：软件内直接保存 Keepsake-Extension-<ver>.zip（随包 extension/ 目录现场打包，不用去 GitHub）
//   ② ASR 插件脚本：软件内导出两个 Python 插件脚本（faster-whisper / SenseVoice）
// 离线确定性：临时目录 + 注入 dialog/write；不碰真网络与真用户目录。
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};

function walk(root) {
  const out = [];
  (function rec(d, rel) {
    for (const n of fs.readdirSync(d).sort()) {
      const p = path.join(d, n), r = rel ? rel + '/' + n : n;
      if (fs.statSync(p).isDirectory()) rec(p, r); else out.push(r);
    }
  })(root, '');
  return out.sort();
}

(async () => {
  const A = require('../app/lib/inapp_assets');
  const kb = require('../app/lib/kbsync');
  const E = require('../app/lib/asr_engines');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-inapp-'));

  // ① 目录定位
  await t('① extensionDir：开发态仓库 extension/，打包态 resources/extension', async () => {
    assert.strictEqual(A.extensionDir({ isPackaged: false, appDir: path.join('/repo', 'app'), resourcesPath: '/res' }), path.join('/repo', 'extension'));
    assert.strictEqual(A.extensionDir({ isPackaged: true, appDir: path.join('/repo', 'app'), resourcesPath: '/res' }), path.join('/res', 'extension'));
  });

  // ② 真仓库 extension/ 打包
  await t('② buildExtensionZip：文件名带 manifest 版本、顶层目录 Keepsake-Extension-<ver>/、条目与源文件一一对应且按名排序', async () => {
    const extDir = path.join(ROOT, 'extension');
    const ver = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8')).version;
    const pack = A.buildExtensionZip(extDir);
    assert.strictEqual(pack.version, ver);
    assert.strictEqual(pack.filename, 'Keepsake-Extension-' + ver + '.zip');
    assert.ok(Buffer.isBuffer(pack.buffer) && pack.buffer.length > 1000);
    const entries = kb.readZipStore(pack.buffer);
    const prefix = 'Keepsake-Extension-' + ver + '/';
    const names = entries.map(e => e.name);
    const expects = walk(extDir).map(r => prefix + r);
    assert.deepStrictEqual(names, expects, 'zip 条目必须与 extension/ 源文件全集一致（含 icons 等）');
    assert.strictEqual(pack.count, expects.length);
    assert.strictEqual(names.length, 11);
    assert.deepStrictEqual(entries[0].data, fs.readFileSync(path.join(extDir, walk(extDir)[0])), '首个条目内容逐字节一致');
    const man = entries.find(e => e.name === prefix + 'manifest.json');
    assert.ok(man, 'zip 内含 manifest.json');
    assert.deepStrictEqual(man.data, fs.readFileSync(path.join(extDir, 'manifest.json')));
    const m = JSON.parse(man.data.toString('utf8'));
    assert.strictEqual(m.manifest_version, 3);
    assert.ok(m.key, 'manifest 带固定 key（扩展 ID 稳定）');
    // 同一目录连续打包两次：条目顺序与字节完全一致（确定性：固定 DOS 时间，不随当天时间漂移）
    assert.deepStrictEqual(kb.readZipStore(A.buildExtensionZip(extDir).buffer).map(e => e.name), names);
    assert.ok(pack.buffer.equals(A.buildExtensionZip(extDir).buffer), '同源重复打包字节一致（固定时间，非当天时间）');
  });

  // ③ 打包校验：坏版本 / 缺 manifest / 缺目录 / symlink / 白名单缺件与多件
  await t('③ buildExtensionZip 校验：版本非法、缺 manifest、目录不存在、symlink、白名单缺件/多件一律拒绝', async () => {
    const mk = (name, files) => {
      const d = path.join(tmp, name); fs.mkdirSync(d, { recursive: true });
      for (const [rel, content] of Object.entries(files || {})) { const p = path.join(d, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); }
      return d;
    };
    const FULL = {
      'README.md': '# ext',
      'background.js': '// bg',
      'icons/icon16.png': 'i16', 'icons/icon32.png': 'i32', 'icons/icon48.png': 'i48', 'icons/icon128.png': 'i128',
      'manifest.json': JSON.stringify({ manifest_version: 3, name: 'x', version: '1.2.3', key: 'k' }),
      'options.html': '<html></html>', 'options.js': '// opt',
      'popup.html': '<html></html>', 'popup.js': '// pop',
    };
    const okDir = mk('ext-ok', FULL);
    const okPack = A.buildExtensionZip(okDir);
    assert.strictEqual(okPack.filename, 'Keepsake-Extension-1.2.3.zip');
    assert.strictEqual(okPack.count, Object.keys(FULL).length);

    assert.throws(() => A.buildExtensionZip(path.join(tmp, 'no-such-ext')), /不存在|找不到/, '目录不存在应报错');
    const noManFiles = { ...FULL }; delete noManFiles['manifest.json'];
    assert.throws(() => A.buildExtensionZip(mk('ext-noman', noManFiles)), /manifest/, '缺 manifest.json 应报错');
    for (const bad of ['../evil', '1.0.0/../x', 'a.b', '', '1.99999', '1.0.0.0.0']) {
      const d = mk('ext-bad-' + Buffer.from(String(bad)).toString('hex'), { 'manifest.json': JSON.stringify({ manifest_version: 3, name: 'x', version: bad }) });
      assert.throws(() => A.buildExtensionZip(d), /版本/, '非法版本应拒绝: ' + JSON.stringify(bad));
    }
    const badJson = mk('ext-badjson', { ...FULL, 'manifest.json': '{not json' });
    assert.throws(() => A.buildExtensionZip(badJson), /manifest/, 'manifest 非 JSON 应报错');
    // 白名单：缺一个发布文件必须拒绝（打包出来是坏插件）
    const missingOne = { ...FULL }; delete missingOne['popup.js'];
    assert.throws(() => A.buildExtensionZip(mk('ext-missing-one', missingOne)), /白名单|缺/, '缺白名单文件应拒绝');
    // 白名单：多出未审查文件必须拒绝（防临时文件/密钥误打进插件包）
    assert.throws(() => A.buildExtensionZip(mk('ext-extra', { ...FULL, 'secret.tmp': 'xxx' })), /白名单/, '白名单外文件应拒绝');
    // symlink 拒绝（Win 用 junction 免管理员；无权限时跳过该子断言）
    const target = mk('ext-target', { 'secret.txt': 'x' });
    const linkDir = mk('ext-link', FULL);
    let linked = false;
    try { fs.symlinkSync(target, path.join(linkDir, 'link'), process.platform === 'win32' ? 'junction' : 'dir'); linked = true; } catch (e) {}
    if (linked) assert.throws(() => A.buildExtensionZip(linkDir), /symlink|符号链接|链接/, 'symlink 必须拒绝');
    else console.log('  (本机无 symlink 权限，跳过 symlink 子断言)');
  });

  // ③b 白名单与发布打包脚本同源 + 固定时间对齐
  await t('③b 白名单与 pack_extension.js 同源（防漂移）+ zip 固定时间对齐发布打包口径', async () => {
    const pk = src('_tools/pack_extension.js');
    const m = /const WHITELIST = \[([\s\S]*?)\]/.exec(pk);
    assert.ok(m, 'pack_extension.js 含 WHITELIST');
    const names = (m[1].match(/'[^']+'/g) || []).map(s => s.slice(1, -1)).sort();
    assert.deepStrictEqual([...A.EXT_WHITELIST].sort(), names, '应用内打包白名单与 pack_extension 白名单一致');
    assert.ok(/\(2026, 11, 30, 0, 0, 0\)/.test(pk), 'pack_extension 固定时间 2026-11-30 00:00');
    const d = A.ZIP_FIXED_DATE;
    assert.ok(d instanceof Date, 'ZIP_FIXED_DATE 导出为 Date');
    assert.strictEqual([d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()].join(','), '2026,11,30,0,0,0', '应用内 zip 固定时间与发布打包一致');
    const pack = A.buildExtensionZip(path.join(ROOT, 'extension'));
    const entries = kb.readZipStore(pack.buffer);
    const rebuilt = kb.zipStore(entries.map(e => ({ name: e.name, data: e.data })), d);
    assert.ok(rebuilt.equals(pack.buffer), 'buildExtensionZip 以固定时间走 zipStore');
  });

  // ④ saveExtensionZip：注入对话框与写文件
  await t('④ saveExtensionZip：取消不写盘；确认后写到所选路径并回传文件名/条目数；默认名进下载目录', async () => {
    const extDir = path.join(ROOT, 'extension');
    const outDir = path.join(tmp, 'out-ext'); fs.mkdirSync(outDir, { recursive: true });
    let dlgArg = null, written = null;
    const r = await A.saveExtensionZip({
      extDir, downloadsDir: outDir,
      showSaveDialog: async o => { dlgArg = o; return { canceled: false, filePath: path.join(outDir, 'my-ext.zip') }; },
      writeFile: (p, b) => { written = { p, b }; },
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.canceled, undefined);
    assert.strictEqual(r.file, path.join(outDir, 'my-ext.zip'));
    assert.strictEqual(r.filename, 'Keepsake-Extension-' + JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8')).version + '.zip');
    assert.ok(r.count >= 11);
    assert.ok(dlgArg && typeof dlgArg.title === 'string' && dlgArg.defaultPath === path.join(outDir, r.filename));
    assert.ok(Array.isArray(dlgArg.filters) && dlgArg.filters[0].extensions.includes('zip'));
    assert.ok(written && written.p === r.file && Buffer.isBuffer(written.b), '写出的是 zip Buffer');
    assert.deepStrictEqual(kb.readZipStore(written.b).map(e => e.name), kb.readZipStore(A.buildExtensionZip(extDir).buffer).map(e => e.name), '写出的 zip 条目与打包结果一致');

    let wrote = false;
    const r2 = await A.saveExtensionZip({ extDir, downloadsDir: outDir, showSaveDialog: async () => ({ canceled: true }), writeFile: () => { wrote = true; } });
    assert.deepStrictEqual(r2, { ok: false, canceled: true });
    assert.strictEqual(wrote, false, '取消时不得写盘');
  });

  // ⑤ ASR 插件脚本列举与写入
  await t('⑤ listAsrPluginScripts / writePluginScripts：只取两个 python 引擎脚本（用户目录优先）、写入目标目录并可逐字节读回、坏目标报错', async () => {
    const bundled = path.join(ROOT, 'app', 'resources', 'asr_plugins');
    const items = A.listAsrPluginScripts(E, { userPluginsDir: null, bundledPluginsDir: bundled });
    assert.strictEqual(items.length, 2);
    assert.deepStrictEqual(items.map(i => i.name).sort(), ['asr_plugin_faster_whisper.py', 'asr_plugin_sensevoice.py']);
    assert.deepStrictEqual(items.map(i => i.engineId).sort(), ['faster-whisper', 'sensevoice']);
    for (const it of items) {
      assert.strictEqual(it.from, path.join(bundled, it.name));
      assert.ok(Buffer.isBuffer(it.content) && it.content.toString('utf8').includes('KS_PROGRESS'), it.name + ' 是真实插件脚本');
    }
    // 用户目录覆盖优先
    const ud = path.join(tmp, 'user-plugins'); fs.mkdirSync(ud, { recursive: true });
    fs.writeFileSync(path.join(ud, 'asr_plugin_faster_whisper.py'), '# user override');
    const items2 = A.listAsrPluginScripts(E, { userPluginsDir: ud, bundledPluginsDir: bundled });
    const fw2 = items2.find(i => i.name === 'asr_plugin_faster_whisper.py');
    assert.strictEqual(fw2.from, path.join(ud, 'asr_plugin_faster_whisper.py'), '用户目录优先');
    assert.ok(fw2.content.toString('utf8').includes('user override'));
    const sv2 = items2.find(i => i.name === 'asr_plugin_sensevoice.py');
    assert.strictEqual(sv2.from, path.join(bundled, 'asr_plugin_sensevoice.py'), '未覆盖的回退随包');
    // 全部缺失时报错
    const empty = path.join(tmp, 'empty-plugins'); fs.mkdirSync(empty, { recursive: true });
    assert.throws(() => A.listAsrPluginScripts(E, { userPluginsDir: null, bundledPluginsDir: empty }), /未找到|缺少/);

    const dest = path.join(tmp, 'plugins-out'); fs.mkdirSync(dest, { recursive: true });
    const files = A.writePluginScripts(items, dest);
    assert.strictEqual(files.length, 2);
    for (const it of items) {
      const written = path.join(dest, it.name);
      assert.ok(files.includes(written));
      assert.ok(fs.readFileSync(written).equals(it.content), it.name + ' 内容逐字节一致');
    }
    assert.throws(() => A.writePluginScripts(items, path.join(tmp, 'no-such-plugin-dir')), /目录|不存在/, '目标目录不存在应报错');
    const asFile = path.join(tmp, 'a-file'); fs.writeFileSync(asFile, 'x');
    assert.throws(() => A.writePluginScripts(items, asFile), /目录|不存在/, '目标不是目录应报错');
    // 先整体校验再写：第二个名字非法时第一个也不得落盘（不留半个导出）
    const dest2 = path.join(tmp, 'plugins-out-half'); fs.mkdirSync(dest2, { recursive: true });
    assert.throws(() => A.writePluginScripts([items[0], { name: 'bad name.py', content: Buffer.from('x') }], dest2), /文件名非法/);
    assert.deepStrictEqual(fs.readdirSync(dest2), [], '坏名单整体拒绝，第一个文件也不写');
  });

  // ⑥ exportPlugins：注入选择目录与写文件
  await t('⑥ exportPlugins：取消不写；选定目录后写入两个脚本并返回目录/文件列表', async () => {
    const bundled = path.join(ROOT, 'app', 'resources', 'asr_plugins');
    const dirs = { userPluginsDir: null, bundledPluginsDir: bundled };
    const dest = path.join(tmp, 'export-plugins'); fs.mkdirSync(dest, { recursive: true });
    let openArg = null;
    const r = await A.exportPlugins({
      enginesMod: E, dirs, downloadsDir: tmp,
      showOpenDialog: async o => { openArg = o; return { canceled: false, filePaths: [dest] }; },
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.dir, dest);
    assert.strictEqual(r.files.length, 2);
    for (const f of r.files) assert.ok(fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('KS_PROGRESS'));
    assert.ok(openArg && Array.isArray(openArg.properties) && openArg.properties.includes('openDirectory'));
    assert.strictEqual(openArg.defaultPath, tmp);

    let wrote = false;
    const r2 = await A.exportPlugins({
      enginesMod: E, dirs, downloadsDir: tmp,
      showOpenDialog: async () => ({ canceled: true }),
      writeFileSync: () => { wrote = true; },
    });
    assert.deepStrictEqual(r2, { ok: false, canceled: true });
    assert.strictEqual(wrote, false);
  });

  // ⑦ 接线与打包契约（preload / IPC 基线 / main / ipc_asr / UI 引号 / extraResources）
  await t('⑦ 契约：preload 暴露 2 接口、IPC 基线 199 含 2 新通道、main/ipc_asr 处理器接线、UI 按钮 onclick 合法、win/mac 打包随带 extension/', async () => {
    const pre = src('app/preload.js');
    assert.ok(pre.includes("bridgeDownloadExt: () => ipcRenderer.invoke('bridge:downloadExt')"), 'preload 暴露 bridgeDownloadExt');
    assert.ok(pre.includes("asrExportPlugins: () => ipcRenderer.invoke('asr:exportPlugins')"), 'preload 暴露 asrExportPlugins');

    const base = src('_tools/ipc_channels_baseline.txt').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    assert.ok(base.includes("bridge:downloadExt'"), '基线含 bridge:downloadExt');
    assert.ok(base.includes("asr:exportPlugins'"), '基线含 asr:exportPlugins');
    assert.strictEqual(base.length, 241, '基线总数 220（V08-01a 197 + 应用内下载 2 + 一键安装依赖 2 + 字幕工作台 8 + OCR 开关 1 + 说话人分离 4 + 分离运行 1 + 模型目录 1 + 阅读器 8）+ 评论 1 + 手机访问 4 + 同步 3）');

    const main = src('app/main.js');
    assert.ok(main.includes("require('./lib/inapp_assets')"), 'main require inapp_assets');
    assert.ok(/ipcMain\.handle\('bridge:downloadExt'/.test(main), 'main 注册 bridge:downloadExt');
    assert.ok(/saveExtensionZip\(/.test(main) && /inapp/.test(main), 'bridge:downloadExt 走 saveExtensionZip');
    assert.ok(/asrMod\.configure\(\(\) => \(\{[\s\S]*?\bdialog\b[\s\S]*?\bapp\b[\s\S]*?\}\)\)/.test(main), 'asrMod.configure 工厂提供 dialog/app');

    const ipcAsr = src('app/lib/ipc_asr.js');
    assert.ok(/ipcMain\.handle\('asr:exportPlugins'/.test(ipcAsr), 'ipc_asr 注册 asr:exportPlugins');
    assert.ok(/exportPlugins\(/.test(ipcAsr), 'asr:exportPlugins 走 exportPlugins');

    const pkg = JSON.parse(src('app/package.json'));
    for (const plat of ['win', 'mac']) {
      const ex = (pkg.build[plat] && pkg.build[plat].extraResources) || [];
      assert.ok(ex.some(e => e.from === '../extension' && e.to === 'extension'), plat + ' extraResources 需随包 extension/（应用内下载插件包依赖）');
    }

    const html = src('app/index.html');
    const ui = src('app/ui.js');
    assert.ok(html.includes('下载浏览器插件包'), 'index.html 桥卡片有下载按钮');
    assert.ok(/onclick="downloadExtensionPkg\(\)"/.test(html), '下载按钮 onclick 调用 downloadExtensionPkg()');
    assert.ok(/async function downloadExtensionPkg\(/.test(ui), 'ui.js 定义 downloadExtensionPkg');
    assert.ok(/window\.keepsake\.bridgeDownloadExt\(\)/.test(ui), 'ui.js 调 bridgeDownloadExt');
    assert.ok(/async function exportAsrPlugins\(/.test(ui), 'ui.js 定义 exportAsrPlugins');
    assert.ok(/window\.keepsake\.asrExportPlugins\(\)/.test(ui), 'ui.js 调 asrExportPlugins');
    assert.ok(/onclick="exportAsrPlugins\(\)"/.test(ui), '引擎区模板带 exportAsrPlugins 按钮');
    assert.ok(/导出插件脚本/.test(ui), '引擎区按钮文案可见');
  });

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  console.log(`\n${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
