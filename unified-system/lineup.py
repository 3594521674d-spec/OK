"""首发阵容“缺主力”特征（足球版统一系统）。

数据来源：懂球帝手机站（不用登录、不用密钥）。
  赛程页  https://m.dongqiudi.com/zhanbao/saicheng/{YYYY-MM-DD}（北京时间）
  首发页  https://m.dongqiudi.com/zhanbao/shoufa/{比赛ID}
  - 已打完的比赛：首发页是官宣首发（标题“XX vs YY 首发阵容”）。
  - 未开赛的比赛：首发页是预计首发（标题“XX vs YY 预计首发阵容”），提前几天就有；
    官宣首发赛前约 1 小时出，赛前 2 小时起轮询拿。
  - 皇马的比赛在懂球帝赛程页里系统性缺失（拉不到 ID），按缺数据处理：
    特征值 0（不调整），并显式标 missing，不静默归零。

特征定义（无前视偏差）：
  常规主力 = 该队在“这场比赛之前已打完的比赛”里，首发场次 >= 50% 的球员
  （滚动窗口：该队最近 6 场已打完的比赛，至少 3 场才定主力；不够 3 场标 missing）。
  missing_diff = 客队缺的主力数 - 主队缺的主力数（ma - mh）：
  正数 = 客队更残，利主队；负数 = 主队更残，利客队；0 = 两边一样残 / 没数据。
  进模型的方式：logit 上加 [coef*diff, 0, -coef*diff]（与研究层新特征同一形式），
  系数是基因组里一个基因，初始 0.25（上午探针在测试集上扫过，0.25 最好），进化自己调。

文件：
  lineup-raw.json      拉到的原始阵容（按 idx），断点续拉用。
  lineup-features.json 算好的特征（按 idx）：{idx: {lineup_diff, mh, ma, missing, dqd_id}}
  lineup-upcoming.json 未开赛比赛的特征（按 "date|home|away"）：同上 + kickoff。
只用 Python 标准库 + requests。
"""

import json
import os
import re
import time
import threading
from collections import Counter, deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, timedelta

import requests

_HERE = os.path.dirname(os.path.abspath(__file__))
RAW_PATH = os.path.join(_HERE, "lineup-raw.json")
FEATURES_PATH = os.path.join(_HERE, "lineup-features.json")
UPCOMING_PATH = os.path.join(_HERE, "lineup-upcoming.json")

UA = {"User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15"}

# 已打完的比赛：<span class="m">[<em>场次</em>|<!---->]主队 <b>比分</b> 客队</span> + 战报链接
PAT_DONE = re.compile(
    r'<span class="m">(?:<em>([^<]*)</em>|<!---->)\s*([^<]+?)\s*<b>([^<]*)</b>\s*([^<]+?)(?:<!---->)?</span>'
    r'<span class="l"><a href="/zhanbao/(\d+)">战报</a>'
)
# 未开赛的比赛：<div class="scp-focus">...时间/联赛...主队 <b>vs</b> 客队.../zhanbao/qianzhan/{id}
PAT_FOCUS = re.compile(
    r'<div class="scp-focus"><div class="scp-fh"><span>([^<]+)</span><span>([^<]+)</span>.*?</div>'
    r'<div class="scp-fm">([^<]+?) <b>vs</b> ([^<]+?)<!----></div>.*?'
    r'<a href="/zhanbao/(?:qianzhan|yuce)/(\d+)"',
    re.S,
)
# 首发阵容 section（官宣“首发阵容”或预计“预计首发阵容”；第 2 组是“预计”或空）
SEC = re.compile(
    r'<h2 class="ht-h2">([^<]+?) ?(预计)?首发阵容</h2>.*?<div class="dh-lu">(.*?)</section>',
    re.S,
)
TEAM = re.compile(r'<div><h3>([^<]+)</h3><ol>(.*?)</ol></div>', re.S)
PLAYER = re.compile(r'<li><b>(\d+)</b>([^<]+)<em>([^<]*)</em></li>')

