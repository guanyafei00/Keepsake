'use strict';
// V09-08 评论区归档 IPC（comments:fetch，2027-01-01）：
//   - 安全闸：路径必须经 insideOutDir 判在媒体库内且存在（防任意路径读写）；
//   - site/uploader 从 outDir 相对路径 {site}/{uploader}/... 推导，不信任 UI 传参；
//   - 登录 cookie 复用弹幕同源（cred.tempCookies → danmaku.biliCookieHeader，只发 api.bilibili.com 本域）；
//   - 单媒体并发去重；网络 base 可用 KS_COMMENTS_BASE / KS_COMMENTS_YT_BASE 覆盖（真窗 mock 测试用）。
const fs = require('fs');
const path = require('path');
const comments = require('./comments');
const danmaku = require('./danmaku');
const cred = require('./credfile');

let C = null;
const _inflight = new Set();

function configure(fn) { C = fn; }

function cookieTextOf() {
  try {
    const c = C ? C() : null;
    if (!c || !c.userData) return null;
    const p = cred.tempCookies(c.userData);
    if (!p || !fs.existsSync(p)) return null;
    return danmaku.biliCookieHeader(fs.readFileSync(p, 'utf-8')) || null;
  } catch (e) { return null; }
}

function registerIpc(ipcMain) {
  ipcMain.handle('comments:fetch', async (e, args) => {
    try {
      const a = args || {};
      const mediaPath = String(a.path || '');
      const c = C ? C() : {};
      const inside = c.insideOutDir ? c.insideOutDir(mediaPath) : null;
      if (!inside || !fs.existsSync(inside)) return { ok: false, reason: '路径不在媒体库内或文件已不存在' };
      if (_inflight.has(mediaPath)) return { ok: false, reason: '这条媒体已在抓取评论中，请等当前任务完成' };
      _inflight.add(mediaPath);
      try {
        const rel = path.relative(String(c.outDir || ''), inside);
        const segs = rel.split(path.sep);
        const site = segs[0] || '';
        const uploader = segs[1] || '';
        const opts = a.opts || {};
        return await comments.archiveComments({
          mediaPath: inside, site, uploader,
          cookieText: cookieTextOf(),
          opts: {
            downloadImages: opts.downloadImages !== false,
            maxPages: Math.max(1, Math.min(20, Number(opts.maxPages) || 5)),
          },
          base: process.env.KS_COMMENTS_BASE || undefined,
          ytBase: process.env.KS_COMMENTS_YT_BASE || undefined,
        });
      } finally { _inflight.delete(mediaPath); }
    } catch (err) { return { ok: false, reason: String((err && err.message) || err) }; }
  });
}

module.exports = { configure, registerIpc };
