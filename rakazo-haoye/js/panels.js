// Right panel: 资料 / 任务 (Rakazo's Routine). Modals: 模型 API, 加员工.
RH.panelTab = "tasks";
RH.renderPanel = function (routineId) {
  const p = document.getElementById("panel"), bot = RH.active();
  p.hidden = false;
  if (routineId) return RH.renderRoutine(routineId);
  const mine = RH.state.routines.filter(r => bot.group || r.bot === bot.id);
  p.innerHTML = `<div class="panel-head"><button id="pClose">‹</button><h2>${RH.esc(bot.name)}</h2><button id="pX">✕</button></div>
   <div class="tabs"><button data-tab="tasks" class="${RH.panelTab==="tasks"?"on":""}">任务</button>
   <button data-tab="profile" class="${RH.panelTab==="profile"?"on":""}">资料</button></div>
   ${RH.panelTab === "profile" ? `
     <div class="profile-ava">${bot.group ? "" : RH.avatarSVG(bot)}</div>
     <div class="center"><b style="font-size:19px">${RH.esc(bot.name)}</b><div class="mut">${RH.esc(bot.job||"")}</div></div>
     <label>名字</label><input id="fName" value="${RH.esc(bot.name)}">
     <label>干什么</label><input id="fJob" value="${RH.esc(bot.job||"")}">
     <label>规矩 <span class="hint">每次派活都带上</span></label><textarea id="fPrompt" rows="6">${RH.esc(bot.prompt)}</textarea>
     <div style="height:18px"></div><button class="pill-btn white" id="fSave">保存</button>
     ${bot.group ? "" : `<button class="pill-btn" id="fDel" style="margin-left:8px">开除</button>`}`
   : `${mine.map(r => `<button class="routine-card" data-r="${r.id}">
        <div class="row spread"><b>${RH.esc(r.name)}</b><span class="hint">${r.on ? "开着" : "关着"}</span></div>
        <div class="mut" style="font-size:13.5px;margin-top:4px">◷ ${r.when} ${r.time} · ${(RH.byId(r.bot)||{}).name||""}</div></button>`).join("")
      || `<p class="mut">还没有任务。</p>`}
     <button class="add-trigger" id="rNew">＋ 新任务</button>
     <p class="hint" style="margin-top:16px">页面开着才会到点跑。关了页面不跑——这是不要服务器的代价。</p>`}`;
  p.querySelector("#pClose").onclick = p.querySelector("#pX").onclick = () => p.hidden = true;
  p.querySelectorAll("[data-tab]").forEach(b => b.onclick = () => { RH.panelTab = b.dataset.tab; RH.renderPanel(); });
  p.querySelectorAll("[data-r]").forEach(b => b.onclick = () => RH.renderRoutine(b.dataset.r));
  const n = p.querySelector("#rNew");
  if (n) n.onclick = () => {
    const r = {id: "r" + Date.now(), bot: bot.group ? "chief" : bot.id, name: "新任务", on: true,
      when: "每天", time: "07:00", instruction: "", runs: []};
    RH.state.routines.push(r); RH.save(); RH.renderRoutine(r.id);
  };
  const s = p.querySelector("#fSave");
  if (s) s.onclick = () => {
    bot.name = p.querySelector("#fName").value.trim() || bot.name;
    bot.job = p.querySelector("#fJob").value; bot.prompt = p.querySelector("#fPrompt").value;
    RH.save(); RH.renderList(); RH.renderChat(); RH.renderPanel();
  };
  const d = p.querySelector("#fDel");
  if (d) d.onclick = () => {
    RH.state.bots = RH.state.bots.filter(b => b.id !== bot.id);
    RH.state.bots.forEach(b => { if (b.group) b.members = b.members.filter(m => m !== bot.id); });
    RH.save(); RH.open(RH.state.bots[0].id);
  };
};
RH.renderRoutine = function (id) {
  const p = document.getElementById("panel"), r = RH.state.routines.find(x => x.id === id);
  if (!r) return RH.renderPanel();
  p.innerHTML = `<div class="panel-head"><button id="pBack">‹</button><h2>任务</h2><button id="pX">✕</button></div>
   <div class="row spread"><div class="row"><button class="switch ${r.on?"on":""}" id="rOn"></button><span>${r.on?"开着":"关着"}</span></div>
   <div class="row"><button class="pill-btn" id="rDel">删掉</button><button class="pill-btn" id="rTest">试跑</button></div></div>
   <label>名字</label><input id="rName" value="${RH.esc(r.name)}">
   <label>谁干</label><select id="rBot">${RH.state.bots.filter(b=>!b.group).map(b=>`<option value="${b.id}" ${b.id===r.bot?"selected":""}>${RH.esc(b.name)}</option>`).join("")}</select>
   <label>干什么</label><textarea id="rIns" rows="4" placeholder="到点干什么，写清什么算干完">${RH.esc(r.instruction)}</textarea>
   <label>什么时候跑 <span class="hint">Asia/Shanghai</span></label>
   <div class="trigger"><div style="margin-bottom:12px">◷ ${r.when} &nbsp;${r.time}</div>
     <div class="row"><select id="rWhen">${["每天","工作日","每周一"].map(w=>`<option ${w===r.when?"selected":""}>${w}</option>`).join("")}</select>
     <span>at</span><input type="time" id="rTime" value="${r.time}"></div></div>
   <div style="height:20px"></div><button class="pill-btn white" id="rSave">保存</button>
   <div class="history"><h3>跑过</h3>${r.runs.length ? r.runs.slice().reverse().map(x =>
     `<div class="hist-row"><span>${new Date(x.t).toLocaleString("zh-CN",{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"})}</span><span class="hint">${x.ok?"成了":"没成"} ›</span></div>`).join("")
     : `<p class="hint">还没跑过。</p>`}</div>`;
  const grab = () => { r.name = p.querySelector("#rName").value; r.bot = p.querySelector("#rBot").value;
    r.instruction = p.querySelector("#rIns").value; r.when = p.querySelector("#rWhen").value;
    r.time = p.querySelector("#rTime").value; RH.save(); };
  p.querySelector("#pBack").onclick = () => RH.renderPanel();
  p.querySelector("#pX").onclick = () => p.hidden = true;
  p.querySelector("#rOn").onclick = e => { r.on = !r.on; RH.save(); RH.renderRoutine(id); };
  p.querySelector("#rSave").onclick = () => { grab(); RH.renderPanel(); };
  p.querySelector("#rDel").onclick = () => { RH.state.routines = RH.state.routines.filter(x => x.id !== id); RH.save(); RH.renderPanel(); };
  p.querySelector("#rTest").onclick = async e => { grab(); e.target.textContent = "跑着…"; await RH.runRoutine(r); RH.renderRoutine(id); };
};
RH.runRoutine = async function (r) {
  const bot = RH.byId(r.bot); if (!bot) return;
  const chat = RH.state.chats[bot.id] ||= [];
  try {
    const text = await RH.callModel(bot, [{from: "me", text: r.instruction || r.name}]);
    chat.push({from: bot.id, text, t: Date.now()}); r.runs.push({t: Date.now(), ok: true});
  } catch (e) {
    chat.push({from: bot.id, text: `任务「${r.name}」没跑成：${e.message}`, t: Date.now(), err: true});
    r.runs.push({t: Date.now(), ok: false});
  }
  RH.save(); RH.renderList(); RH.renderChat();
};
// Page-open scheduler. No server = nothing runs while the page is closed.
RH.tick = function () {
  const now = new Date(), hm = now.toTimeString().slice(0, 5);
  RH.state.routines.filter(r => r.on && r.time === hm).forEach(r => {
    const day = now.getDay();
    if (r.when === "工作日" && (day === 0 || day === 6)) return;
    if (r.when === "每周一" && day !== 1) return;
    if (r.runs.some(x => Date.now() - x.t < 61000)) return;
    RH.runRoutine(r);
  });
};
RH.modal = function (html) {
  const m = document.getElementById("modal");
  m.innerHTML = `<div class="sheet">${html}</div>`; m.hidden = false;
  m.onclick = e => { if (e.target === m) m.hidden = true; };
  return m;
};
RH.settings = function () {
  const a = RH.state.api;
  const m = RH.modal(`<h2>接模型 API</h2><p class="mut" style="font-size:13.5px">任何 OpenAI 兼容的口都行。钥匙只存你这个浏览器，不上传。</p>
   <div class="presets">${RH.PRESETS.map((x,i)=>`<button data-p="${i}" class="${x.base===a.base?"on":""}">${x.name}</button>`).join("")}</div>
   <label>地址</label><input id="aBase" value="${RH.esc(a.base)}" placeholder="https://api.deepseek.com/v1" autocapitalize="off">
   <label>钥匙</label><input id="aKey" type="password" value="${RH.esc(a.key)}" placeholder="sk-…" autocapitalize="off">
   <label>模型名</label><input id="aModel" value="${RH.esc(a.model)}" placeholder="deepseek-chat" autocapitalize="off">
   <div id="testOut"></div>
   <div class="actions"><button class="pill-btn" id="aTest">试一下通不通</button><button class="pill-btn white" id="aSave">保存</button></div>`);
  const grab = () => { a.base = m.querySelector("#aBase").value.trim(); a.key = m.querySelector("#aKey").value.trim();
    a.model = m.querySelector("#aModel").value.trim(); RH.save(); RH.renderList(); };
  m.querySelectorAll("[data-p]").forEach(b => b.onclick = () => {
    const x = RH.PRESETS[+b.dataset.p];
    m.querySelector("#aBase").value = x.base; if (x.model) m.querySelector("#aModel").value = x.model;
    m.querySelectorAll("[data-p]").forEach(y => y.classList.toggle("on", y === b));
  });
  m.querySelector("#aSave").onclick = () => { grab(); m.hidden = true; };
  m.querySelector("#aTest").onclick = async () => {
    grab(); const out = m.querySelector("#testOut"); out.textContent = "试着…";
    try { out.innerHTML = `<span style="color:#30d158">通了。</span> 模型回：${RH.esc(await RH.testModel())}`; }
    catch (e) { out.innerHTML = `<span style="color:#ff9f0a">没通：${RH.esc(e.message)}</span>`; }
  };
};
RH.newBot = function () {
  const colors = ["#f26430","#9b5cf6","#1e9bf0","#ec4a8a","#1fc8a9","#f5a623","#6c5ce7","#30d158"];
  let color = colors[2], shape = "star";
  const m = RH.modal(`<h2>加员工</h2>
   <label>名字</label><input id="nName" placeholder="比如：抓评论">
   <label>干什么</label><input id="nJob" placeholder="一句话">
   <label>规矩</label><textarea id="nPrompt" rows="4" placeholder="他只干什么、什么算干完、什么不许干"></textarea>
   <label>颜色</label><div class="swatches">${colors.map(c=>`<button data-c="${c}" style="background:${c}" class="${c===color?"on":""}"></button>`).join("")}</div>
   <label>样子</label><div class="presets">${[["mushroom","蘑菇"],["star","星"],["drop","水滴"],["square","方"],["blob","团"]].map(([s,n])=>`<button data-s="${s}" class="${s===shape?"on":""}">${n}</button>`).join("")}</div>
   <div class="actions"><button class="pill-btn white" id="nSave">加进来</button></div>`);
  m.querySelectorAll("[data-c]").forEach(b => b.onclick = () => { color = b.dataset.c;
    m.querySelectorAll("[data-c]").forEach(y => y.classList.toggle("on", y === b)); });
  m.querySelectorAll("[data-s]").forEach(b => b.onclick = () => { shape = b.dataset.s;
    m.querySelectorAll("[data-s]").forEach(y => y.classList.toggle("on", y === b)); });
  m.querySelector("#nSave").onclick = () => {
    const name = m.querySelector("#nName").value.trim(); if (!name) return;
    const bot = {id: "b" + Date.now(), name, color, shape, job: m.querySelector("#nJob").value,
      prompt: m.querySelector("#nPrompt").value || `你是${name}。老板叫郝爷。只认证据，话短。`};
    const g = RH.state.bots.findIndex(b => b.group);
    RH.state.bots.splice(g < 0 ? RH.state.bots.length : g, 0, bot);
    RH.state.chats[bot.id] = []; RH.save(); m.hidden = true; RH.open(bot.id);
  };
};
