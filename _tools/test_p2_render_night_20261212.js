// P2 渲染误操作/谎报组阻断测试（2026-12-12 夜审计，app/index.html 十一条）：
// ① 批量执行中取消勾选跳过+批量取消确认 ② libSelSet 幽灵清理
// ③ 可见集不含折叠组 ④ 删帖边界匹配+完整性不谎报 ⑤ 匹配缓存签名
// ⑥ 剪贴板单行框不粘连 ⑦ 添加订阅 await+首检失败显形 ⑧ 模态停媒体
// ⑨ 空格不劫持按钮 ⑩ 推送重建保焦点 ⑪ 测试推送保存失败停手
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };

const html = require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'index.html')) + require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'ui.js')) + require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'ui.css'))   ; // S5a
const extractFn = (name, endMarker) => {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '找不到 ' + name);
  const end = html.indexOf(endMarker, start);
  assert.ok(end > start, name + ' 结束标记缺失');
  return html.slice(start, end);
};

// ---------- ① 批量执行中取消勾选 + 批量取消确认 ----------
T('① bulkTasks：取消先确认、逐项复核选中集、跳过计数、不全清选中', () => {
  const seg = extractFn('bulkTasks', "\ndocument.addEventListener('change'");
  assert.ok(seg.includes("action === 'cancel' && !confirm("), '批量取消须确认框');
  const recheck = seg.indexOf('if (!selectedTaskIds.has(id)) { skipped++; continue; }');
  assert.ok(recheck >= 0 && recheck < seg.indexOf('window.keepsake.cancel(id)'), '执行前复核选中集');
  assert.ok(seg.includes('项已取消勾选未执行'), '跳过须显形');
  assert.ok(!seg.includes('selectedTaskIds.clear()'), '不得全清（执行中新勾选/跳过项状态被抹）');
});
T('① bulkLibDelete：逐项复核选中集、取消勾选不删、只清成功项', () => {
  const seg = extractFn('bulkLibDelete', '\nfunction renderLibrary()');
  const recheck = seg.indexOf('if (!libSelSet.has(p)) { skipped++; continue; }');
  assert.ok(recheck >= 0 && recheck < seg.indexOf('window.keepsake.libTrash(p)'), '删除前复核选中集');
  assert.ok(seg.includes('项已取消勾选未删除'), '跳过须显形');
  assert.ok(seg.includes('for (const p of succeeded) libSelSet.delete(p)'), '只移除成功项');
});

// ---------- ② 幽灵选中清理 ----------
T('② pruneLibSel：剪除已消失 path、保留现存、空集零操作', () => {
  const libSelSet = new Set(['/a.mp4', '/gone.mp4', '/b.mp4']);
  const pruneLibSel = eval(extractFn('pruneLibSel', '\nfunction syncLibBulk()') + '\npruneLibSel;');
  assert.strictEqual(pruneLibSel([{ f: { path: '/a.mp4' } }, { f: { path: '/b.mp4' } }]), 1);
  assert.deepStrictEqual([...libSelSet], ['/a.mp4', '/b.mp4']);
  assert.strictEqual(pruneLibSel([]), 2, '全库为空时全剪');
  assert.strictEqual(pruneLibSel([]), 0);
});
T('② renderLibrary/bulkLibDelete：仅扫描完整时剪幽灵并同步计数', () => {
  const seg = extractFn('renderLibrary', '\nfunction _clearLibFilterState()');
  assert.ok(seg.includes('if (libData.complete !== false) pruneLibSel(items);'), '不完整扫描不剪');
  assert.ok(seg.includes('syncLibBulk();'), '计数同步');
  const del = extractFn('bulkLibDelete', '\nfunction renderLibrary()');
  assert.ok(del.indexOf('pruneLibSel(libraryItems())') < del.indexOf('if (!libSelSet.size) return;'), '删除确认前先剪');
});

// ---------- ③ 可见集不含折叠组 ----------
T('③ 可见集：分组分支只含展开组、平铺分支才全 shown、订阅主页为空', () => {
  const seg = extractFn('renderLibrary', '\nfunction _clearLibFilterState()');
  assert.ok(seg.includes("libVisibleItems = shown.filter(it => libUnfold.has(it.g.uploader || '—'))"), '折叠组文件不算可见');
  assert.ok(!seg.includes('libVisibleItems = shown;   // P1'), '旧一律 shown 口径已除');
  assert.strictEqual((seg.match(/libVisibleItems = shown;/g) || []).length, 2, '仅 only/平铺两分支全 shown');
  assert.ok(seg.includes('libVisibleItems=[];renderSubsGallery()'), '订阅主页可见集为空');
});
T('③ libGroupSelectAll：折叠组先展开再选（选中项摆在眼前）', () => {
  const seg = extractFn('libGroupSelectAll', '\n// P1④ 批量删除确认范围文案');
  const unfold = seg.indexOf('libUnfold.add(up); renderLibrary();');
  assert.ok(unfold >= 0 && unfold < seg.indexOf('libVisibleSelectPaths(up, libVisibleItems)'), '先展开重算可见集再选');
});
T('③ 删除确认隐藏计数：折叠未展示项计入 hidden 并显形', () => {
  const libSelScopeText = eval(extractFn('libSelScopeText', '\nfunction clearLibSel()') + '\nlibSelScopeText;');
  const items = [
    { g: { uploader: '甲', site: 'bilibili' }, f: { path: '/1' } },
    { g: { uploader: '乙', site: 'x' }, f: { path: '/2' } },
  ];
  const text = libSelScopeText(['/1', '/2'], items, ['/1']);   // /2 在折叠组未展示
  assert.ok(text.includes('其中 1 项不在当前展示范围内'), text);
  assert.ok(text.includes('折叠'), '文案点明折叠');
});

