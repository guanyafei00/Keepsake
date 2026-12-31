#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Keepsake ASR 插件：faster-whisper（CTranslate2）。

协议（app/lib/asr.js 约定，改动需两端同步）：
  - stdout 行 `KS_PROGRESS <0-100>` 报进度（单调递增）
  - stdout 行 `KS_ERROR <原因>` 报错并以非零码退出
  - 成功时写 <output-base>.srt 与 <output-base>.txt（UTF-8）

依赖：pip install faster-whisper
模型：按 --model 从 HuggingFace 拉取并缓存到 --models-dir（不传则用库默认缓存目录）。
"""
import argparse
import os
import sys


def emit_progress(pct):
    pct = max(0, min(100, int(pct)))
    sys.stdout.write("KS_PROGRESS %d\n" % pct)
    sys.stdout.flush()


def fail(msg):
    sys.stdout.write("KS_ERROR %s\n" % str(msg).replace("\n", " "))
    sys.stdout.flush()
    sys.exit(2)


def fmt_ts(sec):
    sec = max(0.0, float(sec))
    ms = int(round(sec * 1000))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return "%02d:%02d:%02d,%03d" % (h, m, s, ms)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output-base", required=True)
    ap.add_argument("--model", default="small")
    ap.add_argument("--language", default="auto")
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--models-dir", default="")
    a = ap.parse_args()

    try:
        from faster_whisper import WhisperModel
    except Exception as e:  # 依赖缺失：给出可执行的 pip 提示
        fail("未安装 faster-whisper（pip install faster-whisper）：%s" % e)

    def build(dev):
        return WhisperModel(
            a.model,
            device=dev,
            compute_type=("float16" if dev == "cuda" else "int8"),
            download_root=(a.models_dir or None),
        )

    device = a.device if a.device in ("cpu", "cuda") else "cpu"
    model = None
    try:
        model = build(device)
    except Exception as e:
        if device == "cuda":  # GPU 初始化失败（驱动/显存）→ 回退 CPU
            device = "cpu"
            try:
                model = build("cpu")
            except Exception as e2:
                fail("加载模型失败（%s）：%s" % (a.model, e2))
        else:
            fail("加载模型失败（%s）：%s" % (a.model, e))

    lang = None if (not a.language or a.language == "auto") else a.language
    try:
        segments, info = model.transcribe(a.input, language=lang, vad_filter=False, beam_size=5)
    except Exception as e:
        fail("转写失败：%s" % e)
    duration = float(getattr(info, "duration", 0) or 0)
    lines, texts, last = [], [], -1
    try:
        for i, seg in enumerate(segments, 1):
            text = (seg.text or "").strip()
            if not text:
                continue
            lines.append("%d\n%s --> %s\n%s\n" % (i, fmt_ts(seg.start), fmt_ts(seg.end), text))
            texts.append(text)
            if duration > 0:
                pct = int(min(99, max(1, float(seg.end) / duration * 100)))
                if pct != last:
                    last = pct
                    emit_progress(pct)
    except Exception as e:
        fail("转写中断：%s" % e)

    if not texts:
        fail("转写结果为空（无语音或音频无法解码）")
    try:
        out_dir = os.path.dirname(os.path.abspath(a.output_base))
        if out_dir and not os.path.isdir(out_dir):
            os.makedirs(out_dir, exist_ok=True)
        with open(a.output_base + ".srt", "w", encoding="utf-8") as f:
            f.write("\n".join(lines))
        with open(a.output_base + ".txt", "w", encoding="utf-8") as f:
            f.write("\n".join(texts) + "\n")
    except Exception as e:
        fail("写出结果失败：%s" % e)
    emit_progress(100)


if __name__ == "__main__":
    main()
