# -*- coding: utf-8 -*-
"""生成/刷新仓库内演示媒体（screenshots/demo-media），供 README 截图与本地评审对照使用。

设计要点：
- 路径仓库相对，不写任何机器绝对路径；可用环境变量 KEEPSAKE_DEMO_MEDIA 覆盖输出目录。
- 图片用 PIL 生成：渐变+山峦剪影+天体+星点的抽象构图（不模仿任何真实作品）。
- 视频用系统 ffmpeg 生成 4 秒 testsrc2 小样本（几百 KB），保证档案库视频分组可见；
  文件名与 demo-userdata/subs.json 的演示订阅一一对应（--videos 生成）。
- mtime 分层：bilibili/youtube 最老 → twitter 中间 → pixiv(wlop) 最新，
  让巡检页「最近入库」稳定显示插画精选组。
用法：python _tools/gen_demo_media.py [--videos]
"""
import math
import os
import random
import shutil
import subprocess
import sys
import time

from PIL import Image, ImageDraw, ImageFilter

REPO_ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
DEMO_ROOT = os.path.normpath(os.environ.get("KEEPSAKE_DEMO_MEDIA") or os.path.join(REPO_ROOT, "screenshots", "demo-media"))

# 文件名与旧演示清单一致（订阅/任务演示数据按这些名字展示）
VIDEOS = [
    ("bilibili/影视飓风", "2026 年度旗舰手机影像横评 [BV1demo3].mp4"),
    ("bilibili/影视飓风", "【4K】我们造了一台能上网的天线 [BV1demo1].mp4"),
    ("bilibili/影视飓风", "【4K】把相机绑在无人机上穿过峡谷 [BV1demo2].mp4"),
    ("bilibili/老饭骨", "一只鸡的十种吃法（上） [BV1demo5].mp4"),
    ("bilibili/老饭骨", "家常红烧肉，肥而不腻的诀窍 [BV1demo4].mp4"),
    ("youtube/NASA", "Artemis II mission overview [demoid1].mp4"),
    ("youtube/NASA", "To the Moon and Mars - 2026 update [demoid2].mp4"),
]
IMAGES = [
    ("pixiv/wlop", ["插画精选_%02d.png" % i for i in range(1, 9)]),
    ("twitter/nasa", ["196000000098765432%s_1.jpg" % i for i in range(1, 5)]),
    ("twitter/natgeo", ["195000000012345678%s_1.jpg" % i for i in range(1, 7)]),
]

# 每张图一组配色（上下渐变端点）
PALETTES = [
    ((28, 40, 72), (196, 120, 74)),
    ((40, 22, 56), (220, 150, 90)),
    ((16, 60, 60), (230, 200, 120)),
    ((50, 24, 40), (150, 180, 220)),
    ((20, 34, 52), (90, 200, 160)),
    ((60, 30, 20), (240, 210, 160)),
    ((24, 48, 40), (200, 120, 200)),
    ((36, 28, 48), (120, 160, 240)),
]


def gen_image(seed, w=900, h=560):
    rng = random.Random(seed)
    c1, c2 = PALETTES[seed % len(PALETTES)]
    im = Image.new("RGB", (w, h))
    px = im.load()
    for y in range(h):
        t = y / (h - 1)
        r = int(c1[0] + (c2[0] - c1[0]) * t)
        g = int(c1[1] + (c2[1] - c1[1]) * t)
        b = int(c1[2] + (c2[2] - c1[2]) * t)
        for x in range(w):
            px[x, y] = (r, g, b)
    dr = ImageDraw.Draw(im, "RGBA")
    for layer in range(3):
        alpha = 40 + layer * 30
        base = h * (0.55 + 0.15 * layer)
        amp = 60 - layer * 15
        off = rng.uniform(0, math.tau)
        pts = [(x, base + amp * math.sin(off + x / (120 + 40 * layer))) for x in range(0, w + 20, 20)]
        dr.polygon(pts + [(w, h), (0, h)], fill=(10, 12, 20, alpha))
    cx, cy = rng.randint(int(w * 0.3), int(w * 0.7)), rng.randint(int(h * 0.18), int(h * 0.4))
    R = rng.randint(28, 48)
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([cx - R * 3, cy - R * 3, cx + R * 3, cy + R * 3], fill=(255, 240, 210, 60))
    glow = glow.filter(ImageFilter.GaussianBlur(40))
    im = Image.alpha_composite(im.convert("RGBA"), glow)
    dr = ImageDraw.Draw(im)
    dr.ellipse([cx - R, cy - R, cx + R, cy + R], fill=(255, 244, 214, 235))
    for _ in range(60):
        x, y = rng.randint(0, w - 1), rng.randint(0, int(h * 0.5))
        dr.point((x, y), fill=(255, 255, 255, rng.randint(120, 220)))
    return im.convert("RGB")


def gen_videos():
    """4 秒 testsrc2 小样本；ffmpeg 不在 PATH 时跳过并提示（图片部分不受影响）。"""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        print("ffmpeg 未找到，跳过视频生成（图片已生成）")
        return
    for rel, name in VIDEOS:
        d = os.path.join(DEMO_ROOT, rel)
        os.makedirs(d, exist_ok=True)
        p = os.path.join(d, name)
        subprocess.run(
            [ffmpeg, "-y", "-loglevel", "error",
             "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=12:duration=4",
             "-pix_fmt", "yuv420p", "-movflags", "+faststart", p],
            check=True,
        )
        print("wrote", os.path.relpath(p, REPO_ROOT))


def main():
    if "--videos" in sys.argv:
        gen_videos()
    for rel, names in IMAGES:
        d = os.path.join(DEMO_ROOT, rel)
        os.makedirs(d, exist_ok=True)
        for i, name in enumerate(names):
            p = os.path.join(d, name)
            if name.endswith(".png"):
                gen_image(seed=i + 1, w=900, h=560).save(p, "PNG")
            else:
                gen_image(seed=20 + i, w=1200, h=675).save(p, "JPEG", quality=86)
            print("wrote", os.path.relpath(p, REPO_ROOT))
    # mtime 分层：视频组最老 → twitter 中间 → wlop 最新（巡检「最近入库」稳定显示插画精选）
    now = time.time()
    for rel, days in (("bilibili", 40), ("youtube", 38), ("twitter", 6), ("pixiv", 2)):
        d = os.path.join(DEMO_ROOT, rel)
        for root, _dirs, files in os.walk(d):
            for f in files:
                t = now - days * 86400
                os.utime(os.path.join(root, f), (t, t))
    print("DEMO_ROOT =", os.path.relpath(DEMO_ROOT, REPO_ROOT))


if __name__ == "__main__":
    main()
