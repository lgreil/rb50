// Lokaler Testserver ohne Cloudflare: echte Worker-Logik + SQLite im Speicher.
//   node test/dev-server.mjs          -> simulierte Daten (4 Wochen Historie, mit Ausfällen)
//   node test/dev-server.mjs --live   -> echte Live-Daten von efa.vrr.de (ohne Historie)
//   node test/dev-server.mjs --at "2026-12-04 07:20"  -> Simulation zu einem festen Zeitpunkt
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import worker from "../src/worker.js";
import { berlinNow, parseLocal } from "../src/core.js";
import { d1, fakeApi, simulate, makeClock } from "./fake.mjs";

const live = process.argv.includes("--live");
const atArg = process.argv[process.argv.indexOf("--at") + 1];
const fixed = process.argv.includes("--at") ? parseLocal(atArg) : null;
const db = d1();
const env = { DB: db };
if (!live) {
  const clock = makeClock(null);
  const api = fakeApi(clock);
  const now = fixed ?? berlinNow();
  console.log("Simuliere 4 Wochen Historie …");
  await simulate(db, api, clock, new Date(+now - 28 * 864e5), now);
  env.__now = () => fixed ?? berlinNow();
  env.__fetchJson = (p) => { clock.set(env.__now()); return api.fetchJson(p); };
}
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".webmanifest": "application/manifest+json" };
env.ASSETS = { fetch: async (req) => {
  let p = new URL(req.url).pathname; if (p === "/") p = "/index.html";
  try { return new Response(await readFile(new URL("../public" + p, import.meta.url)), { headers: { "content-type": TYPES[extname(p)] ?? "application/octet-stream" } }); }
  catch { return new Response("not found", { status: 404 }); }
} };
http.createServer(async (req, res) => {
  try {
    const chunks = []; for await (const c of req) chunks.push(c);
    const r = await worker.fetch(new Request("http://localhost:8787" + req.url,
      { method: req.method, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }), env);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) { console.error(e); res.writeHead(500); res.end(String(e)); }
}).listen(8787, () => console.log(`http://localhost:8787 (${live ? "live" : "Simulation"})`));
