#!/usr/bin/env python3
"""足球数据更新驱动（GitHub Actions 用，自包含，不用 key）。

每次跑：拉最新的 football-data.co.uk 公开 CSV（五大联赛 2526+2627，
E0/SP1/D1/I1/F1，不用 key）-> 建最小 matches.js -> 判断有没有新完赛
-> 有新赛果就跑 9 步重建链路 -> 合并 all-new-features.json ->
把 10 个输出 JSON 写进 unified-system/ -> 只读验证（不写 results.json）。

退出码：
  0 = 更新完成，或 0 场新赛果安静跳过，或 CSV 拉取失败跳过
      （网络抖动不该断掉整轮 Codex；日志里写明原因）
  1 = 有新赛果但重建链路或验证失败（这时不写 unified-system/，
      让 workflow 失败、下一轮重试，不拿旧数据冒充新数据跑 Codex）

用法：python3 update-data.py [--force] [--dry-run] [--keep-work]
  --force    忽略触发判断，直接重建（本地测试用）
  --dry-run  只判断会不会重建，不下载、不重建
  --keep-work  成功后也保留 work/ 里的中间文件（默认成功后清掉，
      免得 scratch 文件被提交进仓库；失败时一律保留）
前置：pip install numpy scipy（build-features3.py 要用）。
"""
import csv
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request

PKG = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(PKG)  # unified-system/
WORK = os.path.join(PKG, "work")
DATA = os.path.join(PKG, "data")
CHAIN = os.path.join(PKG, "chain")
CASES_PATH = os.path.join(ROOT, "five-leagues-cases-2season.json")

FD_BASE = "https://www.football-data.co.uk/mmz4281/{season}/{code}.csv"
# 赛季/联赛从 ../config.py 读（集中配置）；读不到退回原默认值。
try:
    _sysdir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    sys.path.insert(0, _sysdir)
    import config as _CFG
    _SEASONS = tuple(_CFG.SEASONS)
    _CODES = tuple(_CFG.FD_CODES)
except Exception:
    _SEASONS = ("2526", "2627")
    _CODES = ("E0", "SP1", "D1", "I1", "F1")
FD_FILES = [(s, c) for s in _SEASONS for c in _CODES]

# 子进程统一环境：把 config.py 里的切分设置传给 JS/PY 链路，
# 让 build-five-leagues-2season.js 也吃同一份配置。
CHILD_ENV = dict(os.environ)
try:
    CHILD_ENV["FB_TEST_CUT"] = _CFG.TEST_CUT
    CHILD_ENV["FB_SEASONS"] = ",".join(_CFG.SEASONS)
    CHILD_ENV["FB_FD_CODES"] = ",".join(_CFG.FD_CODES)
except Exception:
    pass

CHAIN_STEPS = [
    (["node", os.path.join(CHAIN, "build-five-leagues-2season.js")], 600),
    (["node", os.path.join(CHAIN, "match-xg2.js")], 600),
    (["node", os.path.join(CHAIN, "dump-ly-probs2.js")], 600),
    ([sys.executable, os.path.join(CHAIN, "build-features3.py")], 900),
    ([sys.executable, os.path.join(CHAIN, "build-shot-features.py")], 600),
    ([sys.executable, os.path.join(CHAIN, "build-xpts.py")], 600),
    ([sys.executable, os.path.join(CHAIN, "build-tm-features.py")], 600),
    ([sys.executable, os.path.join(CHAIN, "build-matchup-venue.py")], 600),
    ([sys.executable, os.path.join(CHAIN, "build-last5xg.py")], 600),
]

# 链路输出（都在 WORK 里生成）+ 第 10 步合并出的 all-new-features.json；
# 全部写进 unified-system/，data_bridge.py 读其中 6 个。
OUTPUTS = [
    "five-leagues-cases-2season.json", "cases-xg-2season.json",
    "ly-probs-2season.json", "features3.json", "shot-features.json",
    "xpts-features.json", "tm-features.json", "matchup-venue-features.json",
    "last5xg-features.json", "all-new-features.json",
]
# data_bridge.py 直接读的输出（验证时逐个解析）
DATA_BRIDGE_OUTPUTS = [
    "five-leagues-cases-2season.json", "features3.json",
    "all-new-features.json", "matchup-venue-features.json",
    "last5xg-features.json",
]
SCRATCH = ["matches.js"] + [f"fd{s}-{c}.csv" for s, c in FD_FILES]


