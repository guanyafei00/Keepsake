// 首启引擎引导（发布闸门②配套）：安装包不捆绑 gallery-dl（GPL-3.0）与 ffmpeg，
// 用户首次运行时由本模块在线下载到引擎目录 —— Keepsake 自身代码保持专有、可收费。
//
// 下载源实测（2026-10-08）：
// - gallery-dl 官方二进制实际发布在 **Codeberg**（GitHub releases 只有源码包！
//   autoupdate.js 同源）；Codeberg API 不限流。
// - ffmpeg：gyan.dev essentials(~109MB) 优先，BtbN(~200MB) 兜底；
//   GitHub 资产直连失败自动切换国内镜像（ghproxy 系）。
// 不覆盖：yt-dlp（win 随包附带）、bili-probe（win 随包附带；mac 2026-12-09 起由本模块从
// Keepsake Release 装 CI 自建版——mac 安装包不带任何二进制，此前 B 站订阅在 Mac 恒失败的真因）、
// whisper-cli（MIT，随包附带）
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const HDRS = { headers: { 'User-Agent': 'Keepsake/0.1 (github release bootstrap)' } };

// GitHub 资产国内镜像前缀（直连优先，镜像顺序无关紧要，逐个试）
const MIRRORS = ['', 'https://ghproxy.net/', 'https://gh-proxy.com/', 'https://ghfast.top/'];

// 单源下载：连接/响应头 20s 超时；正文 10 分钟超时；<200KB 视为错误页拒绝落盘
// onProgress(received,total)：流式分块计数（2026-12-09 进度条统一改造——此前整包 arrayBuffer
// 无从报进度，百 MB 引擎下载全程黑箱）；回调按 ≥256KB 或总量 5% 节流，避免 IPC 风暴
async function dlOnce(url, dest, onProgress) {
  const ctrl = new AbortController();
  const t1 = setTimeout(() => ctrl.abort(), 20 * 1000);
  let res;
  try {
    res = await fetch(url, { ...HDRS, signal: ctrl.signal });
  } catch (e) {
    throw new Error(/abort/i.test(String(e)) ? '连接超时' : String(e.message || e));
  } finally {
    clearTimeout(t1);
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
  const t2 = setTimeout(() => ctrl.abort(), 600 * 1000);
  const chunks = [];
  let received = 0, lastSent = 0;
  try {
    for await (const c of res.body) {
      chunks.push(c); received += c.length;
      if (onProgress && total && received - lastSent >= Math.max(256 * 1024, total / 20)) {
        lastSent = received;
        try { onProgress(received, total); } catch (e) {}
      }
    }
  } catch (e) {
    throw new Error(/abort/i.test(String(e)) ? '下载超时/中断' : String(e.message || e));
  } finally { clearTimeout(t2); }
  const buf = Buffer.concat(chunks);
  if (buf.length < 200 * 1024) throw new Error(`响应仅 ${Math.round(buf.length / 1024)}KB，疑似错误页`);
  fs.writeFileSync(dest, buf);
  fs.chmodSync(dest, 0o755);
}

// 多源下载：GitHub 资产自动展开为「直连+镜像」候选列表，逐个试到成功
async function dl(urlOrList, dest, onProgress) {
  const list = Array.isArray(urlOrList) ? urlOrList
    : /^https:\/\/github\.com\//.test(urlOrList) ? MIRRORS.map(m => m + urlOrList)
    : [urlOrList];
  let last;
  for (const c of list) {
    try { await dlOnce(c, dest, onProgress); return; } catch (e) { last = e; }
  }
  throw new Error(`${last && last.message || last}（已试 ${list.length} 个源${list.length > 1 ? '，含国内镜像' : ''}）`);
}

// gallery-dl 官方 sha256 pin（版本→exe 哈希，抄自 Codeberg SHA256SUMS；离线可用，新版本靠 gdlExpected 拉 SHA256SUMS 自校验）
const GDL_PIN = { '1.32.15': 'd6c8ac8ffdc9194e90787225e70d0a7c9eeed23dd41c9574e235632b6f9593a4' };
// 自家 Release 兜底源（官方 gallery-dl.exe 原样上传到 Keepsake Release 资产即生效；github.com URL 自动吃镜像链）
const SELF_GDL_URL = 'https://github.com/guanyafei00/Keepsake/releases/latest/download/gallery-dl.exe';

// 期望哈希 fail-closed——pin 表优先，否则拉 Codeberg 官方 SHA256SUMS（覆盖未来新版本，无需发版更新 pin 表）
const _sumsCache = {};   // tag → sha256
async function gdlExpected(tag) {
  if (GDL_PIN[tag]) return GDL_PIN[tag];
  if (!(tag in _sumsCache)) {
    const r = await fetch(`https://codeberg.org/mikf/gallery-dl/releases/download/${tag}/SHA256SUMS`, HDRS);   // 实测文件名无 .txt
    if (!r.ok) throw new Error('SHA256SUMS HTTP ' + r.status);
    const txt = await r.text();
    const line = txt.split(/\r?\n/).find(l => l.trim().endsWith('gallery-dl.exe'));
    if (!line) throw new Error('SHA256SUMS 里没有 gallery-dl.exe 条目');
    _sumsCache[tag] = line.trim().split(/\s+/)[0].toLowerCase();
  }
  return _sumsCache[tag];
}

function sha256File(p) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(p));
  return h.digest('hex');
}

