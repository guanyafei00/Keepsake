// 守护台改版视觉验证：隔离 profile 启动 → CDP 注入模拟数据 → 截图
// 用法: node verify_dash_shot.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const EXE = 'D:\\Keepsake-Test-0.2.16\\Keepsake.exe';
const PROFILE = 'D:\\WorkBuddy-Workspace\\2026-11-09-16-47-23\\_audit_meta\\dash-test-profile';
const OUT = 'D:\\WorkBuddy-Workspace\\2026-11-09-16-47-23\\_audit_meta\\shot_dash_v2.png';
const PORT = 9337;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const proc = spawn(EXE, ['--user-data-dir=' + PROFILE, '--remote-debugging-port=' + PORT, '--no-sandbox'], { env, stdio: 'ignore' });
  console.log('[spawn] pid', proc.pid);

  const { chromium } = require('playwright');
  let page = null;
  for (let i = 0; i < 30 && !page; i++) {
    await sleep(1000);
    try {
      const browser = await chromium.connectOverCDP('http://127.0.0.1:' + PORT);
      const ctxs = browser.contexts();
      if (ctxs.length && ctxs[0].pages().length) { page = ctxs[0].pages()[0]; break; }
    } catch (e) { /* retry */ }
  }
  if (!page) { console.error('FAIL: no CDP page'); proc.kill(); process.exit(1); }
  console.log('[cdp] connected');
  await sleep(3000); // 等应用完成首轮渲染

  // 注入模拟数据（全局量均为 let，脚本作用域可直接赋值）
  const now = Date.now();
  const r = await page.evaluate((now) => {
    try {
      subsItems = [
        { id: 's1', name: '哔哩哔理', url: 'https://www.bilibili.com/x', knownCount: 42, sourceDeleted: 2, lastCheck: now - 36e5 },
        { id: 's2', name: '小红书', url: 'https://www.xiaohongshu.com/y', knownCount: 18, lastCheck: now - 72e5 },
        { id: 's3', name: '抖捆', url: 'https://www.douyin.com/z', knownCount: 31, lastCheck: now - 2 * 36e5, paused: true },
        { id: 's4', name: 'X', url: 'https://x.com/w', knownCount: 55, lastCheck: now - 5 * 6e4 },
        { id: 's5', name: '视频号', url: 'https://channels.weixin.qq.com/v', knownCount: 12, lastCheck: now - 26 * 36e5 }
      ];
      items = [
        { _subId: 's1', status: 'done', endTs: now - 864e5 },
        { _subId: 's1', status: 'done', endTs: now - 2 * 864e5 },
        { _subId: 's1', status: 'error', endTs: now - 3 * 864e5 },
        { _subId: 's2', status: 'done', endTs: now - 864e5 },
        { _subId: 's2', status: 'done', endTs: now - 2 * 864e5 },
        { _subId: 's4', status: 'done', endTs: now - 36e5 },
        { _subId: 's4', status: 'error', endTs: now - 5 * 36e5 }
      ];
      const mk = (name, up, site, mtime, size, kind) => ({ name, path: 'D:/x/' + name, kind, mtime, size, sizeText: null, hasText: false });
      const day = 864e5;
      const groups = [
        { key: 'g1', site: 'bilibili', uploader: '林间食光', fileCount: 2, sizeText: '134 MB', totalSize: 140e6, lastMtime: now - 2 * 36e5, files: [mk('深夜食堂：一个人的city慢煮生活.mp4', '林间食光', 'bilibili', now - 2 * 36e5, 128e6, 'video'), mk('2026 冬季家庭 12 食 vol.2.mp4', '林间食光', 'bilibili', now - 3 * day, 6.4e6, 'video')] },
        { key: 'g2', site: 'xiaohongshu', uploader: '一颗西柚', fileCount: 2, sizeText: '1.3 MB', totalSize: 1.3e6, lastMtime: now - 1 * 36e5, files: [mk('冬天番茄炖牛腩.jpg', '一颗西柚', 'xiaohongshu', now - 1 * 36e5, 0.9e6, 'image'), mk('整理师都不会告诉你的收纳思路.jpg', '一颗西柚', 'xiaohongshu', now - 4 * day, 0.4e6, 'image')] },
        { key: 'g3', site: 'douyin', uploader: '极客老周', fileCount: 2, sizeText: '85 MB', totalSize: 85e6, lastMtime: now - 3 * 36e5 - day, files: [mk('从零搭建家庭 NAS 全过程.mp4', '极客老周', 'douyin', now - day - 3 * 36e5, 82e6, 'video'), mk('路由器别再放弱电箱.mp4', '极客老周', 'douyin', now - 6 * day, 3e6, 'video')] },
        { key: 'g4', site: 'bilibili', uploader: '城市观察', fileCount: 2, sizeText: '90 MB', totalSize: 90e6, lastMtime: now - 5 * day, files: [mk('街头采访：你最后悔的一件事.mp4', '城市观察', 'bilibili', now - 5 * day, 84e6, 'video'), mk('菜市场经济学.mp4', '城市观察', 'bilibili', now - 8 * day, 6e6, 'video')] },
        { key: 'g5', site: 'twitter', uploader: 'tech_daily', fileCount: 1, sizeText: '2 MB', totalSize: 2e6, lastMtime: now - 9 * day, files: [mk('thread on local-first apps.mp4', 'tech_daily', 'twitter', now - 9 * day, 2e6, 'video')] }
      ];
      libData = { groups, totalFiles: 9, totalSize: 318e6, scannedAt: now - 2 * 6e4 };
      renderDash();
      const pg = document.getElementById('page-dash');
      if (pg) { document.querySelectorAll('.page.on').forEach(p => p.classList.remove('on')); pg.classList.add('on'); }
      // 藏掉首启引导（老坑：onboardMask 挡全屏）
      try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {}
      const mask = document.getElementById('onboardMask') || document.querySelector('.onboard-mask, #obMask');
      if (mask) mask.style.display = 'none';
      else document.querySelectorAll('body > div').forEach(d => { if ((d.textContent || '').includes('欢迎使用 Keepsake') && d.id !== 'page-dash') d.style.display = 'none'; });
      return { ok: true, kpis: document.getElementById('dashKpis').children.length, rows: document.querySelectorAll('.dash-trow').length, bars: document.querySelectorAll('.dash-tbars .bar').length };
    } catch (e) { return { ok: false, err: String(e && e.stack || e) }; }
  }, now);
  console.log('[seed]', JSON.stringify(r));
  if (!r.ok) { proc.kill(); process.exit(1); }

  await page.setViewportSize({ width: 1180, height: 1000 });
  await sleep(600);
  await page.screenshot({ path: OUT });
  console.log('[shot]', OUT);
  proc.kill();
  process.exit(0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
