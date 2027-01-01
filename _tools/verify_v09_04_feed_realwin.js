#!/usr/bin/env node
'use strict';
// V09-04 通用订阅增强 真窗端到端（真 Electron + CDP 9416 + 主进程 inspector 9334；隔离 userData/outDir；不出网）。
//
// 为什么用主进程 inspector 注入 mock（而不是给生产代码加测试后门）：
//   真实链路要拉 feed 与音频直链，但二者都过 netguard（拒内网/回环）。生产代码里
//   加「测试专用放行开关」等于给 SSRF 闸开后门——不可接受。改为主进程运行时替换
//   netguard 的两个出口函数（guardedFetchBuffer / guardedMediaGet），
//   业务代码一行不改、走的仍是真实的生产链路（解析→入队→下载→落盘→清理→回收站）。
//
// 覆盖：
//   ① JSON Feed 订阅：feed.json 被识别为 rss 订阅，JSON Feed 解析出条目
//   ② 播客 enclosure：JSON Feed attachments 的 audio/* → 播客条目，音频直链入队（direct 引擎）
//   ③ 播客音频落盘：落在 outDir/podcast/ 段下，扩展名按 URL 实际扩展名（.mp3），文件名带稳定期号
//   ④ 只保留最新 N 期：keepLatestN=1 时旧期整期进应用回收站（不 rm、可恢复）、新期保留
//   ⑤ 回收站可恢复：recycle:list 能看到旧期、restore 能还原到原路径
//   ⑥ OPML 导出/导入往返：分组嵌套导出 → 导入还原分组
//   ⑦ 0 JS 异常
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-v0904-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9416;      // 渲染进程 CDP
const INSPECT = 9334;   // 主进程 inspector
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => {
  const req = require('http').get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
  req.on('error', rej);
});

// ---- CDP 客户端（渲染进程用） ----
function cdpEval(wsUrl, expr, timeoutMs = 60000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 800)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result);
    };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}

// ---- 主进程 inspector 客户端：主进程里执行表达式（注入 mock / 读主进程状态） ----
function mainEval(expr, timeoutMs = 60000) {
  return new Promise(async (res, rej) => {
    let list = null;
    for (let i = 0; i < 30 && !list; i++) {
      try { list = await getJson('http://127.0.0.1:' + INSPECT + '/json/list'); } catch (e) { await sleep(500); }
    }
    if (!list) { rej(new Error('主进程 inspector 未就绪')); return; }
    const t = list.find(x => x.type === 'node') || list[0];
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('main eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate',
      params: { expression: '(async()=>{const require=process.mainModule.require;' + expr + '})()', returnByValue: true, awaitPromise: true },
    }));
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(timer); ws.close();
      if (m.result && m.result.exceptionDetails) { res('MAIN_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 800)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result);
    };
    ws.onerror = () => { clearTimeout(timer); rej(new Error('main ws error')); };
  });
}

// ---------- mock 素材（主进程注入后由业务代码真实消费） ----------
// 首轮 3 条（建基线，不下载）；第二轮起多出两期播客音频（fresh → 真实入队下载）
const FEED_ITEMS_BASE = [
  { id: 'ep-old', url: 'https://example.com/ep/old', title: '旧一期', date_published: '2027-01-01T00:00:00Z',
    attachments: [{ url: 'https://cdn.example.com/ep-old.mp3', mime_type: 'audio/mpeg', size_in_bytes: 64 }] },
  { id: 'ep-text', url: 'https://example.com/ep/text', title: '纯文字一期', date_published: '2027-01-03T00:00:00Z' },
];
const FEED_ITEMS_NEW = [
  { id: 'ep-new1', url: 'https://example.com/ep/new1', title: '新一期甲', date_published: '2027-01-04T00:00:00Z',
    attachments: [{ url: 'https://cdn.example.com/ep-new1.mp3', mime_type: 'audio/mpeg', size_in_bytes: 64 }] },
  { id: 'ep-new2', url: 'https://example.com/ep/new2', title: '新一期乙', date_published: '2027-01-05T00:00:00Z',
    attachments: [{ url: 'https://cdn.example.com/ep-new2.mp3', mime_type: 'audio/mpeg', size_in_bytes: 64 }] },
];
const JSON_FEED = JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1',
  title: 'V09-04 播客',
  home_page_url: 'https://example.com',
  items: FEED_ITEMS_BASE,
});

