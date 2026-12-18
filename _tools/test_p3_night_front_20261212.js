#!/usr/bin/env node
// P3 阻断测试（2026-12-12 夜审计 P3 前半 14 条）：
// 订阅/队列：① partial 未产出不一律记失败尝试 ② 已忽略条目记 known 不每轮 fresh
//            ③ direct 取消后重试旧流隔离不搬走新 .part
// 安全：① rp 穿越 verifyArchive 不成任意路径 oracle ② 子框架拒内网主机
//       ③ 浮条独立变换属性几何校验 ④ serviceworkers 拼写 ⑤ B站仅 uid 变不判成功
//       ⑥ netguard DNS 超时 ⑦ 截获媒体 query 切条作废
// 引擎/CI：① 签名引擎清单有效期上限 ② boot 安装备份回滚
//          ③ fetchCandidate 响应体上限 ④ updateManifestEngine 回滚失败不谎报
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { EventEmitter } = require('events');
const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const big = byte => Buffer.alloc(300 * 1024, byte);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-p3front-'));
  try {
    const queueMod = require(path.join(APP, 'lib/queue'));
    queueMod.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), outDir: tmp, userDataDir: tmp, minFreeMB: 0 });

    // ---------- 订阅/队列① partial 记账 ----------
    await ok('队列① partial 多条未产出不记失败、唯一未产出记、error 全记', () => {
      const ids = ['a.jpg', 'b.jpg', 'c.jpg'];
      const partial = { status: 'partial', engine: 'gallery-dl', _range: '1-3', _producedIds: ['a.jpg'] };
      assert.deepStrictEqual(queueMod.failedIdsToRecord(partial, ids, ['/out/a.jpg']), [],
        'partial 剩 2 条未产出（可能没轮到）不得记失败尝试');
      const partial1 = { status: 'partial', engine: 'gallery-dl', _range: '1-3', _producedIds: ['a.jpg', 'b.jpg'] };
      assert.deepStrictEqual(queueMod.failedIdsToRecord(partial1, ids, ['/out/a.jpg', '/out/b.jpg']), ['c.jpg'],
        'partial 唯一未产出=唯一嫌疑，记失败');
      const err = { status: 'error', engine: 'gallery-dl', _range: '1-3', _producedIds: ['a.jpg'] };
      assert.deepStrictEqual(queueMod.failedIdsToRecord(err, ids, ['/out/a.jpg']), ['b.jpg', 'c.jpg'],
        'error 未记账者全记（退避不失效）');
      assert.deepStrictEqual(queueMod.failedIdsToRecord({ status: 'done' }, ids, []), []);
      assert.ok(read('app/main.js').includes('failedIdsToRecord(it, ids, outFiles)'), 'main onTerminal 接线');
    });

    // ---------- 订阅/队列② 已忽略记 known ----------
    await ok('队列② 撞忽略名单新建/复用都触发 onIgnore 记 known', () => {
      const q = new queueMod.DownloadQueue(() => {});
      const seen = [];
      q.onIgnore = it => seen.push({ sub: it._subId, ids: it._knownIds, extra: it._knownExtra });
      const t = q.add('https://example.com/post/1', { engine: 'unknown' });
      q.ignore(t.id);
      seen.length = 0;
      const again = q.add('https://example.com/post/1', { engine: 'yt-dlp', _subId: 's1', _knownIds: ['id1'] });
      assert.strictEqual(again.status, 'ignored');
      assert.deepStrictEqual(seen, [{ sub: 's1', ids: ['id1'], extra: null }], '新建 ignored 须记 known');
      const dup = q.add('https://example.com/post/1', { engine: 'yt-dlp', _subId: 's2', _knownIds: ['id2'],
        _knownExtra: [{ subId: 's3', ids: ['id3'] }] });
      assert.strictEqual(dup.duplicate, true);
      assert.strictEqual(seen.length, 2, '复用 ignored 同样记本轮订阅 known');
      assert.strictEqual(seen[1].sub, 's2');
      assert.deepStrictEqual(seen[1].extra, [{ subId: 's3', ids: ['id3'] }]);
    });

    // ---------- 订阅/队列③ direct 独立 .part ----------
    await ok('队列③ 取消后重试：旧流隔离不搬走新 .part，新文件完好落位', async () => {
      const netguard = require(path.join(APP, 'lib/netguard'));
      const orig = netguard.guardedMediaGet;
      const streams = [];
      netguard.guardedMediaGet = async (u, opts, cb) => {
        const res = streams.shift();
        const req = new EventEmitter();
        req.destroy = () => {};
        req.setTimeout = () => {};
        cb(res);
        return req;
      };
      try {
        const q = new queueMod.DownloadQueue(() => {});
        const dest = path.join(tmp, 'direct-race.mp4');
        const it = { id: 't-race', url: 'https://cdn.example.com/v.mp4', status: 'downloading', _runSeq: 1, _files: [], progress: 0 };
        const mkRes = (total) => {
          const r = new Readable({ read() {} });
          r.statusCode = 200;
          r.headers = { 'content-length': String(total) };
          return r;
        };
        const res1 = mkRes(10);
        streams.push(res1);
        let oldErr = null;
        q._downloadDirectStream('https://cdn.example.com/v.mp4', dest, {}, it, 1,
          { onOk: () => {}, onErr: m => { oldErr = m; } });
        await sleep(30);
        res1.push(Buffer.from('OLD'));
        await sleep(30);
        // 取消 + 立即重试（新 run seq=2，同一 dest）
        it.status = 'downloading'; it._runSeq = 2;
        const res2 = mkRes(5);
        streams.push(res2);
        let newOk = false;
        q._downloadDirectStream('https://cdn.example.com/v.mp4', dest, {}, it, 2,
          { onOk: () => { newOk = true; }, onErr: m => { throw new Error('新流不应失败: ' + m); } });
        await sleep(30);
        res2.push(Buffer.from('NEW!!'));
        res2.push(null);
        await sleep(80);
        assert.strictEqual(newOk, true, '新流应成功落位');
        assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'NEW!!');
        // 旧流迟到报错 → 隔离自己的半截文件，不得动新文件
        res1.emit('error', new Error('socket hang up'));
        await sleep(80);
        assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'NEW!!', '旧流隔离不得搬走/覆盖新文件');
        const incomplete = fs.readdirSync(tmp).filter(f => f.startsWith('direct-race.mp4.incomplete-'));
        // 断点续传（2026-12-18）：隔离残件+记账 sidecar 成对显形
        assert.strictEqual(incomplete.length, 2, '旧半截文件应被隔离显形（残件+记账）: ' + incomplete.join(','));
        const incFile = incomplete.find(f => !f.endsWith('.meta'));
        assert.ok(incFile && fs.existsSync(path.join(tmp, incFile + '.meta')), '记账随行');
        assert.strictEqual(fs.readFileSync(path.join(tmp, incFile), 'utf8'), 'OLD');
        assert.ok(queueMod.isTempOutputFile(dest + '.part-2-abc123'), '独立 .part 名属临时名不记账');
      } finally { netguard.guardedMediaGet = orig; }
    });

    // ---------- 安全① rp 穿越 ----------
    await ok('安全① 导入 rp 穿越/绝对/UNC 剔除，verify 不 stat 外部、symlink 出界拒', () => {
      const source = require(path.join(APP, 'lib/source'));
      const out = path.join(tmp, 'archive-out');
      fs.mkdirSync(out, { recursive: true });
      const secret = path.join(tmp, 'secret.txt');
      fs.writeFileSync(secret, 'top-secret');
      source.configure({ file: path.join(tmp, 'idx.json'), manifestFile: path.join(tmp, 'mf.json'), outDir: out, debounceMs: 0 });
      for (const bad of ['../secret.txt', 'a/../../secret.txt', '/etc/passwd', '\\\\server\\share\\x', 'C:secret.txt', 'C:\\secret.txt', '\\secret.txt', 'a\0b']) {
        assert.strictEqual(source.isSafeRp(bad), false, '不安全 rp 须拒: ' + JSON.stringify(bad));
      }
      assert.strictEqual(source.isSafeRp('sub/a.jpg'), true);
      assert.strictEqual(source.isSafeRp('sub\\a.jpg'), true, 'win 分隔符相对路径放行');
      const n = source.restoreManifests({
        evil: { url: 'https://example.com/evil', files: [
          { rp: '../secret.txt', size: 1, verifiedAt: 1 },
          { rp: secret, size: 1, verifiedAt: 1 },
          { rp: 'ok.jpg', size: 1, verifiedAt: 1 },
        ] },
      });
      assert.strictEqual(n, 1);
      const m = source.archiveGet('evil');
      assert.deepStrictEqual(m.files.map(f => f.rp), ['ok.jpg'], '穿越/绝对 rp 导入即剔');
      // symlink 出界：rp 合法但指向外部 secret，verify 不得 stat/读它
      fs.writeFileSync(path.join(out, 'ok.jpg'), 'x');
      try { fs.symlinkSync(secret, path.join(out, 'link.txt')); } catch (e) { /* 无 symlink 权限平台跳过此段 */ }
      if (fs.existsSync(path.join(out, 'link.txt'))) {
        source.restoreManifests({ evil2: { url: 'https://example.com/evil2', files: [{ rp: 'link.txt', size: null, verifiedAt: null }] } });
        const v = source.verifyArchive('evil2', { sha256: true });
        assert.strictEqual(v.actualFiles, 0, 'symlink 出界不得算实际文件');
        assert.strictEqual(v.files[0].missing, true);
        assert.ok(!v.files[0].sha256, '不得算出外部文件哈希（oracle）');
      }
      const v2 = source.verifyArchive('evil', { sha256: true });
      assert.strictEqual(v2.actualFiles, 1, 'OUTDIR 内正常文件照常核验');
      // OUTDIR 外产出不入清单
      const rec = source.recordArchive([secret], { url: 'https://example.com/outside' });
      assert.strictEqual(rec.files.length, 0, 'OUTDIR 外文件不以绝对 rp 入清单');
    });

    // ---------- 安全② 子框架内网 ----------
    await ok('安全② 子框架 https 内网/localhost/userinfo 拒，公网 https 放行', () => {
      const guard = require(path.join(APP, 'lib/session_guard'));
      const embed = require(path.join(APP, 'lib/embed_browser'));
      for (const u of ['https://192.168.1.1/admin', 'https://10.0.0.5/', 'https://127.0.0.1:8443/',
        'https://[::1]/', 'https://localhost/login', 'https://nas.local/', 'https://user:pass@example.com/',
        'http://example.com/', 'file:///etc/passwd', 'data:text/html,x']) {
        assert.strictEqual(guard.isAllowedSubframeUrl(u), false, '子框架须拒: ' + u);
        assert.strictEqual(embed.isAllowedFrameUrl('xhs', u, false), false, '受控窗子框架须拒: ' + u);
      }
      assert.strictEqual(guard.isAllowedSubframeUrl('https://captcha.example.com/verify'), true);
      assert.strictEqual(guard.isAllowedSubframeUrl('about:blank'), true);
      assert.strictEqual(embed.isAllowedFrameUrl('xhs', 'https://www.xiaohongshu.com/explore/1', true), true);
    });

    // ---------- 安全③ 独立变换属性 ----------
    await ok('安全③ translate/rotate/scale 任一非 none 几何校验拒，preload 钉死', () => {
      const embed = require(path.join(APP, 'lib/embed_browser'));
      const base = { btnRect: { width: 120, height: 32 }, hostRect: { width: 300, height: 48 },
        btnOffsetWidth: 120, btnOffsetHeight: 32, innerWidth: 800,
        ancestorStyles: [{ opacity: '1', visibility: 'visible', display: 'block', transform: 'none',
          translate: 'none', rotate: 'none', scale: 'none' }] };
      assert.strictEqual(embed.isSaneBarGeometry(base), true);
      for (const k of ['translate', 'rotate', 'scale']) {
        const bad = JSON.parse(JSON.stringify(base));
        bad.ancestorStyles[0][k] = k === 'translate' ? '100px 50px' : k === 'rotate' ? '45deg' : '2';
        assert.strictEqual(embed.isSaneBarGeometry(bad), false, k + ' 移位须拒');
      }
      const pre = read('app/lib/embed_preload.js');
      assert.ok(pre.includes('cs.translate') && pre.includes('cs.rotate') && pre.includes('cs.scale'), 'preload 几何校验含独立变换');
      assert.ok(pre.includes('translate:none;rotate:none;scale:none'), 'HOST_STYLE 钉死独立变换');
    });

    // ---------- 安全④ serviceworkers ----------
    await ok('安全④ 清理会话用合法值 serviceworkers，无拼错残留', () => {
      for (const f of ['app/lib/embed_browser.js', 'app/lib/login.js', 'app/lib/mpadmin.js', 'app/lib/weread.js']) {
        const s = read(f);
        assert.ok(!s.includes("'service_workers'"), f + ' 不得再拼错');
        assert.ok(s.includes("'serviceworkers'"), f + ' 须清 serviceworkers');
      }
    });

    // ---------- 安全⑤ B站登录判定 ----------
    await ok('安全⑤ 仅 DedeUserID 变不判成功，SESSDATA 变或 uid+jct 同变才判', () => {
      const login = require(path.join(APP, 'lib/login'));
      const snap = login.sessSnapshot([
        { name: 'SESSDATA', value: 'old' }, { name: 'DedeUserID', value: '1' }, { name: 'bili_jct', value: 'j1' }]);
      assert.strictEqual(login.sessChanged(snap, [
        { name: 'SESSDATA', value: 'old' }, { name: 'DedeUserID', value: '2' }, { name: 'bili_jct', value: 'j1' }]), false,
        '仅 uid 变（旧 SESSDATA）不得导出报成功');
      assert.strictEqual(login.sessChanged(snap, [
        { name: 'SESSDATA', value: 'new' }, { name: 'DedeUserID', value: '1' }, { name: 'bili_jct', value: 'j1' }]), true);
      assert.strictEqual(login.sessChanged(snap, [
        { name: 'SESSDATA', value: 'old' }, { name: 'DedeUserID', value: '2' }, { name: 'bili_jct', value: 'j2' }]), true,
        'uid+jct 同变=真登录');
      assert.strictEqual(login.sessChanged(snap, [
        { name: 'DedeUserID', value: '2' }, { name: 'bili_jct', value: 'j2' }]), false, '无 SESSDATA 不判');
    });

    // ---------- 安全⑥ DNS 超时 ----------
    await ok('安全⑥ DNS 解析挂死按时拒绝（DNS_TIMEOUT），正常解析不受影响', async () => {
      const netguard = require(path.join(APP, 'lib/netguard'));
      const t0 = Date.now();
      await assert.rejects(
        netguard.resolvePublicHost('slow.example.com', () => new Promise(() => {}), { timeoutMs: 40 }),
        e => e.code === 'DNS_TIMEOUT' && /超时/.test(e.message));
      assert.ok(Date.now() - t0 < 2000, '不得无限等待 DNS');
      const addrs = await netguard.resolvePublicHost('ok.example.com',
        async () => [{ address: '93.184.216.34', family: 4 }], { timeoutMs: 1000 });
      assert.strictEqual(addrs[0].address, '93.184.216.34');
      await assert.rejects(netguard.resolvePublicHost('rebind.example.com',
        async () => [{ address: '192.168.1.1', family: 4 }]), /内网/);
    });

    // ---------- 安全⑦ 截获 query 切条 ----------
    await ok('安全⑦ query 切视频判不同页，易变参数轮换仍同页', () => {
      const embed = require(path.join(APP, 'lib/embed_browser'));
      assert.strictEqual(embed.sameCapturePage(
        'https://www.douyin.com/?modal_id=111', 'https://www.douyin.com/?modal_id=222'), false,
        'modal_id 切条须作废旧截获');
      assert.strictEqual(embed.sameCapturePage(
        'https://www.xiaohongshu.com/explore/abc?xsec_token=aaa',
        'https://www.xiaohongshu.com/explore/abc?xsec_token=bbb&utm_source=share'), true,
        'xsec_token/utm 轮换不误判过期');
      assert.strictEqual(embed.sameCapturePage(
        'https://channels.weixin.qq.com/web/pages/feed?oid=1',
        'https://channels.weixin.qq.com/web/pages/feed?oid=2'), false);
      assert.strictEqual(embed.sameCapturePage('https://a.example.com/p#x', 'https://a.example.com/p#y'), true);
      assert.strictEqual(embed.sameCapturePage('not a url', 'https://a.example.com/'), false);
    });

    // ---------- 引擎① 签名清单有效期 ----------
    await ok('引擎① 签名清单无日期/超长有效期/未来签发拒，合规与 pin legacy 放行', () => {
      const us = require(path.join(APP, 'lib/update_sign'));
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const pub = publicKey.export({ type: 'spki', format: 'pem' });
      const entries = { 'yt-dlp.exe': { version: '1', url: 'https://github.com/x/yt-dlp.exe', sha256: 'a'.repeat(64), asset: 'yt-dlp.exe' } };
      const sign = m => { m.sig = crypto.sign(null, Buffer.from(us.engineManifestCanonical(m)), privateKey).toString('base64'); return m; };
      const now = Date.now();
      assert.strictEqual(us.verifyEngineManifest(sign({ version: 'v', entries }), { publicKey: pub }).ok, false,
        '签名无日期=可长期重放，须拒');
      assert.strictEqual(us.verifyEngineManifest(sign({ version: 'v', entries, issuedAt: now, expiresAt: now + 10 * 365 * 86400e3 }),
        { publicKey: pub }).ok, false, '有效期超一年上限须拒');
      assert.strictEqual(us.verifyEngineManifest(sign({ version: 'v', entries, issuedAt: now + 7 * 86400e3, expiresAt: now + 30 * 86400e3 }),
        { publicKey: pub }).ok, false, '签发在明显未来须拒');
      assert.strictEqual(us.verifyEngineManifest(sign({ version: 'v', entries, issuedAt: now - 86400e3, expiresAt: now + 364 * 86400e3 }),
        { publicKey: pub }).ok, true, '一年内合规签名放行');
      assert.strictEqual(us.verifyEngineManifest({ version: 'v', entries }, {}).ok, true,
        '未签名 pin legacy（无日期）照旧交 pin 锚判定');
      assert.strictEqual(us.verifyEngineManifest({ version: 'v', entries, expiresAt: now + 86400e3 }, {}).ok, false,
        '日期残缺拒');
    });

    // ---------- 引擎② boot 备份回滚 ----------
    await ok('引擎② boot 备份恢复旧版/清半套，ensure 接线', async () => {
      const boot = require(path.join(APP, 'lib/engines_boot'));
      const dir = path.join(tmp, 'boot-bin');
      fs.mkdirSync(path.join(dir, 'whisper'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'whisper', 'a.dll'), 'old-a');
      fs.writeFileSync(path.join(dir, 'whisper', 'b.dll'), 'old-b');
      const bak = boot._backupEngineFiles(dir, [path.join('whisper', 'a.dll'), path.join('whisper', 'b.dll'), path.join('whisper', 'c.dll')]);
      assert.strictEqual(bak.hadAny, true);
      fs.writeFileSync(path.join(dir, 'whisper', 'a.dll'), 'new-a');       // 半套覆盖
      fs.writeFileSync(path.join(dir, 'whisper', 'c.dll'), 'new-c');       // 原本缺失的新文件
      const rb = await bak.restore();
      assert.strictEqual(rb.ok, true);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'whisper', 'a.dll'), 'utf8'), 'old-a', '旧版恢复');
      assert.strictEqual(fs.readFileSync(path.join(dir, 'whisper', 'b.dll'), 'utf8'), 'old-b');
      assert.ok(!fs.existsSync(path.join(dir, 'whisper', 'c.dll')), '原本缺失者清掉半套');
      bak.discard();
      assert.ok(!fs.existsSync(bak.dir));
      const src = read('app/lib/engines_boot.js');
      assert.ok(src.includes('backupEngineFiles(binDir, bootRels)'), 'ensureEngines 安装前备份');
      assert.ok(src.includes('bootBackup.restore()'), 'ensureEngines 失败恢复');
    });

    // ---------- 引擎③ fetchCandidate 上限 ----------
    await ok('引擎③ fetchCandidate 超限 body 中止，正常 JSON/text 不受影响', async () => {
      const boot = require(path.join(APP, 'lib/engines_boot'));
      const streamOf = chunks => (async function* () { for (const c of chunks) yield c; })();
      const bigFetch = async () => ({ ok: true, status: 200,
        headers: { get: () => null },
        body: streamOf([Buffer.alloc(600), Buffer.alloc(600), Buffer.alloc(600)]) });
      await assert.rejects(boot._fetchCandidate('https://mirror.example.com/m.json', bigFetch, 'json', 5000, 1024), /响应过大/);
      const declaredFetch = async () => ({ ok: true, status: 200,
        headers: { get: k => k === 'content-length' ? String(50 * 1024 * 1024) : null },
        body: streamOf([Buffer.from('{}')]) });
      await assert.rejects(boot._fetchCandidate('https://mirror.example.com/m.json', declaredFetch, 'json', 5000, 1024), /响应过大/,
        'content-length 预声明超限不等正文');
      const okFetch = async () => ({ ok: true, status: 200, headers: { get: () => null },
        body: streamOf([Buffer.from('{"a":1}')]) });
      assert.deepStrictEqual(await boot._fetchCandidate('https://x.example.com/m.json', okFetch, 'json', 5000, 1024), { a: 1 });
      const mockFetch = async () => ({ ok: true, status: 200, json: async () => ({ b: 2 }) });
      assert.deepStrictEqual(await boot._fetchCandidate('https://x.example.com/m.json', mockFetch, 'json'), { b: 2 },
        '无 body 的注入 mock 兼容');
    });

    // ---------- 引擎④ 回滚失败不谎报 ----------
    await ok('引擎④ 探测失败且回滚失败：rolledBack=false、备份保留、显形', async () => {
      const boot = require(path.join(APP, 'lib/engines_boot'));
      const dir = path.join(tmp, 'rollback-bin');
      fs.mkdirSync(dir, { recursive: true });
      const old = big(0x61), neu = big(0x62);
      fs.writeFileSync(path.join(dir, 'bili-probe.exe'), old);
      const fetchServing = async url => ({ ok: true, status: 200,
        headers: { get: () => String(neu.length) },
        body: (async function* () { yield neu; })() });
      const r = await boot.updateManifestEngine('bili-probe.exe',
        { version: '2027.01.01', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.6/bili-probe.exe', sha256: sha(neu) },
        dir, null, { platform: 'win32', fetchImpl: fetchServing,
          probeImpl: async () => {
            // 模拟回滚必失败：删掉 staging 里的旧版备份（等价于备份损坏/被锁）
            for (const f of fs.readdirSync(dir)) {
              if (f.startsWith('.update-staging-')) fs.rmSync(path.join(dir, f, '.backup'), { recursive: true, force: true });
            }
            return false;
          } });
      assert.strictEqual(r.rolledBack, false, '回滚失败不得谎报已回滚');
      assert.deepStrictEqual(r.rollbackFailures, ['bili-probe.exe']);
      assert.ok(/回滚未完全成功/.test(r.probeError), 'probeError 显形: ' + r.probeError);
      assert.ok(r.backupDir && fs.existsSync(path.dirname(r.backupDir)), 'staging 备份目录保留供手动恢复');
      // 正常回滚路径仍报 true（与既有 batch5 同口径抽查）
      const dir2 = path.join(tmp, 'rollback-bin2');
      fs.mkdirSync(dir2, { recursive: true });
      fs.writeFileSync(path.join(dir2, 'bili-probe.exe'), old);
      const r2 = await boot.updateManifestEngine('bili-probe.exe',
        { version: '2027.01.01', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.6/bili-probe.exe', sha256: sha(neu) },
        dir2, null, { platform: 'win32', fetchImpl: fetchServing, probeImpl: async () => false });
      assert.strictEqual(r2.rolledBack, true);
      assert.strictEqual(sha(fs.readFileSync(path.join(dir2, 'bili-probe.exe'))), sha(old), '旧版真恢复');
    });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(`----\np3-night-front: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
