'use strict';
// V09 全系自查回归（2027-01-02）：覆盖既有单测门禁漏掉的真实行为缺陷。
// 纯 Node + 临时 sqlite，不写用户目录、不联网、不依赖 electron，CI ubuntu 可跑。
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), '实际=' + JSON.stringify(actual) + ' 期望=' + JSON.stringify(expected));
}
function tmpDir(tag) {
  const d = path.join(os.tmpdir(), 'ks-v09-selfaudit-' + tag + '-' + process.pid + '-' + Date.now());
  fs.mkdirSync(d, { recursive: true });
  return d;
}

const ROOT = path.join(__dirname, '..', 'app', 'lib');
const sync = require(path.join(ROOT, 'sync.js'));
const podcast = require(path.join(ROOT, 'podcast.js'));
const comments = require(path.join(ROOT, 'comments.js'));
const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8');
const queueSrc = fs.readFileSync(path.join(ROOT, 'queue.js'), 'utf8');
const asrSrc = fs.readFileSync(path.join(ROOT, 'asr.js'), 'utf8');

async function main() {
  console.log('=== ① 同步：远端清空笔记必须能同步删除（V09-03）===');
  {
    const d = tmpDir('sync');
    const tagsPath = path.join(d, 'tags.db');
    const remoteDir = path.join(d, 'remote');
    fs.mkdirSync(remoteDir, { recursive: true });
    const tags = require(path.join(ROOT, 'tags.js'));
    tags.configure({ dbPath: tagsPath });
    tags.noteSet('entry-A', '本地旧笔记', 100);
    let settings = { sync: { kind: 'local', dir: remoteDir, conflictPolicy: 'merge' } };
    sync.configure({
      tags,
      getSettings: () => settings,
      setSettings: p => { settings = Object.assign({}, settings, p); return { ok: true }; },
      log: () => {},
      deviceId: 'device-B',
    });
    const remoteSnap = {
      schema: sync.SCHEMA, device: 'device-B', updatedAt: 200,
      entries: { 'entry-A': { key: 'entry-A', tags: [], tagSources: {}, star: false, note: { text: '', updated: 200 }, updated: 200 } },
      tags: [], collections: [], searches: [],
    };
    fs.writeFileSync(path.join(remoteDir, sync.SYNC_FILE), JSON.stringify(remoteSnap), 'utf8');
    const r = await sync.run();
    ok('① 同步返回成功', r && r.ok === true, r && r.reason);
    eq('① 应用远端空笔记后本地笔记应被清空', tags.noteGet('entry-A'), undefined);
    const after = JSON.parse(fs.readFileSync(path.join(remoteDir, sync.SYNC_FILE), 'utf8'));
    eq('① 推送后的远端快照也不应再复活旧笔记', after.entries['entry-A'].note && after.entries['entry-A'].note.text, '');
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('=== ② JSON Feed：只有音频附件、无链接的播客条目（V09-04）===');
  {
    const feed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1', title: 'My Pod',
      items: [
        { id: 'ep-1', title: '第 1 期', attachments: [{ url: 'https://cdn.example.com/ep1.mp3', mime_type: 'audio/mpeg' }] },
        { title: '第 2 期（无 url/id）', attachments: [{ url: 'https://cdn.example.com/ep2.mp3', mime_type: 'audio/mpeg' }] },
      ],
    });
    let items = null, err = '';
    try { items = podcast.parseJsonFeed(feed); } catch (e) { err = e.message; }
    eq('② 解析出 2 条（含仅音频直链条目）', items && items.length, 2);
    ok('② 仅音频条目以音频直链为 url 且标记 podcast',
      !!(items && items[1] && items[1].podcast === true && items[1].audioUrl === 'https://cdn.example.com/ep2.mp3' && items[1].url === 'https://cdn.example.com/ep2.mp3'), err);
  }

  console.log('=== ③ 评论图片下载失败不得导致归档链接错位（V09-08）===');
  {
    const d = tmpDir('comments');
    const media = path.join(d, '视频 [BV1xx411c7mD].mp4');
    fs.writeFileSync(media, 'fake');
    const io = {
      getJson: async url => {
        if (url.includes('/view')) return { code: 0, data: { aid: 123, owner: { mid: 999, name: 'UP' }, title: '测试视频' } };
        return { code: 0, data: { replies: [{ rpid: 42, member: { mid: 1, uname: 'A' }, content: { message: 'hi', pictures: [
          { img_src: 'https://i0.example.com/1.jpg' }, { img_src: 'https://i0.example.com/2.jpg' },
        ] }, like: 3, ctime: 1700000000 }], cursor: { next: 0, is_end: true } } };
      },
      getBin: async url => {
        if (url.includes('/1.jpg')) throw new Error('模拟第 1 张下载失败');
        return Buffer.from('IMG2');
      },
      writeFile: (p, data) => fs.writeFileSync(p, data),
      mkdir: p => fs.mkdirSync(p, { recursive: true }),
    };
    const r = await comments.archiveComments({ mediaPath: media, site: 'bilibili', uploader: 'UP', opts: { downloadImages: true }, io });
    ok('③ 单张下载失败不中断归档', r && r.ok === true, r && r.reason);
    eq('③ 实际落盘图片 1 张', r.imageFiles.length, 1);
    const md = fs.readFileSync(r.archivePath, 'utf8');
    const rel = path.basename(r.imageFiles[0]);
    const stem = path.basename(media).replace(/\.[^.\\/]+$/, '');
    ok('③ 归档里的相对链接必须指向实际落盘文件 ' + rel,
      md.includes('comments-img/' + stem + '/' + rel) && !md.includes('comments-img/' + stem + '/01_'),
      md.slice(md.indexOf('!['), md.indexOf('![') + 120));
    ok('③ 图片全部失败时不应谎报「已下载到 comments-img」', !md.includes('已下载到 comments-img/') || r.imageCount > 0);
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('=== ④ UI：引擎模型下载成功后须清理进度态，删除后能重新下载（V09-06/07）===');
  {
    const m = /async function dlAsrEngineModel\([\s\S]*?\n\}/.exec(uiSrc);
    ok('④ 找到 dlAsrEngineModel 函数', !!m);
    const body = m ? m[0] : '';
    ok('④ 成功分支 delete window._asrEngProg[key]（否则删除模型后按钮消失）',
      !/window\._asrEngProg\[key\]\s*=\s*100/.test(body) && /delete\s+window\._asrEngProg\[key\]/.test(body), body.slice(body.indexOf('const r = await'), body.indexOf('} catch (e)')));
  }

  console.log('=== ⑤ UI：评论区抽屉切文件后旧请求失败不得污染新评论区（V09-08）===');
  {
    const m = /function drawerCommentsFetch\(\)[\s\S]*?\n\}/.exec(uiSrc);
    ok('⑤ 找到 drawerCommentsFetch 函数', !!m);
    const body = m ? m[0] : '';
    const catchPart = body.slice(body.indexOf('.catch('));
    ok('⑤ catch 分支校验 _drawerCm.path !== _lastLibClick', /_drawerCm\.path\s*!==\s*_lastLibClick/.test(catchPart), catchPart.slice(0, 240));
  }

  console.log('=== ⑥ 共享原生运行时删除须告知受影响引擎（V09-06/07）===');
  {
    ok('⑥ deleteNativeRuntime 返回 affectedEngines（共享运行时不只影响一个引擎）', /affectedEngines/.test(asrSrc));
    ok('⑥ UI 删除运行时确认框提示共享影响', /共用|共享运行时|同时影响/.test(uiSrc));
  }

  console.log('=== ⑦ queue：恢复快照段无重复 _podcast 键（V09-04）===');
  {
    const i = queueSrc.indexOf('class DownloadQueue');
    const seg = queueSrc.slice(i, i + 12000);
    ok('⑦ 无重复 _podcast 属性', (seg.match(/_podcast:\s*!!meta\._podcast/g) || []).length <= 1);
  }

  console.log(`\n汇总: ${pass}/${pass + fail} PASS`);
  if (fail > 0) process.exitCode = 1;
}

main().catch(e => { console.error(e); process.exitCode = 1; });
