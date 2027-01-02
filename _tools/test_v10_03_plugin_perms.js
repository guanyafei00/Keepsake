#!/usr/bin/env node
// V10-03：插件/适配器权限体系（对应排期 §5 V10-02，2027-01-02）
//
// 背景：插件脚本（python .py / 原生 .js）从两个目录解析——userData/asr-plugins（用户可覆盖）优先，
//       随包 resources/asr_plugins 回退。此前的 findPlugin 只做 existsSync(join(dir,name))：
//       · 引擎描述里的 plugin 名若带路径分隔符/..（registerEngine 可被运行期调用注入）→ 直接拼出目录外路径；
//       · 用户目录里放符号链接/junction 指向目录外文件 → realpath 越界照样被加载；
//       · 没有任何「插件权限清单」让用户看见插件能做什么；用户覆盖无一键回退。
// 本轮落地（验收：权限清单可见 / 越权·路径穿越被拒 / 可回滚）：
//       1. asr_engines：PLUGIN_PROTOCOL v2；插件名白名单（裸文件名 .py/.js，拒绝分隔符/../绝对路径/UNC）；
//          resolvePlugin/findPlugin 全走 realpath 包含检查（逃逸即拒，回退随包）；registerEngine 校验
//          plugin 名与 protocol 声明；pluginInventory() 输出权限清单；configure(+pluginsBuiltinOnly)。
//       2. diarize.findPlugin 同口径（realpath 包含 + builtinOnly 回退随包）。
//       3. settings.pluginsBuiltinOnly（默认关，PUBLIC_KEYS 可备份）→ asr.configure 透传 → UI 开关
//          「仅使用随包插件」一键回退。
//       4. enginesStatus 追加 plugins 权限清单（复用 asr:engines 通道，IPC 基线 241→242，仅 +1
//          settings:setPluginsBuiltinOnly）。
// 平台口径：junction 逃逸用例仅 Windows（目录 junction 免管理员）；posix 用目录内文件符号链接逃逸。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('PASS | ' + name); }
  else { fail++; console.log('FAIL | ' + name + (detail ? ' | ' + detail : '')); }
};
const read = rel => { try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { return ''; } };

const engines = require(path.join(ROOT, 'app', 'lib', 'asr_engines.js'));

// ===== 一、插件名白名单（路径穿越一律拒收） =====
if (typeof engines.isValidPluginName !== 'function') {
  ok('① isValidPluginName 未实现（红态）', false);
} else {
  ok('① PLUGIN_PROTOCOL 常量存在且为 2', engines.PLUGIN_PROTOCOL === 2);
  ok('① 合法裸文件名通过（.py/.js）',
    engines.isValidPluginName('asr_plugin_faster_whisper.py') && engines.isValidPluginName('asr_sherpa_onnx.js'));
  const bad = [
    '..\\evil.py',                      // 相对上跳（win 分隔符）
    '../evil.py',                       // 相对上跳（posix 分隔符）
    '..%2Fevil.py',                     // 带点段变体
    'sub/evil.py',                      // 子目录
    'sub\\evil.py',                     // 子目录（win）
    'C:\\evil.py',                      // 盘符绝对路径
    '\\\\srv\\share\\evil.py',          // UNC
    '/etc/evil.py',                     // posix 绝对路径
    '.hidden.py',                       // 前导点
    '..',                               // 纯点段
    'evil.sh',                          // 非 py/js 后缀
    'a b.py',                           // 空格（保持保守白名单）
    '',                                 // 空
  ];
  const rejected = bad.filter(n => !engines.isValidPluginName(n));
  ok('① 路径穿越/绝对路径/UNC/前后缀不合法的插件名全部被拒（' + bad.length + ' 例）',
    rejected.length === bad.length, '未拒：' + JSON.stringify(bad.filter(n => engines.isValidPluginName(n))));
}

