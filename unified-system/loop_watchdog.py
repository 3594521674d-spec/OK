#!/usr/bin/env python3
"""loop.py 看门狗 (loop_watchdog.py)

每 5 分钟由定时任务跑一次 `check`：
- 查 loop.py 进程在不在（loop.pid + /proc 扫描）
- 查进度还在不在动（evolution_state.json 的 generations_done / 文件时间）
- 每代存档：当前代没存过就补一份到 work/snapshots/（loop.py 自己每代也存一份）
- 死了或卡住了就自动重启；state 文件丢了/坏了就先从最新快照恢复再重启
- 所有动作记到 work/watchdog.log；状态记到 work/watchdog_state.json

用法：
  python3 loop_watchdog.py check    # 定时任务跑这个
  python3 loop_watchdog.py status   # 只看状态，不动
  python3 loop_watchdog.py selftest # 干跑：卡死检测 + 快照恢复，用 /tmp 假数据，不碰真进程
"""
import json
import os
import signal
import subprocess
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
STATE_PATH = os.path.join(_HERE, "evolution_state.json")
PID_PATH = os.path.join(_HERE, "loop.pid")
LOG_PATH = os.path.join(_HERE, "loop.log")
SNAP_DIR = os.path.join(_HERE, "work", "snapshots")
WATCHDOG_LOG = os.path.join(_HERE, "work", "watchdog.log")
WATCHDOG_STATE = os.path.join(_HERE, "work", "watchdog_state.json")

STALL_SEC = 600        # 10 分钟没动静就算卡住（一代约 30 秒）
SNAP_KEEP = 50         # 快照只留最近 50 代
RESTART_COOLDOWN_SEC = 60  # 60 秒内不重复重启


def _now_cst():
    return time.strftime("%Y-%m-%d %H:%M:%S",
                         time.localtime(time.time() + 8 * 3600)) + " CST"