def log(msg):
    print(f"[update-data] {msg}", flush=True)


def parse_date(s):
    p = (s or "").strip().split("/")
    if len(p) != 3:
        return None
    dd, mm, yy = p
    yyyy = yy if len(yy) == 4 else "20" + yy
    return f"{yyyy}-{mm.zfill(2)}-{dd.zfill(2)}"


def fetch_fd_csvs():
    """拉 10 个 FD CSV 到 WORK。失败返回 False（调用方跳过重建）。"""
    ok = True
    for season, code in FD_FILES:
        url = FD_BASE.format(season=season, code=code)
        dst = os.path.join(WORK, f"fd{season}-{code}.csv")
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=25) as r:
                raw = r.read()
            with open(dst, "wb") as f:
                f.write(raw)
        except Exception as e:
            log(f"拉 CSV 失败 {season}-{code}：{type(e).__name__} {e}")
            ok = False
    return ok


def max_fd_date():
    """新 CSV 里五大联赛完赛的最大日期。"""
    mx = ""
    n = 0
    for season, code in FD_FILES:
        path = os.path.join(WORK, f"fd{season}-{code}.csv")
        if not os.path.exists(path):
            continue
        with open(path, encoding="utf-8-sig", newline="") as f:
            for r in csv.DictReader(f):
                if (r.get("FTHG") or "").strip() == "":
                    continue
                d = parse_date(r.get("Date") or "")
                if not d:
                    continue
                n += 1
                if d > mx:
                    mx = d
    return mx, n


def max_cases_date():
    cases = json.load(open(CASES_PATH, encoding="utf-8"))["cases"]
    return max(c["date"] for c in cases), len(cases)


def run_step(cmd, timeout):
    name = " ".join(cmd)
    t0 = time.time()
    r = subprocess.run(cmd, cwd=WORK, capture_output=True, text=True,
                       timeout=timeout, env=CHILD_ENV)
    tail = (r.stdout or "")[-400:]
    if tail.strip():
        last = tail.strip().splitlines()[-1]
        log(f"  [{name}] {last}")
    if r.returncode != 0:
        err = (r.stderr or "")[-600:]
        return False, f"{name} 退出码 {r.returncode}：{err}"
    log(f"  [{name}] 完成，用时 {time.time() - t0:.0f} 秒")
    return True, ""


