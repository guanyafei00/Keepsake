#!/usr/bin/env node
// 2026-12-15 真机「引擎更新还是不行」回归：
// ① gallery-dl 更新只有 Codeberg 直连单源（gh 镜像代理不了 codeberg），
//    直连不通即失败；首启三源兜底，更新通道对齐。
// ② yt-dlp/gallery-dl 锚只有官方 SUMS 直连，stable 清单 yt 条目
//    sha256 为空——直连被墙时下载前就被拒。随包 pin 当前稳定版
//    官方哈希兜底，镜像只供字节、过不了 pin 即拒。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const ROOT = path.join(__dirname, '..');
const au = require(path.join(ROOT, 'app/lib/autoupdate'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-updfb-'));
let pass = 0, fail = 0;
async function T(name, fn) {
  try { await fn(); pass++; console.log('PASS | ' + name); }
  catch (e) { fail++; console.log('FAIL | ' + name + ' - ' + (e && e.stack || e)); }
}
(async () => {
  await T('gallery-dl 更新多源：Codeberg官方→GitHub副本→Keepsake副本，全过allowlist', () => {
    const urls = au._engineSourceUrls('gallery-dl.exe',
      'https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.22/gallery-dl.exe');
    assert.strictEqual(urls.length, 3);
    assert.ok(urls[0].startsWith('https://codeberg.org/'));
    assert.strictEqual(urls[1], 'https://github.com/mikf/gallery-dl/releases/download/v1.32.22/gallery-dl.exe');
    assert.ok(/guanyafei00\/Keepsake\/releases\/(download\/v[\d.]+\/|latest\/download\/)gallery-dl\.exe$/.test(urls[2]));
    urls.forEach(u => assert.ok(au.validateEngineUrl('gallery-dl.exe', u, 'stable'), u));
    // 非 codeberg 形态不乱展开
    assert.deepStrictEqual(au._engineSourceUrls('yt-dlp.exe',
      'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp.exe'),
      ['https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp.exe']);
  });
  await T('随包 pin 锚：当前稳定版命中、未知版本不冒充', () => {
    assert.strictEqual(
      au._pinnedEngineSha('yt-dlp.exe', 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp.exe'),
      'ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5');
    assert.strictEqual(
      au._pinnedEngineSha('gallery-dl.exe', 'https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.22/gallery-dl.exe'),
      '93b935caee40296ce1d0a0498bd8cd711d9da77502e7c213bef2db6e1a9655b7');
    assert.strictEqual(
      au._pinnedEngineSha('yt-dlp.exe', 'https://github.com/yt-dlp/yt-dlp/releases/download/2099.01.01/yt-dlp.exe'), null);
  });
  await T('SUMS 直连失败+无清单哈希：凭 pin 锚进入多源下载（旧实现下载前拒）', async () => {
    au.configure({ binDir: tmp, fallbackBinDir: null });
    let seen = null;
    await assert.rejects(
      au.updateEngine('gallery-dl.exe',
        'https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.22/gallery-dl.exe',
        null, '', {
          channel: 'stable', targetVersion: 'v1.32.22', localVersion: '1.32.20',
          getTextImpl: async () => { throw new Error('connect timeout'); },
          downloadImpl: async (urls, dest, onProgress, opts) => {
            seen = { urls, expectSha: opts.expectSha };
            throw new Error('sentinel-stop-after-anchor');
          },
          probeImpl: async () => ({ version: '1.32.20' }),
        }),
      /sentinel-stop-after-anchor/);
    assert.ok(seen, '已进入下载（锚已解析）');
    assert.strictEqual(seen.expectSha,
      '93b935caee40296ce1d0a0498bd8cd711d9da77502e7c213bef2db6e1a9655b7');
    assert.ok(Array.isArray(seen.urls) && seen.urls.length === 3, '多源列表传入下载层');
  });
  await T('download 多源数组：首源403自动换次源，expectSha闸不变', async () => {
    const payload = Buffer.alloc(4096, 'g');
    const sha = crypto.createHash('sha256').update(payload).digest('hex');
    const fakeReq = () => { const r = new EventEmitter(); r.destroy = () => {}; r.setTimeout = () => {}; return r; };
    const transport = (u, opts, cb) => {
      const bad = String(u).includes('codeberg.org');
      const res = Readable.from(bad ? [] : [payload]);
      res.statusCode = bad ? 403 : 200;
      res.headers = bad ? {} : { 'content-length': String(payload.length) };
      process.nextTick(() => cb(res));
      return fakeReq();
    };
    const dest = path.join(tmp, 'gdl.bin');
    await au.downloadPublic([
      'https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.22/gallery-dl.exe',
      'https://github.com/mikf/gallery-dl/releases/download/v1.32.22/gallery-dl.exe',
    ], dest, null, { transport, expectSha: sha });
    assert.strictEqual(fs.statSync(dest).size, payload.length);
  });
  await T('gallery-dl 旧 GitHub 链接防回归：文档只指 Codeberg，三源口径不变', () => {
    for (const f of ['README.md', 'THIRD-PARTY-NOTICES.md', 'docs/BINARIES.md']) {
      const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.ok(!s.includes('github.com/mikf/gallery-dl'), f + ' 残留 gallery-dl GitHub 旧链接');
      assert.ok(s.includes('codeberg.org/mikf/gallery-dl'), f + ' 应指 Codeberg 官方仓');
    }
    const boot = fs.readFileSync(path.join(ROOT, 'app/lib/engines_boot.js'), 'utf8');
    for (const label of ['Codeberg官方', 'KeepsakeRelease副本', 'GitHub副本'])
      assert.ok(boot.includes(label), '首启三源缺 ' + label);
    assert.ok(!boot.includes('GitHub官方'), 'GitHub 旧仓不得再称官方源');
  });
  console.log(`----\n${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
