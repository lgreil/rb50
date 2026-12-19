// MCP-Server (Streamable HTTP, zustandslos): dieselben Daten wie die App, als Werkzeuge für Claude & Co.
// POST /mcp mit JSON-RPC 2.0 -> JSON-Antwort. Nur lesend, keine Anmeldung (öffentliche Fahrplandaten).

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "rb50", title: "RB50 Dortmund – Münster", version: "1.0.0" };
const INSTRUCTIONS = "Live-Lage und Prognosen für die Regionalbahn RB50 Dortmund – Lünen – Werne – Münster. "
  + "Wahrscheinlichkeiten sind Schätzungen der App (0–1): p_runs = fährt bis zum Ziel, p_on_time = fährt bis zum Ziel "
  + "und kommt mit höchstens late_limit Minuten Verspätung an. Zeiten sind Ortszeit Berlin. Standard-Station: Werne a. d. Lippe.";

const stationProp = { type: "string", description: "Haltestelle als Name oder Teil davon (z. B. \"Werne\", \"Lünen\", \"Münster Hbf\") oder als ID. Standard: Werne a. d. Lippe." };
const dirProp = { type: "string", enum: ["ms", "do"], description: "Richtung: \"ms\" = nach Münster, \"do\" = nach Dortmund. Standard: ms. Wird ignoriert, wenn destination gesetzt ist." };
const destProp = { type: "string", description: "Ziel-Haltestelle (Name oder ID), z. B. \"Werne\" für Münster -> Werne. Bestimmt die Richtung; p_runs und p_on_time beziehen sich dann auf diesen Halt. Standard: Endhalt der Richtung." };
const ro = { readOnlyHint: true, openWorldHint: true };

const TOOLS = [
  {
    name: "list_stations",
    title: "Haltestellen der RB50",
    description: "Alle Halte der RB50 in Fahrtrichtung Dortmund -> Münster, mit ID und Koordinaten.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: ro,
  },
  {
    name: "get_departures",
    title: "Nächste Abfahrten mit Prognose",
    description: "Nächste RB50-Abfahrten an einer Haltestelle: geplante und erwartete Zeit, Gleis, Wahrscheinlichkeit, dass die Bahn fährt "
      + "(p_runs), dass sie pünktlich genug ankommt (p_on_time), Sicherheit der Schätzung und Gründe (Ausfälle, Gegenzug, Streckenlage, Wetter). "
      + "Enthält auch Bahnen, die schon abgefahren und noch unterwegs sind (onboard), und das aktuelle Wetter.",
    inputSchema: {
      type: "object",
      properties: {
        station: stationProp,
        destination: destProp,
        direction: dirProp,
        late_limit: { type: "integer", enum: [10, 15, 20, 30, 45, 60], description: "So viele Minuten Verspätung am Ziel gelten noch als pünktlich. Standard: 30." },
        count: { type: "integer", minimum: 1, maximum: 8, description: "Anzahl der Abfahrten (1–8). Standard: 4." },
      },
      additionalProperties: false,
    },
    annotations: ro,
  },
  {
    name: "get_line_status",
    title: "Lage auf der Strecke",
    description: "Alle Züge, die gerade zwischen Dortmund und Münster unterwegs sind (RB50 beide Richtungen, ICE/IC ohne Halt), "
      + "mit Verspätung, Ausfall/Teilausfall und Position, dazu Ausfälle heute und in den letzten 14 Tagen.",
    inputSchema: { type: "object", properties: { station: stationProp, direction: dirProp }, additionalProperties: false },
    annotations: ro,
  },
  {
    name: "get_history",
    title: "Heutige Fahrten und Treffsicherheit",
    description: "Heute schon abgefahrene RB50 an einer Haltestelle mit Ergebnis (gefahren, ausgefallen, nur bis …), Ankunftsverspätung "
      + "und der Prognose 30 min vorher, dazu die Treffsicherheit der App über die letzten 60 Tage.",
    inputSchema: { type: "object", properties: { station: stationProp, destination: destProp, direction: dirProp }, additionalProperties: false },
    annotations: ro,
  },
];

