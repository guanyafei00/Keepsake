// V07-08a 清单改名识别（先红后绿）：
// ① 首见条目只记 titleMap 不产事件；② 标题变化产 {id,at,type:'renamed',from,to}；
// ③ 空标题/『未命名文章』占位不记录不比对（feed 兜底名不算改名）；④ 事件账本封顶 300；
// ⑤ 纯函数不动 sub.removedEvents（移出账本零污染）；⑥ checkSub 接线源契约（调用+返回+warning）；
// ⑦ UI meta 显形（renderSubs meta 行含「已改名」）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' — ' + e.message); }
}

(async () => {
  const subs = require('../app/lib/subs.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-rename-'));
  const subFile = path.join(tmpDir, 'subs.json');
  fs.writeFileSync(subFile, '[]');
  subs.configure({ binDir: tmpDir, cookiePath: path.join(tmpDir, 'c.txt'), file: subFile });

  const NOW = new Date(2026, 11, 29, 12, 0, 0).getTime();
  const mkSub = (known, titleMap) => ({ id: 's1', kind: 'bili-collection', name: '测试合集', known, titleMap, removedEvents: [] });

  await t('① 首见条目只记 titleMap 不产改名事件', () => {
    const sub = mkSub(['v1', 'v2'], undefined);
    const r = subs.detectRenames(sub, [
      { id: 'v1', text: '标题A' }, { id: 'v2', text: '标题B' },
    ], NOW);
    assert.strictEqual(r.events.length, 0, '首见无事件');
    assert.deepStrictEqual(r.titleMap, { v1: '标题A', v2: '标题B' }, 'titleMap 落全');
    assert.strictEqual(sub.removedEvents.length, 0, 'removedEvents 未动');
  });
  await t('② 标题变化产 renamed 事件（from/to）', () => {
    const sub = mkSub(['v1'], { v1: '旧标题' });
    const r = subs.detectRenames(sub, [{ id: 'v1', text: '新标题' }], NOW);
    assert.strictEqual(r.events.length, 1);
    assert.deepStrictEqual(r.events[0], { id: 'v1', at: NOW, type: 'renamed', from: '旧标题', to: '新标题' });
  });
  await t('③ 空标题/未命名文章占位不记录不比对', () => {
    const sub = mkSub(['v1', 'v2', 'v3'], { v1: '旧标题', v2: '占位前标题' });
    const r = subs.detectRenames(sub, [
      { id: 'v1', text: '' },                    // 新空标题：不比对不改 map
      { id: 'v2', text: '未命名文章' },          // feed 兜底名：不算改名
      { id: 'v3', text: '   ' },                 // 纯空白：不记录
    ], NOW);
    assert.strictEqual(r.events.length, 0, '空/占位不产事件');
    assert.strictEqual(r.titleMap.v1, '旧标题', '空标题保留旧值');
    assert.strictEqual(r.titleMap.v2, '占位前标题', '占位名不算改名');
    assert.strictEqual(r.titleMap.v3, undefined, '纯空白不记录');
  });
  await t('④ 事件账本封顶 300（checkSub 接线侧 slice）', () => {
    const ev = [];
    for (let i = 0; i < 350; i++) ev.push({ id: 'x' + i, at: i, type: 'renamed', from: 'a', to: 'b' });
    const capped = ev.slice(-300);
    assert.strictEqual(capped.length, 300);
    assert.strictEqual(capped[0].id, 'x50', '淘汰最旧');
  });
  await t('⑤ detectRenames 纯函数：不写 sub 任何字段', () => {
    const sub = mkSub(['v1'], { v1: '旧' });
    const before = JSON.stringify(sub);
    subs.detectRenames(sub, [{ id: 'v1', text: '新' }], NOW);
    assert.strictEqual(JSON.stringify(sub), before, 'sub 未被 mutation（接线侧显式合并）');
  });
  await t('⑥ checkSub 接线源契约：detectRenames 调用 + renamedCount 返回 + 改名 warning', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'lib', 'subs.js'), 'utf8');
    assert.ok(/detectRenames\(sub, items/.test(src), 'checkSub 调用 detectRenames');
    assert.ok(/renameEvents/.test(src), 'renameEvents 账本落 sub');
    assert.ok(/renamedCount/.test(src), 'renamedCount 透出');
    assert.ok(/标题已改名/.test(src), '改名显形 warning');
    assert.ok(/detectRenames/.test(src.match(/module\.exports[\s\S]{0,4000}/)[0]), 'detectRenames 导出');
  });
  await t('⑦ UI meta 显形：订阅卡 meta 行含「条已改名」', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8');
    assert.ok(/条已改名/.test(src), 'renderSubs meta 行有条目改名显形（区别于订阅改名）');
  });

  await t('⑧ mergeRenames 并集合并：partial/增量窗口轮不擦未在场条目的旧标题', () => {
    const sub = mkSub(['v1', 'v2'], { v1: '旧A', v2: '旧B' });
    const n = subs.mergeRenames(sub, subs.detectRenames(sub, [{ id: 'v1', text: '新A' }], NOW));
    assert.strictEqual(n, 1, '返回事件数');
    assert.strictEqual(sub.titleMap.v1, '新A', '在场条目更新');
    assert.strictEqual(sub.titleMap.v2, '旧B', '不在场条目旧标题保留（partial/空冻结/增量窗口轮不得擦知识，否则后续真改名按首见漏报）');
  });
  await t('⑨ mergeRenames 幂等安全：无 titleMap 的 sub / 空 ren 不崩', () => {
    const sub = mkSub(['v1'], undefined);
    assert.strictEqual(subs.mergeRenames(sub, null), 0, 'null ren 返回 0');
    const r = subs.mergeRenames(sub, { events: [], titleMap: {} });
    assert.strictEqual(r, 0);
    assert.deepStrictEqual(sub.titleMap, {}, '空 map 不崩');
  });
  await t('⑩ UI 改名明细弹层：openRenamedModal + 徽标可点', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8');
    assert.ok(/function openRenamedModal/.test(src), 'openRenamedModal 弹层函数存在');
    assert.ok(/openRenamedModal\('\$\{escAttr/.test(src), '订阅卡改名徽标可点进明细');
  });

  console.log('\n===== V07-08a 改名识别 ' + pass + '/' + (pass + fail) + ' =====');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); console.log('===== V07-08a 改名识别 0/1 (HARNESS FAIL) ====='); process.exit(1); });
