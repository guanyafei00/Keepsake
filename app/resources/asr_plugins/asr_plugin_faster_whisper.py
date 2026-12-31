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
import json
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


def read_wav_pcm16_16k(path):
    """直接读 16k 单声道 PCM16 wav 为 float32 数组（Keepsake 的 ffmpeg 提取产物恒为此格式）。

    绕过 faster-whisper 的 PyAV 解码路径：1.2.1 调 av.open(metadata_errors=...) 在部分
    PyAV 版本（如 19.1.0）抛 unexpected keyword argument，且直读对 wav 更快、零额外解码依赖。
    不是该格式时返回 None，回退给库自带解码。
    """
    try:
        import wave
        import numpy as np
        with wave.open(path, "rb") as w:
            if w.getnchannels() != 1 or w.getframerate() != 16000 or w.getsampwidth() != 2:
                return None
            raw = w.readframes(w.getnframes())
        if not raw:
            return None
        return np.frombuffer(raw, dtype="<i2").astype("float32") / 32768.0
    except Exception:
        return None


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
    audio_input = read_wav_pcm16_16k(a.input)
    src = audio_input if audio_input is not None else a.input
    # 中文场景：先探测语种再给简体引导 prompt。faster-whisper 的 small 等模型对中文常输出繁体
    # （如 "時候/小鎮"），加简体 prompt 可显著降低繁体错字；非中文不传 prompt，避免误拉成中文。
    prompt = None
    if lang is None:
        try:
            code, _prob, _all = model.detect_language(src)
            lang = code
        except Exception:
            lang = None
    if lang == "zh":
        prompt = "以下是普通话的句子，使用简体中文和标点。"
    try:
        segments, info = model.transcribe(src, language=lang, vad_filter=False, beam_size=5, initial_prompt=prompt, word_timestamps=True)
    except Exception as e:
        fail("转写失败：%s" % e)
    duration = float(getattr(info, "duration", 0) or 0)
    lines, texts, last = [], [], -1
    words = []   # V08-03b 词级时间戳 [startMs, endMs, word]
    try:
        for i, seg in enumerate(segments, 1):
            text = (seg.text or "").strip()
            if not text:
                continue
            lines.append("%d\n%s --> %s\n%s\n" % (i, fmt_ts(seg.start), fmt_ts(seg.end), text))
            texts.append(text)
            for w in (getattr(seg, "words", None) or []):
                wt = (w.word or "").strip()
                if not wt:
                    continue
                ws = int(round(float(w.start) * 1000))
                we = int(round(float(w.end) * 1000))
                if ws < 0 or we < ws:
                    continue
                if len(words) < 60000:
                    words.append([ws, we, wt])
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
        if words:
            with open(a.output_base + ".words.json", "w", encoding="utf-8") as f:
                json.dump({"v": 1, "engine": "faster-whisper", "model": a.model, "words": words}, f, ensure_ascii=False)
    except Exception as e:
        fail("写出结果失败：%s" % e)
    emit_progress(100)


if __name__ == "__main__":
    main()
