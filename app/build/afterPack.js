'use strict';
// 打包后精简：仅删除运行时确定不会加载的文件，不动 Electron 图形/解码运行库。
const fs = require('fs');
const path = require('path');

module.exports = async function afterPack(context) {
  const resources = path.join(context.appOutDir, 'resources');
  // default_app.asar 只在未打包应用时作为 Electron 兜底入口；成品始终走 resources/app.asar
  for (const name of ['default_app.asar']) {
    try { fs.rmSync(path.join(resources, name), { force: true }); } catch (e) {}
  }
  // electronLanguages 已由 electron-builder 裁剪，这里再做一次白名单兜底
  const keepLocales = new Set(['zh-CN.pak', 'en-US.pak']);
  const localeDir = path.join(context.appOutDir, 'locales');
  try {
    for (const f of fs.readdirSync(localeDir)) {
      if (f.endsWith('.pak') && !keepLocales.has(f)) fs.rmSync(path.join(localeDir, f), { force: true });
    }
  } catch (e) {}
};