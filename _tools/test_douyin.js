// lib/douyin.js 单测（功能⑦ P1）：node _tools/test_douyin.js
'use strict';
const dy = require('../app/lib/douyin.js');
let pass = 0, fail = 0;
function eq(name, got, want) {
  const ok = got === want;
  ok ? pass++ : fail++;
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (ok ? '' : ` — got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));
}

// ---- videoId：路径式 ----
eq('dy.com/video', dy.videoId('https://www.douyin.com/video/7693510493986868901?previous_page=web_code_link'), '7693510493986868901');
eq('iesdouyin share/video', dy.videoId('https://www.iesdouyin.com/share/video/7704278089505695333/?region=CN'), '7704278089505695333');
eq('modal_id（精选页）', dy.videoId('https://www.douyin.com/jingxuan?modal_id=7693510493986868901'), '7693510493986868901');
eq('modal_id（个人主页）', dy.videoId('https://www.douyin.com/user/MS4wLjABAAAA?modal_id=7693510493986868901'), '7693510493986868901');
eq('share 前缀多余斜杠', dy.videoId('https://www.iesdouyin.com//share//video//7704278089505695333/'), '7704278089505695333');
eq('裸 www.douyin.com 主域无路径', dy.videoId('https://www.douyin.com/'), null);
// ---- videoId：排除项 ----
eq('v.douyin.com 短链不算（需先跟跳）', dy.videoId('https://v.douyin.com/iRNBh6C/'), null);
eq('live.douyin.com 排除', dy.videoId('https://live.douyin.com/123456789'), null);
eq('非 douyin 域排除', dy.videoId('https://www.bilibili.com/video/123456789'), null);
eq('id 含字母排除', dy.videoId('https://www.douyin.com/video/7693abc01'), null);
eq('id 太短排除', dy.videoId('https://www.douyin.com/video/123'), null);
eq('note 路径不算视频', dy.videoId('https://www.douyin.com/note/7693510493986868901'), null);
eq('modal_id 非纯数字排除', dy.videoId('https://www.douyin.com/jingxuan?modal_id=7693abc01'), null);

// ---- isShortUrl ----
eq('短链识别', dy.isShortUrl('https://v.douyin.com/iRNBh6C/'), true);
eq('非短链', dy.isShortUrl('https://www.douyin.com/video/7693510493986868901'), false);

// ---- usableDetail ----
eq('正常详情', dy.usableDetail('{"aweme_detail":{"aweme_id":"123","video":{}}}'), true);
eq('作品已删（明示）', dy.usableDetail('{"status_code":0,"aweme_detail":null,"filter_detail":{"filter_reason":"已删除"}}'), true);
eq('Argus 拦截空壳拒绝', dy.usableDetail('{"status_code":9,"aweme_detail":null,"filter_detail":{}}'), false);
eq('空 aweme_detail 拒绝', dy.usableDetail('{"status_code":2154}'), false);
eq('非 JSON 拒绝', dy.usableDetail('<html>Blocked by ArgusSecurityPlugin</html>'), false);
eq('截断 JSON 拒绝', dy.usableDetail('{"aweme_detail":{"aweme_id":"12'), false);
eq('aweme_detail 是数组拒绝', dy.usableDetail('{"aweme_detail":[]}'), false);

// ---- parseShareState：_ROUTER_DATA 结构 ----
const routerHtml = `<html><script>window._ROUTER_DATA = ${JSON.stringify({
  loaderData: { 'video_(7704278089505695333)/page': { videoInfoRes: { item_list: [{
    aweme_id: '7704278089505695333', desc: '测试视频 #日常', author: { nickname: '作者甲' },
    video: { play_addr: { uri: 'v0300fg10000', url_list: ['https://x'] },
      bit_rate: [
        { gear_name: 'normal_720_0', bit_rate: 837808, play_addr: { data_size: 1887436, uri: 'v0300fg10000-720' } },
        { gear_name: 'adapt_540_0', bit_rate: 401252, play_addr: { data_size: 897024, uri: 'v0300fg10000-540' } },
      ] } } ] } } },
})};</script></html>`;
const s1 = dy.parseShareState(routerHtml);
eq('ROUTER 解析 id', s1 && s1.id, '7704278089505695333');
eq('ROUTER 解析标题', s1 && s1.desc, '测试视频 #日常');
eq('ROUTER 解析作者', s1 && s1.author, '作者甲');
eq('ROUTER play_addr 有', s1 && s1.hasPlayAddr, true);
eq('ROUTER 清晰度档数', s1 && s1.qualityCount, 2);
eq('ROUTER 首档 gear', s1 && s1.qualities[0].gear, 'normal_720_0');
eq('ROUTER 首档 size', s1 && s1.qualities[0].size, 1887436);

// ---- parseShareState：JSON 转义/括号在字符串里的鲁棒性 ----
const trickyHtml = `<script>window._ROUTER_DATA = {"loaderData":{"video_(1)/page":{"videoInfoRes":{"item_list":[{"aweme_id":"7704278089505695333","desc":"含}括号和\\"引号\\"#日常","author":{},"video":{"play_addr":{"uri":"u1","url_list":["a"]},"bit_rate":[]}}]}}}}};</script>`;
const s2 = dy.parseShareState(trickyHtml);
eq('字符串内括号不破配对', s2 && s2.id, '7704278089505695333');
eq('转义标题完整', s2 && s2.desc, '含}括号和"引号"#日常');

// ---- parseShareState：aweme_detail 直挂 / 负例 ----
const s3 = dy.parseShareState(`<script>window.__INITIAL_STATE__ = {"aweme_detail":{"aweme_id":"1","video":{"play_addr":{"uri":"u"},"bit_rate":[]}}};</script>`);
eq('INITIAL_STATE 直挂', s3 && s3.id, '1');
eq('无内嵌数据返回 null', dy.parseShareState('<html>验证页</html>'), null);
eq('空串返回 null', dy.parseShareState(''), null);
eq('图集标记', dy.parseShareState(`<script>window._ROUTER_DATA = {"loaderData":{"note_(1)/page":{"videoInfoRes":{"item_list":[{"aweme_id":"9","images":[{"url":"x"}],"video":{"play_addr":{},"bit_rate":[]}}]}}}};</script>`) && true, true);

console.log(`\n${fail ? fail + ' FAILED' : 'all ' + (pass + fail) + ' PASS'}（pass ${pass} / fail ${fail}）`);
process.exit(fail ? 1 : 0);
