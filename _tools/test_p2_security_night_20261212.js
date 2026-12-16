#!/usr/bin/env node
// P2 安全组阻断测试（2026-12-12 夜审计八条）：
// ① ai:run 路径正则跨段吞噬越界读 ② 迁移包原型污染 ③ wx_fmt 落可执行扩展名
// ④ 存档 HTML 清洗（内网自动请求/外部协议/style 远程 url/根元素属性）
// ⑤ sign_engine_manifest canonical 与客户端一致 ⑥ dispatch 默认覆盖已发布资产
// ⑦ check_release 真验签+双架构不假红 ⑧ CI pin 链回归断言
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const ROOT = path.join(__dirname, '..');
const read = p => require('./hermetic').readSrc(p);
let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-p2sec-night-'));

(async () => {
  try {
    // ---------- ① ai:run 跨段吞噬 ----------
    const mh = require('../app/lib/main_helpers');
    await ok('① stripFileExt 只剥最后一段，跨段构造不再吞成界内 base', () => {
      assert.strictEqual(mh.stripFileExt('/out/a.txt/../../secret'), '/out/a.txt/../../secret');
      assert.strictEqual(mh.stripFileExt('/out/up/标题.mp4'), '/out/up/标题');
      assert.strictEqual(mh.stripFileExt('C:\\dl\\a.b\\c.txt'), 'C:\\dl\\a.b\\c');
      assert.strictEqual(mh.stripFileExt('/out/dir.with.dots/article'), '/out/dir.with.dots/article');
      // 旧正则实证分叉：base 界内、真实路径界外
      const p = '/out/a.txt/../../secret';
      assert.strictEqual(path.resolve(p.replace(/\.[^.]+$/, '')), path.resolve('/out'),
        '旧正则吞噬后 base 解析落在界内（回归锚点），真实读取却在界外');
      assert.strictEqual(mh.stripFileExt(p), p);
      assert.strictEqual(mh.insideDir(p, '/out'), null, 'p 本身验界即拒');
    });
    await ok('① ai:run 先验 p 本身+文本源+输出文件三处界（源契约）', () => {
      const main = read('app/main.js') + read('app/lib/ipc_ai.js');   // S3 B6：ai:run 已迁模块
      assert.ok(!main.includes("replace(/\\.[^.]+$/, '')"), '跨段吞噬旧正则已删除');
      const seg = main.slice(main.indexOf("ipcMain.handle('ai:run'"));
      assert.ok(seg.includes('const resolved = insideOutDir(p)'), 'p 本身先验界');
      assert.ok(seg.includes('insideOutDir(src0)'), '文本源验界');
      assert.ok(seg.includes("insideOutDir(base + '.ai.md')"), '输出文件验界');
      assert.ok(main.includes('insideOutDir(src0)'), 'lib:summarize 文本源同样验界');
    });

    // ---------- ② 原型污染 ----------
    await ok('② 迁移包 __proto__/constructor 不污染 Object.prototype，正常条目照常恢复', () => {
      const source = require('../app/lib/source');
      const d = path.join(tmp, 'src'); fs.mkdirSync(d, { recursive: true });
      source.configure({ file: path.join(d, 'i.json'), manifestFile: path.join(d, 'm.json'), outDir: d, debounceMs: 0 });
      const evil = JSON.parse('{"__proto__":{"url":"https://e.com/a","files":[],"polluted":"yes"},'
        + '"constructor":{"url":"https://e.com/b","files":[]},'
        + '"https://e.com/ok":{"url":"https://e.com/ok","archiveId":"https://e.com/ok","files":[{"rp":"a/1.mp4"}]}}');
      assert.strictEqual(source.restoreManifests(evil), 1, '只恢复正常条目');
      assert.strictEqual({}.polluted, undefined);
      assert.strictEqual(Object.prototype.files, undefined);
      assert.strictEqual(Object.prototype.capturedAt, undefined);
      assert.ok(source.archiveGet('https://e.com/ok'), '正常清单可读');
      assert.strictEqual(source.restoreAll(JSON.parse('{"__proto__":{"url":"https://e.com"},"constructor":{"url":"https://e.com"}}')), 0);
      assert.strictEqual(source.recordArchive([], { url: 'https://e.com/x', contentId: '__proto__' }), null);
      assert.strictEqual(source.recordArchive([], { url: 'https://e.com/y', archiveId: 'constructor' }), null);
      assert.strictEqual({}.polluted, undefined);
      source.flush();
    });

    // ---------- ③ wx_fmt 白名单 ----------
    const article = require('../app/lib/article');
    const H = article._netHelpers;
    await ok('③ imgExt：wx_fmt=exe/bat/html/svg 不落危险扩展名，白名单照常', () => {
      for (const bad of ['exe', 'bat', 'html', 'svg', 'sh', 'msi'])
        assert.strictEqual(H.imgExt(`https://mmbiz.qpic.cn/x?wx_fmt=${bad}`, 'image/jpeg'), 'jpg', bad);
      assert.strictEqual(H.imgExt('https://mmbiz.qpic.cn/x?wx_fmt=png', ''), 'png');
      assert.strictEqual(H.imgExt('https://mmbiz.qpic.cn/x?wx_fmt=jpeg', ''), 'jpg');
      assert.strictEqual(H.imgExt('https://mmbiz.qpic.cn/x?wx_fmt=exe', 'image/png'), 'png', '退 Content-Type');
      assert.strictEqual(H.imgExt('https://e.com/a.webp?wx_fmt=bat', ''), 'webp', '退 URL 扩展名');
    });
    await ok('③ downloadImage：svg/非光栅 Content-Type 不落盘', async () => {
      const dir = path.join(tmp, 'art'); fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
      const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];
      const fakeGet = (ct) => (url, opts, cb) => {
        const req = new EventEmitter(); req.destroy = () => {}; req.setTimeout = () => {};
        process.nextTick(() => {
          const res = new EventEmitter();
          res.statusCode = 200; res.headers = { 'content-type': ct }; res.resume = () => {};
          cb(res);
          setTimeout(() => { res.emit('data', Buffer.from('<svg onload=alert(1)>')); res.emit('end'); });
        });
        return req;
      };
      const r = await H.downloadImage('https://img.example.com/x?wx_fmt=exe', dir, 0,
        { lookupImpl: pubLookup, getImpl: fakeGet('image/svg+xml') });
      assert.strictEqual(r, null);
      assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'assets')), [], '存档目录无落盘文件');
    });

    // ---------- ④ 存档 HTML 清洗 ----------
    await ok('④ 回退 URL 只许 https 公网字面主机（内网/http/localhost 置空）', () => {
      for (const bad of ['http://img.example.com/x.jpg', 'https://127.0.0.1/x.jpg',
        'https://169.254.169.254/latest/meta-data/', 'https://192.168.1.1/x.jpg',
        'https://[::1]/x.jpg', 'https://[::ffff:10.0.0.1]/x.jpg', 'https://localhost/x.jpg',
        'https://nas.local/x.jpg', 'file:///etc/passwd', 'data:image/png;base64,xx'])
        assert.strictEqual(H.isSafeRemoteImgUrl(bad), false, bad);
      assert.strictEqual(H.isSafeRemoteImgUrl('https://img.example.com/x.jpg'), true);
      assert.strictEqual(H.isSafeRemoteImgUrl('https://8.8.8.8/x.jpg'), true);
    });
    await ok('④ 页内清洗：根元素+协议白名单+style 全 url 校验（生成脚本契约）', () => {
      const js = article._pageScripts.buildExtractJs(null, 'https://example.com/a');
      new Function(js);   // 生成脚本语法可解析
      assert.ok(js.includes('[scope].concat'), '根元素自身进清洗名单');
      assert.ok(js.includes('safeAutoSrc') && js.includes('safeHref'), '协议白名单函数在场');
      assert.ok(js.includes("u.protocol === 'https:'"), 'src 类只许 https');
      assert.ok(js.includes("'mailto:'") && js.includes("'tel:'"), 'href 白名单含 mailto/tel');
      assert.ok(js.includes('urls.some('), 'style 每个 url() 都校验（非有一个占位符就放行）');
      assert.ok(js.includes('image-set'), 'image-set 取图函数剥除');
      assert.ok(js.includes("'data-src'"), 'data-src 懒加载属性剥除');
      assert.ok(!js.includes("!url\\(\\s*\"?__KS_IMG_"), '旧单占位符放行逻辑已删除');
      const html = article._pageHtml('t', 'a', '', 'https://example.com/a', '<p>x</p>');
      assert.ok(html.includes("img-src 'self' data: https:;"), 'CSP img-src 无 http:');
      assert.ok(!html.includes('https: http:'), 'CSP 不放行 http 自动请求');
    });

    // ---------- ⑤ 签名 canonical ----------
    await ok('⑤ sign 工具签出的含 exeSha256 清单客户端验签通过（带 sig 不回退 pin 也过）', () => {
      const { buildSignedManifest } = require('./sign_engine_manifest');
      const us = require('../app/lib/update_sign');
      const mp = require('../app/lib/manifest_pin');
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const pub = publicKey.export({ type: 'spki', format: 'pem' });
      const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });
      const j = { version: '2026-12-13', entries: {
        ffmpeg: { version: '6.1', url: 'https://example.com/f.zip', sha256: 'a'.repeat(64), asset: 'f.zip', exeSha256: 'B'.repeat(64) },
        'yt-dlp': { version: '2026.01', url: 'https://example.com/y.exe', sha256: 'c'.repeat(64), asset: 'y.exe' },
      } };
      const m = buildSignedManifest(j, priv, { days: 365 });
      assert.strictEqual(us.verifyEngineManifest(m, { publicKey: pub }).ok, true);
      assert.strictEqual(mp.verifyManifest('engine-stable.json', m, { publicKey: pub }).ok, true);
      const tampered = JSON.parse(JSON.stringify(m));
      tampered.entries.ffmpeg.exeSha256 = 'd'.repeat(64);
      assert.strictEqual(us.verifyEngineManifest(tampered, { publicKey: pub }).ok, false, 'exeSha256 入签防篡改');
      assert.throws(() => buildSignedManifest(j, priv, { days: 9999 }), /days/);
      assert.ok(read('_tools/sign_engine_manifest.js').includes("require('../app/lib/update_sign')"),
        'canonical 单一来源（复用客户端）');
    });

    // ---------- ⑥ dispatch 覆盖守卫 ----------
    await ok('⑥ gallery-dl-mac 默认不覆盖已发布资产，须 overwrite_published 显式确认', () => {
      const gal = read('.github/workflows/gallery-dl-mac-assets.yml');
      assert.ok(/overwrite_published:[\s\S]{0,200}default: false/.test(gal), '输入默认 false');
      assert.ok(gal.includes('OVERWRITE_PUBLISHED: ${{ inputs.overwrite_published }}'));
      assert.ok(gal.includes('默认拒绝覆盖'), '守卫拒绝文案在场');
      const guardIdx = gal.indexOf('默认拒绝覆盖');
      const swapIdx = gal.indexOf('swap_assets gallery-dl-macos-x64');
      assert.ok(guardIdx !== -1 && swapIdx !== -1 && guardIdx < swapIdx, '守卫在资产交换之前');
    });

    // ---------- ⑦ check_release ----------
    await ok('⑦ check_release 真验签（伪签名假绿已堵）+ 双架构清单不假红', () => {
      const now = Date.now();
      const mk = (man) => {
        const f = path.join(tmp, 'man-' + Math.random().toString(36).slice(2) + '.json');
        fs.writeFileSync(f, JSON.stringify(man)); return f;
      };
      const run = (f) => spawnSync(process.execPath,
        [path.join(ROOT, '_tools/check_release.js'), '--update-manifest', f], { encoding: 'utf8' });
      const pkg = JSON.parse(read('app/package.json'));
      const single = { version: pkg.version, url: `https://example.com/Keepsake-${pkg.version}.exe`,
        sha256: 'a'.repeat(64), issuedAt: now, expiresAt: now + 86400000, sig: 'AAAA' };
      const r1 = run(mk(single));
      assert.strictEqual(r1.status, 1, '伪签名必须红');
      assert.ok((r1.stderr + r1.stdout).includes('验签失败'), r1.stderr);
      const dual = { version: pkg.version, issuedAt: now, expiresAt: now + 86400000, sig: 'AAAA',
        builds: { x64: { url: `https://example.com/Keepsake-${pkg.version}-x64.dmg`, sha256: 'a'.repeat(64) },
          arm64: { url: `https://example.com/Keepsake-${pkg.version}-arm64.dmg`, sha256: 'b'.repeat(64) } } };
      const r2 = run(mk(dual));
      const out2 = r2.stderr + r2.stdout;
      assert.strictEqual(r2.status, 1, '伪签名仍红');
      assert.ok(out2.includes('验签失败'), out2);
      assert.ok(!/url 非 https|sha256 不是|缺 url/.test(out2), '双架构形态不得假红: ' + out2);
    });

    // ---------- ⑧ pin 链断言 ----------
    await ok('⑧ asar 断言含 pin 文件，缺 pin 的 asar 被抓', () => {
      assert.ok(read('_tools/check_asar.js').includes("'lib/engine_manifest_pins.json'"));
      // 合成缺 pin 的 asar（其余关键文件齐全）应红且点名 pin
      const libJs = fs.readdirSync(path.join(ROOT, 'app/lib')).filter(f => f.endsWith('.js'));
      const entries = ['package.json', 'main.js', 'preload.js', 'index.html', 'mcp-entry.js',
        'fonts/Geist-Variable.woff2', 'node_modules/@mozilla/readability/package.json',
        'node_modules/@mozilla/readability/Readability.js', ...libJs.map(f => 'lib/' + f)];
      const tree = { files: {} }; let offset = 0; const blobs = [];
      for (const e of entries) {
        const parts = e.split('/'); let node = tree;
        for (const p of parts.slice(0, -1)) { node.files[p] = node.files[p] || { files: {} }; node = node.files[p]; }
        const data = Buffer.from('x');
        node.files[parts[parts.length - 1]] = { size: 1, offset: String(offset) };
        offset += 1; blobs.push(data);
      }
      const json = Buffer.from(JSON.stringify(tree), 'utf8');
      const pickle = Buffer.alloc(8 + json.length + ((4 - (json.length % 4)) % 4));
      pickle.writeUInt32LE(4 + json.length, 0); pickle.writeUInt32LE(json.length, 4); json.copy(pickle, 8);
      const head = Buffer.alloc(8); head.writeUInt32LE(4, 0); head.writeUInt32LE(pickle.length, 4);
      const asar = path.join(tmp, 'nopin.asar');
      fs.writeFileSync(asar, Buffer.concat([head, pickle, ...blobs]));
      const r = spawnSync(process.execPath, [path.join(ROOT, '_tools/check_asar.js'), asar], { encoding: 'utf8' });
      assert.strictEqual(r.status, 1);
      assert.ok((r.stderr + r.stdout).includes('engine_manifest_pins.json'), r.stderr);
    });
    await ok('⑧ check_workflows：删 gen 步骤或删覆盖守卫必红（负向）', () => {
      const copyRoot = path.join(tmp, 'wfcopy');
      fs.mkdirSync(path.join(copyRoot, '.github/workflows'), { recursive: true });
      fs.mkdirSync(path.join(copyRoot, '.github/requirements'), { recursive: true });
      fs.mkdirSync(path.join(copyRoot, '_tools'), { recursive: true });
      for (const f of fs.readdirSync(path.join(ROOT, '.github/workflows')))
        fs.copyFileSync(path.join(ROOT, '.github/workflows', f), path.join(copyRoot, '.github/workflows', f));
      fs.copyFileSync(path.join(ROOT, '.github/requirements/pyinstaller-macos.txt'),
        path.join(copyRoot, '.github/requirements/pyinstaller-macos.txt'));
      fs.copyFileSync(path.join(ROOT, '_tools/check_workflows.js'), path.join(copyRoot, '_tools/check_workflows.js'));
      const runCopy = () => spawnSync(process.execPath,
        [path.join(copyRoot, '_tools/check_workflows.js')], { encoding: 'utf8' });
      assert.strictEqual(runCopy().status, 0, '完整副本应绿');
      const relPath = path.join(copyRoot, '.github/workflows/release.yml');
      const relOrig = fs.readFileSync(relPath, 'utf8');
      fs.writeFileSync(relPath, relOrig.replace(/gen_manifest_pins\.js/g, 'gen_removed.js'));
      const rGen = runCopy();
      assert.strictEqual(rGen.status, 1, '删 gen 步骤必须红');
      assert.ok((rGen.stderr + rGen.stdout).includes('gen_manifest_pins'), rGen.stderr);
      fs.writeFileSync(relPath, relOrig);
      const galPath = path.join(copyRoot, '.github/workflows/gallery-dl-mac-assets.yml');
      fs.writeFileSync(galPath, fs.readFileSync(galPath, 'utf8').replace(/overwrite_published/g, 'overwrite_removed'));
      const rGal = runCopy();
      assert.strictEqual(rGal.status, 1, '删覆盖守卫必须红');
      assert.ok((rGal.stderr + rGal.stdout).includes('overwrite_published'), rGal.stderr);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\nP2 安全组夜审计: ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
