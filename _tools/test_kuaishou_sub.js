// 2026-12-02 快手订阅单测：classify + 增量归一 + 站点策略
'use strict';
const os = require('os');
const path = require('path');
const subs = require('../app/lib/subs');
try { require('fs').unlinkSync(path.join(os.tmpdir(), 'test-ks-subs.json')); } catch (e) {}
subs.configure({ binDir: '.', cookiePath: '', file: path.join(os.tmpdir(), 'test-ks-subs.json') });
const strategy = require('../app/lib/strategy');
strategy.configure({ stateFile: path.join(os.tmpdir(), 'test-ks-strategy.json') });

let pass = 0, fail = 0;
const t = (name, cond) => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name); } };

// classify：快手主页识别
const c1 = subs.classify('https://www.kuaishou.com/profile/3xabcdef1234');
t('快手主页 → kuaishou-user', c1 && c1.kind === 'kuaishou-user' && c1.uid === '3xabcdef1234');
const c2 = subs.classify('kuaishou.com/profile/ksXYZ_09');
t('裸域/大小写 → kuaishou-user', c2 && c2.kind === 'kuaishou-user' && c2.uid === 'ksXYZ_09');
// 归一化 URL 稳定
t('归一化 URL 不带尾缀', c1.url === 'https://www.kuaishou.com/profile/3xabcdef1234');
// 反例：单作品页不误配为订阅（它走任务队列 direct 引擎）
t('单作品页 short-video 不是订阅', !subs.classify('https://www.kuaishou.com/short-video/3xabc'));
// 既有分流不受影响
t('B站主页仍 → bilibili', subs.classify('https://space.bilibili.com/123').kind === 'bilibili');
t('小红书主页仍 → xhs-user', subs.classify('https://www.xiaohongshu.com/user/profile/abc-123').kind === 'xhs-user');

// add：kind/interval 落库
const add = subs.add('https://www.kuaishou.com/profile/tester01');
t('add 快手订阅成功', add.ok);
if (add.ok) {
  t('intervalMin 强制 30（隐藏窗检查风控待遇）', add.sub.intervalMin === 30);
  t('kind 落库 kuaishou-user', add.sub.kind === 'kuaishou-user');
}

// 单测库里的 hook 抓取归一（feedsToItems 逻辑内嵌在 kuaishou.js，页面环境依赖重——这里测模块级导出契约）
const ks = require('../app/lib/kuaishou');
t('kuaishou 模块导出 fetchProfile/UA/REFERER', typeof ks.fetchProfile === 'function' && !!ks.UA && !!ks.REFERER);

// 站点策略：快手走 FALLBACK 兜底（未登记 DEFAULTS，退避自适应会收紧）
t('快手 FALLBACK sleep=1', strategy.forUrl('https://www.kuaishou.com/profile/x').sleep === 1);

// identify：单作品页 → direct 引擎（下载链路验证）
const { classify: idClassify } = require('../app/lib/identify');
t('identify 单作品页 → direct', idClassify('https://www.kuaishou.com/short-video/3xabc').engine === 'direct');
t('identify 主页 → direct（嗅探兜底）', idClassify('https://www.kuaishou.com/profile/3xabc').engine === 'direct');

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