def merge_all_new():
    """第 10 步：all-new-features.json = shot + xpts + tm 按 idx 合并。

    data_bridge.py 从 all-new-features.json 读 sp_diff / bc_diff
    （xgps_diff 已删）；三个源文件的 key 互不重叠，直接合并。
    旧文件是 2360 场的 stale 版，重建后按新 cases 的 2408 场写全。
    """
    out = {}
    for fn in ("shot-features.json", "xpts-features.json", "tm-features.json"):
        d = json.load(open(os.path.join(WORK, fn), encoding="utf-8"))
        for idx, vals in d.items():
            out.setdefault(idx, {}).update(vals)
    with open(os.path.join(WORK, "all-new-features.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    log(f"合并 all-new-features.json：{len(out)} 场")
    return len(out)


def copy_outputs():
    for fn in OUTPUTS:
        src = os.path.join(WORK, fn)
        if not os.path.exists(src):
            return False, f"缺输出文件 {fn}"
        shutil.copy2(src, os.path.join(ROOT, fn))
    log(f"已写进 unified-system/：{len(OUTPUTS)} 个文件")
    return True, ""


def verify():
    """只读验证：data_bridge 加载 + 默认/最好基因组打分 + 输出文件可解析。
    不写 results.json。"""
    sys.path.insert(0, ROOT)
    try:
        from data_bridge import load_cases, train_cases, test_cases
        from evolve import evaluate_genome, DEFAULT_GENOME, genome_from_dict
        cases = load_cases()
        train = train_cases(cases)
        test = test_cases(cases)
        tr = evaluate_genome(DEFAULT_GENOME, train)
        te = evaluate_genome(DEFAULT_GENOME, test)
        summary = (f"数据：总共 {len(cases)} 场（训练 {len(train)} / 测试 {len(test)}）；"
                   f"默认基因组训练选 {tr['n_selected']} 场对 {tr['correct']} 场、"
                   f"测试选 {te['n_selected']} 场对 {te['correct']} 场")
        try:
            res = json.load(open(os.path.join(ROOT, "results.json"), encoding="utf-8"))
            bg = genome_from_dict(res["evolution"]["best_genome"])
            if bg:
                teb = evaluate_genome(bg, test)
                summary += f"；最好基因组测试选 {teb['n_selected']} 场对 {teb['correct']} 场"
        except Exception:
            pass
        for fn in OUTPUTS:
            json.load(open(os.path.join(ROOT, fn), encoding="utf-8"))
        return True, summary
    except Exception as e:
        return False, f"验证失败 {type(e).__name__} {e}"


def cleanup_scratch():
    for fn in SCRATCH:
        p = os.path.join(WORK, fn)
        if os.path.exists(p):
            os.remove(p)
    # 中间文件也清掉（已复制的输出在 unified-system/ 里）
    for fn in OUTPUTS:
        p = os.path.join(WORK, fn)
        if os.path.exists(p):
            os.remove(p)


def main():
    force = "--force" in sys.argv
    dry = "--dry-run" in sys.argv
    keep_work = "--keep-work" in sys.argv
    t0 = time.time()
    os.makedirs(WORK, exist_ok=True)
    try:
        c_max, c_n = max_cases_date()
    except Exception as e:
        log(f"读现有 cases 失败 {type(e).__name__} {e}，跳过重建")
        return 0
    if dry:
        log(f"dry-run：现有 cases {c_n} 场、最大日期 {c_max}（不下载、不重建）")
        return 0
    if not fetch_fd_csvs():
        log("CSV 拉取失败，跳过重建（什么都没改）")
        return 0
    try:
        m_max, m_n = max_fd_date()
    except Exception as e:
        log(f"读新 CSV 失败 {type(e).__name__} {e}，跳过重建")
        return 0
    log(f"触发判断：新 CSV 完赛 {m_n} 场、最大日期 {m_max}；"
        f"现有 cases {c_n} 场、最大日期 {c_max}")
    if not force and m_max <= c_max:
        log("0 场新赛果，安静跳过（不重建）")
        if not keep_work:
            cleanup_scratch()
        return 0
    log(f"开始重建（{'--force' if force else '新赛果 ' + m_max + ' > ' + c_max}）")
    r = subprocess.run([sys.executable, os.path.join(PKG, "build-matches.py"),
                        "--csv-dir", WORK,
                        "--out", os.path.join(WORK, "matches.js"),
                        "--order-from", CASES_PATH],
                       capture_output=True, text=True, timeout=300,
                       env=CHILD_ENV)
    if (r.stdout or "").strip():
        log("  [build-matches.py] " + (r.stdout or "").strip().splitlines()[-1])
    if r.returncode != 0:
        log(f"build-matches.py 失败：{(r.stderr or '')[-400:]}")
        return 1
    for cmd, timeout in CHAIN_STEPS:
        ok, why = run_step(cmd, timeout)
        if not ok:
            log(f"重建链路失败：{why}")
            return 1
    merge_all_new()
    ok, why = copy_outputs()
    if not ok:
        log(f"写输出失败：{why}")
        return 1
    ok, summary = verify()
    if not ok:
        log(f"验证失败：{summary}")
        return 1
    log(f"重建完成并验过：{summary}，用时 {time.time() - t0:.0f} 秒")
    if not keep_work:
        cleanup_scratch()
        log("已清掉 work/ 里的中间文件")
    print(f"DATA_UPDATE: rebuilt max_date={m_max} cases={c_n}->"
          f"{len(json.load(open(CASES_PATH, encoding='utf-8'))['cases'])}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        try:
            log(f"未预期异常 {type(e).__name__} {e}")
        except Exception:
            pass
        sys.exit(1)
