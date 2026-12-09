#!/usr/bin/env python3
"""逐场实测校验（verify_stats.py）

目的：不让面板只凭模型"直觉"（概率）说话。每一场预测都要能回答：
「模型在这个联赛上、推这支队的时候，历史上实际对了几次？」

做法：拿本赛季所有已完赛比赛跑一遍模型，得到一条"实测记录"，
然后按三个维度查每场未来比赛的匹配样本：
  1. 联赛      —— 这个联赛整体准不准
  2. 主队主胜  —— 模型推这队主场赢，历史上对几次
  3. 客队客胜  —— 模型推这队客场赢，历史上对几次
每场输出样本数 + 实测命中率。样本太少（<3）就明确说"样本不足"。

用法：
    from verify_stats import build_evidence
    ev = build_evidence(cases, genome)          # 建实测库
    row = ev.check(predict_item)                # 查一场
"""
import collections


class Evidence:
    """模型的历史实测记录，可以按维度查命中率。"""

    def __init__(self):
        self.by_league = collections.defaultdict(lambda: [0, 0])
        self.by_home_team = collections.defaultdict(lambda: [0, 0])
        self.by_away_team = collections.defaultdict(lambda: [0, 0])
        self.by_prob_band = collections.defaultdict(lambda: [0, 0])
        self.total = [0, 0]     # [对, 总]
        self.n_matches = 0

    def _add(self, bucket, hit):
        bucket[1] += 1
        bucket[0] += 1 if hit else 0

    def add(self, probs, case):
        """吃一场已完赛的比赛。probs 是整形后的三概率。"""
        pk = max(range(3), key=lambda i: probs[i])
        hit = ("HDA"[pk] == case["actual"])
        self._add(self.total, hit)
        self.n_matches += 1
        self._add(self.by_league[case["league"]], hit)
        if pk == 0:
            self._add(self.by_home_team[case["homeName"]], hit)
        elif pk == 2:
            self._add(self.by_away_team[case["awayName"]], hit)
        band = round(max(probs) * 10) / 10
        self._add(self.by_prob_band[band], hit)

    @staticmethod
    def _fmt(bucket, min_n=3):
        hit, n = bucket
        if n == 0:
            return None, 0
        if n < min_n:
            return None, n
        return round(hit / n, 3), n

    def check(self, item):
        """查一场预测（item 是 predict-upcoming 输出的那种 dict）。

        返回 dict：
            league: {rate, n}            这个联赛的实测命中率
            team: {name, rate, n, kind}  模型推的那支队的历史表现
            band: {rate, n}              这个把握档的实测命中率
            overall: {rate, n}           整体
            verdict: 'strong' / 'ok' / 'weak' / 'unknown'
        """
        side = item.get("favored")
        league = item.get("league")
        home = item.get("home")
        away = item.get("away")
        if side == "主胜":
            name = home
        elif side == "客胜":
            name = away
        else:
            name = None

        lg_rate, lg_n = self._fmt(self.by_league.get(league, [0, 0]))
        band_rate, band_n = self._fmt(
            self.by_prob_band.get(round(item.get("side_prob", 0) * 10) / 10, [0, 0]),
            min_n=5)
        overall_rate = (round(self.total[0] / self.total[1], 3)
                        if self.total[1] else None)

        team_rate = team_n = None
        team_kind = None
        if name is not None:
            en = _en(name)
            bucket = (self.by_home_team.get(en) if side == "主胜"
                      else self.by_away_team.get(en))
            team_kind = "主场" if side == "主胜" else "客场"
            if bucket:
                team_rate, team_n = self._fmt(bucket)

        # 判定：看实测最弱的那一环
        rates = [r for r in (lg_rate, band_rate, team_rate) if r is not None]
        if not rates:
            verdict = "unknown"
        elif min(rates) < 0.45:
            verdict = "weak"        # 有一环实测很差
        elif min(rates) >= 0.65:
            verdict = "strong"      # 每一环都在 65% 以上
        else:
            verdict = "ok"

        return {
            "league": {"rate": lg_rate, "n": lg_n},
            "team": {"name": name, "rate": team_rate, "n": team_n,
                     "kind": team_kind},
            "band": {"rate": band_rate, "n": band_n},
            "overall": {"rate": overall_rate, "n": self.total[1]},
            "verdict": verdict,
        }


# 中文名 -> 模型内部英文名（Evidence 用英文名建索引）
_ZH2EN = {}


def prime_name_map(cases, tn):
    """把 case 里的中文队名 -> 英文队名映射好，供 check() 用。"""
    for c in cases:
        zh = tn.zh(c["homeName"])
        _ZH2EN.setdefault(zh, c["homeName"])
        zh2 = tn.zh(c["awayName"])
        _ZH2EN.setdefault(zh2, c["awayName"])


def _en(name):
    return _ZH2EN.get(name, name)


def build_evidence(cases, genome, raw_probs, shape_fn=None):
    """用本赛季已完赛的比赛建实测库。"""
    ev = Evidence()
    season = max((c.get("season") for c in cases if c.get("season")), default=None)
    for c in cases:
        if c.get("season") != season:
            continue
        p = raw_probs(c, genome)
        if not p:
            continue
        q = list(p) if shape_fn is None else shape_fn(p)
        ev.add(q, c)
    return ev
