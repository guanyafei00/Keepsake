# -*- coding: utf-8 -*-
"""verify_fused 修补五：residual 异步恢复等待 + 设置搜索断言改现状契约"""
import io

p = r'D:\WorkBuddy-Workspace\2026-11-09-16-47-23\Keepsake\_tools\verify_fused.js'
s = io.open(p, encoding='utf-8').read()

edits = [
# residual：libViewGo 触发 loadLibrary(true)（先骨架后 await 填充），等恢复完再测
("""  const residualKw = await page.evaluate(() => {setLibKw('UP主甲');libViewGo('subs');return{kw:document.getElementById('libKw').value,rows:document.querySelectorAll('#libList .inset-group > .ks-row').length,rowInfo:[...document.querySelectorAll('#libList .inset-group > .ks-row')].map(r=>(String(r.className)+'|'+(r.textContent||'').slice(0,20)).slice(0,60)),diag:'view='+libView+' libData='+(libData?('keys='+Object.keys(libData).join(',')+' groups='+(libData.groups||[]).length):'null')+' subsItems='+(Array.isArray(subsItems)?subsItems.length:typeof subsItems)};});
  await page.waitForTimeout(300);""",
 """  await page.evaluate(() => { setLibKw('UP主甲'); libViewGo('subs'); });
  await page.waitForTimeout(400);
  const residualKw = await page.evaluate(() => ({kw:document.getElementById('libKw').value,rows:document.querySelectorAll('#libList .inset-group > .ks-row').length,rowInfo:[...document.querySelectorAll('#libList .inset-group > .ks-row')].map(r=>(String(r.className)+'|'+(r.textContent||'').slice(0,20)).slice(0,60))}));""", 1),
# 设置搜索：页内搜索已撤（2026-12-07），改验证「搜索撤 + seg 四段」
("""  const setSearch = await page.evaluate(() => {switchPage('settings');const s=document.getElementById('rvSetSearch');s.value='代理';s.dispatchEvent(new Event('input'));const visible=[...document.querySelectorAll('#page-settings .setCard[data-set-id]')].filter(c=>!c.hidden).map(c=>c.id);s.value='';s.dispatchEvent(new Event('input'));return visible;});
  ok('设置搜索按真实卡片内容过滤并命中代理卡', () => assert(setSearch.length===1 && setSearch[0]==='set-proxy', JSON.stringify(setSearch)));""",
 """  const setSearch = await page.evaluate(() => ({ searchGone: !document.getElementById('rvSetSearch') && !document.querySelector('#page-settings input.setSearch'), nav: document.querySelectorAll('#rvSetNav .setNavItem').length }));
  ok('设置页页内搜索已撤（2026-12-07 拍板），seg 四段切换在位', () => assert(setSearch.searchGone && setSearch.nav === 4, JSON.stringify(setSearch)));""", 1),
]

miss = []
for old, new, cnt in edits:
    n = s.count(old)
    if n != cnt:
        miss.append((n, cnt, old[:60].replace('\n', ' '))); continue
    s = s.replace(old, new)

io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('MISSED:', miss if miss else 'none')
