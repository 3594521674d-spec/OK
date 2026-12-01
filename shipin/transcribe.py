"""听声音转文字：ffmpeg 抽音频 -> faster-whisper（base 模型，中文）-> 转写。

跑在 GitHub Actions 里，提完画面字幕接着跑。
用法：python shipin/transcribe.py [mp4路径]
不给路径就处理最新那个 .json 对应的 mp4（刚提完那条视频），和 subtitles.py 同一套。
写出 shipin/results/<编号>.whisper.srt 和 .whisper.txt，
并把他说的话直接存进面板上的合集文档 shipin/字幕合集.md。
画面字幕（subtitles.py）只写 .srt/.txt 备查，不再往合集里存——合集就是他说的话。
"""

import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from subtitles import RESULTS_DIR, DOC_PATH, append_to_doc, srt_time, target_mp4

# 转写出来是繁体字，转成简体再存；装不上就原样存，不让转写这步死掉。
try:
    from opencc import OpenCC
    _CC = OpenCC("t2s")
except Exception:
    _CC = None

MODEL = "small"


def clean_seg(text):
    text = text.strip().replace(" ", "").replace("　", "")
    if _CC is not None:
        text = _CC.convert(text)
    return text


def main():
    mp4 = sys.argv[1] if len(sys.argv) > 1 else None
    aweme_id = None
    if not mp4:
        mp4, aweme_id = target_mp4()
    if not mp4:
        print("没找到刚提完那条视频的 mp4，跳过转写", flush=True)
        return
    if not aweme_id:
        aweme_id = os.path.splitext(os.path.basename(mp4))[0]
    print(f"转写 {aweme_id}：{mp4}", flush=True)

    from faster_whisper import WhisperModel

    with tempfile.TemporaryDirectory() as td:
        wav = os.path.join(td, "audio.wav")
        r = subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", mp4,
             "-vn", "-ac", "1", "-ar", "16000", wav],
            capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError(f"ffmpeg 抽音频失败：{r.stderr.strip()[:300]}")
        print("音频抽好了，开始转写", flush=True)
        model = WhisperModel(MODEL, device="cpu", compute_type="int8")
        segments, _info = model.transcribe(
            wav, language="zh", vad_filter=True,
            vad_parameters=dict(min_silence_duration_ms=500))
        entries = []
        for seg in segments:
            text = clean_seg(seg.text)
            if len(text) < 2:
                continue
            entries.append((seg.start, seg.end, text))
    print(f"转写完：{len(entries)} 段", flush=True)

    srt_path = os.path.join(RESULTS_DIR, f"{aweme_id}.whisper.srt")
    txt_path = os.path.join(RESULTS_DIR, f"{aweme_id}.whisper.txt")
    with open(srt_path, "w", encoding="utf-8") as f:
        for i, (st, en, text) in enumerate(entries, 1):
            f.write(f"{i}\n{srt_time(st)} --> {srt_time(en)}\n{text}\n\n")
    with open(txt_path, "w", encoding="utf-8") as f:
        f.write("\n".join(t for _, _, t in entries) + "\n")

    item = {"aweme_id": aweme_id}
    append_to_doc(item, entries)

    json_path = os.path.join(RESULTS_DIR, f"{aweme_id}.json")
    if os.path.exists(json_path):
        with open(json_path, encoding="utf-8") as f:
            data = json.load(f)
        data["transcript_lines"] = len(entries)
        with open(json_path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
