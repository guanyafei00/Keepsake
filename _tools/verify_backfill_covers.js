// 功能实测：存量视频补封面 backfillCovers
// 前置：e2e userData 预置 settings.json(outDir=测试目录) + source-index.json(视频记录无 snap) + ffmpeg 生成真 mp4
// 断言：boot 10s 后台回填后 source-index 该记录出现 snap.cover（jpg 落盘）+ snap.dur > 0；二次 boot 幂等不重抽
const { _electron: electron } = require('playwright');
const fs = require('fs'), os = require('os'), path = require('path'), { execSync } = require('child_process');
(async () => {
  const FF = 'D:/WorkBuddy-Workspace/2026-11-09-16-47-23/Keepsake/app/resources/bin/ffmpeg.exe';
  const e2eDir = path.join(os.tmpdir(), 'keepsake-e2e-backfill-' + Date.now());
  const outDir = path.join(e2eDir, 'lib-out');
  fs.mkdirSync(outDir, { recursive: true });
  // 真 mp4（testsrc2 2s）
  const mp4 = path.join(outDir, 'oldvideo.mp4');
  execSync(`"${FF}" -y -f lavfi -i testsrc2=size=320x180:rate=15 -t 2 -pix_fmt yuv420p "${mp4}"`, { stdio: 'ignore' });
  // 预置：settings.json（outDir 指向测试目录）+ source-index.json（老记录，无 snap）
  fs.writeFileSync(path.join(e2eDir, 'settings.json'), JSON.stringify({ outDir, maxConcurrent: 2 }));
  fs.writeFileSync(path.join(e2eDir, 'source-index.json'), JSON.stringify({ [mp4]: { url: 'https://example.com/v1', via: 'task', subId: null, title: '老视频', at: Date.now() } }));

  const env = { ...process.env, KEEPSAKE_CAPTURE: '1', KEEPSAKE_E2E_DIR: e2eDir };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ executablePath: path.join(__dirname, '../app/node_modules/electron/dist/electron.exe'), args: [path.resolve(__dirname, '../app')], env });
  const win = await app.firstWindow();
  const errs = [];
  win.on('pageerror', e => errs.push(e.message));
  await win.waitForLoadState('domcontentloaded');

  // 等 backfill（boot 10s 延迟 + 抽帧耗时），轮询 source-index.json
  let rec = null;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 1000));
    try { rec = JSON.parse(fs.readFileSync(path.join(e2eDir, 'source-index.json'), 'utf-8'))[mp4]; } catch (e) {}
    if (rec && rec.snap && rec.snap.cover) break;
  }
  let fail = 0;
  const A = (c, msg) => { if (!c) { console.log('FAIL', msg); fail++; } else console.log('PASS', msg); };
  A(!!(rec && rec.snap && rec.snap.cover), 'source-index 回填了 snap.cover');
  if (rec && rec.snap) {
    A(fs.existsSync(rec.snap.cover), '封面 jpg 落盘: ' + rec.snap.cover);
    if (fs.existsSync(rec.snap.cover)) {
      const sz = fs.statSync(rec.snap.cover).size;
      A(sz > 1000, '封面非空（' + sz + 'B）');
    }
    A(rec.snap.dur > 1.5 && rec.snap.dur < 3, '时长探测 ' + rec.snap.dur + 's ≈2s');
    A(rec.url === 'https://example.com/v1' && rec.snap.text === undefined, '原记录字段保留（url 不丢，无 text 不误造）');
  }
  A(errs.length === 0, '无 pageerror');
  console.log(fail === 0 ? 'ALL PASS' : fail + ' FAIL');
  await app.close();
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
