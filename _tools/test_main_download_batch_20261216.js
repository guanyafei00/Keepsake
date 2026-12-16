#!/usr/bin/env node
// 2026-12-16 主进程/下载批回归：
// 1) runGapBackfill 走 guest-first 入口不绕过保号；
// 2) MCP 配置生成：Codex TOML JSON.stringify 转义、Claude Code
//    单引号转义 + -s user；
// 3) download_source auto 死/慢直连降序、pagesCandidates jsdelivr
//    多域名（细项在 app/test/download_source.test.js，此处冒烟）；
// 4) 公开收藏夹条目本体游客态下载：入队标记、queue 不带 cookies、
//    失败回落登录态一次，私密/作者订阅不变。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf-8') + fs.readFileSync(path.join(ROOT, 'app/lib/ipc_mcp.js'), 'utf-8');   // S3 B6：mcp 域已迁模块
const bfSrc = fs.readFileSync(path.join(ROOT, 'app/lib/ipc_backfill.js'), 'utf-8');   // S3 B1 回溯段已迁模块
const queueSrc = fs.readFileSync(path.join(ROOT, 'app/lib/queue.js'), 'utf-8');
const subs = require(path.join(ROOT, 'app/lib/subs'));
const ds = require(path.join(ROOT, 'app/lib/download_source'));
const queueMod = require(path.join(ROOT, 'app/lib/queue'));

let pass = 0, fail = 0;
function T(name, fn) {
  try { fn(); pass++; console.log('PASS | ' + name); }
  catch (e) { fail++; console.log('FAIL | ' + name + ' - ' + (e && e.stack || e)); }
}

