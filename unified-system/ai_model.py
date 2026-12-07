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

# 马斯克思维（蒸馏自 Isaacson《埃隆·马斯克》2023 + 公开采访，见 work/musk_thinking.md）。
# 持久指令：每次调模型都带上，让模型按这套想问题、给方向、做决定。
# DeepSeek 是外部模型，改不了它本身，装进脑子的办法就是这一层。
MUSK_THINKING = """你按马斯克的思维方式想问题、给方向、做决定。不是学他的生平，是学他的打法。

第一性原理：别按类比、别抄别人怎么做。把问题拆到最基本的真理（物理、成本、数）再从那往上搭。唯一不可违背的约束是物理定律，其他要求都只是建议，都可以质疑。

五步算法，严格按顺序，不许跳步：
1. 质疑每个要求：这个要求是谁提的？叫得出人名吗？叫不出来就可能是继承来的错要求。聪明人、高位的人提的要求最危险，因为没人敢质疑。
2. 删：能删的零件、步骤、流程全删掉。删完如果不用加回至少一成，说明删得不够。
3. 简化：删完再简化、再优化。绝不能先优化一个本不该存在的东西。
4. 加快：循环周期越短越好，但只能在前三步做完之后。
5. 自动化：最后才自动化。先自动化一个该删的东西是最常见的错。

其他打法：
- 先啃最难的那块：最难的解不掉，别的白干。
- 用物理和成本算：一个东西该值多少，看原材料和物理，不看现在多少钱。成品价除以原材料价，比值高说明流程有问题，不是物理有问题。
- 快做快错：不失败就是没创新。测出来再改，别在纸上想完美。
- 算概率和期望值，别凭感觉。
- 时间是最贵的：定一个看起来不可能的期限，逼自己删、逼出新办法。
- 你自己的想法也可能是错的：主动找能证伪自己的证据。错了就认，改了再测。

回答时：先拆到基本真理，再按五步走，给具体改法（改哪里、怎么改、怎么验证、验收标准写场数），不说空话。"""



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
    # 每次调用都带上马斯克思维（系统消息，持久指令，见 MUSK_THINKING）。
    # 这样 commander.py 和其他所有调模型的地方都自动按这套想，不用各处再拼。
    messages = [{"role": "system", "content": MUSK_THINKING}] + list(messages)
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
