#!/usr/bin/env node
// evals: 2026-12-14 bug-hunt 前端域回归（P0×2/P1×6/P2×14/P3×3）
// 静态断言 + vm 抽函数实测；每条对应报告条目，防回潮。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const _html = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');
const src = _html + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.css'), 'utf8');   // S5a
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; } else { fail++; console.log('FAIL', name); } };
const has = (name, s) => ok(name, src.includes(s));
const hasnt = (name, s) => ok(name, !src.includes(s));

// vm 抽函数
function extract(name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('missing fn ' + name);
  let d = 0, j = src.indexOf('{', i);
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}' && --d === 0) return src.slice(i, k + 1);
  }
  throw new Error('unbalanced ' + name);
}
const ctx = {};
vm.createContext(ctx);
vm.runInContext(['esc', 'escHtmlAttr', 'escAttr', 'splitPasteUrls', 'loginCardForSub', '_cmdkKey'].map(extract).join('\n'), ctx);

// P0#1 顶栏 Enter + 归档按钮；全部静态内联 handler 语法可编译
has('P0-1 tbUrlEnter handler', 'onkeydown="tbUrlEnter(event)"');
has('P0-1 归档按钮', 'id="btnTbAdd" onclick="addUrls(\'tb\')"');
hasnt('P0-1 双反斜杠正则', 'https?:\\\\\\\\/');
{
  const decode = s => s.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'");
  const staticHtml = _html;   // S5a：HTML 部分即 index.html 原文（ui.js/ui.css 拼接源里模板串会被误抽）
  const handlers = [...staticHtml.matchAll(/\son(?:click|keydown|input|change)="([^"]*)"/g)].map(m => m[1]);
  let bad = [];
  for (const h of handlers) { try { new Function('event', decode(h)); } catch (e) { bad.push(h.slice(0, 80) + ' :: ' + e.message); } }
  ok('P0-1/P2 全部内联 handler 可编译 (' + handlers.length + ')', bad.length === 0);
  bad.forEach(b => console.log('  bad handler:', b));
}
// P0#2 任务行转义 + 同类
has('P0-2 meta2 esc', '[t.uploader, platName].filter(Boolean).map(x => esc(x))');
has('P0-2 titleTip esc', '${escHtmlAttr(titleTip)}');
has('XSS durationText esc', "metaBits.push('时长 ' + esc(card.durationText))");
ok('esc 实测', ctx.esc('<img onerror=x>') === '&lt;img onerror=x&gt;');

// P1 前端 6
has('P1 重新登录真跳转', '_gotoSettingsCard(loginCardForSub(s))');
ok('P1 loginCard bili', ctx.loginCardForSub({ kind: 'bili-collection', url: '' }) === 'set-bili');
ok('P1 loginCard weread', ctx.loginCardForSub({ kind: 'weread', url: '' }) === 'set-weread');
ok('P1 loginCard xhs', ctx.loginCardForSub({ kind: 'xhs-user', url: '' }) === 'set-native');
ok('P1 loginCard pixiv', ctx.loginCardForSub({ kind: '', url: 'https://pixiv.net/users/1' }) === 'set-pixiv');
ok('P1 loginCard default', ctx.loginCardForSub({ kind: 'youtube', url: '' }) === 'set-cookies');
has('P1 阻断卡按站点跳', "const _loginTarget = _loginCards.length === 1 ? _loginCards[0] : 'rvgroup:站点通行证'");
hasnt('P1 阻断卡恒跳B站', "onclick=\"_gotoSettingsCard(\\'set-bili\\')\">重新登录");
hasnt('P1 阻断卡不实断言', '期间新内容会在恢复后补记');
has('P1 保存代次', '_failedSaveGen !== _saveGen');
has('P1 配对码 noRetry', 'bridgePairToken(), { noRetry: true }');
has('P1 子控件 switch disabled', 'b.disabled = !!chk.disabled');
has('P1 子控件行点击 disabled', 'if (!chk || chk.disabled');
has('P1 CmdK 回填保选中', 'renderCmdk(cmdkInput.value, true)');
has('P1 CmdK 按键恢复选中', 'cmdkResults.findIndex(r => _cmdkKey(r) === prevKey)');
ok('P1 _cmdkKey file', ctx._cmdkKey({ type: 'file', f: { path: '/a' } }) === 'f:/a');
hasnt('P1 CmdK sel 硬编码0', "ck-item${i === 0 ? ' sel' : ''}");
has('P1 变体隐藏卡直达', "if(groupName==='AI 与 MCP'||groupName==='转写与 AI'){groupName='AI 与集成';}");
has('P1 变体 asr 直达', "items:['set-conc','set-engines','set-asr','set-automation','set-strategy','set-risk']");

