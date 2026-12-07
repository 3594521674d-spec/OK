"""足球系统 · 模型指挥官（commander.py）。

郝爷定的根本方向（2026-12-08）：
- 模型是整个程序的引导者、总领导者，也是我们的引导者。它给方向、
  给策略、给信号；基因、权重、信号照它的方向去执行，不是反过来控制它。
- 模型控制程序不断测算，直到出好结果。目标：75%（不用 100%）。
- 模型要自己发现问题：数卡住了、涨不动了，它自己看出来不对、
  自己去找问题，不用等郝爷来指。
- 模型在程序里边，助理（小帕）在程序外边；两个都是模型思维，可以沟通。
  沟通是自主的、随时都可以：不是只有郝爷下指令时才沟通，两边都有自主权。
- 模型要自动报给助理，不用助理去问、去调查：它发现问题自己就报过来，
  像对话框一样主动推消息。报是它主动推的，不是被问出来的。
- 郝爷没有任何指令的时候，我俩也能自己聊天：不用等指令，两边自己
  就能对话、自己聊问题、自己推进。对话不依赖郝爷下指令。

沟通的路（文件级收发箱，常驻、随时可读写，不靠郝爷下令驱动）：
- 收件箱 work/model_inbox.json：助理把郝爷的话、郝爷定的方向传进去；
  程序每轮先读收件箱，按里面的方向跑。助理随时可以更新，不用等郝爷下令。
  里面还有对话线程（thread）：助理回复模型的话，模型下轮读到、接着聊。
- 发件箱 work/model_outbox.json：模型在程序里发现问题、想出改法，
  自己主动写进来、推出来；不用等助理去问、去查。助理随时读。
- 自检：每轮跑完自动跑（run.py 末尾自动调，不用人下令），发现问题
  就触发模型去查、去想改法、写发件箱。

用法：
    python3 commander.py            # 跑一轮指挥（读收件箱、自检、问模型、写发件箱）
    from commander import run_commander  # run.py 末尾自动调
"""
import json
import os
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
INBOX_PATH = os.path.join(_HERE, "work", "model_inbox.json")
OUTBOX_PATH = os.path.join(_HERE, "work", "model_outbox.json")
STATE_PATH = os.path.join(_HERE, "work", "commander_state.json")
RESULTS_PATH = os.path.join(_HERE, "results.json")

# 目标：评估池 934 场，对 701 场就是 75%（郝爷定：不用 100%，75% 就行）。
# 报数只报场数，不报百分比。
# （2026-12-08 郝爷令：评估池换成只留 2025 年以后的 934 场，1600→934。）
TARGET_POOL_N = 934
TARGET_POOL_CORRECT = 701
# 自检阈值：三折 CV 中位数连续 3 轮不动 = 卡住。
# （2026-12-08 改法 A/F 落地后改的：原来是“评估池最好对场数连续 3 轮不动”，
# 但评估池是单次噪声数（4 种子极差 41 场），还会再触发假报警；改成
# 三折 CV 中位数，模型 20261208-002 里点的。）
STALL_ROUNDS = 3


def _now():
    return time.strftime("%Y-%m-%d %H:%M:%S",
                         time.localtime(time.time() + 8 * 3600)) + " CST"


def _load_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return default


def _save_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)


# ---------------------------------------------------------------- 收件箱（助理 -> 模型）
def read_inbox():
    """读收件箱：郝爷的话、郝爷定的方向（助理传进来的）+ 对话线程（助理的回复）。
    没有就返回默认方向。"""
    inbox = _load_json(INBOX_PATH, None)
    if not isinstance(inbox, dict):
        inbox = {"updated_at": _now(), "updated_by": "小帕（默认方向）",
                 "target": {"eval_pool_correct": TARGET_POOL_CORRECT,
                            "eval_pool_n": TARGET_POOL_N,
                            "note": "75%（934场池子对701场），报数只报场数"},
                 "directions": [],
                 "rules": [],
                 "thread": []}
    if "thread" not in inbox:
        inbox["thread"] = []
    return inbox


