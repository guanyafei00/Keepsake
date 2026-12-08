// 临时测量：系统视图设置项模块间距/圆角（2026-12-08 二修验证）
// 用法：NODE_PATH=<playwright node_modules> node _tools/measure_setcard_spacing.js
const path = require('path');
const fs = require('fs');
const os = require('os');

(async () => {
  const { _electron: electron } = require('playwright');
  const e2eDir = path.join(os.tmpdir(), 'keepsake-e2e-setcard-' + Date.now());
  const electronExe = path.join(__dirname, '../app/node_modules/electron/dist/electron.exe');
  const env = { ...process.env, KEEPSAKE_CAPTURE: '1', KEEPSAKE_E2E_DIR: e2eDir };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: fs.existsSync(electronExe) ? electronExe : undefined,
    args: [path.resolve(__dirname, '../app')],
    env
  });
  const win = await app.firstWindow();
  win.on('pageerror', e => console.log('PAGEERROR:', e.message));
  await win.waitForLoadState('domcontentloaded');
  await win.evaluate(() => {
    try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {}
    document.getElementById('onboardMask')?.remove();
  });
  await win.evaluate(() => window.switchPage('settings'));
  await win.waitForTimeout(500);

  const m = await win.evaluate(() => {
    const cs = el => getComputedStyle(el);
    const panels = [...document.querySelectorAll('[data-set-panel]')];
    const visible = panels.filter(p => !p.hidden);
    const sec = visible[0]?.closest('.rv-set');
    const cards = visible.length ? [...visible[0].querySelectorAll(':scope > div > details.setCard, :scope > div > .setCard, :scope > div > .rv-set__state')] : [];
    const rects = cards.map(c => { const r = c.getBoundingClientRect(); return { id: c.id || c.className, top: r.top, bottom: r.bottom, br: cs(c).borderRadius, bg: cs(c).backgroundColor, bw: cs(c).borderTopWidth, pad: cs(c).paddingTop }; });
    const gaps = [];
    for (let i = 1; i < rects.length; i++) gaps.push(Math.round(rects[i].top - rects[i - 1].bottom));
    const secStyle = sec ? cs(sec) : null;
    const contentDiv = sec ? sec.querySelector(':scope > div:last-child') : null;
    return {
      visiblePanels: visible.map(p => p.dataset.setPanel),
      sec: secStyle ? { radius: secStyle.borderRadius, bg: secStyle.backgroundColor, border: secStyle.borderTopWidth + ' ' + secStyle.borderTopStyle } : null,
      contentDisplay: contentDiv ? cs(contentDiv).display : null,
      contentGap: contentDiv ? cs(contentDiv).rowGap : null,
      cards: rects, gaps,
      summaryPad: (() => { const s = visible[0]?.querySelector('details.setCard > summary'); return s ? cs(s).padding : null; })()
    };
  });
  console.log(JSON.stringify(m, null, 2));

  // 断言
  let fail = 0;
  const assert = (c, msg) => { if (!c) { console.log('FAIL:', msg); fail++; } else console.log('PASS:', msg); };
  assert(m.sec && m.sec.radius === '0px' && (m.sec.bg === 'rgba(0, 0, 0, 0)' || m.sec.bg === 'transparent'), '段容器已透明化（radius=' + m.sec?.radius + ' bg=' + m.sec?.bg + '）');
  assert(m.contentDisplay === 'flex' && m.contentGap === '12px', '内容栈 flex column gap 12px');
  assert(m.cards.length >= 3, '可见设置模块数 >= 3（实际 ' + m.cards.length + '）');
  m.cards.forEach((c, i) => {
    assert(c.br === '10px', '模块[' + i + '] ' + c.id + ' 圆角 10px');
    assert(c.bg !== 'rgba(0, 0, 0, 0)' && c.bg !== 'transparent', '模块[' + i + '] ' + c.id + ' 有卡片底色');
    assert(parseFloat(c.bw) > 0, '模块[' + i + '] ' + c.id + ' 有边框 ' + c.bw);
  });
  m.gaps.forEach((g, i) => assert(g === 12 || (i === 0 && g >= 30 && g <= 60), '模块[' + i + ']→[' + (i + 1) + '] 间距 ' + g + 'px（12 为卡片间距；首对夹 rv-meta 提示行，属预期）'));

  // 深浅两主题截图
  await win.screenshot({ path: path.join(__dirname, '../deliverables/v0311/setcard-spacing-light.png') });
  await win.evaluate(() => { try { window.setUiTheme('dark'); } catch (e) { document.documentElement.dataset.theme = 'dark'; } });
  await win.waitForTimeout(400);
  await win.screenshot({ path: path.join(__dirname, '../deliverables/v0311/setcard-spacing-dark.png') });

  console.log(fail === 0 ? '\nALL PASS' : '\n' + fail + ' FAIL');
  await app.close();
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
