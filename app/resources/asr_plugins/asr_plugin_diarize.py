#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Keepsake 说话人分离插件（可选引擎：FunASR paraformer-zh + fsmn-vad + ct-punc + cam++ 声纹聚类）。

协议（与 app/lib/asr.js 的 ASR 插件一致）：
  - stdout `KS_PROGRESS <0-100>` 报进度
  - stdout `KS_ERROR <原因>` 报错（调用方按失败处理）
  - 成功时写 <output-base>.speakers.json：{"v":1,"engine":"funasr-campplus","turns":[[start_ms,end_ms,"SPK0"], ...]}

依赖：pip install funasr（模型首次运行由 FunASR 自动下载到 --models-dir，约 2.2GB）
输入：--input 为 16k 单声道 wav（调用方用 ffmpeg 提取）；--srt 仅作参考，不强依赖。

注意：必须带 punc_model（ct-punc）。缺省时 FunASR 会退回 vad_segment 模式：按 VAD 静音段整段
分配说话人，一段里换人（或停顿短于 800ms 的多句）会被合并成同一个说话人，实测会把两人对话
错并成两段。带 punc 后按标点分句逐句给 spk，粒度对得上对话轮次。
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output-base", required=True)
    ap.add_argument("--srt", default="")
    ap.add_argument("--models-dir", default="")
    a = ap.parse_args()

    try:
        from funasr import AutoModel
    except Exception as e:
        fail("未安装 FunASR（pip install funasr）：%s" % e)

    if not os.path.isfile(a.input):
        fail("输入音频不存在：%s" % a.input)

    # 模型缓存统一收进 --models-dir（与 ASR 插件同口径：不落用户的 ~/.cache/modelscope）
    if a.models_dir:
        try:
            os.makedirs(a.models_dir, exist_ok=True)
            os.environ["MODELSCOPE_CACHE"] = a.models_dir
        except Exception:
            pass

    emit_progress(5)
    try:
        model = AutoModel(
            model="paraformer-zh",
            vad_model="fsmn-vad",
            punc_model="ct-punc",
            spk_model="cam++",
            disable_update=True,
        )
    except Exception as e:
        fail("加载说话人模型失败（paraformer-zh + fsmn-vad + ct-punc + cam++）：%s" % e)

    emit_progress(25)
    try:
        res = model.generate(input=a.input, batch_size_s=300, sentence_timestamp=True)
    except Exception as e:
        fail("说话人分离推理失败：%s" % e)

    emit_progress(85)
    if not isinstance(res, list) or not res:
        fail("说话人分离结果为空")
    sentences = []
    for item in res:
        if not isinstance(item, dict):
            continue
        si = item.get("sentence_info")
        if si:
            sentences.extend(si)
    turns = []
    for s in sentences:
        try:
            st = int(round(float(s.get("start", 0))))
            en = int(round(float(s.get("end", 0))))
            spk = int(s.get("spk", 0))
        except Exception:
            continue
        if st < 0 or en < st:
            continue
        turns.append([st, en, "SPK%d" % spk])
    turns.sort(key=lambda t: t[0])
    if not turns:
        fail("未识别到说话人（无语音或模型未返回分段）")

    try:
        out_dir = os.path.dirname(os.path.abspath(a.output_base))
        if out_dir and not os.path.isdir(out_dir):
            os.makedirs(out_dir, exist_ok=True)
        with open(a.output_base + ".speakers.json", "w", encoding="utf-8") as f:
            json.dump({"v": 1, "engine": "funasr-campplus", "turns": turns}, f, ensure_ascii=False)
    except Exception as e:
        fail("写出分离结果失败：%s" % e)
    emit_progress(100)


if __name__ == "__main__":
    main()