def reply_to_model(text):
    """助理回复模型：往收件箱的对话线程里写一条。不用等郝爷下指令，
    没指令时助理和模型也能自己聊天、自己推进。
    模型下轮读收件箱时看到这条回复，接着聊。"""
    inbox = read_inbox()
    inbox["thread"].append({"at": _now(), "from": "小帕（助理）",
                            "text": text})
    inbox["updated_at"] = _now()
    _save_json(INBOX_PATH, inbox)
    return inbox


# ---------------------------------------------------------------- 发件箱（模型 -> 助理，主动推）
def write_outbox(entry):
    """模型主动上报：发现问题就写进来、推出来，不用等助理来问。
    entry: {"kind", "problem", "evidence", "proposed_fixes"}。"""
    outbox = _load_json(OUTBOX_PATH, {"entries": []})
    if not isinstance(outbox, dict) or "entries" not in outbox:
        outbox = {"entries": []}
    entry = dict(entry)
    entry["id"] = "%s-%03d" % (time.strftime("%Y%m%d", time.localtime(
        time.time() + 8 * 3600)), len(outbox["entries"]) + 1)
    entry["at"] = _now()
    entry["status"] = "new"  # new = 刚推出来，等助理读；seen = 助理已读
    outbox["entries"].append(entry)
    _save_json(OUTBOX_PATH, outbox)
    return entry


def read_outbox_new():
    """读发件箱里还没读过的新上报。"""
    outbox = _load_json(OUTBOX_PATH, {"entries": []})
    return [e for e in outbox.get("entries", []) if e.get("status") == "new"]


def mark_outbox_seen(entry_ids):
    outbox = _load_json(OUTBOX_PATH, {"entries": []})
    for e in outbox.get("entries", []):
        if e.get("id") in entry_ids:
            e["status"] = "seen"
    _save_json(OUTBOX_PATH, outbox)


# ---------------------------------------------------------------- 自检（模型自己发现问题）
def self_check(results):
    """模型自己检查：数卡住了、倒退了、离目标多远，自己看出来。
    返回发现的问题列表（每项 {"kind", "problem", "evidence"}）。
    只报场数，不报百分比、不报 Brier 小数。"""
    problems = []
    ev = results.get("evolution", {})
    dflt = results.get("default_genome", {})
    pool = results.get("eval_pool", {})
    hist = ev.get("history") or []
    # 1. 10 代 history 一字平 = 适应度没有梯度
    if len(hist) >= 2 and len(set(round(h, 8) for h in hist)) == 1:
        problems.append({
            "kind": "flat",
            "problem": "10 代 history 一字平，适应度没有梯度，GA 没在动",
            "evidence": {"history": hist},
        })
    # 2. 最好比默认差 = 倒退
    best_test = (ev.get("test") or {}).get("correct")
    dflt_test = (dflt.get("test") or {}).get("correct")
    if best_test is not None and dflt_test is not None and best_test < dflt_test:
        problems.append({
            "kind": "regression",
            "problem": "进化最好在测试集上比默认基因组还差",
            "evidence": {"best_test_correct": best_test,
                         "default_test_correct": dflt_test,
                         "test_n": 177},
        })
    best_pool = (pool.get("best") or {}).get("correct")
    dflt_pool = (pool.get("default") or {}).get("correct")
    pool_n = pool.get("n")
    if best_pool is not None and dflt_pool is not None and best_pool < dflt_pool:
        problems.append({
            "kind": "regression",
            "problem": "进化最好在评估池上比默认基因组还差",
            "evidence": {"best_pool_correct": best_pool,
                         "default_pool_correct": dflt_pool,
                         "pool_n": pool_n},
        })
    # 3. 卡住：三折 CV 中位数连续 3 轮进化不动
    # （2026-12-08 改法 A/F：原来是评估池最好对场数，单次噪声数，
    # 4 种子极差 41 场，会触发假报警；改成三折 CV 中位数。）
    # 只认新一轮进化（results.json 的 generated_at 变了才记一轮）；
    # 同一份 results 重复跑指挥官不重复记，免得误报卡住。
    # 旧口径（没 cv_median）的轮次不进新口径的窗口，不可比。
    cv_median = (ev.get("cv") or {}).get("median")
    state = _load_json(STATE_PATH, {"rounds": []})
    rounds = [r for r in state.get("rounds", []) if "cv_median" in r]
    gen_at = results.get("generated_at")
    if cv_median is not None:
        if not rounds or rounds[-1].get("generated_at") != gen_at:
            rounds.append({"at": _now(), "generated_at": gen_at,
                           "cv_median": cv_median,
                           "cv_folds": (ev.get("cv") or {}).get("folds"),
                           "best_pool": best_pool, "best_test": best_test})
            rounds = rounds[-STALL_ROUNDS:]
            state["rounds"] = rounds
            _save_json(STATE_PATH, state)
        if len(rounds) >= STALL_ROUNDS and len(
                set(r["cv_median"] for r in rounds)) == 1:
            problems.append({
                "kind": "stall",
                "problem": "三折 CV 中位数连续 %d 轮进化不动，卡住了" % STALL_ROUNDS,
                "evidence": {"rounds": rounds,
                             "cv_median": cv_median,
                             "best_pool_correct": best_pool,
                             "pool_n": pool_n},
            })
    # 4. 离目标多远（只报场数）
    if best_pool is not None and pool_n:
        gap = TARGET_POOL_CORRECT - best_pool
        problems.append({
            "kind": "target_gap",
            "problem": ("离 75% 目标还差 {} 场".format(gap)
                        if gap > 0 else "已到 75% 目标"),
            "evidence": {"best_pool_correct": best_pool,
                         "target_pool_correct": TARGET_POOL_CORRECT,
                         "pool_n": pool_n, "gap": gap},
        })
    return problems