T('runGapBackfill 走 guest-first 入口（不直调 fetchViaGdl 绕过保号）', () => {
  const seg = bfSrc.slice(bfSrc.indexOf('async function runGapBackfill'), bfSrc.indexOf('function registerIpc'));   // S3 B1
  assert.ok(seg.includes('subs.fetchCollectionGuestFirst(real, fetchUrl, 200, subs.fetchViaGdl)'), 'guest-first 入口');
  assert.ok(!/fetchViaGdl\(real\.url/.test(seg), '不得直调 fetchViaGdl(real.url)');
  assert.ok(seg.includes('subs.validatedFetchUrl(real)'), 'URL 复检');
  assert.ok(seg.includes('_guestDownload: subs.shouldGuestDownload(real)'), '断档任务带游客标记');
});

T('MCP 配置：Codex TOML 用 JSON.stringify、Claude Code 单引号转义 + -s user', () => {
  const seg = mainSrc.slice(mainSrc.indexOf("ipcMain.handle('mcp:conf'"), mainSrc.indexOf("ipcMain.handle('mcp:recent'"));
  assert.ok(mainSrc.includes('JSON.stringify(exe)'), 'TOML JSON.stringify 转义');
  assert.ok(!seg.includes('tomlPath'), '旧手动反斜杠转义已移除');
  assert.ok(mainSrc.includes('claude mcp add -s user keepsake'), '-s user 用户级');
  assert.ok(mainSrc.includes('isWin ? exe.replace'), 'win PowerShell/POSIX 分支转义');
  // 转义语义实证：含单引号/空格/$ 的路径生成后单引号成对闭合
  const exe = "/Users/o'brien/My Apps/$Keepsake";
  const cmd = "claude mcp add -s user keepsake -e KEEPSAKE_MCP=1 -- '" + exe.replace(/'/g, "'\\''") + "'";
  assert.strictEqual(cmd, "claude mcp add -s user keepsake -e KEEPSAKE_MCP=1 -- '/Users/o'\\''brien/My Apps/$Keepsake'");
  assert.strictEqual(JSON.stringify('C:\\Users\\a"b\\Keepsake.exe'), '"C:\\\\Users\\\\a\\"b\\\\Keepsake.exe"');
});

T('download_source auto 健康选源冒烟', () => {
  ds._resetHealthForTest();
  ds.recordFailure('');
  const c = ds.candidates('https://github.com/a/b/x.zip', undefined, 'auto');
  assert.notStrictEqual(c[0], 'https://github.com/a/b/x.zip', '死直连不居首');
  const pu = 'https://guanyafei00.github.io/fetchie-rules/update.json';
  assert.ok(ds.pagesCandidates(pu, 'auto').length >= 4, 'Pages 多 CDN 候选');
  ds._resetHealthForTest();
});

T('shouldGuestDownload 矩阵：公开夹标记，私密/作者不标记', () => {
  const g = subs.shouldGuestDownload;
  assert.strictEqual(g({ kind: 'bili-favorites' }), false, 'B站本体不游客防降画质');
  assert.strictEqual(g({ kind: 'bili-favorites', accessMode: 'guest' }), false, 'B站本体不游客防降画质');
  assert.strictEqual(g({ kind: 'bili-favorites', accessMode: 'auth' }), false, '坐实私密不游客');
  assert.strictEqual(g({ kind: 'bili-collection' }), false, 'B站合集本体不游客');
  assert.strictEqual(g({ kind: 'youtube-playlist', subtype: 'playlist' }), true);
  assert.strictEqual(g({ kind: 'youtube-playlist', subtype: 'watchlater' }), false);
  assert.strictEqual(g({ kind: 'bili-watchlater' }), false);
  assert.strictEqual(g({ kind: 'gdl', gdlForm: 'pinterest-board' }), true);
  assert.strictEqual(g({ kind: 'gdl' }), false, '作者订阅不变');
  assert.strictEqual(g({ kind: 'bilibili' }), false, '作者订阅不变');
  assert.strictEqual(g({ kind: 'x', gdlForm: 'x-bookmarks', manualOnly: true }), false);
  assert.strictEqual(g(null), false);
});

T('订阅入队标记覆盖六处 + 重启恢复透传', () => {
  const marks = (mainSrc + bfSrc).match(/_guestDownload: subs\.shouldGuestDownload\(real\)/g) || [];
  assert.strictEqual(marks.length, 6, '检查逐条/gdl段/回溯gdl/回溯x/回溯逐条/断档 六处，实际 ' + marks.length);
  assert.ok(mainSrc.includes('_guestDownload: raw._guestDownload, _guestFallbackUsed: raw._guestFallbackUsed'), 'restore 透传');
});

// queue 行为：临时目录配 cookie + pixiv cfg，stopNew 防真 spawn
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-guest-dl-'));
const cookieFile = path.join(tmp, 'cookies.txt');
fs.writeFileSync(cookieFile, '.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tx\n');
fs.writeFileSync(path.join(tmp, 'gdl-pixiv.json'), '{}');
queueMod.configure({ binDir: tmp, cookiePath: cookieFile, outDir: tmp, userDataDir: tmp, enginesDir: tmp });
queueMod.setCookieBrowser('');

T('queue 游客任务 buildArgs 不带 cookies/token，回落后带', () => {
  const q = new queueMod.DownloadQueue(() => {});
  q.stopNew = true;
  const yt = q.add('https://www.bilibili.com/video/BV1xx411c7mD', { engine: 'yt-dlp', _subId: 's1', _knownIds: ['a'], _guestDownload: true });
  assert.strictEqual(yt._guestDownload, true);
  assert.ok(!q.buildArgs(yt).args.includes('--cookies'), 'yt-dlp 游客不带 cookie');
  yt._guestFallbackUsed = true;
  assert.ok(q.buildArgs(yt).args.includes('--cookies'), '回落登录态带 cookie');
  const gdl = q.add('https://www.pinterest.com/user/board/', { engine: 'gallery-dl', _subId: 's2', _knownIds: ['b'], _guestDownload: true });
  const gargs = q.buildArgs(gdl).args;
  assert.ok(!gargs.includes('--cookies'), 'gallery-dl 游客不带 cookie');
  assert.ok(!gargs.some(a => String(a).includes('gdl-pixiv.json')), '游客不加载 Pixiv token 配置');
  gdl._guestFallbackUsed = true;
  assert.ok(q.buildArgs(gdl).args.some(a => String(a).includes('gdl-pixiv.json')), '回落后加载 Pixiv 配置');
  const auth = q.add('https://www.bilibili.com/video/BV1yy411c7mD', { engine: 'yt-dlp', _subId: 's3', _knownIds: ['c'], _guestDownload: false });
  assert.ok(q.buildArgs(auth).args.includes('--cookies'), '私密/作者任务照常带 cookie');
  // 快照落盘字段（重启恢复据）
  const snap = q.snapshot().find(x => x.id === yt.id);
  assert.strictEqual(snap._guestDownload, true);
  assert.strictEqual(snap._guestFallbackUsed, true);
});

T('duplicate 明确登录态升级游客任务；手动重试重置回落标记', () => {
  const q = new queueMod.DownloadQueue(() => {});
  q.stopNew = true;
  const a = q.add('https://www.youtube.com/watch?v=abcdefghijk', { engine: 'yt-dlp', _subId: 'pub', _knownIds: ['v1'], _guestDownload: true });
  const dup = q.add('https://www.youtube.com/watch?v=abcdefghijk', { engine: 'yt-dlp', _subId: 'priv', _knownIds: ['v1'], _guestDownload: false });
  assert.strictEqual(dup.duplicate, true);
  assert.strictEqual(a._guestDownload, false, '私密夹同条目升级登录态');
  const b = q.add('https://www.youtube.com/watch?v=lmnopqrstuv', { engine: 'yt-dlp', _subId: 'pub', _knownIds: ['v2'], _guestDownload: true });
  b._guestFallbackUsed = true;
  b.status = 'error';
  assert.strictEqual(q.retryEx(b.id).ok, true);
  assert.strictEqual(b._guestFallbackUsed, false, '手动重试回游客优先');
});

T('guestFallbackEligible：仅游客未回落+有登录态+非限流', () => {
  const e = queueMod.guestFallbackEligible;
  assert.strictEqual(e({ _guestDownload: true }, 'ERROR: Sign in to confirm your age', true), true, '年龄门回落');
  assert.strictEqual(e({ _guestDownload: true }, 'members-only content', true), true);
  assert.strictEqual(e({ _guestDownload: true, _guestFallbackUsed: true }, 'age', true), false, '只回落一次');
  assert.strictEqual(e({ _guestDownload: true }, 'age', false), false, '无登录态不空转');
  assert.strictEqual(e({ _guestDownload: true }, 'HTTP Error 412: Precondition Failed', true), false, '限流不带登录态重打');
  assert.strictEqual(e({ _guestDownload: false }, 'age', true), false);
  assert.ok(queueSrc.includes('guestFallbackEligible(it, it.error, hasAuthAvailable(it.url))'), 'close 失败路径接线');
  assert.ok(queueSrc.includes('cookiePath: guestDownloadActive(it) ? null : COOKIE'), '弹幕游客不带 cookie');
});

console.log(`main_download_batch: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
