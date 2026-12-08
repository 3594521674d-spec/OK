"""因素 5：Transfermarkt 对数身价比。
- 每场：log(主队总身价 / 客队总身价)，身价取比赛所在赛季的值（2025/26 -> 2025，2026/27 -> 2026）。
- 队名用归一化键匹配。
用法：venv/bin/python build-tm-features.py
"""
import json, math, importlib.util, os
_spec = importlib.util.spec_from_file_location("bs", os.path.join(os.path.dirname(os.path.abspath(__file__)), "build-shot2025.py"))
_bs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_bs)
norm = _bs.norm

_HERE = os.path.dirname(os.path.abspath(__file__))
WORK = os.path.normpath(os.path.join(_HERE, "..", "work"))
DATA = os.path.normpath(os.path.join(_HERE, "..", "data"))

# cases 里的队名与 tm-values.json 里的叫法不同（同 build-new-features-table.py 的 TM_NAME_FIX）：
# cases 叫 "Real Racing Club Santander"，身价表叫 "Racing Santander"。
NAME_FIX = {"Real Racing Club Santander": "Racing Santander"}

def main():
    tm = json.load(open(os.path.join(DATA, "tm-values.json"), encoding="utf-8"))
    # (league, season, normname) -> value
    val = {}
    for v in tm.values():
        val[(v["league"], v["season"], norm(v["name"]))] = v["value_m"]
    cases = json.load(open(os.path.join(WORK, "five-leagues-cases-2season.json"), encoding="utf-8"))["cases"]
    out = {}
    miss = []
    for idx, c in enumerate(cases):
        season = "2025" if c["season"] == "2025-26" else "2026"
        vh = val.get((c["league"], season, norm(NAME_FIX.get(c["homeName"], c["homeName"]))))
        va = val.get((c["league"], season, norm(NAME_FIX.get(c["awayName"], c["awayName"]))))
        if vh is None or va is None:
            miss.append((idx, c["date"], c["league"], c["homeName"], c["awayName"], vh, va))
            out[str(idx)] = {"tm_logratio": 0.0, "tm_vh": 0.0, "tm_va": 0.0}
            continue
        out[str(idx)] = {
            "tm_logratio": round(math.log(vh / va), 3),
            "tm_vh": vh, "tm_va": va,
        }
    with open(os.path.join(WORK, "tm-features.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    print(f"写出 tm-features.json：{len(out)} 条，未匹配 {len(miss)} 场")
    for m in miss[:15]:
        print("  未匹配：", m)
    import statistics
    lr = [v["tm_logratio"] for v in out.values()]
    print(f"tm_logratio 均值 {statistics.mean(lr):.2f} 标准差 {statistics.pstdev(lr):.2f} 范围 [{min(lr):.2f},{max(lr):.2f}]")

if __name__ == "__main__":
    main()
