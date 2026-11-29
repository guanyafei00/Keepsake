// P1 真机验证第二轮：errors 字段 + 爬虫 UA 变体
const fs = require('fs');
const { execSync } = require('child_process');

function extract(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const start = html.indexOf('{', i + marker.length);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) { try { return JSON.parse(html.slice(start, j + 1)); } catch (e) { return { PARSE_ERR: e.message }; } } }
  }
  return null;
}
function analyze(name, html) {
  const rd = extract(html, 'window._ROUTER_DATA');
  const page = rd && rd.loaderData && Object.values(rd.loaderData).find(v => v && typeof v === 'object');
  const errs = rd && rd.errors;
  const hasDetail = page && (page.videoInfoRes || page.aweme_detail);
  console.log(`\n--- ${name}`);
  console.log('大小:', html.length, '| errors:', errs ? JSON.stringify(errs).slice(0, 200) : '无');
  console.log('videoInfoRes:', !!(page && page.videoInfoRes), '| aweme_detail:', !!(page && page.aweme_detail));
  const dy = require('../app/lib/douyin.js');
  const st = dy.parseShareState(html);
  console.log('parseShareState:', st ? `id=${st.id} 清晰度${st.qualityCount}档 hasPlay=${st.hasPlayAddr}` : 'null');
  return st;
}

const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const UA_GBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const UA_GBOT_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const URL = 'https://www.iesdouyin.com/share/video/7704278089505695333/?region=CN';

for (const [name, ua] of [['移动 UA（基线）', UA_MOBILE], ['Googlebot 桌面', UA_GBOT], ['Googlebot iPhone', UA_GBOT_IPHONE]]) {
  const out = `/tmp/dy-${name.replace(/[^a-zA-Z]/g, '_')}.html`;
  try {
    const code = execSync(`curl -sL --max-time 20 -A "${ua}" "${URL}" -o "${out}" -w "%{http_code}"`).toString().trim();
    const html = fs.readFileSync(out, 'utf8');
    analyze(`${name} (HTTP ${code})`, html);
  } catch (e) { console.log(`${name}: 拉取失败 ${e.message.slice(0, 80)}`); }
}
