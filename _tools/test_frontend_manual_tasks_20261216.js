#!/usr/bin/env node
// 前端批断言（2026-12-16）：手动任务藏匿修复 + 设置回滚守卫 + MCP/通知/orphan/订阅徽章
// 静态断言 + vm 抽纯函数实测；不启动 Electron。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.css'), 'utf8');   // S5a
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass++; else { fail++; console.log('FAIL', name); } };
const has = (name, s) => ok(name, src.includes(s));
const hasnt = (name, s) => ok(name, !src.includes(s));

function extract(name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('missing fn ' + name);
  let d = 0; const j = src.indexOf('{', i);
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}' && --d === 0) return src.slice(i, k + 1);
  }
  throw new Error('unbalanced ' + name);
}
const ctx = { items: [], p2TaskViewMode: 'all', _taskManualOnly: false, _openGroups: new Set(), _closedGroups: new Set() };
vm.createContext(ctx);
vm.runInContext(['isManualTask', 'taskRowBudget', 'visibleTaskList', 'accessModeBadge', 'isTaskGroupOpen'].map(extract).join('\n'), ctx);

// ---- 1 手动任务藏匿：降序 + 预算 + 首屏 ----
const subFin = Array.from({ length: 250 }, (_, i) => ({ id: 'sub' + i, status: 'done', _subId: 's1', addedAt: 1000 + i }));
const manualNew = { id: 'manual-new', status: 'done', _subId: null, addedAt: 999999 };
const actSub = Array.from({ length: 150 }, (_, i) => ({ id: 'act' + i, status: 'queued', _subId: 's1', addedAt: 2000 + i }));
ctx.items = [...subFin, ...actSub, manualNew];
ctx.p2TaskViewMode = 'all'; ctx._taskManualOnly = false;
{
  const list = ctx.visibleTaskList();
  const fin = list.filter(t => !['queued', 'downloading', 'held'].includes(t.status));
  ok('已结束段 addedAt 降序首位是最新手动', fin[0].id === 'manual-new');
  ok('已结束段严格降序', fin.every((t, i) => i === 0 || fin[i - 1].addedAt >= t.addedAt));
  const [a, f] = ctx.taskRowBudget(150, fin.length, 200);
  ok('预算各保底100', a === 100 && f === 100);
  ok('最新手动在已结束预算内（首屏）', fin.slice(0, f).some(t => t.id === 'manual-new'));
  ok('预算一段不足余量给另一段', JSON.stringify(ctx.taskRowBudget(60, 300, 200)) === '[60,140]');
  ok('预算已结束不足进行中补满', JSON.stringify(ctx.taskRowBudget(300, 60, 200)) === '[140,60]');
  ok('预算总量内不截断', JSON.stringify(ctx.taskRowBudget(3, 4, 200)) === '[3,4]');
}
{
  // 仅看手动：全部手动任务可见（含 >200 条，渲染层 manualOnly 不截断）
  const manyManual = Array.from({ length: 320 }, (_, i) => ({ id: 'm' + i, status: i % 3 ? 'done' : 'error', _subId: null, addedAt: i }));
  ctx.items = [...subFin, ...manyManual];
  ctx._taskManualOnly = true;
  const list = ctx.visibleTaskList();
  ok('手动筛选只含手动且全量', list.length === 320 && list.every(t => !t._subId));
  has('手动筛选渲染不截断', 'rowsHtml(list, _taskManualOnly ? list.length : 200)');
  has('手动筛选分段不截断', '_taskManualOnly ? [act.length, fin.length] : taskRowBudget(act.length, fin.length, 200)');
  ctx._taskManualOnly = false;
}
ok('分组粘贴任务默认展开', ctx.isTaskGroupOpen('rv', '粘贴的任务') === true);
ctx._closedGroups.add('rv|粘贴的任务');
ok('分组粘贴任务可手动折叠', ctx.isTaskGroupOpen('rv', '粘贴的任务') === false);
ok('其他组默认折叠', ctx.isTaskGroupOpen('rv', '某作者') === false);
has('分组粘贴组置顶', "a[0]==='粘贴的任务'?0:1");
has('截断提示仅看手动入口', `onclick="toggleTaskManualOnly(true)">仅看手动</button>`);
has('手动筛选开关实现', 'function toggleTaskManualOnly(force)');
has('队列 min-height 180', '#page-tasks > #rvQueueRows { flex:1; min-height:180px;');
// 2026-12-16 改版：粘贴栏最上方 + 三按钮恢复 + 取消任务详情区 + 错误/已忽略进队列条展开
hasnt('任务详情区已取消', 'id="taskDetail"');
hasnt('renderTaskDetail 已删', 'function renderTaskDetail()');
ok('粘贴栏在队列与筛选行之前', src.indexOf('id="taskManualBar"') > 0 && src.indexOf('id="taskManualBar"') < src.indexOf('id="p2TaskBarHost"') && src.indexOf('id="taskManualBar"') < src.indexOf('id="rvQueueRows"'));
has('带字幕按钮', `id="pickSubs" aria-pressed="false" onclick="togglePick('pickSubs')"`);
has('仅音频按钮', `id="pickAudio" aria-pressed="false" onclick="togglePick('pickAudio')"`);
has('转写按钮', `id="pickTrans" aria-pressed="false" onclick="togglePick('pickTrans')"`);
has('三按钮同步 _dlOpts', 'function syncTaskOptPills()');
has('togglePick 同步按钮态', 'saveOpts(); syncTaskOptPills();');
has('队列条展开切换', 'function toggleTaskExpand(id)');
has('队列条内展开渲染', 'function taskExpandHtml(t)');
has('展开含错误说明', '<b>错误说明：${esc(label)}</b>');
has('展开含已忽略说明', '<b>已忽略</b>');
has('展开含原始报错', '原始报错：${esc(t.error)}');
has('行内展开按钮错误态', "'错误说明 ▾'");
has('行内展开按钮忽略态', "'已忽略 ▾'");
has('点行切换展开', 'toggleTaskExpand(row.dataset.taskId)');
has('崩溃横幅挂粘贴栏下', 'function renderTaskBanner()');
has('队列策略条挪到粘贴栏下方', "_tp.insertBefore(_kh, $('p2TaskBarHost'))");
has('任务页手动栏输入', 'id="taskUrl"');
has('任务页手动栏加入队列', `id="btnTaskAdd" onclick="addUrls('task')"`);
has('任务页手动栏批量', 'id="taskManualBar"');
has('手动栏 Enter', `onkeydown="if(event.key==='Enter'&&!event.isComposing)addUrls('task')"`);
has('addUrls 适配 taskUrl', "fromId === 'task' ? 'taskUrl'");
has('accepted 切任务页', "if (fromId !== 'subPage') switchPage('tasks')");
has('入队高亮滚动', 'function _afterEnqueued(ids, urls)');
has('新行 flash 类', "_flashTaskIds.has(String(t.id)) ? ' flash' : ''");
// ---- 2 设置回滚 focus 守卫 ----
has('select 不守卫', "if (el.tagName === 'SELECT') return false;");
has('checkbox 回滚必落', 'function _setChk(id, v) { const el = $(id); if (el) el.checked = !!v; }');
has('回滚 force', 'loadSettings({ force: true })');
has('密钥字段不进 dirty', "const _SECRET_FIELDS = new Set(['aiKey', 'proxyInput'])");
has('切页清 aiKey', "if (p !== 'settings') { const k = $('aiKey');");

