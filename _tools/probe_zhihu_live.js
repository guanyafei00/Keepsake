// 知乎游客态抓取机制实证（playwright 模拟 zhihu.js 的窗口内收集逻辑，不改任何 app 代码）
'use strict';
const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.PW_CHROME_PATH });
  const page = await browser.newPage({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 780, height: 900 },
  });
  const url = process.argv[2] || 'https://www.zhihu.com/people/exmbugg/posts';
  await page.goto(url, { timeout: 30000, waitUntil: 'domcontentloaded' }).catch(() => {});
  await page.waitForTimeout(3000);
  const finalUrl = page.url();
  console.log('final URL:', finalUrl);
  if (/signin|unhuman|login|signup/i.test(finalUrl)) { console.log('被跳登录/风控页 —— zhihuExpired 语义会触发'); await browser.close(); process.exit(2); }
  // 滚动 2 轮（模拟 zhihu.js）
  for (let i = 0; i < 2; i++) {
    await page.evaluate(() => window.scrollBy(0, 1500));
    await page.waitForTimeout(1800);
  }
  const links = await page.evaluate(() => {
    const out = [];
    const as = document.querySelectorAll('a[href]');
    for (const a of as) {
      const h = a.getAttribute('href') || '';
      if (h.indexOf('/p/') < 0 && h.indexOf('/answer/') < 0) continue;
      out.push({ href: a.href || h, text: (a.textContent || '').trim().slice(0, 120) });
    }
    return out;
  });
  const nick = await page.evaluate(() => {
    const el = document.querySelector('.ProfileHeader-name, [class*="AuthorInfo-name"] [class*="name"]');
    return el ? el.textContent.trim() : (document.title || '');
  });
  console.log('nick:', nick);
  console.log('collected raw links:', links.length);
  // 与 app/lib/zhihu.js parseZhihuAnchors 同款归一
  const items = []; const seen = new Set();
  for (const l of links) {
    const m1 = (l.href || '').match(/(?:^|\.)zhihu\.com\/p\/(\d+)/i) || (l.href || '').match(/zhuanlan\.zhihu\.com\/p\/(\d+)/i);
    const m2 = (l.href || '').match(/zhihu\.com\/question\/(\d+)\/answer\/(\d+)/i);
    let id = null;
    if (m1) id = 'a' + m1[1]; else if (m2) id = 'q' + m2[1] + '-' + m2[2];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    items.push({ id, text: (l.text || '').replace(/\s+/g, ' ').trim().slice(0, 50) });
  }
  console.log('normalized items:', items.length);
  items.slice(0, 8).forEach((it, i) => console.log('  #' + (i + 1), it.id, '|', it.text));
  await browser.close();
  process.exit(items.length ? 0 : 3);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
