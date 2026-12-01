"""删除一条已提取的视频及其字幕。

用法：python shipin/delete.py <aweme_id>
删掉 results/<id>.mp4/.json/.srt/.txt，
从 results/index.json 里去掉这一条，
从 字幕合集.md 里去掉这一条的块。
"""
import json
import os
import re
import sys

aweme_id = sys.argv[1]
here = os.path.dirname(os.path.abspath(__file__))

for ext in ("mp4", "json", "srt", "txt"):
    p = os.path.join(here, "results", aweme_id + "." + ext)
    if os.path.exists(p):
        os.remove(p)
        print("deleted", p)

idx_path = os.path.join(here, "results", "index.json")
if os.path.exists(idx_path):
    items = json.load(open(idx_path, encoding="utf-8"))
    items = [it for it in items if str(it.get("aweme_id")) != aweme_id]
    json.dump(items, open(idx_path, "w", encoding="utf-8"),
              ensure_ascii=False, indent=2)
    print("index now", len(items))

doc_path = os.path.join(here, "字幕合集.md")
if os.path.exists(doc_path):
    text = open(doc_path, encoding="utf-8").read()
    parts = re.split(r"(?m)^---$", text)
    kept = [parts[0]]
    for part in parts[1:]:
        if ("视频编号：" + aweme_id) in part:
            print("removed block for", aweme_id)
            continue
        kept.append(part)
    open(doc_path, "w", encoding="utf-8").write("---".join(kept))