// gallery-dl 最新「带 gallery-dl.exe 二进制」的 tag（Codeberg API 不限流）
// 实测：新版发布初期可能只有源码资产（v1.32.16 无二进制），要往后找最近一个带 exe 的版本
async function gdlTag() {
  const r = await fetch('https://codeberg.org/api/v1/repos/mikf/gallery-dl/releases?limit=10', HDRS);
  if (!r.ok) throw new Error('codeberg API ' + r.status);
  for (const j of await r.json()) {
    if ((j.assets || []).some(x => x.name === 'gallery-dl.exe')) return j.tag_name;
  }
  throw new Error('codeberg 最近 10 个 release 均无 gallery-dl.exe');
}

// win 解压：PowerShell Expand-Archive（把 zip 内的 ffmpeg.exe 提到 destDir）
// 路径里的单引号会截断 PS 字符串（甚至注入命令），PS 单引号串里 '' 才是一个字面单引号
// v0.1.9 修复：解压出的 ffmpeg-*-essentials_build 目录（含 doc/ 约 500MB）此前从不清理，
// 每次重下都往安装目录里堆一座垃圾山——复制出 ffmpeg.exe 后整个删掉
function winExpand(zipPath, destDir) {
  return new Promise((res, rej) => {
    const q = s => String(s).replace(/'/g, "''");
    const ps = `Expand-Archive -LiteralPath '${q(zipPath)}' -DestinationPath '${q(destDir)}' -Force; ` +
      `$f = Get-ChildItem -Path '${q(destDir)}' -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1; ` +
      `if ($f) { Copy-Item $f.FullName '${q(path.join(destDir, 'ffmpeg.exe'))}' -Force; 'OK' } else { 'MISS' }`;
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.on('error', rej);
    p.on('exit', code => {
      if (!(code === 0 && out.includes('OK'))) return rej(new Error('Expand-Archive 失败 code=' + code));
      // 清理：解压残留目录 + zip 本体（ffmpeg.exe 已提到 destDir 顶层；失败也只是留垃圾，不阻断）
      try {
        for (const ent of fs.readdirSync(destDir, { withFileTypes: true })) {
          if (ent.isDirectory() && /essentials_build|^ffmpeg-/i.test(ent.name)) {
            fs.rmSync(path.join(destDir, ent.name), { recursive: true, force: true });
          }
        }
        if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
      } catch (e) { console.warn('[engines] 清理解压残留失败:', e.message); }
      res();
    });
  });
}

// 引擎可执行性快速探测（2026-12-09 自愈闸：文件在 + 有执行位 ≠ 能跑——arm64 包在 Intel 上
// exec format error 实锤，X_OK 照样通过。boot 时对已存在的二进制 spawn --version，跑不动就重装）
function quickProbe(p, args, timeoutMs = 15000) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(p, args, { windowsHide: true }); }
    catch (e) { return resolve(false); }
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { child.kill('SIGKILL'); } catch (e) {} resolve(false); } }, timeoutMs);
    child.on('error', () => { if (!done) { done = true; clearTimeout(timer); resolve(false); } });
    child.on('close', code => { if (!done) { done = true; clearTimeout(timer); resolve(code === 0); } });
  });
}

