#!/usr/bin/env node
// V10-02：系统/守护设置页两列 masonry 自动排布（2027-01-02）
//
// 起因：设置页按 `columns:[[左列…],[右列…]]` 固定分列 + `fullAfter` 固定通栏，矮列下方留大片空白。
// 改为：去掉 columns/cols/col，槽位按 flow/items 顺序平铺进 grid；JS 量测每张卡实际高度写
//       grid-row-end: span N（4px 一行）+ grid-auto-flow: dense 自动填最短列；ResizeObserver 跟随高度变化。
// 本脚本锁住：配置契约、渲染器、masonry 量测/观察逻辑、CSS、文档面。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('PASS | ' + name); }
  else { fail++; console.log('FAIL | ' + name + (detail ? ' | ' + detail : '')); }
};
const read = rel => { try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch (e) { return ''; } };

const ui = read('app/ui.js');
const css = read('app/ui.css');
const changelog = read('docs/CHANGELOG.md');

// ===== 一、配置契约 =====
{
  const a = ui.indexOf('const RV_SET_GROUPS = [');
  const b = ui.indexOf('const SET_PAGE_CONF = [');
  ok('ui.js: RV_SET_GROUPS / GUARD_SET_GROUPS 定义段可定位', a > 0 && b > a);
  const region = a > 0 && b > a ? ui.slice(a, b) : '';
  ok('配置段已无 columns: 手工分列（含 GUARD_SET_GROUPS）', region.length > 0 && !/columns\s*:/.test(region));
  ok('配置段已无 fullBefore/fullAfter 固定通栏位', !/fullBefore|fullAfter/.test(region));
  ok('引擎与限流段：flow 顺序（引擎/策略通栏卡排最后）',
    region.includes("flow:['set-conc','set-asr','set-automation','set-risk','set-engines','set-strategy']"));
  ok('引擎与限流段：full 通栏卡 set-engines / set-strategy', /full:\['set-engines','set-strategy'\]/.test(region));
  ok('数据与保护段：full 通栏卡 set-health / set-io', /full:\['set-health','set-io'\]/.test(region));
  ok('数据与保护段：flow 保持 items 原序（下载/存储/删帖/迁移/备份 自动流 + 巡检/导入导出通栏）',
    region.includes("flow:['set-downloads','set-storage','set-subs','set-data','set-backup','set-health','set-io']"));
  ok('系统页三段 items 成员仍在（站点通行证 / AI 与集成 / 通用）',
    region.includes("items:['set-bili','set-native','set-cookies','set-direct','set-pixiv','set-proxy','set-weread']")
    && region.includes("items:['set-ai','set-mcp','set-mcplog','set-bridge']")
    && region.includes("items:['set-appearance','set-notify','set-update','set-about']"));
}

