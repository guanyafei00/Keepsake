// V08-03b 说话人分离/标注/改名 真窗端到端（真 Electron + CDP 9406，隔离 userData + 隔离 outDir；不装 FunASR 走优雅失败路径）：
//   ① 默认 diarizeOn=false；设置页 #diarizeChk 未勾选；preload/UI 接口齐全
//   ② subWorkbench 打开带 dialog.speakers.json 的 4 句字幕：每句说话人下拉按重叠对齐（SPK0,SPK0,SPK1,SPK1），说话人栏 2 个可改名输入
//   ③ 说话人改名（模拟用户输入+change）：UI 下拉选项即时变「小明」，.speakers.json 落盘 names.SPK0=小明
//   ④ 手工标注：第 3 句选「＋ 新说话人」→ 自动分配 SPK2（说话人3）；第 4 句改标 SPK0 → 落盘分段正确
//   ⑤ 拆分第 2 句后两半仍按时间锚点标 SPK0（不丢标注）
//   ⑥ 设置页勾选 #diarizeChk（saveDiarize 真路径）：落盘 diarizeOn=true，本机无 funasr 时返回 probe.ok=false 仅提示；
//      subDiarize 失败原因含 FunASR 且不破坏已有 speakers；关闭后 diarizeOn=false
//   ⑦ 关闭工作台 + 全程无 JS 异常
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-diar-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9406;
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => {
  const req = http.get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
  req.on('error', rej);
});
function cdpEval(wsUrl, expr, timeoutMs = 90000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 800)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}

const SRT = [
  '1', '00:00:00,500 --> 00:00:03,000', '傍晚的时候，小镇的街道慢慢安静下来。', '',
  '2', '00:00:03,200 --> 00:00:07,000', '卖糖葫芦的老人慢慢收起摊子。', '',
  '3', '00:00:07,200 --> 00:00:09,000', '孩子们，回家吃饭啦！', '',
  '4', '00:00:09,100 --> 00:00:10,800', '好嘞，马上回来。', '',
].join('\n');

const SPK = { v: 1, engine: 'funasr-campplus', at: 0, spks: ['SPK0', 'SPK1'], names: { SPK0: '说话人1', SPK1: '说话人2' },
  cues: [{ start: 0, end: 7200, spk: 'SPK0' }, { start: 7200, end: 11000, spk: 'SPK1' }] };

