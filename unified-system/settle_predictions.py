#!/usr/bin/env python3
"""预测对账（settle_predictions.py）

背景（2026-12-10 用户提问）：
"如果他未来预测错误了、算错了呢，他会改进吗？"

原来的答案是"不会"——因为：
  1. upcoming-predictions.json 每轮被覆盖，上一轮的预测没留档
  2. 没有任何代码把"当时推的"和"后来实际的结果"对上
  3. Codex 每轮只看 225 场测试集分数，不知道昨天推的几场中没中

这个脚本补上闭环：
  每次跑预测后，把"未来预测"存档进 prediction_ledger.json（只存没结算的）；
  下次跑（或每天）先对账：比赛踢完了就查实际比分、判定对错、从账本里结清，
  结果累积进 ledger 的统计。Codex 每轮读这个文件就知道自己最近推得准不准。

账本结构（prediction_ledger.json）：
{
  "open": [                      # 还没踢的比赛
    {"key": "date|home|away", "date": ..., "league": ..., "home": ...,
     "away": ..., "pick": "主胜", "prob": 0.787, "tier": "重点",
     "ev_team": {...}, "recorded_at": "..."}
  ],
  "settled": [                   # 已结算（最多留最近 300 条）
    {"key": ..., "pick": "主胜", "actual": "H", "score": "2-1",
     "correct": true, "settled_at": "...", "tier": "重点"}
  ],
  "stats": {                     # 累计统计
    "total": 0, "correct": 0,
    "by_tier": {"重点": {"n": 0, "ok": 0}, "推荐": {...}, "低把握": {...}},
    "by_prob_band": {"0.7": {"n": 0, "ok": 0}, ...},
    "last_updated": "..."
  }
}

用法：
    python3 settle_predictions.py            # 对账 + 写入本轮新预测
    python3 settle_predictions.py --stats    # 只看统计，不写
"""
import argparse
import json
import os
import re
import unicodedata
from datetime import datetime, timedelta, timezone

_HERE = os.path.dirname(os.path.abspath(__file__))
PRED = os.path.join(_HERE, "upcoming-predictions.json")
CASES = os.path.join(_HERE, "five-leagues-cases-2season.json")
LEDGER = os.path.join(_HERE, "prediction_ledger.json")

MAX_SETTLED = 300      # 结算记录最多留这么多条
SETTLE_DATE_WINDOW_DAYS = 5  # 赛程源与账本日期可能相差 1-3 天；用窄窗口配对
CST = timezone(timedelta(hours=8))


def _now():
    return datetime.now(CST).strftime("%Y-%m-%d %H:%M:%S CST")


def _load(path, default):
    if not os.path.exists(path):
        return default
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _norm_name(s):
    """队名匹配用的归一化：大小写、重音、标点和空白都不算差异。"""
    s = unicodedata.normalize("NFKD", str(s).strip().lower())
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    return re.sub(r"[^a-z0-9]+", "", s)


def _actual_map():
    """从 cases 里拿全年已完赛比赛的比分。

    账本 key 是「源赛程日期|英文主队|英文客队」，但同一场比赛在源数据和
    账本里的日期可能差 1-3 天（2026-12-12/13 有一批对不上的）。所以索引
    同时保留原日期和归一化队名，并允许结算时在窄日期窗内配对；英文/中文
    队名都入索引，避免未来场次只存中文名时漏掉。
    """
    out = {}
    data = _load(CASES, {})
    for c in data.get("cases", []):
        d = c.get("date")
        h = c.get("homeName")
        a = c.get("awayName")
        if not (d and h and a):
            continue
        hg, ag = c.get("homeGoals"), c.get("awayGoals")
        if hg is None or ag is None:
            continue
        actual = "H" if hg > ag else ("D" if hg == ag else "A")
        score = "%d-%d" % (hg, ag)
        # 原始精确键（最快路径）
        out["%s|%s|%s" % (d, h, a)] = (actual, score)
        names = ((h, a), (c.get("homeNameZh"), c.get("awayNameZh")))
        for hn, an in names:
            if hn and an:
                out.setdefault(("~", _norm_name(hn), _norm_name(an)), []).append(
                    (d, actual, score))
    return out


def _find_actual(row, actuals):
    """先按精确 key，再按归一化队名 + 窄日期窗匹配一场已完赛比赛。"""
    hit = actuals.get(row.get("key"))
    if hit and len(hit) == 2:
        return hit
    try:
        d, h, a = str(row.get("key") or "").split("|", 2)
        want_date = datetime.strptime(d, "%Y-%m-%d").date()
    except Exception:
        return None
    cands = actuals.get(("~", _norm_name(h), _norm_name(a))) or []
    near = []
    for cd, actual, score in cands:
        try:
            delta = abs((datetime.strptime(cd, "%Y-%m-%d").date()
                         - want_date).days)
        except Exception:
            continue
        if delta <= SETTLE_DATE_WINDOW_DAYS:
            near.append((delta, cd, actual, score))
    if not near:
        return None
    near.sort(key=lambda x: (x[0], x[1]))
    # 同一队对在窗口内出现两次且赛果不同就不猜，留账本等人工处理。
    if len(near) > 1 and len({(x[1], x[2], x[3]) for x in near}) > 1:
        return None
    _, cd, actual, score = near[0]
    return actual, score


