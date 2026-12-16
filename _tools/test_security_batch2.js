// 2026-12-11 v0.4.3 审查第二批「受控浏览器信任组+安全 P2/P3」阻断测试
// 确定性离线：纯函数/状态机单测 + main.js 静态契约（main 依赖 electron 不可直载）
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const APP = path.join(__dirname, '..', 'app');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const t = (name, cond) => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name); } };
const HM = require('./hermetic');
const read = p => require('./hermetic').readSrc(p);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-sec2-'));
  try {
    // ---------- P1-1 session 权限闸 ----------
    const guard = require(path.join(APP, 'lib', 'session_guard'));
    const handlers = {};
    const fakeSes = {
      setPermissionRequestHandler: fn => { handlers.req = fn; },
      setPermissionCheckHandler: fn => { handlers.check = fn; },
      setDevicePermissionHandler: fn => { handlers.device = fn; },
      setDisplayMediaRequestHandler: fn => { handlers.display = fn; },
    };
    guard.denySessionPermissions(fakeSes);
    let reqGranted = null, dispStreams = null;
    handlers.req({}, 'media', v => { reqGranted = v; });
    handlers.display({}, v => { dispStreams = v; });
    t('P1-1 request/check/device/display-media 全拒',
      reqGranted === false && handlers.check({}, 'geolocation') === false
      && handlers.device({}) === false && dispStreams && !dispStreams.video && !dispStreams.audio);
    // 源码里出现的每个 persist: partition 都必须在闸名单内（新增 partition 漏登记即红）
    const srcAll = ['app/main.js', ...fs.readdirSync(path.join(APP, 'lib')).filter(f => f.endsWith('.js')).map(f => 'app/lib/' + f)]
      .map(read).join('\n');
    const found = [...new Set([...srcAll.matchAll(/persist:[a-z0-9-]+/gi)].map(m => m[0]))];
    t('P1-1 源码全部 persist partition 已登记上闸: ' + found.join(','),
      found.length >= 9 && found.every(p => guard.REMOTE_PARTITIONS.includes(p)));
    t('P1-1 main boot 预上闸 + 主窗口 check handler',
      read('app/main.js').includes('guardAllRemoteSessions') && read('app/main.js').includes('setPermissionCheckHandler'));
    // 第二批起创建点统一走中央闸 guardRemoteWindow（内部调 denySessionPermissions
    // 做权限/下载全拒，另加导航白名单）；embed/login 另保留 session 预上闸
    for (const f of ['embed_browser', 'login', 'xhs', 'kuaishou', 'zhihu', 'douyincapture', 'weread', 'mpadmin', 'pixivauth', 'article', 'directprobe']) {
      t('P1-1 ' + f + ' 窗口创建点上闸', read('app/lib/' + f + '.js').includes('guardRemoteWindow('));
    }
    t('P1-1 中央闸内含权限全拒', read('app/lib/session_guard.js').includes('denySessionPermissions(wc.session)'));

    // ---------- P1-2 不可伪造标记 + dispatch 校验 + 复制一致 ----------
    const embedSrc = read('app/lib/embed_browser.js');
    const preloadSrc = read('app/lib/embed_preload.js');
    t('P1-2 旧标记轮询已除（无 __ksArchiveReq/__ksCopyUrl/轮询）',
      !embedSrc.includes('__ksArchiveReq') && !embedSrc.includes('__ksCopyUrl') && !embedSrc.includes('_startPoll'));
    t('P1-2 preload: closed shadow 浮条 + 一次性 nonce + isTrusted（无主世界 bridge，复审 P2）',
      preloadSrc.includes("attachShadow({ mode: 'closed' })") && !preloadSrc.includes('exposeInMainWorld')
      && preloadSrc.includes('nonce') && preloadSrc.includes('isTrusted')
      && embedSrc.includes('embed_preload.js') && embedSrc.includes('ks-embed:action'));
    const { EmbedBrowserManager } = require(path.join(APP, 'lib', 'embed_browser'));
    const mgr = new EmbedBrowserManager();
    const got = [], events = [];
    mgr.configure({ onPayload: p => got.push(p), onEvent: e => events.push(e) });
    mgr._dispatch({ site: 'xiaohongshu', kind: 'video', directUrl: 'https://127.0.0.1:8080/evil.mp4', title: 'x' }, 'xhs');
    mgr._dispatch({ site: 'xiaohongshu', kind: 'video', directUrl: 'https://[::ffff:7f00:1]/evil.mp4', title: 'x' }, 'xhs');
    t('P1-2 dispatch 内网/mapped 直链拒入队', got.length === 0 && events.some(e => e.type === 'archive-fail'));
    mgr._dispatch({ site: 'xiaohongshu', kind: 'images', directUrls: ['http://sns-webpic.xhscdn.com/a.jpg', 'https://10.0.0.5/b.jpg'], title: '图组' }, 'xhs');
    t('P1-2 dispatch http 公网升 https、内网图过滤',
      got.length === 1 && got[0].directUrls.length === 1 && got[0].directUrls[0] === 'https://sns-webpic.xhscdn.com/a.jpg');
    mgr._wins.xhs = { isDestroyed: () => false, webContents: { getURL: () => 'https://www.xiaohongshu.com/user/profile/abc123?xsec=1' } };
    const evBefore = events.length;
    mgr.copyCurrent('xhs', 'https://www.xiaohongshu.com/explore/other');
    t('P1-2 复制链接与当前 URL 不一致拒写剪贴板', events.length === evBefore);
    mgr.copyCurrent('xhs', 'https://www.xiaohongshu.com/user/profile/abc123?xsec=1');
    t('P1-2 复制当前 URL 可用（主页裁 query）',
      events.length === evBefore + 1 && events[events.length - 1].msg.includes('https://www.xiaohongshu.com/user/profile/abc123')
      && !events[events.length - 1].msg.includes('xsec'));

    // ---------- P3 netguard SSRF ----------
    const ng = require(path.join(APP, 'lib', 'netguard'));
    t('P3 内网 host 判定（v4/v6/mapped/localhost/.local）',
      ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
       '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[fe80::1]', '[fd00::1]', 'localhost', 'a.localhost', 'nas.local']
        .every(h => ng.isPrivateHost(h))
      && !ng.isPrivateHost('8.8.8.8') && !ng.isPrivateHost('[2606:4700:4700::1111]') && !ng.isPrivateHost('sns-video.xhscdn.com'));
    t('P3 normalizeMediaUrl: https 公网过/http 升/userinfo 与内网拒',
      ng.normalizeMediaUrl('https://cdn.example.com/a.mp4') === 'https://cdn.example.com/a.mp4'
      && ng.normalizeMediaUrl('http://cdn.example.com/a.mp4') === 'https://cdn.example.com/a.mp4'
      && ng.normalizeMediaUrl('https://user:pass@cdn.example.com/a.mp4') === null
      && ng.normalizeMediaUrl('https://2130706433/a.mp4') === null
      && ng.normalizeMediaUrl('file:///etc/passwd') === null);
    let dnsPrivErr = null;
    try { await ng.resolvePublicHost('evil.example.com', async () => [{ address: '192.168.0.9', family: 4 }]); } catch (e) { dnsPrivErr = e; }
    const pubAddrs = await ng.resolvePublicHost('cdn.example.com', async () => [{ address: '93.184.216.34', family: 4 }]);
    t('P3 DNS 解析到内网拒、公网过', !!dnsPrivErr && pubAddrs[0].address === '93.184.216.34');
    let getCalled = 0;
    const fakeGet = (url, opts, cb) => {
      getCalled++;
      const res = new EventEmitter();
      res.statusCode = 302; res.headers = { location: 'https://127.0.0.1/secret' }; res.resume = () => {};
      const req = new EventEmitter(); req.destroy = () => {}; req.setTimeout = () => {};
      process.nextTick(() => cb(res));
      return req;
    };
    let coverErr = null;
    try {
      await ng.fetchPublicImageDataUrl('https://cdn.example.com/cover.jpg',
        { lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }], getImpl: fakeGet });
    } catch (e) { coverErr = e; }
    t('P3 封面重定向到内网逐跳拒', !!coverErr && getCalled === 1);
    let coverErr2 = null; getCalled = 0;
    try {
      await ng.fetchPublicImageDataUrl('https://rebind.example.com/cover.jpg',
        { lookupImpl: async () => [{ address: '10.0.0.1', family: 4 }], getImpl: fakeGet });
    } catch (e) { coverErr2 = e; }
    t('P3 封面 DNS 内网在连接前拒（不发请求）', !!coverErr2 && getCalled === 0);

    // ---------- P2 订阅名路径穿越 ----------
    const subs = require(path.join(APP, 'lib', 'subs'));
    t('P2 sanitizeSubName 剥分隔符/纯点归空',
      subs.sanitizeSubName('..\\..\\evil.exe') === 'evil.exe'
      && subs.sanitizeSubName('../../etc') === 'etc'
      && subs.sanitizeSubName('..') === '' && subs.sanitizeSubName('AC/DC') === 'AC DC'
      && subs.sanitizeSubName('正常 UP主') === '正常 UP主');
    const subFile = path.join(tmp, 'subs.json');
    subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), file: subFile });
    const added = subs.add('https://space.bilibili.com/12345', '..\\..\\evil');
    t('P2 add 恶意名落盘已清洗', added.ok && !/[\\/]/.test(added.sub.name) && added.sub.name === 'evil');
    const upd = subs.update(added.sub.id, { name: '..\\..\\pwn' });
    t('P2 update 改名剥分隔符', upd.ok && subs.get(added.sub.id).name === 'pwn');
    const mainSrc = read('app/main.js') + read('app/lib/ipc_subs.js');   // S3 B3
    const openFolderSeg = mainSrc.slice(mainSrc.indexOf("ipcMain.handle('subs:openFolder'"), mainSrc.indexOf("ipcMain.handle('subs:openFolder'") + 700);
    const goneSeg = mainSrc.slice(mainSrc.indexOf('const goneFilesOf'), mainSrc.indexOf('const goneFilesOf') + 1200);
    t('P2 openFolder insideOutDir+isDirectory / goneFilesOf 限目录内不跟链接',
      openFolderSeg.includes('insideOutDir') && openFolderSeg.includes('isDirectory')
      && goneSeg.includes('insideOutDir') && goneSeg.includes('isSymbolicLink'));

    // ---------- P2 B站登录旧 SESSDATA ----------
    const login = require(path.join(APP, 'lib', 'login'));
    const old = [{ name: 'SESSDATA', value: 'old', expirationDate: 100 }, { name: 'DedeUserID', value: '1' }];
    const snap = login.sessSnapshot(old);
    t('P2 旧 SESSDATA 原样不触发 finish', login.sessChanged(snap, old) === false);
    t('P2 新 SESSDATA/无旧凭证新登录触发；P3 夜审计⑤仅 uid 变不触发（防导出旧凭证）',
      login.sessChanged(snap, [{ name: 'SESSDATA', value: 'new', expirationDate: 200 }, { name: 'DedeUserID', value: '1' }]) === true
      && login.sessChanged(snap, [{ name: 'SESSDATA', value: 'old', expirationDate: 100 }, { name: 'DedeUserID', value: '2' }]) === false
      && login.sessChanged({}, old) === true
      && login.sessChanged(snap, []) === false);

    // ---------- P2 退出只杀登记 PID ----------
    const procreg = require(path.join(APP, 'lib', 'procregistry'));
    procreg._resetForTest();
    const fakeChild = pid => { const c = new EventEmitter(); c.pid = pid; c.exitCode = null; return c; };
    procreg.register(fakeChild(424242));
    const spawnCalls = [], killCalls = [];
    const killed = procreg.killAllRegistered({
      platform: 'win32',
      spawnImpl: (cmd, args) => { spawnCalls.push([cmd, args]); const p = new EventEmitter(); p.unref = () => {}; return p; },
      killImpl: (pid, sig) => killCalls.push([pid, sig]),
    });
    t('P2 win 只 taskkill /pid 登记进程树（无 /IM 按名杀）',
      killed.length === 1 && killed[0] === 424242
      && spawnCalls.length === 1 && spawnCalls[0][1].includes('/pid') && spawnCalls[0][1].includes('424242')
      && !spawnCalls[0][1].includes('/IM'));
    procreg.register(fakeChild(424243));
    const spawnCalls2 = [], killCalls2 = [];
    procreg.killAllRegistered({
      platform: 'darwin',
      // 同步枚举父子表：424243→424244→424245 子孙链 + 无关 999999
      execFileSyncImpl: () => '424243 1\n424244 424243\n424245 424244\n999999 1\n',
      spawnImpl: (cmd, args) => { spawnCalls2.push([cmd, args]); const p = new EventEmitter(); p.unref = () => {}; return p; },
      killImpl: (pid, sig) => killCalls2.push([pid, sig]),
    });
    t('P2 posix 只杀登记 PID 及其子孙（同步枚举，无 pkill -f 按名匹配）',
      JSON.stringify(killCalls2.filter(([, sig]) => sig === 'SIGKILL').map(([pid]) => pid).sort())
        === JSON.stringify([424243, 424244, 424245])
      && spawnCalls2.length === 0);
    t('P2 main 无按镜像名杀进程残留', !mainSrc.includes("'/IM'") && !mainSrc.includes("'-f', 'yt-dlp"));

    // ---------- P2 openFile 白名单 + P3 insideDir 符号链接 ----------
    const mh = require(path.join(APP, 'lib', 'main_helpers'));
    t('P2 openFile 媒体白名单（lnk/hta/jar/exe/svg 拒，mp4/cbz 过）',
      ['a.lnk', 'a.hta', 'a.jar', 'a.exe', 'a.svg', 'a.mp4.exe', 'a.txt', 'noext'].every(f => !mh.isOpenableMediaFile(f))
      && ['a.mp4', 'a.MKV', 'a.jpg', 'a.mp3', 'a.cbz', 'a.webm'].every(f => mh.isOpenableMediaFile(f)));
    const out = path.join(tmp, 'out'), outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(out, 'site'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(out, 'site', 'v.mp4'), 'x');
    fs.writeFileSync(path.join(outside, 'secret.mp4'), 'x');
    let linkOk = true;
    try { fs.symlinkSync(outside, path.join(out, 'link'), 'junction'); } catch (e) { linkOk = false; }
    t('P3 insideDir: 目录内过、.. 穿越拒、root 本身过',
      !!mh.insideDir(path.join(out, 'site', 'v.mp4'), out)
      && mh.insideDir(path.join(out, '..', 'outside', 'secret.mp4'), out) === null
      && !!mh.insideDir(out, out));
    if (linkOk) {
      t('P3 insideDir: 符号链接逃逸拒（含不存在目标）',
        mh.insideDir(path.join(out, 'link', 'secret.mp4'), out) === null
        && mh.insideDir(path.join(out, 'link', 'nope.mp4'), out) === null
        && !!mh.insideDir(path.join(out, 'site', 'nope.mp4'), out));
    } else {
      t('P3 insideDir 符号链接用例（本机无法建链接，跳过断言）', true);
    }

    // ---------- P2 engine:pickLocal ----------
    const eb = require(path.join(APP, 'lib', 'engines_boot'));
    t('P2 引擎枚举（五件/落点/zip 仅 win ffmpeg）',
      eb.localEngineSpec('gallery-dl.exe', 'win32').destRel === 'gallery-dl.exe'
      && eb.localEngineSpec('whisper-cli.exe', 'win32').destRel === path.join('whisper', 'whisper-cli.exe')
      && eb.localEngineSpec('ffmpeg', 'win32').zipOk === true
      && eb.localEngineSpec('ffmpeg', 'darwin').zipOk === false
      && eb.localEngineSpec('evil.exe', 'win32') === null
      && eb.localEngineSpec('..\\..\\ffmpeg.exe', 'win32').base === 'ffmpeg');
    const destDir = path.join(tmp, 'bin'); fs.mkdirSync(destDir, { recursive: true });
    // 复审第二批 P2：导入先探测校验——源文件须真能跑（脚本+填充过大小闸），选错文件拒覆盖
    const fakeExe = path.join(tmp, 'gallery-dl.exe');
    fs.writeFileSync(fakeExe, HM.execFixture(0)); if (!HM.isWin()) fs.chmodSync(fakeExe, 0o755);   // hermetic：win32 用 node 可跑的 JS fixture
    const inst = await eb.installLocalEngine(Object.assign({ engine: 'gallery-dl.exe', src: fakeExe, destDir, platform: 'win32' }, HM.probeOpts(eb)));
    t('P2 本地导入复制落盘+回 sha256/pin 命中如实',
      inst.ok && (HM.isWin() || fs.readFileSync(inst.dest, 'utf8').startsWith('#!/bin/sh'))
      && /^[0-9a-f]{64}$/.test(inst.sha256) && inst.pinMatch === false && fs.existsSync(fakeExe));
    const zipSrc = path.join(tmp, 'gdl.zip'); fs.writeFileSync(zipSrc, 'ZIP');
    const zipRej = await eb.installLocalEngine({ engine: 'gallery-dl.exe', src: zipSrc, destDir, platform: 'win32' });
    t('P2 非 ffmpeg zip 拒且原文件保留', zipRej.ok === false && fs.existsSync(zipSrc));
    const ebSrc = read('app/lib/engines_boot.js');
    t('P2 ffmpeg zip 传 pin 哈希 + keepSource 不删原包',
      ebSrc.includes('exeSha256: FFMPEG_WIN_PIN.exeSha256, keepSource: true') && ebSrc.includes('opts.keepSource'));
    t('P2 main pickLocal 走枚举安装器', mainSrc.includes('installLocalEngine') && mainSrc.includes('localEngineSpec'));

    // ---------- P3 代理凭据不进 argv ----------
    const pa = require(path.join(APP, 'lib', 'proxyargs'));
    const credProxy = 'http://user:s3cret@proxy.example.com:8080';
    const yArgs = pa.ytDlpProxyArgs(credProxy, tmp);
    const gArgs = pa.gdlProxyArgs(credProxy, tmp);
    t('P3 带凭据代理走配置文件、argv 无密码',
      yArgs[0] === '--config-location' && !yArgs.join(' ').includes('s3cret')
      && fs.readFileSync(yArgs[1], 'utf8').includes(credProxy)
      && gArgs[0] === '--config' && !gArgs.join(' ').includes('s3cret')
      && JSON.parse(fs.readFileSync(gArgs[1], 'utf8')).extractor.proxy === credProxy);
    if (process.platform !== 'win32') {
      t('P3 代理配置文件 0600', (fs.statSync(yArgs[1]).mode & 0o777) === 0o600);
    }
    t('P3 无凭据代理维持 argv、无代理为空',
      pa.ytDlpProxyArgs('http://127.0.0.1:7890', tmp).join(' ') === '--proxy http://127.0.0.1:7890'
      && pa.ytDlpProxyArgs('', tmp).length === 0 && pa.gdlProxyArgs(null, tmp).length === 0);
    // queue buildArgs 集成：带凭据代理时 yt-dlp/gallery-dl 参数均不含密码
    const queueMod = require(path.join(APP, 'lib', 'queue'));
    queueMod.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), outDir: path.join(tmp, 'dl'), userDataDir: tmp, proxy: credProxy, minFreeMB: 0 });
    const q = new queueMod.DownloadQueue(() => {});
    const ya = q.buildArgs({ engine: 'yt-dlp', url: 'https://www.youtube.com/watch?v=x' });
    const ga = q.buildArgs({ engine: 'gallery-dl', url: 'https://x.com/alice' });
    t('P3 queue buildArgs 代理密码不进 argv（yt-dlp+gallery-dl）',
      ya && !ya.args.join(' ').includes('s3cret') && ya.args.includes('--config-location')
      && ga && !ga.args.join(' ').includes('s3cret') && ga.args.includes('--config'));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(`----\nsecurity_batch2: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL harness', e); process.exit(1); });
