// Prüft den MCP-Endpunkt und die API gegen die simulierte Strecke (2 Tage Historie, läuft in CI).
//   node test/mcp-check.mjs
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { parseLocal } from "../src/core.js";
import { d1, fakeApi, simulate, makeClock } from "./fake.mjs";

const now = parseLocal("2026-12-03 07:20");
const db = d1();
const clock = makeClock(null);
const api = fakeApi(clock);
await simulate(db, api, clock, new Date(+now - 2 * 864e5), now);
const env = { DB: db, __now: () => now, __fetchJson: (p) => { clock.set(now); return api.fetchJson(p); },
  ASSETS: { fetch: async () => new Response("asset") } };

let id = 0;
async function rpc(method, params, { notify = false } = {}) {
  const body = { jsonrpc: "2.0", method, ...(params ? { params } : {}), ...(notify ? {} : { id: ++id }) };
  const res = await worker.fetch(new Request("http://x/mcp", {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body),
  }), env);
  return { status: res.status, body: res.status === 202 ? null : await res.json(), headers: res.headers };
}
const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).body.result;

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "0" } });
assert.equal(init.body.result.protocolVersion, "2025-06-18");
assert.equal(init.body.result.serverInfo.name, "rb50");
assert.equal(init.headers.get("access-control-allow-origin"), "*");
assert.equal((await rpc("notifications/initialized", null, { notify: true })).status, 202);

const tools = (await rpc("tools/list")).body.result.tools.map((t) => t.name);
assert.deepEqual(tools, ["list_stations", "get_departures", "get_line_status", "get_history"]);

const st = await call("list_stations");
assert.ok(st.structuredContent.stations.length >= 10, "Halte");

const dep = await call("get_departures", { station: "werne", direction: "ms", count: 3 });
assert.equal(dep.isError, false);
const d = dep.structuredContent;
assert.equal(d.station, "Werne a. d. Lippe");
assert.equal(d.departures.length, 3);
for (const x of d.departures) {
  assert.ok(x.p_runs >= 0 && x.p_runs <= 1 && x.p_on_time >= 0 && x.p_on_time <= x.p_runs + 1e-9, JSON.stringify(x));
  assert.match(x.planned, /^\d\d:\d\d$/);
}
assert.equal(JSON.parse(dep.content[0].text).station, d.station);

const ln = await call("get_departures", { station: "Lünen", direction: "do", late_limit: 15 });
assert.equal(ln.structuredContent.station, "Lünen Hbf");
assert.equal(ln.structuredContent.departures[0].late_limit_min, 15);

const line = (await call("get_line_status")).structuredContent;
assert.ok(Array.isArray(line.trains) && line.today);
const hist = (await call("get_history", { station: "Werne" })).structuredContent;
assert.ok(Array.isArray(hist.trips_today) && hist.accuracy_60_days);

const bad = await call("get_departures", { station: "Hamburg" });
assert.equal(bad.isError, true);
assert.match(bad.content[0].text, /nicht gefunden/);
assert.equal((await rpc("tools/call", { name: "nope" })).body.error.code, -32602);
assert.equal((await rpc("foo/bar")).body.error.code, -32601);
const get = await worker.fetch(new Request("http://x/mcp"), env);
assert.equal(get.status, 405);

const idx = await (await worker.fetch(new Request("http://x/api"), env)).json();
assert.equal(idx.mcp.url, "/mcp");
const status = await worker.fetch(new Request("http://x/api/status?dir=ms&late=30"), env);
assert.equal(status.headers.get("access-control-allow-origin"), "*");
assert.ok((await status.json()).departures.length);

console.log(`MCP ok: ${tools.length} Werkzeuge · nächste Bahn Werne ${d.departures[0].planned} `
  + `fährt ${Math.round(d.departures[0].p_runs * 100)} % · pünktlich ${Math.round(d.departures[0].p_on_time * 100)} %`);
