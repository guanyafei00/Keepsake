#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Keepsake ASR 插件：FunASR SenseVoiceSmall（中文/粤语/英文优化，自带标点）。

协议（app/lib/asr.js 约定，改动需两端同步）：
  - stdout 行 `KS_PROGRESS <0-100>` 报进度
  - stdout 行 `KS_ERROR <原因>` 报错并以非零码退出
  - 成功时写 <output-base>.srt 与 <output-base>.txt（UTF-8）

依赖：pip install funasr torch torchaudio modelscope
模型：首次运行由 FunASR 拉取 SenseVoiceSmall（及 fsmn-vad）到 --models-dir。

时间戳（V08-01 遗留修复）：
  SenseVoiceSmall 自身不预测逐句时间戳。做法：
  1) 先用 fsmn-vad（静音阈值 500ms）切出语音段，再对每段单独识别 → 每段一条字幕，时间取 VAD 边界（真实语音起止）；
  2) VAD 不可用 / 只切出 1 段（连续朗读无停顿）时，整段识别后按句末标点切句，并按每句字符数比例分配时长（近似，供校对）；
  3) 仍只有一句 → 整段单条字幕（时长由 16k/16bit 单声道 wav 头估算），保证产物始终是合法 SRT。
"""
import argparse
import os
import re
import sys
import wave

_TAG = re.compile(r"<\|[^|]*\|>")
_SENT_END = re.compile(r"(?<=[。！？!?；;])")
_EN_SENT_END = re.compile(r"(?<=[.!?])\s+")   # 英文句点/问叹号 + 空白再切（不切 3.14 这类小数）
_VAD_SILENCE_MS = 500      # VAD 静音阈值：太大的话整段不分句，太小会把句子切碎到短语
_VAD_MAX_SEGS = 400        # 逐段识别的段数上限（超长音频防爆；超过则退回整段+标点比例）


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


def read_wav_16k_mono(path):
    """读 16k/单声道/16bit wav → float32 数组（插件输入恒为 ffmpeg 提取的该格式）。不是该格式返回 None。"""
    try:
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


def split_sentences(text):
    """按句末标点切句（保留标点）：中文标点直接切；英文 .!? 后跟空白再切。
    切不出多句返回 [text]。"""
    s = str(text or "").strip()
    if not s:
        return []
    out = []
    for chunk in _SENT_END.split(s):
        for p in _EN_SENT_END.split(chunk):
            p = p.strip()
            if p:
                out.append(p)
    return out or [s]


def text_weight(s):
    """时长分配权重：去掉空白后的字符数（中文 1/字，英文与数字按字符粗算）。"""
    return max(1, len(re.sub(r"\s+", "", str(s or ""))))


def allocate_by_weight(parts, total_sec):
    """把 total_sec 按各句权重比例分给 parts，返回 [(start, end, text)]。"""
    ws = [text_weight(p) for p in parts]
    tot = float(sum(ws)) or 1.0
    out = []
    acc = 0.0
    for p, w in zip(parts, ws):
        st = total_sec * acc / tot
        acc += w
        ed = total_sec * acc / tot
        out.append((st, ed, p))
    return out


def clean_segments(segs, dur_ms):
    """VAD 段清洗：转数字、去无效、end=-1 视为到结尾、裁剪到 [0,dur_ms]、去掉空段与重叠。"""
    out = []
    for pair in (segs or []):
        try:
            st = float(pair[0])
            ed = float(pair[1])
        except Exception:
            continue
        if ed is None or ed < 0:
            ed = dur_ms
        if st < 0:
            st = 0.0
        if dur_ms > 0 and ed > dur_ms:
            ed = dur_ms
        if ed - st < 80:    # <80ms 的碎片不单独识别
            continue
        if out and st < out[-1][1]:
            st = out[-1][1]
            if ed - st < 80:
                continue
        out.append((st, ed))
    return out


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

    model = None
    try:
        model = AutoModel(model="iic/SenseVoiceSmall", device=device, disable_update=True)
    except Exception as e:
        fail("加载 SenseVoice 模型失败：%s" % e)
    emit_progress(15)

    vad = None
    try:
        vad = AutoModel(model="fsmn-vad", device=device, disable_update=True)
    except Exception:
        vad = None   # 没 VAD 也能转写（回退整段 + 按标点比例分段）

    lang_map = {"zh": "zh", "yue": "yue", "en": "en", "ja": "ja", "ko": "ko"}
    lang = lang_map.get(a.language, "auto")

    def asr(inp):
        r = model.generate(input=inp, cache={}, language=lang, use_itn=True, batch_size_s=60)
        it = (r[0] if isinstance(r, list) and r else r) or {}
        return clean_text(it.get("text", "") if isinstance(it, dict) else "")

    duration = wav_duration(a.input)
    arr = read_wav_16k_mono(a.input)
    cues = []

    # 1) VAD 分段 + 逐段识别（时间 = 真实语音起止）
    if vad is not None and arr is not None and duration > 0:
        segs_ms = []
        try:
            vr = vad.generate(input=a.input, max_single_segment_time=30000, max_end_silence_time=_VAD_SILENCE_MS)
            first = vr[0] if isinstance(vr, list) and vr else None
            if isinstance(first, dict):
                segs_ms = first.get("value") or []
        except Exception:
            segs_ms = []
        segs = clean_segments(segs_ms, duration * 1000.0)
        if 2 <= len(segs) <= _VAD_MAX_SEGS:
            total = len(segs)
            for i, (st_ms, ed_ms) in enumerate(segs):
                i0 = max(0, int(round(st_ms * 16)))
                i1 = min(len(arr), int(round(ed_ms * 16)))
                if i1 - i0 < 1600:   # <0.1s 不送模型
                    continue
                try:
                    t = asr(arr[i0:i1])
                except Exception:
                    t = ""
                if t:
                    cues.append((st_ms / 1000.0, ed_ms / 1000.0, t))
                emit_progress(15 + int(75.0 * (i + 1) / total))

    # 2) 回退：整段识别；多句 → 按字符权重分配时长；单句 → 整段一条
    if not cues:
        try:
            text = asr(a.input)
        except Exception as e:
            fail("转写失败：%s" % e)
        if not text:
            fail("转写结果为空（无语音或音频无法解码）")
        parts = split_sentences(text)
        if len(parts) > 1 and duration > 0:
            for st, ed, t in allocate_by_weight(parts, duration):
                if ed <= st:
                    ed = st + 0.5
                cues.append((st, ed, t))
        else:
            end = duration if duration > 0 else max(1.0, 0.05 * len(text))
            cues = [(0.0, max(1.0, end), text)]
    emit_progress(90)

    if not cues:
        fail("转写结果为空（无语音或音频无法解码）")

    srt = []
    for i, (st, ed, t) in enumerate(cues, 1):
        srt.append("%d\n%s --> %s\n%s\n" % (i, fmt_ts(st), fmt_ts(ed), t))
    text_all = "\n".join(c[2] for c in cues)
    try:
        out_dir = os.path.dirname(os.path.abspath(a.output_base))
        if out_dir and not os.path.isdir(out_dir):
            os.makedirs(out_dir, exist_ok=True)
        with open(a.output_base + ".srt", "w", encoding="utf-8") as f:
            f.write("\n".join(srt))
        with open(a.output_base + ".txt", "w", encoding="utf-8") as f:
            f.write(text_all + "\n")
    except Exception as e:
        fail("写出结果失败：%s" % e)
    emit_progress(100)


if __name__ == "__main__":
    main()
