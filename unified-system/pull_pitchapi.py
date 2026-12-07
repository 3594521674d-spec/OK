"""PitchAPI 数据拉取管线（统一系统，2026-12-06 接入）

拉五大联赛 2025/26 + 2026/27 赛季的 PitchAPI 数据，算每场的
xGOT / xT / PPDA / field tilt（近 5 场均值差），写进
~/workspace/lanyu-backtest/pitchapi-features.json 供研究层和进化层用。

key 只从 ~/.config/pitchapi.env 读 PITCHAPI_KEY，绝不打印、绝不写进
代码/日志、绝不推 GitHub。免费额度 15000 次/天、600 次/分钟，
本脚本用令牌桶限到 8 次/秒；单次调用上限默认 12000 次。

增量：已拉过的比赛存在 pitchapi-raw-cache.json（按 PitchAPI match id），
只拉新比赛；advanced/shots 缺失的（404 ANALYTICS_UNAVAILABLE 等）记
missing，不反复重试（--refetch-missing 才重拉）。

特征口径（防泄漏）：每场只用开球日期严格早于本场的比赛算近 5 场均值；
同日更早开球的场也不算（库里只有日期、没有开球时间）。没历史的队记 0。

退出码永远 0（拉不到只记日志），供 2 小时刷新钩子调用，绝不让刷新断掉。
"""

import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import urlencode
import urllib.request
import urllib.error

HOME = os.path.expanduser("~")
BACKTEST_DIR = os.path.join(HOME, "workspace/lanyu-backtest")
CASES_PATH = os.path.join(BACKTEST_DIR, "five-leagues-cases-2season.json")
ALIAS_PATH = os.path.join(BACKTEST_DIR, "pitchapi-team-alias.json")
CACHE_PATH = os.path.join(BACKTEST_DIR, "pitchapi-raw-cache.json")
MAP_PATH = os.path.join(BACKTEST_DIR, "pitchapi-match-map.json")
FEATURES_PATH = os.path.join(BACKTEST_DIR, "pitchapi-features.json")
KEY_PATH = os.path.join(HOME, ".config/pitchapi.env")

BASE = "https://api.pitchapi.dev/v1"
LEAGUES = {
    "PL": "l_4WFCIZ",
    "LaLiga": "l_0ErfuF",
    "SerieA": "l_0ALvwF",
    "Bundesliga": "l_1Isor4",
    "Ligue1": "l_3FJFUl",
}
LEAGUE_MAP = {"英超": "PL", "西甲": "LaLiga", "意甲": "SerieA",
              "德甲": "Bundesliga", "法甲": "Ligue1"}
SEASONS = ["2025/2026", "2026/2027"]
RATE_PER_SEC = 8.0
MAX_CALLS_DEFAULT = 12000
WINDOW = 5  # 近 5 场


def _now():
    return time.strftime("%Y-%m-%d %H:%M:%S",
                         time.localtime(time.time() + 8 * 3600)) + " CST"


