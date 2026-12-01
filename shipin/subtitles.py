"""视频画面字幕提取：ffmpeg 抽帧 -> 二值化 -> RapidOCR -> 去重 -> SRT/文本。

跑在 GitHub Actions 里，提完视频接着跑。
用法：python shipin/subtitles.py [mp4路径]
不给路径就处理最新那个 .json 对应的 mp4（刚提完那条视频）。
不要拿“最新那个 mp4”当目标：上一条视频太大没下载下来时，
最新 mp4 还是旧视频的，提完是旧字幕、合集一个字不涨，
还白跑一趟（2026-12-02 教训）。
写出 shipin/results/<编号>.srt 和 .txt，更新同名 .json。
只读画面上的字，不往合集里存——合集改由 transcribe.py 从声音转写。
"""

import difflib
import json
import os
import re
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RESULTS_DIR = os.path.join(ROOT, "shipin", "results")
DOC_PATH = os.path.join(ROOT, "shipin", "字幕合集.md")


def append_to_doc(item, entries):
    """字幕直接存进合集文档：只要说话的字幕，不要标题、作者、链接、编号。"""
    block = "\n".join(t for _, _, t in entries).strip()
    if not block:
        return
    if os.path.exists(DOC_PATH):
        with open(DOC_PATH, encoding="utf-8") as f:
            doc = f.read()
    else:
        doc = ""
    if block in doc:
        print("合集里已经有这段字幕了，不重复存", flush=True)
        return
    if doc and not doc.endswith("\n"):
        doc += "\n"
    if doc:
        doc += "\n"
    doc += block + "\n"
    with open(DOC_PATH, "w", encoding="utf-8") as f:
        f.write(doc)
    print(f"已存进合集文档：{DOC_PATH}", flush=True)


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd)} 失败：{r.stderr.strip()[:300]}")
    return r.stdout


def target_mp4():
    """刚提完那条视频的 mp4：最新那个 .json 的编号对应的文件。
    对不上（视频没下载下来）就返回 None，别拿旧视频的 mp4 顶上。"""
    jsons = [os.path.join(RESULTS_DIR, f) for f in os.listdir(RESULTS_DIR)
             if f.endswith(".json") and f != "index.json"]
    if not jsons:
        return None, None
    newest = max(jsons, key=os.path.getmtime)
    aweme_id = os.path.splitext(os.path.basename(newest))[0]
    mp4 = os.path.join(RESULTS_DIR, f"{aweme_id}.mp4")
    return (mp4, aweme_id) if os.path.exists(mp4) else (None, aweme_id)


def srt_time(sec):
    ms = int(round(sec * 1000))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def clean_text(text):
    text = text.strip().replace(" ", "").replace("　", "")
    if len(text) < 2:
        return ""
    if not re.search(r"[\u4e00-\u9fa5A-Za-z]", text):
        return ""
    # 2026-12-02：一个汉字都没有的行不要（GO、G5、G9 这种画面上的图表碎字，不是说话的字幕）。
    if not re.search(r"[\u4e00-\u9fa5]", text):
        return ""
    if len(set(text)) == 1:
        return ""
    return text


def similar(a, b):
    """两句是不是同一句字幕的不同读法（逐字出现、个别字认错）。
    同一句前后帧读出来可能差一两个字，不能当成两句。"""
    if a == b:
        return True
    if a.startswith(b) or b.startswith(a):
        return True
    return difflib.SequenceMatcher(None, a, b).ratio() > 0.6


def binarize(path):
    """二值化：只留最亮的笔画（白字），背景和人影变黑。"""
    im = Image.open(path).convert("L")
    out = path.replace(".png", "_bin.png")
    im.point(lambda p: 255 if p > 200 else 0).save(out)
    return out


def band_diff(prev_bin, path_bin):
    """两帧二值化字幕带的差别（0-255 均值）。字幕没换时接近 0。"""
    a = np.asarray(Image.open(prev_bin).convert("L").resize((96, 20)),
                   dtype=np.float32)
    b = np.asarray(Image.open(path_bin).convert("L").resize((96, 20)),
                   dtype=np.float32)
    return float(np.abs(a - b).mean())


def ocr_frame(engine, path_bin):
    """认二值化图，返回拼好的字幕（按从上到下）。
    只要大字幕（框高 25px 以上），小字是盘面数字之类的杂字；
    免责声明是固定水印、不是说话的字幕，直接去掉。"""
    result, _ = engine(path_bin)
    if not result:
        return ""
    boxes = sorted(result, key=lambda r: r[0][0][1])
    parts = []
    for box, text, conf in boxes:
        if conf and conf < 0.5:
            continue
        ys = [p[1] for p in box]
        if max(ys) - min(ys) < 25:
            continue
        t = clean_text(text)
        if not t:
            continue
        if "本视频只是个人经验分享" in t or "不构成任何投资意见" in t:
            continue
        # 2026-12-02：ShortSqueeze 这家的水印/免责会粘在说话的框里，只把水印那段抠掉、说话的部分留着；
        # 整行丢掉会把说话内容也丢了（合集从 930 字掉回 329 字就是这么来的）
        for bad in ("ShortSqueeze", "FlowLogic", "本内容只作行业动态分享", "不作为任何投资意见", "Mmw"):
            t = t.replace(bad, "")
        if not t:
            continue
        parts.append(t)
    return "".join(parts)


