'use strict';

function escapeCsvCell(value) {
  let text = String(value == null ? '' : value);
  // P2 公式注入：订阅名/标题/ID 来自站点（攻击者可控），以 = + - @ | % 开头
  // （含前导空白/制表绕过）在 Excel/Sheets 打开会被当公式执行。前缀单引号
  // 强制按文本显示（OWASP 口径）；纯数字负数同样转义，删帖清单无数值列无损。
  if (/^[ \t]*[=+\-@|%]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function serializeCsv(headers, rows) {
  const allRows = [headers, ...rows];
  return '\uFEFF' + allRows.map(row => row.map(escapeCsvCell).join(',')).join('\r\n') + '\r\n';
}

async function exportGone({ subscriptions, getFiles, itemUrl, showSaveDialog, writeFile, now = new Date() }) {
  const rows = [];
  for (const sub of subscriptions) {
    if (!(sub.gone || []).length) continue;
    const files = getFiles(sub);
    for (const id of sub.gone) {
      const local = files[id] || [];
      let source = '';
      try { source = itemUrl(sub, { id, type: 'video' }) || itemUrl(sub, { id, type: 'text' }) || ''; } catch (error) {}
      rows.push([sub.name || '', sub.kind || '', id, source, local.join(' ; '), local.length ? '在' : '已不在本地']);
    }
  }
  if (!rows.length) return { ok: false, reason: '当前没有被判定为「源头已删除」的内容' };
  const csv = serializeCsv(['订阅名', '类型', '内容 ID', '源头链接', '本地文件', '本地状态'], rows);
  const result = await showSaveDialog('Keepsake-删帖清单-' + now.toISOString().slice(0, 10) + '.csv');
  if (result.canceled || !result.filePath) return { ok: false, reason: '已取消' };
  await writeFile(result.filePath, csv);
  return { ok: true, path: result.filePath, count: rows.length };
}


module.exports = { escapeCsvCell, serializeCsv, exportGone };
