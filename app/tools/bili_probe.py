"""bili-probe: B站UP主动态列表探针（只读列表，不下载）。
用法: bili-probe.exe <UID> [cookies.txt] [pages] [budget_seconds]
输出(JSON stdout): {"code":0,"items":[{"id","type":"video|opus|text","title","text"}]}
text 与消费端统一字段对齐（关键词过滤读 text）；title 为截断展示名，text 为全文。
带 wbi 签名（yt-dlp 同款算法）+ 每次刷新游客指纹，下载一律交给官方引擎。
pages=翻页数（默认2）：登录态下充电专属图文会占据动态列表前排，多翻页才能看到穿插其中的投稿视频。
"""
import sys, json, urllib.request, urllib.parse, hashlib, time

# Windows 控制台/管道默认 GBK，emoji 会炸编码——强制 UTF-8
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.stderr.reconfigure(encoding='utf-8', errors='replace')

UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
MIXIN_TAB = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
             33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
             61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
             36, 20, 34, 44, 52]


def retry_sleep(attempt, remaining):
    """-352 退避睡眠：名义 45/60/75s，但绝不越过总预算（预留 25s 给重试请求+收尾）。
    剩余不够睡一轮有意义的退避时返回 None，调用方立即以 -352 失败而非被调用方杀掉。"""
    want = 45 + attempt * 15
    room = remaining - 25
    if room < 5:
        return None
    return min(want, room)


def http_json(url, headers, timeout=20):
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with op.open(urllib.request.Request(url, headers=headers), timeout=max(1, timeout)) as r:
        return json.load(r)


def get_mixin_key(timeout=20):
    """nav 接口拿 wbi key（无需登录），计算 mixin key"""
    j = http_json('https://api.bilibili.com/x/web-interface/nav',
                  {'User-Agent': UA, 'Referer': 'https://www.bilibili.com/'}, timeout=timeout)
    wbi = (j.get('data') or {}).get('wbi_img') or {}
    img = (wbi.get('img_url') or '').rsplit('/', 1)[-1].split('.')[0]
    sub = (wbi.get('sub_url') or '').rsplit('/', 1)[-1].split('.')[0]
    raw = img + sub
    return ''.join(raw[i] for i in MIXIN_TAB if i < len(raw))[:32]


def wbi_sign(params, mixin_key):
    """对参数做 wbi 签名，返回含 w_rid/wts 的完整参数"""
    params = dict(params)
    params['wts'] = int(time.time())
    items = sorted(params.items())
    query = urllib.parse.urlencode(items)
    w_rid = hashlib.md5((query + mixin_key).encode()).hexdigest()
    params['w_rid'] = w_rid
    return params


def cookie_header(path):
    pairs = []
    try:
        for line in open(path, encoding='utf-8'):
            p = line.rstrip('\n').split('\t')
            if len(p) >= 7 and 'bilibili' in p[0]:
                pairs.append(f'{p[5]}={p[6]}')
    except OSError:
        pass
    return '; '.join(pairs)


def refresh_guest_cookie(timeout=15):
    """每次运行刷新游客指纹（spi 派发新 buvid——游客浏览的正常行为，风控盯的是单指纹频率）"""
    op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    req = urllib.request.Request('https://api.bilibili.com/x/frontend/finger/spi', headers={
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    })
    with op.open(req, timeout=max(1, timeout)) as r:
        j = json.load(r)
    d = j.get('data') or {}
    return {'buvid3': d.get('b_3', ''), 'buvid4': d.get('b_4', ''), 'b_nut': d.get('b_nut', '')}


def parse_items(data):
    """从 feed/space 的 data 里解析动态条目（含新版 draw.items[].src 图片结构）"""
    items = []
    for it in (data or {}).get('items') or []:
        dyn = (it.get('modules') or {}).get('module_dynamic') or {}
        major = dyn.get('major') or {}
        archive = major.get('archive')
        if archive and archive.get('bvid'):
            t = archive.get('title', '') or ''
            items.append({"id": archive['bvid'], "type": "video", "title": t, "text": t})
            continue
        # 图文/图片动态：只有带图片的才值得下载；纯文字动态无媒体，标记 text
        opus = major.get('opus') or {}
        draw = major.get('draw') or {}
        pics = opus.get('pictures') or draw.get('pictures') or []
        if not pics:
            # 新版 API：图片在 draw.items[]（每项带 src 的节点）——漏识别会把图文误判成纯文字
            pics = [n for n in (draw.get('items') or []) if (n or {}).get('src')]
        if pics:
            desc = ''
            for n in (dyn.get('richtext') or {}).get('nodes') or []:
                if n.get('type') == 'RICH_TEXT_NODE_TYPE_TEXT':
                    desc = n.get('text') or ''
                    break
            # P2（v0.4.5 审查第三批④）：只出 title 时消费端 kwMatch 读 text
            # 拿到 undefined，设关键词的订阅整批被过滤吞掉。text 出全文
            # （关键词可能在 30 字之后），title 保留截断展示名。
            items.append({"id": it.get('id_str'), "type": "opus", "title": desc[:30], "text": desc, "pics": len(pics)})
        else:
            items.append({"id": it.get('id_str'), "type": "text", "title": '', "text": ''})
    return items


PROBE_VERSION = '2026.12.27'   # mac 引擎自愈闸用：engines_boot 装后 spawn --version 验证能跑（本次：登录态保留会话指纹）