def _pick_side(pick_zh):
    return {"主胜": "H", "平局": "D", "客胜": "A"}.get(pick_zh)


def _bucket(stats, tier, prob, ok):
    t = stats["by_tier"].setdefault(tier or "未知", {"n": 0, "ok": 0})
    t["n"] += 1
    t["ok"] += 1 if ok else 0
    band = "%.1f" % (round((prob or 0) * 10) / 10)
    b = stats["by_prob_band"].setdefault(band, {"n": 0, "ok": 0})
    b["n"] += 1
    b["ok"] += 1 if ok else 0
    stats["total"] += 1
    stats["correct"] += 1 if ok else 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--stats", action="store_true")
    args = ap.parse_args()

    ledger = _load(LEDGER, {"open": [], "settled": [], "stats": {
        "total": 0, "correct": 0, "by_tier": {}, "by_prob_band": {},
        "last_updated": None}})
    ledger.setdefault("open", [])
    ledger.setdefault("settled", [])
    st = ledger.setdefault("stats", {})
    st.setdefault("total", 0)
    st.setdefault("correct", 0)
    st.setdefault("by_tier", {})
    st.setdefault("by_prob_band", {})
    st.setdefault("last_updated", None)

    if args.stats:
        _print_stats(ledger)
        return 0

    actuals = _actual_map()
    still_open = []
    newly = 0

    # ---- 1. 对账：把踢完的结清 ----
    for row in ledger["open"]:
        hit = _find_actual(row, actuals)
        if not hit:
            still_open.append(row)
            continue
        actual, score = hit
        want = _pick_side(row.get("pick"))
        ok = (want == actual) if want else False
        row["actual"] = actual
        row["score"] = score
        row["correct"] = ok
        row["settled_at"] = _now()
        ledger["settled"].append(row)
        _bucket(st, row.get("tier"), row.get("prob"), ok)
        newly += 1

    # ---- 2. 把本轮新预测记进账本（同一场不重复记；已结算过的不再记）----
    settled_keys = {r.get("key") for r in ledger["settled"]}
    open_keys = {r.get("key") for r in still_open}
    pred = _load(PRED, {})
    added = 0
    for item in (pred.get("all") or pred.get("picks") or []):
        if item.get("favored") == "平局":
            continue
        key = "%s|%s|%s" % (item.get("date"),
                            item.get("_homeName") or item.get("home"),
                            item.get("_awayName") or item.get("away"))
        if key in settled_keys or key in open_keys:
            continue
        entry = {
            "key": key,
            "date": item.get("date"),
            "league": item.get("league"),
            "home": item.get("home"),
            "away": item.get("away"),
            "pick": item.get("favored"),
            "prob": item.get("side_prob"),
            "tier": item.get("tier") or item.get("certainty") or "",
            "recommended": item.get("recommended"),
            "ev_team": item.get("ev_team") or (item.get("evidence") or {}).get("team"),
            "recorded_at": _now(),
        }
        still_open.append(entry)
        open_keys.add(key)
        added += 1

    if len(ledger["settled"]) > MAX_SETTLED:
        ledger["settled"] = ledger["settled"][-MAX_SETTLED:]

    st["last_updated"] = _now()
    ledger["open"] = still_open
    with open(LEDGER, "w", encoding="utf-8") as f:
        json.dump(ledger, f, ensure_ascii=False, indent=1)

    print("对账：新结算 %d 场；新记入账本 %d 场；未结束 %d 场"
          % (newly, added, len(still_open)))
    _print_stats(ledger)
    return 0


def _print_stats(ledger):
    st = ledger.get("stats") or {}
    n = st.get("total", 0)
    ok = st.get("correct", 0)
    print("累计结算 %d 场，对 %d 场（%.1f%%）"
          % (n, ok, 100.0 * ok / n if n else 0.0))
    bt = st.get("by_tier") or {}
    if bt:
        print("  按档位：")
        for k, v in bt.items():
            if v["n"]:
                print("    %-6s %3d 场，对 %3d（%.0f%%）"
                      % (k, v["n"], v["ok"], 100.0 * v["ok"] / v["n"]))
    bp = st.get("by_prob_band") or {}
    if bp:
        print("  按把握：")
        for k in sorted(bp):
            v = bp[k]
            if v["n"]:
                print("    %.1f  %3d 场，对 %3d（%.0f%%）"
                      % (float(k), v["n"], v["ok"], 100.0 * v["ok"] / v["n"]))
    print("  未结束 %d 场" % len(ledger.get("open") or []))


if __name__ == "__main__":
    raise SystemExit(main())
