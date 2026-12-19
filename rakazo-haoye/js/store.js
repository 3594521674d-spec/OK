// Everything lives in this browser. No server, no account, no database.
RH.KEY = "rakazo-haoye-v2";
RH.load = function () {
  try { const s = JSON.parse(localStorage.getItem(RH.KEY)); if (s && s.bots) return s; } catch (e) {}
  const now = Date.now(), chats = {};
  RH.DEFAULT_BOTS.forEach(b => chats[b.id] = (RH.SEED[b.id] || []).map((m, i) => ({...m, t: now - (10 - i) * 60000})));
  return {bots: structuredClone(RH.DEFAULT_BOTS), chats, active: "team",
    api: {base: "https://api.deepseek.com/v1", key: "", model: "deepseek-chat"},
    routines: [{id: "r1", bot: "chief", name: "晨报", on: false, when: "每天", time: "07:00",
      instruction: "把今天要紧的三件事说清，每件一句：干什么、卡在哪、差谁。", runs: []}]};
};
RH.state = RH.load();
RH.save = () => localStorage.setItem(RH.KEY, JSON.stringify(RH.state));
RH.save();
RH.byId = id => RH.state.bots.find(b => b.id === id);
RH.active = () => RH.byId(RH.state.active) || RH.state.bots[0];
RH.esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
RH.fmtTime = t => {
  if (!t) return "";
  const d = new Date(t), today = new Date();
  const hm = d.toLocaleTimeString("zh-CN", {hour: "numeric", minute: "2-digit", hour12: true});
  if (d.toDateString() === today.toDateString()) return hm;
  const y = new Date(today - 864e5);
  return d.toDateString() === y.toDateString() ? "昨天" : d.toLocaleDateString("zh-CN", {weekday: "short"});
};
RH.working = new Set();