def main():
    # --version / -h：健康探测专用（engines_boot quickProbe 走这条，不碰网络，退出码 0）
    if len(sys.argv) >= 2 and sys.argv[1] in ('-v', '--version', '-h', '--help'):
        print(json.dumps({"code": 0, "version": PROBE_VERSION,
                          "msg": "usage: bili-probe <UID> [cookies.txt] [pages]"}))
        return 0
    if len(sys.argv) < 2:
        print(json.dumps({"code": -1, "msg": "usage: bili-probe <UID> [cookies.txt] [pages]"}))
        return 2
    uid = sys.argv[1]
    cookie = cookie_header(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] != '-' else ''
    try:
        # pages: 数字=翻 N 页；'all'=全量（一直翻到没有更多）
        pages = sys.argv[3] if len(sys.argv) > 3 else '2'
        pages = 'all' if str(pages).lower() == 'all' else max(1, min(6, int(pages)))
    except ValueError:
        pages = 2
    # 总预算（秒）：调用方按其超时下发（增量 2 页=115、全量=895）；缺省 115 与增量口径一致。
    # 旧实现 -352 三次睡眠共 180s+请求，必然超过增量调用方 120s 被杀、重试永远等不到。
    try:
        budget = max(10.0, min(3600.0, float(sys.argv[4]))) if len(sys.argv) > 4 else 115.0
    except ValueError:
        budget = 115.0
    deadline = time.monotonic() + budget
    remaining = lambda: deadline - time.monotonic()
    # 合并新派发的游客指纹。只补缺失键、不覆盖已有值：登录态 cookies.txt 自带与
    # SESSDATA 绑定的 buvid3/buvid4，覆盖成新游客指纹会话不一致，易触发 HTTP 412/风控
    # （W2 审查：mac 端登录后仍探针失败的疑因之一）；游客态无存量键则照常派发新指纹。
    def merge_fingerprint(cur, fresh):
        parts = [p for p in (cur or '').split('; ') if p]
        have = {p.split('=')[0]: p for p in parts}
        for k, v in (fresh or {}).items():
            if v and k not in have:
                have[k] = f'{k}={v}'
        return '; '.join(have.values())
    try:
        fresh = refresh_guest_cookie(timeout=min(15, remaining()))
        cookie = merge_fingerprint(cookie, fresh)
    except Exception:
        pass  # 指纹刷新失败就用存量 cookie

    headers = {
        'User-Agent': UA,
        'Referer': f'https://space.bilibili.com/{uid}/',
    }
    if cookie:
        headers['Cookie'] = cookie

    op = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def fetch_feed(extra_params):
        """请求一页动态（-352 间歇性风控：等 45-90s 换新指纹重试，最多 4 次）"""
        try:
            mixin = get_mixin_key(timeout=min(20, remaining()))
            signed = wbi_sign(dict({'host_mid': uid}, **extra_params), mixin)
            url = 'https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?' + urllib.parse.urlencode(signed)
        except Exception:
            # wbi 失败降级为裸请求
            q = dict({'host_mid': uid}, **extra_params)
            url = 'https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space?' + urllib.parse.urlencode(q)
        for attempt in range(4):
            if remaining() <= 2:
                print(json.dumps({"code": -352, "msg": "probe budget exhausted"}, ensure_ascii=False))
                sys.exit(1)
            try:
                with op.open(urllib.request.Request(url, headers=headers), timeout=max(1, min(20, remaining()))) as r:
                    j = json.load(r)
            except Exception as e:
                print(json.dumps({"code": -1, "msg": f"request failed: {e}"}, ensure_ascii=False))
                sys.exit(1)
            if j.get('code') == 0:
                return j.get('data') or {}
            if j.get('code') == -352 and attempt < 3:
                nap = retry_sleep(attempt, remaining())
                if nap is None:
                    print(json.dumps({"code": -352, "msg": j.get('message', '')}, ensure_ascii=False))
                    sys.exit(1)
                time.sleep(nap)
                try:
                    fresh = refresh_guest_cookie(timeout=min(15, remaining()))   # 每次重试换新指纹
                    headers['Cookie'] = merge_fingerprint(headers.get('Cookie', '') or cookie, fresh)
                except Exception:
                    pass
                continue
            print(json.dumps({"code": j.get('code'), "msg": j.get('message', '')}, ensure_ascii=False))
            sys.exit(1)
        return {}

    items = []
    offset = ''
    page = 0
    partial = False
    partial_reason = ''
    while True:
        page += 1
        params = {'offset': offset} if offset else {}
        data = fetch_feed(params)
        items.extend(parse_items(data))
        if not data.get('has_more'):
            break
        offset = data.get('offset') or ''
        if not offset:
            # P2：has_more 却无游标 = 清单残缺，明示 partial 不当完整
            # （增量检查翻满设计窗口页数时游标缺失无关，不标，免基线永建不成）
            partial = (pages == 'all' or page < pages)
            partial_reason = 'B站动态清单不完整：还有更多但翻页游标丢失，未观察到的内容将在下轮补查'
            break
        if pages != 'all' and page >= pages:
            break
        time.sleep(min(1.5, max(0, remaining() - 2)))   # 翻页间隔，防触发频率风控（不越预算）
    out = {"code": 0, "items": items}
    if partial:
        out["partial"] = True
        out["partialReason"] = partial_reason
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
