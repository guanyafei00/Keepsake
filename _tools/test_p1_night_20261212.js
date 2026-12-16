#!/usr/bin/env node
// P1 阻断测试（2026-12-12 夜审计三条）：
// ① yt-dlp 临时分片 .f137 不进产出记账（known/doneIds），无真产出判 error 可重试
// ② 公众号后台回溯按 doneIds 跳过（known 基线见过未下载照常入队），deletedDone 同口径
// ③ 上游 SHA256SUMS/tag 只许直连官方或 pin 清单锚定，镜像只供二进制，失败 fail-closed
'use strict';
const assert = require('assert');
const crypto = require('crypto');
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
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const mp = require(path.join(APP, 'lib/manifest_pin'));
const pinsFor = (name, j) => ({ releaseTag: 'v0.4.5', manifests: { [name]: mp.manifestDigest(name, j) } });

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-p1night-'));
  try {
    // ---------- ① 临时分片不记账 ----------
    const queueMod = require(path.join(APP, 'lib/queue'));
    await ok('① isTempOutputFile：.f137/.part/.ytdl 是临时名，最终名不是', () => {
      for (const p of ['/dl/标题 [id].f137.mp4', 'D:\\dl\\标题.f140.m4a', '/dl/x.f137.mp4.part',
        '/dl/x.mp4.part', '/dl/x.mp4.part-Frag3', '/dl/x.ytdl'])
        assert.strictEqual(queueMod.isTempOutputFile(p), true, p);
      for (const p of ['/dl/标题 [id].mp4', '/dl/f137.mp4', '/dl/part.mp4', '/dl/01.jpg'])
        assert.strictEqual(queueMod.isTempOutputFile(p), false, p);
    });
    await ok('① parseOutput：Destination 临时名不进 _files，Merger/最终名照常收', () => {
      const q = new queueMod.DownloadQueue(() => {});
      const it = { engine: 'yt-dlp', status: 'downloading', title: 'https://example.com/v', _files: [], progress: 0 };
      q.parseOutput(it, '[download] Destination: /dl/up/标题 [BV1].f137.mp4\n', 'out');
      q.parseOutput(it, '[download] Destination: /dl/up/标题 [BV1].f140.m4a\n', 'out');
      assert.deepStrictEqual(it._files, [], '临时分片不得进产出记账');
      assert.strictEqual(it._destPath, '/dl/up/标题 [BV1].f140.m4a', '_destPath 仍供打开文件夹');
      q.parseOutput(it, '[Merger] Merging formats into "/dl/up/标题 [BV1].mp4"\n', 'out');
      assert.deepStrictEqual(it._files, ['/dl/up/标题 [BV1].mp4'], '合并最终名进产出');
      q.parseOutput(it, '/dl/up/标题 [BV1].f137.mp4\n', 'out');
      assert.strictEqual(it.filePath, undefined, '裸临时路径行不得当 filePath 产出');
    });
    await ok('① knownIdsToMark：单条 partial 只有临时分片不记 known/doneIds，有最终文件才记', () => {
      const it = { engine: 'yt-dlp', status: 'partial', url: 'https://example.com/v' };
      assert.deepStrictEqual(queueMod.knownIdsToMark(it, ['BV1'], ['/dl/标题.f137.mp4']), [],
        '只有 .f137 时记账 = 永久漏下（审计①原样）');
      assert.deepStrictEqual(queueMod.knownIdsToMark(it, ['BV1'], ['/dl/标题.f137.mp4.part']), []);
      assert.deepStrictEqual(queueMod.knownIdsToMark({ ...it, status: 'error' }, ['BV1'], ['/dl/标题.f140.m4a']), []);
      assert.deepStrictEqual(queueMod.knownIdsToMark(it, ['BV1'], ['/dl/标题.f137.mp4', '/dl/标题.mp4']), ['BV1'],
        '最终文件在场照常记账');
      // 存量 outputFiles 里的临时名同样过滤（升级播种/启动对账）
      assert.deepStrictEqual(queueMod.reconcileKnownIds(['a/1.mp4'], ['/dl/a/1.f137.mp4']), []);
      const outs = queueMod.collectOutputs([{ id: 't1', url: 'u', status: 'partial',
        outputFiles: ['/dl/x.f137.mp4', '/dl/x.mp4'] }]);
      assert.deepStrictEqual(outs[0].files, ['/dl/x.mp4'], 'collectOutputs 过滤存量临时名');
    });
    await ok('① 失败判定只数真产出（源契约：无真产出判 error 不判 partial）', () => {
      const src = read('app/lib/queue.js');
      assert.ok(src.includes('const producedN = producedFiles(it._files).length'),
        'close 判定 producedN 须过滤临时名');
      assert.ok(!/producedN = \(Array\.isArray\(it\._files\)/.test(src), '旧全量计数已删除');
    });

    // ---------- ② 公众号回溯 doneIds 口径 ----------
    const mpadmin = require(path.join(APP, 'lib/mpadmin'));
    await ok('② planBackfillItems：known 基线见过未下载照常入队，只跳 doneIds', () => {
      const mpId = 'MP_WXS_123';
      const items = [
        { aid: '1_1', title: '基线见过未下载', link: 'https://mp.weixin.qq.com/s/Base_Tok1' },
        { aid: '1_2', title: '已处置', link: 'https://mp.weixin.qq.com/s/Done_Tok2' },
        { aid: '1_3', title: '已删未存', link: 'https://mp.weixin.qq.com/s/Del_Tok3', deleted: true },
        { aid: '1_4', title: '已删已存', link: 'https://mp.weixin.qq.com/s/Del_Tok4', deleted: true },
      ];
      const baseId = mpadmin.knownIdFor(mpId, items[0]);
      const plan = mpadmin.planBackfillItems(items, {
        mpId,
        knownIds: [baseId, mpadmin.knownIdFor(mpId, items[2])],   // 旧口径入参不得再当已处置
        doneIds: [mpadmin.knownIdFor(mpId, items[1]), mpadmin.knownIdFor(mpId, items[3])],
        queuedUrls: [],
      });
      assert.deepStrictEqual(plan.enqueue.map(x => x.item.title), ['基线见过未下载'],
        '基线篇必须补下（审计②原样：known 跳过永不补）');
      assert.strictEqual(plan.skippedDone, 1);
      assert.deepStrictEqual(plan.deletedDone, [mpadmin.knownIdFor(mpId, items[3])],
        'deletedDone 只认已处置存档，已删未存不得记删帖账本');
    });
    await ok('② main 接线传 doneIds 而非 known（源契约）', () => {
      const src = read('app/main.js') + read('app/lib/ipc_backfill.js');   // S3 B1
      assert.ok(src.includes('doneIds: real.doneIds || []'), 'mp 回溯须传 doneIds');
      assert.ok(!src.includes('knownIds: real.known'), '不得再传 known 当跳过口径');
    });

    // ---------- ③ 上游 SUMS 锚定 ----------
    const boot = require(path.join(APP, 'lib/engines_boot'));
    const au = require(path.join(APP, 'lib/autoupdate'));
    const H = 'c'.repeat(64);
    const stableYt = { entries: { 'yt-dlp.exe': { version: '2026.12.01', sha256: H,
      url: 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.01/yt-dlp.exe' } } };
    await ok('③ resolveYtDlpBoot：直连 tag+SUMS 锚定，不请求任何镜像', async () => {
      const seen = [];
      const fetchImpl = async u => {
        seen.push(String(u));
        if (String(u).endsWith('/releases/latest'))
          return { ok: false, status: 302, headers: { get: () => 'https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.08' } };
        if (String(u).endsWith('/SHA2-256SUMS'))
          return { ok: true, text: async () => H + '  yt-dlp.exe\n' + 'd'.repeat(64) + '  yt-dlp_macos\n' };
        throw new Error('unexpected ' + u);
      };
      const plan = await boot._resolveYtDlpBoot({ isWin: true, fetchImpl });
      assert.strictEqual(plan.source, 'upstream-direct');
      assert.strictEqual(plan.expectSha, H);
      assert.ok(seen.every(u => u.startsWith('https://github.com/')), '元数据只打直连: ' + seen.join(','));
    });
    await ok('③ resolveYtDlpBoot：直连不通回落 pin 清单条目；镜像 SUMS 不采信', async () => {
      const seen = [];
      const fetchImpl = async u => {
        seen.push(String(u));
        if (String(u).includes('github.io') || String(u).includes('jsdelivr'))
          return { ok: true, json: async () => stableYt };
        if (String(u).startsWith('https://github.com/')) return { ok: false, status: 502 };
        // 镜像若被请求会给出自洽伪造 SUMS——断言它根本不被请求
        return { ok: true, text: async () => 'e'.repeat(64) + '  yt-dlp.exe\n' };
      };
      const plan = await boot._resolveYtDlpBoot({ isWin: true, fetchImpl, pins: pinsFor('engine-stable.json', stableYt) });
      assert.strictEqual(plan.source, 'pinned-stable');
      assert.strictEqual(plan.version, '2026.12.01');
      assert.strictEqual(plan.expectSha, H, '期望哈希来自 pin 清单而非镜像 SUMS');
      assert.ok(!seen.some(u => /ghproxy|gh-proxy|ghfast/.test(u)), '不得请求镜像元数据: ' + seen.join(','));
    });
    await ok('③ resolveYtDlpBoot/resolveGdlBoot：直连与 pin 皆不可得 fail-closed', async () => {
      const dead = async () => ({ ok: false, status: 502 });
      await assert.rejects(boot._resolveYtDlpBoot({ isWin: true, fetchImpl: dead, pins: pinsFor('engine-stable.json', stableYt) }),
        /拒绝安装未校验二进制以防镜像投毒/);
      await assert.rejects(boot._resolveGdlBoot({ fetchImpl: dead, pins: pinsFor('engine-stable.json', stableYt) }),
        /拒绝下载以防镜像投毒/);
    });
    await ok('③ resolveGdlBoot：直连不通回落 pin 清单 gallery-dl.exe 条目', async () => {
      const stableGdl = { entries: { 'gallery-dl.exe': { version: '1.32.20', sha256: H,
        url: 'https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.20/gallery-dl.exe' } } };
      const fetchImpl = async u => (String(u).includes('github.io') || String(u).includes('jsdelivr'))
        ? { ok: true, json: async () => stableGdl }
        : { ok: false, status: 502 };
      const plan = await boot._resolveGdlBoot({ fetchImpl, pins: pinsFor('engine-stable.json', stableGdl) });
      assert.strictEqual(plan.source, 'pinned-stable');
      assert.strictEqual(plan.expectSha, H);
      assert.strictEqual(plan.sources[0].url, stableGdl.entries['gallery-dl.exe'].url);
    });
    await ok('③ updateEngine：SUMS 直连失败+pin expectSha 锚定可装；无锚 fail-closed', async () => {
      const content = Buffer.alloc(1_100_000, 'y');
      const contentSha = sha(content);
      const url = 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.08/yt-dlp.exe';
      const mkOpts = eng => ({
        downloadImpl: async (u, dest) => { fs.writeFileSync(dest, content); },
        probeImpl: async () => ({ version: '2026.12.08' }),
        getTextImpl: async () => { throw new Error('direct unreachable'); },
        sleepImpl: async () => {},
        localVersion: '2026.11.01', targetVersion: '2026.12.08',
      });
      // 有 pin 锚：二进制（可走镜像）过锚定哈希即装
      const eng1 = path.join(tmp, 'au-pin'); fs.mkdirSync(eng1);
      au.configure({ binDir: eng1 });
      const r = await au.updateEngine('yt-dlp.exe', url, null, contentSha, mkOpts(eng1));
      assert.strictEqual(r.newVersion, '2026.12.08');
      assert.strictEqual(r.hashChecked, true);
      // 无锚：SUMS 直连失败即拒装，暂存清除
      const eng2 = path.join(tmp, 'au-noanchor'); fs.mkdirSync(eng2);
      au.configure({ binDir: eng2 });
      await assert.rejects(au.updateEngine('yt-dlp.exe', url, null, '', mkOpts(eng2)),
        /无 pin 清单哈希锚定.*防镜像投毒/);
      assert.ok(!fs.existsSync(path.join(eng2, 'yt-dlp.exe.new')), '拒装须清暂存');
      assert.ok(!fs.existsSync(path.join(eng2, 'yt-dlp.exe')), '拒装不得落二进制');
    });
    await ok('③ 真机回归：gallery-dl 上游新版无清单 sha 时靠 Codeberg 官方 SHA256SUMS 锚定自动安装', async () => {
      // 2026-12-15 真机反馈「下载引擎下载完成了但不自动安装」：上游发新版、
      // stable 清单滞后 → expectSha 为空，旧实现整包下完才拒装删暂存。
      const content = Buffer.alloc(1_100_000, 'g');
      const contentSha = sha(content);
      const eng = path.join(tmp, 'au-gdl-sums'); fs.mkdirSync(eng);
      au.configure({ binDir: eng });
      let sumsUrlSeen = null;
      const r = await au.updateEngine('gallery-dl.exe',
        'https://codeberg.org/mikf/gallery-dl/releases/download/v9.9.9/gallery-dl.exe', null, '', {
          downloadImpl: async (u, dest) => { fs.writeFileSync(dest, content); },
          probeImpl: async () => ({ version: '9.9.9' }),
          getTextImpl: async u => { sumsUrlSeen = u; return contentSha + '  gallery-dl.exe\n'; },
          sleepImpl: async () => {}, localVersion: '1.0.0', targetVersion: '9.9.9',
        });
      assert.strictEqual(sumsUrlSeen,
        'https://codeberg.org/mikf/gallery-dl/releases/download/v9.9.9/SHA256SUMS', 'SUMS 直连官方同 tag');
      assert.strictEqual(r.newVersion, '9.9.9');
      assert.strictEqual(r.hashChecked, true);
      assert.ok(fs.existsSync(path.join(eng, 'gallery-dl.exe')), '下载后自动安装落盘');
      assert.strictEqual(au.sumsUrlFor('gallery-dl.exe',
        'https://github.com/guanyafei00/Keepsake/releases/download/v0.5.1/gallery-dl.exe'), null,
        '自家副本无官方 SUMS，不拼造锚');
    });
    await ok('③ 真机回归：无可信锚在下载前拒绝，不再下完才拒装', async () => {
      const content = Buffer.alloc(1_100_000, 'y');
      for (const [engine, url] of [
        ['yt-dlp.exe', 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.08/yt-dlp.exe'],
        ['gallery-dl.exe', 'https://codeberg.org/mikf/gallery-dl/releases/download/v9.9.9/gallery-dl.exe'],
      ]) {
        const eng = path.join(tmp, 'au-noanchor-' + engine); fs.mkdirSync(eng);
        au.configure({ binDir: eng });
        let downloads = 0;
        await assert.rejects(au.updateEngine(engine, url, null, '', {
          downloadImpl: async (u, dest) => { downloads++; fs.writeFileSync(dest, content); },
          probeImpl: async () => ({ version: '9.9.9' }),
          getTextImpl: async () => { throw new Error('direct unreachable'); },
          sleepImpl: async () => {}, localVersion: '1.0.0',
        }), /未开始下载/);
        assert.strictEqual(downloads, 0, engine + ' 无锚不得先下载');
        assert.ok(!fs.existsSync(path.join(eng, engine)), engine + ' 拒装不得落二进制');
      }
    });
    await ok('③ 真机回归：checkAll yt-dlp 同版继承清单 sha + boot 进度名对齐 UI 行（源契约）', () => {
      const auSrc = read('app/lib/autoupdate.js');
      assert.ok(/yUse === yRemote && stableMeta\['yt-dlp\.exe'\]/.test(auSrc), 'yt-dlp 同版继承 stable sha');
      const mainSrc = read('app/main.js');
      assert.ok(mainSrc.includes("name === 'whisper' ? 'whisper-cli.exe' : name + '.exe'"),
        'boot 进度逻辑名映射为 win 行 id');
      assert.ok((read('app/index.html') + read('app/ui.js')).includes("querySelector('.eng-tbl')) loadEngines()"),
        'boot 结束刷新已渲染引擎表');
    });
    await ok('③ 镜像只供二进制：dl 只展开 github 二进制候选，codeberg 只直连（源契约）', () => {
      const src = read('app/lib/engines_boot.js');
      // 2026-12-13 下载源选择抽到 download_source.candidates（github/codeberg 展开口径不变）
      assert.ok(src.includes('downloadSource.candidates'), 'dl 经 download_source 展开候选');
      assert.ok(!/codeberg/.test(read('app/lib/download_source.js').split('function candidates')[1] || ''), '候选展开不含 codeberg');
      assert.ok(!src.includes('fetchTextMirrored') && !read('app/lib/autoupdate.js').includes('getTextMirrored'),
        '镜像 SUMS 拉取函数已删除（防复活）');
    });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(`----\np1-night-20261212: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
