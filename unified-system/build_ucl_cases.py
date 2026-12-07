"""把 ucl-cases-raw.json 组装成 data_bridge 格式的 cases，写出 ucl-cases.json。

只用 bothFive 的场（两队都在五大联赛，才有真 Elo），其余 111 场不进进化。
case 字段与 data_bridge.load_cases() 的输出一致。
只写统一系统自己的文件。
用法：python3 build_ucl_cases.py
"""
import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from data_bridge import TeamNames  # noqa: E402


def main():
    raw = json.load(open(os.path.join(_HERE, "ucl-cases-raw.json"), encoding="utf-8"))
    names = TeamNames()
    cases = raw["cases"]
    kept = [c for c in cases if c["bothFive"]]
    print(f"欧冠历史 {len(cases)} 场，两队都在五大联赛 {len(kept)} 场，"
          f"其余 {len(cases) - len(kept)} 场不进进化")
    out = []
    for i, c in enumerate(kept):
        out.append({
            "idx": f"ucl-{i}",
            "date": c["date"],
            "season": "2025-26",
            "league": "欧冠",
            "homeName": c["homeName"],
            "awayName": c["awayName"],
            "homeNameZh": names.zh(c["homeName"]),
            "awayNameZh": names.zh(c["awayName"]),
            "homeGoals": c["homeGoals"],
            "awayGoals": c["awayGoals"],
            "actual": c["actual"],
            "odds": None,
            "split": "train",
            "features": [float(v) for v in c["features"]],
            "h2h_gd": c["h2h_gd"],
            "fin5_diff": c["fin5_diff"],
        })
    with open(os.path.join(_HERE, "ucl-cases.json"), "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
    print(f"写出 ucl-cases.json，共 {len(out)} 场")
    # 抽查两场中文名
    for c in out[:3]:
        print(" ", c["date"], c["homeNameZh"], "vs", c["awayNameZh"],
              c["homeGoals"], "-", c["awayGoals"], c["actual"])


if __name__ == "__main__":
    main()