// ---------- ④ 删帖边界匹配 + 完整性不谎报 ----------
T('④ goneIdInText/goneFileMatches：边界命中、子串/前缀/短 id 不误命中', () => {
  const goneIdInText = eval(extractFn('goneIdInText', '\nfunction goneFileMatches') + '\ngoneIdInText;');
  const goneFileMatches = eval(extractFn('goneFileMatches', '\n// gone id → 本地文件匹配') + '\ngoneFileMatches;');
  assert.strictEqual(goneIdInText('BV1gone1234', '标题 [BV1gone1234].mp4'), true, '方括号边界');
  assert.strictEqual(goneIdInText('1234567890', '1234567890_标题.jpg'), true, '下划线边界');
  assert.strictEqual(goneIdInText('12345', '视频2026123456号.mp4'), false, '更长数字串内不命中');
  assert.strictEqual(goneIdInText('BV1gone123', '[BV1gone1234].mp4'), false, '更长 id 前缀不命中');
  assert.strictEqual(goneIdInText('1234', '[1234].mp4'), false, '过短 id 不匹配（宁漏勿误）');
  assert.strictEqual(goneFileMatches({ name: 'x.mp4', src: { url: 'https://x.com/i/web/status/1234567890' } }, '1234567890'), true, '来源 URL 命中');
  assert.strictEqual(goneFileMatches({ name: '合集12345678901.mp4' }, '1234567890'), false);
  const match = extractFn('matchGoneFiles', '\n// 删帖三层 · 账本层');
  assert.ok(match.includes('goneFileMatches(f, id)') && !match.includes('.includes(needle)'), 'matchGoneFiles 走边界匹配');
  const objs = extractFn('goneFileObjs', '\nfunction openGoneItem');
  assert.ok(objs.includes('goneFileMatches(f, id)'), 'goneFileObjs 走边界匹配');
});
T('④ 完整性：无「本地完好/文件完整」谎报，结论带未验口径', () => {
  assert.ok(!html.includes('本地完好'), '本地完好已除');
  assert.ok(!/verdict =[^;]*文件完整/.test(html), 'verdict 不报文件完整');
  assert.ok(!/verdict =[^;]*与源头时长一致/.test(html), '未实测时长不得报一致');
  const seg = extractFn('openGoneItem', '\nasync function copyGoneUrl');
  assert.ok(seg.includes('本地留存（未验完整性）'));
  assert.ok(seg.includes('未匹配到本地文件'), '零文件不报留存');
  assert.ok(seg.includes('张数与源图集一致（未验文件内容）'), '张数实数可报但标注未验内容');
});

// ---------- ⑤ 匹配缓存签名 ----------
T('⑤ findGroupForSub 签名含 id+name+url+kind，改名/改址失效缓存', () => {
  const seg = extractFn('findGroupForSub', '\nfunction matchForSubCached');
  assert.ok(seg.includes("JSON.stringify(subs.map(x => [x.id, x.name || '', x.url || '', x.kind || '']))"), '签名含匹配输入全集');
  assert.ok(!seg.includes("subs.map(x => x.id).join(',')"), '旧只含 id 签名已除');
});

// ---------- ⑥ 剪贴板单行框 ----------
T('⑥ 剪贴板回填：单行 input 已有内容不填不粘连，多行才追加', () => {
  const start = html.indexOf('window.keepsake.onClipboardUrl');
  const seg = html.slice(start, html.indexOf('// ★★#6 输入框探测', start));
  const guard = seg.indexOf("box.tagName === 'INPUT' && box.value.trim()");
  assert.ok(guard >= 0 && guard < seg.indexOf("box.value = (box.value.trim()"), '单行框守卫在拼接前');
  assert.ok(seg.includes('未填入'), '不填须明示');
  assert.ok(seg.includes("dispatchEvent(new Event('input'"), '填入触发识别提示');
});

// ---------- ⑦ 添加订阅确认 ----------
T('⑦ addSubFromUrl：await loadSubs、首检失败显形、条数未知不编 0', () => {
  const seg = extractFn('addSubFromUrl', '\nasync function addSub()');
  assert.strictEqual((seg.match(/await loadSubs\(\)/g) || []).length, 2, '两次刷新都等落地');
  assert.ok(!seg.includes('catch (e) {}') || !/subsCheck\(r\.sub\.id\);\s*\} catch \(e\) \{\}/.test(seg), '首检失败不吞');
  assert.ok(seg.includes('x.ok === false'), '首检 ok:false 判定');
  assert.ok(seg.includes('首检失败'), '失败显形进确认文案');
  assert.ok(seg.includes('info.knownCount == null'), '条数未知判定');
  assert.ok(!seg.includes('info.knownCount || 0'), '不编 0 条');
  assert.ok(seg.indexOf('await loadSubs()') < seg.indexOf('subsItems.find'), '读 info 前已刷新');
});

