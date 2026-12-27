// P2 第五批（其余）阻断测试（2026-12-12 v0.4.4 审查）：
// 订阅/队列：部分清单标 partial、优雅停止恢复 tick、暂停/删除守卫与回溯重入闸（源码契约）
// 受控浏览器：浮条 filter/mask 等隐藏手法校验、子框架/外部协议策略、will-download 全拒（源码契约）
// 持久化：CBZ 原子落位+残缺重打包、转写空产物不覆盖+原子安装、转写队列去重+持久化恢复
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const src = rel => fs.readFileSync(path.join(__dirname, '..', 'app', rel), 'utf-8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-p2rest-'));

(async () => {
  // ---------- ① B站专栏部分清单 ----------
  const subs = require('../app/lib/subs');
  const page = (pn, n, code = 0) => ({
    code,
    data: { articles: Array.from({ length: n }, (_, i) => ({ id: pn * 100 + i, publish_time: 1, title: 't' })) },
  });
  await aT('专栏中途页请求失败 → partial（不当完整建基线/回溯完成）', async () => {
    const items = await subs.fetchBiliArticles('1', 'all', async url => {
      const pn = Number(/pn=(\d+)/.exec(url)[1]);
      if (pn === 2) throw new Error('net down');
      return page(pn, 20);
    }, 0);
    assert.strictEqual(items.length, 20);
    assert.strictEqual(items.partial, true);
    assert.ok(/第 2 页/.test(items.partialReason));
  });
  await aT('专栏中途页风控 code → partial；首检窗口 2 页满页不算 partial', async () => {
    const items = await subs.fetchBiliArticles('1', 'all', async url => {
      const pn = Number(/pn=(\d+)/.exec(url)[1]);
      return pn === 2 ? { code: -412, data: {} } : page(pn, 20);
    }, 0);
    assert.strictEqual(items.partial, true);
    const win = await subs.fetchBiliArticles('1', 2, async url => page(Number(/pn=(\d+)/.exec(url)[1]), 20), 0);
    assert.strictEqual(win.length, 40);
    assert.ok(!win.partial, '增量窗口满页是设计行为');
  });
  await aT('专栏回溯撞 30 页上限且末页满 → partial；短页收尾完整不标', async () => {
    const capped = await subs.fetchBiliArticles('1', 'all', async url => page(Number(/pn=(\d+)/.exec(url)[1]), 20), 0);
    assert.strictEqual(capped.length, 600);
    assert.strictEqual(capped.partial, true);
    const done = await subs.fetchBiliArticles('1', 'all', async url => {
      const pn = Number(/pn=(\d+)/.exec(url)[1]);
      return page(pn, pn === 3 ? 5 : 20);
    }, 0);
    assert.strictEqual(done.length, 45);
    assert.ok(!done.partial);
  });
  T('探针 partial 透传 + gdl 回溯 200 拉满标 partial（源码契约）', () => {
    assert.ok(src('lib/subs.js').includes('if (j.partial) { items.partial = true;'));
    assert.ok(src('tools/bili_probe.py').includes('out["partial"] = True'));
    assert.ok(src('lib/subs.js').includes("sub.kind === 'gdl' && items.length >= 200"));
  });

  // ---------- ② 优雅停止恢复 tick ----------
  const { DownloadQueue, configure } = require('../app/lib/queue');
  fs.mkdirSync(path.join(tmp, 'out'), { recursive: true });   // V07-03：产品启动即 mkdir outDir（main.js），测试环境对齐不变式，否则掉盘保护会 hold 任务
  configure({ cookiePath: path.join(tmp, 'cookies.txt'), outDir: path.join(tmp, 'out'), maxConcurrent: 1 });
  const q = new DownloadQueue(() => {});
  q.setGracefulStop(true);
  const t1 = q.add('https://example.com/v1', { engine: 'yt-dlp' });
  T('优雅停止中任务只排队不启动', () => assert.strictEqual(t1.status, 'queued'));
  let ticks = 0;
  q.tick = () => { ticks++; };   // 桩掉真调度（不跑引擎），只验恢复动作触发 tick
  T('取消优雅停止立即 tick 排队任务（不无限期不动）', () => {
    q.setGracefulStop(false);
    assert.strictEqual(ticks, 1);
    q.setGracefulStop(true);
    assert.strictEqual(ticks, 1, '开启停止不 tick');
  });

  // ---------- ③ 暂停/删除守卫 + 回溯重入（main 源码契约） ----------
  T('检查/回溯入队前重查存活态（暂停/删除不入队）', () => {
    const m = src('main.js') + src('lib/ipc_backfill.js');   // S3 B1
    assert.ok(m.includes('function subStillActive(id)'));
    assert.ok(m.includes('if (!subStillActive(real.id)) return false;'), 'checkSub onNew 守卫');
    assert.ok(m.includes('gdlSeqs.length && subStillActive(real.id)'), 'gdl 合并段守卫');
    assert.ok(m.includes("if (!subStillActive(sub.id)) return 'paused';"), 'xhs 解析后守卫（第三批③返回码化，语义同 return false 不入队）');
    assert.ok((m.match(/subStillActive\(real\.id\)/g) || []).length >= 6, '回溯各入队点守卫');
  });
  T('同订阅回溯重入闸在预算扣减之前（不双跑不双扣）', () => {
    const m = src('main.js') + src('lib/ipc_backfill.js');   // S3 B1
    const guard = m.indexOf('_activeBackfillIds.has(real.id)');
    const budget = m.indexOf('strategy.recordCheck(real.url, { backfill: true })');
    assert.ok(guard > 0 && budget > guard, '重入判定须先于 recordCheck');
    assert.ok(m.includes('_activeBackfillIds.add(real.id)') && m.includes('_activeBackfillIds.delete(real.id)'));
    assert.ok(m.includes('_activeBackfillIds.add(id)') && m.includes('_activeBackfillIds.delete(id)'), 'drain 路径同样登记');
  });

  // ---------- ④ 浮条隐藏手法 + 框架策略 ----------
  const embed = require('../app/lib/embed_browser');
  const baseGeo = {
    btnRect: { width: 120, height: 32 }, hostRect: { width: 300, height: 48 },
    btnOffsetWidth: 120, btnOffsetHeight: 32, innerWidth: 440,
  };
  T('浮条几何：正常祖先链放行', () => {
    assert.strictEqual(embed.isSaneBarGeometry({ ...baseGeo, ancestorStyles: [
      { opacity: '1', visibility: 'visible', filter: 'none', maskImage: 'none', clipPath: 'none', contentVisibility: 'visible', transform: 'none' },
      { opacity: '1', filter: 'none', transform: 'none' },
    ] }), true);
  });
  T('浮条几何：filter/mask/clip/content-visibility/祖先 transform 任一隐藏手法即拒', () => {
    for (const bad of [
      { filter: 'opacity(0)' }, { filter: 'blur(20px)' },
      { maskImage: 'linear-gradient(transparent, transparent)' },
      { webkitMaskImage: 'url(x)' }, { clipPath: 'inset(50%)' },
      { contentVisibility: 'hidden' }, { transform: 'translate(-200px, -300px)' },
    ]) {
      assert.strictEqual(embed.isSaneBarGeometry({ ...baseGeo, ancestorStyles: [{}, bad] }), false, JSON.stringify(bad));
    }
  });
  T('preload 同口径校验 + host 被挪窝抢回 body（源码契约）', () => {
    const p = src('lib/embed_preload.js');
    assert.ok(p.includes("cs.filter !== 'none'") && p.includes('maskImage') && p.includes('clipPath'));
    assert.ok(p.includes('host.parentElement !== document.body'));
  });
  T('框架策略：主框架域名锁，子框架只许 https/about，外部协议与 file/data 拒', () => {
    assert.strictEqual(embed.isAllowedFrameUrl('xhs', 'https://www.xiaohongshu.com/explore', true), true);
    assert.strictEqual(embed.isAllowedFrameUrl('xhs', 'https://evil.example.com/', true), false);
    assert.strictEqual(embed.isAllowedFrameUrl('xhs', 'https://captcha.example.com/verify', false), true, '跨域验证码 iframe 放行');
    assert.strictEqual(embed.isAllowedFrameUrl('xhs', 'about:blank', false), true);
    for (const u of ['file:///etc/passwd', 'data:text/html,x', 'javascript:alert(1)', 'weixin://dl/business', 'ms-settings:privacy', 'http://example.com/']) {
      assert.strictEqual(embed.isAllowedFrameUrl('xhs', u, false), false, u);
    }
  });
  T('will-frame-navigate + will-download 全拒接线（源码契约）', () => {
    // 第二批起受控窗与隐藏/登录窗共用 session_guard 中央闸：接线断言随之迁到闸内
    const b = src('lib/embed_browser.js');
    const g = src('lib/session_guard.js');
    assert.ok(b.includes('guardRemoteWindow(win, url => isAllowedUrl(siteKey, url)'));
    assert.ok(g.includes("on('will-frame-navigate'") && g.includes('isAllowedSubframeUrl'));
    assert.ok(g.includes("ses.on('will-download'") && g.includes('_ksDownloadGuard'));
  });

  // ---------- ⑤ CBZ 原子落位 ----------
  const cbz = require('../app/lib/cbz');
  const imgDir = path.join(tmp, 'album');
  fs.mkdirSync(imgDir, { recursive: true });
  for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(imgDir, i + '.jpg'), 'img' + i);
  // 夜审计后 isValidCbzFile 做完整 zip 结构校验，夹具须是真 zip（stored 条目手写组装）
  const zipBytes = (() => {
    const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    const entries = [['01.jpg', Buffer.from('img-bytes-1')], ['ComicInfo.xml', Buffer.from('<ComicInfo/>')]];
    const locals = [], centrals = [];
    let offset = 0;
    for (const [name, data] of entries) {
      const nameBuf = Buffer.from(name), crc = crc32(data);
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4);
      lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
      lh.writeUInt16LE(nameBuf.length, 26);
      locals.push(lh, nameBuf, data);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
      ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
      ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
      centrals.push(ch, nameBuf);
      offset += 30 + nameBuf.length + data.length;
    }
    const cd = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, eocd]);
  })();
  await aT('CBZ 写临时文件校验后 rename 落位，目标无半截、tmp 不残留', async () => {
    const r = await cbz.makeCbzFromDir(imgDir, {}, {
      tarFn: async ctx => {
        assert.ok(ctx.args.includes(ctx.tmpOut) && ctx.tmpOut !== ctx.out, 'tar 写 tmp 而非目标');
        assert.ok(!fs.existsSync(ctx.out), '打包中目标不存在');
        fs.writeFileSync(ctx.tmpOut, zipBytes);
      },
    });
    assert.strictEqual(r.ok, true);
    assert.ok(cbz.isValidCbzFile(r.cbz));
    assert.ok(!fs.readdirSync(tmp).some(f => f.includes('.tmp-')), 'tmp 残件清理');
  });
  await aT('CBZ 打包失败不留残缺目标；存量残缺 .cbz 重打包不当成功', async () => {
    const dir2 = path.join(tmp, 'album2');
    fs.mkdirSync(dir2, { recursive: true });
    fs.writeFileSync(path.join(dir2, '1.jpg'), 'x');
    await assert.rejects(
      () => cbz.makeCbzFromDir(dir2, {}, { tarFn: async ctx => { fs.writeFileSync(ctx.tmpOut, 'half'); throw new Error('tar exit 1'); } }),
      /tar exit 1/);
    assert.ok(!fs.existsSync(cbz.cbzOutPath(dir2)), '失败后目标路径无残缺文件');
    fs.writeFileSync(cbz.cbzOutPath(dir2), 'half-written');   // 旧版崩溃残件
    const r = await cbz.makeCbzFromDir(dir2, {}, { tarFn: async ctx => fs.writeFileSync(ctx.tmpOut, zipBytes) });
    assert.strictEqual(r.skipped, false, '残缺册子必须重打包');
    assert.ok(cbz.isValidCbzFile(r.cbz));
    const again = await cbz.makeCbzFromDir(dir2, {}, { tarFn: async () => { throw new Error('不应调用'); } });
    assert.strictEqual(again.skipped, true, '完整册子幂等跳过');
  });

  // ---------- ⑥ 转写产物 ----------
  const asr = require('../app/lib/asr');
  T('空/缺失/无时间轴产物判无效（不报成功）', () => {
    const tb = path.join(tmp, 'tmp-asr-x');
    assert.strictEqual(asr.validateTranscribeOutputs(tb).ok, false, '缺失');
    fs.writeFileSync(tb + '.srt', '   \n');
    assert.strictEqual(asr.validateTranscribeOutputs(tb).ok, false, '空白');
    fs.writeFileSync(tb + '.srt', '没有时间轴的文本');
    assert.strictEqual(asr.validateTranscribeOutputs(tb).ok, false, '无 -->');
    fs.writeFileSync(tb + '.srt', '1\n00:00:00,000 --> 00:00:01,000\n你好\n');
    assert.strictEqual(asr.validateTranscribeOutputs(tb).ok, true);
  });
  T('空产物安装不覆盖好字幕；有效产物原子安装+备份+installed 如实', () => {
    const base = path.join(tmp, 'vid'), tb = path.join(tmp, 'tmp-asr-y');
    fs.writeFileSync(base + '.srt', 'GOOD');
    fs.writeFileSync(tb + '.srt', '');
    fs.writeFileSync(tb + '.txt', '  ');
    let backups = asr.installTranscribeOutputs(tb, base);
    assert.strictEqual(fs.readFileSync(base + '.srt', 'utf-8'), 'GOOD', '空 srt 不得覆盖');
    assert.ok(!backups.installed.srt);
    fs.writeFileSync(tb + '.srt', '1\n00:00:00,000 --> 00:00:01,000\n新\n');
    fs.writeFileSync(tb + '.txt', '新文本');
    backups = asr.installTranscribeOutputs(tb, base);
    assert.ok(fs.readFileSync(base + '.srt', 'utf-8').includes('新'));
    assert.strictEqual(backups.length, 1);
    assert.strictEqual(fs.readFileSync(backups[0], 'utf-8'), 'GOOD');
    assert.strictEqual(backups.installed.srt, base + '.srt');
    assert.ok(!fs.readdirSync(tmp).some(f => f.includes('.tmp-')), '原子安装 tmp 不残留');
  });

  // ---------- ⑦ 转写队列去重+持久化 ----------
  await aT('转写队列同文件去重合流，手动升级 pending 的 force 语义', async () => {
    let release; const gate = new Promise(r => { release = r; });
    const ran = [];
    const tq = asr.createTranscribeQueue(async item => { ran.push(item.mediaPath + ':' + item.source); if (item.mediaPath === 'a.mp4') await gate; return { ok: 1 }; });
    const p1 = tq.enqueue('a.mp4', 'task');
    const p2 = tq.enqueue('b.mp4', 'task');
    const dup = tq.enqueue('b.mp4', 'manual');
    assert.strictEqual(dup.duplicate, true);
    assert.strictEqual(dup.id, p2.id);
    const dupCur = tq.enqueue('a.mp4', 'task');
    assert.strictEqual(dupCur.duplicate, true, '正在转的自动请求合流');
    release();
    await p1.promise; await p2.promise;
    assert.deepStrictEqual(ran, ['a.mp4:task', 'b.mp4:manual'], 'b 只转一遍且 source 升级 manual');
  });
  await aT('转写队列持久化：重启恢复未转完清单（current+pending），转完清账', async () => {
    const pf = path.join(tmp, 'asr-queue.json');
    const f1 = path.join(tmp, 'm1.mp4'), f2 = path.join(tmp, 'm2.mp4');
    fs.writeFileSync(f1, 'x'); fs.writeFileSync(f2, 'x');
    let release; const gate = new Promise(r => { release = r; });
    const q1 = asr.createTranscribeQueue(async item => { if (item.mediaPath === f1) await gate; return {}; }, null, { persistFile: pf });
    q1.enqueue(f1, 'manual');
    q1.enqueue(f2, 'task');
    await new Promise(r => setImmediate(r));
    const saved = JSON.parse(fs.readFileSync(pf, 'utf-8'));
    assert.deepStrictEqual(saved.items.map(i => i.mediaPath), [f1, f2], 'current+pending 都落盘');
    // 模拟重启：新队列从同一文件恢复（旧队列 gate 不释放，互不干扰）
    const ran2 = [];
    const q2 = asr.createTranscribeQueue(async item => { ran2.push(item.mediaPath); return {}; }, null, { persistFile: pf });
    await new Promise(r => setTimeout(r, 50));
    assert.deepStrictEqual(ran2, [f1, f2], '恢复后依次转完');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(pf, 'utf-8')).items, [], '转完清账');
    release();
    await new Promise(r => setTimeout(r, 20));
  });
  T('main 接线 persistFile（源码契约）', () => {
    assert.ok(src('main.js').includes("persistFile: path.join(userData, 'asr-queue.json')"));
  });

  console.log(`----\np2-rest: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
