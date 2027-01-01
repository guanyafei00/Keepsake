// 链接识别：URL 模式匹配分流 + yt-dlp 探测兜底
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const enc = require('./enc');
const { TolerantDecoder } = require('./dec');   // #46⑤ 引擎输出 UTF-8 优先、GBK 回退容错解码
const { ytDlpProxyArgs } = require('./proxyargs');   // 带凭据代理不进 argv（P3）
const procreg = require('./procregistry');   // 退出只杀登记 PID（P2）

let BIN = path.join(__dirname, '..', 'resources', 'bin');
const { createResolver } = require('./engine_paths');   // P1-10 统一 pick（engines 优先）
const _resolver = createResolver({ bundledDir: BIN });
let COOKIE_PATH = path.join(__dirname, '..', 'resources', 'cookies.txt');
let PROXY = null;
function setBinDir(dir, enginesDir) { BIN = dir; _resolver.configure({ bundledDir: dir, enginesDir: enginesDir || null }); }
function setCookiePath(p) { COOKIE_PATH = p; }   // 登录后识别探针也带上 cookie
function setProxy(p) { PROXY = p || null; }

// 已知图片/图文站 → gallery-dl（命中即信任，不做网络探测）
const GALLERY_PATTERNS = [
  // P3 形态误认：域名一律锚定 host 边界（(?:^|\.|//)域(?:[/:?#]|$)），
  // evilpixiv.net、pixiv.net.evil.com、路径里带 pixiv.net 字样不再误认图站。
  /(?:^|\.|\/\/)space\.bilibili\.com\/\d+/i,        // B站 UP 主页（动态图片流）
  /(?:^|\.|\/\/)bilibili\.com\/opus\/\d+/i,         // B站图文动态
  /(?:^|\.|\/\/)pixiv\.net(?:[/:?#]|$)/i,
  /(?:^|\.|\/\/)(?:twitter\.com|x\.com)(?:[/:?#]|$)/i,   // X/Twitter
  /(?:^|\.|\/\/)instagram\.com(?:[/:?#]|$)/i,
  /(?:^|\.|\/\/)weibo\.(?:com|cn)(?:[/:?#]|$)/i,
  /(?:^|\.|\/\/)(?:huashi6\.com|artstation\.com)(?:[/:?#]|$)/i,
  /(?:^|\.|\/\/)(?:danbooru\.donmai\.us|gelbooru\.com|yande\.re|konachan\.com)(?:[/:?#]|$)/i,
  /(?:^|\.|\/\/)(?:imgur\.com|flickr\.com)(?:[/:?#]|$)/i,
  /(?:^|\.|\/\/)(?:reddit\.com|redd\.it)(?:[/:?#]|$)/i,   // Reddit 帖子/用户/版面
  /(?:^|\.|\/\/)pinterest\.[a-z.]+\//i, /(?:^|\.|\/\/)pin\.it\//i,   // Pinterest（含 pin.it 短链与地区域）
  /(?:^|\.|\/\/)tumblr\.com(?:[/:?#]|$)/i,             // Tumblr 博客/帖子
  /(?:^|\.|\/\/)lofter\.com(?:[/:?#]|$)/i,             // Lofter（BLOG.lofter.com / i.lofter.com 等子域）
];

// 直连探测站：yt-dlp 已无法解析（抖音 a_bogus JSVMP 签名 / 快手 GraphQL+cookie），
// 走隐藏窗口让页面自己过反爬，webRequest 截获 CDN 直链（directprobe.js）。
// 小红书（#32）：笔记页（explore / discovery/item）与分享短链（xhslink.com）交由 direct 引擎
// 的隐藏窗口读取 __INITIAL_STATE__ 提取无水印图组/MP4；主站其他页面（用户主页等）不放行，
// 避免误把整站当单篇内容探测
const DIRECT_PATTERNS = [
  /(?:^|\.)douyin\.com\//i,          // 抖音网页/分享页（含 v.douyin.com 短链）
  /(?:^|\.)kuaishou\.com\//i,        // 快手
  /chenzhongtech\.com/i,             // 快手老域名
  /(?:^|\.)xiaohongshu\.com\/(?:explore|discovery\/item)\//i,   // 小红书笔记页（图文/视频笔记）
  /(?:^|\.|\/\/)xhslink\.com\//i,    // 小红书分享短链（裸域 xhslink.com/...，协议后无子域需容许 // 前缀）
];
// HLS/DASH 分段流直链（2026-11-29 功能⑧）：.m3u8/.mpd 不是文件本体是索引——必须走 yt-dlp
// （generic extractor 原生支持 HLS 下载+ffmpeg 合并），绝不能落 direct 引擎当普通文件下（下出来是播不了的索引文本）
const HLS_PATTERNS = [/\.m3u8(\?|$)/i, /\.mpd(\?|$)/i];

const VIDEO_HINTS = [
  /bilibili\.com\/video\//i,
  /youtube\.com|youtu\.be/i,
  /v\.qq\.com/i, /ixigua\.com/i,
  /tiktok\.com/i,   // TikTok：yt-dlp 提取器可用，但需要代理网络（queue 侧会带 --proxy）
  /twitch\.tv/i, /vimeo\.com/i, /dailymotion\.com/i,
];

// 文章页 → article 引擎（进程内隐藏窗口抓取，lib/article.js；公众号/知乎/B站专栏/CSDN/博客园/掘金等）。
// 放在 VIDEO_HINTS 判定之后即可（两者无交集），但绝不含 B 站视频 /video/ ——重点自测项：
// bilibili.com/video/BVxxx 仍走 yt-dlp，只有 /read/cv 专栏进文章引擎
const ARTICLE_PATTERNS = [
  /mp\.weixin\.qq\.com\/s/i,                          // 微信公众号文章（/s 或 /s?__biz=）
  /bilibili\.com\/read\/cv/i,                         // B 站专栏
  /(?:^|\.)zhihu\.com\/(?:question\/\d+|p\/\d+)/i,    // 知乎问答/回答与专栏文章（zhuanlan.zhihu.com/p/…）
  /blog\.csdn\.net\//i,                               // CSDN 博客
  /cnblogs\.com\/[^/]+\/p\//i,                        // 博客园
  /juejin\.cn\/post\//i,                              // 掘金
  /sspai\.com\/post\//i,                              // 少数派
  /jianshu\.com\/p\//i,                               // 简书
];

// RSS/Atom feed 链接 → 订阅检查器（subs.js），不当单篇内容抓。模式刻意保守：只认「路径尾段」
// 与常见 feed 查询参数——feed 的常见形态就这几样（WordPress /feed/、/rss、atom.xml、index.xml、
// ?feed=rss2、FeedBurner、Blogger feeds/posts/default、reddit .rss），更冷门的样子宁可识别不了
// 也别误伤普通文章页；判定顺序在 ARTICLE_PATTERNS 之后（两者撞车时文章页优先）
const FEED_PATTERNS = [
  /\/feed\/?([?#]|$)/i,                      // /feed /feed/ /feed?xxx（WordPress 等）
  /\/rss\/?([?#]|$)/i,                       // /rss /rss/
  /\/atom\/?([?#]|$)/i,                      // /atom /atom/
  /\/(rss|atom|feeds?)\.(xml|php)([?#]|$)/i,  // feed.xml / rss.xml / atom.xml / feeds.xml / feeds.php
  /\/index\.xml([?#]|$)/i,                   // 部分静态博客约定
  /\.rss([?#]|$)/i,                          // reddit 等以 .rss 结尾的 feed
  /[?&]feed=(rss2?|atom|xml)?/i,             // ?feed=rss2 / ?feed=atom / ?feed=
  /[?&](rss|atom)=/i,                         // ?rss=1 / ?atom=1
  /feedburner\.com\/[a-z]/i,                 // FeedBurner 托管 feed
  /\/feeds\/posts\/default/i,                // Blogger
  // V09-04 JSON Feed（jsonfeed.org）：形如 /feed.json、/rss.json、/jsonfeed、
  // /feed/index.json。只认路径里带 feed/rss/atom 字样的 .json——不把所有
  // .json 都当 feed（普通站的 index.json / api.json 多是数据接口，误伤代价大）。
  /\.(?:jsonfeed)([?#]|$)/i,                 // xxx.jsonfeed
  /\/(?:feed|rss|atom|feeds?|jsonfeeds?)\.json([?#]|$)/i,   // /feed.json /rss.json /feeds.json
  /\/(?:feed|rss|atom|feeds?|json)\/[^?#]*\.json([?#]|$)/i,   // /feed/index.json
  /\/(?:jsonfeed|json-feed)([?#]|$)/i,        // /jsonfeed /json-feed（无扩展名形态）
];
function isFeedUrl(u) { return FEED_PATTERNS.some(re => re.test(String(u || ''))); }

function classify(url) {
  const u = url.trim();
  if (!/^https?:\/\//i.test(u)) return { engine: 'invalid', reason: '不是 http(s) 链接' };
  // B站合集/系列页 → yt-dlp（BilibiliCollectionList/SeriesList 提取器，实测 119 项 flat 秒回）。
  // 必须在 space.bilibili.com 通用规则之前：gallery-dl 不认合集页，会整单失败
  if (/space\.bilibili\.com\/\d+\/lists\/\d+/i.test(u) ||
      /space\.bilibili\.com\/\d+\/channel\/(?:collectiondetail|seriesdetail)\?/i.test(u)) return { engine: 'yt-dlp' };
  // 微信视频号：无任何开放提取器（需微信客户端私有协议），粘贴链接诚实拒绝并引导到受控浏览器：
  // 主窗口点【📹 视频号】打开 persist:channels 持久会话窗口，官方页面正常浏览，
  // 播放后点窗口内【📥 归档】即可截获媒体流入队（embed_browser.js）
  if (/channels\.weixin\.qq\.com/i.test(u))
    return { engine: 'invalid', reason: '微信视频号请在界面中点击【视频号】通过受控浏览器浏览并一键归档' };
  if (HLS_PATTERNS.some(re => re.test(u))) return { engine: 'yt-dlp' };   // 功能⑧：HLS/DASH 索引流先于 direct 判定
  if (DIRECT_PATTERNS.some(re => re.test(u))) return { engine: 'direct' };
  if (GALLERY_PATTERNS.some(re => re.test(u))) return { engine: 'gallery-dl' };
  if (VIDEO_HINTS.some(re => re.test(u))) return { engine: 'yt-dlp' };
  if (ARTICLE_PATTERNS.some(re => re.test(u))) return { engine: 'article' };
  // feed 链接不是单篇内容：贴进下载框会被 queue:add 拦下并提示去订阅页添加（UI 显示 📡 RSS 订阅）
  if (isFeedUrl(u)) return { engine: 'feed' };
  return { engine: 'unknown' }; // 交给 yt-dlp 探测（1000+ 站兜底）；纯博客文章页探测失败可手动确认
}

// yt-dlp 探测：拿到标题/UP主/时长/封面；flat-playlist 秒级识别合集
function probe(url, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const cookie = COOKIE_PATH;
    const args = ['--ignore-config', '--dump-single-json', '--flat-playlist', '--no-warnings', '--skip-download', '--encoding', 'utf-8'];
    if (fs.existsSync(cookie)) args.push('--cookies', cookie);
    args.push(...ytDlpProxyArgs(PROXY, COOKIE_PATH ? path.dirname(COOKIE_PATH) : null));
    args.push(url.trim());
    let out = '';
    const dec = new TolerantDecoder();   // yt-dlp 已强制 --encoding utf-8；GBK 回退保险（#46⑤）
    const child = procreg.register(spawn(_resolver.pick(process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'), args, { windowsHide: true }));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    // P3 stdout 上限：--dump-single-json 合集可达数 MB，32MB 封顶防异常
    // 输出撑爆内存；超限杀进程按解析失败处理。stderr 持续排空防管道堵死。
    let outBytes = 0, outOverflow = false;
    child.stdout.on('data', d => {
      outBytes += d.length;
      if (outBytes > 32 * 1024 * 1024) { if (!outOverflow) { outOverflow = true; try { child.kill('SIGKILL'); } catch (e) {} } return; }
      out += dec.decode(d, { stream: true });
    });
    if (child.stderr) child.stderr.on('data', () => {});
    child.on('error', e => { clearTimeout(timer); resolve({ engine: 'yt-dlp', ok: false, reason: String(e) }); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0 || !out.trim()) return resolve({ engine: 'yt-dlp', ok: false, reason: '无法解析此链接' });
      try {
        const j = JSON.parse(out);
        resolve({
          engine: 'yt-dlp', ok: true,
          title: j.title || null,
          uploader: j.uploader || j.channel || null,
          duration: j.duration || null,
          thumbnail: j.thumbnail || null,   // #41 确认卡片封面（主进程拉取转 dataURL，遵守 CSP img-src）
          isPlaylist: !!j._type || (j.entries && j.entries.length > 0),
          entryCount: j.entries ? j.entries.length : 1,
          entries: (j.entries || []).slice(0, 200).map(en => ({ title: en.title || null, id: en.id || null, url: en.url || null, duration: en.duration || null })),   // 功能⑨ 分P挑选（flat-playlist 条目，截断 200）
          extractor: j.extractor_key || null
        });
      } catch (e) {
        resolve({ engine: 'yt-dlp', ok: false, reason: '解析输出失败' });
      }
    });
  });
}

// 统一入口：识别 + （视频侧）元数据探测
// timeoutMs 可透传探测超时（#41 确认流用 25s）；缺省 30s（与队列路径同参数）
async function identify(url, timeoutMs = 30000) {
  const c = classify(url);
  if (c.engine === 'gallery-dl') return { engine: 'gallery-dl', ok: true, title: null, uploader: null };
  if (c.engine === 'invalid') return c;
  // 直连站不做 yt-dlp 元数据探测（注定失败白等 30 秒）；标题由 directprobe 加载页面时现取
  if (c.engine === 'direct') return { engine: 'direct', ok: true, title: null, uploader: null };
  // 文章站不做 yt-dlp 探测（文章页没有视频元数据，探测必失败白等 30 秒）；标题由文章流水线抓取后回填
  if (c.engine === 'article') return { engine: 'article', ok: true, title: null, uploader: null };
  // feed 不做 yt-dlp 探测（feed XML 没有视频元数据，探测必失败白等 30 秒）；标题由订阅首检从 feed 里取
  if (c.engine === 'feed') return { engine: 'feed', ok: true, title: null, uploader: null };
  const p = await probe(url, timeoutMs);
  return p;
}

// ---- #41 确认卡片数据组装（纯函数，单测覆盖）----
// 把 identify()/probe() 的原始结果组装成渲染层直接可用的确认卡片数据：
//   mode: meta（有标题/作者元数据）| gdl（图站走 gallery-dl）| direct（直连引擎）
//       | article（文章引擎）| fail（探测失败，可「仍要添加」）| invalid | feed
// cover 字段此处透传原始 URL，由主进程 IPC 层拉取转 dataURL（CSP img-src 只许 self/data:）
function fmtDuration(sec) {
  const s = Math.floor(Number(sec) || 0);
  if (s <= 0) return null;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`;
}

function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./i, ''); } catch (e) { return ''; }
}

function confirmCard(url, meta = {}) {
  const domain = domainOf(url);
  const engine = meta && meta.engine;
  if (engine === 'invalid') return { mode: 'invalid', reason: (meta && meta.reason) || '不支持的链接', domain };
  if (engine === 'feed') return { mode: 'feed', domain };
  if (engine === 'gallery-dl') return { mode: 'gdl', domain };
  if (engine === 'direct') return { mode: 'direct', domain };
  if (engine === 'article') return { mode: 'article', domain };
  if (meta && meta.ok) {
    return {
      mode: 'meta', domain,
      title: String(meta.title || domain || url).slice(0, 120),   // flat playlist 偶发无标题：域名兜底
      uploader: meta.uploader || null,
      durationText: fmtDuration(meta.duration),
      cover: meta.thumbnail || null,
      isPlaylist: !!meta.isPlaylist,
      entryCount: meta.entryCount || 1,
      entries: Array.isArray(meta.entries) && meta.entries.length ? meta.entries : null,   // 功能⑨：分P挑选数据源
    };
  }
  return { mode: 'fail', domain, reason: (meta && meta.reason) || '无法解析此链接' };
}

module.exports = { identify, classify, probe, confirmCard, setBinDir, setCookiePath, setProxy, isFeedUrl, FEED_PATTERNS };