// ---- 3 MCP ----
has('Codex 重复段警告', '不要重复添加——重复段会让 Codex 配置解析失败');
has('复制 toast 按客户端', "codex: '粘到 ~/.codex/config.toml 末尾");
has('MCP 关闭复制提示先启用', 'MCP 服务器还没启用——先打开上方「启用 MCP 服务器」开关');
has('描述五客户端', 'Claude Desktop / Cursor / WorkBuddy·DSH / Codex / Claude Code</b> 五个 AI 客户端');
has('记录 30s 缓存', 'Date.now() - _mcpRecentAt < 30000');
has('搜索 debounce', 'function _setSearchDebounced(v, pageId)');
has('搜索接 debounce', "setSearch.oninput=()=>_setSearchDebounced(setSearch.value,'page-settings')");

// ---- 4 通知/文案 ----
has('中断 toast 任务页指粘贴栏下横幅', '在粘贴栏下方的崩溃恢复横幅点「一键恢复」');
hasnt('左下角文案清零', '左下角');
has('进度右下角', '进度显示在各引擎行与右下角状态卡');
has('镜像按可用性/速度', '自动（按可用性/速度选源）');
has('校验清单直连说明', '校验清单（SHA256SUMS）只走官方直连锚定、不经镜像');
has('pin 滞后说明', '随包 pin 的哈希可能滞后一版');
has('状态行上次检测', "st.lastProbeAt ? ' · 上次检测 '");

// ---- 5 orphan/截断/z-index ----
hasnt('orphan 非法选择器已撤', "page.querySelector('#'+id)");
has('orphan 段不拼选择器', 'else if(!groupName&&id!==\'__all__\'){const c=document.getElementById(id);');
has('展开解除忽略', '解除忽略并重新排队');
has('状态栈 z 低于模态', '#statusStack { position:fixed; right:12px; bottom:12px; z-index:90;');
has('模态 z99', 'id="modal" style="display:none;position:fixed;inset:0;background:var(--scrim);z-index:99;');

// ---- 6 订阅 accessMode ----
ok('guest 徽章', ctx.accessModeBadge({ accessMode: 'guest', accessProbeAt: 1700000000000 }).includes('游客态'));
ok('auth 徽章', ctx.accessModeBadge({ accessMode: 'auth' }).includes('登录态'));
ok('无字段无徽章', ctx.accessModeBadge({}) === '');
has('立即复探按钮调 checkSub', `checkSub('${'${escAttr(s.id)}'}')" title=`);
has('复探按钮文案', '>立即复探</button>');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