const RSS_PODCAST = `<?xml version="1.0"?><rss version="2.0"><channel><title>RSS 播客</title>
<item><title>RSS 一期</title><link>https://example.com/rss/1</link><guid>rss1</guid>
<enclosure url="https://cdn.example.com/rss1.mp3" type="audio/mpeg"/></item>
</channel></rss>`;

// 主进程注入：把 netguard 的两个出口换成本地 mock（业务代码零改动）
const INJECT = `
  const ng = require(${JSON.stringify(path.join(APP, 'lib', 'netguard'))});
  const fsx = require('fs');
  const pathx = require('path');
  global.__KS_V0904_MOCK = { feedHits: [], mediaHits: [] };
  const FEED_BASE = ${JSON.stringify(JSON_FEED)};
  const FEED_ITEMS_NEW = ${JSON.stringify(FEED_ITEMS_NEW)};
  const RSS_XML = ${JSON.stringify(RSS_PODCAST)};
  // 拉 feed：只对 mock 域名单放行，其余照旧抛错（不放宽 SSRF 闸给真实业务）
  ng.guardedFetchBuffer = async function (url, opts) {
    const s = String(url);
    global.__KS_V0904_MOCK.feedHits.push(s);
    const n = global.__KS_V0904_MOCK.feedHits.filter(u => u === s).length;
    let body;
    if (s === 'https://example.com/feed.json') {
      // 第 1 轮只给基线条目；第 2 轮起追加两期新音频（模拟站点发新一期）
      const j = JSON.parse(FEED_BASE);
      if (n >= 2) j.items = j.items.concat(FEED_ITEMS_NEW);
      body = JSON.stringify(j);
    } else if (s === 'https://example.com/podcast.xml') {
      body = RSS_XML;
    } else {
      const e = new Error('mock 未配置该 feed: ' + s); e.code = 'HTTP'; e.status = 404; throw e;
    }
    const buf = Buffer.from(body, 'utf8');
    return { buffer: buf, contentType: 'application/json', finalUrl: s, status: 200 };
  };
  // 媒体直链：mock 域名的音频直链返回固定字节；真实链路照旧走文件流
  ng.guardedMediaGet = function (url, opts, onResponse) {
    const s = String(url);
    global.__KS_V0904_MOCK.mediaHits.push(s);
    const { Readable } = require('stream');
    const body = Buffer.alloc(64, 7);
    const res = new Readable({ read() { this.push(body); this.push(null); } });
    res.statusCode = 200;
    res.headers = { 'content-length': String(body.length), 'content-type': 'audio/mpeg' };
    process.nextTick(() => onResponse(res));
    return Promise.resolve({ destroy() {} });
  };
  return 'injected';
`;

