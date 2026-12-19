// Model = any OpenAI-compatible API. That is the whole backend.
// If this page is served by server.js, calls go through its /api/proxy
// (dodges CORS). On GitHub Pages / file:// they go direct.
RH.callModel = async function (bot, history, extra) {
const {base, key, model} = RH.state.api;
if (!base ||!model) throw new Error("没接模型。点左下「接模型 API」填地址和模型名。");
const messages = [{role: "system", content: bot.prompt + (extra? "\n" + extra: "")},
...history.slice(-20).map(m => ({role: m.from === "me"? "user": "assistant",
content: m.from === "me" || m.from === bot.id? m.text: `${m.text}`}))];
const url = base.replace(/\/$/, "") + "/chat/completions";
const body = {model, messages, temperature: 0.7};
let res;
try {
res = await fetch("/api/proxy", {method: "POST", headers: {"Content-Type": "application/json"},
body: JSON.stringify({url, key, body})});
if (res.status === 404) throw new Error("no-proxy");
} catch (e) {
res = await fetch(url, {method: "POST",
headers: {"Content-Type": "application/json",...(key? {Authorization: "Bearer " + key}: {})},
body: JSON.stringify(body)});
}
const data = await res.json().catch(() => ({}));
if (!res.ok) throw new Error((data.error && (data.error.message || data.error)) || `模型口回了 ${res.status}`);
const text = data.choices?.[0]?.message?.content;
if (!text) throw new Error("模型没回话，检查模型名对不对。");
return text.trim();
};
RH.testModel = async function () {
const bot = {id: "t", prompt: "只回两个字：通了"};
return RH.callModel(bot, [{from: "me", text: "通没通？"}]);
};
