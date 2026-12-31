// V08-02b 字幕工作台 真窗端到端 B（真实 AI Key + 单句试听自动停 + 竞态）：
//   真实 Roaming/Keepsake/settings.json（含 DPAPI 密文 aiKey）拷进隔离 userData，outDir 指向隔离目录；
//   隔离目录放 bench sample.wav + 3 句 srt。
//   ① preload 接口/函数齐全
//   ② 打开工作台：3 句 + 真音频播放器
//   ③ 单句试听自动停：播第 2 句停在句尾 ±容差、stopAt 清空；播第 1 句同样；播放中 seek 取消自动停
//   ④ AI 润色（真实接口）：返回 3 条建议 + diff + 面板；接受勾选写回
//   ⑤ AI 翻译（真实接口）+ 等待期间编辑：已改原文的句子不覆盖、其余句译文写入
//   ⑥ 再翻译补齐剩下 1 句；导出双语 .zh.srt 落盘含译文
//   ⑦ 竞态：AI 润色进行中关闭工作台 → 完成时不抛错不污染状态
//   ⑧ 全程无 JS 异常
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const REAL_UD = 'C:\\Users\\GG\\AppData\\Roaming\\Keepsake';
const AUDIO_SRC = 'D:\\WorkBuddy-Workspace\\2026-12-10-17-00-20\\v0.8-w1\\bench\\audio\\sample.wav';
const UD = path.join(os.tmpdir(), 'ks-subwb-ai-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9402;
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 60000) {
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
  '1', '00:00:00,500 --> 00:00:03,000', '今天天汽真号，我们门出去完吧。', '',
  '2', '00:00:03,200 --> 00:00:06,400', '卖糖胡芦的老人收起摊子。', '',
  '3', '00:00:06,500 --> 00:00:09,000', '孩子们追着最后一点晚霞跑回家。', '',
].join('\n');

