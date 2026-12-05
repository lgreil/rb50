import { berlinNow, collect, slotStats, status, lineStations, POLL_STATION, fmt, addMin } from "./core.js";

// Öffentliche EFA-Auskunft (VRR, deutschlandweite DELFI-Daten) und Open-Meteo. Kein Schlüssel nötig.
const EFA = "https://efa.vrr.de/standard";
const REFRESH_AFTER_MIN = 1.5; // beim Öffnen frisch abrufen, wenn älter

function jsonFetcher(env) {
  if (env.__fetchJson) return env.__fetchJson; // Tests
  return async (path) => {
    const res = await fetch(path.startsWith("https://") ? path : EFA + path, { headers: { Accept: "application/json", "User-Agent": "rb50-tracker" } });
    if (!res.ok) throw new Error(`${path.startsWith("https://") ? "Wetterdienst" : "Fahrplanauskunft"} antwortet mit ${res.status}`);
    return res.json();
  };
}

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

async function refresh(env, stationId, now) {
  const seen = (await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(`seen:${stationId}`).first())?.value;
  if (seen && seen >= fmt(addMin(now, -REFRESH_AFTER_MIN))) return null;
  try { await collect(env.DB, jsonFetcher(env), stationId, now); return null; } catch (e) { return e.message; }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const now = env.__now?.() ?? berlinNow();
    const station = url.searchParams.get("station") || POLL_STATION;
    const dir = url.searchParams.get("dir") ?? "ms";

    if (url.pathname === "/api/status") {
      const line = await lineStations(env.DB);
      const id = line.some((s) => s.id === station) ? station : POLL_STATION;
      const error = await refresh(env, id, now);
      const late = Number(url.searchParams.get("late")) || undefined;
      return json({ ...(await status(env.DB, id, dir, now, 8, late)), error });
    }
    if (url.pathname === "/api/stats") return json(await slotStats(env.DB, station, dir));
    return env.ASSETS.fetch(req);
  },

  // alle 5 Minuten Werne abfragen: dort halten alle RB50-Fahrten, mit komplettem Laufweg
  async scheduled(_evt, env, ctx) {
    ctx.waitUntil(collect(env.DB, jsonFetcher(env), POLL_STATION, berlinNow()).catch((e) => console.error(e.message)));
  },
};
