/* 蓝鱼回测器 · 加载 LY 模型（只读，不改 lanyu/ 里的任何文件）
   按任务给的顺序加载：genome、season、scores、weights、explain、model、evolve、data、adapter、index。
   不加载 panel.html。adapter.js 加载时只调 LY.data.setFetcher，不读网，安全。 */
"use strict";
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const LANYU_DIR = path.join(__dirname, "lanyu");
const LOAD_ORDER = [
  "genome.js", "season.js", "scores.js", "weights.js", "explain.js",
  "model.js", "evolve.js", "data.js", "adapter.js", "index.js", "ml.js"
];

function loadLY() {
  for (const f of LOAD_ORDER) {
    vm.runInThisContext(fs.readFileSync(path.join(LANYU_DIR, f), "utf8"), { filename: f });
  }
  const LY = globalThis.蓝鱼;
  if (!LY || typeof LY.predict !== "function" || typeof LY.defaultGenome !== "function") {
    throw new Error("LY 模型没加载起来");
  }
  return LY;
}

module.exports = { loadLY, LANYU_DIR, LOAD_ORDER };
