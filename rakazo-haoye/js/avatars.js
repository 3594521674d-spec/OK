// Colourful blob teammates, drawn as SVG (no image files, no server).
window.RH = window.RH || {};
RH.blobPath = function (lobes, amp, r = 19, c = 24) {
  const pts = [];
  for (let i = 0; i < lobes * 2; i++) {
    const a = (Math.PI * i) / lobes - Math.PI / 2;
    const rr = r + (i % 2 ? -amp : amp);
    pts.push([c + rr * Math.cos(a), c + rr * Math.sin(a)]);
  }
  let d = "";
  pts.forEach((p, i) => {
    const n = pts[(i + 1) % pts.length], mx = (p[0] + n[0]) / 2, my = (p[1] + n[1]) / 2;
    d += (i === 0 ? `M${mx} ${my}` : "") + ` Q${n[0].toFixed(1)} ${n[1].toFixed(1)} ${((n[0] + pts[(i + 2) % pts.length][0]) / 2).toFixed(1)} ${((n[1] + pts[(i + 2) % pts.length][1]) / 2).toFixed(1)}`;
  });
  return d + "Z";
};
RH.SHAPES = {
  mushroom: "M24 3C12 3 4.5 11.5 4.5 19.5 4.5 26 10 28.5 16.5 28.5L18.2 41.5C18.6 44.8 21 46 24 46S29.4 44.8 29.8 41.5L31.5 28.5C38 28.5 43.5 26 43.5 19.5 43.5 11.5 36 3 24 3Z",
  drop: "M24 2.5C24 2.5 6 20 6 30.5 6 40 14 46 24 46S42 40 42 30.5C42 20 24 2.5 24 2.5Z",
  square: "M13 5h22a8 8 0 0 1 8 8v22a8 8 0 0 1-8 8H13a8 8 0 0 1-8-8V13a8 8 0 0 1 8-8Z",
};
RH.avatarSVG = function (bot) {
  const d = RH.SHAPES[bot.shape] ||
    (bot.shape === "star" ? RH.blobPath(7, 3.4) : bot.shape === "blob" ? RH.blobPath(5, 2.2) : RH.blobPath(6, 1.2));
  const ey = bot.shape === "mushroom" ? 15 : bot.shape === "drop" ? 27 : 19;
  return `<svg viewBox="0 0 48 48" aria-hidden="true"><path d="${d}" fill="${bot.color}"/>
  <rect x="18.6" y="${ey}" width="3.6" height="9.5" rx="1.8" fill="#111"/>
  <rect x="25.8" y="${ey}" width="3.6" height="9.5" rx="1.8" fill="#111"/></svg>`;
};
RH.avatarHTML = function (bot, status) {
  if (bot.group) {
    const members = bot.members.slice(0, 4).map(id => RH.byId(id)).filter(Boolean);
    return `<span class="ava group">${members.map(m => RH.avatarSVG(m)).join("")}</span>`;
  }
  return `<span class="ava">${RH.avatarSVG(bot)}${status ? `<i class="presence ${status === "working" ? "working" : ""}"></i>` : ""}</span>`;
};
