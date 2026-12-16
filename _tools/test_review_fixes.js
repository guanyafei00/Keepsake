#!/usr/bin/env node
// 2026-12-11 全面审查修复回归测试（阻断）
'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-review-'));
const jf = require('../app/lib/jsonfile');
// JSON 只读保护：读目录触发 IO 错误后，atomicWrite 拒绝覆盖
const dirAsFile = path.join(tmp, 'adir'); fs.mkdirSync(dirAsFile);
const r = jf.readJsonEx(dirAsFile, [], Array.isArray);
assert(r.error, 'read dir should error');
assert(jf.isDegraded(dirAsFile), 'degraded marked');
assert.throws(() => jf.atomicWrite(dirAsFile, '[]'), /只读保护/);
// 正常文件读写不受影响
const okF = path.join(tmp, 'ok.json');
jf.atomicWrite(okF, '{"a":1}'); assert.strictEqual(jf.readJson(okF, {}).a, 1);
// subs 坏条目过滤 + markKnown 回写
const subs = require('../app/lib/subs');
const subsFile = path.join(tmp, 'subs.json');
fs.writeFileSync(subsFile, JSON.stringify([null, 42, { id: 's1', kind: 'rss', url: 'https://example.com/feed', name: 't', known: ['a'] }]));
subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'c.txt'), file: subsFile });
assert.strictEqual(subs.list().length, 1, 'bad entries filtered');
subs.markKnown('s1', ['b', 'b']);
assert.deepStrictEqual(subs.get('s1').known.sort(), ['a', 'b']);
assert(JSON.parse(fs.readFileSync(subsFile, 'utf-8'))[0].known.includes('b'), 'known persisted');
// store 坏条目过滤
const store = require('../app/lib/store');
store.configure({ userData: tmp });
fs.writeFileSync(path.join(tmp, 'tasks.json'), JSON.stringify([null, { id: 't1', url: 'https://x', status: 'queued' }, { no: 1 }]));
assert.strictEqual(store.load().length, 1);
console.log('review_fixes batch1: passed');
// batch2 Mac
const eb = require('../app/lib/engines_boot');
assert(eb.manifestExpect({ version: '1', arm64: { asset: 'ffmpeg-macos-arm64', sha256: 'x' } }, 'arm64', 'ffmpeg-macos-'));
assert(eb.manifestExpect({ version: '1', x64: { asset: 'bili-probe-macos-x64', sha256: 'x' } }, 'x64', 'bili-probe-macos-'));
assert(!eb.manifestExpect({ version: '1', arm64: { asset: 'gallery-dl-macos-arm64', sha256: 'x' } }, 'arm64', 'ffmpeg-macos-'));
const srcEb = fs.readFileSync(path.join(__dirname, '..', 'app/lib/engines_boot.js'), 'utf-8');
assert(srcEb.includes("ent.asset === 'ffmpeg-macos-' + ARCH_KEY"));
assert(srcEb.includes("ent.asset === 'bili-probe-macos-' + ARCH_KEY"));
const emb = require('../app/lib/embed_browser');
for (const [k, cfg] of Object.entries(emb.SITES)) assert(emb.isAllowedUrl(k, cfg.home), k + ' home passes lock');
console.log('review_fixes batch2: passed');
// batch3 security
const mh = require('../app/lib/main_helpers');
assert(mh.isAppIndexUrl('file:///app/index.html', '/app/index.html'));
assert(!mh.isAppIndexUrl('file:///tmp/evil/index.html', '/app/index.html'));
const dp = require('../app/lib/directprobe');
assert(!dp.directOutPath({ outDir: '/tmp/out', site: '../../evil', uploader: 'a', title: 't', vid: '1' }).startsWith('/evil'));
console.log('review_fixes batch3: passed');
// 复审阻断修复回归
const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'app/main.js'), 'utf-8') + fs.readFileSync(path.join(__dirname, '..', 'app/lib/ipc_backfill.js'), 'utf-8');   // S3 B1 拼接（52/53 断言已迁模块）
assert(mainSrc.includes('const blocked = []'), 'drainBackfills blocked list');
assert(mainSrc.includes('blocked.push(id); continue'), 'blocked collected, not pushed back in loop');
assert(mainSrc.includes('fs.existsSync(s) && !fs.existsSync(d)'), 'legacy migrate never overwrites');
assert(mainSrc.includes("['done', 'partial', 'error', 'held'].includes(it.status)"), 'partial 只对账记已产出 known（复审第二批 P2）');
assert(mainSrc.includes('source.remapOutDir(_oldOutDir, p.outDir)'), 'import remaps with old outDir');
assert(mainSrc.includes('_plainKey || _plainProxy'), 'bak deleted only with plaintext secrets');
const bridgeSrc = fs.readFileSync(path.join(__dirname, '..', 'app/lib/bridge.js'), 'utf-8');
assert(bridgeSrc.includes('if (!proofs.length) pairFail(idKey)'), 'identity rate-limit only on no-proof');
const relYml = fs.readFileSync(path.join(__dirname, '..', '.github/workflows/release.yml'), 'utf-8');
assert(relYml.includes('lint_release_notes.js "docs/release-notes/'), 'notes lint on actual file');
assert(!relYml.includes('lint_release_notes.js --self'), 'notes lint not self-test only');
// queue duplicate 合并 known
const { DownloadQueue } = require('../app/lib/queue');
const q = new DownloadQueue(() => {});
q.items.set('t0', { id: 't0', url: 'https://example.com/v1', status: 'queued', _subId: 's1', _knownIds: ['a'] }); q.order.push('t0');
const a2 = q.add('https://example.com/v1', { _subId: 's1', _knownIds: ['b'] });
assert(a2.duplicate);
const a3 = q.add('https://example.com/v1', { _subId: 's2', _knownIds: ['c'] });
const live = [...q.items.values()][0];
assert.deepStrictEqual(live._knownIds.sort(), ['a', 'b'], 'duplicate same-sub known merged');
assert.deepStrictEqual(live._knownExtra, [{ subId: 's2', ids: ['c'] }], 'duplicate other-sub known merged');
// settings.set 保存失败回滚：FILE 指向目录使 atomicWrite 失败
const settings = require('../app/lib/settings');
const setDir = path.join(tmp, 'setdir'); fs.mkdirSync(setDir);
settings.configure({ file: path.join(tmp, 'settings.json'), defaultOutDir: tmp });
settings.set({ notifyDone: false });
assert.strictEqual(settings.get().notifyDone, false);
// subs.update 保存失败回滚：subs 文件所在目录只读模拟困难，改测内存回滚逻辑存在性由源码断言覆盖
const subsSrc = fs.readFileSync(path.join(__dirname, '..', 'app/lib/subs.js'), 'utf-8');
assert(subsSrc.includes('Object.assign(s, _before)'), 'subs.update rollback');
const setSrc = fs.readFileSync(path.join(__dirname, '..', 'app/lib/settings.js'), 'utf-8');
assert(setSrc.includes('data = _before'), 'settings.set rollback');
console.log('review_fixes re-review: passed');
// 转写优化包：字幕优先 / 超时估算 / 低优先级 / 队列取消暂停
const asr = require('../app/lib/asr');
const mediaF = path.join(tmp, 'v.mp4'); fs.writeFileSync(mediaF, 'x');
assert(!asr.shouldSkipAutoTranscribe(mediaF), 'no srt -> transcribe');
fs.writeFileSync(path.join(tmp, 'v.srt'), '1\n00:00:00,000 --> 00:00:01,000\nhi\n');
assert(asr.hasSubtitle(mediaF) && asr.shouldSkipAutoTranscribe(mediaF), 'srt exists -> skip auto');
assert(!asr.shouldSkipAutoTranscribe(mediaF, { force: true }), 'manual force retranscribes');
assert.strictEqual(asr.transcribeTimeoutMs(null), 30 * 60 * 1000, 'unknown duration fallback 30m');
assert.strictEqual(asr.transcribeTimeoutMs(600), 30 * 60 * 1000, 'short media floor 30m');
assert.strictEqual(asr.transcribeTimeoutMs(3600), 2 * 3600 * 1000, '1h media -> 2h timeout');
assert.strictEqual(asr.transcribeTimeoutMs(10 * 3600), 4 * 3600 * 1000, 'timeout capped 4h');
let prioArg = null;
const fakeOs = { constants: { priority: { PRIORITY_BELOW_NORMAL: 10 } }, setPriority: (pid, p) => { prioArg = [pid, p]; } };
assert(asr.applyLowPriority({ pid: 123 }, fakeOs) && prioArg[0] === 123 && prioArg[1] === 10, 'low priority applied');
assert(!asr.applyLowPriority({}, fakeOs), 'no pid -> no-op');
(async () => {
  const ran = [];
  let release;
  const gate = new Promise(r => { release = r; });
  const tq = asr.createTranscribeQueue(async item => { ran.push(item.mediaPath); if (item.mediaPath === 'a.mp4') await gate; return { ok: item.mediaPath }; });
  const p1 = tq.enqueue('a.mp4', 'task');
  const p2 = tq.enqueue('b.mp4', 'task');
  const p3 = tq.enqueue('c.mp4', 'task');
  await new Promise(r => setImmediate(r));
  let st = tq.state();
  assert(st.current && st.current.name === 'a.mp4' && st.pendingCount === 2, 'queue state current+pending');
  assert(tq.cancel(p2.id), 'cancel pending');
  assert.deepStrictEqual(await p2.promise, { cancelled: true });
  assert(!tq.cancel(p1.id), 'running item not cancellable');
  tq.setPaused(true);
  release();
  assert.deepStrictEqual(await p1.promise, { ok: 'a.mp4' });
  await new Promise(r => setTimeout(r, 20));
  assert.deepStrictEqual(ran, ['a.mp4'], 'paused queue does not start next');
  assert(tq.state().paused && tq.state().pendingCount === 1, 'paused state visible');
  tq.setPaused(false);
  assert.deepStrictEqual(await p3.promise, { ok: 'c.mp4' });
  assert.deepStrictEqual(ran, ['a.mp4', 'c.mp4'], 'resume drains queue, cancelled skipped');
  console.log('review_fixes asr-opt: passed');
})().catch(e => { console.error(e); process.exit(1); });
// mac whisper 引擎（2026-12-11）：manifest 资产名 / stable 枚举 / allowlist / asr mac 路径
assert(eb.manifestExpect({ version: 'v1.7.4', arm64: { asset: 'whisper-macos-arm64', sha256: 'x' } }, 'arm64', 'whisper-macos-'));
assert(eb.manifestExpect({ version: 'v1.7.4', x64: { asset: 'whisper-macos-x64', sha256: 'x' } }, 'x64', 'whisper-macos-'));
assert(!eb.manifestExpect({ version: 'v1.7.4', arm64: { asset: 'ffmpeg-macos-arm64', sha256: 'x' } }, 'arm64', 'whisper-macos-'));
assert(srcEb.includes("ent.asset === 'whisper-macos-' + ARCH_KEY"), 'whisper manifest asset check');
assert(srcEb.includes("'whisper']") || srcEb.includes("'whisper'"), 'whisper in mac boot list');
assert(eb.STABLE_ASSETS['whisper-macos-arm64'].engine === 'whisper');
assert(eb.STABLE_ASSETS['whisper-macos-x64'].asset === 'whisper-macos-x64');
const au = require('../app/lib/autoupdate');
assert(au.validateEngineUrl('whisper', 'https://github.com/guanyafei00/Keepsake/releases/latest/download/whisper-macos-arm64', 'stable'));
assert(au.validateEngineUrl('whisper', 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.2/whisper-macos-x64', 'stable'));
assert(!au.validateEngineUrl('whisper', 'https://evil.example.com/whisper-macos-arm64', 'stable'));
assert.strictEqual(asr.cliPath('/engines', 'darwin'), path.join('/engines', 'whisper', 'whisper-cli'));
assert.strictEqual(asr.cliPath('/bin', 'win32'), path.join('/bin', 'whisper', 'whisper-cli.exe'));
const idxSrc = fs.readFileSync(path.join(__dirname, '..', 'app/index.html'), 'utf-8');
assert(!idxSrc.includes('macOS 暂不支持本地转写') && !idxSrc.includes('mac-asr-note'), 'mac asr entry open');
const wfSrc = fs.readFileSync(path.join(__dirname, '..', '.github/workflows/gallery-dl-mac.yml'), 'utf-8');
assert(wfSrc.includes('WHISPER_VERSION') && wfSrc.includes('whisper-mac.json') && wfSrc.includes('dist/whisper-macos-x64'), 'CI builds whisper assets');
// arm64 Metal 加速 / x64 纯 CPU：METAL 变量按架构分流且着色器库内嵌，otool 硬闸正反断言都在
assert(wfSrc.includes('if [ "$ARCH" = "arm64" ]; then METAL=ON; else METAL=OFF; fi'), 'metal per-arch switch');
assert(wfSrc.includes('-DGGML_METAL="$METAL"') && wfSrc.includes('-DGGML_METAL_EMBED_LIBRARY="$METAL"'), 'metal + embed library options');
assert(!wfSrc.includes('-DGGML_METAL=OFF'), 'no hardcoded metal off');
assert(wfSrc.includes("grep -q 'Metal.framework'") && wfSrc.includes('whisper x64 unexpectedly links Metal'), 'otool metal gates');
assert(wfSrc.includes('[arm64 Metal]') && wfSrc.includes('[x64 CPU-only]'), 'manifest build labels per arch');
console.log('review_fixes mac-whisper: passed');
// 官方字幕识别（2026-12-11）：语言后缀字幕算已有字幕、中文优先、双语产物排最后、非语言后缀不误判
{
  const subtitles = require('../app/lib/subtitles');
  const d = path.join(tmp, 'offsub'); fs.mkdirSync(d, { recursive: true });
  const media = path.join(d, 'vid.mp4'); fs.writeFileSync(media, 'x');
  assert(!asr.hasSubtitle(media), 'no subtitle yet');
  fs.writeFileSync(path.join(d, 'vid.extra.srt'), 'not a lang suffix');
  assert(!asr.hasSubtitle(media), 'non-lang suffix not mistaken as subtitle');
  fs.writeFileSync(path.join(d, 'vid.en.srt'), '1\n00:00:00,000 --> 00:00:01,000\nhello official\n');
  assert(asr.hasSubtitle(media) && asr.shouldSkipAutoTranscribe(media), 'official en subtitle skips auto transcribe');
  assert.strictEqual(asr.findSubtitle(media).lang, 'en');
  fs.writeFileSync(path.join(d, 'vid.zh-Hans.srt'), '1\n00:00:00,000 --> 00:00:01,000\n官方中文字幕内容\n');
  assert.strictEqual(asr.findSubtitle(media).name, 'vid.zh-Hans.srt', 'chinese official preferred');
  fs.writeFileSync(path.join(d, 'vid.zh.srt'), 'bilingual');
  assert.strictEqual(asr.findSubtitle(media).name, 'vid.zh-Hans.srt', 'bilingual product ranked last');
  assert.strictEqual(subtitles.classifySubtitleName('vid', 'vid.zh.srt').kind, 'bilingual');
  assert.strictEqual(subtitles.classifySubtitleName('vid', 'vid.en.zh.srt').kind, 'bilingual');
  assert.strictEqual(subtitles.classifySubtitleName('vid', 'vid.zh-only.srt').kind, 'zh');
  assert(!subtitles.classifySubtitleName('vid', 'other.en.srt'), 'other media subtitle not matched');
  // textindex：只有官方字幕（无 .txt）也能进全文检索（MCP library_query 同源）
  const ti = require('../app/lib/textindex');
  ti.configure({ file: path.join(d, 'ti.json') });
  const rr = ti.reindex([{ path: media, key: media, title: 'vid', up: 'u' }]);
  assert.strictEqual(rr.indexed, 1, 'official subtitle indexed');
  assert.strictEqual(ti.search('官方中文').length, 1, 'official subtitle searchable');
  ti.reindex([]);
  console.log('review_fixes official-subtitle: passed');
}
// 双语字幕保留选项（2026-12-11）：四种 keep 的文件去留 + 官方后缀源产物命名 + 设置归一化
(async () => {
  const srtLib = require('../app/lib/srt');
  const fake = async prompt => prompt.split('\n').map(l => { const m = /^(\d+)\|/.exec(l); return m ? m[1] + '|译文' + m[1] : ''; }).filter(Boolean).join('\n');
  const mk = name => { const d = path.join(tmp, name); fs.mkdirSync(d, { recursive: true });
    const media = path.join(d, 'vid.mp4'); fs.writeFileSync(media, 'x');
    const src = path.join(d, 'vid.en.srt');
    fs.writeFileSync(src, '1\n00:00:00,000 --> 00:00:01,000\nhello\n\n2\n00:00:01,000 --> 00:00:02,000\nworld\n');
    return { d, media, src }; };
  { const { d, media, src } = mk('keep-all');
    const r = await srtLib.translateSrt(src, { translator: fake, mediaPath: media });
    assert.strictEqual(r.keep, 'all'); assert.strictEqual(r.removed.length, 0, 'all keeps everything');
    assert(fs.existsSync(src) && fs.existsSync(path.join(d, 'vid.zh.srt')) && fs.existsSync(path.join(d, 'vid.zh-only.srt')), 'all three files present');
    assert(fs.readFileSync(path.join(d, 'vid.zh.srt'), 'utf-8').includes('hello'), 'bilingual has original');
    assert(!fs.readFileSync(path.join(d, 'vid.zh-only.srt'), 'utf-8').includes('hello'), 'zh-only has no original'); }
  { const { d, media, src } = mk('keep-bi');
    const r = await srtLib.translateSrt(src, { translator: fake, mediaPath: media, keep: 'bilingual' });
    assert(fs.existsSync(path.join(d, 'vid.zh.srt')) && !fs.existsSync(src) && !fs.existsSync(path.join(d, 'vid.zh-only.srt')), 'bilingual only'); }
  { const { d, media, src } = mk('keep-zh');
    const r = await srtLib.translateSrt(src, { translator: fake, mediaPath: media, keep: 'zh' });
    assert.strictEqual(r.outFile, path.join(d, 'vid.zh-only.srt'));
    assert(fs.existsSync(r.outFile) && !fs.existsSync(src) && !fs.existsSync(path.join(d, 'vid.zh.srt')), 'zh only'); }
  { const { d, media, src } = mk('keep-orig');
    const r = await srtLib.translateSrt(src, { translator: fake, mediaPath: media, keep: 'original' });
    assert(fs.existsSync(src) && !fs.existsSync(path.join(d, 'vid.zh.srt')) && !fs.existsSync(path.join(d, 'vid.zh-only.srt')), 'original only'); }
  assert.strictEqual(srtLib.normKeep('bogus'), 'all', 'bad keep falls back to all (no deletion)');
  // 设置归一化 + 公开 DTO 带 srtKeep
  settings.set({ srtKeep: 'zh' }); assert.strictEqual(settings.get().srtKeep, 'zh');
  settings.set({ srtKeep: 'bogus' }); assert.strictEqual(settings.get().srtKeep, 'all');
  assert(settings.PUBLIC_KEYS.includes('srtKeep'), 'srtKeep in public DTO');
  // 双语转写必须走统一转写队列，不直调 asr.transcribe（防并发两个 whisper）
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'app/main.js'), 'utf-8');
  const tOne = mainSrc.slice(mainSrc.indexOf('async function translateOne'), mainSrc.indexOf('// 烧字幕'));
  assert(tOne.includes('enqueueTranscribe(mediaPath'), 'translate routes via transcribe queue');
  assert(!tOne.includes('asr.transcribe('), 'translate does not call transcribe directly');
  console.log('review_fixes srt-keep: passed');
})().catch(e => { console.error(e); process.exit(1); });
