// 2026-12-07 机制升级单测：douyincapture 格式升级 + directprobe 小红书精确选帖
// node _tools/test_mech_upgrade.js
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  console.log((g === w ? 'PASS' : 'FAIL') + ' | ' + name + (g === w ? '' : ' | got=' + g + ' want=' + w));
  if (g !== w) process.exitCode = 1;
};
const dc = require('../app/lib/douyincapture.js');
const dp = require('../app/lib/directprobe.js');

// ---- 抖音：H.265 码率感知 ----
const mkB = (gear, bit, codec, url, urlKey) => ({
  gear_name: gear, bit_rate: bit,
  play_addr: { url_list: url, url_key: urlKey || ('k_' + gear), vcodec: codec, data_size: bit * 60 },
});
const detail = {
  aweme_id: '111', desc: '测试视频 #tag', create_time: 1735689600,
  author: { nickname: '作者', sec_uid: 'sec1' },
  statistics: { play_count: 1234, digg_count: 99, comment_count: 7, share_count: 3 },
  duration: 60000,
  video: {
    bit_rate: [
      mkB('hd_1080p', 5800000, 'h264', ['https://api.amemv.com/aweme/v1/play/?x=x', 'https://www.douyinvod.com/cdn1?sig=a']),
      mkB('low_2160p_h265', 2400000, 'h265', ['https://www.douyinvod.com/cdn2?sig=b']),
      mkB('adapt_2160p_h265', 8000000, 'h265', ['https://www.douyinvod.com/cdn3?sig=c']),
      mkB('bytevc2_720p', 4000000, 'h266', ['https://www.douyinvod.com/cdn4?sig=d']),
      // 同 url_key 换 CDN 域名的重复档（应被 url_key 去重）
      mkB('hd_1080p', 5800000, 'h264', ['https://www.douyinvod.com/cdn-mirror?sig=e']),
    ],
  },
};
const info = dc.detailToInfo(detail, 'https://www.douyin.com/video/111');
eq('h265 码率感知：保留真高码率 h265', info.formats.map(f => f.format_id).sort(), ['adapt_2160p_h265', 'hd_1080p']);
eq('h266 全剔 + url_key 去重后共 2 档', info.formats.length, 2);
eq('CDN 优先：1080p 用 douyinvod 而非播放 API', /douyinvod/.test(info.formats.find(f => f.format_id === 'hd_1080p').url), true);
eq('h265 高码率档 vcodec=h265', info.formats.find(f => f.format_id === 'adapt_2160p_h265').vcodec, 'h265');
eq('upload_date YYYYMMDD', info.upload_date, '20250101');
eq('view_count←play_count', info.view_count, 1234);
eq('like_count←digg_count', info.like_count, 99);
eq('comment_count', info.comment_count, 7);
eq('repost_count←share_count', info.repost_count, 3);

// 无 h264 时 h265 全留
const detail2 = JSON.parse(JSON.stringify(detail));
detail2.video.bit_rate = [mkB('2160p_h265', 2400000, 'h265', ['https://www.douyinvod.com/x?sig=b'])];
const info2 = dc.detailToInfo(detail2, 'https://www.douyin.com/video/111');
eq('无 h264：h265 全留', info2.formats.length, 1);

// 图集 JPEG 优先
const detail3 = {
  aweme_id: '222', desc: '图集测试', create_time: null,
  images: [
    { url_list: ['https://p3.douyinpic.com/img/webp-to-xg.aheic', 'https://p3.douyinpic.com/img/real.jpeg?x=1'] },
    { url_list: ['https://p3.douyinpic.com/img/only.webp'] },
  ],
  video: {},
};
const info3 = dc.detailToInfo(detail3, 'https://www.douyin.com/note/222');
eq('图集 JPEG 优先', info3.entries[0].url, 'https://p3.douyinpic.com/img/real.jpeg?x=1');
eq('无 jpeg 退首项', info3.entries[1].url, 'https://p3.douyinpic.com/img/only.webp');
eq('无 create_time upload_date=null', info3.upload_date, null);

// ---- 小红书：精确选帖 ----
const mkState = (ids, currentNoteId) => ({
  note: { currentNoteId: currentNoteId || null, noteDetailMap: Object.fromEntries(ids.map(id => [id, { note: { noteId: id, title: 'T-' + id, imageList: [{ url: 'u_' + id }] } }])) },
});
eq('wantId 命中：选 URL 里的那条', dp.parseXhsState(mkState(['a', 'b'], 'a'), 'b').title, 'T-b');
eq('wantId 缺席 + currentNoteId 命中', dp.parseXhsState(mkState(['a', 'b'], 'b'), 'zzz').title, 'T-b');
eq('多条全锁不中：拒绝猜测', dp.parseXhsState(mkState(['a', 'b'], null), 'zzz'), null);
eq('唯一条目：无歧义直选', dp.parseXhsState(mkState(['only1'], null), null).title, 'T-only1');
eq('map 空 → null', dp.parseXhsState({ note: { currentNoteId: null, noteDetailMap: {} } }, null), null);

console.log(process.exitCode ? '\nFAILURES' : '\nall PASS');
