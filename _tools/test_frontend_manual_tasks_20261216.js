#!/usr/bin/env node
// 前端批断言（2026-12-16）：手动任务藏匿修复 + 设置回滚守卫 + MCP/通知/orphan/订阅徽章
// 静态断言 + vm 抽纯函数实测；不启动 Electron。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');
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
vm.runInContext(['isManualTask', 'taskRowBudget', 'visibleTaskList', 'pickTaskDetailFocus', 'accessModeBadge', 'isTaskGroupOpen'].map(extract).join('\n'), ctx);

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
has('详情限 28vh', '#page-tasks > #taskDetail { max-height:28vh;');
has('详情滚动条恢复', '#page-tasks > #taskDetail::-webkit-scrollbar { width:8px;');
hasnt('详情藏滚动条已撤', '#page-tasks > #taskDetail { max-height:40vh');
has('详情可折叠', 'function toggleTaskDetail()');
has('任务页手动栏输入', 'id="taskUrl"');
has('任务页手动栏加入队列', `id="btnTaskAdd" onclick="addUrls('task')"`);
has('任务页手动栏批量', 'id="taskManualBar"');
has('手动栏 Enter', `onkeydown="if(event.key==='Enter'&&!event.isComposing)addUrls('task')"`);
has('addUrls 适配 taskUrl', "fromId === 'task' ? 'taskUrl'");
has('accepted 切任务页', "if (fromId !== 'subPage') switchPage('tasks')");
has('入队高亮滚动', 'function _afterEnqueued(ids, urls)');
has('新行 flash 类', "_flashTaskIds.has(String(t.id)) ? ' flash' : ''");
{
  const focus = ctx.pickTaskDetailFocus([
    { id: 'old', status: 'done', _subId: 's', addedAt: 1 },
    { id: 'q-sub', status: 'queued', _subId: 's', addedAt: 500 },
    { id: 'q-manual', status: 'queued', _subId: null, addedAt: 400 },
  ], null);
  ok('详情焦点优先最新排队手动而非 items[0]', focus.id === 'q-manual');
  const focus2 = ctx.pickTaskDetailFocus([
    { id: 'old', status: 'done', _subId: 's', addedAt: 1 },
    { id: 'm-new', status: 'done', _subId: null, addedAt: 900 },
  ], null);
  ok('详情焦点无排队时最新手动', focus2.id === 'm-new');
}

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
has('中断 toast 任务页指详情区', '在上方详情区的崩溃恢复横幅点「一键恢复」');
hasnt('左下角文案清零', '左下角');
has('进度右下角', '进度显示在各引擎行与右下角状态卡');
has('镜像按可用性/速度', '自动（按可用性/速度选源）');
has('校验清单直连说明', '校验清单（SHA256SUMS）只走官方直连锚定、不经镜像');
has('pin 滞后说明', '随包 pin 的哈希可能滞后一版');
has('状态行上次检测', "st.lastProbeAt ? ' · 上次检测 '");

// ---- 5 orphan/截断/z-index ----
hasnt('orphan 非法选择器已撤', "page.querySelector('#'+id)");
has('orphan 段不拼选择器', 'else if(!groupName&&id!==\'__all__\'){const c=document.getElementById(id);');
has('详情错误还有N条', '还有 ${failed.length - 10} 条失败未显示');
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
