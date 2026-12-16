// main/index 接线契约静态测试（确定性、无 Electron、无网络）
const fs=require('fs'),path=require('path'),assert=require('assert');
const root=path.join(__dirname,'..');
const main=fs.readFileSync(path.join(root,'app/main.js'),'utf8')+fs.readFileSync(path.join(root,'app/lib/ipc_subs.js'),'utf8')+fs.readFileSync(path.join(root,'app/lib/ipc_mcp.js'),'utf8')+fs.readFileSync(path.join(root,'app/lib/ipc_ai.js'),'utf8');   // S3 B3+B6
const idx=fs.readFileSync(path.join(root,'app/index.html'),'utf8')+fs.readFileSync(path.join(root,'app/ui.js'),'utf8')+fs.readFileSync(path.join(root,'app/ui.css'),'utf8');   // S5a
const pre=fs.readFileSync(path.join(root,'app/preload.js'),'utf8');
let n=0; const ok=(c,m)=>{assert(c,m);n++;};
// 3.1 settings DTO / AI key 不回渲染层
ok(/function settingsDto\(/.test(main),'settingsDto exists');
ok(!/ipcMain\.handle\('settings:get', \(\) => settings\.get\(\)\)/.test(main),'settings:get not raw');
ok(!/key: secure\.decryptSecret\(c\.aiKey\)/.test(main.split("ai:getConfig")[1].split("ai:saveConfig")[0]),'ai:getConfig no plaintext key');
ok(/hasKey/.test(main),'ai hasKey');
// 3.1 主窗口导航锁精确 index
ok(/isAppIndexUrl/.test(main),'exact index navigation guard');
// 3.3 MCP trigger 复核
ok(/consumeTrigger/.test(main),'mcp trigger consumeTrigger');
ok(/trigger_check/.test(main),'mcp trigger tool switch');
// 3.3 更新防降级
ok(/hasUpdate/.test(main.slice(main.indexOf("ipcMain.handle('app:applyUpdate'"),main.indexOf("ipcMain.handle('app:applyUpdate'")+1500)),'applyUpdate checks hasUpdate');
// 3.2 导入大小/独立 manifest/aiUrl 清 key
ok(/20 \* 1024 \* 1024|MAX_IMPORT/.test(main),'import size cap');
ok(!/if \(out\.sourceIndex\) \{[^}]*restoreManifests/s.test(main),'manifest independent restore');
// 1.5/3.5 预览分类与观察档
ok(/intervalSkip|budgetSkip|observeSkip/.test(main),'preview eligibility buckets');
ok(/observeFreshCount/.test(main),'observe fresh count recorded');
ok(/reportCheckFailure/.test(main.split('real.failStreak = (real.failStreak')[1].slice(0,1500)),'check failure feeds breaker');
// index 文案与 a11y
ok(!idx.includes('本地副本完好'),'no unproven intact claim');
ok(!idx.includes('含 AI Key 明文'),'no stale ai key export claim');
ok(!idx.includes('不经任何第三方'),'no absolute ai claim');
ok(/aria-live="polite"/.test(idx),'toast aria-live');
ok(/function escAttr[\s\S]{0,300}&amp;/.test(idx),'escAttr escapes amp');
ok(/data-testid="nav-guard"/.test(idx),'nav testids');
ok(!/background:var\(--acc\); border-color:var\(--acc\); color:var\(--rv-on-acc\)/.test(idx),'rv primary solid token');
console.log(`main/index contract: ${n} passed`);
