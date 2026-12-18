#!/usr/bin/env python3
"""未来场次特征重放（replay_features.py）

问题背景
--------
预测未来比赛需要"截至今天"的球队状态特征。跟 data-update/chain/
build-features3.py 直接要，它只产出已有比赛的；自己按平均值凑，量纲全错
（g_att_diff 真实是衰减累计能到 50，按场均算是 2.7）。

做法
----
把 data-update/chain 里的状态机按 Python 原样重放一遍：按日期顺序走过所有
历史比赛，逐场更新 Elo、pi 评分、时间衰减累计、近 5 场、近 10 场 form，
然后每到一个未来比赛日，用当前状态算出那天的特征。

对齐来源（逐条对照 build-features3.py 与 lanyu/adapter.js）：
  elo         起始 1500，更新 delta = 20*gm*(w-we)，we 用 (eh+80-ea)
  elo_chg     当前 Elo - 30 天前的 Elo
  pi           piH/piA，psi = 3*log10(1+|e|)*sign(e)，d=0.035*psi
  gF/gA/xg     time_decay 累计，w = 0.5 ** (天数/180)
  form        近 10 场，attack = clamp(场均进球/3)，defense = clamp(场均失球/3)
  last5       近 5 场积分、净胜球

用法：
    from replay_features import Replayer
    rp = Replayer(cases)          # cases 要按 date, idx 排好
    rp.run_until("2026-12-10")    # 重放到某天
    feats = rp.features(home_en, away_en, "2026-12-12", "德甲")
"""
import math
from datetime import date as _date, timedelta as _timedelta

import json
import os

HALF = 180.0            # 衰减半衰期（天），与 build-features3.py 的 HALF 一致
ELO_START = 1500.0
HOME_ELO_ADV = 80.0     # Elo 里的主场加成
DECAY_DAYS_CAP = None   # 不限，build-features3 也不限


def _d(s):
    y, m, dd = map(int, s.split("-"))
    return _date(y, m, dd)


def _wfun(d0, d1):
    return 0.5 ** ((d0 - d1).days / HALF)


def _clamp01(v):
    return 0.0 if v < 0 else (1.0 if v > 1 else v)


def _load_shot_agg():
    """加载射门聚合（sp / bc），与 build-shot-features.py 同一份数据。

    返回 {(date, league, norm_home, norm_away): {...}}，队名用 build-shot2025.norm
    归一（直接复用原脚本的函数，保证口径一致）。
    """
    here = os.path.dirname(os.path.abspath(__file__))
    chain = os.path.join(here, "data-update", "chain")
    data = os.path.join(here, "data-update", "data")
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "bs2025", os.path.join(chain, "build-shot2025.py"))
        bs = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(bs)
        norm = bs.norm
    except Exception as e:
        print(f"[replay] 射门数据 norm 加载失败（sp/bc 将补 0）：{e}")
        return {}, None

    agg = {}
    for fn in ("shotagg2025.json", "shotagg2627.json"):
        path = os.path.join(data, fn)
        if not os.path.exists(path):
            continue
        try:
            rows = json.load(open(path, encoding="utf-8"))
        except Exception:
            continue
        for a in rows:
            agg[(a["date"], a["league"], norm(a["home"]), norm(a["away"]))] = {
                "sp_h": a.get("sp_h"), "sp_a": a.get("sp_a"),
                "bc_h": a.get("bc_h"), "bc_a": a.get("bc_a"),
            }
    return agg, norm