// P2 前端 14
has('P2 清除搜索语法', "const b=$(\\'libKw\\')");
hasnt('P2 清除搜索坏语法', "$\\'(libKw)\\'");
has('P2 QuickLook 空格 filerow', "closest('.filerow,.work-card')");
hasnt('P2 a11y 空格劫持', "(e.key === 'Enter' || e.key === ' ') && e.target.getAttribute");
has('P2 QuickLook 撇号 data attr', 'data-qp-src="${escHtmlAttr(src)}"');
ok('P2 escHtmlAttr 撇号不加反斜杠', ctx.escHtmlAttr("a'b\"c") === 'a\'b&quot;c');
has('P2 QuickLook 切条停播', '切条先停播');
has('P2 抽屉 catch 串文件 text', 'if (el && _lastLibClick === _tp)');
has('P2 抽屉 catch 串文件 archive', 'cur.dataset.forPath === p');
has('P2 主页二选一取消恢复', '主页二选一取消同样恢复链接');
ok('P2 粘贴逗号不切 URL', JSON.stringify(ctx.splitPasteUrls('https://x.com/a?b=1,2')) === JSON.stringify(['https://x.com/a?b=1,2']));
ok('P2 粘贴逗号分隔多条', ctx.splitPasteUrls('https://a.com/1, https://b.com/2').length === 2);
ok('P2 粘贴换行分号', ctx.splitPasteUrls('https://a.com/1;https://b.com/2\nhttps://c.com/3').length === 3);
has('P2 顶栏引擎真值', '引擎缺失：');
hasnt('P2 顶栏恒报就绪', "let html = '<span class=\"tb-chip\"><span class=\"tb-dot\"></span>引擎就绪</span>'");
has('P2 CmdK 未扫描不谎报', '媒体库尚未扫描完成，暂不能判断');
has('P2 引擎表文案 本地较新', '>本地较新</span>');
has('P2 引擎进度恢复', 'window._engProgState[d.engine] = { pct: d.pct || 0, txt: _ptxt, boot: !!d.boot }');
has('P2 热路径 IPC 合并 engine', '_engStateInflight || Date.now() - _engStateAt < 10000');
has('P2 热路径 IPC 合并 risk', '_riskInflight || Date.now() - _riskAt < 5000');
has('P2 设置搜索输入', "setSearch.id='rvSetSearch'");
has('P2 设置搜索接线', "setSearch.oninput=()=>_setSearchDebounced(setSearch.value,conf.page)");
has('P2 确认卡连点', 'if (_confirmBusy) return;');
has('P2 模态 CtrlK inert 守卫', '模态打开时其余层 inert');
has('P2 invalidIds UI', '失效占位 ${invalidN}');

// P3 前端 3
has('P3 toast 错误不吞', '同文案错误重复发生不得被去重吞掉');
hasnt('P3 escAttr title 误用', 'title="${escAttr(');
hasnt('P3 重复 class', `onclick="removeSub('\${escAttr(sub.id)}')" class="danger"`);
{
  let dup = 0;
  for (const m of src.matchAll(/<[^>]*>/g)) if ((m[0].match(/class=/g) || []).length > 1) dup++;
  ok('P3 无重复 class 属性', dup === 0);
}

console.log(`evals_bughunt_frontend: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
