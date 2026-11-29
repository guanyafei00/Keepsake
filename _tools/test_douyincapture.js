// douyincapture.detailToInfo 单测：node _tools/test_douyincapture.js
'use strict';
const dc = require('../app/lib/douyincapture.js');
let pass = 0, fail = 0;
function eq(name, got, want) {
  const ok = got === want;
  ok ? pass++ : fail++;
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (ok ? '' : ` — got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));
}
const PAGE = 'https://www.douyin.com/video/7704278089505695333';

// 真实结构样例：1080p h264 高码率 + 4K h265 低码率（Captae 注释实测场景）+ bytevc2 + 720p h265
const detail = {
  aweme_id: '7704278089505695333',
  desc: '这首歌的频率太快了，就像逝去的青春 #夜间巡航 #钢琴 #海伦电钢琴 @官方账号',
  author: { nickname: '大桓桓呀Aileen', sec_uid: 'MS4wLjABAAAAxx' },
  duration: 93346,
  video: {
    duration: 93346,
    vcodec: 'h264',
    cover: { url_list: ['https://p3-sign.cover/x.jpeg'] },
    origin_cover: { url_list: ['https://p3-sign.ox.jpeg'] },
    play_addr: { uri: 'v0300fg', url_list: ['https://www.douyin.com/aweme/v1/play/?fallback=test'], data_size: 0, vcodec: '' },
    bit_rate: [
      { gear_name: 'bytevc2_1080p_0', bit_rate: 2200000, play_addr: { url_list: ['https://cdn/bytevc2_1080.mp4'], data_size: 25794990, vcodec: 'bytevc2' } },
      { gear_name: 'h265_4K_0', bit_rate: 2400000, play_addr: { url_list: ['https://cdn/h265_4k.mp4'], data_size: 28117600, vcodec: 'h265' } },
      { gear_name: 'h264_1080p_0', bit_rate: 5800000, play_addr: { url_list: ['https://cdn/h264_1080.mp4'], data_size: 67617800, vcodec: 'h264' } },
      { gear_name: 'h265_720p_0', bit_rate: 837808, play_addr: { url_list: ['https://cdn/h265_720.mp4'], data_size: 9779270, vcodec: 'h265' } },
      { gear_name: 'h264_720p_0', bit_rate: 1200000, play_addr: { url_list: ['https://cdn/h264_720.mp4'], data_size: 14000000, vcodec: 'h264' } },
    ],
  },
};

const info = dc.detailToInfo(detail, PAGE);
eq('类型 video', info && info._type, 'video');
eq('id', info && info.id, '7704278089505695333');
eq('标题在 # 处截断', info && info.title, '这首歌的频率太快了，就像逝去的青春');
eq('作者', info && info.uploader, '大桓桓呀Aileen');
eq('时长（ms→s）', info && info.duration, 93.346);
eq('封面', !!(info && info.thumbnail), true);
eq('Referer 头', info && info.http_headers.Referer, 'https://www.douyin.com/');

const ids = info.formats.map(f => f.format_id);
eq('bytevc2(h266) 全剔', ids.includes('bytevc2_1080p_0'), false);
eq('h265 4K 弱档剔除（有 h264 在）', ids.includes('h265_4K_0'), false);
eq('h265 720p 剔除', ids.includes('h265_720p_0'), false);
eq('h264 1080p 保留', ids.includes('h264_1080p_0'), true);
eq('h264 720p 保留', ids.includes('h264_720p_0'), true);
eq('剩两档', info.formats.length, 2);
const top = info.formats.find(f => f.format_id === 'h264_1080p_0');
eq('tbr bps→kbps', top.tbr, 5800);
eq('filesize', top.filesize, 67617800);
eq('vcodec 标注', top.vcodec, 'h264');
eq('format url', top.url, 'https://cdn/h264_1080.mp4');

// ---- 无 h264 时 h265 保留 ----
const detail2 = JSON.parse(JSON.stringify(detail));
detail2.video.bit_rate = [
  { gear_name: 'h265_1080p_0', bit_rate: 2400000, play_addr: { url_list: ['https://cdn/h265.mp4'], data_size: 20000000, vcodec: 'h265' } },
];
const info2 = dc.detailToInfo(detail2, PAGE);
eq('无 h264 时 h265 保留', info2.formats.length, 1);

// ---- 无 bit_rate 时 play_addr 兜底 ----
const detail3 = JSON.parse(JSON.stringify(detail));
delete detail3.video.bit_rate;
detail3.video.play_addr = { url_list: ['https://cdn/direct.mp4'], data_size: 12345 };
const info3 = dc.detailToInfo(detail3, PAGE);
eq('play_addr 兜底单档', info3.formats.length, 1);
eq('兜底档 url', info3.formats[0].url, 'https://cdn/direct.mp4');

// ---- 标题截断边界 ----
eq('C# 不误截（短文保留）', dc.detailToInfo(Object.assign({}, detail, { desc: 'C# 编程课 基础篇' }), PAGE).title, 'C# 编程课 基础篇');
eq('空 desc 兜底', dc.detailToInfo(Object.assign({}, detail, { desc: '' }), PAGE).title, '抖音视频');
eq('超长截 120', (dc.detailToInfo(Object.assign({}, detail, { desc: '长'.repeat(200) }), PAGE).title || '').length, 120);

// ---- 图集 ----
const imgDetail = Object.assign({}, detail, {
  images: [{ url_list: ['https://img/1.jpg'] }, { url_list: ['https://img/2.jpg'] }, { url_list: ['https://img/3.jpg'] }],
});
const info4 = dc.detailToInfo(imgDetail, PAGE);
eq('图集 playlist', info4._type, 'playlist');
eq('图集 3 张', info4.entries.length, 3);
eq('图集 entry url', info4.entries[1].url, 'https://img/2.jpg');
eq('图集 ext', info4.entries[0].ext, 'jpg');

// ---- 负例 ----
eq('null detail', dc.detailToInfo(null, PAGE), null);
eq('无 video 无 images', dc.detailToInfo({ aweme_id: '1' }, PAGE), null);

console.log(`\n${fail ? fail + ' FAILED' : 'all ' + (pass + fail) + ' PASS'}（pass ${pass} / fail ${fail}）`);
process.exit(fail ? 1 : 0);
