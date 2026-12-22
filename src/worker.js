import { berlinNow, collect, slotStats, status, lineStations, POLL_STATION, fmt, addMin } from "./core.js";
import { handleMcp, CORS } from "./mcp.js";
import { handlePush, notifyWatches } from "./push.js";

// Öffentliche EFA-Auskunft (VRR, deutschlandweite DELFI-Daten) und Open-Meteo. Kein Schlüssel nötig.
const EFA = "https://efa.vrr.de/standard";
const NOTIFY_CRON = "2-59/5 * * * *"; // wie in wrangler.toml: Glocken prüfen, kurz nach dem Sammeln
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
  status, headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

// Selbstbeschreibung der öffentlichen, nur lesenden API (auch für KI-Assistenten)
const API_INDEX = {
  name: "RB50 Dortmund – Münster",
  description: "Live-Lage und Prognosen der RB50: fährt die Bahn, fährt sie bis zum Ziel, kommt sie pünktlich genug an.",
  mcp: { url: "/mcp", transport: "streamable-http", tools: ["list_stations", "get_departures", "get_line_status", "get_history"] },
  endpoints: {
    "GET /api/status": {
      params: { station: "Stations-ID (Standard Werne a. d. Lippe, siehe stations[] in der Antwort)",
        to: "Ziel-Stations-ID, beliebiger Halt (bestimmt die Richtung; Standard: Endhalt der Richtung)", dir: "ms = nach Münster, do = nach Dortmund (nur ohne to)",
        late: "erlaubte Ankunftsverspätung in min: 10, 15, 20, 30, 45, 60 (Standard 30)" },
      returns: "departures[] (pRun, pOnTime, range, confidence, reasons, timeline), onboard[], history[], traffic[], map, weather, accuracy, basis",
    },
    "GET /api/stats": { params: { station: "Stations-ID", dir: "ms | do" }, returns: "Ausfallquote und mittlere Verspätung je Abfahrtszeit" },
  },
};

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
    const to = url.searchParams.get("to") || null;

    const statusFor = async (id, d, late, toId) => {
      const error = await refresh(env, id, now);
      return { ...(await status(env.DB, id, d, now, 8, Number(late) || undefined, toId)), error };
    };
    if (url.pathname === "/mcp") {
      return handleMcp(req, {
        stations: () => lineStations(env.DB),
        status: async (id, d, late, toId) => {
          const line = await lineStations(env.DB);
          return statusFor(line.some((s) => s.id === id) ? id : POLL_STATION, d, late, toId);
        },
      });
    }
    if (url.pathname.startsWith("/api") && req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === "/api" || url.pathname === "/api/") return json(API_INDEX);
    if (url.pathname === "/api/status") {
      const line = await lineStations(env.DB);
      const id = line.some((s) => s.id === station) ? station : POLL_STATION;
      return json(await statusFor(id, dir, url.searchParams.get("late"), to));
    }
    if (url.pathname.startsWith("/api/push/")) return json(...(await handlePush(req, env.DB, url.pathname, now)));
    if (url.pathname === "/api/stats") return json(await slotStats(env.DB, station, dir));
    return env.ASSETS.fetch(req);
  },

  // alle 5 Minuten Werne abfragen: dort halten alle RB50-Fahrten, mit komplettem Laufweg
  async scheduled(evt, env, ctx) {
    if (evt.cron === NOTIFY_CRON) {   // eigener Lauf, damit Sammeln und Verschicken sich die Limits nicht teilen
      ctx.waitUntil(notifyWatches(env.DB, env.__now?.() ?? berlinNow()).catch((e) => console.error("Glocken:", e.message)));
      return;
    }
    ctx.waitUntil(collect(env.DB, jsonFetcher(env), POLL_STATION, berlinNow()).catch((e) => console.error(e.message)));
  },
};