// ---------- ⑧ 模态停媒体 ----------
T('⑧ closeModal/openModal：停播并卸 src，声音不后台继续', () => {
  const stop = extractFn('stopModalMedia', '\nfunction openModal');
  assert.ok(stop.includes("querySelectorAll('video,audio')") && stop.includes('v.pause()') && stop.includes("v.removeAttribute('src')"));
  const close = extractFn('closeModal', '\n// ===== 订阅关键词过滤');
  assert.ok(close.indexOf('stopModalMedia()') >= 0 && close.indexOf('stopModalMedia()') < close.indexOf("$('modal').style.display = 'none'"), '关闭先停播');
  const open = extractFn('openModal', '\nfunction closeModal');
  assert.ok(open.includes('stopModalMedia()'), '替换内容前停上一模态媒体');
});

// ---------- ⑨ 空格键 ----------
T('⑨ 空格：按钮/链接/组头不劫持，文件行保留 QuickLook', () => {
  const start = html.indexOf('// 空格键快速预览');
  const seg = html.slice(start, html.indexOf('// ←/→ 在预览浮层内循环切换', start));
  assert.ok(seg.includes("closest('button,a,summary,[role=\"button\"]:not(.file-row):not(.lib-card)')"), '交互元素让行');
  assert.ok(seg.indexOf('closest(') < seg.indexOf('e.preventDefault()'), '守卫在 preventDefault 前');
});

// ---------- ⑩ 焦点保持 ----------
T('⑩ _focusKeyOf/_restoreFocus：同键元素回焦、焦点已在容器内不抢', () => {
  const document = { body: { tagName: 'BODY' }, activeElement: null };
  const _focusKeyOf = eval(extractFn('_focusKeyOf', '\nfunction _restoreFocus') + '\n_focusKeyOf;');
  const _restoreFocus = eval(extractFn('_restoreFocus', '\nfunction _captureFocus') + '\n_restoreFocus;');
  const mkEl = (attrs, rowAttrs) => ({
    tagName: 'BUTTON', id: '', textContent: attrs.text || '',
    getAttribute: k => attrs[k] || null,
    closest: () => rowAttrs ? { getAttribute: k => rowAttrs[k] || null } : null,
    focused: false, focus() { this.focused = true; },
  });
  const btn = mkEl({ onclick: "cancel('t1')" }, { 'data-task-id': 't1' });
  const key = _focusKeyOf(btn);
  assert.strictEqual(key, "t1|BUTTON|cancel('t1')");
  const other = mkEl({ onclick: "cancel('t2')" }, { 'data-task-id': 't2' });
  const rebuilt = mkEl({ onclick: "cancel('t1')" }, { 'data-task-id': 't1' });
  const container = { contains: el => el === rebuilt || el === other, querySelectorAll: () => [other, rebuilt] };
  document.activeElement = document.body;   // 重建后焦点打回 body
  _restoreFocus(container, key);
  assert.ok(rebuilt.focused && !other.focused, '回焦同键重建元素');
  const rebuilt2 = mkEl({ onclick: "cancel('t1')" }, { 'data-task-id': 't1' });
  document.activeElement = rebuilt;   // 焦点已在容器内
  _restoreFocus({ contains: el => el === rebuilt, querySelectorAll: () => [rebuilt2] }, key);
  assert.ok(!rebuilt2.focused, '不抢已有焦点');
});
T('⑩ 三处列表重建前捕获焦点（队列/转写/档案）', () => {
  assert.ok(extractFn('render', '\nfunction toggleAllTasks').includes('_captureFocus(body)'));
  assert.ok(extractFn('renderTrans', '\nfunction checkTransModel').includes('_captureFocus(el)'));
  assert.ok(extractFn('renderLibrary', '\nfunction _clearLibFilterState()').includes('_captureFocus(el)'));
});

// ---------- ⑪ 测试推送 ----------
T('⑪ saveNotifyRemote 回传结果，测试推送保存失败停手不拿旧配置报送达', () => {
  const save = extractFn('saveNotifyRemote', '\nasync function testNotifyPush');
  assert.ok(save.includes('if (saveFailed(r)) return r;'), '失败回传');
  assert.ok(/return r;\n}\s*$/.test(save.trim()), '成功回传');
  const seg = extractFn('testNotifyPush', '\nasync function pickOutDir');
  const guard = seg.indexOf('saved.ok === false');
  assert.ok(guard >= 0 && guard < seg.indexOf('notifyTestPush()'), '保存失败在发送前停手');
  assert.ok(seg.includes('未发送测试推送'), '停手明示');
});

console.log(`----\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