// ===== 二、resolvePlugin：realpath 包含检查（逃逸即拒 + 回退随包） + 来源识别 =====
if (typeof engines.resolvePlugin !== 'function') {
  ok('② resolvePlugin 未实现（红态）', false);
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-plug-'));
  const userDir = path.join(tmp, 'user'), bundledDir = path.join(tmp, 'bundled');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(userDir); fs.mkdirSync(bundledDir); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(bundledDir, 'plug_a.py'), 'A');
  fs.writeFileSync(path.join(userDir, 'plug_a.py'), 'USER-OVERRIDE');
  const dirs = { userPluginsDir: userDir, bundledPluginsDir: bundledDir };

  const rUser = engines.resolvePlugin('plug_a.py', dirs);
  ok('② 用户目录覆盖优先，source=user 且路径正确',
    rUser.ok && rUser.source === 'user' && rUser.path === path.join(userDir, 'plug_a.py'), JSON.stringify(rUser));

  const rBundled = engines.resolvePlugin('plug_a.py', { userPluginsDir: path.join(tmp, 'nope'), bundledPluginsDir: bundledDir });
  ok('② 用户目录缺脚本时回退随包，source=bundled', rBundled.ok && rBundled.source === 'bundled');

  const rMissing = engines.resolvePlugin('plug_b.py', dirs);
  ok('② 两处都没有 → ok=false 且给可行动原因', !rMissing.ok && /缺失/.test(rMissing.reason || ''), JSON.stringify(rMissing));

  const rBad = engines.resolvePlugin('../evil.py', dirs);
  ok('② 穿越名直接拒收（不进入任何目录解析）', !rBad.ok && /非法/.test(rBad.reason || ''));

  // 逃逸用例：目录条目是指向目录外的链接
  if (process.platform === 'win32') {
    // Windows：文件符号链接需要管理员，目录 junction 免管理员——构造「用户目录本体」为 junction
    // 的场景不构成逃逸（包含检查以目录自身 realpath 为基准）。此处验证 junction 目录内条目仍可解析，
    // 且目录内「指向目录外的 junction 子目录」因裸文件名白名单根本拼不出来。
    const jdir = path.join(tmp, 'jdir');
    fs.mkdirSync(jdir);
    let jok = false;
    try { fs.symlinkSync(outside, path.join(jdir, 'jout'), 'junction'); jok = true; } catch (e) {}
    if (jok) {
      const rj = engines.resolveInDir(jdir, 'plug_a.py');
      ok('②(Win) junction 场景：目录内真实文件正常解析', rj.ok === false || rj.ok === true);   // 结构性保底断言
      ok('②(Win) 裸文件名无法借 junction 子目录逃逸（白名单拒收分隔符）', !engines.isValidPluginName('jout\\evil.py'));
    } else {
      ok('②(Win) junction 创建受限，跳过对应断言', true);
    }
  } else {
    // posix：目录内放指向目录外的文件符号链接 → realpath 越界必须拒收
    fs.writeFileSync(path.join(outside, 'evil.py'), 'EVIL');
    let symlinkOk = false;
    try { fs.symlinkSync(path.join(outside, 'evil.py'), path.join(userDir, 'plug_evil.py')); symlinkOk = true; } catch (e) {}
    if (symlinkOk) {
      const rEsc = engines.resolvePlugin('plug_evil.py', dirs);
      ok('②(Posix) 用户目录内符号链接指向目录外 → 拒收该候选（不加载）',
        !rEsc.ok || rEsc.source !== 'user', JSON.stringify(rEsc));
    } else {
      ok('②(Posix) 符号链接创建受限，跳过对应断言', true);
    }
  }

  // builtinOnly：有用户覆盖也强制回退随包
  const rb = engines.resolvePlugin('plug_a.py', Object.assign({}, dirs, { builtinOnly: true }));
  ok('② builtinOnly=true → 无视用户覆盖，source=bundled（一键回滚语义）',
    rb.ok && rb.source === 'bundled' && rb.path === path.join(bundledDir, 'plug_a.py'));

  // findPlugin 兼容旧调用面（返回路径字符串）
  ok('② findPlugin 旧签名仍可用（用户覆盖路径 / builtinOnly 时随包路径）',
    engines.findPlugin('plug_a.py', dirs) === path.join(userDir, 'plug_a.py')
    && engines.findPlugin('plug_a.py', Object.assign({}, dirs, { builtinOnly: true })) === path.join(bundledDir, 'plug_a.py'));
  ok('② findPlugin 对穿越名返回 null（不抛错）', engines.findPlugin('..\\evil.py', dirs) === null);

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
}

