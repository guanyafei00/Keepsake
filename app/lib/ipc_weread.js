// 公众号（微信读书）订阅域 IPC（S3 B2 从 main.js 原样迁出，2026-12-16）。
// weread:* 6 条通道 + 失效提示去重状态 _wereadExpiredToasted（原 main.js let，检查循环
// 与登录复位共享——迁为模块内状态，main.js 经 toastState 引用同一份）。
// 依赖：weread/subs 直 require；win/_wereadGate/checkAllSubs 走惰性 ctx（同 ipc_backfill 模式）。
'use strict';
const weread = require('./weread');
const subs = require('./subs');

let _getCtx = null;
function configure(getCtx) { _getCtx = getCtx; }
function ctx() {
  if (!_getCtx) throw new Error('ipc_weread 未 configure（main.js 启动序错误）');
  return _getCtx();
}

// 失效托盘提示去重状态（原 main.js 2810 let；订阅检查循环 4 处读写 + 登录成功复位）
const toastState = { expiredToasted: false };

function registerIpc(ipcMain) {
  const { win, checkAllSubs, _wereadGate } = ctx();
  ipcMain.handle('weread:login', async () => {
    const g = _wereadGate(); if (g) return g;
    const r = await weread.openLoginWindow();
    if (r.ok) {
      toastState.expiredToasted = false;   // 重新登录成功：失效托盘提示去重复位
      weread.clearExpired();           // 双保险：清除失效标记（openLoginWindow 内已复位）
      checkAllSubs().catch(() => {});  // 登录成功立即跑一轮：失效中的公众号订阅当场恢复检查
    }
    return r;
  });
  ipcMain.handle('weread:state', async () => {
    const g = _wereadGate(); if (g) return { ...g, loggedIn: false, expired: false };
    return weread.wereadState();
  });
  ipcMain.handle('weread:logout', async () => {
    const g = _wereadGate(); if (g) return g;
    return weread.logout();
  });
  ipcMain.handle('weread:search', async (e, { keyword }) => {
    const g = _wereadGate(); if (g) return { ...g, candidates: [] };
    return weread.mpSearch(String(keyword || ''));
  });
  // 添加公众号订阅：贴文章链接路径（extractBiz → bizToBookId 直接算出 mpId）；UI 传入 mpId 的候选路径仍可直加。
  // 2026-11 端点校准：/web/mp/search、/web/mp/subscribe 是 404 死链，网页端也搜不到公众号，
  // 故不再搜索定位、不再发关注请求——bookId 从 __biz 离线算出，首检由 /api/mp/cover 打底。
  // 微信短链（/s/<token>）不带 ?__biz=：页内 var biz 可抓，fetchArticleMeta 一次请求同时拿 biz + 昵称。
  ipcMain.handle('weread:add', async (e, { mpId, url, name }) => {
    const { _wereadGate, win, checkAllSubs } = ctx();
    const g = _wereadGate(); if (g) return g;
    try {
      let theMpId = String(mpId || '').trim();
      let biz = null;
      let displayName = String(name || '').trim();
      if (!theMpId && url) {
        biz = weread.extractBiz(url);
        let meta = null;
        if (!biz) {
          meta = await weread.fetchArticleMeta(url);   // 非白名单 URL 内部直接返回 null，不发请求
          biz = meta && meta.biz;
        }
        if (!biz) return { ok: false, reason: weread.NO_BIZ_REASON };
        theMpId = weread.bizToBookId(biz);
        // 昵称抓不到不拒加：subs.addWeread 会用链接派生名兜底并打 _auto，cover 真名随后可覆盖
        if (!displayName) {
          displayName = (meta && meta.nickname) || (meta ? '' : (await weread.fetchArticleNickname(url)) || '');
        }
      }
      if (!theMpId) return { ok: false, reason: '缺少公众号标识（请粘贴该公众号的一篇文章链接）' };
      const r = subs.addWeread({ mpId: theMpId, biz, url: url || null, name: displayName });
      if (!r.ok) return r;
      if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
      checkAllSubs(r.sub.id).catch(() => {});   // 添加即首检：立即建立已知文章基线
      return { ok: true, sub: r.sub };
    } catch (e2) {
      return { ok: false, reason: String(e2.message || e2).slice(0, 120) };
    }
  });
  // 用户手动确认已重新登录（UI 提示条上的按钮）：清失效标记并立即补一轮检查（m2：补齐 wereadEnabled 守卫，与其余 5 个 weread IPC 一致）
  ipcMain.handle('weread:clearExpired', () => {
    const { _wereadGate, checkAllSubs } = ctx();
    const g = _wereadGate(); if (g) return g;
    weread.clearExpired();
    checkAllSubs().catch(() => {});
    return { ok: true };
  });
}

module.exports = { configure, registerIpc, toastState };
