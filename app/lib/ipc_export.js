// V07-06 导出/导入 IPC（+2 通道：export:run / import:run）。
// 导出：全库 CSV/JSON（流式写，1 万条不 OOM）、条目 MD、阅读列表 HTML、订阅 OPML。
// 导入：浏览器书签 HTML / OPML → 逐条走 subs.add（自带站点识别 + URL 去重），
//   不认识的 URL / 已存在 / 歧义链接各计入对应 skipped 桶——绝不静默吞掉。
'use strict';
const fs = require('fs');
const path = require('path');
const exporter = require('./exporter');
const importer = require('./importer');

let winOf, dialog, library, subs, log, getDataDir, tagNamesOf;

function configure(inj) {
  winOf = inj.winOf; dialog = inj.dialog; library = inj.library; subs = inj.subs; log = inj.log; getDataDir = inj.getDataDir;
  tagNamesOf = inj.tagNamesOf || null;   // W8④：entry_key → 标签名串（main 注入 ipc_tags.entryTagNames）
}
const win = () => winOf();

// scan groups → 展平条目行（导出列）。W8④：行带 tags 标签列（未注入/无标签=空串）
function flattenRows(scanRes) {
  const rows = [];
  for (const g of (scanRes.groups || [])) {
    for (const f of (g.files || [])) {
      rows.push({
        site: g.site, uploader: g.uploader,
        name: f.name, path: f.path, size: f.size, mtime: f.mtime,
        kind: f.kind, hasText: !!f.hasText,
        srcUrl: f.src && f.src.url ? f.src.url : '',
        tags: tagNamesOf ? String(tagNamesOf(f.path) || '') : '',
      });
    }
  }
  return rows;
}

function stamp() {
  const d = new Date(), p = x => String(x).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
}

// 四心法复核修复 E1：导出拦截口径与 pruneAfterScan/health 对齐——offline **与截断扫描**
// 都拒绝。截断扫描导出的残缺清单会被用户当全库备份，违背 V07-03「绝不拿残缺当全量」。
// 返回拒绝原因字符串；空串=放行。
function exportBlockedReason(scanRes) {
  if (!scanRes) return '';
  if (scanRes.offline) return '下载目录不可达（可能已拔出），本次导出取消';
  if (scanRes.complete === false) return '本次扫描不完整（目录读失败或超上限截断），导出的是残缺清单——为避免误当全库备份，已取消。可重试扫描后再导出';
  return '';
}

async function runExport(kind) {
  const w = win();
  if (!w || w.isDestroyed()) return { ok: false, reason: '窗口不可用' };
  // 掉盘/离线/截断保护：目录不可达导出空库、截断导出残缺清单，一律拒绝并显形原因
  const scanRes = await library.scan();
  const blocked = exportBlockedReason(scanRes);
  if (blocked) return { ok: false, reason: blocked };
  const kinds = {
    csv: { ext: 'csv', label: 'CSV 表格', name: 'Keepsake-全库-' + stamp() + '.csv' },
    json: { ext: 'json', label: 'JSON 数据', name: 'Keepsake-全库-' + stamp() + '.json' },
    md: { ext: 'md', label: 'Markdown', name: 'Keepsake-条目-' + stamp() + '.md' },
    readlist: { ext: 'html', label: 'HTML 页面', name: 'Keepsake-阅读列表-' + stamp() + '.html' },
    opml: { ext: 'opml', label: 'OPML 订阅', name: 'Keepsake-订阅-' + stamp() + '.opml' },
  };
  const spec = kinds[kind];
  if (!spec) return { ok: false, reason: '未知导出类型: ' + kind };
  // 复审改进：OPML 空订阅先拒绝再弹对话框（原实现弹完对话框才告诉用户没有订阅可导）
  if (kind === 'opml' && !(subs.list() || []).length) return { ok: false, reason: '暂无订阅可导出' };
  const r = await dialog.showSaveDialog(w, {
    title: '导出 ' + spec.label,
    defaultPath: spec.name,
    filters: [{ name: spec.label, extensions: [spec.ext] }],
  });
  if (r.canceled || !r.filePath) return { ok: false, reason: '已取消' };

  if (kind === 'csv' || kind === 'json') {
    const rows = flattenRows(scanRes);
    const cols = ['site', 'uploader', 'name', 'path', 'size', 'mtime', 'kind', 'hasText', 'srcUrl', 'tags'];   // W8④ 列尾+tags
    const res = kind === 'csv'
      ? await exporter.exportCsv(rows, r.filePath, cols)
      : await exporter.exportJson(rows, r.filePath, cols);
    if (!res.ok) return { ok: false, reason: '写文件失败: ' + (res.reason || '') };
    return { ok: true, path: res.path, count: res.count, kind };
  }
  if (kind === 'md') {
    // W8④：MD 条目行尾带「 · 标签: …」（groupMd 按文件级 f.tags 输出）
    const groups = (scanRes.groups || []).map(g => ({ ...g, files: (g.files || []).map(f => ({ ...f, tags: tagNamesOf ? String(tagNamesOf(f.path) || '') : '' })) }));
    const res = await exporter.exportMd(groups, r.filePath);
    if (!res.ok) return { ok: false, reason: '写文件失败: ' + (res.reason || '') };
    return { ok: true, path: res.path, count: res.count, kind };
  }
  if (kind === 'readlist') {
    const items = flattenRows(scanRes).filter(f => f.kind === 'article' || (f.hasText && f.srcUrl));
    const html = exporter.readlistHtml('Keepsake 阅读列表（' + items.length + ' 篇）', items.map(f => ({ name: f.name, url: f.srcUrl, mtime: f.mtime, site: f.site })));
    try { fs.writeFileSync(r.filePath, html, 'utf8'); } catch (e) { return { ok: false, reason: '写文件失败: ' + e.message }; }
    return { ok: true, path: r.filePath, count: items.length, kind };
  }
  if (kind === 'opml') {
    // V09-04：带上 group，否则 opmlBuild 的分组嵌套分支拿不到分组名，导出仍是扁平一层。
    const list = (subs.list() || []).map(s => ({ name: s.name, url: s.url, kind: s.kind, group: s.group }));
    if (!list.length) return { ok: false, reason: '暂无订阅可导出' };
    try { fs.writeFileSync(r.filePath, exporter.opmlBuild(list), 'utf8'); } catch (e) { return { ok: false, reason: '写文件失败: ' + e.message }; }
    return { ok: true, path: r.filePath, count: list.length, kind };
  }
  return { ok: false, reason: '未知导出类型: ' + kind };
}

