"""足球版统一系统 · 预测层（第 3 层）

对应开源组合：TradingAgents 问答 + FinRL 强化学习
+ ai-hedge-fund 观点投票（Signal + blend_signals）。

三个预测源，统一成 Signal（value -1 到 +1，reason 一句话，
confidence 0-1），再按 confidence 加权合成一个 Signal：

- LRPredictor：包蓝鱼模型（同目录 lanyu_wrap.py，另一个助手在写；
  导入不到时预测返回 None，不崩）。
- RLPredictor：numpy 手写逻辑回归 / 线性策略，在训练集上训，
  把 10 个特征映射到 H/D/A 三个数，输出 Signal。
  （FinRL 那套要 torch，这里先用线性策略占位：状态是特征，
  动作是 H/D/A 三个方向，策略就是 softmax 后的概率。）
- LLMPredictor：调网关问大模型这场谁赢面大，解析成 Signal；
  超时 30 秒、失败返回 None，不崩。
- blend_signals：ai-hedge-fund 的 blend 思路，按 confidence 加权。

只用 Python 标准库 + numpy + requests。
"""

import json
import os
import re

import numpy as np
import requests

try:
    from research_loop import (
        BASELINE_FEATURES, fit_softmax_lr, predict_probs, load_cases,
        split_cases, IDX,
    )
except Exception:  # 同目录 import 不到时（比如被别处直接拷走），用本地兜底
    BASELINE_FEATURES = [
        "elo_chg_diff", "pi_gd", "att_diff", "def_diff",
        "g_att_diff", "sp_diff", "bc_diff",
        "simH_pts_diff", "simH_gd_diff",
    ]  # 兜底：2026-12-07 删 elo_diff_c 后 9 个，跟 data_bridge 一致
    IDX = {"H": 0, "D": 1, "A": 2}

    def load_cases():  # pragma: no cover - 兜底
        from research_loop import load_cases as _lc
        return _lc()

    def split_cases(cases):  # pragma: no cover - 兜底
        from research_loop import split_cases as _sc
        return _sc(cases)

    def fit_softmax_lr(cases, cols, **kw):  # pragma: no cover - 兜底
        from research_loop import fit_softmax_lr as _fit
        return _fit(cases, cols, **kw)

    def predict_probs(model, cases):  # pragma: no cover - 兜底
        from research_loop import predict_probs as _pp
        return _pp(model, cases)


def _current_features():
    """当前数据的特征名（data_bridge 的 9 个，elo_diff_c 已删）。

    research_loop 的 BASELINE_FEATURES 还是 10 个名（含已删的 elo_diff_c），
    直接用它会在 _design 里按错位下标取值甚至越界（2026-12-08 实测：
    list index out of range，演示层连着 5 轮跑失败）。
    """
    try:
        from data_bridge import FEATURES
        return list(FEATURES)
    except Exception:
        return None


def _dict_features(case):
    """把 list 型 features 按当前 9 特征顺序转成 dict；dict 的原样返回。

    转成 dict 后 _design 走名字取数（f.get(k, 0.0)），不再依赖下标，
    跟 research_loop 的 10 名旧表错位的问题就没了。
    """
    f = case.get("features")
    if isinstance(f, dict):
        return case
    names = _current_features()
    if names is None:
        return case
    c = dict(case)
    c["features"] = dict(zip(names, [float(v) for v in f]))
    return c


# 蓝鱼模型包装：另一个助手在写，可能还没写完；导入不到就用占位。
try:
    import lanyu_wrap
except Exception:
    lanyu_wrap = None

GATEWAY_URL = "https://free-ll-gateway-ilghvenboz.cn-hangzhou.fcapp.run/v1/chat/completions"
GATEWAY_MODEL = "buddy/deepseek-v4.1-flash"
GATEWAY_KEY = "muse-any-key"  # 网关侧会注入真 key，这栏随便填一个字串就行
LLM_TIMEOUT = 30

LABELS = ("主胜", "平局", "客胜")


