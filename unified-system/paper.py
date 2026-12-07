"""足球版统一系统 · 模拟盘 (paper.py)

执行层是足球模拟盘，不真下单。

PaperBankroll：固定 1 注下。
    bet(match, pick, odds=None)：
        - 1 注 = 1 个资金单位，先扣 1 注；
        - 对了按赔率回钱（bankroll += odds，即净赚 odds-1）；
        - 错了这 1 注就没了。
        - 赔率优先用传入的 odds；没传就用 match['odds'] 里对应那边的
          （{"home":..,"draw":..,"away":..}）；都没有就按 1.9。
        - 返回 True（对了）/ False（错了，或资金不足 1 注没下成）。
        - match 缺 actual（还没比完）时抛 ValueError，不记账。
    summary() 返回 {bankroll, bets, wins, profit}，
        profit = bankroll - 初始资金。

pick 的写法：'H'/'D'/'A'，或 0/1/2，或 'home'/'draw'/'away'，
或 '主胜'/'平局'/'客胜'，或含 'side'/'pick' 键的 dict。

只用 Python 标准库。
"""

DEFAULT_ODDS = 1.9
UNIT = 1.0  # 1 注 = 1 个资金单位

_SIDE_MAP = {
    "H": "H", "D": "D", "A": "A",
    0: "H", 1: "D", 2: "A",
    "home": "H", "draw": "D", "away": "A",
    "主胜": "H", "平局": "D", "客胜": "A",
    "主": "H", "平": "D", "客": "A",
}
_ODDS_KEYS = {"H": ("home", "H"), "D": ("draw", "D"), "A": ("away", "A")}


class PaperBankroll:
    """足球模拟盘资金账本：固定 1 注，不真下单。"""

    def __init__(self, bankroll=100):
        self.initial = float(bankroll)
        self.bankroll = float(bankroll)
        self.bets = 0
        self.wins = 0
        self.history = []  # 每注记录：场次、下哪边、赔率、对错、结余

    @staticmethod
    def _resolve_side(pick):
        if isinstance(pick, dict):
            return _SIDE_MAP.get(pick.get("side", pick.get("pick")))
        return _SIDE_MAP.get(pick)

    @staticmethod
    def _resolve_odds(match, side, odds):
        """赔率：传入的 odds 优先；再看 match['odds']；最后默认 1.9。"""
        src = odds if odds is not None else (
            match.get("odds") if isinstance(match, dict) else None)
        if isinstance(src, (int, float)):
            return float(src)
        if isinstance(src, dict):
            for key in _ODDS_KEYS[side]:
                if src.get(key) is not None:
                    return float(src[key])
        return DEFAULT_ODDS

    def bet(self, match, pick, odds=None):
        """下一注。返回 True=对了，False=错了或资金不足没下成。"""
        if self.bankroll < UNIT:
            return False
        side = self._resolve_side(pick)
        if side is None:
            raise ValueError("pick 下哪边说不清（side 必须是 H/D/A）")
        actual = match.get("actual") if isinstance(match, dict) else None
        if actual not in ("H", "D", "A"):
            raise ValueError("match 缺 actual（还没比完），无法结算")
        o = self._resolve_odds(match, side, odds)
        self.bankroll -= UNIT
        self.bets += 1
        win = (side == actual)
        if win:
            self.bankroll += o
            self.wins += 1
        self.history.append({
            "match": "|".join(str(match.get(k, "")) for k in
                              ("date", "homeName", "awayName")),
            "pick": side, "odds": o, "win": win,
            "bankroll": round(self.bankroll, 2),
        })
        return win

    def summary(self):
        """返回 {bankroll, bets, wins, profit}。"""
        return {
            "bankroll": round(self.bankroll, 2),
            "bets": self.bets,
            "wins": self.wins,
            "profit": round(self.bankroll - self.initial, 2),
        }


if __name__ == "__main__":
    pb = PaperBankroll(bankroll=100)
    m1 = {"date": "2026-12-06", "homeName": "Arsenal", "awayName": "Chelsea",
          "actual": "H", "odds": {"home": 1.8, "draw": 3.6, "away": 4.5}}
    m2 = {"date": "2026-12-06", "homeName": "Real Madrid", "awayName": "Barcelona",
          "actual": "A", "odds": {"home": 2.1, "draw": 3.4, "away": 3.2}}
    print("第 1 注（猜主胜、对了，赔率 1.8）：", pb.bet(m1, "H"))
    print("第 2 注（猜主胜、错了）：", pb.bet(m2, "H"))
    print("第 3 注（没传 odds、猜客胜对了，按默认 1.9）：",
          pb.bet({**m2, "odds": None}, "A"))
    print("summary：", pb.summary())
    print("资金不足时：", PaperBankroll(bankroll=0.5).bet(m1, "H"))