// ===== 二、渲染器 _setPanel =====
{
  const a = ui.indexOf('function _setPanel(group, primary)');
  const b = ui.indexOf('function syncSettingsColumns(', a);
  ok('ui.js: _setPanel 可定位', a > 0 && b > a);
  const fn = a > 0 && b > a ? ui.slice(a, b) : '';
  ok('_setPanel: 按 flow（缺省 items）建槽并标出 full 通栏', /group\.flow/.test(fn) && /group\.full/.test(fn) && /group\.items/.test(fn));
  ok('_setPanel: 槽位仍带 rv-set-slot / rv-set-full 与 data-set-slot（真窗脚本依赖）',
    fn.includes("'rv-set-slot'") && fn.includes('rv-set-full') && fn.includes('d.dataset.setSlot=id'));
  ok('_setPanel: 不再生成 rv-set-cols / rv-set-col 两列容器', !/rv-set-cols|rv-set-col['"]/.test(fn));
  ok('全 ui.js 不再引用 rv-set-cols / rv-set-col / data-visible-cols',
    !/rv-set-cols/.test(ui) && !/rv-set-col\b/.test(ui) && !/data-visible-cols|dataset\.visibleCols/.test(ui));
  ok('孤儿卡（其他设置段）挂进对应槽位而非直接塞进 grid content',
    /content\.querySelector\('\[data-set-slot="'\+c\.id\+'"]'\)\|\|content\)\.appendChild\(c\)/.test(ui));
}

// ===== 三、masonry 量测 / 观察 / 收拢 =====
{
  const a = ui.indexOf('function layoutSettingsMasonry(');
  ok('ui.js: layoutSettingsMasonry 存在', a > 0);
  const fn = a > 0 ? ui.slice(a, a + 1600) : '';
  ok('量测：仅对可见 grid 计算、隐藏槽跳过、量 slot 实际高度（通栏槽同样算 span，否则相邻通栏卡重叠）',
    /getComputedStyle\(content\)/.test(fn) && /display!=='grid'/.test(fn) && /getBoundingClientRect\(\)\.height/.test(fn) && /if\(slot\.hidden\|\|!slot\.getBoundingClientRect\(\)\.height\)/.test(fn) && !/classList\.contains\('rv-set-full'\)\).*removeProperty/.test(fn));
  ok('量测：span = ceil((h + 间距) / 行高)，写 grid-row-end: span N',
    /Math\.ceil\(\(h\+SET_MASONRY_GAP\)\/SET_MASONRY_ROW\)/.test(fn) && /const val='span '\+span/.test(fn) && /slot\.style\.gridRowEnd=val/.test(fn));
  ok('常量与 CSS 对齐：SET_MASONRY_GAP = 14、SET_MASONRY_ROW = 4',
    /SET_MASONRY_GAP\s*=\s*14/.test(ui) && /SET_MASONRY_ROW\s*=\s*4/.test(ui));
  ok('ui.css: grid-auto-rows:4px 且 column-gap:14px', /grid-auto-rows:\s*4px/.test(css) && /column-gap:\s*14px/.test(css));
  ok('initSettingsMasonry：RO + MutationObserver + window resize 三重触发，均同步重排（无 rAF 依赖）+ dataset 去重观察',
    /function initSettingsMasonry\(\)/.test(ui) && /new ResizeObserver\(/.test(ui) && /new MutationObserver\(/.test(ui)
    && /addEventListener\('resize'/.test(ui)
    && /dataset\.masonryObs/.test(ui) && /_setMasonryRO\.observe\(slot\)/.test(ui) && /dataset\.masonryMo/.test(ui)
    && !/_setMasonryRaf|requestAnimationFrame\(/.test(ui.slice(ui.indexOf('function initSettingsMasonry('), ui.indexOf('function syncSettingsColumns(') + 1)));
  ok('异步数据回填也能重排：MutationObserver 忽略槽位自身属性变更、同值不重写 gridRowEnd（防自激循环）',
    /classList\.contains\('rv-set-slot'\)\)\)return/.test(ui) && /if\(slot\.style\.gridRowEnd!==val\)slot\.style\.gridRowEnd=val/.test(ui));
  ok('initSettingsPages 末尾调用 initSettingsMasonry（含 syncSettingsColumns 之后）',
    /syncSettingsColumns\(document\);\s*initSettingsMasonry\(\);/.test(ui));
  const c = ui.indexOf('function syncSettingsColumns(');
  const cfn = c > 0 ? ui.slice(c, c + 900) : '';
  ok('syncSettingsColumns：仍按可见性收拢空槽（hidden）并触发量测', /rv-set-slot/.test(cfn) && /slot\.hidden=!visible\(slot\)/.test(cfn) && /layoutSettingsMasonry\(content\)/.test(cfn));
}

// ===== 四、CSS 契约 =====
{
  ok('ui.css: .rv-set-content 为两列 grid + dense + auto-rows 4px + 顶部对齐',
    /\.rv-set-content\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);[^}]*grid-auto-rows:\s*4px;[^}]*grid-auto-flow:\s*dense;[^}]*align-items:\s*start;[^}]*\}/.test(css));
  ok('ui.css: 旧固定分列规则（.rv-set-cols/.rv-set-col）已清除', !/\.rv-set-cols\b|\.rv-set-col\b/.test(css));
  ok('ui.css: .rv-set-full 通栏（grid-column:1 / -1）+ 隐藏槽不占位',
    /\.rv-set-full\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/.test(css) && /\.rv-set-slot\[hidden\][^{]*\{[^}]*display:\s*none\s*!important/.test(css));
  ok('ui.css: 底部条（set-bottom-strip）占满整行', /\.rv-set-content\s*>\s*\.set-bottom-strip\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/.test(css));
  ok('ui.css: ≤1100px 单列时 .rv-set-content 变单列', /@media \(max-width:1100px\)\{[^}]*\.rv-set-content\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/.test(css));
}

// ===== 五、文档面 =====
{
  ok('docs/CHANGELOG.md 含 V10-02 条目与自动排布说明', /V10-02/.test(changelog) && /masonry|自动排布/.test(changelog));
}

console.log('\n' + (fail ? 'FAIL' : 'PASS') + ' | V10-02 masonry: ' + pass + ' pass, ' + fail + ' fail');
process.exit(fail ? 1 : 0);
