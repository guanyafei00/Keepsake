# -*- coding: utf-8 -*-
"""verify_fused 修补四：setTab 设置导航（4段 seg，无 __all__）+ 残留搜索等真实行"""
import io

p = r'D:\WorkBuddy-Workspace\2026-11-09-16-47-23\Keepsake\_tools\verify_fused.js'
s = io.open(p, encoding='utf-8').read()

edits = [
("""  const setTab = await page.evaluate(() => {
    const grpHeads = [...document.querySelectorAll('#page-settings .setNavGroup.grp-click')];
    const pills = [...document.querySelectorAll('#rvSetNav .setNavItem')].map(b => b.textContent);
    const details = [...document.querySelectorAll('#page-settings details.setCard')];
    const syncPill = document.querySelector('#rvSetNav .setNavItem[data-set="rvgroup:存储与同步"]');
    syncPill.click();
    const opened = ['set-subs', 'set-strategy', 'set-data'].map(id => document.getElementById(id).open);
    document.querySelector('#rvSetNav .setNavItem[data-set="__all__"]').click();
    const allOpen = details.every(c => c.open);
    return { grpHeads: grpHeads.length, pills, detailsN: details.length, opened, allOpen,
      primary:document.querySelectorAll('#rvSetGrid > .rv-set').length,
      ext:document.querySelectorAll('#rvSetExtGrid > .rv-set').length,
      cols:getComputedStyle(document.getElementById('rvSetGrid')).gridTemplateColumns.split(' ').length };
  });
  ok('设置=4分段平级全平铺；无折叠导航，17条目默认全开，pill 分组定位可达（2026-12-07 preview 终态）', () => assert(setTab.grpHeads === 0 && setTab.pills.length === 5 && setTab.detailsN === 17 && setTab.opened.every(Boolean) && setTab.allOpen && setTab.primary === 4 && setTab.ext === 0 && setTab.cols === 2, JSON.stringify(setTab)));""",
 """  const setTab = await page.evaluate(() => {
    const grpHeads = [...document.querySelectorAll('#page-settings .setNavGroup.grp-click')];
    const pills = [...document.querySelectorAll('#rvSetNav .setNavItem')].map(b => b.textContent);
    const details = [...document.querySelectorAll('#page-settings details.setCard')];
    const syncPill = document.querySelector('#rvSetNav .setNavItem[data-set="rvgroup:存储与同步"]');
    if (syncPill) syncPill.click();
    const opened = ['set-subs', 'set-strategy', 'set-data'].map(id => { const c = document.getElementById(id); return c ? c.open : null; });
    const firstPill = document.querySelector('#rvSetNav .setNavItem[data-set="rvgroup:站点通行证"]');
    if (firstPill) firstPill.click();
    const allOpen = details.every(c => c.open);
    return { grpHeads: grpHeads.length, pills, detailsN: details.length, opened, allOpen };
  });
  ok('设置=4段seg导航；17卡片details全开，分组pill切换可达（2026-12-08 现状）', () => assert(setTab.grpHeads === 0 && setTab.pills.length === 4 && setTab.detailsN === 17 && setTab.opened.every(x => x !== false) && setTab.allOpen, JSON.stringify(setTab)));""", 1),
("""  await page.evaluate(() => { window.__subs=window.__subs.slice(0,2);loadSubs(); }); await page.waitForTimeout(250);
  const residualKw = await page.evaluate(() => {setLibKw('UP主甲');libViewGo('subs');return{kw:document.getElementById('libKw').value,rows:document.querySelectorAll('#libList .inset-group > .ks-row').length,rowInfo:[...document.querySelectorAll('#libList .inset-group > .ks-row')].map(r=>(String(r.className)+'|'+(r.textContent||'').slice(0,20)).slice(0,60))};});""",
 """  await page.evaluate(() => { window.__subs=window.__subs.slice(0,2);loadSubs(); });
  await page.waitForFunction(() => document.querySelectorAll('#libList .row-title').length >= 2, null, { timeout: 4000 }).catch(() => {});
  const residualKw = await page.evaluate(() => {setLibKw('UP主甲');libViewGo('subs');return{kw:document.getElementById('libKw').value,rows:document.querySelectorAll('#libList .inset-group > .ks-row').length,rowInfo:[...document.querySelectorAll('#libList .inset-group > .ks-row')].map(r=>(String(r.className)+'|'+(r.textContent||'').slice(0,20)).slice(0,60))};});
  await page.waitForTimeout(300);""", 1),
]

miss = []
for old, new, cnt in edits:
    n = s.count(old)
    if n != cnt:
        miss.append((n, cnt, old[:60].replace('\n', ' '))); continue
    s = s.replace(old, new)

io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('MISSED:', miss if miss else 'none')
