// 2026-12-11 v0.4.3 审查第四批「其余 P2」阻断测试
// 渲染层（粘贴框 diff/ASR·lib job 局部渲染/{ok} 统一/缓存失效）+ 引擎（超时/gdl partial/
// 非风控不喂熔断/预算只挡检查/抖音去重校验/文章删帖与超限图/公众号形态与 cap/ASR 隔离备份/
// direct 同大小哈希）+ 持久化（白名单扩全/体积统一/observe 与公众号合并/保存失败中止/
// restoreIncrement ok:false/textindex 僵尸）。确定性离线，main/index 走静态契约。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const APP = path.join(__dirname, '..', 'app');
let pass = 0, fail = 0;
const t = (name, cond) => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name); } };
const src = f => fs.readFileSync(path.join(APP, f), 'utf8');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-p2b4-'));
  try {
    // ---------- 引擎：超时 ----------
    const { loadWithTimeout } = require(path.join(APP, 'lib', 'load_timeout'));
    const t0 = Date.now();
    const rTimeout = await loadWithTimeout({ loadURL: () => new Promise(() => {}) }, 'https://example.com', 60);
    t('loadURL Promise.race 总超时（挂死页不卡检查链）', rTimeout === 'timeout' && Date.now() - t0 < 2000);
    t('loadURL 正常/失败快速返回', await loadWithTimeout({ loadURL: async () => {} }, 'x', 1000) === 'loaded'
      && await loadWithTimeout({ loadURL: async () => { throw new Error('e'); } }, 'x', 1000) === 'error');
    for (const f of ['lib/xhs.js', 'lib/kuaishou.js', 'lib/zhihu.js']) {
      t(f + ' 走 loadWithTimeout 且无裸 loadURL timeout 选项', src(f).includes('loadWithTimeout(wc,') && !src(f).includes('{ timeout: 30000 }'));
    }
    const subs = require(path.join(APP, 'lib', 'subs'));
    t('getJson socket 超时接线', src('lib/subs.js').includes('req.setTimeout(timeoutMs'));
    let getJsonRejected = false;
    try { await subs.getJson('https://10.255.255.1/x', {}, 250); } catch (e) { getJsonRejected = true; }
    t('getJson 不可达地址快速 reject 不挂死', getJsonRejected);

    // ---------- 引擎：gdl partial 冻结 gone ----------
    const sub0 = { kind: 'gdl', known: ['a.jpg', 'b.jpg', 'c.jpg'], lastSeen: ['a.jpg', 'b.jpg', 'c.jpg'], goneSeen: {} };
    const partialItems = [{ id: 'a.jpg' }, { id: 'b.jpg' }, { id: 'c.jpg' }]; partialItems.partial = true;
    const jPartial = subs.judgeGone(sub0, partialItems, Date.now());
    t('gdl partial 清单冻结 gone 判定（blocked）', jPartial.blocked === true && jPartial.gone.length === 0);
    t('fetchViaGdl code!==0 有内容标 partial', src('lib/subs.js').includes('items.partial = true'));

    // ---------- 引擎：非风控不喂熔断 / 预算只挡检查 / direct 哈希 ----------
    const queueMod = require(path.join(APP, 'lib', 'queue'));
    t('isRiskError：404/删帖/私密非风控', !queueMod.isRiskError('ERROR: HTTP Error 404: Not Found')
      && !queueMod.isRiskError('作品已被删除') && !queueMod.isRiskError('private video'));
    t('isRiskError：429/403/captcha 风控', queueMod.isRiskError('HTTP Error 429')
      && queueMod.isRiskError('403 Forbidden') && queueMod.isRiskError('captcha required'));
    t('queue 下载路径不再查每日预算', !src('lib/queue.js').includes('budgetExceeded'));
    t('queue 失败统一 feedBreaker（无裸 reportFailure 直喂）',
      (src('lib/queue.js').match(/feedBreaker\(it\.url/g) || []).length >= 3);
    const fA = path.join(tmp, 'a.bin'), fB = path.join(tmp, 'b.bin'), fC = path.join(tmp, 'c.bin');
    fs.writeFileSync(fA, Buffer.alloc(1000, 1)); fs.writeFileSync(fB, Buffer.alloc(1000, 2)); fs.writeFileSync(fC, Buffer.alloc(1000, 1));
    t('direct 同大小比哈希：异内容判不同、同内容判同', queueMod.sameFileHash(fA, fB) === false && queueMod.sameFileHash(fA, fC) === true);
    t('direct 落位同大小走哈希闸', src('lib/queue.js').includes('cur === got && sameFileHash(destPath, partPath)'));

    // ---------- 引擎：抖音/文章/公众号/ASR ----------
    t('抖音捕获去重计数 + aweme_id 校验', src('lib/douyincapture.js').includes('seenHook')
      && src('lib/douyincapture.js').includes('detail.aweme_detail.aweme_id'));
    t('文章删帖正文短才判（提取+复查）', src('lib/article.js').includes('rootTextLen < 200')
      && src('lib/article.js').includes("String(text || '').trim().length < 200"));
    t('文章超 300 图回退原 URL', src('lib/article.js').includes('phFallback') && src('lib/article.js').includes('allImgs[Number('));
    const mp = require(path.join(APP, 'lib', 'mpadmin'));
    t('公众号回溯形态不符判 error', mp.parsePublishPage({ base_resp: { ret: 0 }, publish_page: '{"foo":1}' }).ok === false
      && mp.parsePublishPage({ base_resp: { ret: 0 }, publish_page: 'not-json' }).ok === false
      && mp.parsePublishPage({ base_resp: { ret: 0 }, publish_page: JSON.stringify({ publish_list: [{ publish_info: '{"x":1}' }], total_count: 5 }) }).ok === false);
    t('公众号真空历史仍 ok', mp.parsePublishPage({ base_resp: { ret: 0 }, publish_page: JSON.stringify({ publish_list: [], total_count: 0 }) }).ok === true);
    t('公众号 cap 入队前截断（main）', (src('main.js') + src('lib/ipc_backfill.js')).includes('mpadmin.capWindow(page.items, st.pageOffset, cap - st.scanned)')   // S3 B1
      && (src('main.js') + src('lib/ipc_backfill.js')).includes('if (!capTruncated) st.begin +='));
    const asr = require(path.join(APP, 'lib', 'asr'));
    const base = path.join(tmp, 'vid'), tmpBase = path.join(tmp, 'tmp-asr');
    fs.writeFileSync(base + '.srt', 'OFFICIAL'); fs.writeFileSync(tmpBase + '.srt', 'ASR-NEW'); fs.writeFileSync(tmpBase + '.txt', 'ASR-TXT');
    const backups = asr.installTranscribeOutputs(tmpBase, base);
    t('ASR 覆盖官方字幕前备份且新产物安装', fs.readFileSync(base + '.srt', 'utf8') === 'ASR-NEW'
      && backups.length === 1 && fs.readFileSync(backups[0], 'utf8') === 'OFFICIAL' && !fs.existsSync(tmpBase + '.srt'));
    fs.writeFileSync(tmpBase + '.srt', 'PARTIAL');
    asr.cleanupPartialOutputs(tmpBase);
    t('ASR 部分字幕隔离清理、已有字幕不动', !fs.existsSync(tmpBase + '.srt') && fs.readFileSync(base + '.srt', 'utf8') === 'ASR-NEW');
    t('ASR whisper 先写临时区', src('lib/asr.js').includes("'-of', tmpBase"));

    // ---------- 持久化：迁移包 ----------
    const backup = require(path.join(APP, 'lib', 'backup'));
    const settings = require(path.join(APP, 'lib', 'settings'));
    t('设置白名单扩全（覆盖 PUBLIC_KEYS、无 aiKey）',
      settings.PUBLIC_KEYS.every(k => backup.SETTINGS_KEYS.includes(k)) && !backup.SETTINGS_KEYS.includes('aiKey'));
    const sf = path.join(tmp, 'settings.json'), suf = path.join(tmp, 'subs.json');
    fs.writeFileSync(sf, JSON.stringify({ outDir: tmp, aiKey: 'ENC', autoCbz: true, srtKeep: 'zh', ui: { theme: 'dark', accent: 'purple' },
      proxy: 'http://user:pass@127.0.0.1:7890', notifyRemote: { enable: true, channel: 'webhook', token: 'ENC', webhookUrl: 'https://hook.example/secret', events: { gone: true } } }));
    fs.writeFileSync(suf, '[]');
    const col = backup.collect({ settingsFile: sf, subsFile: suf });
    t('collect 全量设置随包且脱敏（token/webhook/代理密码不随包）', col.ok && col.bundle.settings.autoCbz === true
      && col.bundle.settings.srtKeep === 'zh' && col.bundle.settings.ui.theme === 'dark'
      && !JSON.stringify(col.bundle).includes('ENC') && !JSON.stringify(col.bundle).includes('pass@')
      && !JSON.stringify(col.bundle).includes('hook.example') && typeof col.bundleBytes === 'number');
    t('导入上限统一 MAX_BUNDLE_BYTES + 导出超限警告接线',
      src('main.js').includes('backup.MAX_BUNDLE_BYTES') && !src('main.js').includes('20 * 1024 * 1024')
      && src('lib/backup.js').includes('bundleBytes > MAX_BUNDLE_BYTES') && (src('index.html') + src('ui.js')).includes('r.warning'));
    let appliedPatch = null, subsAddCalled = false;
    const ap = await backup.apply(
      { app: 'Keepsake', bundleVersion: 2, settings: { autoCbz: true, srtKeep: 'bogus', closeAction: 'exit', mcpTools: { trigger_check: false, 'bad key!': true }, notifyRemote: { enable: true, token: 'X' } },
        subs: [{ kind: 'weread', mpId: 'mp1', name: '号', url: null, autoSubs: true, latestN: 5, maxBackfill: 50, intervalMin: 60, observe: true, mpFakeid: 'fk1', mpBackfillBegin: 10, known: ['k1'] }] },
      { settingsSetter: p => { appliedPatch = p; return { _saveOk: true }; },
        subsAdd: () => { subsAddCalled = true; return { ok: true }; },
        subsAddWeread: (sub, extra, inc) => { subsAddCalled = extra; return { ok: false, merged: true }; },
        subsUrls: [] });
    t('apply 新键钳制（枚举坏值剔除/mcpTools 清洗/token 剔除）', ap.ok && appliedPatch.autoCbz === true
      && appliedPatch.srtKeep === undefined && appliedPatch.closeAction === 'exit'
      && appliedPatch.mcpTools.trigger_check === false && !('bad key!' in appliedPatch.mcpTools)
      && appliedPatch.notifyRemote.token === undefined);
    t('公众号字段对齐 + 已有合并计数', ap.subsMerged === 1 && subsAddCalled.autoSubs === true
      && subsAddCalled.latestN === 5 && subsAddCalled.maxBackfill === 50 && subsAddCalled.intervalMin === 60
      && subsAddCalled.observe === true && subsAddCalled.mpFakeid === 'fk1' && subsAddCalled.mpBackfillBegin === 10);
    let abortSubs = false;
    const apFail = await backup.apply(
      { app: 'Keepsake', bundleVersion: 2, settings: { autoCbz: true }, subs: [{ url: 'https://space.bilibili.com/1', name: 'x' }] },
      { settingsSetter: () => ({ _saveOk: false, _saveError: 'disk full' }),
        subsAdd: () => { abortSubs = true; return { ok: true }; }, subsUrls: [] });
    t('导入 settings 保存失败中止（订阅未动）', apFail.ok === false && abortSubs === false && /中止/.test(apFail.reason));

    // W2 审核 axis2 E-02：迁移包导入的备份键必须钳制（retention 非法剔除并报错、开关 bool 归一、合法值钳 1–30）
    let clampPatch = null;
    const apClamp = await backup.apply(
      { app: 'Keepsake', bundleVersion: 2, settings: { backupRetentionCount: { evil: true }, backupIncludeMedia: [1, 2], backupIncludeAsr: 'yes', backupIncludeThumbs: 0 } },
      { settingsSetter: p => { clampPatch = p; return { _saveOk: true }; }, subsAdd: () => ({ ok: true }), subsUrls: [] });
    t('迁移包备份键钳制（retention 非法剔除+报错/开关 bool 归一）', apClamp.ok && clampPatch.backupRetentionCount === undefined
      && clampPatch.backupIncludeMedia === true && clampPatch.backupIncludeAsr === true && clampPatch.backupIncludeThumbs === false
      && apClamp.errors.some(s => /backupRetentionCount/.test(String(s))));
    let clampPatch2 = null;
    await backup.apply(
      { app: 'Keepsake', bundleVersion: 2, settings: { backupRetentionCount: 99, backupIncludeMedia: true } },
      { settingsSetter: p => { clampPatch2 = p; return { _saveOk: true }; }, subsAdd: () => ({ ok: true }), subsUrls: [] });
    t('迁移包合法 retention 钳 1–30', clampPatch2.backupRetentionCount === 30 && clampPatch2.backupIncludeMedia === true);

    // ---------- 持久化：observe / restoreIncrement / textindex ----------
    const subsFile = path.join(tmp, 'subs-live.json');
    fs.writeFileSync(subsFile, JSON.stringify([{ id: 's1', kind: 'bilibili', url: 'https://space.bilibili.com/1', name: 'u', known: [], observe: true }]));
    subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), file: subsFile });
    const cleared = subs.expireObserve(Date.now());
    t('observe 无到期存量解除不卡档', cleared.includes('s1') && subs.get('s1').observe === false);
    const upd = subs.update('s1', { observe: true });
    t('observe 开启重置到期（未来）', upd.ok && subs.get('s1').observeUntil > Date.now());
    subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), file: path.join(tmp, 'no-such-dir', 'subs.json') });
    // configure 读不到文件为空清单；手动塞一条再测落盘失败
    const addR = subs.add('https://space.bilibili.com/2', 'u2');
    t('落盘失败时 add 如实失败（前置）', addR.ok === false);
    fs.mkdirSync(path.join(tmp, 'no-such-dir'), { recursive: true });
    const addR2 = subs.add('https://space.bilibili.com/2', 'u2');
    fs.rmSync(path.join(tmp, 'no-such-dir'), { recursive: true, force: true });
    const ri = subs.restoreIncrement(addR2.sub.id, { known: ['x1'] });
    t('restoreIncrement 落盘失败 ok:false', ri.ok === false && /保存失败/.test(ri.reason || ''));
    const textindex = require(path.join(APP, 'lib', 'textindex'));
    const artDir = path.join(tmp, 'article1'); fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, 'article.md'), '独特关键词甲乙丙丁正文内容');
    textindex.configure({ file: path.join(tmp, 'text-index.json') });
    textindex.reindex([{ path: artDir, src: path.join(artDir, 'article.md'), key: artDir, title: '文' }]);
    t('textindex 文章入索引可搜', textindex.search('甲乙丙丁').length === 1);
    fs.unlinkSync(path.join(artDir, 'article.md'));
    const re = textindex.reindex([{ path: artDir, src: path.join(artDir, 'article.md'), key: artDir, title: '文' }]);
    t('textindex 正文被删僵尸条目清理', re.removed >= 1 && textindex.search('甲乙丙丁').length === 0);

    // ---------- 渲染层契约 ----------
    const idx = src('index.html') + src('ui.js') + src('ui.css'), main = src('main.js') + src('lib/ipc_queue.js');   // S3 B4+S5a
    t('粘贴框分工：顶栏全局下载/订阅页专用/任务页无粘贴框', idx.includes('host.dataset.kpihtml !== html')
      && idx.includes('placeholder="＋ 粘贴链接下载…"')
      && idx.includes('placeholder="粘贴主页链接订阅')
      && !idx.includes('class="kpi-paste"') && !idx.includes('id="urls"'));
    t('ASR/lib job 进度局部渲染、done 合并重扫',
      idx.includes("onAsrProgress") && !/onAsrProgress[\s\S]{0,400}loadLibrary\(true\)/.test(idx)
      && !/onLibJob[\s\S]{0,300}loadLibrary\(true\)/.test(idx) && idx.includes('scheduleLibRefresh()'));
    t('cancel/ignore/prioritize 统一 {ok}', main.includes("queue:cancel', (e, { id }) => queue.cancel(id) ? { ok: true }")
      && main.includes("queue:ignore', (e, { id }) => queue.ignore(id) ? { ok: true }")
      && main.includes("queue:prioritize', (e, { id }) => queue.prioritize(id) ? { ok: true }"));
    t('导入/换目录缓存失效', /doImport[\s\S]{0,900}loadSubs\(\)/.test(idx) && /pickOutDir[\s\S]{0,500}scheduleLibRefresh\(\)/.test(idx));
  } catch (e) {
    fail++; console.log('FAIL 异常: ' + (e && e.stack || e));
  } finally {
    console.log(`\n=== 结果：${pass} PASS / ${fail} FAIL ===`);
    process.exit(fail ? 1 : 0);
  }
})();