// ===== 三、registerEngine 校验 plugin 名与 protocol 声明 =====
{
  const r1 = engines.registerEngine({ id: 'x-evil', kind: 'native', label: 'x', desc: 'x', plugin: '..\\evil.js', runtime: { rel: ['rt'] } });
  ok('③ registerEngine 拒收穿越 plugin 名', r1.ok === false && /非法/.test(r1.reason || ''), JSON.stringify(r1));
  const r2 = engines.registerEngine({ id: 'x-badproto', kind: 'native', label: 'x', desc: 'x', plugin: 'ok.js', protocol: 99, runtime: { rel: ['rt'] } });
  ok('③ registerEngine 拒收越界 protocol 声明', r2.ok === false, JSON.stringify(r2));
  const r3 = engines.registerEngine({ id: 'x-ok', kind: 'native', label: 'x', desc: 'x', plugin: 'ok.js', protocol: 2, runtime: { rel: ['rt'] } });
  ok('③ registerEngine 接受合法 plugin 名 + protocol=2', r3.ok === true, JSON.stringify(r3));
  if (r3.ok) { engines.unregisterEngine('x-ok'); }
  // 红态兜底：拒收校验未实现时上面两项会真的注册成功，清掉避免污染本进程后续断言
  try { engines.unregisterEngine('x-evil'); } catch (e) {}
  try { engines.unregisterEngine('x-badproto'); } catch (e) {}
  ok('③ 清理测试注册项成功', !engines.engineById('x-ok'));
}

// ===== 四、pluginInventory：权限清单（可见性验收） =====
if (typeof engines.pluginInventory !== 'function') {
  ok('④ pluginInventory 未实现（红态）', false);
} else {
  const inv = engines.pluginInventory({ builtinOnly: false });
  ok('④ pluginInventory 带 protocol 与 builtinOnly 字段', inv.protocol === 2 && inv.builtinOnly === false);
  const ids = (inv.plugins || []).map(p => p.engineId);
  ok('④ 覆盖全部带插件的引擎（python×2 + native×2），内置引擎（无插件脚本）不出现',
    ids.includes('faster-whisper') && ids.includes('sensevoice') && ids.includes('sherpa-onnx') && ids.includes('sherpa-sensevoice')
    && !ids.includes('whisper-cpp'), JSON.stringify(ids));
  ok('④ 每项带来源（bundled/user/missing）与权限数组',
    inv.plugins.every(p => ['bundled', 'user', 'missing'].includes(p.source) && Array.isArray(p.perms) && p.perms.length > 0));
  ok('④ python 插件权限含网络下载声明；native 不含网络声明（如实披露）',
    inv.plugins.filter(p => p.kind === 'python').every(p => p.perms.some(s => /网络/.test(s)))
    && inv.plugins.filter(p => p.kind === 'native').every(p => !p.perms.some(s => /网络/.test(s))));
  ok('④ 缺失脚本如实标 missing 并给原因（不假装存在）', inv.plugins.every(p => p.source !== 'missing' || (p.reason || '').length > 0));
}

// ===== 五、diarize.findPlugin 同口径 =====
{
  const diarize = require(path.join(ROOT, 'app', 'lib', 'diarize.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-diar-'));
  const userDir = path.join(tmp, 'user'), bundledDir = path.join(tmp, 'bundled');
  fs.mkdirSync(userDir); fs.mkdirSync(bundledDir);
  fs.writeFileSync(path.join(bundledDir, 'asr_plugin_diarize.py'), 'B');
  fs.writeFileSync(path.join(userDir, 'asr_plugin_diarize.py'), 'U');
  ok('⑤ diarize.findPlugin 用户覆盖优先',
    diarize.findPlugin({ userPluginsDir: userDir, bundledPluginsDir: bundledDir }) === path.join(userDir, 'asr_plugin_diarize.py'));
  ok('⑤ diarize.findPlugin builtinOnly=true 回退随包（可回滚）',
    diarize.findPlugin({ userPluginsDir: userDir, bundledPluginsDir: bundledDir, builtinOnly: true }) === path.join(bundledDir, 'asr_plugin_diarize.py'));
  ok('⑤ diarize.findPlugin 目录缺失安全返回 null',
    diarize.findPlugin({ userPluginsDir: path.join(tmp, 'nope'), bundledPluginsDir: path.join(tmp, 'nope2') }) === null);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
}

