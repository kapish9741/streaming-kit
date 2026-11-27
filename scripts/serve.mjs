// Local stand-in for the Vercel deployment: serves obs/ (plus assets/ and compositions/)
// at the site root and runs the api/*.js handlers. Redis is emulated with .local/db.json.
// The AI agent needs ANTHROPIC_API_KEY (or an `ant auth login` profile).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const port = Number(process.env.PORT) || 3000;
const dbFile = path.join(root, ".local", "db.json");

process.env.ADMIN_PASSWORD ||= "admin";
process.env.KV_REST_API_URL = `http://127.0.0.1:${port}/__redis`;
process.env.KV_REST_API_TOKEN = "local";
const handlers = {};
for (const f of fs.readdirSync(path.join(root, "api"))) {
  if (f.endsWith(".js") && !f.startsWith("_")) handlers[f.slice(0, -3)] = (await import(`../api/${f}`)).default;
}

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".ttf": "font/ttf", ".webm": "video/webm" };

function readDb() { try { return JSON.parse(fs.readFileSync(dbFile, "utf8")); } catch { return {}; } }

function fileFor(urlPath) {
  const rel = decodeURIComponent(urlPath).replace(/^\/+/, "") || "index.html";
  const base = /^(assets|compositions)\//.test(rel) ? root : path.join(root, "obs");
  for (const p of [path.join(base, rel), path.join(base, rel + ".html")]) {
    if (p.startsWith(base) && fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  let body = "";
  for await (const chunk of req) body += chunk;

  if (pathname === "/__redis") {
    const [cmd, key, value] = JSON.parse(body), db = readDb();
    if (cmd === "SET") {
      db[key] = value;
      fs.mkdirSync(path.dirname(dbFile), { recursive: true });
      fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
    }
    return res.end(JSON.stringify({ result: cmd === "GET" ? db[key] ?? null : "OK" }));
  }

  const api = pathname.match(/^\/api\/([\w-]+)$/);
  if (api) {
    const handler = handlers[api[1]];
    if (!handler) { res.statusCode = 404; return res.end("Not found"); }
    try { req.body = body ? JSON.parse(body) : undefined; } catch { req.body = undefined; }
    res.status = code => { res.statusCode = code; return res; };
    res.json = obj => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(obj)); };
    return handler(req, res).catch(e => { res.statusCode = 500; res.end(String(e)); });
  }

  const file = fileFor(pathname);
  if (!file) { res.statusCode = 404; return res.end("Not found"); }
  res.setHeader("Content-Type", types[path.extname(file)] || "application/octet-stream");
  fs.createReadStream(file).pipe(res);
}).listen(port, () => {
  console.log(`CCT graphics on http://localhost:${port}  (admin password: ${process.env.ADMIN_PASSWORD})`);
});