(async () => {
  let el = null;
  try {
    fs.mkdirSync(DL, { recursive: true });
    // 真实 settings（保留 aiUrl/aiKey/aiModel 密文）→ 关掉会起服务/改系统的开关，outDir 指向隔离目录
    const real = JSON.parse(fs.readFileSync(path.join(REAL_UD, 'settings.json'), 'utf8'));
    const st = { ...real, outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false, autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false, bridgeDevices: [], bridgeOrigins: [], backupDir: '', kbOutDir: '' };
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify(st, null, 2));
    try { fs.copyFileSync(path.join(REAL_UD, 'Local State'), path.join(UD, 'Local State')); } catch (e) {}   // safeStorage(app-bound) 需要同一份 os_crypt 主密钥
    if (!fs.existsSync(AUDIO_SRC)) throw new Error('缺测试音频 ' + AUDIO_SRC);
    fs.copyFileSync(AUDIO_SRC, path.join(DL, 'audio.wav'));
    const srtFile = path.join(DL, 'audio.srt');
    fs.writeFileSync(srtFile, SRT, 'utf8');

    const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
    delete env.ELECTRON_RUN_AS_NODE;
    const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
    if (!page) throw new Error('CDP 页面未就绪');
    const W = page.webSocketDebuggerUrl;
    const J = s => JSON.stringify(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

    const boot = JSON.parse(await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 4500));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
      const api = ['subOpen', 'subSaveDraft', 'subExport', 'subDiscardDraft', 'subGlossaryGet', 'subGlossarySet', 'subAiPolish', 'subAiTranslate'].every(k => typeof window.keepsake[k] === 'function');
      const fn = ['subWorkbench', 'swbPlay', 'swbSeek', 'swbPolish', 'swbAcceptPolish', 'swbTranslate', 'swbExport', 'swbClose', 'swbEdit'].every(k => typeof window[k] === 'function');
      return JSON.stringify({ api, fn, srt: ${J(srtFile)}, model: '${String(st.aiModel || '')}' });
    })()`));
    checks.push(['① preload 8 接口 + 工作台函数齐全', boot.api === true && boot.fn === true]);

    const open = JSON.parse(await cdpEval(W, `(async () => {
      await subWorkbench(${J(srtFile)});
      await new Promise(r => setTimeout(r, 800));
      const ov = document.getElementById('subwb');
      const v = document.getElementById('swbPlayer');
      return JSON.stringify({
        visible: !!ov && ov.hidden === false,
        cues: document.querySelectorAll('#swbList .swb-cue').length,
        tag: v ? v.tagName : '',
        dur: v ? v.duration : 0,
        srcs: _swb.cues.map(c => c.src)
      });
    })()`));
    console.log('打开:', JSON.stringify(open));
    checks.push(['② 浮层打开：3 句渲染 + <audio> 播放器挂载并读到时长', open.visible === true && open.cues === 3 && open.tag === 'AUDIO' && open.dur > 20]);

    // ③ 单句试听自动停：第 2 句 3.2s→6.4s
    const p2 = JSON.parse(await cdpEval(W, `(async () => {
      swbPlay(1);
      const armed = { stopAt: _swb.stopAt, paused0: document.getElementById('swbPlayer').paused };
      await new Promise(r => setTimeout(r, 4600));
      const v = document.getElementById('swbPlayer');
      return JSON.stringify({ armed, paused: v.paused, t: v.currentTime, stopAt: _swb.stopAt, timer: _swbStopTimer === null });
    })()`, 30000));
    console.log('试听第2句:', JSON.stringify(p2));
    checks.push(['③a 试听第 2 句（3.2→6.4s）：播到句尾自动暂停在 6.4s 附近，stopAt/定时器清空',
      p2.armed.stopAt === 6.4 && p2.paused === true && p2.t >= 6.35 && p2.t <= 6.95 && p2.stopAt === null && p2.timer === true]);

    const p1 = JSON.parse(await cdpEval(W, `(async () => {
      swbPlay(0);
      await new Promise(r => setTimeout(r, 3900));
      const v = document.getElementById('swbPlayer');
      return JSON.stringify({ paused: v.paused, t: v.currentTime, stopAt: _swb.stopAt });
    })()`, 30000));
    console.log('试听第1句:', JSON.stringify(p1));
    checks.push(['③b 试听第 1 句（0.5→3.0s）：自动暂停在 3.0s 附近', p1.paused === true && p1.t >= 2.95 && p1.t <= 3.55 && p1.stopAt === null]);

    const p3 = JSON.parse(await cdpEval(W, `(async () => {
      swbPlay(2);
      await new Promise(r => setTimeout(r, 1200));
      const v = document.getElementById('swbPlayer');
      const mid = { paused: v.paused, t: v.currentTime, stopAt: _swb.stopAt };
      swbSeek(1);
      const afterSeek = { stopAt: _swb.stopAt, timer: _swbStopTimer === null, t: v.currentTime };
      v.pause();
      return JSON.stringify({ mid, afterSeek });
    })()`, 30000));
    console.log('试听中 seek 取消自动停:', JSON.stringify(p3));
    checks.push(['③c 试听第 3 句播到中途未暂停（stopAt=9）；seek 立即取消自动停（stopAt/timer 清空，跳到 3.2s）',
      p3.mid.paused === false && p3.mid.stopAt === 9 && p3.afterSeek.stopAt === null && p3.afterSeek.timer === true && p3.afterSeek.t >= 3.15 && p3.afterSeek.t <= 3.4]);

    // ④ AI 润色（真实接口）
    const pol = JSON.parse(await cdpEval(W, `(async () => {
      const t0 = Date.now();
      await swbPolish();
      const w = _swb;
      return JSON.stringify({
        ms: Date.now() - t0,
        busy: w.busy,
        hasPolish: !!w.polish,
        items: w.polish ? w.polish.items.length : 0,
        failed: w.polish ? w.polish.failed : -1,
        it: w.polish ? w.polish.items.map(x => ({ id: x.id, before: x.before, after: x.after, diffLen: (x.diff || []).length })) : [],
        panel: (() => { const p = document.getElementById('swbPolish'); return !!p && p.hidden === false && p.innerText.includes('AI 润色建议'); })(),
        chosen: w.polish ? Object.values(w.polish.chosen).filter(Boolean).length : 0
      });
    })()`, 180000));
    console.log('AI 润色:', JSON.stringify(pol));
    checks.push(['④ AI 润色（真实接口）：返回 3 条建议，含 diff 与面板，全部默认勾选',
      pol.busy === '' && pol.hasPolish === true && pol.items === 3 && pol.failed === 0 && pol.it.every(x => x.after && x.diffLen >= 1) && pol.panel === true && pol.chosen === 3]);
    const changedIds = (pol.it || []).filter(x => x.after !== x.before).map(x => x.id);
    const acc = JSON.parse(await cdpEval(W, `(async () => {
      const before = _swb.cues.map(c => c.src);
      swbAcceptPolish();
      return JSON.stringify({ before, after: _swb.cues.map(c => c.src), polish: _swb.polish });
    })()`));
    console.log('接受润色:', JSON.stringify(acc));
    const accOk = changedIds.length ? changedIds.every(id => acc.after[id] === pol.it.find(x => x.id === id).after) : true;
    checks.push(['④b 接受勾选的润色建议：改动句写回（' + changedIds.length + ' 句被模型改了）+ 建议面板清空',
      acc.polish === null && accOk]);

    // ⑤ AI 翻译（真实）+ 等待期间编辑第 1 句原文
    const tr = JSON.parse(await cdpEval(W, `(async () => {
      const p = swbTranslate();
      swbEdit(0, 'src', '等待翻译期间我改了第一句。');
      await p;
      const w = _swb;
      return JSON.stringify({
        busy: w.busy, src0: w.cues[0].src, dst0: w.cues[0].dst,
        dst1: w.cues[1].dst, dst2: w.cues[2].dst, dstAll: w.cues.map(c => c.dst)
      });
    })()`, 180000));
    console.log('AI 翻译+并发编辑:', JSON.stringify(tr));
    checks.push(['⑤ AI 翻译（真实）+ 等待期间编辑：被改原文的第 1 句不写译文（保编辑后原文），第 2/3 句写入非空译文',
      tr.busy === '' && tr.src0 === '等待翻译期间我改了第一句。' && !String(tr.dst0 || '').trim() && String(tr.dst1 || '').trim().length > 0 && String(tr.dst2 || '').trim().length > 0]);

    const tr2 = JSON.parse(await cdpEval(W, `(async () => {
      await swbTranslate();
      return JSON.stringify({ dst: _swb.cues.map(c => c.dst), busy: _swb.busy });
    })()`, 180000));
    console.log('补译第 1 句:', JSON.stringify(tr2));
    checks.push(['⑥ 再点翻译补齐第 1 句（仅缺失句送译）', tr2.busy === '' && String(tr2.dst[0] || '').trim().length > 0 && tr2.dst.slice(0, 3).every(x => String(x || '').trim().length > 0)]);

    const ex = JSON.parse(await cdpEval(W, `(async () => {
      await swbExport('bilingual');
      return JSON.stringify({ dirty: _swb.dirty, saved: (document.getElementById('swbSaved') || {}).textContent || '' });
    })()`));
    await sleep(300);
    const biFile = path.join(DL, 'audio.zh.srt');
    const biTxt = fs.existsSync(biFile) ? fs.readFileSync(biFile, 'utf8') : '';
    console.log('导出双语:', JSON.stringify(ex), '存在:', fs.existsSync(biFile));
    checks.push(['⑦ 导出双语 .zh.srt 落盘：含编辑后的第 1 句原文、3 句原文与 3 句译文',
      ex.dirty === false && ex.saved === '已导出' && biTxt.includes('等待翻译期间我改了第一句。') && [tr.dst1, tr.dst2].every(d => biTxt.includes(d)) && biTxt.includes(tr2.dst[0]) && biTxt.split('-->').length >= 4]);

    // ⑧ 竞态：AI 润色进行中关闭工作台 → 完成时不抛错、不污染状态
    const race = JSON.parse(await cdpEval(W, `(async () => {
      window.__pdone = false;
      swbPolish().then(() => { window.__pdone = true; }, () => { window.__pdone = true; });
      await swbClose();
      const closed = { cur: _swb === null, hidden: document.getElementById('subwb').hidden === true };
      const t0 = Date.now();
      while (!window.__pdone && Date.now() - t0 < 90000) await new Promise(r => setTimeout(r, 500));
      return JSON.stringify({ closed, done: window.__pdone, ms: Date.now() - t0, cur: _swb === null, errs: window.__errs });
    })()`, 120000));
    console.log('竞态关闭:', JSON.stringify(race));
    checks.push(['⑧ 润色进行中关闭工作台：会话清空、AI 返回后不抛异常（全程无 JS 异常）',
      race.closed.cur === true && race.closed.hidden === true && race.cur === true && race.done === true && (race.errs || []).length === 0]);

    let ok = 0;
    for (const [name, pass] of checks) { console.log((pass ? '[PASS] ' : '[FAIL] ') + name); if (pass) ok++; }
    console.log(ok + '/' + checks.length);
    try { el.kill(); } catch (e) {}
    await sleep(800);
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
    process.exit(ok === checks.length ? 0 : 1);
  } catch (e) {
    console.error('FATAL', e);
    try { if (el) el.kill(); } catch (e2) {}
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e3) {}
    process.exit(1);
  }
})();
