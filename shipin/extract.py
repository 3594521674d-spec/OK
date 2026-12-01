"""抖音链接 -> 视频信息，跑在 GitHub Actions 里。

用法：python shipin/extract.py "<抖音链接>"
结果写进 shipin/results/<aweme_id>.json，并更新 shipin/results/index.json。
用 f2（Johnserf-Seed）提视频，不用登录，凭证现拿现用。
"""

import asyncio
import json
import os
import re
import shutil
import sys
import urllib.request
from datetime import datetime, timezone

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0"
)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RESULTS_DIR = os.path.join(ROOT, "shipin", "results")


async def extract(url):
    from f2.apps.douyin.crawler import DouyinCrawler
    from f2.apps.douyin.model import PostDetail
    from f2.apps.douyin.utils import (
        AwemeIdFetcher,
        TokenManager,
        VerifyFpManager,
    )

    url = url.strip()
    if re.fullmatch(r"\d{10,25}", url):
        aweme_id = url
    else:
        aweme_id = await AwemeIdFetcher.get_aweme_id(url)
    if not aweme_id:
        raise ValueError("链接里找不到视频编号")

    ms_token = TokenManager.cached_msToken()
    ttwid = TokenManager.gen_ttwid()
    sv = VerifyFpManager.gen_s_v_web_id()
    vfp = VerifyFpManager.gen_verify_fp()
    cookie = (
        f"msToken={ms_token}; ttwid={ttwid}; "
        f"s_v_web_id={sv}; verify_fp={vfp};"
    )
    kwargs = {
        "cookie": cookie,
        "headers": {"User-Agent": UA, "Referer": "https://www.douyin.com/"},
    }
    async with DouyinCrawler(kwargs) as crawler:
        resp = await crawler.fetch_post_detail(PostDetail(aweme_id=aweme_id))
    if not resp or not resp.get("aweme_detail"):
        raise ValueError("抖音没给视频信息（可能被风控拦了）")
    detail = resp["aweme_detail"]
    video = detail.get("video") or {}
    play = video.get("play_addr") or {}
    urls = play.get("url_list") or []
    if not urls:
        raise ValueError("拿到视频信息了，但没有播放地址")
    cover = video.get("cover") or {}
    item = {
        "aweme_id": aweme_id,
        "url": url,
        "title": detail.get("desc", ""),
        "author": (detail.get("author") or {}).get("nickname", ""),
        "duration_ms": video.get("duration"),
        "cover": (cover.get("url_list") or [None])[0],
        "play_urls": urls,
        "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    # 把视频文件本身也存下来：面板直接播库里的文件，不再走抖音直链。
    # 直链带来源会被抖音拦（403），而且过一阵就过期；本地文件没这个问题。
    # 不设大小上限：20 分钟的长视频也有几百 MB，超过 90MB 就不存的话，
    # 字幕那步会拿旧视频重提一遍、合集一个字不涨（2026-12-02 教训）。
    # mp4 不进仓库（.gitignore 里排除了），只在跑的那台机器上用，跑完就扔，
    # 所以多大都能下；真正花时间的是 OCR，长视频跑得久一点。
    try:
        os.makedirs(RESULTS_DIR, exist_ok=True)
        mp4_path = os.path.join(RESULTS_DIR, f"{aweme_id}.mp4")
        req = urllib.request.Request(urls[0], headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=600) as r:
            with open(mp4_path, "wb") as f:
                shutil.copyfileobj(r, f)
            item["video_file"] = f"results/{aweme_id}.mp4"
            print(f"视频文件已存：{item['video_file']}（{os.path.getsize(mp4_path)} 字节）")
    except Exception as e:  # noqa: BLE001 - 存文件失败不影响提信息
        print(f"存视频文件失败（只留播放地址）：{e}")
    return item


def main():
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        print("用法：python shipin/extract.py <抖音链接>")
        sys.exit(2)
    try:
        item = asyncio.run(extract(sys.argv[1]))
    except Exception as e:  # noqa: BLE001 - 报错就让 Actions 显示失败
        print(f"提取失败：{e}")
        sys.exit(1)

    os.makedirs(RESULTS_DIR, exist_ok=True)
    with open(os.path.join(RESULTS_DIR, f"{item['aweme_id']}.json"), "w", encoding="utf-8") as f:
        json.dump(item, f, ensure_ascii=False, indent=2)

    index_path = os.path.join(RESULTS_DIR, "index.json")
    index = []
    if os.path.exists(index_path):
        try:
            with open(index_path, encoding="utf-8") as f:
                index = json.load(f)
        except Exception:
            index = []
    index = [x for x in index if x.get("aweme_id") != item["aweme_id"]]
    index.insert(0, item)
    with open(index_path, "w", encoding="utf-8") as f:
        json.dump(index, f, ensure_ascii=False, indent=2)

    print(f"提到了：{item['title'][:60]}")
    print(f"时长：{item['duration_ms']}ms，播放地址 {len(item['play_urls'])} 条")


if __name__ == "__main__":
    main()