# ---------------------------------------------------------------- Signal
class Signal:
    """ai-hedge-fund 的观点接口：一个预测源对一场比赛的观点。

    value：-1 到 +1，主胜为正、客胜为负、平局为 0 附近。
    reason：一句话。confidence：0-1。
    source：是哪个预测源出的（lr / rl / llm / blend）。
    """

    def __init__(self, value, reason, confidence, source=""):
        self.value = max(-1.0, min(1.0, float(value)))
        self.reason = str(reason)
        self.confidence = max(0.0, min(1.0, float(confidence)))
        self.source = source

    def __repr__(self):
        return (f"Signal(value={self.value:+.2f}, "
                f"confidence={self.confidence:.2f}, "
                f"source={self.source!r}, reason={self.reason!r})")

    def to_dict(self):
        return {"value": self.value, "reason": self.reason,
                "confidence": self.confidence, "source": self.source}


def probs_to_signal(probs, source, reason_prefix=""):
    """[P(主胜), P(平局), P(客胜)] -> Signal：主胜为正、客胜为负。"""
    p = np.asarray(probs, dtype=float)
    p = p / p.sum()
    value = float(p[0] - p[2])
    pick = int(np.argmax(p))
    conf = float(p[pick])
    reason = (f"{reason_prefix}主胜 {p[0]:.0%} / 平局 {p[1]:.0%} / "
              f"客胜 {p[2]:.0%}，看{LABELS[pick]}".strip())
    return Signal(value, reason, conf, source=source)


# ------------------------------------------------------------ 蓝鱼 LR 预测
def _normalize_probs(out):
    """把 lanyu_wrap 各种可能返回的格式统一成 [pH, pD, pA]，不行返回 None。"""
    if out is None:
        return None
    if isinstance(out, dict):
        keys = [("home", "draw", "away"), ("H", "D", "A"),
                ("主胜", "平局", "客胜"), ("h", "d", "a")]
        for ks in keys:
            if all(k in out for k in ks):
                try:
                    p = [float(out[k]) for k in ks]
                except (TypeError, ValueError):
                    continue
                s = sum(p)
                return [v / s for v in p] if s > 0 else None
        if "probs" in out:
            return _normalize_probs(out["probs"])
        if "label" in out or "pick" in out:
            lab = str(out.get("label") or out.get("pick")).upper()
            if lab in IDX:
                p = [0.2, 0.2, 0.2]
                p[IDX[lab]] = 0.6
                return p
        return None
    if isinstance(out, (list, tuple)) and len(out) == 3:
        try:
            p = [float(v) for v in out]
        except (TypeError, ValueError):
            return None
        s = sum(p)
        return [v / s for v in p] if s > 0 else None
    if isinstance(out, str) and out.upper() in IDX:
        p = [0.2, 0.2, 0.2]
        p[IDX[out.upper()]] = 0.6
        return p
    return None


def _call_lanyu(case):
    """调 lanyu_wrap，返回 [P(主胜), P(平局), P(客胜)]，拿不到返回 None。

    首选 lanyu_wrap 的正式入口：load_model() + score_features()，
    用的是下限托底后的 shaped 数（调完的数就是模型的数）；
    再按常见入口名挨个试（predict_proba / predict / get_probs），
    兼容以后换写法的 lanyu_wrap。
    """
    if lanyu_wrap is None:
        return None
    # 正式入口：load_model + score_features（模型文件里的按联赛 LR）
    try:
        load_model = getattr(lanyu_wrap, "load_model", None)
        score_features = getattr(lanyu_wrap, "score_features", None)
        if callable(load_model) and callable(score_features):
            global _LANYU_MODEL
            if _LANYU_MODEL is None:
                _LANYU_MODEL = load_model()
            feats = case.get("features") or {}
            h2h = case.get("h2h_gd")
            if h2h is None and isinstance(feats, dict):
                h2h = feats.get("h2h_gd")
            fin5 = case.get("fin5_diff")
            if fin5 is None and isinstance(feats, dict):
                fin5 = feats.get("fin5_diff")
            out = score_features(_LANYU_MODEL, case.get("league"), feats,
                                 h2h_gd=h2h, fin5_diff=fin5)
            if isinstance(out, dict) and "shaped" in out:
                return _normalize_probs(out["shaped"])
            return _normalize_probs(out)
    except Exception:
        pass
    for attr in ("predict_proba", "predict", "get_probs", "predict_match"):
        fn = getattr(lanyu_wrap, attr, None)
        if callable(fn):
            try:
                return _normalize_probs(fn(case))
            except Exception:
                continue
    cls = getattr(lanyu_wrap, "LanyuPredictor", None) or getattr(
        lanyu_wrap, "LanyuModel", None)
    if cls is not None:
        try:
            obj = cls()
            for attr in ("predict_proba", "predict"):
                fn = getattr(obj, attr, None)
                if callable(fn):
                    try:
                        return _normalize_probs(fn(case))
                    except Exception:
                        continue
        except Exception:
            pass
    return None