def main():
    os.makedirs(RESULTS_DIR, exist_ok=True)
    if len(sys.argv) > 1:
        mp4 = sys.argv[1]
        aweme_id = os.path.splitext(os.path.basename(mp4))[0]
        if not os.path.exists(mp4):
            mp4 = None
    else:
        mp4, aweme_id = target_mp4()
    if not mp4:
        # 这条视频没下载下来：不提旧视频的字幕，直接记 0 条，
        # 跑完面板上能看到这条是 0 条，不会假装成功。
        print(f"这条视频没下载下来，没提到字幕：{aweme_id}", flush=True)
        json_path = os.path.join(RESULTS_DIR, f"{aweme_id}.json")
        if os.path.exists(json_path):
            with open(json_path, encoding="utf-8") as f:
                item = json.load(f)
            item["subtitle_lines"] = 0
            with open(json_path, "w", encoding="utf-8") as f:
                json.dump(item, f, ensure_ascii=False, indent=2)
            index_path = os.path.join(RESULTS_DIR, "index.json")
            if os.path.exists(index_path):
                with open(index_path, encoding="utf-8") as f:
                    index = json.load(f)
                for x in index:
                    if x.get("aweme_id") == aweme_id:
                        x["subtitle_lines"] = 0
                with open(index_path, "w", encoding="utf-8") as f:
                    json.dump(index, f, ensure_ascii=False, indent=2)
        return
    print(f"提字幕：{mp4}", flush=True)

    from rapidocr_onnxruntime import RapidOCR
    engine = RapidOCR()

    with tempfile.TemporaryDirectory() as td:
        frames_dir = os.path.join(td, "frames")
        os.makedirs(frames_dir)
        # 每秒 2 帧，只取画面下方 35%（字幕带：说话的字幕在 75% 高度附近，
        # 只裁底部 20% 会漏掉它、只抓到最底下的免责声明），缩到 960 宽，转灰度
        FPS = 2
        run(["ffmpeg", "-y", "-v", "error", "-i", mp4, "-vf",
             f"fps={FPS},crop=iw:ih*0.35:0:ih*0.65,scale=960:-1,format=gray",
             "-q:v", "3", os.path.join(frames_dir, "f_%06d.png")])
        files = sorted(os.listdir(frames_dir))
        print(f"抽了 {len(files)} 帧", flush=True)

        entries = []  # (start_sec, end_sec, text)，时间为秒
        prev_bin = None
        ocr_calls = 0
        skipped = 0
        for i, fn in enumerate(files):
            t = i / FPS
            path = os.path.join(frames_dir, fn)
            path_bin = binarize(path)
            # 字幕带差别：换一句字幕只动 4% 左右的像素，均值差只有 1-4，
            # 阈值 10 会把换字幕也当成没换、把旧句子一路往后延（漏整段话）。
            # 同一句不动时差在 0.7 以下，所以阈值定 1.0。
            if prev_bin is not None and band_diff(prev_bin, path_bin) < 1.0:
                # 字幕带几乎没变，字幕没换，把上一条往后延
                skipped += 1
                if entries:
                    entries[-1] = (entries[-1][0], t + 1 / FPS, entries[-1][2])
                continue
            prev_bin = path_bin
            text = ocr_frame(engine, path_bin)
            ocr_calls += 1
            if not text:
                continue
            if entries and similar(entries[-1][2], text):
                # 同一句的不同读法或逐字出现：留更长的那句，时间往后延
                best = entries[-1][2] if len(entries[-1][2]) >= len(text) else text
                entries[-1] = (entries[-1][0], t + 1 / FPS, best)
            else:
                entries.append((t, t + 1 / FPS, text))
        # 只出现半秒的字幕多半是认错的杂字，去掉（2fps 下一帧就是半秒）
        entries = [e for e in entries if e[1] - e[0] >= 1.0]
        print(f"OCR 了 {ocr_calls} 帧，跳过 {skipped} 帧，去重后 {len(entries)} 条字幕",
              flush=True)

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
    # 2026-12-02：画面字幕只写 .srt/.txt 备查，不再往合集里存——合集改由
    # transcribe.py 从声音转写（他说的话），画面上的字认不全、还混图表碎字。
    print(f"字幕写好了：{len(entries)} 条", flush=True)


if __name__ == "__main__":
    main()
