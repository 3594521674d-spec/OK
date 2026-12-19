const $ = id => document.getElementById(id);
RH.renderList(); RH.renderChat();
$("composer").onsubmit = e => {
  e.preventDefault();
  const text = $("input").value.trim(); if (!text) return;
  $("input").value = ""; $("input").style.height = "auto"; $("mentionBox").hidden = true;
  RH.send(text);
};
$("input").addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("composer").requestSubmit(); }
});
$("input").addEventListener("input", () => {
  const el = $("input");
  el.style.height = "auto"; el.style.height = Math.min(el.scrollHeight, 140) + "px";
  $("sendBtn").className = el.value.trim() ? "ready" : "";
  // @mention picker, group chats only
  const box = $("mentionBox"), m = el.value.match(/@([^\s@]*)$/);
  if (!RH.active().group || !m) { box.hidden = true; return; }
  const hits = RH.state.bots.filter(b => !b.group && b.name.includes(m[1]));
  box.innerHTML = hits.map(b => `<button type="button" data-m="${RH.esc(b.name)}">${RH.avatarHTML(b)}${RH.esc(b.name)}</button>`).join("");
  box.hidden = !hits.length;
  box.querySelectorAll("[data-m]").forEach(b => b.onclick = () => {
    el.value = el.value.replace(/@([^\s@]*)$/, "@" + b.dataset.m + " "); box.hidden = true; el.focus();
  });
});
$("plusBtn").onclick = () => RH.active().group
  ? ($("input").value += "@", $("input").dispatchEvent(new Event("input")), $("input").focus())
  : RH.renderPanel();
$("backBtn").onclick = () => document.body.classList.remove("in-chat");
$("panelBtn").onclick = () => { const p = $("panel"); p.hidden ? RH.renderPanel() : p.hidden = true; };
$("titlePill").onclick = () => { RH.panelTab = "profile"; RH.renderPanel(); };
$("btnTasks").onclick = () => { RH.panelTab = "tasks"; RH.renderPanel(); };
$("btnSettings").onclick = $("connectBtn").onclick = RH.settings;
$("btnNew").onclick = RH.newBot;
$("btnSearch").onclick = () => { const s = $("searchBox"); s.hidden = !s.hidden; if (!s.hidden) $("searchInput").focus(); };
$("searchInput").addEventListener("input", RH.renderList);
setInterval(RH.tick, 20000);