def load_key():
    with open(KEY_PATH, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line.startswith("PITCHAPI_KEY="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise RuntimeError("PITCHAPI_KEY not found in " + KEY_PATH)


class Client:
    """带限速和重试的 PitchAPI 客户端（key 只存在内存里）。"""

    def __init__(self, key, max_calls=MAX_CALLS_DEFAULT):
        self.key = key
        self.max_calls = max_calls
        self.calls = 0
        self._lock = threading.Lock()
        self._tokens = RATE_PER_SEC
        self._last = time.monotonic()

    def _acquire(self):
        with self._lock:
            now = time.monotonic()
            self._tokens = min(RATE_PER_SEC,
                               self._tokens + (now - self._last) * RATE_PER_SEC)
            self._last = now
            if self._tokens < 1.0:
                time.sleep((1.0 - self._tokens) / RATE_PER_SEC)
                self._tokens = 0.0
            else:
                self._tokens -= 1.0
            self.calls += 1
            if self.calls > self.max_calls:
                raise RuntimeError("call budget exceeded")

    def get(self, path, params=None):
        url = BASE + path
        if params:
            url += "?" + urlencode(params)
        for attempt in range(3):
            self._acquire()
            req = urllib.request.Request(url, headers={"X-API-KEY": self.key})
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    return r.status, json.loads(r.read().decode())
            except urllib.error.HTTPError as e:
                body = e.read().decode()[:300]
                if e.code == 429 and attempt < 2:
                    time.sleep(5 * (attempt + 1))
                    continue
                return e.code, body
            except Exception as e:
                if attempt < 2:
                    time.sleep(2)
                    continue
                return None, str(e)
        return None, None


def _load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


def fetch_league_matches(client):
    """拉 10 个联赛赛季的比赛列表。返回 {pid: match dict}。"""
    out = {}
    for lg, lid in LEAGUES.items():
        for season in SEASONS:
            st, body = client.get(f"/leagues/{lid}/matches",
                                  {"season": season})
            if st != 200 or not isinstance(body, dict):
                print(f"  联赛列表拉失败 {lg} {season}: status={st}")
                continue
            for m in body.get("data", {}).get("matches", []):
                out[m["id"]] = {
                    "pid": m["id"], "league": lg, "season": season,
                    "date": m.get("date"),
                    "home": m["home_team"]["name"],
                    "away": m["away_team"]["name"],
                    "hid": m["home_team"]["id"],
                    "aid": m["away_team"]["id"],
                    "hs": m.get("score_home"), "as": m.get("score_away"),
                    "status": m.get("status"),
                }
    return out


def match_cases(cases, pitch_matches, alias):
    """cases（idx 顺序）对上 PitchAPI 比赛。返回 {idx: pid}。"""
    from collections import defaultdict
    import difflib
    import re

    def norm(name):
        n = name.lower()
        n = re.sub(r"[^a-z0-9 ]", " ", n)
        n = re.sub(r"\b(fc|afc|cf|sc|ac|as|ss|us|rc|sv|vfl|borussia|real|"
                   r"club|athletic|deportivo|ud|sd)\b", " ", n)
        return re.sub(r"\s+", " ", n).strip()

    by_ld = defaultdict(list)
    for p in pitch_matches.values():
        by_ld[(p["league"], p["date"])].append(p)
    out = {}
    for i, c in enumerate(cases):
        lg = LEAGUE_MAP[c["league"]]
        ph = alias.get(f"{c['league']}|{c['homeName']}")
        pa = alias.get(f"{c['league']}|{c['awayName']}")
        best, best_score = None, 0.0
        for p in by_ld.get((lg, c["date"]), []):
            if p["hs"] != c["homeGoals"] or p["as"] != c["awayGoals"]:
                continue
            if ph and pa:
                s = ((1.0 if p["home"] == ph else 0.0)
                     + (1.0 if p["away"] == pa else 0.0)) / 2
                if s == 1.0:
                    best, best_score = p, 1.0
                    break
            hn, an = norm(p["home"]), norm(p["away"])
            ch, ca = norm(c["homeName"]), norm(c["awayName"])
            s = (difflib.SequenceMatcher(None, hn, ch).ratio()
                 + difflib.SequenceMatcher(None, an, ca).ratio()) / 2
            if s > best_score:
                best_score, best = s, p
        if best and best_score >= 0.6:
            out[str(i)] = best["pid"]
    return out


def fetch_match_detail(client, pid):
    """一场比赛拉 advanced + shots，聚合成按队的小结。"""
    st_a, adv = client.get(f"/matches/{pid}/advanced")
    st_s, shots = client.get(f"/matches/{pid}/shots")
    rec = {"advanced": None, "shots": None,
           "advanced_missing": False, "shots_missing": False}
    if st_a == 200 and isinstance(adv, dict):
        teams = {}
        for t in adv.get("data", {}).get("teams", []):
            tid = (t.get("team") or {}).get("id")
            pv = t.get("possession_value") or {}
            df = t.get("defending") or {}
            te = t.get("territory") or {}
            teams[tid] = {
                "xt": pv.get("xt_total"),
                "vaep": pv.get("vaep_total"),
                "ppda": df.get("ppda"),
                "field_tilt": te.get("field_tilt"),
                "possession_pct": te.get("possession_pct"),
            }
        rec["advanced"] = teams
    else:
        rec["advanced_missing"] = True
    if st_s == 200 and isinstance(shots, dict):
        agg = {}
        for per in shots.get("data", {}).get("periods", []):
            for sh in per.get("shots", []):
                tid = sh.get("team_id")
                a = agg.setdefault(tid, {"n": 0, "xg": 0.0, "xgot": 0.0,
                                         "on_target": 0})
                a["n"] += 1
                a["xg"] += float(sh.get("expected_goals") or 0.0)
                a["xgot"] += float(sh.get("expected_goals_on_target") or 0.0)
                if sh.get("is_on_target"):
                    a["on_target"] += 1
        rec["shots"] = agg
    else:
        rec["shots_missing"] = True
    return rec


def build_features(cases, match_map, pitch_matches, cache):
    """按 case idx 算近 5 场均值差（只用严格早于本场的比赛）。

    返回 {idx: {xgot5_diff, xt5_diff, ppda5_diff, tilt5_diff,
                xgotxg5_diff, vaep5_diff}}，另附覆盖统计。
    """
    # 每队按日期排好的历史：list of (date, values dict)
    hist = {}
    for idx_str, pid in match_map.items():
        p = pitch_matches.get(pid)
        c = cache.get(pid)
        if not p or not c:
            continue
        for side, tid in (("home", p["hid"]), ("away", p["aid"])):
            vals = {}
            adv = (c.get("advanced") or {}).get(tid) or {}
            sh = (c.get("shots") or {}).get(tid) or {}
            vals["xgot"] = sh.get("xgot")
            vals["xg"] = sh.get("xg")
            vals["xt"] = adv.get("xt")
            vals["vaep"] = adv.get("vaep")
            vals["ppda"] = adv.get("ppda")
            vals["tilt"] = adv.get("field_tilt")
            hist.setdefault(tid, []).append((p["date"], vals))
    for tid in hist:
        hist[tid].sort(key=lambda t: t[0])

    def last5_mean(tid, before_date, key):
        vals = [v[key] for d, v in hist.get(tid, [])
                if d < before_date and v.get(key) is not None]
        vals = vals[-WINDOW:]
        if not vals:
            return 0.0, 0
        return sum(vals) / len(vals), len(vals)

    feats = {}
    full = 0
    for idx_str, pid in match_map.items():
        p = pitch_matches[pid]
        date = p["date"]
        f = {}
        counts = {}
        for key, fname in (("xgot", "xgot5_diff"), ("xt", "xt5_diff"),
                           ("ppda", "ppda5_diff"), ("tilt", "tilt5_diff"),
                           ("vaep", "vaep5_diff")):
            h, hc = last5_mean(p["hid"], date, key)
            a, ac = last5_mean(p["aid"], date, key)
            f[fname] = round(h - a, 4)
            counts[key] = min(hc, ac)
        hx, _ = last5_mean(p["hid"], date, "xgot")
        hxx, _ = last5_mean(p["hid"], date, "xg")
        ax, _ = last5_mean(p["aid"], date, "xgot")
        axx, _ = last5_mean(p["aid"], date, "xg")
        f["xgotxg5_diff"] = round((hx - hxx) - (ax - axx), 4)
        feats[idx_str] = f
        if all(v >= WINDOW for v in counts.values()):
            full += 1
    return feats, full


def main(argv=None):
    argv = argv or sys.argv[1:]
    refetch_missing = "--refetch-missing" in argv
    max_calls = MAX_CALLS_DEFAULT
    for a in argv:
        if a.startswith("--max-calls="):
            try:
                max_calls = int(a.split("=", 1)[1])
            except ValueError:
                pass
    t0 = time.time()
    print(f"PitchAPI 拉取开始 {_now()}")
    try:
        key = load_key()
    except Exception as e:
        print(f"  key 读失败：{e}")
        return 0
    client = Client(key, max_calls=max_calls)
    cases = _load_json(CASES_PATH, {}).get("cases", [])
    alias = _load_json(ALIAS_PATH, {})
    cache = _load_json(CACHE_PATH, {})
    print(f"  cases {len(cases)} 场，缓存里已有 {len(cache)} 场")

    pitch_matches = fetch_league_matches(client)
    print(f"  PitchAPI 比赛列表：{len(pitch_matches)} 场")
    match_map = match_cases(cases, pitch_matches, alias)
    print(f"  对上 cases：{len(match_map)} / {len(cases)} 场")
    _save_json(MAP_PATH, match_map)

    # 拉缺失的比赛详情
    todo = []
    for pid in match_map.values():
        rec = cache.get(pid)
        if rec is None:
            todo.append(pid)
        elif refetch_missing and (rec.get("advanced_missing")
                                  or rec.get("shots_missing")):
            todo.append(pid)
    print(f"  待拉详情：{len(todo)} 场")
    fetched = failed = 0
    adv_missing = shots_missing = 0
    if todo:
        with ThreadPoolExecutor(max_workers=4) as ex:
            futs = {ex.submit(fetch_match_detail, client, pid): pid
                    for pid in todo}
            for fut in as_completed(futs):
                pid = futs[fut]
                try:
                    rec = fut.result()
                except Exception:
                    failed += 1
                    continue
                p = pitch_matches[pid]
                rec.update({"league": p["league"], "season": p["season"],
                            "date": p["date"], "home": p["home"],
                            "away": p["away"], "hid": p["hid"],
                            "aid": p["aid"], "hs": p["hs"], "as": p["as"],
                            "fetched_at": _now()})
                cache[pid] = rec
                fetched += 1
                if rec.get("advanced_missing"):
                    adv_missing += 1
                if rec.get("shots_missing"):
                    shots_missing += 1
                if fetched % 500 == 0:
                    print(f"  已拉 {fetched}/{len(todo)} 场，调用 {client.calls} 次")
                    _save_json(CACHE_PATH, cache)
        _save_json(CACHE_PATH, cache)
    print(f"  详情拉完：新拉 {fetched} 场，失败 {failed} 场，"
          f"advanced 缺失 {adv_missing} 场，shots 缺失 {shots_missing} 场，"
          f"调用 {client.calls} 次")

    feats, full = build_features(cases, match_map, pitch_matches, cache)
    _save_json(FEATURES_PATH, feats)
    print(f"  特征写出 {FEATURES_PATH}：{len(feats)} 场，"
          f"双方都有满 5 场历史的 {full} 场")
    print(f"PitchAPI 拉取完成，用时 {time.time() - t0:.1f} 秒，"
          f"调用 {client.calls} 次 {_now()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
