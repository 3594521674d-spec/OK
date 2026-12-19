RH.renderList = function () {
  const q = (document.getElementById("searchInput").value || "").trim();
  document.getElementById("botList").innerHTML = RH.state.bots
    .filter(b => !q || b.name.includes(q) || (b.job || "").includes(q))
    .map(b => {
      const chat = RH.state.chats[b.id] || [], last = chat[chat.length - 1];
      const prev = RH.working.has(b.id) ? "正在干活…" : last ? last.text.replace(/\n/g, " ") : b.job || "";
      return `<button class="bot ${b.id === RH.state.active ? "active" : ""}" data-bot="${b.id}">
        ${RH.avatarHTML(b, RH.working.has(b.id) ? "working" : "on")}
        <span class="bot-main"><span class="bot-line"><span class="bot-name">${RH.esc(b.name)}</span>
        <span class="bot-time">${RH.fmtTime(last?.t)}</span></span>
        <span class="bot-prev">${RH.esc(prev)}</span></span></button>`;
    }).join("");
  document.querySelectorAll("[data-bot]").forEach(el => el.onclick = () => RH.open(el.dataset.bot));
  document.getElementById("apiDot").className = "api-dot" + (RH.state.api.base && RH.state.api.model && RH.state.api.key ? " on" : "");
};
RH.open = function (id) {
  RH.state.active = id; RH.save(); document.body.classList.add("in-chat");
  RH.renderList(); RH.renderChat(); if (!document.getElementById("panel").hidden) RH.renderPanel();
};
RH.renderChat = function () {
  const bot = RH.active(), chat = RH.state.chats[bot.id] || [];
  document.getElementById("titlePill").innerHTML = RH.avatarHTML(bot) + RH.esc(bot.name);
  document.getElementById("input").placeholder = `给${bot.name}发消息` + (bot.group ? "，@ 谁谁干" : "");
  let html = chat.length ? `<div class="day">今天 ${RH.fmtTime(chat[0].t)}</div>` : "";
  html += chat.map(m => {
    if (m.from === "me") {
      const c = bot.group ? "#3a3a3c" : bot.color;
      return `<div class="msg mine"><div class="bubble" style="background:${c}">${RH.esc(m.text)}</div></div>`;
    }
    const who = RH.byId(m.from) || bot;
    return `<div class="msg">${bot.group ? `<div class="who" style="color:${who.color}">${RH.avatarHTML(who)}${RH.esc(who.name)}</div>` : ""}
      <div class="bubble ${m.err ? "err" : ""}">${RH.esc(m.text)}</div></div>`;
  }).join("");
  if (RH.working.has(bot.id)) html += `<div class="msg"><div class="bubble typing"><i></i><i></i><i></i></div></div>`;
  const box = document.getElementById("messages");
  box.innerHTML = html; box.scrollTop = box.scrollHeight;
};
// Who answers: private chat = that bot. Group = everyone @mentioned, else the chief.
RH.responders = function (bot, text) {
  if (!bot.group) return [bot];
  const hit = RH.state.bots.filter(b => !b.group && text.includes("@" + b.name));
  return hit.length ? hit : [RH.byId("chief")].filter(Boolean);
};
RH.send = async function (text) {
  const bot = RH.active(), chat = RH.state.chats[bot.id] ||= [];
  chat.push({from: "me", text, t: Date.now()}); RH.save(); RH.renderList(); RH.renderChat();
  RH.working.add(bot.id); RH.renderList(); RH.renderChat();
  try {
    for (const who of RH.responders(bot, text)) {
      const reply = await RH.callModel(who, chat, bot.group ? `你在群聊「${bot.name}」里，你是${who.name}，只干你那份。` : "");
      chat.push({from: who.id, text: reply, t: Date.now()}); RH.save(); RH.renderChat();
    }
  } catch (e) {
    chat.push({from: bot.group ? "chief" : bot.id, text: e.message, t: Date.now(), err: true});
  } finally {
    RH.working.delete(bot.id); RH.save(); RH.renderList(); RH.renderChat();
  }
};
