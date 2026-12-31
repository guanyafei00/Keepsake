// V08-E2 订阅级媒体类型过滤（视频/图片/文本）先红后绿：
// ① normMediaTypes 合法：去重 + 规范顺序（video,image,text）；
// ② 非法输入：非数组拒绝；含未知取值拒绝并带原因（fail-closed 防 typo 变全收）；null/空=全部；
// ③ subs.update 持久化：设值生效 / 非法整批拒绝保留旧值 / [] 清除恢复全收；
// ④ itemMediaCat 归类：video/article/gdl/feed(按引擎分流)/默认；
// ⑤ mediaAllowed：未设置全通；单选/多选按类别放行与拦截；
// ⑥ 源码契约：UPDATABLE 含 mediaTypes；main 订阅检查与回溯回调接 mediaAllowed；UI 弹层与按钮。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' — ' + e.message); }
}
const ROOT = path.join(__dirname, '..');

(async () => {
  const subs = require('../app/lib/subs.js');

  await t('① normMediaTypes：去重 + 规范顺序', async () => {
    const r = subs.normMediaTypes(['text', 'video', 'video', 'image']);
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.list, ['video', 'image', 'text'], '规范顺序且去重');
    assert.deepStrictEqual(subs.normMediaTypes(['image']).list, ['image']);
    assert.strictEqual(subs.MEDIA_TYPES.join(','), 'video,image,text');
  });

  await t('② 非法输入拒绝并带原因；null/空 = 全部', async () => {
    assert.strictEqual(subs.normMediaTypes('video').ok, false, '非数组拒绝');
    assert.strictEqual(subs.normMediaTypes(123).ok, false);
    const bad = subs.normMediaTypes(['video', 'videos']);
    assert.strictEqual(bad.ok, false, '含未知值拒绝（不静默清空成全部）');
    assert.ok(/videos/.test(bad.reason || ''), '原因点名未知值');
    assert.deepStrictEqual(subs.normMediaTypes(null).list, []);
    assert.deepStrictEqual(subs.normMediaTypes([]).list, []);
  });

  await t('③ subs.update 持久化：设值/非法拒绝保旧值/[] 清除', async () => {
    const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-mt-'));
    try {
      const f = path.join(TMP, 'subs.json');
      fs.writeFileSync(f, JSON.stringify([{ id: 's1', kind: 'bilibili', name: '测试作者', url: 'https://space.bilibili.com/1', known: ['a'] }]));
      subs.configure({ file: f });
      const ok1 = subs.update('s1', { mediaTypes: ['video', 'image'] });
      assert.strictEqual(ok1.ok, true);
      assert.deepStrictEqual(subs.get('s1').mediaTypes, ['video', 'image'], '已保存');
      const re = JSON.parse(fs.readFileSync(f, 'utf8')).find(x => x.id === 's1');
      assert.deepStrictEqual(re.mediaTypes, ['video', 'image'], '落盘');
      const bad = subs.update('s1', { mediaTypes: ['video', 'gif'] });
      assert.strictEqual(bad.ok, false, '非法整批拒绝');
      assert.deepStrictEqual(subs.get('s1').mediaTypes, ['video', 'image'], '旧值保留');
      const clr = subs.update('s1', { mediaTypes: [] });
      assert.strictEqual(clr.ok, true);
      assert.ok(!subs.get('s1').mediaTypes || subs.get('s1').mediaTypes.length === 0, '[] 清除=全部接收');
      const re2 = JSON.parse(fs.readFileSync(f, 'utf8')).find(x => x.id === 's1');
      assert.ok(!re2.mediaTypes || re2.mediaTypes.length === 0, '清除后落盘无残留');
    } finally { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {} }
  });

  await t('④ itemMediaCat：按条目类型/分流引擎归类', async () => {
    assert.strictEqual(subs.itemMediaCat({ type: 'video' }), 'video');
    assert.strictEqual(subs.itemMediaCat({ type: 'article' }), 'text');
    assert.strictEqual(subs.itemMediaCat({ type: 'text' }), 'text');
    assert.strictEqual(subs.itemMediaCat({ type: 'gdl' }), 'image');
    assert.strictEqual(subs.itemMediaCat({ type: 'feed' }, 'yt-dlp'), 'video');
    assert.strictEqual(subs.itemMediaCat({ type: 'feed' }, 'article'), 'text');
    assert.strictEqual(subs.itemMediaCat({ type: 'feed' }, 'gallery-dl'), 'image');
    assert.strictEqual(subs.itemMediaCat({ type: 'other' }), 'image', '默认走 gallery-dl=image');
  });

  await t('⑤ mediaAllowed：未设置全通；单选/多选按类别放行拦截', async () => {
    assert.strictEqual(subs.mediaAllowed({}, { type: 'video' }), true, '未设置全部允许');
    assert.strictEqual(subs.mediaAllowed({ mediaTypes: [] }, { type: 'gdl' }), true, '空数组=全部');
    const vOnly = { mediaTypes: ['video'] };
    assert.strictEqual(subs.mediaAllowed(vOnly, { type: 'video' }), true);
    assert.strictEqual(subs.mediaAllowed(vOnly, { type: 'gdl' }), false, '视频订阅拦图片');
    assert.strictEqual(subs.mediaAllowed(vOnly, { type: 'article' }), false, '视频订阅拦文章');
    assert.strictEqual(subs.mediaAllowed(vOnly, { type: 'feed' }, 'yt-dlp'), true);
    assert.strictEqual(subs.mediaAllowed(vOnly, { type: 'feed' }, 'gallery-dl'), false);
    const it = { mediaTypes: ['image', 'text'] };
    assert.strictEqual(subs.mediaAllowed(it, { type: 'video' }), false);
    assert.strictEqual(subs.mediaAllowed(it, { type: 'gdl' }), true);
    assert.strictEqual(subs.mediaAllowed(it, { type: 'article' }), true);
  });

  await t('⑥ 源码契约：UPDATABLE/main/回溯/UI 接线', async () => {
    const subsSrc = fs.readFileSync(path.join(ROOT, 'app', 'lib', 'subs.js'), 'utf8');
    assert.ok(/const UPDATABLE = \[[^\]]*'mediaTypes'/.test(subsSrc), 'UPDATABLE 含 mediaTypes');
    const mainSrc = fs.readFileSync(path.join(ROOT, 'app', 'main.js'), 'utf8');
    assert.ok(/subs\.mediaAllowed\(/.test(mainSrc), 'main 订阅检查接 mediaAllowed');
    const bfSrc = fs.readFileSync(path.join(ROOT, 'app', 'lib', 'ipc_backfill.js'), 'utf8');
    assert.ok(/subs\.mediaAllowed\(/.test(bfSrc), '回溯接 mediaAllowed');
    const uiSrc = fs.readFileSync(path.join(ROOT, 'app', 'ui.js'), 'utf8');
    assert.ok(/function editMediaTypes/.test(uiSrc), 'UI 媒体类型弹层存在');
    assert.ok(/editMediaTypes\('\$\{escAttr\(sub\.id\)\}'\)/.test(uiSrc), '订阅卡有媒体类型入口按钮');
    assert.ok(/subsUpdate\(id, \{ mediaTypes:/.test(uiSrc), '保存走 subs:update（不新增通道）');
  });

  console.log('\n===== V08-E2 订阅媒体类型过滤 ' + pass + '/' + (pass + fail) + ' =====');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); console.log('===== V08-E2 订阅媒体类型过滤 0/1 (HARNESS FAIL) ====='); process.exit(1); });
