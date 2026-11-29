// MCP 入口（Keepsake.exe --mcp）：独立 stdio 进程，不启动 GUI、不请求单实例锁。
// main.js 顶部在 --mcp 分流到这里，本文件结束时 process.exit，不会落回 main.js 主逻辑。
'use strict';
try { require('fs').writeFileSync(process.env.TEMP + '\\ks-mcp-probe-0.txt', 'entry loaded'); } catch (e) {}
const { app } = require('electron');
try { require('fs').writeFileSync(process.env.TEMP + '\\ks-mcp-probe-1.txt', 'electron required'); } catch (e) {}
app.whenReady().then(async () => {
  try { require('fs').writeFileSync(process.env.TEMP + '\\ks-mcp-probe-2.txt', 'ready fired'); } catch (e) {}
  try {
    await require('./lib/mcp').runStdio({ userData: app.getPath('userData') });
  } catch (e) {
    process.stderr.write('keepsake mcp fatal: ' + (e.message || e) + '\n');
  }
  app.exit(0);
});