def _log(msg):
    line = f"[{_now_cst()}] {msg}"
    print(line, flush=True)
    try:
        os.makedirs(os.path.dirname(WATCHDOG_LOG), exist_ok=True)
        with open(WATCHDOG_LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def _load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _load_watchdog_state():
    try:
        return _load_json(WATCHDOG_STATE)
    except Exception:
        return {}


def _save_watchdog_state(st):
    try:
        os.makedirs(os.path.dirname(WATCHDOG_STATE), exist_ok=True)
        tmp = WATCHDOG_STATE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(st, f, ensure_ascii=False, indent=1)
        os.replace(tmp, WATCHDOG_STATE)
    except Exception:
        pass


def _is_loop_cmdline(pid):
    """pid 是不是 loop.py（不是看门狗自己、不是别的 python）。"""
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            args = f.read().decode(errors="ignore").split("\0")
        args = [a for a in args if a]
        if not args:
            return False
        if any("watchdog" in a for a in args):
            return False
        return any(a.endswith("loop.py") for a in args)
    except Exception:
        return False


def _find_loop_pids():
    """扫 /proc，找出所有 loop.py 进程。"""
    pids = []
    try:
        for name in os.listdir("/proc"):
            if not name.isdigit():
                continue
            pid = int(name)
            if pid == os.getpid():
                continue
            if _is_loop_cmdline(pid):
                pids.append(pid)
    except Exception:
        pass
    return pids


def _read_state():
    """读 evolution_state.json，坏了/没了返回 None。"""
    try:
        st = _load_json(STATE_PATH)
        if isinstance(st, dict) and "generations_done" in st:
            return st
        return None
    except Exception:
        return None


def _state_mtime_age():
    try:
        return time.time() - os.path.getmtime(STATE_PATH)
    except Exception:
        return None


def _snapshot_state(state):
    """当前代没存过就补一份快照。返回存了没。"""
    try:
        gen = int(state.get("generations_done", 0))
        pid = int(state.get("pid", 0))
        os.makedirs(SNAP_DIR, exist_ok=True)
        path = os.path.join(SNAP_DIR, f"gen_{pid}_{gen:06d}.json")
        if os.path.exists(path):
            return False
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
        latest = os.path.join(SNAP_DIR, "latest.json")
        with open(latest, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=1)
        files = sorted(
            (os.path.join(SNAP_DIR, fn) for fn in os.listdir(SNAP_DIR)
             if fn.startswith("gen_") and fn.endswith(".json")),
            key=os.path.getmtime)
        for old in files[:-SNAP_KEEP]:
            try:
                os.remove(old)
            except OSError:
                pass
        return True
    except Exception:
        return False


def _latest_snapshot():
    """最新快照（文件），没有返回 None。"""
    try:
        latest = os.path.join(SNAP_DIR, "latest.json")
        if os.path.exists(latest):
            return latest
        files = sorted(
            (os.path.join(SNAP_DIR, fn) for fn in os.listdir(SNAP_DIR)
             if fn.startswith("gen_") and fn.endswith(".json")),
            key=os.path.getmtime)
        return files[-1] if files else None
    except Exception:
        return None


def _restore_from_snapshot():
    """state 文件丢了/坏了，从最新快照恢复。返回 True/False。"""
    snap = _latest_snapshot()
    if not snap:
        return False
    try:
        st = _load_json(snap)
        if not isinstance(st, dict) or "generations_done" not in st:
            return False
        tmp = STATE_PATH + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(st, f, ensure_ascii=False, indent=1)
        os.replace(tmp, STATE_PATH)
        _log(f"state 文件已从快照恢复：{snap}（第 {st['generations_done']} 代）")
        return True
    except Exception as e:
        _log(f"快照恢复失败：{e}")
        return False


def _kill_pids(pids):
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except Exception:
            pass
    deadline = time.time() + 5
    while time.time() < deadline:
        if not [p for p in pids if _is_loop_cmdline(p)]:
            return
        time.sleep(0.5)
    for pid in pids:
        try:
            if _is_loop_cmdline(pid):
                os.kill(pid, signal.SIGKILL)
        except Exception:
            pass


def _start_loop():
    """重启 loop.py。返回新 pid 或 None。"""
    with open(LOG_PATH, "a", encoding="utf-8") as logf:
        proc = subprocess.Popen(
            [sys.executable, os.path.join(_HERE, "loop.py")],
            cwd=_HERE, stdout=logf, stderr=subprocess.STDOUT,
            start_new_session=True, close_fds=True)
    time.sleep(5)
    if proc.poll() is not None:
        _log(f"重启失败：loop.py 启动后 {proc.returncode} 退出")
        return None
    pids = _find_loop_pids()
    if not pids:
        _log("重启失败：启动后找不到 loop.py 进程")
        return None
    _log(f"loop.py 已重启，新 pid={pids[0]}")
    return pids[0]


def _is_stalled(state, age, wstate):
    """进度卡没卡：state 文件 10 分钟没更新，或代数两轮检查都没动。"""
    if state is None:
        return False
    if age is not None and age > STALL_SEC:
        return True
    gen = int(state.get("generations_done", 0))
    last_gen = wstate.get("last_gen")
    last_seen = wstate.get("last_gen_seen_at", 0)
    if last_gen is not None and gen == last_gen and last_seen:
        if time.time() - last_seen > STALL_SEC:
            return True
    return False


def do_check():
    """定时任务跑的主流程。返回 (status, info)：ok / restarted / failed。"""
    now = time.time()
    wstate = _load_watchdog_state()
    pids = _find_loop_pids()
    state = _read_state()
    age = _state_mtime_age()

    if pids and state is not None and not _is_stalled(state, age, wstate):
        gen = int(state.get("generations_done", 0))
        saved = _snapshot_state(state)
        wstate.update({"last_gen": gen, "last_gen_seen_at": now,
                       "last_check_at": now, "last_status": "alive"})
        _save_watchdog_state(wstate)
        _log(f"正常：loop.py 活着 pid={pids[0]}，第 {gen} 代，"
             f"state {int(age)} 秒前更新"
             + ("，快照已补" if saved else ""))
        return "ok", {"pid": pids[0], "gen": gen}

    # 死了或卡住了
    if not pids:
        reason = "进程没了"
    elif state is None:
        reason = "进程在但 state 文件没了/坏了"
    else:
        reason = (f"进程在但卡住了（第 {state.get('generations_done')} 代，"
                  f"state {int(age) if age is not None else '?'} 秒没更新）")
    _log(f"发现异常：{reason}，准备重启")

    last_restart = wstate.get("last_restart_at", 0)
    if now - last_restart < RESTART_COOLDOWN_SEC:
        _log("60 秒内刚重启过，这次先不重复重启")
        return "failed", {"reason": reason, "cooldown": True}

    if pids:
        _kill_pids(pids)
    if _read_state() is None:
        if not _restore_from_snapshot():
            _log("state 文件没了且无快照可恢复，照常重启（loop.py 会读 results.json）")
    new_pid = _start_loop()
    wstate.update({"last_restart_at": now, "last_check_at": now,
                   "restarts": wstate.get("restarts", 0) + 1,
                   "last_status": "restarted" if new_pid else "restart_failed"})
    _save_watchdog_state(wstate)
    if new_pid:
        return "restarted", {"old_pids": pids, "new_pid": new_pid,
                             "reason": reason}
    return "failed", {"reason": reason, "restart_failed": True}


def do_status():
    pids = _find_loop_pids()
    state = _read_state()
    age = _state_mtime_age()
    snap = _latest_snapshot()
    n_snaps = 0
    try:
        n_snaps = len([fn for fn in os.listdir(SNAP_DIR)
                       if fn.startswith("gen_") and fn.endswith(".json")])
    except Exception:
        pass
    wstate = _load_watchdog_state()
    print(f"loop.py 进程：{pids if pids else '没在跑'}")
    if state is not None:
        print(f"代数：第 {state.get('generations_done')} 代，"
              f"测试对 {state.get('best_test', {}).get('correct')} 场，"
              f"state {int(age)} 秒前更新")
    else:
        print("state 文件：没了/坏了")
    print(f"快照：{n_snaps} 份，最新 {snap}")
    print(f"看门狗上次检查：{wstate.get('last_check_at', '无')}，"
          f"上次重启：{wstate.get('last_restart_at', '无')}，"
          f"累计重启：{wstate.get('restarts', 0)} 次")


def do_selftest():
    """干跑：卡死检测 + 快照恢复，用 /tmp 假数据，不碰真进程。"""
    import tempfile
    ok = True

    def check(name, cond):
        nonlocal ok
        print(f"  {'PASS' if cond else 'FAIL'}  {name}")
        ok = ok and bool(cond)

    print("看门狗干跑（/tmp 假数据，不碰真进程）：")
    # 1. 卡死检测：新 state 不卡，旧 state 卡
    fresh = {"generations_done": 10}
    check("新 state（10 秒前）不判卡",
          not _is_stalled(fresh, 10, {}))
    check("旧 state（601 秒前）判卡",
          _is_stalled(fresh, 601, {}))
    check("代数两轮没动且超 10 分钟判卡",
          _is_stalled(fresh, 100, {"last_gen": 10,
                                  "last_gen_seen_at": time.time() - 601}))
    check("代数两轮没动但不到 10 分钟不判卡",
          not _is_stalled(fresh, 100, {"last_gen": 10,
                                      "last_gen_seen_at": time.time() - 100}))
    check("代数动了不判卡",
          not _is_stalled(fresh, 100, {"last_gen": 9,
                                      "last_gen_seen_at": time.time() - 601}))
    # 2. 快照恢复：造一个假快照目录，删 state，看能不能恢复
    tmpd = tempfile.mkdtemp(prefix="watchdog_test_")
    snap_dir = os.path.join(tmpd, "snaps")
    os.makedirs(snap_dir)
    fake = {"generations_done": 42, "pid": 99999, "best_genome": {"floor_H": 0.25}}
    with open(os.path.join(snap_dir, "gen_99999_000042.json"), "w") as f:
        json.dump(fake, f)
    with open(os.path.join(snap_dir, "latest.json"), "w") as f:
        json.dump(fake, f)
    global SNAP_DIR, STATE_PATH
    old_snap, old_state = SNAP_DIR, STATE_PATH
    SNAP_DIR, STATE_PATH = snap_dir, os.path.join(tmpd, "evolution_state.json")
    try:
        check("state 丢了能从快照恢复", _restore_from_snapshot())
        back = _load_json(STATE_PATH)
        check("恢复回来的代数对得上", back.get("generations_done") == 42)
        check("恢复回来的基因组对得上",
              back.get("best_genome", {}).get("floor_H") == 0.25)
    finally:
        SNAP_DIR, STATE_PATH = old_snap, old_state
    # 2b. 没快照时恢复返回 False
    tmpd3 = tempfile.mkdtemp(prefix="watchdog_test3_")
    SNAP_DIR = os.path.join(tmpd3, "empty_snaps")
    os.makedirs(SNAP_DIR)
    STATE_PATH = os.path.join(tmpd3, "evolution_state.json")
    try:
        check("没快照时恢复返回 False", not _restore_from_snapshot())
    finally:
        SNAP_DIR, STATE_PATH = old_snap, old_state
    # 3. 快照写入：同一代不重复写
    tmpd2 = tempfile.mkdtemp(prefix="watchdog_test2_")
    SNAP_DIR = os.path.join(tmpd2, "snaps")
    try:
        check("快照第一次写成功",
              _snapshot_state({"generations_done": 7, "pid": 111}))
        check("同一代不重复写",
              not _snapshot_state({"generations_done": 7, "pid": 111}))
        check("新一代能写",
              _snapshot_state({"generations_done": 8, "pid": 111}))
        check("latest.json 是第 8 代",
              _load_json(os.path.join(SNAP_DIR, "latest.json")
                         ).get("generations_done") == 8)
    finally:
        SNAP_DIR = old_snap
    print("干跑结果：" + ("全过" if ok else "有 FAIL"))
    return 0 if ok else 1


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "check"
    if mode == "check":
        status, _info = do_check()
        sys.exit(0 if status in ("ok", "restarted") else 1)
    elif mode == "status":
        do_status()
    elif mode == "selftest":
        sys.exit(do_selftest())
    else:
        print(f"未知模式：{mode}，可用 check / status / selftest")
        sys.exit(2)