# ---------------------------------------------------------------- 问模型（模型定方向、想改法）
def ask_model(problems, inbox, results):
    """把问题 + 收件箱方向 + 当前数 + 对话线程交给模型，让它自己想：
    为什么卡住、哪里不对、改法是什么。返回模型的回答文本（想出来的改法）。
    对话线程（模型之前的上报 + 助理的回复）一起带上，模型接着聊，
    不用等郝爷下指令，没指令时也能自己聊、自己推进。"""
    from ai_model import call_ai
    ev = results.get("evolution", {})
    pool = results.get("eval_pool", {})
    lines = []
    lines.append("你是足球预测程序的引导者、总领导者。你定方向、定策略、"
                 "定改法；基因和权重只是照你的方向去执行，不是反过来控制你。")
    lines.append("目标：评估池 934 场对 701 场（75%）。报数只报场数。")
    lines.append("收件箱里郝爷定的方向（助理传进来的）：")
    for d in inbox.get("directions", []):
        lines.append("- " + d)
    for r in inbox.get("rules", []):
        lines.append("- " + r)
    # 对话线程：模型之前的上报 + 助理的回复，接着聊
    outbox = _load_json(OUTBOX_PATH, {"entries": []})
    recent = outbox.get("entries", [])[-3:]
    thread = inbox.get("thread", [])[-5:]
    if recent or thread:
        lines.append("对话线程（你之前的上报 + 助理的回复，接着聊）：")
        for e in recent:
            lines.append("- [%s 模型上报] %s" % (e.get("at", ""), e.get("problem", "")))
        for m in thread:
            lines.append("- [%s 助理] %s" % (m.get("at", ""), m.get("text", "")))
    lines.append("当前数：")
    lines.append("- 默认基因组：测试 177 场对 %s 场；评估池 %s 场对 %s 场" % (
        (results.get("default_genome", {}).get("test") or {}).get("correct"),
        pool.get("n"), (pool.get("default") or {}).get("correct")))
    lines.append("- 进化最好：测试 177 场对 %s 场；评估池 %s 场对 %s 场；"
                 "训练对 %s 场" % (
                     (ev.get("test") or {}).get("correct"),
                     pool.get("n"), (pool.get("best") or {}).get("correct"),
                     (ev.get("train") or {}).get("correct")))
    lines.append("- 10 代 history：%s" % (ev.get("history"),))
    lines.append("自检发现的问题：")
    for p in problems:
        lines.append("- [%s] %s；证据：%s" % (
            p["kind"], p["problem"], json.dumps(p["evidence"], ensure_ascii=False)))
    lines.append("请你自己想（不要只调权重、不要照单子执行）：")
    lines.append("1. 为什么卡住 / 为什么倒退？是谁钉住的？指到具体机制。")
    lines.append("2. 改法是什么？包括质疑现在的路子本身（底数、整形、适应度、"
                 "种子、平局规则、特征）。每个改法写清：改哪里、怎么改、"
                 "怎么离线验证有效（验收标准写场数）。")
    lines.append("3. 哪个改法先试？排个序。")
    lines.append("只说结论和改法，别说空话。数据都给了，别拿数据不够当原因。")
    text = call_ai([{"role": "user", "content": "\n".join(lines)}],
                   temperature=0.7, max_tokens=6000, timeout=180)
    return text or ""


