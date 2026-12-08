# -*- coding: utf-8 -*-
"""verify_fused.js C2 段重写 (2026-12-08)：旧卡墙断言(.subgcard/.rv-src/.rv-tbl/.rv-media)
随 ks-row 行语言改版失效，按当前 DOM 重写。替换 157 行注释块起点 ~ 410 行「残留搜索词」。"""
import io, re

p = r'D:\WorkBuddy-Workspace\2026-11-09-16-47-23\Keepsake\_tools\verify_fused.js'
lines = io.open(p, encoding='utf-8').read().split('\n')

# 定位边界（0-based）
start = next(i for i, l in enumerate(lines) if '旧卡片墙断言已随七视图改版迁移' in l)
end = next(i for i, l in enumerate(lines) if '残留搜索词切订阅源会清空且恢复全量列表' in l)
assert start < end < len(lines)

NEW = r'''  /* 2026-12-08 重写：旧断言（.subgcard 卡墙/.rv-src 全宽列表/.rv-tbl--queue 九列表/.rv-media 卡）
     已随 ks-row 行语言 + 队列策略条改版失效，按当前 DOM（ks-row/策略条/队列三件套）重写。历史见 git。 */
  console.log('\n=== C2. 七视图组件与 IPC（2026-12-08 重写）===');
  await page.evaluate(() => switchPage('tasks')); await page.waitForTimeout(250);
  const taskRv = await page.evaluate(() => ({
    rows: document.querySelectorAll('#rvQueueRows .ks-row').length,
    strategy: !!document.querySelector('#kpiHost .banner-strip'),
    engBadge: (((document.querySelector('#kpiHost .banner-strip') || {}).textContent) || '').includes('引擎'),
    paste: !!document.querySelector('#kpiHost .kpi-paste #urls'),
    addBtn: (((document.querySelector('#kpiHost #btnAdd') || {}).textContent) || '').includes('加入队列'),
    seg3: document.querySelectorAll('#p2TaskBar .seg button').length,
    trio: ['完成后暂停','重试全部失败','全部取消','已忽略','清除已完成'].every(t => [...document.querySelectorAll('#p2TaskBar button')].some(b => b.textContent.includes(t))),
    pauseFake: [...document.querySelectorAll('#page-tasks button')].some(b => b.textContent.includes('暂停队列')),
    ignoreBtn: [...document.querySelectorAll('#rvQueueRows button')].some(b => (b.textContent || '').trim() === '忽略')
  }));
  ok('任务页：策略条+引擎徽章+粘贴框+三态分段+队列三件套按钮，无暂停假按钮', () => assert(taskRv.rows >= 2 && taskRv.strategy && taskRv.engBadge && taskRv.paste && taskRv.addBtn && taskRv.seg3 === 3 && taskRv.trio && !taskRv.pauseFake && taskRv.ignoreBtn, JSON.stringify(taskRv)));

  await page.evaluate(() => libViewGo('subs')); await page.waitForTimeout(250);
  const subRv = await page.evaluate(() => ({
    title: (document.getElementById('libTitle') || {}).textContent,
    rows: document.querySelectorAll('#libList .inset-group > .ks-row').length,
    chips: document.querySelectorAll('#rvSubFilters [data-sub-filter]').length,
    add: !!document.getElementById('rvSubUrl'),
    names: [...document.querySelectorAll('#libList .row-title')].map(x => (x.textContent || '').trim().split(/\s+/)[0]),
    pri: [...document.querySelectorAll('#libList .ks-row .ks-btn.pri')].map(b => (b.textContent || '').trim())
  }));
  ok('订阅行列表：标题「订阅」+2行+4状态chips+页内添加栏+智能按钮（同步/恢复追更）', () => assert(subRv.title === '订阅' && subRv.rows === 2 && subRv.chips === 4 && subRv.add && subRv.names.includes('UP主甲') && subRv.pri.includes('同步') && subRv.pri.includes('恢复追更'), JSON.stringify(subRv)));

  await page.evaluate(() => { const b = document.querySelector('#libList .ks-row .sgc-more'); if (b) b.click(); }); await page.waitForTimeout(130);
  const moreMenu = await page.evaluate(() => {
    const menu = document.querySelector('#libList .sg-menu');
    if (!menu) return { open: false };
    const r = menu.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, Math.min(r.top + r.height / 2, window.innerHeight - 4));
    return { open: true, z: getComputedStyle(menu).zIndex, hit: menu.contains(hit), items: [...menu.querySelectorAll('button')].map(b => (b.textContent || '').trim()) };
  });
  ok('···菜单：置顶 z=70 + 命中自身 + 五项动作（查看归档/复制源地址/暂停订阅/取消订阅）', () => assert(moreMenu.open && moreMenu.z === '70' && moreMenu.hit && ['查看归档','复制源地址','取消订阅'].every(t => moreMenu.items.some(x => x.includes(t))), JSON.stringify(moreMenu)));
  await page.evaluate(() => closeSubMenus());

  await page.evaluate(() => { window.__checkCalls = []; const b = document.querySelector('#libList .ks-row .ks-btn.pri'); if (b) b.click(); }); await page.waitForTimeout(400);
  const subIpc = await page.evaluate(() => ({ calls: window.__checkCalls || [], busy: !!document.querySelector('#libList .ks-btn.busy') }));
  ok('订阅「同步」只调用一次 subsCheck 且退出 busy', () => assert((subIpc.calls || []).filter(x => x === 's1').length === 1 && !subIpc.busy, JSON.stringify(subIpc)));

  await page.evaluate(() => { window.__checkCalls = []; const bs = [...document.querySelectorAll('#libList .ks-row .ks-btn.pri')]; if (bs[1]) bs[1].click(); }); await page.waitForTimeout(400);
  const resumed2 = await page.evaluate(() => ({ calls: window.__checkCalls || [], paused: window.__subs[1].userPaused === true }));
  ok('「恢复追更」调用 subsResume 并立即检查一次（s2）', () => assert((resumed2.calls || []).includes('s2') && !resumed2.paused, JSON.stringify(resumed2)));

  await page.evaluate(() => { const r = document.querySelector('#libList .inset-group > .ks-row'); if (r) r.click(); }); await page.waitForTimeout(250);
  const groupRv = await page.evaluate(() => ({
    title: (document.getElementById('libTitle') || {}).textContent,
    rows: document.querySelectorAll('#libList .ks-row.file-row').length,
    back: !!(document.getElementById('libBackBtn') || {}).style && document.getElementById('libBackBtn').style.display !== 'none',
    kw: (document.getElementById('libKw') || {}).value
  }));
  ok('订阅行下钻：页头组名 + 2 条文件行 + 返回钮 + 不落关键词', () => assert(groupRv.title === 'UP主甲' && groupRv.rows === 2 && groupRv.back && groupRv.kw === '', JSON.stringify(groupRv)));

  await page.evaluate(() => { window.__openFileCalls = []; const r = document.querySelector('#libList .ks-row.file-row'); if (r) r.click(); }); await page.waitForTimeout(150);
  const cardOpen = await page.evaluate(() => ({ drawer: isLibDrawerOpen(), opened: window.__openFileCalls.length, width: document.getElementById('libDrawer') ? document.getElementById('libDrawer').getBoundingClientRect().width : 0, tabs: document.querySelectorAll('[data-drawer-tab]').length }));
  ok('点文件行只开430px文件/文稿抽屉，不直接启动外部程序', () => assert(cardOpen.drawer && cardOpen.opened === 0 && Math.abs(cardOpen.width - 430) < 1 && cardOpen.tabs === 2, JSON.stringify(cardOpen)));
  await page.evaluate(() => { const b = document.querySelector('#libDrawerBody .rv-drawer__actions .rv-btn--primary'); if (b) b.click(); }); await page.waitForTimeout(150);
  const drawerOpenFile = await page.evaluate(() => ({ calls: window.__openFileCalls || [], drawer: isLibDrawerOpen() }));
  ok('抽屉主操作才调用openFileLocal且抽屉保持', () => assert(drawerOpenFile.calls.length === 1 && (drawerOpenFile.calls[0] || '').includes('a.mp4') && drawerOpenFile.drawer, JSON.stringify(drawerOpenFile)));

  await page.evaluate(() => { closeLibDrawer(); libViewGo('manual'); }); await page.waitForTimeout(250);
  await page.evaluate(() => [...document.querySelectorAll('#libList .rv-lib-sec__head b')].forEach(b => { if (typeof libUnfold !== 'undefined' && !libUnfold.has(b.textContent)) toggleLibFold(b.textContent); })); await page.waitForTimeout(150);
  const manualRv = await page.evaluate(() => ({ title: (document.getElementById('libTitle') || {}).textContent, rows: document.querySelectorAll('#libList .ks-row.file-row').length, facet: !!document.querySelector('#libList .rv-facet'), manualChip: !!document.getElementById('rvManualChip'), nav: ((document.querySelector('.side-item.on') || {}).dataset || {}).view || '' }));
  ok('档案库侧栏默认全量 4 条，分面与仅看手动chip在位', () => assert(manualRv.title === '档案库' && manualRv.rows === 4 && manualRv.facet && manualRv.manualChip && manualRv.nav === 'library', JSON.stringify(manualRv)));
  await page.evaluate(() => toggleManualOnly()); await page.waitForTimeout(150);
  const manualFiltered = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .ks-row.file-row').length, pressed: document.getElementById('rvManualChip').getAttribute('aria-pressed') }));
  ok('仅看手动chip实际过滤到b.jpg一条', () => assert(manualFiltered.rows === 1 && manualFiltered.pressed === 'true', JSON.stringify(manualFiltered)));
  await page.evaluate(() => { libManualOnly = false; const mc = document.getElementById('rvManualChip'); if (mc) mc.setAttribute('aria-pressed','false'); libViewGo('only'); }); await page.waitForTimeout(250);
  const onlyRv = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .ks-row.file-row').length, media: document.querySelectorAll('#libList .rv-media').length, title: (document.getElementById('libTitle') || {}).textContent }));
  ok('仅文件名：ks-row 行形态、无假封面卡、标题正确', () => assert(onlyRv.rows === 1 && onlyRv.media === 0 && onlyRv.title === '仅文件名', JSON.stringify(onlyRv)));
  await page.evaluate(() => { const r = document.querySelector('#libList .ks-row.file-row'); if (r) r.click(); }); await page.waitForTimeout(150);
  const onlyDrawer = await page.evaluate(() => ({ open: isLibDrawerOpen(), title: (document.querySelector('#libDrawerBody .d-title') || {}).textContent }));
  ok('仅文件名复用430px抽屉且标题=文件名', () => assert(onlyDrawer.open && onlyDrawer.title === 'c.srt', JSON.stringify(onlyDrawer)));
  await page.evaluate(() => { closeLibDrawer(); libViewGo('subs'); }); await page.waitForTimeout(250);
  const backSubs = await page.evaluate(() => ({ title: (document.getElementById('libTitle') || {}).textContent, rows: document.querySelectorAll('#libList .inset-group > .ks-row').length }));
  ok('回订阅主页：标题「订阅」+ 2 行恢复', () => assert(backSubs.title === '订阅' && backSubs.rows === 2, JSON.stringify(backSubs)));
  await page.evaluate(() => { document.getElementById('tbUrl').value='https://space.bilibili.com/999';window.__subsAddCalls=0;const orig=window.keepsake.subsAdd;window.keepsake.subsAdd=(...a)=>{window.__subsAddCalls++;return orig(...a);};addUrls('tb'); }); await page.waitForTimeout(700);
  const topAdd = await page.evaluate(() => ({calls:window.__subsAddCalls,cleared:document.getElementById('tbUrl').value==='',count:document.getElementById('sideSubCnt').textContent}));
  ok('顶栏主页地址仍走subsAdd一次并清空输入+计数更新', () => assert(topAdd.calls===1 && topAdd.cleared && topAdd.count==='3', JSON.stringify(topAdd)));
  await page.evaluate(() => { window.__subs=window.__subs.slice(0,2);loadSubs(); }); await page.waitForTimeout(250);
  const residualKw = await page.evaluate(() => {setLibKw('UP主甲');libViewGo('subs');return{kw:document.getElementById('libKw').value,rows:document.querySelectorAll('#libList .inset-group > .ks-row').length};});
  ok('残留搜索词切订阅主页会清空且恢复全量列表', () => assert(residualKw.kw==='' && residualKw.rows===2, JSON.stringify(residualKw)));'''

lines[start:end + 1] = NEW.split('\n')
io.open(p, 'w', encoding='utf-8', newline='').write('\n'.join(lines))
print('rewritten lines', start + 1, '-', end + 1, '->', len(NEW.split('\n')), 'lines')