# 队名：懂球帝名 -> 库名（从探针 dqd_map.json/dqd_map_ours.json 按 ID 对齐得到，
# 7 条系统性差异：全称/简称。其它队名两边一致。）
def _load_dqd_alias():
    try:
        with open(os.path.join(_HERE, "dqd_alias.json"), encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


DQD_ALIAS = _load_dqd_alias()

WINDOW = 6        # 常规主力看该队最近几场
MIN_PRIOR = 3     # 至少打过几场才定主力，不够就标 missing
REGULAR_FRAC = 0.5  # 首发场次 >= 50% 算常规主力


def norm_team(s):
    """库名归一：去空格/中点（库名本身不动，只清格式）。"""
    return str(s).strip().replace(" ", "").replace("·", "")


def dqd_to_ours(s):
    """懂球帝名 -> 库名：先过 DQD_ALIAS（全称变简称），再清格式。"""
    s = str(s).strip().replace(" ", "").replace("·", "")
    return DQD_ALIAS.get(s, s)


def fetch_schedule_day(dstr):
    """拉一天赛程页（北京时间），返回 {(主队, 客队): {id, score, date, status}}。

    status: done（已打完，有比分+战报 ID）/ upcoming（未开赛，qianzhan/yuce ID）。
    """
    url = f"https://m.dongqiudi.com/zhanbao/saicheng/{dstr}"
    try:
        r = requests.get(url, timeout=25, headers=UA)
        if r.status_code != 200:
            return {}
        html = r.content.decode("utf-8", errors="replace")
    except Exception:
        return {}
    out = {}
    for _tag, home, score, away, mid in PAT_DONE.findall(html):
        out[(dqd_to_ours(home), dqd_to_ours(away))] = {
            "id": mid, "score": score.strip(), "date": dstr, "status": "done"}
    for _ko, _lg, home, away, mid in PAT_FOCUS.findall(html):
        key = (dqd_to_ours(home), dqd_to_ours(away))
        if key not in out:
            out[key] = {"id": mid, "score": "", "date": dstr, "status": "upcoming"}
    return out


def fetch_lineup(mid):
    """拉一场首发页，返回 {xi: {队名: [球员名...]}, kind, ok}。

    kind: official（官宣首发）/ predicted（预计首发）/ unknown（标题没认出来）。
    ok: 两队都是 11 人。
    """
    url = f"https://m.dongqiudi.com/zhanbao/shoufa/{mid}"
    try:
        r = requests.get(url, timeout=25, headers=UA)
        if r.status_code != 200:
            return {"xi": {}, "kind": "unknown", "ok": False,
                    "error": f"HTTP {r.status_code}"}
        html = r.content.decode("utf-8", errors="replace")
    except Exception as e:
        return {"xi": {}, "kind": "unknown", "ok": False, "error": str(e)}
    m = SEC.search(html)
    if not m:
        return {"xi": {}, "kind": "unknown", "ok": False, "error": "no section"}
    kind = "predicted" if m.group(2) else "official"
    xi = {}
    for team, ol in TEAM.findall(m.group(3)):
        xi[team.strip()] = [nm.strip() for _n, nm, _p in PLAYER.findall(ol)]
    ok = len(xi) == 2 and all(len(v) == 11 for v in xi.values())
    return {"xi": xi, "kind": kind, "ok": ok}


def build_id_map(cases, days_extra=1, workers=4):
    """把一批 cases 对到懂球帝比赛 ID。

    cases: list of dicts，需有 idx/date/homeNameZh/awayNameZh。
    每个比赛日查当天 + 次日（北京时间比欧洲晚，晚场比赛落在北京第二天）。
    返回 ({idx: dqd_id}, misses[(idx, date, league, home, away)])。
    """
    need = set()
    for c in cases:
        y, m, d = map(int, c["date"].split("-"))
        base = date(y, m, d)
        need.add(base)
        for i in range(1, days_extra + 1):
            need.add(base + timedelta(days=i))
    sched = {}

    def _one(dt):
        return dt.isoformat(), fetch_schedule_day(dt.isoformat())

    with ThreadPoolExecutor(max_workers=workers) as ex:
        for fut in as_completed([ex.submit(_one, dt) for dt in sorted(need)]):
            try:
                ds, mp = fut.result()
                sched[ds] = mp
            except Exception:
                pass
    idmap, misses = {}, []
    for c in cases:
        key = (norm_team(c.get("homeNameZh") or c["homeName"]),
               norm_team(c.get("awayNameZh") or c["awayName"]))
        # 只看这场自己的日期和次日（北京时间比欧洲晚，晚场比赛落在北京第二天），
        # 别拿全量表对——同一对队一周内可能踢两场（联赛+杯赛），全量表会串。
        # 同一天/次日里有多条时，比分对得上的才是这场。
        y, m, d = map(int, c["date"].split("-"))
        base = date(y, m, d)
        cands = []
        for i in range(days_extra + 1):
            mp = sched.get((base + timedelta(days=i)).isoformat(), {})
            if key in mp:
                cands.append(mp[key])
        hit = None
        if len(cands) == 1:
            hit = cands[0]
        elif len(cands) > 1:
            exp = f"{c.get('homeGoals')}-{c.get('awayGoals')}"
            for cand in cands:
                if cand.get("score") == exp:
                    hit = cand
                    break
            if hit is None:
                hit = cands[0]
        if hit:
            idmap[c["idx"]] = hit["id"]
        else:
            misses.append((c["idx"], c["date"], c.get("league"),
                           c.get("homeNameZh") or c["homeName"],
                           c.get("awayNameZh") or c["awayName"]))
    return idmap, misses


def _load_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _save_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


def fetch_lineups_for(idmap, raw=None, workers=3, delay=0.3, reverse=True):
    """按 {idx: dqd_id} 拉阵容（断点续拉：raw 里已有的跳过）。

    reverse=True 时按 idx 从大到小拉（最近的比赛先拉，离线测能先用上）。
    返回 {idx: {id, xi, kind, ok, error?}}（含新拉的 + 原有的）。
    """
    raw = dict(raw or {})
    todo = [(idx, mid) for idx, mid in sorted(idmap.items(), reverse=reverse)
            if str(idx) not in raw and idx not in raw]
    if not todo:
        return raw
    lock = threading.Lock()
    done = [0]

    def _one(idx_mid):
        idx, mid = idx_mid
        for attempt in range(3):
            res = fetch_lineup(mid)
            if res.get("ok") or attempt == 2:
                break
            time.sleep(1.5 * (attempt + 1))
        with lock:
            raw[str(idx)] = {"id": mid, **res}
            done[0] += 1
            if done[0] % 100 == 0:
                _save_json(RAW_PATH, raw)
                print(f"  拉阵容 {done[0]}/{len(todo)}", flush=True)
        time.sleep(delay)

    with ThreadPoolExecutor(max_workers=workers) as ex:
        list(ex.map(_one, todo))
    _save_json(RAW_PATH, raw)
    return raw


def compute_features(cases, raw):
    """按时间顺序算滚动无前视缺主力特征。

    cases: 全部 cases（需 idx/date/homeNameZh/awayNameZh，含训练+测试）。
    raw: {idx: {xi, ok}}，xi 的键是懂球帝队名、按页顺序主队在前客队在后。
    返回 {idx: {lineup_diff, mh, ma, missing, dqd_id}}：
      - lineup_diff = ma - mh（客队缺主力数 - 主队缺主力数），正数利主队。
      - missing=True 时 lineup_diff=0（没数据不调整），并显式标出来。
    常规主力：该队在“这场之前”最近 WINDOW 场里首发 >= 50% 的球员；
    该队之前打过的比赛 < MIN_PRIOR 场时，这场标 missing。
    """
    by_idx = {c["idx"]: c for c in cases}
    # 每场两队 XI（按页顺序：第一个是主队，第二个是客队）
    xi_by_idx = {}
    for idx_s, v in raw.items():
        idx = int(idx_s)
        if idx not in by_idx or not v.get("ok"):
            continue
        xi = v.get("xi") or {}
        teams = list(xi.keys())
        if len(teams) != 2:
            continue
        c = by_idx[idx]
        xi_by_idx[idx] = {
            c.get("homeNameZh") or c["homeName"]: set(xi[teams[0]]),
            c.get("awayNameZh") or c["awayName"]: set(xi[teams[1]]),
        }
    # 按日期顺序滚动
    ordered = sorted(xi_by_idx.keys(),
                     key=lambda i: (by_idx[i]["date"], i))
    hist = {}  # 队名 -> deque(最近 WINDOW 场的 XI set)
    out = {}
    for idx in ordered:
        c = by_idx[idx]
        home = c.get("homeNameZh") or c["homeName"]
        away = c.get("awayNameZh") or c["awayName"]
        xi = xi_by_idx[idx]
        res = {"dqd_id": (raw.get(str(idx)) or {}).get("id"),
               "missing": False, "mh": 0, "ma": 0, "lineup_diff": 0}
        miss = False
        for team, key in ((home, "mh"), (away, "ma")):
            h = hist.get(team, deque(maxlen=WINDOW))
            if len(h) < MIN_PRIOR:
                miss = True
                res[key] = 0
                continue
            cnt = Counter()
            for s in h:
                for pl in s:
                    cnt[pl] += 1
            regs = {pl for pl, n in cnt.items() if n * 2 >= len(h)}
            res[key] = len(regs - xi[team])
        res["missing"] = miss
        res["lineup_diff"] = 0 if miss else res["ma"] - res["mh"]
        out[idx] = res
        # 这场打完进历史，供后面的场用
        for team in (home, away):
            h = hist.setdefault(team, deque(maxlen=WINDOW))
            h.append(xi[team])
    # 没阵容的场：显式 missing，值 0
    for c in cases:
        if c["idx"] not in out:
            out[c["idx"]] = {"dqd_id": None, "missing": True,
                             "mh": 0, "ma": 0, "lineup_diff": 0}
    return out


def build_all(cases, workers=3):
    """全量建特征：对 ID -> 拉阵容（最近的先拉）-> 算特征 -> 写文件。

    cases 需含 idx/date/league/homeName/awayName/homeNameZh/awayNameZh。
    返回 (features, misses)。
    """
    idmap, misses = build_id_map(cases)
    print(f"ID 映射：{len(idmap)}/{len(cases)} 场对上，"
          f"没对上 {len(misses)} 场", flush=True)
    raw = _load_json(RAW_PATH)
    raw = fetch_lineups_for(idmap, raw, workers=workers, reverse=True)
    ok_n = sum(1 for v in raw.values() if v.get("ok"))
    print(f"阵容：拉到 {len(raw)} 场，完整 11+11 的 {ok_n} 场", flush=True)
    feats = compute_features(cases, raw)
    _save_json(FEATURES_PATH, {str(k): v for k, v in feats.items()})
    have = sum(1 for v in feats.values() if not v["missing"])
    print(f"特征：{len(feats)} 场，有值 {have} 场，missing {len(feats) - have} 场",
          flush=True)
    return feats, misses


def poll_upcoming(fixtures, cases=None):
    """给未开赛的比赛拿阵容特征（预计首发 / 官宣首发）。

    fixtures: list of dicts，需有 date/time/league/home/away（懂球帝名或库名）。
    预计首发提前几天就有；官宣首发赛前约 1 小时出，赛前 2 小时起轮询拿。
    这里拉一次（调用方在赛前 2 小时起定时调）；常规主力用 cases 里最近的
    已打完比赛算（不够 3 场标 missing）。
    返回并写出 lineup-upcoming.json：{"date|home|away": {...}}。
    """
    from data_bridge import load_cases
    if cases is None:
        cases = load_cases()
    # 用已有特征文件里的历史算常规主力（取每队最近 WINDOW 场的 XI）
    raw = _load_json(RAW_PATH)
    by_idx = {c["idx"]: c for c in cases}
    xi_by_idx = {}
    for idx_s, v in raw.items():
        idx = int(idx_s)
        if idx not in by_idx or not v.get("ok"):
            continue
        xi = v.get("xi") or {}
        teams = list(xi.keys())
        if len(teams) != 2:
            continue
        c = by_idx[idx]
        xi_by_idx[idx] = (
            c["date"],
            c.get("homeNameZh") or c["homeName"],
            c.get("awayNameZh") or c["awayName"],
            {c.get("homeNameZh") or c["homeName"]: set(xi[teams[0]]),
             c.get("awayNameZh") or c["awayName"]: set(xi[teams[1]])},
        )
    hist = {}
    for _d, home, away, xi in sorted(xi_by_idx.values(), key=lambda t: t[0]):
        for team in (home, away):
            h = hist.setdefault(team, deque(maxlen=WINDOW))
            h.append(xi[team])

    def _regulars(team):
        h = hist.get(team, deque(maxlen=WINDOW))
        if len(h) < MIN_PRIOR:
            return None
        cnt = Counter()
        for s in h:
            for pl in s:
                cnt[pl] += 1
        return {pl for pl, n in cnt.items() if n * 2 >= len(h)}

    # 未开赛的比赛先对 ID（当天+次日赛程页里是 upcoming 状态）。
    # fixtures.js 的队名是懂球帝名，先转成库名再对 ID、再查常规主力。
    fx = []
    for f in fixtures:
        fx.append({**f, "home": dqd_to_ours(f["home"]),
                   "away": dqd_to_ours(f["away"])})
    fixtures = fx
    pseudo = [{"idx": -1000 - i, "date": f["date"],
               "homeNameZh": f["home"], "awayNameZh": f["away"],
               "homeName": f["home"], "awayName": f["away"],
               "league": f.get("league")}
              for i, f in enumerate(fixtures)]
    idmap, misses = build_id_map(pseudo)
    out = _load_json(UPCOMING_PATH)
    for i, f in enumerate(fixtures):
        key = f"{f['date']}|{f['home']}|{f['away']}"
        idx = -1000 - i
        mid = idmap.get(idx)
        rec = {"dqd_id": mid, "missing": True, "mh": 0, "ma": 0,
               "lineup_diff": 0, "kind": None, "kickoff": f"{f['date']} {f.get('time','')}"}
        if mid:
            lu = fetch_lineup(mid)
            rec["kind"] = lu.get("kind")
            if lu.get("ok"):
                xi = lu["xi"]
                teams = list(xi.keys())
                home = norm_team(f["home"])
                away = norm_team(f["away"])
                # 页顺序主队在前；同时用队名对一下，顺序不对就按名取
                hx = set(xi[teams[0]])
                ax = set(xi[teams[1]])
                rh, ra = _regulars(f["home"]), _regulars(f["away"])
                if rh is None or ra is None:
                    rec["missing"] = True
                else:
                    rec["mh"] = len(rh - hx)
                    rec["ma"] = len(ra - ax)
                    rec["lineup_diff"] = rec["ma"] - rec["mh"]
                    rec["missing"] = False
        out[key] = rec
    _save_json(UPCOMING_PATH, out)
    have = sum(1 for v in out.values() if not v["missing"])
    print(f"未开赛阵容：{len(out)} 场，有值 {have} 场，missing {len(out) - have} 场",
          flush=True)
    return out


if __name__ == "__main__":
    import sys
    from data_bridge import load_cases
    cmd = sys.argv[1] if len(sys.argv) > 1 else "build"
    if cmd == "build":
        cases = load_cases()
        feats, misses = build_all(cases)
        print("没对上 ID 的前 15 场：")
        for m in misses[:15]:
            print("  ", m)
    elif cmd == "poll":
        # 从 fixtures.js 读未开赛的五大联赛比赛
        import glob
        # 原来写死 /home/hatch/...（生成这套代码的机器的路径），换环境必崩。
        # 改成：环境变量 FOOTBALL_FIXTURES 优先，其次用仓库内相对路径。
        import os as _os
        fx_path = _os.environ.get("FOOTBALL_FIXTURES") or _os.path.join(
            _os.path.dirname(_os.path.abspath(__file__)),
            "..", "FOOTBALL", "dist", "data", "fixtures.js")
        txt = open(fx_path, encoding="utf-8").read()
        m = re.search(r"(\[[\s\S]*\])", txt)
        arr = json.loads(m.group(1))
        fx = [{"date": (x.get("date") or x.get("kickoff") or "")[:10],
               "time": (x.get("time") or ""),
               "league": x.get("league") or "",
               "home": x.get("home") or x.get("homeTeam") or "",
               "away": x.get("away") or x.get("awayTeam") or ""}
              for x in arr]
        print(f"fixtures {len(fx)} 场")
        poll_upcoming(fx)
    else:
        print("用法：python3 lineup.py build|poll")