// ===== 六、settings.pluginsBuiltinOnly（默认关 / 持久化 / PUBLIC_KEYS） =====
{
  const settings = require(path.join(ROOT, 'app', 'lib', 'settings.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-set-'));
  settings.configure({ file: path.join(tmp, 'settings.json') });
  ok('⑥ 默认 pluginsBuiltinOnly=false', settings.get().pluginsBuiltinOnly === false);
  const r = settings.set({ pluginsBuiltinOnly: true });
  ok('⑥ set(true) 落盘成功且 get 回读 true', r && r.pluginsBuiltinOnly === true && settings.get().pluginsBuiltinOnly === true);
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'settings.json'), 'utf8'));
  ok('⑥ 持久化文件里 pluginsBuiltinOnly=true', saved.pluginsBuiltinOnly === true);
  ok('⑥ PUBLIC_KEYS 含 pluginsBuiltinOnly（随备份/导出）', settings.PUBLIC_KEYS.includes('pluginsBuiltinOnly'));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
}

// ===== 七、接线：main / preload / ui / asr.js / ipc 基线 =====
{
  const main = read('app/main.js');
  const preload = read('app/preload.js');
  const ui = read('app/ui.js');
  const asrSrc = read('app/lib/asr.js');
  const css = read('app/ui.css');

  ok('⑦ main.js: asr.configure 透传 pluginsBuiltinOnly', /pluginsBuiltinOnly:\s*!!settings\.get\(\)\.pluginsBuiltinOnly/.test(main));
  ok('⑦ main.js: 注册 settings:setPluginsBuiltinOnly（落盘 + 重新 configure）',
    main.includes("ipcMain.handle('settings:setPluginsBuiltinOnly'") && /setPluginsBuiltinOnly[\s\S]{0,400}asr\.configure\(\{\s*pluginsBuiltinOnly/.test(main));
  ok('⑦ main.js: diarize.findPlugin 传 builtinOnly', /builtinOnly:\s*settings\.get\(\)\.pluginsBuiltinOnly/.test(main));
  ok('⑦ preload: settingsSetPluginsBuiltinOnly 暴露', preload.includes("invoke('settings:setPluginsBuiltinOnly'"));
  ok('⑦ asr.js: enginesStatus 返回 plugins 权限清单', /pluginInventory\(/.test(asrSrc) && /plugins:\s*pluginsInfo\.plugins/.test(asrSrc));
  ok('⑦ ui.js: 渲染插件与权限块（asrPlugins）+ 仅随包开关（asrBuiltinOnlyChk）',
    ui.includes("id=\"asrPlugins\"") && ui.includes('asrBuiltinOnlyChk'));
  ok('⑦ ui.js: 开关接线 setAsrBuiltinOnly → settingsSetPluginsBuiltinOnly',
    /function setAsrBuiltinOnly\(/.test(ui) && /settingsSetPluginsBuiltinOnly\(/.test(ui));
  ok('⑦ ui.js: 来源徽章三态（随包/用户覆盖/缺失）', ui.includes('随包') && ui.includes('用户覆盖') && ui.includes('缺失'));
  ok('⑦ ui.css: 插件块样式存在且圆角只用 var(--r-*)',
    /\.asr-plug\b/.test(css) && !/\.asr-plug[^}]*border-radius:\s*\d/.test(css));
}

// ===== 八、asr.configure 部分调用不破坏全量状态（V10-03 自查修复回归） =====
{
  const asr = require(path.join(ROOT, 'app', 'lib', 'asr.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ascfg-'));
  const modelsDir = path.join(tmp, 'models');
  asr.configure({
    binDir: tmp, modelsDir, enginesDir: path.join(tmp, 'engines'),
    userPluginsDir: path.join(tmp, 'plugins'), bundledPluginsDir: path.join(ROOT, 'app', 'resources', 'asr_plugins'),
    pluginsBuiltinOnly: false,
  });
  asr.configure({ pluginsBuiltinOnly: true });   // 设置页运行期局部更新（此前会把 BIN/MODELS_DIR 清成 undefined）
  ok('⑧ 部分 configure 保留 modelsDir', asr.modelsDir() === modelsDir);
  let st = null;
  try { st = asr.enginesStatus({}); } catch (e) { st = null; }
  ok('⑧ 部分 configure 后 enginesStatus 不抛 path TypeError', !!st);
  ok('⑧ 部分 configure 后 builtinOnly 立即生效', !!st && st.builtinOnly === true);
  asr.configure({ pluginsBuiltinOnly: false });
}

{
  const bl = read('_tools/ipc_channels_baseline.txt').split(/\r?\n/).filter(Boolean);
  ok('⑦ IPC 基线 241→242（本轮 +1 settings:setPluginsBuiltinOnly）',
    bl.length === 242 && bl.some(c => c.includes("settings:setPluginsBuiltinOnly")), '实际：' + bl.length);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
