// 引擎自检（独立模块，供 main 与 autotest 复用）
const { spawn } = require('child_process');
const path = require('path');
const { createResolver } = require('./engine_paths');

// runEngine(enginesDir, bundledDir)：P1-10 统一 pick 优先级（userData/engines 优先、
// 随包回退）；只传一个目录时行为同旧版（该目录即唯一来源）
function runEngine(binDir, bundledDir) {
  const resolver = createResolver({ enginesDir: binDir, bundledDir: bundledDir || null });
  const run = (file, args, timeoutMs = 15000) => new Promise(resolve => {
    let out = '', err = '';
    const started = Date.now();
    let child;
    try { child = spawn(file, args, { windowsHide: true }); }
    catch (e) { return resolve({ ok: false, error: String(e) }); }
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', d => { if (out.length < 65536) out += d; });   // P3 stdout 上限
    child.stderr.on('data', d => { if (err.length < 65536) err += d; });
    child.on('error', e => { clearTimeout(timer); resolve({ ok: false, error: String(e) }); });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ ok: code === 0, out: (out || err).trim(), ms: Date.now() - started });
    });
  });

  // 平台命名：win 随包 .exe；mac 首启 engines_boot 装无后缀 mac 二进制
  // （2026-12-08 修复：此前硬编码 .exe，Mac 上健康徽章永远报缺引擎）
  const en = n => n + (process.platform === 'win32' ? '.exe' : '');
  return Promise.all([
    run(resolver.pick(en('yt-dlp')), ['--ignore-config', '--version']),
    run(resolver.pick(en('gallery-dl')), ['--config-ignore', '--version']),
    run(resolver.pick(en('ffmpeg')), ['-version'], 10000)
  ]).then(([y, g, f]) => ({
    ytDlp: { ok: y.ok, version: (y.out || y.error || '').split('\n')[0], ms: y.ms },
    galleryDl: { ok: g.ok, version: (g.out || g.error || '').split('\n')[0], ms: g.ms },
    ffmpeg: { ok: f.ok, version: (f.out || '').split('\n')[0] || f.error }
  }));
}

module.exports = { runEngine };
