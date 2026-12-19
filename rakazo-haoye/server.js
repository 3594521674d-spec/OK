// Optional launcher. NOT a backend: no database, no accounts, no Docker.
// It only serves these files and forwards your model call (browsers block
// some model APIs with CORS). GitHub Pages works without it.
//   node server.js   ->   http://127.0.0.1:8790
const http = require("http"), fs = require("fs"), path = require("path");
const TYPES = {".html":"text/html; charset=utf-8",".css":"text/css",".js":"text/javascript",".md":"text/plain; charset=utf-8",".svg":"image/svg+xml",".png":"image/png"};
http.createServer(async (req, res) => {
  if (req.url === "/api/proxy" && req.method === "POST") {
    let raw = ""; req.on("data", c => raw += c);
    req.on("end", async () => {
      try {
        const {url, key, body} = JSON.parse(raw);
        if (!/^https?:\/\//.test(url)) throw new Error("bad url");
        const up = await fetch(url, {method: "POST",
          headers: {"Content-Type": "application/json", ...(key ? {Authorization: "Bearer " + key} : {})},
          body: JSON.stringify(body)});
        res.writeHead(up.status, {"Content-Type": "application/json"});
        res.end(await up.text());
      } catch (e) { res.writeHead(502, {"Content-Type": "application/json"});
        res.end(JSON.stringify({error: {message: String(e.message || e)}})); }
    });
    return;
  }
  const rel = decodeURIComponent(req.url.split("?")[0]) === "/" ? "index.html" : decodeURIComponent(req.url.split("?")[0]).slice(1);
  const file = path.join(__dirname, rel);
  if (!file.startsWith(__dirname) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); return res.end("404");
  }
  res.writeHead(200, {"Content-Type": TYPES[path.extname(file)] || "application/octet-stream"});
  fs.createReadStream(file).pipe(res);
}).listen(8790, "127.0.0.1", () => console.log("海底小纵队 http://127.0.0.1:8790"));
