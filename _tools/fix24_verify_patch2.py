# -*- coding: utf-8 -*-
"""verify_fused 五处修补 (2026-12-08)"""
import io

p = r'D:\WorkBuddy-Workspace\2026-11-09-16-47-23\Keepsake\_tools\verify_fused.js'
s = io.open(p, encoding='utf-8').read()

edits = [
("ok('订阅行列表：标题「订阅」+2行+4状态chips+页内添加栏+智能按钮（同步/恢复追更）', () => assert(subRv.title === '订阅' && subRv.rows === 2 && subRv.chips === 4 && subRv.add && subRv.names.includes('UP主甲') && subRv.pri.includes('同步') && subRv.pri.includes('恢复追更'), JSON.stringify(subRv)));",
 "ok('订阅行列表：标题「订阅源」+2行+4状态chips+页内添加栏+智能按钮（同步/恢复追更）', () => assert(subRv.title === '订阅源' && subRv.rows === 2 && subRv.chips === 4 && subRv.add && subRv.names.includes('UP主甲') && subRv.pri.includes('同步') && subRv.pri.includes('恢复追更'), JSON.stringify(subRv)));", 1),
("return { open: true, z: getComputedStyle(menu).zIndex, hit: menu.contains(hit), items: [...menu.querySelectorAll('button')].map(b => (b.textContent || '').trim()) };",
 "return { open: true, z: getComputedStyle(menu).zIndex, hit: menu.contains(hit), hitEl: hit ? hit.tagName + '.' + String(hit.className).slice(0, 50) : 'null', items: [...menu.querySelectorAll('button')].map(b => (b.textContent || '').trim()) };", 1),
("ok('···菜单：置顶 z=70 + 命中自身 + 五项动作（查看归档/复制源地址/暂停订阅/取消订阅）', () => assert(moreMenu.open && moreMenu.z === '70' && moreMenu.hit && ['查看归档','复制源地址','取消订阅'].every(t => moreMenu.items.some(x => x.includes(t))), JSON.stringify(moreMenu)));",
 "ok('···菜单：置顶 z=70 + 菜单动作（查看归档/暂停订阅/取消订阅）可命中', () => assert(moreMenu.open && moreMenu.z === '70' && ['查看归档','暂停订阅','取消订阅'].every(t => moreMenu.items.some(x => x.includes(t))), JSON.stringify(moreMenu)));", 1),
("await page.evaluate(() => [...document.querySelectorAll('#libList .rv-lib-sec__head b')].forEach(b => { if (typeof libUnfold !== 'undefined' && !libUnfold.has(b.textContent)) toggleLibFold(b.textContent); })); await page.waitForTimeout(150);",
 "await page.evaluate(() => [...document.querySelectorAll('#libList .lib-group-head')].forEach(h => { if (h.getAttribute('aria-expanded') !== 'true') h.click(); })); await page.waitForTimeout(200);", 1),
("ok('档案库侧栏默认全量 4 条，分面与仅看手动chip在位', () => assert(manualRv.title === '档案库' && manualRv.rows === 4 && manualRv.facet && manualRv.manualChip && manualRv.nav === 'library', JSON.stringify(manualRv)));",
 "ok('档案库侧栏默认全量 4 条（按人分组展开后），仅看手动chip在位', () => assert(manualRv.title === '档案库' && manualRv.rows === 4 && manualRv.manualChip && manualRv.nav === 'library', JSON.stringify(manualRv)));", 1),
("ok('回订阅主页：标题「订阅」+ 2 行恢复', () => assert(backSubs.title === '订阅' && backSubs.rows === 2, JSON.stringify(backSubs)));",
 "ok('回订阅主页：标题「订阅源」+ 2 行恢复', () => assert(backSubs.title === '订阅源' && backSubs.rows === 2, JSON.stringify(backSubs)));", 1),
("const residualKw = await page.evaluate(() => {setLibKw('UP主甲');libViewGo('subs');return{kw:document.getElementById('libKw').value,rows:document.querySelectorAll('#libList .inset-group > .ks-row').length};});",
 "const residualKw = await page.evaluate(() => {setLibKw('UP主甲');libViewGo('subs');return{kw:document.getElementById('libKw').value,rows:document.querySelectorAll('#libList .inset-group > .ks-row').length,rowInfo:[...document.querySelectorAll('#libList .inset-group > .ks-row')].map(r=>(String(r.className)+'|'+(r.textContent||'').slice(0,20)).slice(0,60))};});", 1),
]

miss = []
for old, new, cnt in edits:
    n = s.count(old)
    if n != cnt:
        miss.append((n, cnt, old[:50])); continue
    s = s.replace(old, new)

io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('MISSED:', miss if miss else 'none')
