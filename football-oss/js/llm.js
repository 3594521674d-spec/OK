/* js/llm.js — 大模型分析调用（解释层，不参与概率计算）。
 *
 * 走用户自己的网关 https://free-ll-gateway-ilghvenboz.cn-hangzhou.fcapp.run/v1，
 * 模型名带渠道前缀（buddy/deepseek-v4.1-flash）。实测（2026-12-02）：
 * 网关回 Access-Control-Allow-Origin: *，浏览器能直接调；Key 栏随便填个
 * 字串就行（网关那边 nginx 会替他加上真密钥），所以这里只放一个占位字串，
 * 绝不放真实密钥。超时 20 秒，失败就 reject，页面上不显示分析块，不重试。
 * 普通 <script>，挂全局 FB，不要 ES module。 */
(function (global) {
  "use strict";
  var FB = global.FB = global.FB || {};

  FB.LLM_GATEWAY_URL = "https://free-ll-gateway-ilghvenboz.cn-hangzhou.fcapp.run/v1/chat/completions";
  FB.LLM_MODEL = "buddy/deepseek-v4.1-flash";
  // 占位 key：网关注入真密钥，页面代码里不要放真实密钥。
  FB.LLM_API_KEY_PLACEHOLDER = "x";

  FB.llmAnalyze = function (prompt, opts) {
    opts = opts || {};
    var maxTokens = opts.maxTokens || 900;
    var timeoutMs = opts.timeoutMs || 20000;
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, timeoutMs);
    return fetch(FB.LLM_GATEWAY_URL, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + FB.LLM_API_KEY_PLACEHOLDER,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: FB.LLM_MODEL,
        messages: [{ role: "user", content: prompt }],
        max_tokens: maxTokens,
        temperature: 0.3
      }),
      signal: ctrl.signal
    }).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }, function (e) {
      clearTimeout(timer);
      throw e;
    }).then(function (data) {
      var text = data && data.choices && data.choices[0] &&
        data.choices[0].message && data.choices[0].message.content;
      if (!text || !String(text).trim()) throw new Error("empty reply");
      return String(text).trim();
    });
  };
})(typeof window !== "undefined" ? window : globalThis);