_LANYU_MODEL = None


class LRPredictor:
    """包蓝鱼模型：lanyu_wrap 没写完 / 调不到时 predict 返回 None，不崩。"""

    def __init__(self):
        self.available = lanyu_wrap is not None

    def predict(self, case):
        probs = _call_lanyu(case)
        if probs is None:
            return None
        return probs_to_signal(probs, source="lr", reason_prefix="蓝鱼：")

    def predict_proba(self, case):
        """直接返回 [P(主胜), P(平局), P(客胜)]，拿不到返回 None。"""
        return _call_lanyu(case)


# ------------------------------------------------------- 强化学习（线性策略）
class RLPredictor:
    """FinRL 思路的轻量版：线性策略，状态是 9 个特征，动作是 H/D/A。

    训练 = 在训练集上拟合 softmax 逻辑回归（numpy 手写）；
    预测 = 策略输出的三个动作概率转 Signal。不依赖 torch。
    """

    def __init__(self, train_cases=None, features=None):
        self.features = list(features or _current_features()
                             or BASELINE_FEATURES)
        self.model = None
        if train_cases:
            self.fit(train_cases)

    def fit(self, train_cases):
        self.model = fit_softmax_lr(
            [_dict_features(c) for c in train_cases], self.features)
        return self

    def predict(self, case):
        if self.model is None:
            return None
        try:
            probs = predict_probs(self.model, [_dict_features(case)])[0]
        except Exception:
            return None
        return probs_to_signal(probs, source="rl",
                               reason_prefix="线性策略：")

    def predict_proba(self, case):
        if self.model is None:
            return None
        try:
            return [float(v) for v in
                    predict_probs(self.model, [_dict_features(case)])[0]]
        except Exception:
            return None

    def test_correct(self, test_cases):
        """在测试集上猜对几场（自检用）。"""
        if self.model is None or not test_cases:
            return 0
        probs = predict_probs(
            self.model, [_dict_features(c) for c in test_cases])
        y = np.array([IDX[c["actual"]] for c in test_cases])
        return int((np.argmax(probs, axis=1) == y).sum())


# ------------------------------------------------------------ LLM 问答预测
class LLMPredictor:
    """TradingAgents 问答思路：问网关大模型这场谁赢面大，解析成 Signal。

    超时 30 秒；网关不通 / 返回解析不了 / 任何异常都返回 None，不崩。
    """

    def __init__(self, url=GATEWAY_URL, model=GATEWAY_MODEL,
                 api_key=GATEWAY_KEY, timeout=LLM_TIMEOUT):
        self.url = url
        self.model = model
        self.api_key = api_key
        self.timeout = timeout

    def _prompt(self, case):
        odds = case.get("odds") or {}
        odds_txt = ("无赔率数据" if not odds else
                    f"主胜 {odds.get('home')} / 平局 {odds.get('draw')} "
                    f"/ 客胜 {odds.get('away')}")
        hs = (case.get("home") or {}).get("form") or {}
        as_ = (case.get("away") or {}).get("form") or {}
        # 2026-12-08 郝爷令：不用提前说“你是足球比赛分析师”那句——
        # 模型和助理自主沟通，不用预设角色开场白。这句已拿掉。
        return (
            f"{case.get('league', '')}联赛，"
            f"{case.get('date', '')}，{case.get('homeName', '')}（主队）"
            f"对 {case.get('awayName', '')}（客队）。"
            f"主队近况连胜势头 {hs.get('streak', 0)}，"
            f"客队近况连胜势头 {as_.get('streak', 0)}。"
            f"赔率：{odds_txt}。"
            f"只根据赛前信息判断谁赢面大。"
            f"必须按下面格式只回三行，不要多写：\n"
            f"结论：主胜/平局/客胜（三选一）\n"
            f"信心：0-100 的整数\n"
            f"理由：一句话，不超过 30 字"
        )

    @staticmethod
    def _parse(text):
        """解析 LLM 回答：结论 + 信心 -> Signal，解析不了返回 None。"""
        if not text:
            return None
        m = re.search(r"结论[：:]\s*(主胜|客胜|平局|主队胜|客队胜|打平)", text)
        if not m:
            # 兜底：全文找关键词
            for kw, lab in (("主胜", "主胜"), ("客胜", "客胜"),
                            ("平局", "平局"), ("打平", "平局")):
                if kw in text:
                    m = True
                    lab = lab
                    break
            else:
                return None
            label = lab
        else:
            label = m.group(1)
            if label in ("主队胜",):
                label = "主胜"
            elif label in ("客队胜",):
                label = "客胜"
        cm = re.search(r"信心[：:]\s*(\d+)", text)
        conf = int(cm.group(1)) / 100.0 if cm else 0.5
        conf = max(0.05, min(0.95, conf))
        rm = re.search(r"理由[：:]\s*(.+)", text)
        reason = rm.group(1).strip()[:60] if rm else f"大模型看{label}"
        if label == "主胜":
            return Signal(conf, f"大模型：{reason}", conf, source="llm")
        if label == "客胜":
            return Signal(-conf, f"大模型：{reason}", conf, source="llm")
        return Signal(0.0, f"大模型：{reason}", conf, source="llm")

    def predict(self, case):
        try:
            resp = requests.post(
                self.url,
                headers={"Authorization": f"Bearer {self.api_key}",
                         "Content-Type": "application/json"},
                json={"model": self.model,
                      "messages": [{"role": "user",
                                    "content": self._prompt(case)}],
                      "temperature": 0.2, "max_tokens": 200},
                timeout=self.timeout,
            )
            if resp.status_code != 200:
                return None
            data = resp.json()
            text = (data["choices"][0]["message"]["content"] or "").strip()
            return self._parse(text)
        except Exception:
            return None


