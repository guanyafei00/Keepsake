// S3 B6：app 打开域迁出（原 main.js app:openExternal/openFolder/openFile 段原样文本，业务零改写）
// 通道：app:openExternal / app:openFolder / app:openFile（3 条）
// insideAllowedDir 留守 main.js（依赖 insideDir+userData 引擎目录链），经 ctx 注入
'use strict';
const fs = require('fs');
const { shell } = require('electron');
const { isOpenableMediaFile } = require('./main_helpers');

let _ctx = null;
let _getCtx = null;
function ctx() { return _ctx || (_ctx = _getCtx()); }
function configure(get) { _getCtx = get; }   // 惰性：createWindow 前段 configure 时后段符号未初始化（TDZ），首次 handler 调用才求值

function registerIpc(ipcMain) {
  const { insideAllowedDir } = ctx();

  // 打开外部链接（订阅「源头已删除」明细点回源用）：白名单域名，防渲染层被诱导开任意 URL。
  // 改用 URL 解析锚定主机名——原前缀正则可被 https://evil-bilibili.com/ 这类字符串绕过
  ipcMain.handle('app:openExternal', (e, url) => {
    let u = null;
    try { u = new URL(String(url || '')); } catch (err) { return { ok: false, reason: '非白名单链接' }; }
    if (u.protocol !== 'https:') return { ok: false, reason: '非白名单链接' };
    const ALLOW_HOSTS = ['bilibili.com', 'x.com', 'twitter.com', 'youtube.com', 'pixiv.net', 'weibo.com',
      'danbooru.donmai.us', 'gelbooru.com', 'yande.re', 'konachan.com', 'konachan.net', 'artstation.com',
      'deviantart.com', 'imgur.com', 'flickr.com', 'tumblr.com', 'reddit.com', 'tiktok.com', 'instagram.com',
      'github.com', 'gist.github.com', 'xiaohongshu.com', 'xhslink.com', 'douyin.com', 'iesdouyin.com', 'kuaishou.com', 'zhihu.com', 'weixin.qq.com', 'mp.weixin.qq.com', 'channels.weixin.qq.com'];   // github.com：更新弹窗「去 GitHub 下载」用
    const host = u.hostname.toLowerCase();
    const ok = ALLOW_HOSTS.some(h => host === h || host.endsWith('.' + h)) || /^pinterest\.\w+$/.test(host);
    if (!ok) return { ok: false, reason: '非白名单链接' };
    shell.openExternal(u.href);   // 用已校验过的规范化 URL，杜绝传入字符串被二次解析绕过
    return { ok: true };
  });

  // 打开文件夹/定位文件：只允许操作下载目录内部的路径（防任意路径注入）
  ipcMain.handle('app:openFolder', (e, p) => {
    const resolved = insideAllowedDir(p);
    if (!resolved) return { ok: false, reason: '只允许打开下载目录、知识库目录或引擎/模型目录内的路径' };
    let st = null;
    try { st = fs.statSync(resolved); } catch { return { ok: false, reason: '路径不存在' }; }
    if (st.isFile()) { shell.showItemInFolder(resolved); return { ok: true }; }
    return shell.openPath(resolved).then(err => err ? { ok: false, reason: err } : { ok: true });
  });

  // 直接打开本地文件（视频/图片用系统默认程序播放/查看；媒体库点卡即看，不在信息层多绕一步）
  ipcMain.handle('app:openFile', (e, p) => {
    const resolved = insideAllowedDir(p);
    if (!resolved) return { ok: false, reason: '只允许打开下载目录、知识库目录或引擎/模型目录内的文件' };
    let st = null;
    try { st = fs.statSync(resolved); } catch { return { ok: false, reason: '文件不存在' }; }
    if (!st.isFile()) return { ok: false, reason: '不是文件' };
    // P2 媒体扩展名白名单（黑名单可被 .lnk/.hta/.jar 等绕过）；非媒体走「打开文件夹」定位
    if (!isOpenableMediaFile(resolved)) return { ok: false, reason: '只直接打开音视频/图片/漫画册文件，其他类型请用「打开文件夹」定位' };
    return shell.openPath(resolved).then(err => err ? { ok: false, reason: err } : { ok: true });
  });
}

module.exports = { registerIpc, configure };