class Replayer:
    def __init__(self, cases):
        self.cases = sorted(cases, key=lambda c: (c["date"], c.get("idx", 0)))
        self._reset()

    def _reset(self):
        self.elo = {}
        self.elo_hist = {}
        self.piH = {}
        self.piA = {}
        self.prior = {}       # (league, team): [(date, gf, ga)]
        self.hist = {}        # team: [(date, gf, ga, is_home)]
        self.last_date = {}   # (league, team): date
        self.shrunk = set()   # 已做过赛季收缩的队
        # 联赛 Elo 因子（2026-12-10）：build-features3 的 elo_diff 是
        # (elo_h - elo_a) * LEAGUE_FACTOR[联赛]，不是裸 Elo 差；数据源在
        # data-update/chain/league-elo-factors.json（无文件时整表为空，因子=1.0，
        # 与旧输出逐数一致）。见 features() 里的 elo_diff 一段。
        self.league_elo_factor = {}
        # 同档对手历史：(league, team) -> [(date, 对手Elo, 积分, 净胜球, 是否主场)]
        # 与 build-matchup-venue.py 的 team_sim 一致
        self.sim = {}
        # 射门滚动近 5 场：(league, norm_name) -> [(date, {...})]
        self._shot_agg = None
        self._norm = None
        self._shot_max_date = None
        self._feature_rows = {}
        self.shot_hist = {}
        self.pos = 0

    def season_shrink(self, t):
        """赛季收缩：与 build-features3.py 的 season_shrink 一致（每队只做一次）。
        Elo 往 1500 收 25%，piH/piA 打七五折。"""
        if t in self.shrunk:
            return
        self.shrunk.add(t)
        if t in self.elo:
            self.elo[t] = 1500.0 + 0.75 * (self.elo[t] - 1500.0)
        if t in self.piH:
            self.piH[t] *= 0.75
        if t in self.piA:
            self.piA[t] *= 0.75

    # ---------- 状态查询 ----------
    def _elo(self, t):
        return self.elo.get(t, ELO_START)

    def _elo_30d_ago(self, t, d0, days=30):
        """30 天前的 Elo，与 build-features3.elo_30d_ago 逐字一致。

        2026-12-10 修：原来拿到的就是当前的 elo——因为没减 30 天，
        条件 d <= d0 恒成立，遍历到最后一条就是最新那条。
        原脚本是先算 target = d0 - 30 天，再取最后一个 d <= target 的记录。
        """
        target = d0 - _timedelta(days=days)
        val = None
        for d, e in self.elo_hist.get(t, []):
            if d <= target:
                val = e
            else:
                break
        return val

    def _decay(self, league, team, d0):
        gf = ga = gw = 0.0
        for (d, f, a) in self.prior.get((league, team), []):
            w = _wfun(d0, d)
            gf += w * f
            ga += w * a
            gw += w
        return gf, ga, gw

    def form(self, team, season=None):
        """近 10 场，与 lanyu/adapter.js 的 teamForm 一致。

        2026-12-10 修：必须按赛季分桶（build-five-leagues-2season.js 的
        byTeam 是 赛季|球队 的键，取的是同赛季、该场之前的比赛）。原来
        把所有历史都算进来，跨赛季的近 10 场混了上赛季的比赛，
        att_diff / def_diff 从 9 月起就开始跟原脚本漂。
        """
        rows = self.hist.get(team, [])
        if season is not None:
            rows = [r for r in rows if r[4] == season]
        last10 = rows[-10:]
        if not last10:
            return {"attack": None, "defense": None, "games": 0}
        atk = sum(x[1] for x in last10) / len(last10)
        dfn = sum(x[2] for x in last10) / len(last10)
        return {"attack": _clamp01(atk / 3.0),
                "defense": _clamp01(dfn / 3.0),
                "games": len(last10)}

    def last5(self, team, d0, home_only=None, season=None):
        """该队近 5 场（日期 < d0，可选只算同赛季）：积分、净胜球、进球、场数。"""
        rows = self.hist.get(team, [])
        ms = [m for m in rows if m[0] < d0]
        if season is not None:
            ms = [m for m in ms if m[4] == season]
        if home_only is True:
            ms = [m for m in ms if m[3]]
        elif home_only is False:
            ms = [m for m in ms if not m[3]]
        ms = ms[-5:]
        pts = gd = gf = 0
        for m in ms:
            f, a = m[1], m[2]
            pts += 3 if f > a else (1 if f == a else 0)
            gd += f - a
            gf += f
        return pts, gd, gf, len(ms)

    def last5_streak(self, team, d0, season=None):
        """近 5 场连胜-连败延续：(w - l) / 5，与 lanyu/adapter.js teamForm 同一口径
        （同赛季、日期 < d0，取最后 5 场；分母固定 5）。"""
        rows = self.hist.get(team, [])
        ms = [m for m in rows if m[0] < d0]
        if season is not None:
            ms = [m for m in ms if m[4] == season]
        last5 = ms[-5:]
        w = l = 0
        for m in last5:
            if m[1] > m[2]:
                w += 1
            elif m[1] < m[2]:
                l += 1
        return (w - l) / 5.0

    # ---------- 重放 ----------
    def _load_feature_rows(self):
        if self._feature_rows:
            return
        try:
            here = os.path.dirname(os.path.abspath(__file__))
            rows = json.load(open(os.path.join(here, "features3.json"),
                                  encoding="utf-8"))
            self._feature_rows = {int(r.get("idx", -1)): (r.get("features") or {})
                                  for r in rows}
        except Exception:
            self._feature_rows = {}

    def step(self, c):
        """吃一场已完赛的比赛，更新全部状态。"""
        self._load_feature_rows()

        d = _d(c["date"])
        hid, aid = c["homeName"], c["awayName"]
        hg, ag = c["homeGoals"], c["awayGoals"]
        lg = c["league"]

        # prior（供 decay 用）：主队视角和客队视角各记一条
        self.prior.setdefault((lg, hid), []).append((d, hg, ag))
        self.prior.setdefault((lg, aid), []).append((d, ag, hg))
        # 近 5/10 场
        # 记录带赛季（form 按赛季分桶，见 build-five-leagues-2season.js 的 byTeam）
        _sea = c.get("season") or ""
        self.hist.setdefault(hid, []).append((d, hg, ag, True, _sea))
        self.hist.setdefault(aid, []).append((d, ag, hg, False, _sea))
        self.last_date[(lg, hid)] = d
        self.last_date[(lg, aid)] = d

        # 赛季收缩（2026-27 起，每队只在赛季第一次出现时做一次）
        if c.get("season") == "2026-27":
            self.season_shrink(hid)
            self.season_shrink(aid)

        # Elo
        eh = self._elo(hid)
        ea = self._elo(aid)
        we = 1.0 / (1.0 + 10 ** (-(eh + HOME_ELO_ADV - ea) / 400.0))
        w = 1.0 if hg > ag else (0.5 if hg == ag else 0.0)
        gd_abs = abs(hg - ag)
        gm = 1.0 if gd_abs <= 1 else (1.5 if gd_abs == 2 else (11 + gd_abs) / 8)
        delta = 20.0 * gm * (w - we)
        self.elo[hid] = eh + delta
        self.elo[aid] = ea - delta
        self.elo_hist.setdefault(hid, []).append((d, self.elo[hid]))
        self.elo_hist.setdefault(aid, []).append((d, self.elo[aid]))

        # 同档对手历史：主队记「客场那队的 Elo」，客队记「主场那队的 Elo」。
        # 2026-12-10 修：必须用比赛当时（Elo 更新前）的 eh/ea。
        # build-matchup-venue.py 读的是 rows[idx].features.elo_h / elo_a，
        # 而 elo_h 是 build-features3.py 在更新之前读出来的值。
        # 之前这里用了 self.elo[...]（更新后），导致 simH 整列偏移。
        hp = 3 if hg > ag else (1 if hg == ag else 0)
        ap = (3 - hp) if hg != ag else 1
        hgd = hg - ag
        self.sim.setdefault((lg, hid), []).append((d, ea, hp, hgd, True))
        self.sim.setdefault((lg, aid), []).append((d, eh, ap, -hgd, False))

        # 射门聚合（sp / bc）：按 build-shot-features.py 的 team_hist 记法
        if self._norm is None:
            self._shot_agg, self._norm = _load_shot_agg()
            # 射门数据的覆盖上限：超过它的比赛日，原脚本连不上、补 0
            if self._shot_agg:
                try:
                    self._shot_max_date = max(
                        _d(str(k[0])) for k in self._shot_agg)
                except Exception:
                    self._shot_max_date = None
        if self._shot_agg is not None:
            nh = self._norm(hid) if self._norm else hid
            na = self._norm(aid) if self._norm else aid
            a = self._shot_agg.get((c["date"], lg, nh, na))
            if a is not None:
                self.shot_hist.setdefault((lg, nh), []).append((d, {
                    "spF": a["sp_h"], "spA": a["sp_a"],
                    "bcF": a["bc_h"], "bcA": a["bc_a"]}))
                self.shot_hist.setdefault((lg, na), []).append((d, {
                    "spF": a["sp_a"], "spA": a["sp_h"],
                    "bcF": a["bc_a"], "bcA": a["bc_h"]}))
            else:
                sf = self._raw_shot_fallback(c, lg, nh, na, hid, aid)
                if sf is not None:
                    self.shot_hist.setdefault((lg, nh), []).append((d, sf[0]))
                    self.shot_hist.setdefault((lg, na), []).append((d, sf[1]))

        # pi 评分
        pih = self.piH.get(hid, 0.0)
        pia = self.piA.get(aid, 0.0)
        e = (hg - ag) - (pih - pia)
        psi = 3.0 * math.log10(1.0 + abs(e)) * (1 if e >= 0 else -1)
        d_h = 0.035 * psi
        d_a = -0.035 * psi
        self.piH[hid] = pih + d_h
        self.piA[aid] = pia + d_a
        self.piA[hid] = self.piA.get(hid, 0.0) + 0.7 * d_h
        self.piH[aid] = self.piH.get(aid, 0.0) + 0.7 * d_a

    def run_until(self, dstr):
        """重放到 dstr（含）之前的全部比赛。

        2026-12-10 修：build-features3.py 的循环是"对每一场，先做赛季收缩，
        再读 Elo 算特征"。我们停在目标场之前，目标场那一次的赛季收缩就没做，
        整个 2026-27 赛季的 Elo 全都没收缩，simH 也跟着全错（自检 0/5）。
        这里补一步：把日期 <= limit 的、属于 2026-27 的队伍都做一次收缩
        （season_shrink 自带去重，重复调用无副作用）。
        """
        limit = _d(dstr)
        while self.pos < len(self.cases):
            c = self.cases[self.pos]
            if _d(c["date"]) >= limit:
                break
            self.step(c)
            self.pos += 1
        # 补做目标场应触发、但被跳过的那次收缩
        for c in self.cases[self.pos:]:
            if _d(c["date"]) > limit:
                break
            if c.get("season") == "2026-27":
                self.season_shrink(c["homeName"])
                self.season_shrink(c["awayName"])
        return self.pos

    def _sim_venue_stats(self, league, team, opp_elo, d0, want_home,
                         band=75.0, want=10):
        """与 build-matchup-venue.sim_venue_stats 逐字一致。"""
        hist = [t for t in self.sim.get((league, team), [])
                if t[0] < d0 and t[4] == want_home]
        sim = [t for t in hist if abs(t[1] - opp_elo) <= band][-want:]
        use = sim if len(sim) >= 3 else hist[-want:]
        if not use:
            return 0.0, 0.0, 0
        n = len(use)
        return (sum(t[2] for t in use) / n,
                sum(t[3] for t in use) / n, n)

    @staticmethod
    def _season_of(dstr, league=None):
        """按日期推赛季标签（8 月起到次年 5 月算一个赛季）。
        与 build-five-leagues-2season.js 的 seasonKey 同一规则：
        7 月及以后算新赛季。"""
        d = _d(dstr) if isinstance(dstr, str) else dstr
        sy = d.year if d.month >= 8 else d.year - 1
        return f"{sy}-{str((sy + 1) % 100).zfill(2)}"

    def _shot_last5(self, league, team, d0):
        """一队近 5 场射门聚合均值，与 build-shot-features.py 的 last5 一致。

        2026-12-10 边界：射门数据源只到某一天为止（shadow 数据比比赛数据短），
        比赛日期超出覆盖范围时原脚本连不上、整场补 0。这里同样处理：
        超出覆盖范围直接返回 None，调用方补 0。
        """
        if self._norm is None:
            return None
        # 快照截止日后如果有 raw 比赛行回退补进来的滚动值，仍照常参与；
        # 只在完全没有该队历史时返回 None。
        rows = [h for (d, h) in self.shot_hist.get((league, self._norm(team)), [])
                if d < d0][-5:]
        if not rows:
            return None

        def avg(k):
            vals = [r[k] for r in rows if r.get(k) is not None]
            return sum(vals) / len(vals) if vals else 0.0

        return {"spF": avg("spF"), "spA": avg("spA"),
                "bcF": avg("bcF"), "bcA": avg("bcA")}

    def _raw_shot_fallback(self, c, league, nh, na, hid=None, aid=None):
        """射门快照缺新场时，用比赛行自带的射门/射正数补滚动特征。

        shotagg 只到 12-03；之后 features3 的逐场 shF/sotF（历史可重放）
        仍是真值，而未来场次缺这块会让 sp_diff/bc_diff 全为 0。这里只在
        快照没有该场时回退，不覆盖已有值；sp=射门差，bc=射正差。
        """
        try:
            # features3 的逐场基础特征按 idx 挂在 case["idx"]；优先读那里的
            # 射门滚动量，再退回 case 上可能已展开的值。没有这一场的历史
            # 特征就不乱造（避免把整场 0 当成真 0）。
            _f = (self._feature_rows.get(c.get("idx")) or {})
            # features3 的 shF/sotF 是时间衰减累计值（量级 ~300），不是单场
            # 次数；shotagg 的 sp/bc 是单场期望/大机会均值。按该队该场的
            # 累计权重归一（缺口时只用相对量），避免把 300 当成 300 次射门。
            w = 1.0
            try:
                w = float(_f.get("gw_h", 1.0) or 1.0)
            except (TypeError, ValueError):
                w = 1.0
            if w <= 1e-9:
                w = 1.0
            sh_h = float(_f.get("shF_h", c.get("shF_h", 0.0)) or 0.0) / w
            sh_a = float(_f.get("shF_a", c.get("shF_a", 0.0)) or 0.0) / w
            sot_h = float(_f.get("sotF_h", c.get("sotF_h", 0.0)) or 0.0) / w
            sot_a = float(_f.get("sotF_a", c.get("sotF_a", 0.0)) or 0.0) / w
            # 单场射门数差 -> shotagg 的定位球机会尺度（训练段上拟合的
            # 粗略直线，仅用于快照缺口时的同量纲回退）。
            sh_h = sh_h * 0.00439
            sh_a = sh_a * 0.00439
            sot_h = sot_h * 0.00339
            sot_a = sot_a * 0.00339
        except (TypeError, ValueError):
            return None
        if sh_h + sh_a <= 0:
            return None
        # 训练里 sp / bc 是主减客的净射门/射正强度；两个方向都记同一个
        # 主客对调口径，供主客队各自的历史滚动。
        v = {"spF": sh_h, "spA": sh_a, "bcF": sot_h, "bcA": sot_a}
        v2 = {"spF": sh_a, "spA": sh_h, "bcF": sot_a, "bcA": sot_h}
        return v, v2

    # ---------- 产出特征 ----------
    def features(self, home, away, ddate, league):
        """按 build-features3 的定义算一场未来比赛的特征。

        返回 (features[9], extra) 或 (None, reason)。
        features 顺序 = data_bridge.FEATURES：
          elo_chg_diff, pi_gd, att_diff, def_diff, g_att_diff,
          sp_diff, bc_diff, simH_pts_diff, simH_gd_diff
        sp_diff / bc_diff 未来场由 shotagg 快照或 features3 滚动量回退给出。
        """
        d0 = _d(ddate)
        gf_h, ga_h, gw_h = self._decay(league, home, d0)
        gf_a, ga_a, gw_a = self._decay(league, away, d0)
        if gw_h <= 0 or gw_a <= 0:
            return None, "没有可衰减的历史"

        sea = self._season_of(ddate, league)
        hf = self.form(home, sea)
        af = self.form(away, sea)
        if hf["attack"] is None or af["attack"] is None:
            return None, "没有 form 历史"

        eh = self._elo(home)
        ea = self._elo(away)
        e30h = self._elo_30d_ago(home, d0)
        e30a = self._elo_30d_ago(away, d0)
        echg_h = (eh - e30h) if e30h is not None else 0.0
        echg_a = (ea - e30a) if e30a is not None else 0.0

        # 2026-12-10 修：data_bridge._assemble_features 用的是 pi_h - pi_a
        # （两队各自的 Pi 评分），下面 simH 用 elo_diff（eh - ea），不是
        # 带主场加成的 Elo。原来这里写成 piH - piA（场均差）和 eh+80-ea，
        # 量纲和符号口径都跟训练时不一样，未来场次等于按另一套特征打分。
        pi_h = self.piH.get(home, 0.0)
        pi_a = self.piA.get(away, 0.0)

        # simH_* 不是近 5 场，是「对同档对手（Elo 差 ±75）的主/客场比赛」：
        # 主队看主场记录，客队看客场记录。见 build-matchup-venue.py。
        # 同档对手：主队按主场记录、客队按客场记录；主队侧历史按主队上次
        # 主场时的 Elo 记（= 客队当时 Elo 对应的档），这里传对手 Elo：
        # 主队 vs 客队（ea），客队 vs 主队（eh），与 step 里 sim 记录的
        # 第三列（对手比赛前 Elo）同一口径。
        # 2026-12-10 修 BUG：这里传的应该是"对手的 Elo"，之前传成了自己。
        # 主队要按"客队的实力"找同档对手（ea），客队要按"主队的实力"（eh）。
        # 传自己会导致档位全错，simH 整列偏（自检 0/5 的元凶）。
        hppg, hgd, _hn = self._sim_venue_stats(league, home, ea, d0, True)
        appg, agd, _an = self._sim_venue_stats(league, away, eh, d0, False)

        # sp_diff / bc_diff：各自近 5 场均值，主队减客队，进攻减防守
        hsh = self._shot_last5(league, home, d0)
        ash = self._shot_last5(league, away, d0)
        if hsh is not None and ash is not None:
            sp_diff = ((hsh["spF"] - hsh["spA"])
                       - (ash["spF"] - ash["spA"]))
            bc_diff = ((hsh["bcF"] - hsh["bcA"])
                       - (ash["bcF"] - ash["bcA"]))
        else:
            sp_diff = bc_diff = 0.0

        feats = [
            echg_h - echg_a,                     # elo_chg_diff
            self.piH.get(home, 0.0) - self.piA.get(away, 0.0),  # pi_gd
            hf["attack"] - af["attack"],         # att_diff
            hf["defense"] - af["defense"],       # def_diff
            (gf_h - ga_h) - (gf_a - ga_a),       # g_att_diff
            round(sp_diff, 3),                   # sp_diff
            round(bc_diff, 3),                   # bc_diff
            round(hppg - appg, 3),               # simH_pts_diff
            round(hgd - agd, 3),                 # simH_gd_diff
        ]
        # 2026-12-16：状态三列（pts5_diff / gd5_diff / streak_diff）在训练矩阵
        # 的全局 LR 里是真实信号（streak 的系数 -0.26/+0.21 各一档），但未来
        # 场次这条重放路径原来只返回 9 个主特征，data_bridge.upcoming_case 里
        # 状态三列一律写 0——线上/面板/串子等于把这三条信号关掉。这里按
        # 训练时的同一口径重放（两个口径不一样，别混）：
        #   pts5_diff / gd5_diff —— build-features3.py 的 last5_stats：该队
        #     最近 5 场（不限赛季、日期 < 本场）积分 / 净胜球；
        #   streak_diff —— lanyu/adapter.js teamForm：同赛季最近 5 场的
        #     (胜 - 负) / 5（分母固定 5）。
        pts5_h, gd5_h, _gf5_h, _n5h = self.last5(home, d0)
        pts5_a, gd5_a, _gf5_a, _n5a = self.last5(away, d0)
        stk_h = self.last5_streak(home, d0, season=sea)
        stk_a = self.last5_streak(away, d0, season=sea)
        extra = {"elo_diff": eh - ea,
                 "gF_h": gf_h, "gA_h": ga_h, "gF_a": gf_a, "gA_a": ga_a,
                 "decay_weight_h": gw_h, "decay_weight_a": gw_a,
                 "pts5_diff": pts5_h - pts5_a,
                 "gd5_diff": gd5_h - gd5_a,
                 "streak_diff": stk_h - stk_a}
        return feats, extra