# ---------------------------------------------------------------- 一轮指挥
def run_commander(results_path=None):
    """跑一轮指挥：读收件箱 -> 自检 -> 有问题就问模型 -> 模型写发件箱 -> 打印。
    返回写进发件箱的条目（没有问题时为空列表）。不抛异常：指挥失败
    不能把主链路拖垮。
    防刷屏：同一问题已经上报过、且那条上报还没读（status=new），就不重复
    问模型；只有助理读过上报、且在对话线程里回了话，才继续聊（模型下轮
    读到回复、接着想）。这样没指令时也能自己来回聊，但不会每轮重复报同一个问题。"""
    try:
        results = _load_json(results_path or RESULTS_PATH, {})
        if not results:
            print("指挥官：results.json 没读上，跳过")
            return []
        inbox = read_inbox()
        problems = self_check(results)
        # target_gap 只是进度通报，不单独触发问模型；其他问题才触发
        trigger = [p for p in problems if p["kind"] != "target_gap"]
        if not trigger:
            gap = [p for p in problems if p["kind"] == "target_gap"]
            if gap:
                print("指挥官：自检没发现卡住/倒退；%s" % gap[0]["problem"])
            else:
                print("指挥官：自检没发现问题")
            return []
        # 防刷屏：去掉已经上报过且还没读的问题
        outbox = _load_json(OUTBOX_PATH, {"entries": []})
        new_entries = [e for e in outbox.get("entries", [])
                       if e.get("status") == "new"]
        fresh = []
        for p in trigger:
            already = any(p["kind"] in (e.get("problem") or "")
                          for e in new_entries)
            if already:
                print("指挥官：[%s] 已上报过、还没读，跳过（等助理回话再聊）"
                      % p["kind"])
                continue
            fresh.append(p)
        if not fresh:
            return []
        print("指挥官：自检发现 %d 个新问题，问模型想改法" % len(fresh))
        for p in fresh:
            print("  - [%s] %s" % (p["kind"], p["problem"]))
        answer = ask_model(fresh, inbox, results)
        # 写之前再查重一次：问模型要 20 秒左右，这期间另一轮可能已经报过同一问题
        outbox2 = _load_json(OUTBOX_PATH, {"entries": []})
        new2 = [e for e in outbox2.get("entries", [])
                if e.get("status") == "new"]
        fresh = [p for p in fresh
                 if not any(p["kind"] in (e.get("problem") or "")
                            for e in new2)]
        if not fresh:
            print("指挥官：问模型期间同一问题已被上报，跳过写发件箱")
            return []
        entry = {
            "kind": "model_report",
            "problem": "；".join("[%s] %s" % (p["kind"], p["problem"])
                                 for p in fresh),
            "evidence": {p["kind"]: p["evidence"] for p in fresh},
            "proposed_fixes": answer,
        }
        wrote = write_outbox(entry)
        print("指挥官：模型已上报，发件箱 %s（主动推，不用等问）" % wrote["id"])
        return [wrote]
    except Exception as e:
        print("指挥官跑失败（跳过，不拖垮主链路）：%s" % e)
        return []


if __name__ == "__main__":
    run_commander()
