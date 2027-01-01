// V08-03a 截图/封面 OCR 进全文索引（单测，离线确定性；不启 PowerShell、不碰真实用户目录）：
//   ① normalizeOcrText 中文逐字空格合并/英文保空格/去空行/截断
//   ② available 平台能力（win32 可用 / 其他平台明确原因）
//   ③ WinOCR 脚本与参数拼装（纯 ASCII + UTF-8 结果文件回传）与 recognizeWin 注入
//   ④ 缓存：saveOcrResult/cachedOcrText；mtime/size 变了缓存失效；空文本缓存
//   ⑤ processImages：已缓存跳过/新图识别入库/单张失败不中断/limit 停/关闭直接跳过
//   ⑥ textindex 集成：OCR 文本作为图片正文进索引，关键词可搜（snippet 回显）；关闭后摘除不可搜
//   ⑦ 接线契约：settings.ocrOn 默认与白名单；main 接线 scheduleOcr/settings:setOcr；preload；设置页开关；IPC 基线 210
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};

(async () => {
  const O = require('../app/lib/ocr');
  const TI = require('../app/lib/textindex');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ocr-test-'));

  await t('① normalizeOcrText：CJK 逐字空格合并、英文/数字间空格保留、去空行与相邻重复行、截断 20000', async () => {
    assert.strictEqual(O.normalizeOcrText('字 幕 工 作 台 OCR 测 试 2026'), '字幕工作台 OCR 测试 2026');
    assert.strictEqual(O.normalizeOcrText('银河 独角兽\r\n\r\n银河 独角兽\r\n\r\n第二行  内容'), '银河独角兽\n第二行内容');
    assert.strictEqual(O.normalizeOcrText('hello   world 123'), 'hello world 123');
    assert.strictEqual(O.normalizeOcrText('（ 括 号 ） 里 的 字 。'), '（括号）里的字。');
    assert.strictEqual(O.normalizeOcrText(null), '');
    assert.strictEqual(O.normalizeOcrText('测 '.repeat(30000)).length, 20000);
  });

  await t('② available：win32 可用（winocr）；linux/darwin 明确不支持原因', async () => {
    assert.deepStrictEqual(O.available('win32'), { ok: true, engine: 'winocr' });
    const mac = O.available('darwin'); assert.strictEqual(mac.ok, false); assert.ok(/Windows/.test(mac.reason));
    assert.strictEqual(O.available('linux').ok, false);
    assert.strictEqual(O.isImage('a.PNG'), true); assert.strictEqual(O.isImage('a.jpg'), true); assert.strictEqual(O.isImage('a.mp4'), false);
  });

  await t('③ WinOCR 脚本/调用拼装：脚本纯 ASCII 且含关键 WinRT 调用；recognizeWin 注入并归一化；异常传播', async () => {
    const sc = O.buildWinOcrScript();
    for (const k of ['Windows.Media.Ocr.OcrEngine', 'Windows.Graphics.Imaging.BitmapDecoder', 'RecognizeAsync', 'KSOCR_OK', 'KSOCR_ERR', '$PathB64', '$OutB64']) assert.ok(sc.includes(k), '脚本含 ' + k);
    assert.ok(/^[\x00-\x7f]*$/.test(sc), '脚本纯 ASCII（PS5.1 读盘无编码坑）');
    let seen = null;
    const txt = await O.recognizeWin('C:\\x\\图 片.png', { invoke: async p => { seen = p; return '独 角 兽 shot'; } });
    assert.strictEqual(seen, 'C:\\x\\图 片.png'); assert.strictEqual(txt, '独角兽 shot');
    await assert.rejects(() => O.recognizeWin('x.png', { invoke: async () => { throw new Error('OCR 识别失败：boom'); } }), /boom/);
  });

  await t('④ 缓存：saveOcrResult → cachedOcrText 命中；图片 mtime/size 变更失效；空文本也缓存；meta 坏不崩', async () => {
    const ud = path.join(tmp, 'ud1');
    const img = path.join(tmp, 'shot.png'); fs.writeFileSync(img, 'png-bytes-1');
    const st = fs.statSync(img);
    assert.strictEqual(O.cachedOcrText(ud, img), null, '未识别前无缓存');
    const sv = O.saveOcrResult(ud, img, { text: '字 幕 工 作 台', engine: 'winocr', mtimeMs: st.mtimeMs, size: st.size });
    assert.strictEqual(sv.ok, true); assert.strictEqual(sv.chars, 5);
    const c = O.cachedOcrText(ud, img);
    assert.strictEqual(c, O.ocrTextPath(ud, img));
    assert.strictEqual(fs.readFileSync(c, 'utf8'), '字幕工作台');
    // 同大小改内容 + mtime 变化 → 失效
    await new Promise(r => setTimeout(r, 30));
    fs.writeFileSync(img, 'png-bytes-2'); fs.utimesSync(img, new Date(), new Date(Date.now() + 5000));
    assert.strictEqual(O.cachedOcrText(ud, img), null, '图片被改后旧缓存失效');
    // 空文本（图片无字）也缓存，避免每轮重复识别
    const img2 = path.join(tmp, 'blank.png'); fs.writeFileSync(img2, 'x');
    const s2 = fs.statSync(img2);
    O.saveOcrResult(ud, img2, { text: '   ', mtimeMs: s2.mtimeMs, size: s2.size });
    const c2 = O.cachedOcrText(ud, img2);
    assert.ok(c2 && fs.existsSync(c2)); assert.strictEqual(fs.readFileSync(c2, 'utf8'), '');
    // meta 损坏 → null 不抛
    fs.writeFileSync(O.ocrMetaPath(ud, img2), '{bad');
    assert.strictEqual(O.cachedOcrText(ud, img2), null);
    // 越界/不存在图片
    assert.strictEqual(O.cachedOcrText(ud, path.join(tmp, 'nope.png')), null);
  });

  await t('⑤ processImages：已缓存跳过、新图识别入库、失败不中断并计数、limit 截断、enabled=false 不跑', async () => {
    const ud = path.join(tmp, 'ud2');
    const mk = n => { const p = path.join(tmp, n); fs.writeFileSync(p, 'bytes-' + n); return p; };
    const a = mk('a.png'), b = mk('b.jpg'), c = mk('c.webp'), d = mk('d.png');
    const stA = fs.statSync(a);
    O.saveOcrResult(ud, a, { text: '已有缓存', mtimeMs: stA.mtimeMs, size: stA.size });
    const calls = [];
    const rec = async p => { calls.push(path.basename(p)); if (path.basename(p) === 'c.webp') throw new Error('decode failed'); return '识 别 ' + path.basename(p); };
    const r1 = await O.processImages({ images: [a, b, c, d], userData: ud, recognize: rec, limit: 10 });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.skipped, 1, 'a 已缓存跳过');
    assert.strictEqual(r1.processed, 2, 'b/d 识别成功（c 失败不中断）');
    assert.strictEqual(r1.failed, 1);
    assert.ok(!calls.includes('a.png'), '已缓存的图不再调用识别');
    assert.ok(r1.errors[0].reason.includes('decode failed'));
    assert.strictEqual(fs.readFileSync(O.cachedOcrText(ud, b), 'utf8'), '识别 b.jpg');
    assert.strictEqual(fs.readFileSync(O.cachedOcrText(ud, d), 'utf8'), '识别 d.png');
    assert.strictEqual(O.cachedOcrText(ud, c), null, '失败的不写缓存');
    // limit：新图 e/f 只处理 1 张
    const e = mk('e.png'), f = mk('f.png');
    let n = 0;
    const r2 = await O.processImages({ images: [e, f], userData: ud, recognize: async () => { n++; return 'x'; }, limit: 1 });
    assert.strictEqual(r2.processed, 1); assert.strictEqual(r2.stopped, true); assert.strictEqual(n, 1);
    // 关闭开关：不跑不报错
    let ran = false;
    const r3 = await O.processImages({ images: [f], userData: ud, enabled: false, recognize: async () => { ran = true; return 'x'; } });
    assert.strictEqual(r3.disabled, true); assert.strictEqual(ran, false); assert.strictEqual(r3.processed, 0);
    assert.strictEqual((await O.processImages({ images: [], userData: ud })).processed, 0);
  });

  await t('⑥ textindex 集成：OCR 文本作图片正文 → 关键词可搜且 snippet 回显；关闭 OCR 后重索引摘除不可搜', async () => {
    const ud = path.join(tmp, 'ud3');
    const dl = path.join(tmp, 'dl'); fs.mkdirSync(dl, { recursive: true });
    const img = path.join(dl, '封面截图.png'); fs.writeFileSync(img, 'fake-png');
    const st = fs.statSync(img);
    O.saveOcrResult(ud, img, { text: '银河独角兽出现在画面中央，字幕写着欢迎光临。', mtimeMs: st.mtimeMs, size: st.size });
    const idxFile = path.join(ud, 'text-index.json');
    const on = () => O.cachedOcrText(ud, img);
    TI.configure({ file: idxFile, driver: 'json', ocrDir: O.ocrDir(ud), ocrTextOf: on });
    const entries = [{ path: img, key: img, title: '封面截图.png', up: 'me' }];
    TI.reindex(entries);
    const hit = TI.search('独角兽');
    assert.strictEqual(hit.length, 1, 'OCR 里的关键词能搜到图片条目');
    assert.strictEqual(hit[0].path, img); assert.strictEqual(hit[0].title, '封面截图.png');
    assert.ok(hit[0].snippet.includes('银河独角兽'), 'snippet 回显 OCR 原文：' + hit[0].snippet);
    assert.strictEqual(TI.search('欢迎光临').length, 1);
    // 关闭 OCR：ocrTextOf 返回 null → 重索引摘除该 doc
    TI.configure({ file: idxFile, driver: 'json', ocrDir: O.ocrDir(ud), ocrTextOf: null });
    const r2 = TI.reindex(entries);
    assert.strictEqual(r2.removed >= 1, true, '关闭后旧 OCR 文档被摘除');
    assert.strictEqual(TI.search('独角兽').length, 0, '关闭 OCR 后搜不到');
    // 再开启：重新可见
    TI.configure({ file: idxFile, driver: 'json', ocrDir: O.ocrDir(ud), ocrTextOf: on });
    TI.reindex(entries);
    assert.strictEqual(TI.search('独角兽').length, 1, '重新开启后又能搜到');
    // 同名 .txt 存在时优先 .txt 而不是 OCR
    const img2 = path.join(dl, 'vidcover.png'); fs.writeFileSync(img2, 'x');
    fs.writeFileSync(path.join(dl, 'vidcover.txt'), '这是一段普通文稿，讲天文望远镜。');
    const s2 = fs.statSync(img2);
    O.saveOcrResult(ud, img2, { text: '这是OCR文字', mtimeMs: s2.mtimeMs, size: s2.size });
    TI.reindex([{ path: img2, key: img2, title: 'vidcover.png', up: 'me' }]);
    assert.strictEqual(TI.search('天文望远镜').length, 1, '同名 .txt 优先');
    assert.strictEqual(TI.search('OCR文字').length, 0, '有 .txt 时不采用 OCR 文本');
  });

  await t('⑦ 契约：settings.ocrOn 默认/白名单；main 接线；preload；设置页开关；IPC 基线 210 含 settings:setOcr', async () => {
    const st = src('app/lib/settings.js');
    assert.ok(/if \(data\.ocrOn === undefined\) data\.ocrOn = true; else data\.ocrOn = !!data\.ocrOn;/.test(st), 'configure 默认开 + 归一');
    assert.ok(/if \(p\.ocrOn !== undefined\) p\.ocrOn = !!p\.ocrOn;/.test(st), 'set 归一');
    assert.ok(/'wereadEnabled', 'ocrOn', 'diarizeOn', 'ui'/.test(st), 'PUBLIC_KEYS 含 ocrOn');
    const main = src('app/main.js');
    assert.ok(main.includes("require('./lib/ocr')"), 'main require ocr');
    assert.ok(/ocrDir: ocr\.ocrDir\(userData\), ocrTextOf:/.test(main), 'textindex.configure 注入 ocrDir + ocrTextOf（受 ocrOn 控制）');
    assert.ok(/const scheduleOcr = \(r, images\) =>/.test(main), 'main 定义 scheduleOcr');
    assert.ok(/ocr\.processImages\(\{ images, userData, enabled: true, recognize: p => ocr\.recognizeWin\(p\)/.test(main), 'OCR 队列调用');
    assert.ok(/ipcMain\.handle\('settings:setOcr'/.test(main), 'main 注册 settings:setOcr');
    const pre = src('app/preload.js');
    assert.ok(/settingsSetOcr: \(on\) => ipcRenderer\.invoke\('settings:setOcr', \{ on \}\)/.test(pre), 'preload settingsSetOcr');
    const html = src('app/index.html');
    assert.ok(/id="ocrChk"[^>]*onchange="saveOcr\(this\.checked\)"/.test(html), '设置页 OCR 开关');
    const ui = src('app/ui.js');
    assert.ok(/async function saveOcr\(on\)/.test(ui), 'UI saveOcr');
    assert.ok(/_setChk\('ocrChk', s\.ocrOn !== false\)/.test(ui), 'UI 回填开关状态');
    const base = src('_tools/ipc_channels_baseline.txt').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    assert.ok(base.includes("settings:setOcr'"), '基线含 settings:setOcr');
    assert.strictEqual(base.length, 241, '基线总数 220 + 阅读器 8 通道 + 评论 1 + 手机访问 4 + 同步 3）');
    // OCR 模块不联网、不引 electron
    const oc = src('app/lib/ocr.js');
    assert.ok(!/require\('electron'\)|https?:\/\//.test(oc), 'ocr.js 零网络零 electron');
  });

  console.log('\n' + pass + '/' + (pass + fail) + ' 通过');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})();
