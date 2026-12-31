#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Keepsake ASR 插件：FunASR SenseVoiceSmall（中文/粤语/英文优化，自带标点）。

协议（app/lib/asr.js 约定，改动需两端同步）：
  - stdout 行 `KS_PROGRESS <0-100>` 报进度
  - stdout 行 `KS_ERROR <原因>` 报错并以非零码退出
  - 成功时写 <output-base>.srt 与 <output-base>.txt（UTF-8）

依赖：pip install funasr torch torchaudio modelscope
模型：首次运行由 FunASR 拉取 SenseVoiceSmall（及可选 fsmn-vad）到 --models-dir。
时间戳：SenseVoiceSmall 本身不预测逐句时间戳；若 FunASR 返回 sentence_info（带 VAD）则按其
分段生成 SRT，否则退化为整段单条字幕（时长由 16k/16bit 单声道 wav 头估算），保证产物仍是合法 SRT。
"""
import argparse
import os
import re
import sys
import wave

_TAG = re.compile(r"<\|[^|]*\|>")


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


def clean_text(s):
    return _TAG.sub("", str(s or "")).strip()


def wav_duration(path):
    try:
        with wave.open(path, "rb") as w:
            rate = w.getframerate() or 16000
            return float(w.getnframes()) / float(rate)
    except Exception:
        try:
            return max(0.0, (os.path.getsize(path) - 44) / 32000.0)
        except Exception:
            return 0.0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output-base", required=True)
    ap.add_argument("--model", default="sensevoice-small")
    ap.add_argument("--language", default="auto")
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--models-dir", default="")
    a = ap.parse_args()

    try:
        from funasr import AutoModel
    except Exception as e:
        fail("未安装 funasr（pip install funasr torch torchaudio modelscope）：%s" % e)

    # 模型缓存落点：FunASR 内部走 modelscope snapshot_download（不认 model_dir 参数），
    # 用 MODELSCOPE_CACHE 把 SenseVoice + VAD 模型统一收进软件管理的 models 目录，
    # 避免散落到用户 HOME 的 .cache/modelscope（换机清理/迁移时漏掉 900MB 模型）。
    if a.models_dir:
        try:
            os.makedirs(a.models_dir, exist_ok=True)
            os.environ["MODELSCOPE_CACHE"] = a.models_dir
        except Exception:
            pass

    device = "cuda" if a.device == "cuda" else "cpu"
    emit_progress(5)

    def build(with_vad):
        kw = {"model": "iic/SenseVoiceSmall", "device": device, "disable_update": True}
        if with_vad:
            kw["vad_model"] = "fsmn-vad"
            kw["vad_kwargs"] = {"max_single_segment_time": 30000}
        return AutoModel(**kw)

    model = None
    try:
        model = build(True)
    except Exception:
        try:
            model = build(False)
        except Exception as e:
            fail("加载 SenseVoice 模型失败：%s" % e)
    emit_progress(15)

    lang_map = {"zh": "zh", "yue": "yue", "en": "en", "ja": "ja", "ko": "ko"}
    lang = lang_map.get(a.language, "auto")
    try:
        res = model.generate(
            input=a.input, cache={}, language=lang, use_itn=True,
            batch_size_s=60, merge_vad=True, merge_length_s=15,
        )
    except Exception as e:
        fail("转写失败：%s" % e)
    emit_progress(90)

    if not res:
        fail("转写结果为空（无语音或音频无法解码）")
    item = res[0] if isinstance(res, list) else res
    raw_text = item.get("text", "") if isinstance(item, dict) else ""
    text = clean_text(raw_text)
    if not text:
        fail("转写结果为空（无语音或音频无法解码）")

    duration = wav_duration(a.input)
    cues = []
    sinfo = item.get("sentence_info") if isinstance(item, dict) else None
    if isinstance(sinfo, list) and sinfo:
        for s in sinfo:
            t = clean_text(s.get("text", ""))
            if not t:
                continue
            try:
                st = float(s.get("start", 0)) / 1000.0   # FunASR 毫秒 → 秒
                ed = float(s.get("end", 0)) / 1000.0
            except Exception:
                st, ed = 0.0, duration
            if ed <= st:
                ed = st + 1.0
            cues.append((st, ed, t))
    if not cues:
        end = duration if duration > 0 else max(1.0, 0.05 * len(text))
        cues = [(0.0, max(1.0, end), text)]

    srt = []
    for i, (st, ed, t) in enumerate(cues, 1):
        srt.append("%d\n%s --> %s\n%s\n" % (i, fmt_ts(st), fmt_ts(ed), t))
    try:
        out_dir = os.path.dirname(os.path.abspath(a.output_base))
        if out_dir and not os.path.isdir(out_dir):
            os.makedirs(out_dir, exist_ok=True)
        with open(a.output_base + ".srt", "w", encoding="utf-8") as f:
            f.write("\n".join(srt))
        with open(a.output_base + ".txt", "w", encoding="utf-8") as f:
            f.write(text + "\n")
    except Exception as e:
        fail("写出结果失败：%s" % e)
    emit_progress(100)


if __name__ == "__main__":
    main()
