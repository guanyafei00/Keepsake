// 复审第二批 P2 阻断测试（8 条）：坏引擎副本自愈/导入探测、gdl 对账归一化、
// gdl 部分失败记 known、partial 残缺清单不建基线、预算只计检查、公众号 cap
// 续跑不重复计 scanned、导入设置热生效、library 扫描上限标记。确定性离线。
'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const ROOT = path.join(__dirname, '..');
const HM = require('./hermetic');
const read = p => require('./hermetic').readSrc(p);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-reaudit2-'));
let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('PASS', name); }
async function aok(name, fn) { await fn(); pass++; console.log('PASS', name); }
const script = (p, code) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, HM.execFixture(code));   // hermetic：win32 用 node 可跑的 JS fixture
  if (!HM.isWin()) fs.chmodSync(p, 0o755);
};

(async () => {
  // ---------- 1 坏引擎副本：导入探测 + 自愈覆盖全部引擎 ----------
  const eb = require('../app/lib/engines_boot');
  await aok('P2 导入探测：坏文件/过小文件拒覆盖，好文件才落盘', async () => {
    const dest = path.join(tmp, 'engines');
    script(path.join(dest, 'yt-dlp.exe'), 0);
    const before = fs.readFileSync(path.join(dest, 'yt-dlp.exe'), 'utf8');
    const bad = path.join(tmp, 'bad-yt-dlp.exe'); script(bad, 1);
    let r = await eb.installLocalEngine(Object.assign({ engine: 'yt-dlp', src: bad, destDir: dest, platform: 'win32' }, HM.probeOpts(eb)));
    assert.strictEqual(r.ok, false, '跑不动拒');
    assert.ok(/未覆盖现有引擎/.test(r.reason));
    assert.strictEqual(fs.readFileSync(path.join(dest, 'yt-dlp.exe'), 'utf8'), before, '现有引擎原样保留');
    const tiny = path.join(tmp, 'tiny.exe'); fs.writeFileSync(tiny, 'x');
    r = await eb.installLocalEngine({ engine: 'yt-dlp', src: tiny, destDir: dest, platform: 'win32' });
    assert.strictEqual(r.ok, false, '过小拒');
    const good = path.join(tmp, 'good-yt-dlp.exe'); script(good, 0);
    r = await eb.installLocalEngine(Object.assign({ engine: 'yt-dlp', src: good, destDir: dest, platform: 'win32' }, HM.probeOpts(eb)));
    assert.strictEqual(r.ok, true, '好文件导入成功');
    assert.ok(!fs.readdirSync(dest).some(f => f.endsWith('.part')), '无 .part 残留');
  });
  await aok('P2 自愈覆盖全部引擎：yt-dlp/whisper 坏副本隔离回退备用，bili-probe/gallery-dl 无好版交重下（五件套可下载）', async () => {
    const eng = path.join(tmp, 'e2'), bun = path.join(tmp, 'bun');
    script(path.join(eng, 'yt-dlp.exe'), 1); script(path.join(bun, 'yt-dlp.exe'), 0);
    script(path.join(eng, 'whisper', 'whisper-cli.exe'), 1); script(path.join(bun, 'whisper', 'whisper-cli.exe'), 0);
    for (const f of eb.WIN_WHISPER_FILES.slice(1)) fs.writeFileSync(path.join(bun, 'whisper', f), Buffer.alloc(2048, f.length));   // P2 备用 whisper 须 DLL 全集
    script(path.join(eng, 'bili-probe.exe'), 1);
    script(path.join(eng, 'gallery-dl.exe'), 1);
    const h = await eb._healBadCopies(eng, bun, 'win32', HM.probeOpts(eb));
    assert.deepStrictEqual(h.healed.sort(), ['whisper', 'yt-dlp']);
    assert.deepStrictEqual(h.broken, [], 'bili-probe 现可首启重下，不再隔离报错');
    assert.ok(fs.existsSync(path.join(eng, 'bili-probe.exe')), '可重下引擎保留交 needEngines 覆盖');
    assert.ok(!fs.existsSync(path.join(eng, 'yt-dlp.exe')), '坏副本已隔离，pick 回退备用');
    assert.ok(fs.readdirSync(eng).some(f => f.startsWith('yt-dlp.exe.bad-')), '隔离改名不删除');
    assert.ok(fs.existsSync(path.join(eng, 'gallery-dl.exe')), '可重下引擎保留交 needEngines 覆盖');
    const main = read('app/main.js');
    assert.ok(main.includes('bundledDir: binDir()'), 'main ensureEngines 传随包目录');
  });

  // ---------- 2 gdl 对账归一化保留区分度 ----------
  const q = require('../app/lib/queue');
  ok('P2 对账归一化：标点/大小写不同不冒认，windows 清洗仍命中', () => {
    const rec = q.reconcileKnownIds;
    assert.deepStrictEqual(rec(['a-b.jpg', 'a_b.jpg'], ['/out/a-b.jpg']), ['a-b.jpg']);
    assert.deepStrictEqual(rec(['Title.jpg', 'title.jpg'], ['/out/title.jpg']), ['title.jpg']);
    assert.deepStrictEqual(rec(['a b.jpg', 'ab.jpg'], ['/out/ab.jpg']), ['ab.jpg']);
    assert.deepStrictEqual(rec(['twitter/user/123_标题: test.jpeg'], ['D:\\out\\twitter\\user\\123_标题_ test.jpg']),
      ['twitter/user/123_标题: test.jpeg'], '非法字符清洗+ jpeg→jpg 仍命中');
  });
  ok('P2 对账歧义闸：同名靠父目录消歧，消不了不记 known', () => {
    const rec = q.reconcileKnownIds;
    assert.deepStrictEqual(rec(['alice/1.jpg', 'bob/1.jpg'], ['/out/bob/1.jpg']), ['bob/1.jpg']);
    assert.deepStrictEqual(rec(['alice/1.jpg', 'bob/1.jpg'], ['/out/1.jpg']), [], '歧义不记');
    assert.deepStrictEqual(rec(['alice/1.jpg', 'bob/1.jpg'], [], ['alice/1.jpg', 'bob/1.jpg']), [], '歧义 produced 旧记录不认');
    const it = { _knownIds: ['alice/1.jpg', 'bob/1.jpg'] };
    q.recordProduced(it, '/out/1.jpg');
    assert.ok(!it._producedIds || !it._producedIds.length, 'recordProduced 歧义不记');
    q.recordProduced(it, '/out/alice/1.jpg');
    assert.deepStrictEqual(it._producedIds, ['alice/1.jpg']);
  });

  // ---------- 3 gdl 部分失败：已产出记 known，失败条目单独显形 ----------
  await aok('P2 gdl range 部分失败 → partial 终态 + onDone 落账已产出', async () => {
    const bin = path.join(tmp, 'qbin'), out = path.join(tmp, 'qout');
    fs.mkdirSync(bin, { recursive: true }); fs.mkdirSync(out, { recursive: true });
    const f1 = path.join(out, 'alice', '1.jpg'), f2 = path.join(out, 'alice', '2.jpg');
    // hermetic：win32 spawn 无 shell 且引擎名带 .exe——JS fixture + _spawnImpl 注入
    // （node 跑 fixture，真子进程语义：stdio/exit code 与产品路径一致）
    const engineSrc = HM.isWin()
      ? 'process.stdout.write(' + JSON.stringify(f1) + ' + "\\n" + ' + JSON.stringify(f2) + ' + "\\nERROR: HTTP Error 404\\n"); process.exit(1);'
      : '#!/bin/sh\necho "' + f1 + '"\necho "' + f2 + '"\necho "ERROR: HTTP Error 404"\nexit 1\n';
    fs.writeFileSync(path.join(bin, HM.isWin() ? 'gallery-dl.exe' : 'gallery-dl'), engineSrc);
    if (!HM.isWin()) fs.chmodSync(path.join(bin, 'gallery-dl'), 0o755);
    q.configure({ binDir: bin, enginesDir: bin, cookiePath: path.join(tmp, 'cookies.txt'), outDir: out, userDataDir: tmp, minFreeMB: 0 });
    const queue = new q.DownloadQueue(() => {});
    let doneItem = null;
    queue.onDone = it => { doneItem = it; };
    if (HM.isWin()) queue._spawnImpl = (exe, args, opts) => require('child_process').spawn(process.execPath, [exe, ...args], opts);
    const item = queue.add('https://example.com/alice', {
      engine: 'gallery-dl', _range: '1-3', _subId: 's1',
      _knownIds: ['alice/1.jpg', 'alice/2.jpg', 'alice/3.jpg'],
    });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('partial 超时 status=' + item.status)), 15000);
      const iv = setInterval(() => {
        if (['partial', 'error', 'held', 'done'].includes(item.status)) { clearInterval(iv); clearTimeout(t); res(); }
      }, 50);
    });
    assert.strictEqual(item.status, 'partial', '部分成功不再整批 error');
    assert.ok(/已产出 2 个文件已入库记账/.test(item.error), '失败显形: ' + item.error);
    assert.ok(doneItem === item, 'onDone 已回调落账');
    assert.deepStrictEqual(
      q.reconcileKnownIds(item._knownIds, item._files, item._producedIds),
      ['alice/1.jpg', 'alice/2.jpg'], '只记已产出，3.jpg 下轮单独 fresh');
    const main = read('app/main.js');
    assert.ok(main.includes("['done', 'partial', 'error', 'held'].includes(it.status)"), 'main onDone 非 done 对账记 known');
  });

  // ---------- 4 partial 残缺清单不建基线 ----------
  await aok('P2 首检 partial 不置 baselined，完整清单才建基线，之后增量', async () => {
    const file = path.join(tmp, 'subs.json');
    fs.writeFileSync(file, JSON.stringify([{ id: 'w1', kind: 'weread', mpId: 'MP1', name: '号', known: [], checked: 0, baselined: false, intervalMin: 30 }]));
    const subs = require('../app/lib/subs');
    subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'c.txt'), file });
    let items = [{ id: 'a1', type: 'feed', url: 'https://mp.weixin.qq.com/s/1' }];
    items.partial = true;
    subs.setWereadFetcher(async () => items);
    const seen = [];
    let r = await subs.checkSub(subs.get('w1'), (s, it) => { seen.push(it.id); return true; });
    assert.strictEqual(r.partial, true);
    assert.strictEqual(subs.get('w1').baselined, false, '残缺清单不建基线');
    assert.deepStrictEqual(seen, [], '残缺轮不下载');
    items = [{ id: 'a2', type: 'feed', url: 'https://mp.weixin.qq.com/s/2' },
             { id: 'a1', type: 'feed', url: 'https://mp.weixin.qq.com/s/1' }];
    r = await subs.checkSub(subs.get('w1'), (s, it) => { seen.push(it.id); return true; });
    assert.strictEqual(subs.get('w1').baselined, true, '完整清单建基线');
    // P1（v0.4.5 审查①）语义更新：a2 是锚点 a1 之后发布的新篇，恢复轮补入队；
    // 锚点及订阅前历史仍只记 known 不整批下载
    assert.deepStrictEqual(seen, ['a2'], '锚点后新篇补入队、基线旧内容不整批下载');
    subs.markKnown('w1', ['a2']);
    items = [{ id: 'a3', type: 'feed', url: 'https://mp.weixin.qq.com/s/3' }, ...items];
    await subs.checkSub(subs.get('w1'), (s, it) => { seen.push(it.id); return true; });
    assert.deepStrictEqual(seen, ['a2', 'a3'], '基线后新内容增量');
    // 导入恢复：baselined=false + checked>0 不得翻成已基线
    subs.restoreIncrement('w1', { baselined: false, checked: 5 });
    assert.strictEqual(subs.get('w1').baselined, true, '已基线不回退（单调）');
  });

  // ---------- 5 预算只计检查 ----------
  ok('P2 预算口径：queue 下载不计 recordCheck，检查/回溯在 main 计数', () => {
    const queueSrc = read('app/lib/queue.js');
    assert.ok(!queueSrc.includes('strategy.recordCheck'), '下载任务不占检查预算');
    const main = read('app/main.js') + read('app/lib/ipc_backfill.js');   // S3 B1
    assert.ok(main.includes('strategy.recordCheck(real.url);'), '订阅检查计数保留');
    assert.ok(main.includes('strategy.recordCheck(real.url, { backfill: true })'), '回溯清单请求双倍权重保留');
  });

  // ---------- 6 公众号 cap 续跑不重复计 scanned ----------
  ok('P2 capWindow：续跑只取未扫条目，提高 cap 可补齐截断篇目', () => {
    const mp = require('../app/lib/mpadmin');
    const page = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    let scanned = 0, offset = 0;
    let w = mp.capWindow(page, offset, 4 - scanned);           // cap=4 截断
    assert.deepStrictEqual(w.items, [1, 2, 3, 4]);
    scanned += w.items.length; offset = w.nextOffset;
    assert.strictEqual(w.truncated, true);
    w = mp.capWindow(page, offset, 7 - scanned);               // 提高 cap=7 续跑
    assert.deepStrictEqual(w.items, [5, 6, 7], '不重扫已扫前缀');
    scanned += w.items.length; offset = w.nextOffset;
    w = mp.capWindow(page, offset, Infinity);                  // 取消 cap 补齐
    assert.deepStrictEqual(w.items, [8, 9, 10]);
    assert.strictEqual(w.pageDone, true);
    const main = read('app/main.js') + read('app/lib/ipc_backfill.js');   // S3 B1
    assert.ok(main.includes('mpadmin.capWindow(page.items, st.pageOffset, cap - st.scanned)'), 'main 接线 capWindow');
    assert.ok(main.includes('mpBackfillPageOffset'), 'pageOffset 持久化');
  });

  // ---------- 7 导入设置热生效 ----------
  ok('P2 导入逐项 apply：proxy/cookie/biliLine/autoCbz/clipboard/asrMirror/autoStart/bridge + needRestart 明示', () => {
    const main = read('app/main.js');
    for (const frag of [
      'settingsSetter: async patch',
      'identify.setProxy(cur.proxy); subs.setProxy(cur.proxy)',
      'setCookieBrowser(cur.cookieBrowser); subs.setCookieBrowser(cur.cookieBrowser)',
      'setBiliLine(cur.biliLine); subs.setBiliLine(cur.biliLine)',
      'setAutoCbz(cur.autoCbz)',
      'applyClipboardWatch(!!cur.clipboardWatch)',
      'asr.setMirror(cur.asrMirror)',
      'applyAutoStart()',
      'await bridge.stop()',
      'out.needRestart = needRestart',
    ]) assert.ok(main.includes(frag), '缺 apply: ' + frag);
    assert.ok(read('app/lib/backup.js').includes('await settingsSetter(patch)'), 'backup 等异步 apply 完成');
    assert.ok((read('app/index.html') + read('app/ui.js')).includes('需重启生效'), 'toast 明示需重启项');
  });

  // ---------- 8 library 扫描上限标记 ----------
  await aok('P2 library 循环内达上限标 incomplete（不摘索引）', async () => {
    const lib = require('../app/lib/library');
    const dir = path.join(tmp, 'lib', 'site', 'up');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(dir, i + '.jpg'), 'x');
    const out = [], ctx = { files: 0, depth: 0, maxFiles: 3, maxDepth: 12, incomplete: false, errors: 0 };
    await lib._walk(path.join(tmp, 'lib'), path.join(tmp, 'lib'), out, ctx);
    assert.strictEqual(ctx.files, 3);
    assert.strictEqual(ctx.incomplete, true, '达上限 incomplete');
    const out2 = [], ctx2 = { files: 0, depth: 0, maxFiles: 50000, maxDepth: 12, incomplete: false, errors: 0 };
    await lib._walk(path.join(tmp, 'lib'), path.join(tmp, 'lib'), out2, ctx2);
    assert.strictEqual(ctx2.incomplete, false, '未达上限 complete');
    assert.ok(read('app/lib/library.js').includes("ctx.truncatedBy = ctx.truncatedBy || 'files'"), 'scan 恰达上限也标 incomplete（复审第三批区分 truncatedBy）');
  });

  console.log('----\nreaudit_batch2: ' + pass + ' PASS');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
