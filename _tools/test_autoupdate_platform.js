// autoupdate 平台感知 LIVE 实测（真联网 checkAll + 真 Windows where.exe 探测）。
// 2026-12-11 第三批拆分：确定性 mock 用例已移 _tools/test_autoupdate_unit.js 进阻断集；
// 本文件只留必须联网/真平台的用例，手动跑，永不阻断发布（docs/TESTING.md 登记 live）。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function ok(name, fn) { return Promise.resolve().then(fn).then(() => { console.log('  PASS', name); pass++; }).catch(e => { console.log('  FAIL', name, '::', e.message); fail++; }); }
const WHERE = 'C:\\Windows\\System32\\where.exe';

async function main() {
  const orig = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  delete require.cache[require.resolve('../app/lib/autoupdate.js')];
  const au = require('../app/lib/autoupdate.js');

  if (fs.existsSync(WHERE)) {
    await ok('localVersion(mac) 负例：只装了 yt-dlp.exe 时探测为 null', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'au-mac-'));
      fs.copyFileSync(WHERE, path.join(tmp, 'yt-dlp.exe'));
      au.configure({ binDir: tmp });
      assert.strictEqual(await au.localVersion('yt-dlp'), null);
      fs.rmSync(tmp, { recursive: true, force: true });
      au.configure({ binDir: os.tmpdir() });
    });
  } else {
    console.log('  SKIP where.exe 用例（非 Windows 宿主）');
  }
  await ok('checkAll(mac) LIVE：yt-dlp + gallery-dl + ffmpeg 条目、mac 资产、带 sha256', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'au-live-mac-'));
    au.configure({ binDir: tmp });
    const list = await au.checkAll();
    const y = list.find(u => u.engine === 'yt-dlp');
    const g = list.find(u => u.engine === 'gallery-dl');
    const f = list.find(u => u.engine === 'ffmpeg');
    assert.ok(y && /yt-dlp_macos$/.test(y.url), 'yt-dlp url=' + (y && y.url));
    assert.strictEqual(y.stable.sha256, '', 'mac 不得继承 .exe 清单哈希');
    assert.ok(g && /gallery-dl-macos(-x64|-arm64)?$/.test(g.url), 'gallery-dl url=' + (g && g.url));
    assert.ok(/^[0-9a-f]{64}$/.test(g.stable.sha256 || ''), 'gallery-dl mac 需带 manifest sha256');
    assert.ok(f && /^[0-9a-f]{64}$/.test(f.stable.sha256 || ''), 'ffmpeg mac 需带 manifest sha256');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  Object.defineProperty(process, 'platform', { value: orig });
  delete require.cache[require.resolve('../app/lib/autoupdate.js')];
  const auWin = require('../app/lib/autoupdate.js');
  const tmpWin = fs.mkdtempSync(path.join(os.tmpdir(), 'au-win-'));
  auWin.configure({ binDir: tmpWin });
  await ok('checkAll(win) LIVE：两引擎 .exe 条目、无 ffmpeg 卡', async () => {
    const list = await auWin.checkAll();
    assert.strictEqual(list.length, 2, '实得 ' + list.length);
    assert.ok(list.every(u => /\.exe$/.test(u.url)), list.map(u => u.url).join(' | '));
    assert.ok(!list.some(u => u.engine === 'ffmpeg'));
  });
  fs.rmSync(tmpWin, { recursive: true, force: true });

  // engine-stable.json 在姊妹仓库 fetchie-rules，不在 Keepsake 仓库内：本地有才验，无则跳过
  // （旧版硬读外部路径，CI/新克隆必红——过期变红的根因之一）
  const stablePath = path.join(__dirname, '../..', '_rules-work/fetchie-rules/engine-stable.json');
  if (fs.existsSync(stablePath)) {
    await ok('engine-stable.json：bili-probe 兜底条目为真实构建', () => {
      const j = JSON.parse(fs.readFileSync(stablePath, 'utf8'));
      for (const k of ['bili-probe-macos-x64', 'bili-probe-macos-arm64']) {
        assert.ok(/^[0-9a-f]{64}$/.test(j[k].sha256 || ''), k + ' sha256 真实');
        assert.ok(/\/releases\/download\/v\d+\.\d+\.\d+\//.test(j[k].url || ''), k + ' 定版直链');
      }
    });
  } else {
    console.log('  SKIP engine-stable.json 用例（姊妹仓库不在本机）');
  }

  console.log(`\n=== 结果：${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error('脚本异常:', e); process.exit(2); });
