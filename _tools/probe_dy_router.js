// 看 _ROUTER_DATA 的真实结构
const fs = require('fs');
const html = fs.readFileSync(process.argv[2] || '/tmp/dy-share.html', 'utf8');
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
    else if (c === '}') { depth--; if (depth === 0) { try { return JSON.parse(html.slice(start, j + 1)); } catch (e) { return { PARSE_ERR: e.message, RAW: html.slice(start, j + 1).slice(0, 300) }; } } }
  }
  return null;
}
const rd = extract(html, 'window._ROUTER_DATA');
console.log('=== _ROUTER_DATA keys:', rd && Object.keys(rd));
console.log(JSON.stringify(rd, null, 1).slice(0, 1500));
const ssr = extract(html, 'window._SSR_DATA');
console.log('\n=== _SSR_DATA 存在:', !!ssr, ssr ? JSON.stringify(ssr).slice(0, 600) : '');
