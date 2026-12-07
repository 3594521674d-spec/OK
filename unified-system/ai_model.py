"""AI 模型调用模块（WorkBuddy 网关）。

部署位置：OK 库 unified-system/ai_model.py，跟足球系统放一块，
Actions 里跑。不是阿里云函数，不是网关里的服务。
网关地址只是一个调模型的接口，不是部署位置。

用法：
    from ai_model import call_ai, check_gateway
    text = call_ai([{"role": "user", "content": "你好"}])

密钥：不写死。Key 从环境变量 WORKBUDDY_API_KEY 读，默认空串——
网关服务端会注入真 Key，空串也能调。主密钥绝不能出现在这里。
模型名默认 buddy/deepseek-v4.1-flash，可用 WORKBUDDY_MODEL 覆盖；
网关地址默认 https://free-ll-gateway-ilghvenboz.cn-hangzhou.fcapp.run/v1，
可用 WORKBUDDY_BASE_URL 覆盖。

只用标准库（urllib），不引第三方包，Actions 的 setup-python 现成能跑。
"""

import json
import os
import time
import urllib.error
import urllib.request

DEFAULT_BASE_URL = "https://free-ll-gateway-ilghvenboz.cn-hangzhou.fcapp.run/v1"
DEFAULT_MODEL = "buddy/deepseek-v4.1-flash"


class GatewayError(Exception):
    """网关调不通：把状态码和返回片段一起带上，直说，别绕。"""


def _config():
    return {
        "base_url": os.environ.get("WORKBUDDY_BASE_URL", DEFAULT_BASE_URL).rstrip("/"),
        "model": os.environ.get("WORKBUDDY_MODEL", DEFAULT_MODEL),
        "api_key": os.environ.get("WORKBUDDY_API_KEY", ""),
    }


def call_ai(messages, model=None, temperature=0.2, max_tokens=2000,
            timeout=120, max_retries=2):
    """调一次 AI 模型，返回回答文本。

    messages: OpenAI 格式 [{"role": "user", "content": "..."}]。
    失败抛 GatewayError（状态码 + 返回片段），调用方自己决定怎么办。
    """
    cfg = _config()
    url = cfg["base_url"] + "/chat/completions"
    body = json.dumps({
        "model": model or cfg["model"],
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
    }).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cfg["api_key"],
    })
    last_err = None
    for attempt in range(max_retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            choices = data.get("choices") or []
            if not choices:
                raise GatewayError("网关返回 200 但 choices 为空：%s" % str(data)[:300])
            return (choices[0].get("message") or {}).get("content") or ""
        except GatewayError:
            raise
        except urllib.error.HTTPError as e:
            snippet = ""
            try:
                snippet = e.read().decode("utf-8", "replace")[:500]
            except Exception:
                pass
            last_err = GatewayError(
                "网关 HTTP %s：%s" % (e.code, snippet))
        except Exception as e:  # 超时、断连等
            last_err = GatewayError("调网关失败（%s）：%s" % (
                type(e).__name__, str(e)[:300]))
        if attempt < max_retries:
            time.sleep(5 * (attempt + 1))
    raise last_err


def check_gateway():
    """最简单的通路验证：让模型说一句话。

    返回 {"ok": True, "reply": ...} 或 {"ok": False, "error": ...}。
    """
    cfg = _config()
    try:
        reply = call_ai(
            [{"role": "user", "content": "只回两个字：你好。"}],
            max_tokens=20, timeout=60, max_retries=1)
        return {"ok": True, "model": cfg["model"],
                "base_url": cfg["base_url"], "reply": reply.strip()[:200]}
    except GatewayError as e:
        return {"ok": False, "model": cfg["model"],
                "base_url": cfg["base_url"], "error": str(e)[:800]}


if __name__ == "__main__":
    print(json.dumps(check_gateway(), ensure_ascii=False, indent=2))
