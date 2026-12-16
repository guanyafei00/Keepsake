// Cookie 凭据域 IPC（S3 B5a 从 main.js 原样迁出，2026-12-16）。
// cookie:* 5 条 + pixiv:* 3 条 = 8 条通道 + cookieFile/safeSize/countCookies 域内辅助。
// 依赖：browsercookies/credfile/procregistry/pixivauth/dec/settings/subs/log 直 require；
// win/shell/dialog/enginePick/userData 走惰性 ctx（enginePick 依赖 main 引擎解析器）。
'use strict';
const { browserState, cookieBrowserWarning } = require('./browsercookies');
const cred = require('./credfile');
const procreg = require('./procregistry');
const pixivauth = require('./pixivauth');
const { TolerantDecoder } = require('./dec');
const settings = require('./settings');
const subs = require('./subs');
const log = require('./log');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

let _getCtx = null;
function configure(getCtx) { _getCtx = getCtx; }
function ctx() {
  if (!_getCtx) throw new Error('ipc_cookie 未 configure（main.js 启动序错误）');
  return _getCtx();
}

// cookie 临时区文件（cred 收编加密的唯一持久态是密文，此处为明文工作副本）
function cookieFile() { const { userData } = ctx(); return cred.tempCookies(userData); }
function safeSize(f) { try { return fs.statSync(f).size; } catch (e) { return 0; } }
function countCookies(f) {
  let n = 0;
  try { for (const l of fs.readFileSync(f, 'utf-8').split('\n')) { const p = l.replace(/^#HttpOnly_/, '').split('\t'); if (p.length >= 7 && p[0].trim().startsWith('.')) n++; } } catch (e) {}
  return n;
}

function registerIpc(ipcMain) {
  const { win, shell, dialog, enginePick, userData } = ctx();
  ipcMain.handle('cookie:info', () => {
    const domains = new Set();
    try {
      for (const line of fs.readFileSync(cookieFile(), 'utf-8').split('\n')) {
        const p = line.replace(/^#HttpOnly_/, '').split('\t');
        if (p.length >= 7 && p[0].trim().startsWith('.')) domains.add(p[0].trim());
      }
    } catch (e) {}
    return { file: cookieFile(), domains: [...domains].sort() };
  });
  ipcMain.handle('cookie:import', async () => {
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    const r = await dialog.showOpenDialog({ properties: ['openFile'], title: '选择导出的 cookies.txt（Netscape 格式）', filters: [{ name: 'cookies.txt', extensions: ['txt'] }] });
    if (r.canceled || !r.filePaths.length) return { ok: false, reason: '已取消' };
    const target = cookieFile();
    // 合并：现有 cookie 为底，导入的按 (domain, path, name) 覆盖 → B 站登录态不会被误删
    const map = new Map();
    const readNetscape = file => {
      let text = '';
      try { text = fs.readFileSync(file, 'utf-8'); } catch (e) { return; }
      for (const raw of text.split('\n')) {
        let line = raw.trim();
        if (!line) continue;
        const httpOnly = line.startsWith('#HttpOnly_');
        if (line.startsWith('#') && !httpOnly) continue;   // 跳过注释（#HttpOnly_ 是合法 cookie）
        const body = (httpOnly ? line.slice('#HttpOnly_'.length) : line).split('\t');
        if (body.length >= 7) map.set(body[0] + '|' + body[2] + '|' + body[5], (httpOnly ? '#HttpOnly_' : '') + body.join('\t'));
      }
    };
    readNetscape(target);
    readNetscape(r.filePaths[0]);
    try { fs.writeFileSync(target, [...map.values()].join('\n') + '\n'); }
    catch (e) { return { ok: false, reason: e.message }; }
    subs.resetCookieCache();   // 域清单缓存失效：订阅添加时的「需要 cookie」提醒要按最新文件判断
    cred.collect(userData);   // R1.4b：导入后立即收编加密（密文为唯一持久态）
    return { ok: true, count: map.size };
  });
  ipcMain.handle('cookie:openDir', () => {
    const f = cookieFile();
    if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '# Netscape HTTP Cookie File\n'); }
    shell.showItemInFolder(f);   // 临时区文件：退出时收编加密后删除，手工编辑也会被同步
    return { ok: true };
  });
  // 返回当前所选浏览器的安装/运行状态 + 人话预警（renderer 据此展示按钮与提示）
  ipcMain.handle('cookie:state', () => {
    const b = settings.get().cookieBrowser;
    if (!b) return { browser: '', installed: false, running: false, warning: null };
    const st = browserState(b);
    return { browser: b, name: st.name, installed: st.installed, running: st.running, warning: cookieBrowserWarning(b) };
  });
  // 一键读取：用 yt-dlp 把浏览器登录态导出到现有 cookies.txt（复用落盘路径；浏览器运行时锁文件则友好报错）
  ipcMain.handle('cookie:readBrowser', async () => {
    const b = settings.get().cookieBrowser;
    if (!b) return { ok: false, reason: '请先在「浏览器登录态」里选择已登录的浏览器' };
    const st = browserState(b);
    if (!st.installed) return { ok: false, reason: '未检测到已安装的 ' + st.name + '，无法读取登录态' };
    if (st.running) return { ok: false, reason: st.name + ' 正在运行，Windows 锁定了 Cookie 文件——请先在任务管理器结束 ' + st.exe + ' 进程后再读取' };
    const target = cookieFile();
    const before = safeSize(target);
    return await new Promise(resolve => {
      // yt-dlp 的 --cookies FILE 语义是「读入并 dump cookie jar 进 FILE」：把浏览器登录态合并导出到现有 cookies.txt。
      // 注意：不能用 --simulate（其语义是「不向磁盘写任何东西」，会连同 cookie jar 一起禁止落盘，功能悄悄变 no-op）；
      // 仅用 --skip-download（不下载媒体但允许写入相关文件，含 cookie jar），确保登录态真正导出。
      const child = procreg.register(spawn(enginePick('yt-dlp'), [
        '--ignore-config', '--cookies-from-browser', b, '--cookies', target,
        '--no-warnings', '--skip-download', 'https://www.bilibili.com/',
      ], { windowsHide: true }));
      let err = '';
      const dec = new TolerantDecoder();   // #46⑤ yt-dlp 输出容错解码（中文环境报错可能吐 GBK）
      child.stderr.on('data', d => { err = (err + dec.decode(d, { stream: true })).slice(-131072); });   // P3 stderr 上限（留尾）
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} resolve({ ok: false, reason: '读取超时（45s），请确认浏览器已完全退出后重试' }); }, 45000);
      child.on('error', e => { clearTimeout(timer); resolve({ ok: false, reason: '启动 yt-dlp 失败：' + e.message }); });
      child.on('close', code => {
        clearTimeout(timer);
        const lock = /Could not copy Chrome cookie database/i.test(err) || /Permission denied[^\n]*\bCookies\b/i.test(err);
        if (lock) return resolve({ ok: false, reason: st.name + ' 仍在运行或 Cookie 文件被锁——请完全退出浏览器后重试' });
        const after = safeSize(target);
        const hasBili = fs.existsSync(target) && /bilibili\.com/i.test(fs.readFileSync(target, 'utf-8'));
        if (after > before || hasBili) {
          try { subs.resetCookieCache(); } catch (e) {}   // 域清单缓存失效：订阅添加时的「需要 cookie」提醒按最新文件判断
          cred.collect(userData);   // R1.4b：yt-dlp dump 落临时区后立即收编加密
          return resolve({ ok: true, count: countCookies(target) });
        }
        if (code !== 0) return resolve({ ok: false, reason: (err.split('\n').find(l => /error/i.test(l)) || ('yt-dlp 退出码 ' + code)).slice(0, 120) });
        resolve({ ok: true, count: countCookies(target) });
      });
    });
  });

  // ===== Pixiv OAuth 授权（gallery-dl 的 Pixiv 通道只认 refresh-token，cookie 完全无效——2026-10-17 实测）=====
  ipcMain.handle('pixiv:login', async () => {
    const r = await pixivauth.pixivLogin(userData, { cookieFile: cookieFile(), proxy: settings.get().proxy });
    if (r.ok) { log.info('subs', `Pixiv 授权成功：${r.userName || ''}`); cred.collect(userData); }   // R1.4b：授权产物立即收编加密
    return r;
  });
  ipcMain.handle('pixiv:state', () => pixivauth.pixivState(userData));
  ipcMain.handle('pixiv:logout', async () => { const r = pixivauth.pixivLogout ? pixivauth.pixivLogout(userData) : { ok: false, reason: '登出不可用' }; const fails = []; if (!r || r.ok === false) fails.push((r && r.reason) || 'Pixiv 凭据删除失败'); for (const n of ['pixiv-auth.json', 'gdl-pixiv.json']) { const d = cred.deleteCredential(userData, n); if (!d.ok) fails.push(d.reason); } try { const ses = require('electron').session.fromPartition('persist:pixiv'); await ses.clearStorageData(); } catch (e) {} return fails.length ? { ok: false, reason: [...new Set(fails)].join('；') } : { ok: true }; });   // P2 两件凭据（含 gdl 配置里的 refresh token）密文一并删，崩溃重启不复活
}

module.exports = { configure, registerIpc, cookieFile };