// mac 装后加固（对齐 autoupdate.updateEngine 的 mac 通道）：chmod 0755 已由 dlOnce 做，
// 这里补「剥下载隔离属性 + ad-hoc 重签」——ffmpeg-static 等无签名二进制在某些 macOS 配置下
// 隔离属性/无签名会被 exec 拒。两项失败都不阻断（探测闸随后会如实暴露跑不动的真相）
function macHarden(p) {
  return new Promise(r => {
    const a = spawn('xattr', ['-d', 'com.apple.quarantine', p], { windowsHide: true });
    a.on('close', () => {
      const c = spawn('codesign', ['--force', '-s', '-', p], { windowsHide: true });
      c.on('close', () => r()); c.on('error', () => r());
    });
    a.on('error', () => { const c = spawn('codesign', ['--force', '-s', '-', p], { windowsHide: true }); c.on('close', () => r()); c.on('error', () => r()); });
  });
}

async function ensureEngines(binDir, onProgress) {
  // onProgress(engine, received, total)：boot 下载进度透传给 UI（2026-12-09 统一进度条）
  fs.mkdirSync(binDir, { recursive: true });
  const out = { ok: true, installed: [] };
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  if (!isWin && !isMac) return { skip: true };
  const exeName = n => isWin ? n + '.exe' : n;
  const all = isMac ? ['yt-dlp', 'ffmpeg', 'gallery-dl', 'bili-probe'] : ['gallery-dl', 'ffmpeg'];

  // 需要的引擎清单：mac 四件套（bili-probe 是 B 站订阅检查的专用探针，2026-12-09 实锤 mac
  // 从未提供过它——B 站订阅在 Mac 上检查恒 ENOENT 失败→「需关注」误报的真因）；
  // win 只补 gallery-dl + ffmpeg（yt-dlp/bili-probe 随包）
  // 判缺失四连：①文件不存在 ②空文件（中断残骸）③无执行位（mac，v0.3.11 落盘 0644 实锤）
  // ④跑不动（arm64 包落在 Intel 上 X_OK 照样过但 exec format error 实锤 → spawn --version 探测，15s 超时兜底）
  const probeArgs = { 'yt-dlp': ['--version'], 'gallery-dl': ['--version'], 'ffmpeg': ['-version'], 'bili-probe': ['--version'] };
  const need = [];
  for (const n of all) {
    const p = path.join(binDir, exeName(n));
    let missing = !fs.existsSync(p);
    if (!missing) {
      try { if (fs.statSync(p).size < 1024 * 512) missing = true; } catch (e) { missing = true; }
    }
    if (!missing && !isWin) {
      try { fs.accessSync(p, fs.constants.X_OK); } catch (e) { missing = true; }
      if (!missing) missing = !(await quickProbe(p, probeArgs[n] || ['--version'], isMac ? 30000 : 15000));
    }
    if (missing) need.push(n);
  }
  if (!need.length) return { ok: true, fresh: false };

  for (const n of need) {
    let installedAs = n;
    try {
      if (n === 'yt-dlp') {
        // 固定资产名免 API（api.github.com 会限流 403），镜像自动重试
        await dl('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos',
                 path.join(binDir, 'yt-dlp'), (rc, tt) => onProgress && onProgress(n, rc, tt));
      } else if (n === 'gallery-dl') {
        if (isWin) {
          // 降级链（顺序写死，禁止静默换源；结果带来源标注供 UI 明示）：
          // ① Codeberg 官方 ② 自家 Release 副本（自动吃镜像）③ GitHub official（万一恢复发布）
          // 三个源都必须过期望哈希（pin 或官方 SHA256SUMS），拿不到期望哈希直接拒绝（fail-closed 防镜像投毒）
          const dest = path.join(binDir, 'gallery-dl.exe');
          let tag = null;
          try { tag = await gdlTag(); } catch (e) {}
          let expect = null;
          if (tag) { try { expect = await gdlExpected(tag); } catch (e) {} }
          if (!expect) throw new Error('无法获取官方 SHA-256（pin 表无此版本且 SHA256SUMS 拉取失败），拒绝下载以防供应链投毒；可稍后重启重试，或在设置页「从本地文件安装」手动导入');
          const sources = [];
          if (tag) sources.push({ label: 'Codeberg官方', url: `https://codeberg.org/mikf/gallery-dl/releases/download/${tag}/gallery-dl.exe` });
          sources.push({ label: 'KeepsakeRelease副本', url: SELF_GDL_URL });
          sources.push({ label: 'GitHub镜像', url: 'https://github.com/mikf/gallery-dl/releases/latest/download/gallery-dl.exe' });
          let lastErr, used = null;
          for (const s of sources) {
            try {
              await dl(s.url, dest, (rc, tt) => onProgress && onProgress(n, rc, tt));
              const got = sha256File(dest);
              if (got !== expect) throw new Error('sha256 与官方清单不符(' + got.slice(0, 12) + ')，已丢弃');
              used = s.label;
              break;
            } catch (e) { lastErr = e; }
          }
          if (!used) throw new Error(String(lastErr && lastErr.message || lastErr).slice(0, 160));
          installedAs = 'gallery-dl(' + used + ')';
        } else {
          // mac 无上游官方二进制（GitHub/Codeberg 只有 .exe+源码包）：用 Keepsake CI 自建版。
          // 2026-12-09 双架构：manifest {version, x64:{asset,sha256}, arm64:{asset,sha256}}，
          // 按 process.arch 取条目（黑苹果/Intel=x64，Apple Silicon=arm64；旧单资产格式兼容）。
          // 降级链：latest manifest → engine-stable.json 的 gallery-dl-macos-x64/-arm64（固定 tag 直链，含 sha256）
          // manifest 拉不到或哈希不符一律 fail-closed 拒装（同 win 供应链口径）
          const ARCH_KEY = process.arch === 'arm64' ? 'arm64' : 'x64';
          const base = 'https://github.com/guanyafei00/Keepsake/releases/latest/download';
          let expect = null, srcUrl = null;
          try {
            const m = await (await fetch(base + '/gallery-dl-mac.json', { headers: HDRS.headers })).json();
            const ent = m && m[ARCH_KEY];
            if (ent && ent.asset && ent.sha256 && m.version) { expect = { sha: ent.sha256, ver: m.version }; srcUrl = base + '/' + ent.asset; }
            else if (m && m.sha256 && m.version) { expect = { sha: m.sha256, ver: m.version }; srcUrl = base + '/gallery-dl-macos'; }   // 旧单资产格式
          } catch (e) {}
          if (!expect) {
            try {
              const j = await (await fetch('https://guanyafei00.github.io/fetchie-rules/engine-stable.json', { headers: HDRS.headers })).json();
              const c = j && j['gallery-dl-macos-' + ARCH_KEY];
              if (c && c.sha256 && c.url && c.version) { expect = { sha: c.sha256, ver: c.version }; srcUrl = c.url; }
            } catch (e) {}
          }
          if (!expect) throw new Error('自建版清单（gallery-dl-mac.json）拉取失败，拒绝安装以防供应链投毒；稍后重启重试，或 python3 -m pip install -U gallery-dl 后在引擎页「从本地文件安装」导入');
          const dest = path.join(binDir, 'gallery-dl');
          await dl([srcUrl], dest, (rc, tt) => onProgress && onProgress(n, rc, tt));
          const got = sha256File(dest);
          if (got !== expect.sha) throw new Error('sha256 与 manifest 不符(' + got.slice(0, 12) + ')，已丢弃');
          fs.chmodSync(dest, 0o755);
          installedAs = ARCH_KEY + '/' + expect.ver;
        }
      } else if (n === 'ffmpeg') {
        if (isWin) {
          // 主源 gyan.dev essentials(~109MB)，兜底 BtbN(~200MB，直连+镜像)
          const urls = [
            'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
            ...MIRRORS.map(m => m + 'https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip'),
          ];
          const zip = path.join(binDir, 'ffmpeg-dl.zip');
          try {
            await dl(urls, zip, (rc, tt) => onProgress && onProgress(n, rc, tt));
            await winExpand(zip, binDir);
          } finally { try { fs.unlinkSync(zip); } catch (e) {} }
          if (!fs.existsSync(path.join(binDir, 'ffmpeg.exe'))) throw new Error('zip 内未找到 ffmpeg.exe');
        } else {
          // mac ffmpeg（2026-12-09：evermeet.cx 全线 410 服务下线——主人 Mac ffmpeg 恒缺失的真因）。
          // 新降级链：① Keepsake Release ffmpeg-mac.json manifest（per-arch asset ffmpeg-macos-x64/-arm64，
          //    github.com URL 自动吃镜像链，sha256 硬闸）② engine-stable.json 固定 tag 直链兜底
          const ARCH_KEY = process.arch === 'arm64' ? 'arm64' : 'x64';
          const dest = path.join(binDir, 'ffmpeg');
          const base = 'https://github.com/guanyafei00/Keepsake/releases/latest/download';
          let expect = null, srcUrl = null;
          try {
            const m = await (await fetch(base + '/ffmpeg-mac.json', { headers: HDRS.headers })).json();
            const ent = m && m[ARCH_KEY];
            if (ent && ent.asset && ent.sha256 && m.version) { expect = { sha: ent.sha256, ver: m.version }; srcUrl = base + '/' + ent.asset; }
          } catch (e) {}
          if (!expect) {
            try {
              const j = await (await fetch('https://guanyafei00.github.io/fetchie-rules/engine-stable.json', { headers: HDRS.headers })).json();
              const c = j && j['ffmpeg-macos-' + ARCH_KEY];
              if (c && c.sha256 && c.url && c.version) { expect = { sha: c.sha256, ver: c.version }; srcUrl = c.url; }
            } catch (e) {}
          }
          if (!expect) throw new Error('ffmpeg 清单（ffmpeg-mac.json）与固定清单均不可得，拒绝安装未校验的二进制；稍后重启重试');
          await dl([srcUrl], dest, (rc, tt) => onProgress && onProgress(n, rc, tt));
          const got = sha256File(dest);
          if (got !== expect.sha) throw new Error('ffmpeg sha256 与 manifest 不符(' + got.slice(0, 12) + ')，已丢弃');
          fs.chmodSync(dest, 0o755);
          installedAs = 'ffmpeg-macos-' + ARCH_KEY + '(' + expect.ver + ')';
        }
      } else if (n === 'bili-probe') {
        // mac 无随包探针（win 的 bili-probe.exe 随安装包 resources/bin；mac 安装包不带任何二进制）。
        // B 站订阅检查专用（wbi 签名拉动态列表）：缺了它 B 站订阅在 Mac 上恒「检查失败→需关注」误报。
        // 链路同 mac gallery-dl： Keepsake CI PyInstaller 自建（tools/bili_probe.py，纯标准库），
        // ① bili-probe-mac.json manifest（per-arch + sha256 硬闸）② engine-stable.json 兜底
        const ARCH_KEY = process.arch === 'arm64' ? 'arm64' : 'x64';
        const dest = path.join(binDir, 'bili-probe');
        const base = 'https://github.com/guanyafei00/Keepsake/releases/latest/download';
        let expect = null, srcUrl = null;
        try {
          const m = await (await fetch(base + '/bili-probe-mac.json', { headers: HDRS.headers })).json();
          const ent = m && m[ARCH_KEY];
          if (ent && ent.asset && ent.sha256 && m.version) { expect = { sha: ent.sha256, ver: m.version }; srcUrl = base + '/' + ent.asset; }
        } catch (e) {}
        if (!expect) {
          try {
            const j = await (await fetch('https://guanyafei00.github.io/fetchie-rules/engine-stable.json', { headers: HDRS.headers })).json();
            const c = j && j['bili-probe-macos-' + ARCH_KEY];
            if (c && c.sha256 && c.url && c.version) { expect = { sha: c.sha256, ver: c.version }; srcUrl = c.url; }
          } catch (e) {}
        }
        if (!expect) throw new Error('bili-probe 清单（bili-probe-mac.json）与固定清单均不可得，拒绝安装未校验的二进制；稍后重启重试');
        await dl([srcUrl], dest, (rc, tt) => onProgress && onProgress(n, rc, tt));
        const got = sha256File(dest);
        if (got !== expect.sha) throw new Error('bili-probe sha256 与 manifest 不符(' + got.slice(0, 12) + ')，已丢弃');
        fs.chmodSync(dest, 0o755);
        installedAs = 'bili-probe-macos-' + ARCH_KEY + '(' + expect.ver + ')';
      }
      // mac 装后两道收尾（2026-12-09 实锤链）：① xattr/codesign 加固（无签名/隔离属性在部分
      // macOS 配置下 exec 被拒）② 装后探测——文件就位 ≠ 能跑，跑不动要当场报错而非等下次启动
      if (isMac) {
        await macHarden(path.join(binDir, exeName(n)));
        const okRun = await quickProbe(path.join(binDir, exeName(n)), probeArgs[n] || ['--version'], 30000);
        if (!okRun) throw new Error('已下载并校验，但安装后探测失败（本机无法执行该二进制）——请截图报错反馈');
      }
      out.installed.push(installedAs);
    } catch (e) {
      out.ok = false;
      out[n] = String(e.message || e).slice(0, 160);
    }
  }
  return out;
}

module.exports = { ensureEngines, winExpand };
