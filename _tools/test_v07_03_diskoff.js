#!/usr/bin/env node
// V07-03 掉盘保护+恢复 单测（2026-12-27）：离线全部临时目录，不打网络。
// 覆盖：outDirDown 判定口径（ENOENT/EIO/ENXIO=掉盘特征，EBUSY/检测失败放行）、
// tick 掉盘全局 hold、wakeHeld 恢复回队 + onOutDirRestore 边沿、
// 快照不含运行态 _diskDownHeld、library.scan offline 标志。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' -- ' + e.message); }
}
async function okAsync(name, fn) {
  try { await fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' -- ' + e.message); }
}

const q = require('../app/lib/queue');
const library = require('../app/lib/library');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0703-'));
const existingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0703-live-'));
const missingDir = path.join(tmp, 'unplugged-drive', 'out');   // 父目录不存在 → access/statfs 一律 ENOENT

function restoreFsStatfs(orig) { fs.statfsSync = orig; }

(async () => {
  // ---- 0. outDirDown：OUTDIR 未配置（模块初始）→ false（放行，不因未配置阻断下载）----
  ok('outDirDown：OUTDIR 未配置 → false（放行）', () => {
    assert.strictEqual(q.outDirDown(), false);
  });

  // ---- 1. outDirDown 判定口径 ----
  ok('outDirDown：目录存在 → false', () => {
    q.configure({ outDir: existingDir, minFreeMB: 0, storageQuotaMB: 0 });
    assert.strictEqual(q.outDirDown(), false);
  });
  ok('outDirDown：目录不存在（ENOENT=拔盘/盘符变更）→ true', () => {
    q.configure({ outDir: missingDir, minFreeMB: 0, storageQuotaMB: 0 });
    assert.strictEqual(q.outDirDown(), true);
  });
  ok('outDirDown：EBUSY 等不确定错误 → false（检测失败放行铁律）', () => {
    const orig = fs.statfsSync;
    try {
      fs.statfsSync = () => { const e = new Error('busy'); e.code = 'EBUSY'; throw e; };
      q.configure({ outDir: existingDir, minFreeMB: 0, storageQuotaMB: 0 });
      assert.strictEqual(q.outDirDown(), false);
      fs.statfsSync = () => { const e = new Error('io'); e.code = 'EIO'; throw e; };
      assert.strictEqual(q.outDirDown(), true, 'EIO 是确凿掉盘特征');
    } finally { restoreFsStatfs(orig); }
  });

  // ---- 2. tick 掉盘全局 hold + 快照排除运行态 ----
  await okAsync('tick：掉盘时 queued → held（_diskDownHeld + 409 同语义消息）', async () => {
    const q2 = new q.DownloadQueue(() => {});
    q.configure({ outDir: missingDir, minFreeMB: 0, storageQuotaMB: 0 });
    q2.add('https://example.com/a.mp4', { engine: 'direct', title: 'A', filePath: path.join(missingDir, 'a.mp4') });
    await new Promise(r => setTimeout(r, 50));   // add 内部 tick 是同步的，稍等保险
    const items = [...q2.snapshot()];
    assert.ok(items.length >= 1, '任务已入队');
    const it = items.find(t => t.title === 'A');
    assert.ok(it, '找到任务');
    assert.strictEqual(it.status, 'held', '掉盘 → held');
    assert.ok(it.error.includes('下载目录不可用'), '挂起消息含不可用说明');
    assert.ok(it.error.includes('自动继续'), '消息含恢复语义');
    // 运行态不入快照（与 _quotaHeld 同口径）
    assert.ok(!('_diskDownHeld' in it), '_diskDownHeld 不入快照');
    q2.stopNew = true;
  });

  // ---- 3. wakeHeld 恢复回队 + onOutDirRestore 边沿 ----
  await okAsync('wakeHeld：盘恢复 → _diskDownHeld 回队 + onOutDirRestore 触发一次', async () => {
    const q2 = new q.DownloadQueue(() => {});
    q.configure({ outDir: missingDir, minFreeMB: 0, storageQuotaMB: 0 });
    q2.add('https://example.com/b.mp4', { engine: 'direct', title: 'B', filePath: path.join(missingDir, 'b.mp4') });
    const it = q2.snapshot().find(t => t.title === 'B');
    assert.strictEqual(it.status, 'held');
    // 盘恢复：OUTDIR 指回真实存在的目录（statfs 成功）
    q.configure({ outDir: existingDir, minFreeMB: 0, storageQuotaMB: 0 });
    let restoreCalls = 0;
    q2.onOutDirRestore = () => { restoreCalls++; };
    q2.wakeHeld();
    const it2 = q2.snapshot().find(t => t.title === 'B');
    assert.strictEqual(it2.status, 'queued', '恢复后回队');
    assert.strictEqual(it2.error, null, '挂起消息清除');
    assert.strictEqual(restoreCalls, 1, '恢复边沿触发 onOutDirRestore 恰一次');
    // 再 wakeHeld：任务已 queued，不再触发（边沿不是电平）
    q2.wakeHeld();
    assert.strictEqual(restoreCalls, 1, '非恢复事件不重复触发');
    q2.stopNew = true;
  });

  await okAsync('wakeHeld：盘仍不可用时不回队、不触发 hook', async () => {
    const q2 = new q.DownloadQueue(() => {});
    q.configure({ outDir: missingDir, minFreeMB: 0, storageQuotaMB: 0 });
    q2.add('https://example.com/c.mp4', { engine: 'direct', title: 'C', filePath: path.join(missingDir, 'c.mp4') });
    let restoreCalls = 0;
    q2.onOutDirRestore = () => { restoreCalls++; };
    q2.wakeHeld();
    const it = q2.snapshot().find(t => t.title === 'C');
    assert.strictEqual(it.status, 'held', '仍挂起');
    assert.strictEqual(restoreCalls, 0, '未恢复不触发');
    q2.stopNew = true;
  });

  // ---- 4. library.scan offline 标志 ----
  await okAsync('library.scan：目录不可达 → offline=true + complete=false + 人话原因', async () => {
    library.configure({ outDir: missingDir, cacheFile: null });
    const r = await library.scan();
    assert.strictEqual(r.offline, true, 'offline 标志');
    assert.strictEqual(r.complete, false, 'complete=false（上层不摘索引）');
    assert.deepStrictEqual(r.groups, [], '空组');
    assert.ok(r.offlineReason.includes('不可达'), '原因显形');
    assert.ok(r.offlineReason.includes('ENOENT'), '错误码显形');
  });
  await okAsync('library.scan：目录正常 → 无 offline 标志', async () => {
    library.configure({ outDir: existingDir, cacheFile: null });
    const r = await library.scan();
    assert.strictEqual(r.offline, undefined, '正常扫描不标 offline');
    assert.strictEqual(r.complete, true);
  });

  // ---- 5. UI 侧接线（源码级）：offline 保旧数据 + queue hook 挂载 ----
  ok('ui.js loadLibrary offline 保留旧数据不渲染空库', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8');
    assert.ok(src.includes('data.offline'), 'offline 分支存在');
    assert.ok(/if \(data && data\.offline\)[\s\S]{0,400}renderLibrary\(\)/.test(src), 'offline → 提示 + 不清 libData');
  });
  ok('main.js 挂 onOutDirRestore（library:changed 推送 + force 重扫）', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'main.js'), 'utf8');
    assert.ok(src.includes('queue.onOutDirRestore'), 'hook 已挂');
    assert.ok(src.includes("library.scan({ force: true })"), '恢复重扫走 force 全量');
    assert.ok(src.includes("win.webContents.send('library:changed')"), '通知渲染层');
  });

  console.log('=== V07-03 掉盘保护：' + pass + ' PASS / ' + fail + ' FAIL ===');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('runner error:', e); process.exit(1); });
