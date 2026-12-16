#!/usr/bin/env node
// P3 阻断测试（2026-12-12 夜审计 P3 后半 12 条）：
// 渲染：①操作判 IPC 结果不报假成功 ②id 转义进 onclick ③确认卡入队失败保链接
//       ④每秒 innerHTML/MutationObserver churn 消除
// 持久化：①迁移包敏感字段清洗三处 ②buildBundle 自清洗 ③截断显形警告
//         ④partial notifyRemote 不重启用已禁用事件 ⑤MCP 只读不写盘+tmp 唯一
//         ⑥textindex 落盘失败重试 ⑦library 无 meta 不误判损坏
//         ⑧ASR 删在用模型拦截+txt/srt 成对一致 ⑨notify 节流键含正文/表有界
//         +CBZ 内嵌来源 URL 清洗
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-p3back-'));
  try {
    const backup = require(path.join(APP, 'lib/backup'));
    const html = read('app/index.html')+ read('app/ui.js') + read('app/ui.css')   ; // S5a：index 拆分拼接

    // ---------- 渲染① IPC 结果判定 ----------
    await ok('渲染① removeSub/removeTask/unignore/登出等判 IPC 结果', () => {
      for (const frag of ['_rr === false', '_rmr === false', '_ur === false',
        "_wr.ok === false", "_cr.ok === false", "_lr.ok === false",
        'subsOpenFolder(id); } catch', 'asrBatch(paths).then', 'subsCheck(id, true).then(r =>']) {
        assert.ok(html.includes(frag), '缺判结果: ' + frag);
      }
      assert.ok(!/await window\.keepsake\.subsRemove\(id\);\s*\n\s*if \(isLibDrawerOpen/.test(html), 'removeSub 不得不判结果直行');
    });

    // ---------- 渲染② id 转义 ----------
    await ok('渲染② onclick 内无未转义 id/kind 直插', () => {
      const bad = [];
      html.split('\n').forEach((l, i) => {
        for (const m of l.matchAll(/on\w+="[^"]*?'\$\{([^}]+)\}'/g)) {
          if (!m[1].includes('escAttr') && !m[1].includes('escHtmlAttr')) bad.push((i + 1) + ':' + m[1]);
        }
        if (/onclick=.*\\'' \+ [a-zA-Z0-9_.]+ \+/.test(l) && !/\\'' \+ escAttr\(/.test(l.split("+'\\'")[0].slice(-60))) {
          // kind 直插形态单独核：整行不得出现未转义 kind 拼接
          if (/\+ (it\.f|f)\.kind \+/.test(l)) bad.push((i + 1) + ':kind');
        }
      });
      assert.deepStrictEqual(bad, [], '未转义直插: ' + bad.join(','));
      for (const frag of ["saveSubOpts('${escAttr(id)}')", "saveKw('${escAttr(id)}')",
        "retryTask('${escAttr(t.id)}')", "locateGoneFile('${escAttr(s.id)}'"]) {
        assert.ok(html.includes(frag), '缺转义: ' + frag);
      }
    });

    // ---------- 渲染③ 确认卡保链接 ----------
    await ok('渲染③ 入队失败/全无效保留 _confirm 恢复链接', () => {
      assert.ok(html.includes('return { added: n, duplicates: dup, invalid: inv, addedIds:'), '_doAddTasks 回传计数');
      assert.ok(html.includes('if (_r.added || _r.duplicates) { _confirm = null;'), '仅成功清 _confirm');
      assert.ok(!/_confirm = null;\s*\n\s*try \{ await _doAddTasks/.test(html), '不得入队前先清 _confirm');
      assert.ok(html.includes('if (_mr.added || _mr.duplicates) { accepted();'), '多链接全无效不清空输入框');
    });

    // ---------- 渲染④ churn ----------
    await ok('渲染④ tbStatus 不变不重写 + MutationObserver 限新增子树', () => {
      assert.ok(html.includes('if (el._tbHtml !== html)'), '顶栏状态缓存比对');
      assert.ok(html.includes('_a11yRoots'), 'observer 收集新增子树');
      assert.ok(!html.includes('setTimeout(a11yEnhance, 150)'), '不得全文档扫描排程');
      assert.ok(html.includes('function a11yEnhance(root)'), 'a11yEnhance 可限定子树');
    });

    // ---------- 持久化①② 迁移包清洗 + buildBundle 自清洗 ----------
    await ok('持久化①② buildBundle 直传原始数据也清洗敏感字段', () => {
      const b = backup.buildBundle({
        settings: {
          aiKey: 'SECRET-KEY',
          aiUrl: 'https://user:pw@ai.example/v1?api_key=SECRET&x=1',
          updateUrl: 'https://u:p@upd.example/feed?token=SECRET#frag',
          proxy: 'user:pass@127.0.0.1:7890',
          ui: { theme: 'dark', evil: 'x' },
          mcpTools: { trigger_check: false, 'bad key': true },
          notifyRemote: { token: 'ENC', webhookUrl: 'https://hook.example/secret', events: { gone: false } },
          outDir: '/tmp/out',
        },
        subs: [],
        sourceIndex: {
          'https://x.example/p?xsec_token=TOK': {
            url: 'https://x.example/p?xsec_token=TOK&a=1',
            archiveId: 'https://x.example/p?token=TOK2',
            snap: { cover: 'https://cdn.example/c.jpg?sign=SIG', text: 'hi' },
          },
          '/media/图 #1.jpg': { url: 'https://x.example/q?sign=SIG2', title: 't' },
        },
      });
      const raw = JSON.stringify(b);
      for (const leak of ['SECRET', 'TOK', 'SIG', 'user:pass', 'hook.example', 'evil', 'bad key']) {
        assert.ok(!raw.includes(leak), '敏感字段泄漏: ' + leak);
      }
      assert.strictEqual(b.settings.proxy, '', '无 scheme 凭据形态 proxy 丢弃');
      assert.strictEqual(b.settings.ui.theme, 'dark');
      assert.deepStrictEqual(b.settings.mcpTools, { trigger_check: false });
      assert.ok(b.sourceIndex['/media/图 #1.jpg'], '文件路径键（含 #）保留');
      assert.strictEqual(backup.stripProxyCreds('http://127.0.0.1:7890'), 'http://127.0.0.1:7890', '无凭据 proxy 不规范化改写');
      assert.strictEqual(backup.stripProxyCreds('socks5://u:p@h:1080?token=x'), 'socks5://h:1080');
    });

    // ---------- 持久化③ 截断显形 ----------
    await ok('持久化③ 导出/导入截断均显形警告', async () => {
      const dir = path.join(tmp, 'bk'); fs.mkdirSync(dir, { recursive: true });
      const idx = {};
      for (let i = 0; i < 20001; i++) idx['/m/' + i + '.jpg'] = { url: 'https://x.example/' + i };
      fs.writeFileSync(path.join(dir, 'settings.json'), '{}');
      fs.writeFileSync(path.join(dir, 'subs.json'), JSON.stringify([
        { kind: 'bilibili', url: 'https://space.bilibili.com/1', name: 'u', known: Array.from({ length: 100001 }, (_, i) => 'k' + i) },
      ]));
      fs.writeFileSync(path.join(dir, 'source-index.json'), JSON.stringify(idx));
      const col = backup.collect({
        settingsFile: path.join(dir, 'settings.json'),
        subsFile: path.join(dir, 'subs.json'),
        sourceIndexFile: path.join(dir, 'source-index.json'),
      });
      assert.ok(col.ok, col.reason);
      assert.ok(/来源索引共 20001 条超过迁移上限 20000，已截断/.test(col.warning || ''), '导出索引截断警告: ' + col.warning);
      assert.ok(/账本超过 100000 条上限，已截断导出/.test(col.warning || ''), '导出账本截断警告');
      const applied = await backup.apply(
        { app: 'Keepsake', bundleVersion: 2, settings: {}, subs: [{ url: 'https://space.bilibili.com/2', known: Array.from({ length: 100001 }, (_, i) => 'k' + i) }], sourceIndex: idx },
        { settingsSetter: () => ({}), subsAdd: () => ({ ok: true }), subsUrls: [] });
      assert.ok(applied.errors.some(e => /来源索引共 20001 条超过导入上限/.test(e)), '导入索引截断显形');
      assert.ok(applied.errors.some(e => /账本超过 100000 条上限，已截断导入/.test(e)), '导入账本截断显形');
    });

    // ---------- 持久化④ partial notifyRemote ----------
    await ok('持久化④ partial notifyRemote 不重启用已禁用事件/不填默认覆盖', async () => {
      let patch = null;
      const r = await backup.apply(
        { app: 'Keepsake', bundleVersion: 2, settings: { notifyRemote: { events: { gone: true, subNew: true } } }, subs: [] },
        {
          settingsSetter: p => { patch = p; return {}; },
          subsAdd: () => ({ ok: true }), subsUrls: [],
          currentSettings: { notifyRemote: { enable: true, channel: 'webhook', events: { subNew: false, queueDone: false } } },
        });
      assert.ok(r.ok);
      assert.strictEqual(patch.notifyRemote.events.subNew, false, '本机已禁用保持禁用');
      assert.strictEqual(patch.notifyRemote.events.queueDone, false, '包未提及事件保留本机状态');
      assert.strictEqual(patch.notifyRemote.events.gone, true);
      assert.strictEqual(patch.notifyRemote.enable, undefined, 'partial 不填 enable 默认值');
      assert.strictEqual(patch.notifyRemote.channel, undefined, 'partial 不填 channel 默认值');
      assert.ok(r.errors.some(e => e.includes('notifyRemote.events.subNew')), '被拦重启用显形');
    });

    // ---------- 持久化⑤ MCP 只读 + tmp 唯一 ----------
    await ok('持久化⑤ textindex 只读配置不写盘、损坏索引不隔离', () => {
      const ti = require(path.join(APP, 'lib/textindex'));
      const f = path.join(tmp, 'text-index.json');
      const ghost = JSON.stringify({ version: 1, docs: { '/m/a.txt': { mtime: 1, title: '猫', tokens: 1 } }, index: { '猫咪': ['/m/a.txt', '/m/ghost.txt'] } });
      fs.writeFileSync(f, ghost);
      ti.configure({ file: f, readOnly: true });
      assert.strictEqual(fs.readFileSync(f, 'utf8'), ghost, '只读自愈不得落盘');
      assert.ok(ti.search('猫咪').length === 1, '只读搜索可用且幽灵引用不返回');
      fs.writeFileSync(f, '{broken');
      ti.configure({ file: f, readOnly: true });
      assert.strictEqual(fs.readFileSync(f, 'utf8'), '{broken', '只读不得隔离损坏文件');
      assert.ok(!fs.readdirSync(tmp).some(n => n.includes('.bad-')), '无隔离残留');
      const mcpSrc = read('app/lib/mcp.js');
      assert.ok(mcpSrc.includes('readOnly: true'), 'MCP 以只读配置 textindex');
      const jfSrc = read('app/lib/jsonfile.js');
      assert.ok(jfSrc.includes("uniqTmp(file, '.tmp')"), 'atomicWrite tmp 唯一化');
      assert.ok(!jfSrc.includes("const tmp = file + '.tmp';"), '无固定 tmp 名');
    });

    // ---------- 持久化⑥ textindex 落盘重试 ----------
    await ok('持久化⑥ textindex 落盘失败自动重试成功', async () => {
      const ti = require(path.join(APP, 'lib/textindex'));
      const dir = path.join(tmp, 'ti-retry');
      const f = path.join(dir, 'text-index.json');
      ti.configure({ file: f });
      const r = ti.reindex([{ path: '/m/视频.mp4', title: '猫咪视频', nameCorpus: '猫咪视频' }]);
      assert.strictEqual(r.save.ok, false, '目录不存在时落盘失败显形');
      assert.ok(ti.savePending(), '失败标 dirty 待重试');
      fs.mkdirSync(dir, { recursive: true });
      await sleep(900);
      assert.ok(fs.existsSync(f), '退避重试后索引落盘');
      assert.ok(!ti.savePending(), '重试成功清 dirty');
    });

    // ---------- 持久化⑦ library 误判 ----------
    await ok('持久化⑦ index.html 无 meta 不误判损坏、meta 坏仍 incomplete', async () => {
      const library = require(path.join(APP, 'lib/library'));
      const out = path.join(tmp, 'lib'); 
      const page = path.join(out, 'site', 'up', 'saved-page');
      fs.mkdirSync(page, { recursive: true });
      fs.writeFileSync(path.join(page, 'index.html'), '<html></html>');
      fs.writeFileSync(path.join(page, 'a.jpg'), 'x');
      library.configure({ outDir: out, sourceGet: () => null });
      let scan = await library.scan();
      assert.strictEqual(scan.complete, true, '普通网页目录不标 incomplete');
      fs.writeFileSync(path.join(page, 'meta.json'), '{broken');
      scan = await library.scan();
      assert.strictEqual(scan.complete, false, 'meta 在但损坏仍 incomplete');
      assert.strictEqual(scan.truncatedBy, 'article');
    });

    // ---------- 持久化⑧ ASR ----------
    await ok('持久化⑧ 队列忙时有效模型不可删、txt/srt 成对一致', async () => {
      const asr = require(path.join(APP, 'lib/asr'));
      const modelsDir = path.join(tmp, 'models'); fs.mkdirSync(modelsDir, { recursive: true });
      asr.configure({ binDir: tmp, modelsDir });
      const tiny = path.join(modelsDir, 'ggml-tiny.bin');
      const fd = fs.openSync(tiny, 'w'); fs.ftruncateSync(fd, 70 * 1024 * 1024); fs.closeSync(fd);
      assert.strictEqual(asr.anyModel(), 'tiny', '未设默认时回退 tiny');
      let release;
      const gate = new Promise(r => { release = r; });
      const media = path.join(tmp, 'v.mp4'); fs.writeFileSync(media, 'x');
      const q = asr.createTranscribeQueue(async () => { await gate; return { ok: true }; });
      const enq = q.enqueue(media, 'manual');
      await sleep(30);
      const del = asr.deleteModel('tiny');
      assert.strictEqual(del.ok, false, '队列忙+有效模型拒绝删除: ' + JSON.stringify(del));
      assert.ok(fs.existsSync(tiny), '模型文件未被删');
      release();
      await enq.promise;
      await sleep(30);
      const del2 = asr.deleteModel('tiny');
      assert.strictEqual(del2.ok, true, '队列空闲可删唯一模型: ' + JSON.stringify(del2));

      // txt 缺失由 srt 派生，成对安装
      const base = path.join(tmp, 'pair', '视频'); fs.mkdirSync(path.dirname(base), { recursive: true });
      fs.writeFileSync(base + '.txt', '旧文稿');
      fs.writeFileSync(base + '.srt', '旧字幕');
      const tmpBase = path.join(tmp, 'tmp-asr-x');
      fs.writeFileSync(tmpBase + '.srt', '1\n00:00:00,000 --> 00:00:01,000\n新字幕行\n');
      const backups = asr.installTranscribeOutputs(tmpBase, base);
      assert.ok(fs.readFileSync(base + '.srt', 'utf8').includes('新字幕行'));
      assert.ok(fs.readFileSync(base + '.txt', 'utf8').includes('新字幕行'), 'txt 由 srt 派生与 srt 一致');
      assert.ok(backups.installed.srt && backups.installed.txt, '成对安装回报');
      assert.ok(backups.length >= 2, '旧件均有备份');
    });

    // ---------- 持久化⑨ notify + cbz ----------
    await ok('持久化⑨ notify 节流键含正文、表有界；CBZ 来源 URL 清洗', async () => {
      const notify = require(path.join(APP, 'lib/notify'));
      notify.resetThrottle();
      let sent = 0;
      const origFetch = global.fetch;
      global.fetch = async () => { sent++; return { ok: true, status: 200, text: async () => '{}' }; };
      try {
        const deps = {
          settings: { get: () => ({ notifyRemote: { enable: true, channel: 'webhook', webhookUrl: 'https://hook.example/x', events: {} } }) },
          secure: null, log: null,
        };
        assert.ok((await notify.pushEvent('gone', '删帖', 'A 订阅删了 1 条', deps)).ok);
        assert.ok((await notify.pushEvent('gone', '删帖', 'B 订阅删了 2 条', deps)).ok, '同标题不同正文不误吞');
        const dup = await notify.pushEvent('gone', '删帖', 'A 订阅删了 1 条', deps);
        assert.ok(dup.skipped, '同标题同正文仍节流');
        assert.strictEqual(sent, 2);
        for (let i = 0; i < notify.THROTTLE_MAX + 50; i++) {
          await notify.pushEvent('gone', 't' + i, 'body' + i, deps);
        }
        assert.ok(notify._throttleSize() <= notify.THROTTLE_MAX, '节流表有界: ' + notify._throttleSize());
      } finally { global.fetch = origFetch; notify.resetThrottle(); }
      const cbz = require(path.join(APP, 'lib/cbz'));
      const xml = cbz.buildComicInfoXml({ title: 't', web: 'https://x.example/p?xsec_token=TOK&a=1#frag' });
      assert.ok(!xml.includes('TOK') && !xml.includes('frag'), 'CBZ Web 清洗敏感参数/fragment');
      assert.ok(xml.includes('https://x.example/p?a=1'));
      const xml2 = cbz.buildComicInfoXml({ title: 't', web: 'javascript:alert(1)' });
      assert.ok(!xml2.includes('<Web>'), '非 http(s) 来源不内嵌');
    });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(`----\np3-night-back: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
