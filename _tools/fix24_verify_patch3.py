# -*- coding: utf-8 -*-
"""verify_fused E/F2 段重写 (2026-12-08)：.rv-media 卡 → lib-group 展开 + ks-row.file-row"""
import io

p = r'D:\WorkBuddy-Workspace\2026-11-09-16-47-23\Keepsake\_tools\verify_fused.js'
s = io.open(p, encoding='utf-8').read()

edits = [
# ---- E 段：点档案卡 → 展开组 + 点文件行 ----
("""  await page.evaluate(() => { document.getElementById('libKw').value = ''; setLibKw(''); libViewGo('manual'); });
  await page.waitForTimeout(300);
  await page.evaluate(() => document.querySelector('#libList .rv-media').click());
  await page.waitForTimeout(200);""",
 """  await page.evaluate(() => { document.getElementById('libKw').value = ''; setLibKw(''); libViewGo('manual'); });
  await page.waitForTimeout(300);
  await page.evaluate(() => [...document.querySelectorAll('#libList .lib-group-head')].forEach(h => { if (h.getAttribute('aria-expanded') !== 'true') h.click(); }));
  await page.waitForTimeout(200);
  await page.evaluate(() => { const r = document.querySelector('#libList .ks-row.file-row'); if (r) r.click(); });
  await page.waitForTimeout(200);""", 1),
# ---- F2：订阅下钻点文件行 ----
("""  await page.evaluate(() => { document.getElementById('libKw').value = ''; setLibKw(''); libViewGo('subs'); enterLibGroup('g1'); });
  await page.waitForTimeout(300);
  await page.evaluate(() => document.querySelector('#libList .rv-media').click());
  await page.waitForTimeout(200);""",
 """  await page.evaluate(() => { document.getElementById('libKw').value = ''; setLibKw(''); libViewGo('subs'); enterLibGroup('g1'); });
  await page.waitForTimeout(300);
  await page.evaluate(() => { const r = document.querySelector('#libList .ks-row.file-row'); if (r) r.click(); });
  await page.waitForTimeout(200);""", 1),
("  ok('订阅下钻：98px紧凑卡+真实file://封面+点卡开单文件抽屉', () => assert(st.drawer && st.title === 'a.mp4' && st.coverImg && st.kindPill === 2, JSON.stringify(st)));",
 "  ok('订阅下钻：点文件行开单文件抽屉（ks-row 行形态）', () => assert(st.drawer && st.title === 'a.mp4', JSON.stringify(st)));", 1),
# ---- F2：档案库全量 4 条（展开后数行） ----
("""  await page.evaluate(() => { document.getElementById('libKw').value = ''; setLibKw(''); libViewGo('manual'); });
  await page.waitForTimeout(250);
  st = await page.evaluate(() => ({ cards: document.querySelectorAll('#libList .rv-media').length, tags: document.querySelectorAll('#libList .rv-tag').length, title: libTitle.textContent }));
  ok('档案库入口默认全量4条；手动保存仅作为分面chip', () => assert(st.cards === 4 && st.title === '档案库', JSON.stringify(st)));""",
 """  await page.evaluate(() => { document.getElementById('libKw').value = ''; setLibKw(''); libViewGo('manual'); });
  await page.waitForTimeout(250);
  await page.evaluate(() => [...document.querySelectorAll('#libList .lib-group-head')].forEach(h => { if (h.getAttribute('aria-expanded') !== 'true') h.click(); }));
  await page.waitForTimeout(200);
  st = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .ks-row.file-row').length, title: libTitle.textContent }));
  ok('档案库入口默认全量4条（按人分组展开后）；手动保存仅作为chip', () => assert(st.rows === 4 && st.title === '档案库', JSON.stringify(st)));""", 1),
("  st = await page.evaluate(() => ({ cards: document.querySelectorAll('#libList .rv-media').length, pressed: document.getElementById('rvManualChip').getAttribute('aria-pressed'), title: libTitle.textContent }));",
 "  st = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .ks-row.file-row').length, pressed: document.getElementById('rvManualChip').getAttribute('aria-pressed'), title: libTitle.textContent }));", 1),
("  ok('仅看手动chip：b.jpg一条且页头仍为档案库', () => assert(st.cards === 1 && st.pressed === 'true' && st.title === '档案库', JSON.stringify(st)));",
 "  ok('仅看手动chip：b.jpg一条且页头仍为档案库', () => assert(st.rows === 1 && st.pressed === 'true' && st.title === '档案库', JSON.stringify(st)));", 1),
("  st = await page.evaluate(() => document.querySelectorAll('#libList .rv-media').length);\n  ok('档案库×视频分段：2张视频卡（a.mp4/c.mp4）', () => assert(st === 2, 'cards=' + st));",
 "  st = await page.evaluate(() => document.querySelectorAll('#libList .ks-row.file-row').length);\n  ok('档案库×视频分段：2条视频行（a.mp4/c.mp4）', () => assert(st === 2, 'rows=' + st));", 1),
("""  st = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .rv-src').length, media: document.querySelectorAll('#libList .rv-media').length, title: libTitle.textContent }));
  ok('回订阅源：全宽列表2行且不被残留类型分段穿透', () => assert(st.rows === 2 && st.media === 0 && st.title === '订阅源', JSON.stringify(st)));""",
 """  st = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .inset-group > .ks-row').length, media: document.querySelectorAll('#libList .rv-media').length, title: libTitle.textContent }));
  ok('回订阅源：订阅行2行且不被残留类型分段穿透', () => assert(st.rows === 2 && st.media === 0 && st.title === '订阅源', JSON.stringify(st)));""", 1),
]

miss = []
for old, new, cnt in edits:
    n = s.count(old)
    if n != cnt:
        miss.append((n, cnt, old[:60].replace('\n', ' '))); continue
    s = s.replace(old, new)

io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('MISSED:', miss if miss else 'none')
