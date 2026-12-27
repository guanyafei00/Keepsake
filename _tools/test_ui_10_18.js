// UI 10-18 未复刻补齐 evals（2026-12-14，纯 Node 离线）
// 覆盖：MCP 逐工具开关后端真值/白名单、调用记录人话、助理浮卡、11 平台状态行、
//       14 容量卡/更新上次检查落盘、15 浮条双钮+窗底说明、16 CmdK 复合态/片段、
//       17 阻断卡/保存失败重试/toast 堆叠、18 托盘状态头/单实例/更新就绪。
// 真机待验：受控窗浮条点击、托盘菜单/tooltip、系统通知点击、CmdK 文稿片段实查。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const mcp = require('../app/lib/mcp');
const embed = require('../app/lib/embed_browser');
const settings = require('../app/lib/settings');

let passed = 0, fail = 0;
function test(name, fn) {
  return Promise.resolve().then(fn).then(() => { passed++; console.log('  PASS ' + name); })
    .catch(e => { fail++; process.exitCode = 1; console.error('  FAIL ' + name + ' :: ' + (e && e.message)); });
}
const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.js'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.css'), 'utf-8');   // S5a
const main = fs.readFileSync(path.join(__dirname, '../app/main.js'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/lib/ipc_queue.js'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/lib/ipc_settings.js'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/lib/ipc_mcp.js'), 'utf-8');   // S3 B4+B6
const preload = fs.readFileSync(path.join(__dirname, '../app/preload.js'), 'utf-8');
const embedPre = fs.readFileSync(path.join(__dirname, '../app/lib/embed_preload.js'), 'utf-8');

(async () => {
  console.log('== UI 10-18 evals ==');

  await test('MCP 逐工具开关后端真值（关一工具不影响其余，总开关关全隐）', () => {
    const on = { mcpOn: true, mcpTools: { library_query: false } };
    assert.strictEqual(mcp.toolVisible(on, 'library_query'), false);
    assert.strictEqual(mcp.toolVisible(on, 'subs_list'), true);
    assert.strictEqual(mcp.toolVisible({ mcpOn: false, mcpTools: {} }, 'subs_list'), false);
    assert.strictEqual(mcp.TOOLS.length, 7);   // 2026-12-27 P3 加 kb_search/kb_ask 后 5→7
  });

  await test('10 胶囊全同步+白名单+调用记录人话+助理浮卡', () => {
    assert.ok(main.includes('未知 MCP 工具'), 'setMcpTool 白名单');
    assert.ok(main.includes('mcpTools: settings.get().mcpTools'), 'mcp:conf 回全工具状态');
    assert.ok(html.includes("querySelectorAll('[data-mcp-tool]')"), '胶囊全同步');
    assert.ok(html.includes('cap.disabled = !r.mcpOn'), '总开关关胶囊禁用');
    assert.ok(html.includes('搜本地归档') && html.includes('触发订阅检查'), '调用记录人话工具名');
    assert.ok(html.includes("WRITE_TOOLS[c.tool] ? '写' : '只读'"), '只读/写徽章');
    assert.ok(html.includes('今日 ') && html.includes('条 · 共 '), '今日计数');
    assert.ok(html.includes('24k 字符') && html.includes('aiCopyResult') && html.includes('aiRenderText'), '助理浮卡 24k/复制/要点排版');
    assert.ok(html.includes('配对码生成后显示在这里'), '插件桥配对码占位');
    assert.ok(html.includes('设置即时保存 · 保存失败自动回滚并提示'), 'seg 右侧即时保存提示');
    assert.ok(html.includes('转写队列') && html.includes('专题总结'), '13 队列条/10 页脚条');
  });

  await test('11 B站探活/加密说明/平台状态行/Cookie 纯净', () => {
    assert.ok(html.includes('probeBiliLogin') && html.includes('系统加密后只存本机'), 'B站卡探活+加密说明');
    for (const id of ['douyinStateRow', 'kuaishouStateRow', 'zhihuStateRow']) assert.ok(html.includes(id), id);
    assert.ok(html.includes('loadNativeStates') && preload.includes('nativeState'), '平台状态接线');
    assert.ok(main.includes("ipcMain.handle('nativeSession:state'"), 'native state IPC');
    assert.ok(html.includes("clearNativeSession('kuaishou')") && html.includes("clearNativeSession('zhihu')"), '逐行清理');
    // 剪贴板监听已迁自动化卡：Cookie 卡段内不再含 clipChk
    const cookieCard = html.slice(html.indexOf('Cookie 管理'), html.indexOf('浏览器登录态直读'));
    assert.ok(!cookieCard.includes('clipChk'), 'Cookie 卡无剪贴板行');
    assert.ok(html.includes('id="clipChk"'), '剪贴板开关仍在（自动化卡）');
  });

  await test('12 引擎表/通道/形状守卫/并发紧凑', () => {
    assert.ok(html.includes('eng-tbl') && html.includes('<th>通道</th>'), '引擎表表头含通道');
    assert.ok(html.includes('Array.isArray(listRaw)'), '引擎列表形状守卫');
    assert.ok(html.includes('本地文件安装') && html.includes('国内镜像优先'), '本地安装+国内镜像');
  });

  await test('14 容量卡合并/更新上次检查落盘/外观 seg/通知关窗行/关于条', () => {
    assert.ok(html.includes('id="capBar"') && html.includes('空间充足') && html.includes('磁盘保护阈值'), '容量条+胶囊+阈值');
    assert.strictEqual((html.match(/id="subsCapacity"/g) || []).length, 1, '容量节点唯一（已迁数据目录卡）');
    assert.ok(settings.PUBLIC_KEYS.includes('appUpdateLastCheckAt'), '上次检查进 DTO 白名单');
    assert.ok(main.includes('appUpdateLastCheckAt: Date.now()'), '检查落盘');
    assert.ok(html.includes('id="appUpdateLast"') && html.includes('id="appUpdatePill"'), '上次检查行+胶囊');
    assert.ok(html.includes('data-theme-seg="auto"'), '外观主题 seg');
    assert.ok(html.includes('最小化到托盘'), '通知关窗行胶囊');
    assert.ok(html.includes('aboutPlatform') && html.includes('开源许可'), '关于条平台+许可');
  });

  await test('15 浮条双钮逻辑+窗底说明（域名锁真值）', () => {
    assert.ok(embedPre.includes("mk('归档当前作者'") && embedPre.includes("mk('下载当前作品'"), '双钮');
    assert.ok(embedPre.includes('域名锁定本站') && embedPre.includes('站点权限默认拒绝'), '窗底说明');
    assert.ok(embedPre.includes("attachShadow({ mode: 'closed' })"), 'closed shadow');
    assert.strictEqual(embed.isAllowedUrl('xhs', 'https://www.xiaohongshu.com/explore/1'), true);
    assert.strictEqual(embed.isAllowedUrl('xhs', 'https://evil.example.com/'), false);
  });

  await test('16 CmdK 徽章/复合态/文稿片段/引导文案', () => {
    assert.ok(html.includes('<kbd class="tb-kbd" aria-hidden="true">Ctrl K</kbd>'), '输入行徽章');
    assert.ok(html.includes('quickActs') && html.includes('快速操作</div>'), '复合态快速操作同屏');
    assert.ok(html.includes('文稿片段：') && html.includes('_cmdkTxtHits'), '命中片段');
    assert.ok(html.includes('源站删了，本地还在'), '引导文案收紧');
  });

  await test('17 阻断卡/保存失败重试/toast 白卡堆叠', () => {
    assert.ok(html.includes('blocking-card') && html.includes('稍后再说') && html.includes('本地档案完整无损'), '阻断大卡');
    assert.ok(html.includes('id="saveFailCard"') && html.includes('retryLastSave'), '保存失败就地卡+重试');
    assert.ok((html.match(/saveCall\(\(\) => window/g) || []).length >= 25, 'saveCall thunk 化可重试');
    assert.ok(html.includes('toast-card') && html.includes('toast-bar') && html.includes('toast-x'), 'toast 白卡堆叠/倒计时/关闭');
    assert.ok(html.includes('本地文件完整无损'), '扫描横幅无损说明');
  });

  await test('18 托盘状态头/tooltip/单实例/更新就绪', () => {
    assert.ok(main.includes('trayStatus') && main.includes('enabled: false'), '菜单状态头');
    assert.ok(main.includes('setToolTip') && main.includes('_refreshTray'), '动态 tooltip');
    assert.ok(main.includes('已在运行，已为你唤出主窗口'), '单实例提示');
    assert.ok(main.includes('_updateReady') && main.includes('tray:gotoUpdate'), '更新就绪机制');
    assert.ok(html.includes('onTrayGotoUpdate'), '渲染层跳转更新卡');
    assert.ok(main.includes('源站已删 · '), '删帖通知文案');
  });

  console.log(`----\nUI 10-18: ${passed} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();