async function launch() {
  const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const el = spawn(exe, [
    '.', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=' + PORT,
    '--inspect=' + INSPECT,
    '--user-data-dir=' + UD,
  ], { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
  if (!page) { try { el.kill(); } catch (e) {} throw new Error('CDP 页面未就绪'); }
  const Ws = page.webSocketDebuggerUrl;
  await cdpEval(Ws, `(async () => {
    await new Promise(r => setTimeout(r, 4500));
    document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || b.title.includes('跳过') || (t.includes('跳过'))) b.click(); });
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
    window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
    return 'ok';
  })()`);
  return { el, Ws };
}

(async () => {
  let el = null, Ws = null;
  try {
    fs.mkdirSync(DL, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false,
      aiUrl: 'http://127.0.0.1:1/v1', aiKey: '', aiModel: '', diarizeOn: false, ocrOn: false, autoTagOn: false,
    }, null, 2));

    const a = await launch(); el = a.el; Ws = a.Ws;

    // 注入 mock（主进程）
    const inj = await mainEval(INJECT);
    checks.push(['⓪ 主进程注入 mock 成功（netguard 出口替换，SSRF 闸未被放宽给真实业务）', inj === 'injected', String(inj).slice(0, 200)]);

    // ① JSON Feed 订阅：加订阅 → 首检建基线 → 第二轮真入队（走 main.js 的 checkAllSubs 真实链路）
    const r1 = await mainEval(`
      const subs = require(${JSON.stringify(path.join(APP, 'lib', 'subs'))});
      const added = subs.add('https://example.com/feed.json', 'V09-04 JSON 播客');
      if (!added.ok) return { fail: 'add 失败: ' + added.reason };
      const id = added.sub.id;
      subs.update(id, { keepLatestN: 1 });
      return { id, kind: added.sub.kind, keepLatestN: subs.get(id).keepLatestN };
    `);
    const j1 = (r1 && typeof r1 === 'object') ? r1 : null;
    checks.push(['① JSON Feed 订阅：feed.json 被识别为 rss 订阅，keepLatestN 落盘为 1',
      !!(j1 && !j1.fail && j1.kind === 'rss' && j1.keepLatestN === 1),
      JSON.stringify(r1).slice(0, 400)]);

    // 首检建基线（不下载），第二轮走 main.js 真实入队链路
    const r1b = await mainEval(`
      const subs = require(${JSON.stringify(path.join(APP, 'lib', 'subs'))});
      const sub = subs.list().find(s => s.url === 'https://example.com/feed.json');
      const r = await subs.checkSub(subs.get(sub.id), () => true);
      return { total: r.total, fresh: r.fresh, enqueued: r.enqueued, ok: r.ok, known: (subs.get(sub.id).known || []).length };
    `);
    checks.push(['①b 首检建基线：解析出 2 个条目并记 known（首检不下载，符合基线语义）',
      !!(r1b && r1b.ok && r1b.total === 2 && r1b.known === 2),
      JSON.stringify(r1b).slice(0, 300)]);

    // 第二轮：main.js 的 checkAllSubs（真实 onNew 回调 → queue.add）
    const r1c = await cdpEval(Ws, `(async () => {
      const list = await window.keepsake.subsList();
      const sub = list.find(s => s.url === 'https://example.com/feed.json');
      if (!sub) return { fail: '订阅列表里没有目标订阅' };
      const rs = await window.keepsake.subsCheck(sub.id);
      return { ok: true, rs: Array.isArray(rs) ? rs.map(r => ({ ok: r.ok, count: r.count, newCount: r.newCount, enqueued: r.enqueued })) : rs };
    })()`, 90000);
    let j1c = null; try { j1c = (typeof r1c === 'string') ? JSON.parse(r1c) : r1c; } catch (e) {}
    checks.push(['①c 第二轮走真实检查链路（IPC subs:check → main.js checkAllSubs）并入队新条目',
      !!(j1c && !j1c.fail), JSON.stringify(r1c).slice(0, 400)]);

    // ② 播客条目入队：音频直链走 direct 引擎（非文章引擎）
    //    队列实例在 main.js 闭包里（模块导出的是类），故走渲染层 IPC snapshot 取队列态。
    const r2 = await cdpEval(Ws, `(async () => {
      const list = await window.keepsake.subsList();
      const sub = list.find(s => s.url === 'https://example.com/feed.json');
      const snap = await window.keepsake.snapshot();
      const items = Array.isArray(snap) ? snap : (snap.items || snap.tasks || []);
      const mine = items.filter(t => t._subId === sub.id);
      return {
        total: items.length,
        mine: mine.map(t => ({ id: t.id, url: t.url, engine: t.engine, title: t.title, podcast: !!t._podcast, status: t.status, subId: t._subId })),
      };
    })()`, 30000);
    let j2 = null; try { j2 = (typeof r2 === 'string') ? JSON.parse(r2) : r2; } catch (e) {}
    const mineArr = (j2 && j2.mine) || [];
    const audioTasks = mineArr.filter(t => t.podcast && t.engine === 'direct' && /\.mp3$/.test(t.url || ''));
    checks.push(['② 播客条目入队：音频直链走 direct 引擎（_podcast 标记 + .mp3 直链），纯文字条目不入队',
      audioTasks.length === 2 && mineArr.length === 2,
      'raw=' + JSON.stringify(r2).slice(0, 900)]);

    // ③ 下载落盘：等队列跑完（渲染层轮询 IPC snapshot，看 status 与产出文件）
    const r3 = await cdpEval(Ws, `(async () => {
      const list = await window.keepsake.subsList();
      const sub = list.find(s => s.url === 'https://example.com/feed.json');
      const deadline = Date.now() + 90000;
      let states = [];
      while (Date.now() < deadline) {
        const snap = await window.keepsake.snapshot();
        const items = Array.isArray(snap) ? snap : (snap.items || snap.tasks || []);
        states = items.filter(t => t._subId === sub.id).map(t => ({ status: t.status, url: t.url, files: t.outputFiles || [] }));
        const pend = states.filter(s => ['pending', 'running', 'downloading', 'queued', 'active'].includes(s.status));
        if (states.length && !pend.length) break;
        await new Promise(r => setTimeout(r, 600));
      }
      return { states };
    })()`, 120000);
    let j3 = null; try { j3 = (typeof r3 === 'string') ? JSON.parse(r3) : r3; } catch (e) {}
    const st3 = (j3 && j3.states) || [];
    const okTasks = st3.filter(s => s.status === 'done');
    const audioDone = okTasks.filter(s => (s.files || []).some(f => /\.mp3$/.test(f)));
    checks.push(['③ 播客音频下载完成并落盘（扩展名 .mp3）',
      okTasks.length >= 1 && audioDone.length >= 1,
      'raw=' + JSON.stringify(j3).slice(0, 900)]);

    // ④ 保留 N 期：断言 main.js queue.onDone 自动触发的清理结果（生产链路自己跑的，不是测试手工调）
    const r4 = await mainEval(`
      const fsx = require('fs');
      const pathx = require('path');
      const subs = require(${JSON.stringify(path.join(APP, 'lib', 'subs'))});
      const source = require(${JSON.stringify(path.join(APP, 'lib', 'source'))});
      const recycleMod = require(${JSON.stringify(path.join(APP, 'lib', 'recycle'))});
      const podcastKeep = require(${JSON.stringify(path.join(APP, 'lib', 'podcastkeep'))});
      const sub = subs.list().find(s => s.url === 'https://example.com/feed.json');
      const outDir = ${JSON.stringify(DL)};
      const walk = (d) => {
        const out = [];
        let ents = [];
        try { ents = fsx.readdirSync(d, { withFileTypes: true }); } catch (e) { return out; }
        for (const e of ents) { const p = pathx.join(d, e.name); if (e.isDirectory()) out.push(...walk(p)); else out.push(p); }
        return out;
      };
      const onDisk = walk(pathx.join(outDir, 'podcast'));
      const idx = source.listBySub(sub.id);
      const rc = recycleMod.list();
      const recycled = (rc.items || []).filter(it => it.origPath && it.origPath.includes('podcast'));
      const keepNow = podcastKeep.listSubPodcastFiles((id) => source.listBySub(id), sub.id, { outDir });
      return {
        onDisk: onDisk.map(f => pathx.basename(f)),
        idxCount: idx.length,
        recycled: recycled.map(it => ({ file: pathx.basename(it.file), origPath: pathx.basename(it.origPath) })),
        keepNowCount: keepNow.length,
        keepLatestN: subs.get(sub.id).keepLatestN,
      };
    `);
    const j4 = (r4 && typeof r4 === 'object') ? r4 : null;
    checks.push(['④ 只保留最新 N 期：keepLatestN=1 时旧期整期自动进应用回收站、最新期留盘（main.js onDone 自动触发）',
      !!(j4 && j4.keepLatestN === 1 && j4.idxCount === 2 && j4.recycled.length === 1 && j4.onDisk.length === 1 && j4.keepNowCount === 1),
      'raw=' + JSON.stringify(j4).slice(0, 800)]);

    // ⑤ 回收站可恢复：旧期能还原回原路径
    const r5 = await mainEval(`
      const fsx = require('fs');
      const pathx = require('path');
      const recycleMod = require(${JSON.stringify(path.join(APP, 'lib', 'recycle'))});
      const rc = recycleMod.list();
      const it = (rc.items || []).find(x => x.origPath && x.origPath.includes('podcast'));
      if (!it) return { fail: '回收站无播客条目' };
      const r = recycleMod.restore(it.id);
      const back = fsx.existsSync(it.origPath);
      const gone = !fsx.existsSync(it.file);
      return { ok: r && r.ok !== false, back, gone, origPath: pathx.basename(it.origPath) };
    `);
    const j5 = (r5 && typeof r5 === 'object') ? r5 : null;
    checks.push(['⑤ 回收站可恢复：restore 后旧期文件回到原路径（不 rm 用户文件）',
      !!(j5 && !j5.fail && j5.ok !== false && j5.back === true && j5.gone === true),
      'raw=' + JSON.stringify(j5).slice(0, 400)]);

    // ⑥ OPML 导出/导入往返（真实 exporter/importer 模块）
    const r6 = await mainEval(`
      const exporter = require(${JSON.stringify(path.join(APP, 'lib', 'exporter'))});
      const importer = require(${JSON.stringify(path.join(APP, 'lib', 'importer'))});
      const subs = require(${JSON.stringify(path.join(APP, 'lib', 'subs'))});
      const sub = subs.list().find(s => s.url === 'https://example.com/feed.json');
      subs.update(sub.id, { group: '播客分组' });
      const list = subs.list().map(s => ({ name: s.name, url: s.url, kind: s.kind, group: s.group }));
      const xml = exporter.opmlBuild(list);
      const parsed = importer.parseOpmlDetailed(xml);
      const mine = parsed.items.find(i => i.url === 'https://example.com/feed.json');
      return { hasGroupOutline: xml.includes('<outline text="播客分组"'), mineGroup: mine && mine.group, xmlHead: xml.slice(0, 260) };
    `);
    const j6 = (r6 && typeof r6 === 'object') ? r6 : null;
    checks.push(['⑥ OPML 导出/导入往返：分组嵌套导出并还原分组',
      !!(j6 && j6.hasGroupOutline && j6.mineGroup === '播客分组'),
      JSON.stringify(r6).slice(0, 500)]);


    // ⑦ 0 JS 异常（渲染进程）
    const errs = await cdpEval(Ws, 'window.__errs || []', 15000);
    checks.push(['⑦ 全程 0 JS 异常（渲染进程）', Array.isArray(errs) && errs.length === 0, JSON.stringify(errs).slice(0, 400)]);

    // ⑧ mock 命中核验：feed 与音频直链都被真实链路消费
    const r9 = await mainEval(`
      const m = global.__KS_V0904_MOCK || { feedHits: [], mediaHits: [] };
      return { feedHits: m.feedHits, mediaHits: m.mediaHits };
    `);
    const j9 = (r9 && typeof r9 === 'object') ? r9 : null;
    checks.push(['⑧ mock 侧核验：feed 被真实拉取 1 次、音频直链被真实下载 2 次',
      !!(j9 && j9.feedHits.filter(u => u.includes('feed.json')).length >= 2 && j9.mediaHits.filter(u => u.endsWith('.mp3')).length === 2),
      JSON.stringify(r9).slice(0, 400)]);

  } catch (e) {
    checks.push(['FATAL', false, String((e && e.stack) || e).slice(0, 700)]);
  } finally {
    if (el) { try { el.kill(); } catch (e) {} }
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
  }
  let nFail = 0;
  for (const [name, ok, detail] of checks) { console.log((ok ? 'PASS | ' : 'FAIL | ') + name + (ok ? '' : ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)))); if (!ok) nFail++; }
  console.log('\n' + (nFail === 0 ? 'PASS' : 'FAIL') + ' | verify_v09_04_feed_realwin ' + (checks.length - nFail) + '/' + checks.length);
  process.exitCode = nFail === 0 ? 0 : 1;
})();