async function runImport(kind) {
  const w = win();
  if (!w || w.isDestroyed()) return { ok: false, reason: '窗口不可用' };
  const isOpml = kind === 'opml';
  if (!isOpml && kind !== 'bookmarks') return { ok: false, reason: '未知导入类型: ' + kind };
  const r = await dialog.showOpenDialog(w, {
    title: isOpml ? '导入 OPML 订阅' : '导入浏览器书签',
    properties: ['openFile'],
    filters: [{ name: isOpml ? 'OPML 文件' : 'HTML 书签文件', extensions: isOpml ? ['opml', 'xml'] : ['html', 'htm'] }],
  });
  if (!r.canceled && r.filePaths && r.filePaths[0]) {
    let text = '';
    try { text = fs.readFileSync(r.filePaths[0], 'utf8'); } catch (e) { return { ok: false, reason: '读文件失败: ' + e.message }; }
    const items0 = isOpml ? importer.parseOpmlDetailed(text) : { items: importer.parseBookmarksHtml(text), skipped: [] };
    const items = items0.items;
    if (!items.length) {
      const hint = (items0.skipped && items0.skipped.length)
        ? `文件里只有 ${items0.skipped.length} 个网页条目、没有 RSS/Atom 订阅源（xmlUrl）：Keepsake 的 OPML 导入只接受带 xmlUrl 的订阅项`
        : '未解析到任何条目（请确认是浏览器导出的书签 HTML 或 OPML 文件）';
      return { ok: false, reason: hint };
    }
    // 逐条 subs.add：自带 classify（不认识的 URL → skippedUnsupported）+ findByUrl 去重（已存在 → skippedExisting）
    let added = 0, skippedExisting = 0, skippedUnsupported = 0, skippedDup = 0, ambiguous = 0;
    const errors = [];
    // V09-04：批内重复单列（同一文件里同一 URL 出现两次）——旧实现把它并进「已存在」，统计失真。
    const seenInBatch = new Set();
    for (const it of items) {
      const key = importer.normUrl(it.url || '');
      if (key && seenInBatch.has(key)) { skippedDup++; continue; }
      if (key) seenInBatch.add(key);
      let res;
      try { res = subs.add(it.url, it.name || it.title || ''); } catch (e) { skippedUnsupported++; if (errors.length < 5) errors.push((it.url || '').slice(0, 80) + ': ' + e.message); continue; }
      if (res && res.ok) {
        added++;
        // V09-04：还原分组——OPML 的层级信息此前整段丢失，导入后订阅全挤在「未分组」。
        const g = String((it && it.group) || '').trim();
        if (g && res.sub && res.sub.id) { try { subs.update(res.sub.id, { group: g.slice(0, 20) }); } catch (e) {} }
        continue;
      }
      if (res && res.needChoice) { ambiguous++; continue; }
      const reason = (res && res.reason) || '';
      if (/已在订阅中/.test(reason)) skippedExisting++;
      else { skippedUnsupported++; if (errors.length < 5) errors.push((it.url || '').slice(0, 80) + ': ' + reason); }
    }
    // V09-04：非订阅条目（只有 htmlUrl 的网页订阅）单列给可行动原因，不静默吞掉。
    const skippedNonFeed = items0.skipped || [];
    for (const s of skippedNonFeed) {
      if (errors.length < 5) errors.push(String(s.name || s.url || '').slice(0, 80) + ': ' + s.reason);
    }
    if (log) log.info('export', `导入 ${kind}：解析 ${items.length} 条，加订阅 ${added}，已存在 ${skippedExisting}，批内重复 ${skippedDup}，歧义 ${ambiguous}，不支持 ${skippedUnsupported}，非订阅条目 ${skippedNonFeed.length}`);
    return { ok: true, total: items.length, added, skippedExisting, skippedDup, skippedUnsupported, ambiguous, skippedNonFeed: skippedNonFeed.length, errors, kind };
  }
  return { ok: false, reason: '已取消' };
}

function registerIpc(ipcMain) {
  ipcMain.handle('export:run', (e, opts = {}) => runExport(opts.kind));
  ipcMain.handle('import:run', (e, opts = {}) => runImport(opts.kind));
}

module.exports = { configure, registerIpc, flattenRows, exportBlockedReason };
