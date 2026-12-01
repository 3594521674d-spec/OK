"""视频画面字幕提取：ffmpeg 抽帧 -> tesseract OCR -> 去重 -> SRT/文本。

跑在 GitHub Actions 里，提完视频接着跑。
用法：python shipin/subtitles.py [mp4路径]
不给路径就处理 shipin/results/ 里最新那个 mp4。
写出 shipin/results/<编号>.srt 和 .txt，并更新同名 .json（加 subtitles_file）。
只认画面上的字幕，不听声音。
"""

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RESULTS_DIR = os.path.join(ROOT, "shipin", "results")
DOC_PATH = os.path.join(ROOT, "shipin", "字幕合集.md")


def append_to_doc(item, entries):
    """字幕直接存进面板上的合集文档（同一视频重复提会覆盖旧的那块）。"""
    block = f"## {item.get('title') or '（无标题）'}\n"
    block += f"- 作者：{item.get('author') or ''}\n"
    block += f"- 链接：{item.get('url') or ''}\n"
    block += f"- 视频编号：{item['aweme_id']}\n\n"
    block += "\n".join(t for _, _, t in entries)
    if os.path.exists(DOC_PATH):
        with open(DOC_PATH, encoding="utf-8") as f:
            doc = f.read()
    else:
        doc = "# 视频字幕合集\n"
    parts = [p for p in doc.split("\n---\n")
             if f"视频编号：{item['aweme_id']}" not in p]
    doc = "\n---\n".join(parts)
    if not doc.endswith("\n"):
        doc += "\n"
    doc += "\n---\n" + block + "\n"
    with open(DOC_PATH, "w", encoding="utf-8") as f:
        f.write(doc)
    print(f"已存进合集文档：{DOC_PATH}")


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd)} 失败：{r.stderr.strip()[:300]}")
    return r.stdout


def newest_mp4():
    cands = [os.path.join(RESULTS_DIR, f) for f in os.listdir(RESULTS_DIR)
             if f.endswith(".mp4")]
    if not cands:
        raise FileNotFoundError("results/ 里没有 mp4")
    return max(cands, key=os.path.getmtime)


def srt_time(sec):
    ms = int(round(sec * 1000))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def clean(text):
    lines = []
    for ln in text.splitlines():
        ln = ln.strip().replace(" ", "")
        ln = re.sub(r"[|｜_—\-=~·•…]+$", "", ln)
        if len(ln) < 2:
            continue
        # 至少含一个中文或英文字母，太碎的不要
        if not re.search(r"[\u4e00-\u9fa5A-Za-z]", ln):
            continue
        # 全是重复单字的不要（如“啊啊啊啊”）
        if len(set(ln)) == 1:
            continue
        lines.append(ln)
    return "".join(lines)


def main():
    mp4 = sys.argv[1] if len(sys.argv) > 1 else newest_mp4()
    aweme_id = os.path.splitext(os.path.basename(mp4))[0]
    print(f"提字幕：{mp4}")

    with tempfile.TemporaryDirectory() as td:
        frames_dir = os.path.join(td, "frames")
        os.makedirs(frames_dir)
        # 每秒 1 帧，只取画面下方 30%（字幕带），转灰度
        run(["ffmpeg", "-y", "-v", "error", "-i", mp4, "-vf",
             "fps=1,crop=iw:ih*0.30:0:ih*0.70,format=gray",
             "-q:v", "3", os.path.join(frames_dir, "f_%06d.png")])
        files = sorted(os.listdir(frames_dir))
        print(f"抽了 {len(files)} 帧")

        entries = []  # (start_sec, end_sec, text)
        prev_hash = None
        prev_text = ""
        ocr_calls = 0
        for i, fn in enumerate(files):
            path = os.path.join(frames_dir, fn)
            with open(path, "rb") as f:
                h = hashlib.md5(f.read()).hexdigest()
            if h == prev_hash:
                # 画面没变，字幕没变，把上一条的结束时间往后延
                if entries:
                    entries[-1] = (entries[-1][0], i + 1, entries[-1][2])
                continue
            prev_hash = h
            out = run(["tesseract", path, "stdout", "--psm", "6",
                       "-l", "chi_sim+eng"])
            ocr_calls += 1
            text = clean(out)
            if not text:
                continue
            if entries and entries[-1][2] == text:
                entries[-1] = (entries[-1][0], i + 1, text)
            elif entries and text.startswith(entries[-1][2]):
                # 字幕逐字出现：用更长的那句，结束时间往后延
                entries[-1] = (entries[-1][0], i + 1, text)
            elif entries and entries[-1][2].startswith(text) and len(text) >= 4:
                entries[-1] = (entries[-1][0], i + 1, entries[-1][2])
            else:
                entries.append((i, i + 1, text))
        print(f"OCR 了 {ocr_calls} 帧，去重后 {len(entries)} 条字幕")

    srt_path = os.path.join(RESULTS_DIR, f"{aweme_id}.srt")
    txt_path = os.path.join(RESULTS_DIR, f"{aweme_id}.txt")
    with open(srt_path, "w", encoding="utf-8") as f:
        for n, (s, e, t) in enumerate(entries, 1):
            f.write(f"{n}\n{srt_time(s)} --> {srt_time(e)}\n{t}\n\n")
    with open(txt_path, "w", encoding="utf-8") as f:
        f.write("\n".join(t for _, _, t in entries))

    json_path = os.path.join(RESULTS_DIR, f"{aweme_id}.json")
    item = {"aweme_id": aweme_id}
    if os.path.exists(json_path):
        with open(json_path, encoding="utf-8") as f:
            item = json.load(f)
        item["subtitles_file"] = f"results/{aweme_id}.srt"
        item["subtitles_txt"] = f"results/{aweme_id}.txt"
        item["subtitle_lines"] = len(entries)
        with open(json_path, "w", encoding="utf-8") as f:
            json.dump(item, f, ensure_ascii=False, indent=2)
        index_path = os.path.join(RESULTS_DIR, "index.json")
        if os.path.exists(index_path):
            with open(index_path, encoding="utf-8") as f:
                index = json.load(f)
            for x in index:
                if x.get("aweme_id") == aweme_id:
                    x.update(item)
            with open(index_path, "w", encoding="utf-8") as f:
                json.dump(index, f, ensure_ascii=False, indent=2)
    append_to_doc(item, entries)
    print(f"字幕写好了：{len(entries)} 条")


if __name__ == "__main__":
    main()