const r2 = (p) => (p == null ? null : Math.round(p * 100) / 100);
const addTime = (hm, min) => {
  if (!hm || !min) return hm;
  const [h, m] = hm.split(":").map(Number), t = (((h * 60 + m + min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
};

/** Haltestelle aus Name oder ID auflösen (ohne Treffer: Fehler mit der Liste der Halte). */
function resolveStation(stations, q) {
  if (!q) return null;
  const norm = (s) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  const n = norm(q);
  const hit = stations.find((s) => s.id === q) ?? stations.find((s) => norm(s.name) === n)
    ?? stations.find((s) => norm(s.name).includes(n)) ?? stations.find((s) => n.split(" ").every((w) => norm(s.name).includes(w)));
  if (!hit) throw new ToolError(`Haltestelle "${q}" nicht gefunden. Halte: ${stations.map((s) => s.name).join(", ")}`);
  return hit.id;
}

class ToolError extends Error {}

function departure(d) {
  return {
    planned: d.time, expected: d.state === "cancelled" ? null : addTime(d.time, d.expectedDelay), delay_min: d.expectedDelay,
    train: d.train, platform: d.platform, destination: d.destination,
    state: d.state,                         // ok | risk | cancelled | partial
    ends_at: d.endsAt,                      // bei Teilausfall: letzter angefahrener Halt
    p_runs: r2(d.pRun), p_runs_range: d.range?.map(r2), confidence: d.confidence, confidence_note: d.confidenceNote,
    p_on_time: r2(d.pOnTime), late_limit_min: d.limit, arrival_planned: d.arrPlanned, arrival_expected: d.arrExpected,
    reasons: d.reasons.map((r) => r.text), notices: d.infos,
  };
}

async function callTool(name, args, ctx) {
  const stations = await ctx.stations();
  const station = resolveStation(stations, args.station);
  const dir = args.direction === "do" ? "do" : "ms";
  if (name === "list_stations") {
    return { stations: stations.map((s) => ({ id: s.id, name: s.name, lat: s.lat ?? null, lon: s.lon ?? null })) };
  }
  if (!["get_departures", "get_line_status", "get_history"].includes(name)) throw new ToolError(`Unbekanntes Werkzeug: ${name}`);
  const st = await ctx.status(station, dir, args.late_limit, resolveStation(stations, args.destination));
  const head = { station: st.station.name, destination: st.to?.name, direction: st.dir === "ms" ? "nach Münster" : "nach Dortmund", now: st.now,
    live_data_from: st.lastSeen, ...(st.error ? { warning: `Live-Daten gerade nicht abrufbar (${st.error}), letzter Stand.` } : {}) };
  if (name === "get_departures") {
    const n = Math.min(Math.max(Number(args.count) || 4, 1), 8);
    return {
      ...head,
      departures: st.departures.slice(0, n).map(departure),
      onboard: st.onboard.map((o) => ({
        departed: o.depTime, train: o.train, destination: o.destination, position: o.position,
        arrival_expected: o.eta, arrival_delay_min: o.etaDelay, ends_at: o.endsAt, p_reaches_destination: r2(o.pReach),
        p_on_time: r2(o.pOnTime), late_limit_min: o.limit, notices: o.infos,
      })),
      weather: st.weather,
    };
  }
  if (name === "get_line_status") {
    return {
      ...head,
      trains: st.traffic.map((t) => ({ train: t.train, direction: t.dir === "ms" ? "nach Münster" : "nach Dortmund",
        at: t.at, delay_min: t.delay, cancelled: !!t.cancelled, ends_early: !!t.partial })),
      today: { departed: st.basis.nToday, failed: st.basis.cToday },
      last_14_days: { trips: st.basis.last14.n, failed: st.basis.last14.c },
      weather: st.weather,
    };
  }
  const a = st.accuracy;
  return {
    ...head,
    trips_today: st.history.map((h) => ({ departed: h.time, train: h.train, outcome: h.outcome, ends_at: h.endsAt,
      departure_delay_min: h.delay, arrival_delay_min: h.arrDelay, arrived: h.arrived,
      predicted_p_runs_30min_before: r2(h.predicted), predicted_p_on_time_30min_before: r2(h.predictedOnTime) })),
    accuracy_60_days: {
      checked_predictions: a.n, brier_score: r2(a.brier),
      by_band: a.groups.filter((g) => g.n).map((g) => ({ predicted: g.label, avg_predicted: r2(g.avg), actually_ran: r2(g.ran / g.n), n: g.n })),
      failures_warned_30min_before: { failures: a.fails30, warned: a.warned30 },
      on_time: a.onTime,
    },
  };
}

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function handleMessage(msg, ctx) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(msg?.id, -32600, "Invalid Request");
  const { id, method, params = {} } = msg;
  if (id === undefined) return null;                       // Benachrichtigung (z. B. notifications/initialized)
  switch (method) {
    case "initialize": {
      const v = PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0];
      return rpcResult(id, { protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case "ping": return rpcResult(id, {});
    case "tools/list": return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      if (!TOOLS.some((t) => t.name === params.name)) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
      try {
        const out = await callTool(params.name, params.arguments ?? {}, ctx);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], structuredContent: out, isError: false });
      } catch (e) {
        if (!(e instanceof ToolError)) console.error("MCP:", e);
        return rpcResult(id, { content: [{ type: "text", text: e instanceof ToolError ? e.message : `Fehler: ${e.message}` }], isError: true });
      }
    }
    default: return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, accept, mcp-protocol-version, mcp-session-id, authorization",
  "access-control-expose-headers": "mcp-session-id",
};
const reply = (body, status = 200) => new Response(body == null ? null : JSON.stringify(body), {
  status, headers: { ...CORS, ...(body == null ? {} : { "content-type": "application/json" }), "cache-control": "no-store" },
});

/** ctx: { stations(): Promise<Station[]>, status(stationId, dir, lateLimit, toId): Promise<Status> } */
export async function handleMcp(req, ctx) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method === "GET") return reply(rpcError(null, -32000, "Kein SSE-Stream: dieser Server antwortet nur auf POST."), 405);
  if (req.method === "DELETE") return reply(null, 405);    // zustandslos: keine Sitzungen
  if (req.method !== "POST") return reply(rpcError(null, -32000, "Method not allowed"), 405);
  let body;
  try { body = await req.json(); } catch { return reply(rpcError(null, -32700, "Parse error"), 400); }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleMessage(m, ctx)))).filter(Boolean);
    return out.length ? reply(out) : reply(null, 202);
  }
  const out = await handleMessage(body, ctx);
  return out ? reply(out) : reply(null, 202);
}
