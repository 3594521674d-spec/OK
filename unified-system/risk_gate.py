"""足球版统一系统 · 风控 (risk_gate.py)

架构对应：ai-hedge-fund 的 apply_limits（硬风控，纯函数）。
足球版硬规则（2026-12-07 郝爷令删 C、删 gap 后）：
    1. 单场最多下 1 注（同一场已下过就拦）
    2. 一天最多 10 场（当天已下满 10 场就拦）
    3. 资金不足 1 注就拦
被拦的单不重新分配，留着（不挪到别的场上）。

删掉的：原来第 3 条 gap 小的跳过（头两名概率差 < gap 阈值）和
第 4 条 C 池外的跳过（原数平局概率 rawD >= C 阈值），2026-12-07
郝爷令全删。风控不再看 gap、rawD、C。

apply_limits(pick, match, bankroll, stakes) -> (allowed: bool, reason: str)

入参约定：
    pick：dict，至少含
        side   下哪边：'H'/'D'/'A'，或 0/1/2，或 'home'/'draw'/'away'，
               或 '主胜'/'平局'/'客胜'；也可用 'pick' 键代替 'side'
    match：case dict，至少含 date；标识一场用 match_id，没有就用
        "date|联赛|主队|客队" 拼。
    bankroll：当前资金（数字，或带 .bankroll 属性的对象）；< 1 注就拦。
    stakes：已下的注，list[dict]，每项含 match_id（或 match dict）和 date。

只用 Python 标准库。
"""

MAX_PER_DAY = 10
UNIT = 1.0  # 1 注 = 1 个资金单位

_SIDE_MAP = {
    "H": "H", "D": "D", "A": "A",
    0: "H", 1: "D", 2: "A",
    "home": "H", "draw": "D", "away": "A",
    "主胜": "H", "平局": "D", "客胜": "A",
    "主": "H", "平": "D", "客": "A",
}


def _match_id(match):
    if not isinstance(match, dict):
        return str(match)
    if match.get("match_id"):
        return str(match["match_id"])
    return "|".join(str(match.get(k, "")) for k in
                    ("date", "league", "homeName", "awayName"))


def _stake_match_id(stake):
    if not isinstance(stake, dict):
        return None
    if stake.get("match_id"):
        return str(stake["match_id"])
    if isinstance(stake.get("match"), dict):
        return _match_id(stake["match"])
    return None


def _stake_date(stake):
    if not isinstance(stake, dict):
        return None
    if stake.get("date"):
        return stake["date"]
    if isinstance(stake.get("match"), dict):
        return stake["match"].get("date")
    return None


def _bankroll_value(bankroll):
    if hasattr(bankroll, "bankroll"):
        return float(bankroll.bankroll)
    return float(bankroll)


def apply_limits(pick, match, bankroll, stakes, max_per_day=MAX_PER_DAY):
    """足球版硬风控。返回 (allowed, reason)，reason 是中文一句话。"""
    # -- pick 格式 --
    if isinstance(pick, dict):
        side = _SIDE_MAP.get(pick.get("side", pick.get("pick")))
    elif isinstance(pick, str) or isinstance(pick, int):
        side = _SIDE_MAP.get(pick)
    else:
        return False, "pick 格式不对，下哪边都说不清"
    if side is None:
        return False, "pick 下哪边说不清（side 必须是 H/D/A）"

    # -- 资金：不足 1 注 --
    try:
        funds = _bankroll_value(bankroll)
    except (TypeError, ValueError):
        return False, "bankroll 不是数字"
    if funds < UNIT:
        return False, "资金不足 1 注"

    # -- 单场最多 1 注 --
    mid = _match_id(match)
    stakes = stakes or []
    for s in stakes:
        if _stake_match_id(s) == mid:
            return False, "单场已下过 1 注"

    # -- 一天最多 10 场 --
    day = match.get("date") if isinstance(match, dict) else None
    if day is not None:
        today = sum(1 for s in stakes if _stake_date(s) == day)
        if today >= max_per_day:
            return False, f"一天已下满 {max_per_day} 场"

    return True, "通过"


if __name__ == "__main__":
    match = {"date": "2026-12-07", "league": "英超",
             "homeName": "Arsenal", "awayName": "Chelsea"}
    good = {"side": "H"}
    print("正常单：", apply_limits(good, match, 100, []))
    print("同一场下过：", apply_limits(
        good, match, 100, [{"match_id": _match_id(match), "date": "2026-12-07"}]))
    print("一天满 10 场：", apply_limits(
        good, match, 100,
        [{"match_id": f"m{i}", "date": "2026-12-07"} for i in range(10)]))
    print("资金不足：", apply_limits(good, match, 0.5, []))
