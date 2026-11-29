// P1 真机验证：iesdouyin 分享页内嵌数据完整度检查（D1 决策依据）
const fs = require('fs');
const dy = require('../app/lib/douyin.js');
const html = fs.readFileSync(process.argv[2] || '/tmp/dy-share.html', 'utf8');
console.log('页面大小:', html.length);
console.log('含 _ROUTER_DATA:', html.includes('window._ROUTER_DATA'));
console.log('含 __INITIAL_STATE__:', html.includes('window.__INITIAL_STATE__'));
console.log('含 RENDER_DATA:', html.includes('RENDER_DATA'));
console.log('含 self.__pace_f:', /__pace_f/.test(html));
console.log('标题 title 标签:', (html.match(/<title[^>]*>([^<]*)</) || [])[1] || null);
console.log('含 verify/captcha 字样:', /captcha|verify|安全验证|验证码/i.test(html));

const st = dy.parseShareState(html);
if (st) {
  console.log('\nparseShareState 解析结果:');
  console.log(JSON.stringify(st, null, 1).slice(0, 2000));
} else {
  console.log('\nparseShareState: null（内嵌数据无条目）');
  // 粗看页面里有没有 raw JSON 线索
  for (const kw of ['aweme_id', 'play_addr', 'bit_rate', 'video_info', 'item_list', 'desc']) {
    const c = (html.match(new RegExp(kw, 'gi')) || []).length;
    console.log(`关键词 ${kw}: ${c} 次`);
  }
  // 打印 script 标签里的前几个变量赋值名
  const assigns = [...html.matchAll(/(?:window\.|var |const |let )([A-Za-z_$][\w$]{3,30})\s*=/g)].map(m => m[1]);
  console.log('页面顶层赋值变量(去重前12):', [...new Set(assigns)].slice(0, 12));
}