# ---------------------------------------------------------------- 投票合成
def blend_signals(signals):
    """ai-hedge-fund 的 blend 思路：多个 Signal 按 confidence 加权合成一个。

    None（弃权 / 失败的预测源）直接排除；一个都没剩返回 None。
    合成后的 value 是加权平均，confidence 是加权平均信心。
    """
    valid = [s for s in signals if s is not None]
    if not valid:
        return None
    weights = np.array([max(s.confidence, 0.05) for s in valid], dtype=float)
    weights = weights / weights.sum()
    value = float(sum(w * s.value for w, s in zip(weights, valid)))
    conf = float(sum(w * s.confidence for w, s in zip(weights, valid)))
    names = "+".join(s.source or "?" for s in valid)
    return Signal(value,
                  f"综合 {len(valid)} 个信号（{names}）按信心加权，看"
                  f"{'主胜' if value > 0.15 else '客胜' if value < -0.15 else '平局/难分'}",
                  conf, source="blend")


def predict_match(case, train_cases=None, use_llm=True):
    """一场比赛跑全三个预测源，返回 (合成 Signal, [各源 Signal])。

    train_cases 给了就现训 RL；没给就只跑 LR + LLM。
    """
    lr = LRPredictor().predict(case)
    rl = RLPredictor(train_cases).predict(case) if train_cases else None
    llm = LLMPredictor().predict(case) if use_llm else None
    signals = [s for s in (lr, rl, llm) if s is not None]
    return blend_signals(signals), signals


if __name__ == "__main__":
    cases = load_cases()
    train_cases, test_cases = split_cases(cases)
    print(f"比赛 {len(cases)} 场（训练 {len(train_cases)} / 测试 {len(test_cases)}）")
    rl = RLPredictor(train_cases)
    print(f"RL 线性策略：测试集猜对 {rl.test_correct(test_cases)}/{len(test_cases)} 场")
    lr = LRPredictor()
    print(f"LR（蓝鱼包装）：{'可用' if lr.available else 'lanyu_wrap 还没写好，返回 None（占位）'}")
    llm = LLMPredictor()
    demo = test_cases[:3]
    for c in demo:
        sigs = [lr.predict(c), rl.predict(c)]
        llm_sig = llm.predict(c)
        sigs.append(llm_sig)
        blended = blend_signals(sigs)
        print(f"\n{c['date']} {c['league']} {c['homeName']} vs {c['awayName']}"
              f" 实际 {c['actual']}")
        for s in sigs:
            print(f"  {s.source if s else 'llm'}: "
                  f"{s if s is not None else 'None（失败/跳过）'}")
        print(f"  合成: {blended}")
