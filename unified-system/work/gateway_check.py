"""网关通路检查：跑一次最简单的调用，把结果写进 work/gateway_status.json。

用法：cd unified-system && python3 work/gateway_check.py
通了返回 0；不通写下失败原因、返回 1（Actions 里这一步红了就是网关挂了）。
"""
import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_SYS = os.path.dirname(_HERE)
if _SYS not in sys.path:
    sys.path.insert(0, _SYS)

from ai_model import check_gateway  # noqa: E402


def main():
    res = check_gateway()
    out_path = os.path.join(_HERE, "gateway_status.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(res, f, ensure_ascii=False, indent=2)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
