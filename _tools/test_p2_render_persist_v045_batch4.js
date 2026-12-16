// P2 阻断测试（2026-12-12 v0.4.5 审查第四批：渲染谎报组七条+持久化两条）
// ① 设置保存失败 toast 谎报 ② 暂停回溯漏 held ③ 冷却选择器不匹配
// ④ Ctrl+K 订阅视图搜不到文件 ⑤ 筛选后归档组误标无订阅 ⑥ 导入后设置卡不刷新
// ⑦ 引擎版本号未转义 innerHTML ⑧ 损坏恢复静默 ⑨ 迁移包逐条全量落盘 O(n²)
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.stack.split('\n').slice(0,3).join(' @ ')); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.stack.split('\n').slice(0,3).join(' @ ')); } };
const src = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf-8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-batch4-'));
const idx = src('app/index.html')+ src('app/ui.js') + src('app/ui.css')   ; // S5a：index 拆分拼接
const main = src('app/main.js') + src('app/lib/ipc_asr.js') + src('app/lib/ipc_settings.js');   // S3 B2：asr 域已迁模块

(async () => {
  const jsonfile = require('../app/lib/jsonfile');
  const settings = require('../app/lib/settings');
  const subs = require('../app/lib/subs');
  const backup = require('../app/lib/backup');
  const bridge = require('../app/lib/bridge');

  // ---------- ① 保存失败显形 ----------
  T('① settings.set 落盘失败带 _saveOk:false 且回滚内存', () => {
    const f = path.join(tmp, 'no-such-dir', 'settings.json');
    settings.configure({ file: f, defaultOutDir: tmp });
    const r = settings.set({ engineAutoUpdate: false });
    assert.strictEqual(r._saveOk, false, '写不进必须报 _saveOk:false');
    assert.ok(r._saveError, '须带失败原因');
    assert.notStrictEqual(settings.get().engineAutoUpdate, false, '失败须回滚，不留假状态');
  });
  T('① 主进程 settings handler 统一传播保存失败（无一律 ok:true）', () => {
    const n = (main.match(/settingsSaveResult\(/g) || []).length;
    assert.ok(n >= 18, 'settingsSaveResult 覆盖不足: ' + n);
    for (const bad of [
      "settings.set({ engineAutoUpdate: !!on }); return { ok: true }",
      "settings.set({ mcpOn: !!on }); return { ok: true",
      "settings.set({ updateUrl: u }); return { ok: true }",
      "bridge.revoke(deviceId); return { ok: true }",
    ]) assert.ok(!main.includes(bad), '仍有谎报 handler: ' + bad);
    // 热生效只在落盘成功后：proxy/ai/queue/minFree 失败早退
    assert.ok(/_sr\._saveOk === false\) return settingsSaveResult\(_sr\);[^\n]*落盘失败不热生效/.test(main), 'proxy 热生效闸缺失');
  });
  T('① 渲染层 save* 全部经 saveCall+saveFailed，成功才 toast', () => {
    const fns = ['saveUiAppearance', 'saveMinFree', 'saveQueue', 'saveBackfillParallel', 'saveUpdateUrl',
      'saveEngineAuto', 'saveMcpOn', 'saveMcpTrigger', 'saveBridgeOn', 'saveCookieBrowser', 'saveAutoCbz',
      'saveAutoSubtitle', 'saveSrtKeep', 'saveAutoSummary', 'saveClipboardWatch', 'saveProxy', 'saveNotify',
      'saveAutoStart', 'saveNotifyRemote', 'saveBiliLine', 'saveAiConfig', 'switchMirror'];
    for (const fn of fns) {
      const m = new RegExp('async function ' + fn + '\\b[\\s\\S]{0,1600}').exec(idx);
      assert.ok(m, '找不到 ' + fn);
      assert.ok(m[0].includes('saveCall('), fn + ' 未经 saveCall（IPC 抛错静默）');
      assert.ok(/saveFailed\(r\)|r\.ok === false|!r\.ok/.test(m[0]), fn + ' 未判失败就报成功');
    }
    assert.ok(!/await window\.keepsake\.setEngineAuto\(on\);\s*\n\s*toast/.test(idx), 'saveEngineAuto 仍无条件 toast');
  });
  T('① bridge 配对码/撤销落盘失败不谎报', () => {
    bridge.configure({
      getSettings: () => ({}),
      setSettings: () => ({ _saveOk: false, _saveError: 'disk full' }),
      userData: tmp, log: () => {}, onAdd: async () => ({ ok: true }),
    });
    const t = bridge.newPairToken();
    assert.strictEqual(t.ok, false); assert.ok(!t.token, '没落盘不得发配对码');
    const r = bridge.revoke();
    assert.strictEqual(r.ok, false, '撤销没落盘不得报已撤销（重启复活）');
  });

  // ---------- ② 暂停回溯含 held ----------
  T('② subBackfillState 计入 held，暂停结果如实计数', () => {
    const m = /function subBackfillState\(id\) \{[\s\S]*?\n\}/.exec(idx);
    assert.ok(m, '找不到 subBackfillState');
    const items = [
      { id: 'a', _subId: 's1', title: '[订阅回溯] x', status: 'held', progress: 10 },
      { id: 'b', _subId: 's1', title: '[订阅回溯] y', status: 'queued', progress: 0 },
      { id: 'c', _subId: 's1', title: '[订阅回溯] z', status: 'done', progress: 100 },
    ];
    const fn = new Function('items', m[0] + '; return subBackfillState;')(items);
    const bf = fn('s1');
    assert.ok(bf && bf.ids.includes('a') && bf.ids.includes('b'), 'held 必须进暂停清单: ' + JSON.stringify(bf));
    const onlyHeld = new Function('items', m[0] + '; return subBackfillState;')([items[0]])('s1');
    assert.ok(onlyHeld && onlyHeld.ids.length === 1, '全 held 也须出暂停态');
    assert.ok(/badN\+\+/.test(idx) && idx.includes('暂停回溯未完全成功'), 'pauseBackfill 须如实报失败项');
  });

  // ---------- ③ 冷却选择器 ----------
  T('③ 冷却倒计时选择器与按钮属性对齐', () => {
    assert.ok(idx.includes("querySelectorAll('[data-cool-until], .badge-cool[data-until]')"), '选择器须按属性匹配');
    assert.ok(!idx.includes('.btn-28[data-cool-until]'), '旧不匹配选择器须移除');
    assert.ok(/class="ks-btn" disabled data-cool-until=/.test(idx), '冷却按钮须带 data-cool-until');
  });

  // ---------- ④ Ctrl+K / 订阅视图搜索 ----------
  T('④ 订阅视图关键词搜索直达文件，Ctrl+K 出文件级结果', () => {
    assert.ok(idx.includes("if(libView==='subs'&&!libGroup&&!libKw){libVisibleItems=[];renderSubsGallery()"), '有关键词不得恒渲染订阅画廊');   // 夜审计③ 订阅主页可见集置空
    assert.ok(idx.includes('if (libGroup || kw) {'), '搜索结果须平铺不藏折叠组');
    assert.ok(idx.includes("type: 'file'") && idx.includes('openFileDrawer(r.g.key, r.f.path)'), 'Ctrl+K 须有文件级结果直达抽屉');
  });

  // ---------- ⑤ 归档组归属 ----------
  T('⑤ claimed 用全部订阅判定，筛选不误标无归属', () => {
    assert.ok(idx.includes('const claimed = new Set(subs.map('), 'claimed 须基于全部 subs');
    assert.ok(!idx.includes('const claimed = new Set(list.map('), '不得用筛选后 list 判归属');
  });

  // ---------- ⑥ 导入后设置卡刷新 ----------
  T('⑥ 导入后全部设置卡刷新，ASR 镜像回填真值', () => {
    const m = /function refreshSettingsCards\(\) \{[\s\S]*?\n\}/.exec(idx);
    assert.ok(m, '找不到 refreshSettingsCards');
    for (const call of ['loadSettings()', 'loadCookieInfo()', 'loadPixivState()', 'loadAsr()', 'initMirrorSelect', 'loadEngines()', 'loadXhsState()', 'initMcpCard()', 'refreshBridgeCard()'])
      assert.ok(m[0].includes(call), 'refreshSettingsCards 缺 ' + call);
    assert.ok(/doImport[\s\S]{0,1200}refreshSettingsCards\(\)/.test(idx), 'doImport 须刷全部设置卡');
    assert.ok(idx.includes('if (r.mirror) sel.value = r.mirror;'), '镜像下拉须回填当前真值');
    assert.ok(main.includes('mirror: asr.getMirror()'), 'asr:models 须透传当前镜像');
  });

  // ---------- ⑦ 远程字符串转义 ----------
  T('⑦ 引擎版本/名/通道与应用更新版本入 innerHTML 前转义', () => {
    assert.ok(idx.includes('esc(localShown || \'未安装\')') && idx.includes("esc(s.version ? String(s.version).replace(/^v/, '') : '?')"), 'desc 版本须 esc');
    assert.ok(!idx.includes('稳定 ${s.version'), '稳定版版本不得裸拼');
    assert.ok(!idx.includes('${u.dev.version}'), '开发版版本不得裸拼');
    assert.ok(idx.includes("esc(String(u.engine || '').replace('.exe', ''))"), '引擎名须 esc');
    assert.ok(idx.includes('escHtmlAttr(u.engine)') && idx.includes('escAttr(u.engine)'), '引擎名属性/JS 上下文须转义');
    assert.ok(idx.includes('<b>${esc(r.version)}</b>'), '应用更新版本须 esc');
    assert.ok(idx.includes('Number(d.sleep) || 0'), '远程规则数值须钳制');
  });

  // ---------- ⑧ 损坏恢复显形 ----------
  T('⑧ .bak 恢复登记事件+隔离现场，publicGet 透传', () => {
    jsonfile.clearRecoveryEvents();
    const f = path.join(tmp, 'settings-rec.json');
    fs.writeFileSync(f + '.bak', JSON.stringify({ outDir: tmp, engineAutoUpdate: false }));
    fs.writeFileSync(f, '{corrupt');
    const r = jsonfile.readJsonEx(f, {}, v => v && typeof v === 'object');
    assert.strictEqual(r.recovered, true);
    assert.strictEqual(r.value.engineAutoUpdate, false);
    const evs = jsonfile.recoveryEvents();
    assert.ok(evs.some(e => e.kind === 'recovered-bak' && e.quarantined && fs.existsSync(e.quarantined)), '恢复事件须登记且隔离现场保留');
    settings.configure({ file: f, defaultOutDir: tmp });
    const pub = settings.publicGet();
    assert.ok(Array.isArray(pub.recoveryEvents) && pub.recoveryEvents.some(e => e.kind === 'recovered-bak'), 'publicGet 须透传恢复事件给设置页横幅');
    assert.ok(idx.includes('recoveryBanner') && idx.includes('s.recoveryEvents'), '设置页须渲染恢复横幅');
    assert.ok(main.includes('recoveryEvents()') && main.includes('数据文件曾损坏并已自动恢复'), '启动须 toast+日志显形');
  });
  T('⑧ 无备份回退/IO 错误同样登记，不静默', () => {
    const f1 = path.join(tmp, 'subs-corrupt.json');
    fs.writeFileSync(f1, 'not json');
    const r1 = jsonfile.readJsonEx(f1, [], Array.isArray);
    assert.deepStrictEqual(r1.value, []);
    assert.ok(jsonfile.recoveryEvents().some(e => e.kind === 'corrupt-fallback' && e.file === f1), '回退空值须登记');
    const dirAsFile = path.join(tmp, 'a-directory');
    fs.mkdirSync(dirAsFile, { recursive: true });
    const r2 = jsonfile.readJsonEx(dirAsFile, {}, null);
    assert.ok(r2.error, 'IO 错误须显形 error');
    assert.ok(jsonfile.recoveryEvents().some(e => e.kind === 'io-error'), 'IO 错误须登记');
    // 去重计数：同文件同类重复读不刷屏
    jsonfile.readJsonEx(f1, [], Array.isArray); // 主文件已被隔离→ENOENT+sidecar 保护，同类事件去重计数不新增条目
    const ev = jsonfile.recoveryEvents().filter(e => e.file === f1);
    assert.strictEqual(ev.length, 1, '同文件同类事件须去重');
  });

  // ---------- ⑨ 批量落盘 ----------
  await aT('⑨ 导入批量合并单次落盘+分片让出', async () => {
    const f = path.join(tmp, 'subs-batch.json');
    subs.configure({ binDir: tmp, cookiePath: null, file: f, enginesDir: tmp });
    const bundle = {
      app: 'Keepsake', bundleVersion: 1, settings: {},
      subs: Array.from({ length: 250 }, (_, i) => ({ url: 'https://www.youtube.com/@batchuser' + i, name: '用户' + i, group: 'g', known: ['k' + i] })),
    };
    let writesDuring = null;
    subs.beginBatch();
    const out = await backup.apply(bundle, {
      currentSettings: {},
      settingsSetter: async () => ({ _saveOk: true }),
      subsUrls: [],
      subsAdd: (url, name, extra, increment) => {
        const a = subs.add(url, name);
        if (a.ok && extra) subs.update(a.sub.id, extra);
        if (a.ok && increment) subs.restoreIncrement(a.sub.id, increment);
        return a;
      },
      subsMerge: () => ({ ok: true }),
    });
    writesDuring = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')).length : 0;
    const end = subs.endBatch();
    assert.strictEqual(out.subsAdded, 250, '应导入 250 条: ' + JSON.stringify(out.errors.slice(0, 3)));
    assert.strictEqual(writesDuring, 0, '批内不得逐条落盘（文件应尚未写入导入条目）');
    assert.ok(end.ok && end.written, 'endBatch 须单次落盘成功');
    const onDisk = JSON.parse(fs.readFileSync(f, 'utf-8'));
    assert.strictEqual(onDisk.length, 250, '落盘须含全部导入订阅');
    assert.ok(onDisk.every(x => x.group === 'g' && Array.isArray(x.known) && x.known.length === 1), '属性/增量须随批落盘');
    assert.ok(src('app/lib/backup.js').includes('setImmediate'), '导入循环须分片让出主进程');
    assert.ok(main.includes('subs.beginBatch()') && main.includes('subs.endBatch()'), '主进程导入须包批量落盘');
    assert.ok(main.includes('订阅落盘失败'), '整批落盘失败须显形不谎报导入完成');
  });
  T('⑨ 批外 save 行为不变（立即落盘）', () => {
    const f = path.join(tmp, 'subs-batch.json');
    const before = JSON.parse(fs.readFileSync(f, 'utf-8')).length;
    const a = subs.add('https://www.youtube.com/@outsidebatch', '批外');
    assert.ok(a.ok);
    assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf-8')).length, before + 1, '批外添加须立即落盘');
  });

  console.log(`----\nbatch4: ${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL | 顶层异常', e); process.exit(1); });