(async () => {
  let el = null;
  try {
    fs.mkdirSync(DL, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false, aiKey: '', aiUrl: '', aiModel: '',
    }, null, 2));
    const media = path.join(DL, 'dialog.mp4');
    fs.writeFileSync(media, 'fake-media-bytes');
    fs.writeFileSync(path.join(DL, 'dialog.srt'), SRT, 'utf8');
    const spkFile = path.join(DL, 'dialog.speakers.json');
    fs.writeFileSync(spkFile, JSON.stringify(SPK), 'utf8');
    // 词级时间戳（V08-03b）：<媒体名>.words.json，与字幕同目录
    const wordsFile = path.join(DL, 'dialog.words.json');
    fs.writeFileSync(wordsFile, JSON.stringify({ v: 1, engine: 'faster-whisper', words: [
      [500, 900, '傍晚'], [900, 1100, '的'], [1100, 1500, '时候'], [1500, 1900, '小镇'], [1900, 2300, '街道'], [2300, 3000, '安静'],
      [3200, 3600, '卖糖'], [3600, 4100, '葫芦'], [4100, 4800, '的老人'], [4800, 5400, '收起'], [5400, 6000, '摊子'],
    ] }), 'utf8');

    const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
    delete env.ELECTRON_RUN_AS_NODE;
    const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
    if (!page) throw new Error('CDP 页面未就绪');
    const W = page.webSocketDebuggerUrl;
    const J = s => JSON.stringify(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

    const bootRaw = await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 4500));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
      const s = await window.keepsake.settingsGet();
      switchPage('settings');
      await new Promise(r => setTimeout(r, 700));
      const chk = document.getElementById('diarizeChk');
      const api = ['settingsSetDiarize', 'subSpeakersGet', 'subSpeakersRename', 'subSpeakersSetCue', 'subDiarize', 'onSubSpeakersReady'].every(k => typeof window.keepsake[k] === 'function');
      const fn = ['subWorkbench', 'saveDiarize', 'swbSpkOf', 'swbRenderSpks', 'swbRenameSpk', 'swbSetCueSpk', 'swbDiarize', 'swbSplit'].every(k => typeof window[k] === 'function');
      return JSON.stringify({ diarizeOn: s.diarizeOn, hasChk: !!chk, checked: chk ? !!chk.checked : null, api, fn });
    })()`);
    console.log('启动:', bootRaw);
    const boot = JSON.parse(bootRaw);
    checks.push(['① 默认 diarizeOn=false，设置页 #diarizeChk 存在且未勾选，preload 6 接口 + UI 8 函数齐全',
      boot.diarizeOn === false && boot.hasChk === true && boot.checked === false && boot.api === true && boot.fn === true]);

    // ② 打开工作台：4 句 + 每句下拉按重叠对齐 + 说话人改名栏
    const openRaw = await cdpEval(W, `(async () => {
      await subWorkbench(${J(media)});
      await new Promise(r => setTimeout(r, 700));
      const sels = [...document.querySelectorAll('#swbList .swb-spk-sel')];
      const inps = [...document.querySelectorAll('#swbSpks .swb-spk-inp')];
      const sp = await window.keepsake.subSpeakersGet(${J(media)});
      return JSON.stringify({
        visible: document.getElementById('subwb').hidden === false,
        cues: document.querySelectorAll('#swbList .swb-cue').length,
        selVals: sels.map(s => s.value),
        selTxt: sels.map(s => s.options[s.selectedIndex] ? s.options[s.selectedIndex].textContent : ''),
        opts0: sels[0] ? [...sels[0].options].map(o => o.textContent) : [],
        inpVals: inps.map(i => i.value),
        getOk: !!(sp && sp.ok && sp.speakers && sp.speakers.spks.length === 2),
        spkBtn: [...document.querySelectorAll('#swbSpks button')].some(b => (b.textContent || '').includes('自动分离')),
      });
    })()`);
    console.log('打开工作台:', openRaw);
    const open = JSON.parse(openRaw);
    checks.push(['② 打开工作台：4 句渲染，说话人下拉按时间重叠对齐为 SPK0/SPK0/SPK1/SPK1，显示说话人1/2，改名栏 2 个输入',
      open.visible === true && open.cues === 4 && JSON.stringify(open.selVals) === JSON.stringify(['SPK0', 'SPK0', 'SPK1', 'SPK1'])
      && JSON.stringify(open.selTxt) === JSON.stringify(['说话人1', '说话人1', '说话人2', '说话人2'])
      && open.opts0.includes('说话人1') && open.opts0.includes('说话人2') && open.opts0.includes('＋ 新说话人')
      && JSON.stringify(open.inpVals) === JSON.stringify(['说话人1', '说话人2']) && open.getOk === true && open.spkBtn === true]);

    // ③ 改名 SPK0 → 小明（模拟用户输入 + change 事件）
    const renRaw = await cdpEval(W, `(async () => {
      const inp = document.querySelector('#swbSpks .swb-spk-inp[data-spk="SPK0"]');
      inp.value = '小明'; inp.dispatchEvent(new Event('change'));
      await new Promise(r => setTimeout(r, 700));
      const sels = [...document.querySelectorAll('#swbList .swb-spk-sel')];
      return JSON.stringify({
        names: _swb.speakers.names,
        selTxt0: sels[0].options[sels[0].selectedIndex].textContent,
        selTxt2: sels[2].options[sels[2].selectedIndex].textContent,
        opt1: [...sels[0].options].map(o => o.textContent),
      });
    })()`);
    console.log('改名:', renRaw);
    const ren = JSON.parse(renRaw);
    const disk1 = JSON.parse(fs.readFileSync(spkFile, 'utf8'));
    checks.push(['③ 说话人改名（SPK0→小明）：下拉选项即时变「小明」，.speakers.json 落盘 names.SPK0=小明 且 SPK1 不变',
      ren.names.SPK0 === '小明' && ren.selTxt0 === '小明' && ren.selTxt2 === '说话人2' && ren.opt1.includes('小明')
      && disk1.names.SPK0 === '小明' && disk1.names.SPK1 === '说话人2' && disk1.v === 1]);

    // ④ 手工标注：第 3 句「＋ 新说话人」→ SPK2；第 4 句改标 SPK0
    const labRaw = await cdpEval(W, `(async () => {
      const pick = async (idx, val) => {
        const sels = [...document.querySelectorAll('#swbList .swb-spk-sel')];
        sels[idx].value = val; sels[idx].dispatchEvent(new Event('change'));
        await new Promise(r => setTimeout(r, 700));
      };
      await pick(2, '__new__');
      const afterNew = { spks: _swb.speakers.spks.slice(), names: { ..._swb.speakers.names }, val2: document.querySelectorAll('#swbList .swb-spk-sel')[2].value };
      await pick(3, 'SPK0');
      const sels = [...document.querySelectorAll('#swbList .swb-spk-sel')];
      return JSON.stringify({ afterNew, vals: sels.map(s => s.value), txts: sels.map(s => s.options[s.selectedIndex].textContent) });
    })()`);
    console.log('手工标注:', labRaw);
    const lab = JSON.parse(labRaw);
    const disk2 = JSON.parse(fs.readFileSync(spkFile, 'utf8'));
    const segS2 = disk2.cues.find(c => c.start === 7200 && c.end === 9000);
    const segS4 = disk2.cues.find(c => c.start === 9100 && c.end === 10800);
    checks.push(['④ 手工标注：第 3 句选「＋ 新说话人」→ 分配 SPK2（说话人3）；第 4 句改标 SPK0（小明）；落盘分段 SPK2@7200-9000、SPK0@9100-10800',
      JSON.stringify(lab.afterNew.spks) === JSON.stringify(['SPK0', 'SPK1', 'SPK2']) && lab.afterNew.names.SPK2 === '说话人3' && lab.afterNew.val2 === 'SPK2'
      && JSON.stringify(lab.vals) === JSON.stringify(['SPK0', 'SPK0', 'SPK2', 'SPK0']) && lab.txts[2] === '说话人3' && lab.txts[3] === '小明'
      && JSON.stringify(disk2.spks) === JSON.stringify(['SPK0', 'SPK1', 'SPK2'])
      && !!segS2 && segS2.spk === 'SPK2' && !!segS4 && segS4.spk === 'SPK0']);

    // ⑤ 拆分第 2 句：两半仍按时间锚点标 SPK0
    const splitRaw = await cdpEval(W, `(async () => {
      swbCaret(1, { selectionStart: 7 });
      swbSplit(1);
      await new Promise(r => setTimeout(r, 500));
      const sels = [...document.querySelectorAll('#swbList .swb-spk-sel')];
      return JSON.stringify({ cues: _swb.cues.length, vals: sels.map(s => s.value), texts: _swb.cues.map(c => c.src) });
    })()`);
    console.log('拆分:', splitRaw);
    const spl = JSON.parse(splitRaw);
    checks.push(['⑤ 拆分第 2 句为 5 句：拆出两半仍自动标 SPK0（时间锚点对齐不丢标注），其余句标注不变',
      spl.cues === 5 && JSON.stringify(spl.vals) === JSON.stringify(['SPK0', 'SPK0', 'SPK0', 'SPK2', 'SPK0'])]);

    // ⑤b 词级时间戳进工作台：每句下渲染词块；双击词设句首、Shift/Ops 设句尾；改动落草稿
    const wordRaw = await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 400));
      const rows0 = [...document.querySelectorAll('#swbList .swb-words')];
      const chips0 = [...document.querySelectorAll('#swbList .swb-word')];
      const wordsLoaded = Array.isArray(_swb.words) ? _swb.words.length : -1;
      const kx = _swb.words.findIndex(w => w.word === '小镇');
      const before = { s: _swb.cues[0].start, e: _swb.cues[0].end, src: _swb.cues[0].src };
      swbWordClick(0, kx, { detail: 2 });            // 双击：句首对齐到词首 1500
      const afterStart = { s: _swb.cues[0].start, e: _swb.cues[0].end };
      swbWordEdge(0, kx, 'end');                     // 句尾对齐到词尾 1900
      const afterEnd = { s: _swb.cues[0].start, e: _swb.cues[0].end, src: _swb.cues[0].src };
      // 反例：把「傍晚」(500-900) 设句尾会早于句首 → 拒绝并提示
      const kb = _swb.words.findIndex(w => w.word === '傍晚');
      swbWordEdge(0, kb, 'end');
      const afterBad = { s: _swb.cues[0].start, e: _swb.cues[0].end };
      // 词级越界拒绝：用前面已不覆盖的词设句首不算错（word 在句外也可设：只要 < end）；只验证不产生非法区间
      const saved = await swbSaveNow();
      const chips1 = document.querySelectorAll('#swbList .swb-word').length;
      return JSON.stringify({ rows: rows0.length, chips: chips0.length, wordsLoaded, kx,
        chipTexts: chips0.slice(0, 6).map(b => b.textContent), before, afterStart, afterEnd, afterBad, savedOk: !!(saved && saved.ok), chips1 });
    })()`);
    console.log('词级时间:', wordRaw);
    const wd = JSON.parse(wordRaw);
    checks.push(['⑤b 词级时间戳进工作台：读取 dialog.words.json 并在句下渲染词块；双击「小镇」句首=1500、设句尾=1900，文本不变；早于句首的句尾被拒；草稿保存成功',
      wd.rows >= 2 && wd.chips >= 11 && wd.wordsLoaded === 11 && wd.kx >= 0 && wd.chipTexts.includes('小镇')
      && wd.before.s === 500 && wd.before.e === 3000
      && wd.afterStart.s === 1500 && wd.afterStart.e === 3000
      && wd.afterEnd.s === 1500 && wd.afterEnd.e === 1900 && wd.afterEnd.src === wd.before.src
      && wd.afterBad.s === 1500 && wd.afterBad.e === 1900 && wd.savedOk === true && wd.chips1 >= 1]);

    // ⑤c 清除某句说话人：下拉选「—」后必须显示未标注（修复前会被最近段顶回原说话人）；落盘为显式未标注段
    const clrRaw = await cdpEval(W, `(async () => {
      const idx = 1;
      const cue1 = { start: _swb.cues[idx].start, end: _swb.cues[idx].end };
      await swbSetCueSpk(idx, '');
      await new Promise(r => setTimeout(r, 500));
      const sel = document.querySelectorAll('#swbList .swb-spk-sel')[idx];
      const val = sel ? sel.value : null;
      const txt = sel && sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].textContent : '';
      const back = await window.keepsake.subSpeakersGet(${J(media)});
      const blank = back.speakers.cues.find(c => c.spk === '' && c.start <= cue1.start && c.end >= cue1.end);
      // 再标回 SPK0，确认可恢复
      await swbSetCueSpk(idx, 'SPK0');
      await new Promise(r => setTimeout(r, 500));
      const sel2 = document.querySelectorAll('#swbList .swb-spk-sel')[idx];
      return JSON.stringify({ cue1, val, txt, hasBlank: !!blank, val2: sel2.value, nCues: back.speakers.cues.length });
    })()`, 60000);
    console.log('清除标注:', clrRaw);
    const clr = JSON.parse(clrRaw);
    const diskClr = JSON.parse(fs.readFileSync(spkFile, 'utf8'));
    checks.push(['⑤c 清除某句说话人：下拉选「—」显示未标注（不被最近段顶回），落盘显式未标注段；再标回 SPK0 恢复',
      clr.val === '' && clr.txt === '—' && clr.hasBlank === true && clr.val2 === 'SPK0'
      && diskClr.cues.every(c => Number.isFinite(c.start) && Number.isFinite(c.end) && c.start <= c.end)]);

    // ⑥ 设置页勾选 → diarizeOn 落盘 + 未装 FunASR 优雅失败（不破坏已有 speakers）
    const setRaw = await cdpEval(W, `(async () => {
      switchPage('settings');
      await new Promise(r => setTimeout(r, 500));
      const chk = document.getElementById('diarizeChk');
      chk.checked = true; chk.dispatchEvent(new Event('change'));
      let on = false;
      for (let i = 0; i < 40; i++) { await new Promise(r => setTimeout(r, 500)); const s = await window.keepsake.settingsGet(); if (s.diarizeOn === true) { on = true; break; } }
      await new Promise(r => setTimeout(r, 1200));
      const r = await window.keepsake.subDiarize(${J(media)});
      await new Promise(r => setTimeout(r, 300));
      return JSON.stringify({ on, fail: r && r.ok === false, reason: (r && r.reason) || '', chk: chk.checked });
    })()`, 120000);
    console.log('设置+分离失败路径:', setRaw);
    const set = JSON.parse(setRaw);
    const disk3 = JSON.parse(fs.readFileSync(spkFile, 'utf8'));
    const stOn = JSON.parse(fs.readFileSync(path.join(UD, 'settings.json'), 'utf8'));
    checks.push(['⑥ 设置页勾选 #diarizeChk 真路径：settings.json 落盘 diarizeOn=true；subDiarize 无 FunASR 返回失败原因含 FunASR（或未装 Python）且已有 speakers 不被破坏',
      set.on === true && set.chk === true && stOn.diarizeOn === true && set.fail === true && /FunASR|funasr|Python/.test(set.reason)
      && disk3.names.SPK0 === '小明' && disk3.spks.length === 3 && disk3.cues.length >= disk2.cues.length]);

    // 关闭开关 → 落盘 false
    const offRaw = await cdpEval(W, `(async () => {
      const chk = document.getElementById('diarizeChk');
      chk.checked = false; chk.dispatchEvent(new Event('change'));
      for (let i = 0; i < 20; i++) { await new Promise(r => setTimeout(r, 400)); const s = await window.keepsake.settingsGet(); if (s.diarizeOn === false) break; }
      const s = await window.keepsake.settingsGet();
      return JSON.stringify({ diarizeOn: s.diarizeOn });
    })()`, 60000);
    console.log('关闭开关:', offRaw);
    const stOff = JSON.parse(fs.readFileSync(path.join(UD, 'settings.json'), 'utf8'));
    checks.push(['⑦ 取消勾选 #diarizeChk：diarizeOn 落盘回 false', JSON.parse(offRaw).diarizeOn === false && stOff.diarizeOn === false]);

    // ⑧ 关闭工作台 + 无 JS 异常 + 磁盘文件未被破坏
    const closeRaw = await cdpEval(W, `(async () => {
      await swbClose();
      await new Promise(r => setTimeout(r, 400));
      return JSON.stringify({ hidden: document.getElementById('subwb').hidden === true, errs: window.__errs || [] });
    })()`);
    console.log('关闭:', closeRaw);
    const cls = JSON.parse(closeRaw);
    const finalSpk = JSON.parse(fs.readFileSync(spkFile, 'utf8'));
    checks.push(['⑧ 工作台正常关闭、全程无 JS 异常、.speakers.json 保持合法 v1（spks 3 位，改名保留）',
      cls.hidden === true && Array.isArray(cls.errs) && cls.errs.length === 0 && finalSpk.v === 1 && finalSpk.spks.length === 3 && finalSpk.names.SPK0 === '小明']);
  } catch (e) {
    console.log('异常: ' + (e && e.stack || e));
    checks.push(['异常中断: ' + String(e && e.message || e), false]);
  } finally {
    try { if (el) el.kill(); } catch (e) {}
    let pass = 0;
    for (const [name, ok] of checks) { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (ok) pass++; }
    console.log('\n' + pass + '/' + checks.length + ' 通过');
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {} process.exit(pass === checks.length ? 0 : 1); }, 1200);
  }
})();
