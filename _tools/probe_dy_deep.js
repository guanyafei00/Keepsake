// 深挖 Googlebot 版分享页的数据藏点
const fs = require('fs');
const html = fs.readFileSync('D:/tmp/dy-Googlebot___.html', 'utf8');
console.log('大小:', html.length);

// 1. 找 desc 值的踪迹
const descIdx = html.indexOf('这首歌的频率太快了');
console.log('标题首现位置:', descIdx);
if (descIdx > 0) console.log('上下文:', JSON.stringify(html.slice(descIdx - 200, descIdx + 100)));

// 2. 所有顶层 script 赋值
const assigns = [...html.matchAll(/(?:window\.|var |self\.)\.?([A-Za-z_$][\w$]{2,40})\s*=/g)].map(m => m[1]);
console.log('\n顶层赋值(去重):', [...new Set(assigns)]);

// 3. 找 JSON 大块：所有 "<script" 内容里含 1000+ 字符的对象
const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
console.log('\nscript 块数:', scripts.length, '大小:', scripts.map(s => s.length).filter(s => s > 500).join(','));
scripts.forEach((s, i) => {
  if (s.length > 500) {
    const head = s.trimStart().slice(0, 120).replace(/\n/g, ' ');
    console.log(`块${i} (${s.length}B): ${head}`);
  }
});

// 4. 标题周围的 JSON 结构线索
console.log('\n标题出现的所有位置:', [...html.matchAll(/这首歌的频率太快了/g)].map(m => m.index));
