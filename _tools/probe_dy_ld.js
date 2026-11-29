// 打印 Googlebot 分享页的 VideoObject JSON-LD 全文
const fs = require('fs');
const html = fs.readFileSync('D:/tmp/dy-Googlebot___.html', 'utf8');
const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
const ld = scripts.find(s => s.includes('"VideoObject"'));
const v = JSON.parse(ld);
console.log(JSON.stringify(v, null, 1));
