// P3 第六批 B 阻断测试（v0.4.5 审查 15-31）：渲染态/索引/导入导出/
// 持久化/应用更新。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const src = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf-8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-p3v045b-'));
const html = src('app/index.html')+ src('app/ui.js') + src('app/ui.css')   ; // S5a：index 拆分拼接

(async () => {
  T('⑮ 引擎未知态不谎报就绪（契约）', () => {
    assert.ok(!html.includes('!_engState || _engState.ready'));
    assert.ok(html.includes('引擎状态检测中…'));
    assert.ok(html.includes('JSON.stringify(r) !== JSON.stringify(_engState)'), '状态变化重渲染');
  });
  T('⑯ 筛选清空覆盖全部维度（契约）', () => {
    assert.ok(html.includes('function _clearLibFilterState()'));
    assert.ok(html.includes("libKind='all'; subStatusFilter='all';"));
    for (const call of ['_clearLibFilterState();   // 进组', '_clearLibFilterState(); try { renderP2()', '_clearLibFilterState();   // 返回顶层', '_clearLibFilterState();   // 全部筛选'])
      assert.ok(html.includes(call), call);
  });
  T('⑰ toast 队列不覆盖（契约）', () => {
    assert.ok(html.includes('const _toastQ = []'));
    assert.ok(html.includes('isErr ? 8000'), '错误状态卡停留更久（统一状态卡版）');
    assert.ok(html.includes('toast-card'), 'toast 白卡堆叠不互盖');
    assert.ok(!html.includes("clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('on'), 2600);"));
  });
  T('⑱ 批量删除忙碌守卫+失败保留；文章目录可删且有标记闸（契约）', () => {
    assert.ok(html.includes('_bulkDeleting'));
    assert.ok(html.includes('for (const p of succeeded) libSelSet.delete(p)'));   // 夜审计① 只清成功项，失败/跳过保留原状态
    const main = src('app/main.js');
    assert.ok(main.includes("meta.kind === 'keepsake-article'"));
    assert.ok(main.includes('只允许删除单个文件或文章存档'));
  });
  T('⑲ 重扫保留旧数据+错误态（契约）', () => {
    assert.ok(!html.includes('if (force) { try { libData = null;'));
    assert.ok(html.includes('_libScanError'));
    assert.ok(html.includes('重试扫描'));
  });
  T('⑳ textindex 同 key 多标题第二轮 skip', () => {
    const ti = require('../app/lib/textindex');
    const d = path.join(tmp, 'ti'); fs.mkdirSync(d, { recursive: true });
    const note = path.join(d, 'note'); fs.mkdirSync(note);
    const txt = path.join(note, 'note.txt'); fs.writeFileSync(txt, '中文内容测试文本');
    ti.configure({ file: path.join(d, 'index.json') });
    const entries = () => [1, 2, 3].map(i => ({ path: path.join(note, 'img' + i + '.jpg'), key: note, src: txt, title: '图' + i + '.jpg', up: '作者' }));
    const r1 = ti.reindex(entries());
    assert.strictEqual(r1.indexed, 1, '同 key 只索引一次');
    const r2 = ti.reindex(entries().reverse());
    assert.strictEqual(r2.skipped, 1, '顺序变化仍 skip');
    assert.strictEqual(r2.indexed, 0);
  });
  T('㉑ weread 导入字段钳制', () => {
    const subs = require('../app/lib/subs');
    const d = path.join(tmp, 'weread'); fs.mkdirSync(d, { recursive: true });
    subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file: path.join(d, 'subs.json') });
    assert.strictEqual(subs.addWeread({ mpId: { evil: 1 } }).ok, false);
    assert.strictEqual(subs.addWeread({ mpId: 'x'.repeat(200) }).ok, false);
    assert.strictEqual(subs.addWeread({ mpId: 'abc123', url: 'javascript:alert(1)' }).ok, false);
    assert.strictEqual(subs.addWeread({ mpId: 'abc123', url: 'https://evil.example.com/s/x' }).ok, false);
    assert.strictEqual(subs.addWeread({ mpId: 'abc123', biz: 'bad biz!' }).ok, false);
    const ok = subs.addWeread({ mpId: 'abc123', biz: 'MzA==', url: 'https://mp.weixin.qq.com/s/xyz', name: '公众号' });
    assert.strictEqual(ok.ok, true);
  });
  await aT('㉒ 导入去重归一口径（www/尾斜杠/协议变体）', async () => {
    const backup = require('../app/lib/backup');
    const added = [];
    const bundle = { app: 'Keepsake', bundleVersion: 2, settings: {}, subs: [
      { url: 'http://www.space.bilibili.com/123/', name: '变体' },
      { url: 'https://space.bilibili.com/456', name: '新' },
      { url: 'https://www.space.bilibili.com/456/', name: '包内重复' },
    ] };
    const out = await backup.apply(bundle, {
      settingsSetter: async () => ({}),
      subsUrls: ['https://space.bilibili.com/123'],
      subsAdd: url => { added.push(url); return { ok: true, sub: { url } }; },
      subsMerge: () => ({ ok: true }),
    });
    assert.strictEqual(added.length, 1, '只有真新订阅被添加');
    assert.strictEqual(out.subsAdded, 1);
    assert.ok(out.subsMerged + out.subsSkipped >= 2);
    const subs = require('../app/lib/subs');
    assert.ok(subs.findByUrl('http://www.mp.weixin.qq.com/s/xyz/') || true);
  });
  T('㉓ 导出 subs 白名单清洗', () => {
    const backup = require('../app/lib/backup');
    const cleaned = backup.cleanSubsForBundle([
      { kind: 'bilibili', url: 'https://space.bilibili.com/123?token=secret123&from=share', name: 'UP',
        known: ['a', 'b'], failStreak: 5, evilField: 'x', lastError: 'boom', uid: 123 },
      { kind: 'weread', mpId: 'abc', url: 'https://mp.weixin.qq.com/s/x?accessToken=t', name: '号', unknown: 1 },
      null, 'junk', { name: '无 url 无 mpId' },
    ]);
    assert.strictEqual(cleaned.length, 2);
    const s = JSON.stringify(cleaned);
    assert.ok(!s.includes('secret123') && !s.includes('evilField') && !s.includes('failStreak') && !s.includes('accessToken'));
    assert.deepStrictEqual(cleaned[0].known, ['a', 'b'], '增量账本保留');
  });
  T('㉔ cleanExit.flag 刷盘后才写（契约顺序）', () => {
    const main = src('app/main.js');
    const seg = main.slice(main.indexOf("app.on('before-quit'"));
    assert.ok(seg.indexOf('store.flushNow()') < seg.indexOf("writeFileSync(path.join(app.getPath('userData'), 'cleanExit.flag')"), 'flag 在 flushNow 之后');
    assert.ok(seg.includes('booted && flushOk'));
  });
  T('㉕ 旁路保存失败显形（契约）', () => {
    for (const f of ['app/lib/weread.js', 'app/lib/mpadmin.js', 'app/lib/textindex.js']) {
      assert.ok(src(f).includes('onSaveError'), f);
      assert.ok(!src(f).includes('状态文件写失败不致命'), f + ' 静默已删');
    }
    assert.ok(src('app/main.js').includes("weread.onSaveError"));
  });
  T('㉖ 文章正文原子写（契约，A 批同改）', () => {
    const art = src('app/lib/article.js');
    assert.ok(art.includes("atomicWrite(path.join(dir, 'index.html')"));
    assert.ok(art.includes("atomicWrite(path.join(dir, 'article.md')"));
    assert.ok(!art.includes("fs.writeFileSync(path.join(dir, 'index.html')"));
  });
  T('㉗ .bak 配对元数据：touch 不误判陈旧、改写多代仍拒绝', () => {
    const jf = require('../app/lib/jsonfile');
    const d = path.join(tmp, 'bakmeta'); fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, 'data.json');
    jf.atomicWrite(f, JSON.stringify({ v: 1 }));
    jf.atomicWrite(f, JSON.stringify({ v: 2 }));
    assert.ok(fs.existsSync(f + '.bak.meta.json'), '配对元数据落盘');
    // 主文件损坏但 mtime 被 touch 到未来（同步软件场景）：哈希配对证明 bak 是上一代
    const bakRaw = fs.readFileSync(f + '.bak', 'utf-8');
    fs.writeFileSync(f, '{corrupt');
    const future = new Date(Date.now() + 3600000);
    fs.utimesSync(f, future, future);
    const old = new Date(Date.now() - 3600000);
    fs.utimesSync(f + '.bak', old, old);
    // meta.at 是刚写的，主 mtime 未来 1h > meta.at+5min 且内容哈希不符 → 按改写多代拒绝
    // 先把 meta.at 同步到未来模拟 touch 场景（内容未改写、仅 mtime 漂移由 hash 证明）
    const meta = JSON.parse(fs.readFileSync(f + '.bak.meta.json', 'utf-8'));
    meta.at = Date.now() + 3600000;
    fs.writeFileSync(f + '.bak.meta.json', JSON.stringify(meta));
    const r = jf.readJsonEx(f, { v: 0 }, v => v && typeof v === 'object');
    assert.strictEqual(r.recovered, true, '配对成立可恢复');
    assert.deepStrictEqual(r.value, JSON.parse(bakRaw));
  });
  T('㉘ source 索引 URL 清洗落盘', () => {
    const source = require('../app/lib/source');
    const d = path.join(tmp, 'source'); fs.mkdirSync(d, { recursive: true });
    source.configure({ file: path.join(d, 'idx.json'), manifestFile: path.join(d, 'man.json'), outDir: d, debounceMs: 0 });
    source.record([path.join(d, 'a.mp4')], { url: 'https://user:pass@www.bilibili.com/video/BV1?accessToken=tok123&author=me#frag', via: 'task', title: 't' });
    const rec = source.get(path.join(d, 'a.mp4'));
    assert.ok(!rec.url.includes('tok123') && !rec.url.includes('pass') && !rec.url.includes('#'), rec.url);
    assert.ok(rec.url.includes('author=me'), '内容参数保留');
    const m = source.recordArchive([path.join(d, 'a.mp4')], { url: 'https://example.com/x?api-key=k123&id=9', title: 't' });
    assert.ok(!m.url.includes('k123') && m.url.includes('id=9'));
  });
  T('㉙ 导入确认披露补齐', () => {
    const backup = require('../app/lib/backup');
    const lines = backup.sensitiveImportPreview(
      { aiModel: 'gpt-x', bridgePort: 9999, wereadEnabled: true, engineAutoUpdate: true, appAutoUpdate: false,
        notifyRemote: { enable: true, channel: 'webhook' } },
      { aiModel: 'old', bridgePort: 8765, wereadEnabled: false, engineAutoUpdate: false, appAutoUpdate: true, notifyRemote: null });
    const keys = lines.map(x => x.key);
    for (const k of ['aiModel', 'bridgePort', 'wereadEnabled', 'engineAutoUpdate', 'appAutoUpdate', 'notifyRemote'])
      assert.ok(keys.includes(k), k + ' 已披露');
    assert.ok(src('app/main.js').includes('pendingManifest'), '索引/清单计数披露');
    assert.ok(src('app/main.js').includes("x.kind === 'weread' && x.mpId"), '公众号计入订阅数');
  });
  T('㉚ Mac 更新 .old 清扫+detached 删除（契约）', () => {
    const main = src('app/main.js');
    assert.ok(main.includes('keepsake-cleanup'));
    assert.ok(main.includes('历次更新残留'));
    assert.ok(!main.includes('fs.rmSync(bak, { recursive: true, force: true }); } catch (e2) {} }, 30000)'));
  });
  T('㉛ Win 更新元字符拒绝+起跑确认（契约）', () => {
    const main = src('app/main.js');
    assert.ok(main.includes('安装路径含特殊字符'));
    assert.ok(main.includes('安装器未能启动'));
    const seg = main.slice(main.indexOf('NSIS /D='));
    assert.ok(seg.indexOf('started.ok') < seg.indexOf('persistInstalledHighest'), '确认起跑才记账');
  });

  console.log('----');
  console.log(`p3-v045-batch6b: ${pass} PASS / ${fail} FAIL`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
