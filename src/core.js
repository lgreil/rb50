// Kernlogik: RB50-Fahrten aus der öffentlichen EFA-Auskunft (VRR/DELFI) sammeln und für eine
// Einstiegsstation schätzen, ob die Bahn kommt und bis zum Ziel durchfährt.
// Eine Abfrage liefert pro Fahrt den kompletten Laufweg – so sieht man Ausfälle weiter vorn
// und Teilausfälle hinter der eigenen Station. Läuft im Cloudflare Worker und in Node (Tests).

export const LINE = "RB50";
export const DIRS = {
  ms: { label: "Richtung Münster", dest: "Münster", from: "do" },
  do: { label: "Richtung Dortmund", dest: "Dortmund", from: "ms" },
};
export const POLL_STATION = "de:05978:60001";   // Werne a. d. Lippe – sieht alle RB50-Fahrten
export const MUENSTER = "de:05515:41000";       // dort sieht man die Fernzüge, die ohne Halt über Werne fahren

// Modellparameter
const PRIOR_FAIL = 0.1;          // Annahme ohne Daten: 10 % fallen aus / fahren nicht durch
const PRIOR_LATE_PARTIAL = 0.02; // Annahme: 2 % enden vorzeitig, gemeldet erst nach der Abfahrt
const LATE_PARTIAL_N = 20;
const PRIOR_STRENGTH = 10;
const HALF_LIFE_DAYS = 14;
const HISTORY_DAYS = 90;
const SLOT_SHRINK = 5;
const TODAY_STRENGTH = 10;
const TODAY_WINDOW_H = 4;
const LEAD_PRIOR_TAU = 120;      // Annahme: Meldevorlauf ~ exp(-L/120 min)
const LEAD_PRIOR_N = 5;
const SIGNAL_PRIOR_N = 5;
const PRIOR_FAIL_IF_UPSTREAM = 0.6;
const PRIOR_FAIL_IF_INBOUND = 0.5;
const P_RUN_IF_CANCELLED = 0.03;
const Z = 1.28;                  // 80-%-Spanne für die Unsicherheit der Schätzung
const LOG_LEADS = [60, 30, 10];  // zu diesen Zeitpunkten vor Abfahrt wird die Prognose protokolliert
const CALIB_K = 20;              // so viele geprüfte Prognosen braucht ein Bereich, um halb zu zählen
const TURN_MIN = 3;              // Mindestwendezeit am Endbahnhof
const OBSERVED_WINDOW = 15;      // Halt gilt als beobachtet, wenn Fahrt bis x min vorher gesehen wurde
const PRIOR_FAIL_IF_CONFLICT = 0.12; // verspäteter Zug auf demselben Gleis kurz vor/nach mir (wird gelernt)
const CONFLICT_WINDOW = 12;      // ± Minuten um meine Abfahrt, in denen ein anderer Zug stört
const CONFLICT_MIN_DELAY = 5;    // ab so viel Verspätung zählt der andere Zug als Störung
const CONFLICT_PRIOR_PUSH = 0.25; // Annahme: ca. 1/4 der Verspätung des anderen Zuges kommt bei mir an (gemessen 0,1–0,26)
const CONFLICT_PRIOR_MIN = 100;  // Stärke der Annahme in Minuten Verspätung des anderen Zuges

// Pünktlichkeit am Ziel ("komme ich rechtzeitig an?"): Ankunft mit höchstens LATE_LIMIT min Verspätung
export const LATE_LIMIT = 30;
const LATE_LIMITS = [10, 15, 20, 30, 45, 60];
// Annahmen, bis genug eigene Daten da sind (werden durch die gemessene Verteilung ersetzt):
const priorArrTail = (x) => (x <= 0 ? 1 : Math.min(1, 0.35 * Math.exp(-x / 11)));   // P(Ankunft ≥ x min zu spät): 30 min ≈ 2 %
const priorGrowTail = (x) => (x <= 0 ? 1 - 0.15 * Math.exp(x / 2) : 0.3 * Math.exp(-x / 6)); // P(bis zum Ziel kommen ≥ x min dazu)
const TAIL_PRIOR_N = 15;
const LIVE_TAU = 45;             // so schnell (min vor Abfahrt) gewinnt die Live-Verspätung gegenüber der Statistik

// Wetter (Open-Meteo, Punkt bei Werne). Kategorien mit angenommenem Faktor auf die Ausfall-Odds,
// der mit wachsender Historie durch den gemessenen Wert ersetzt wird.
const WEATHER_URL = "https://api.open-meteo.com/v1/forecast?latitude=51.66&longitude=7.63"
  + "&hourly=temperature_2m,precipitation,snowfall,wind_gusts_10m&timezone=Europe%2FBerlin&past_days=2&forecast_days=2";
const WEATHER = [
  { key: "storm", label: (h) => `Sturmböen bis ${Math.round(h.g)} km/h`, test: (h) => h.g >= 60, or: 3 },
  { key: "snow", label: () => "Schnee oder Glätte", test: (h) => h.s > 0 || (h.t <= 0.5 && h.p > 0), or: 2.5 },
  { key: "frost", label: (h) => `Strenger Frost (${Math.round(h.t)} °C)`, test: (h) => h.t <= -5, or: 1.5 },
  { key: "heat", label: (h) => `Hitze (${Math.round(h.t)} °C)`, test: (h) => h.t >= 30, or: 1.5 },
  { key: "rain", label: (h) => `Starkregen (${h.p} mm/h)`, test: (h) => h.p >= 4, or: 1.5 },
];
const WEATHER_PRIOR_N = 8;

// ---------------------------------------------------------------- Zeit
// Intern: "Wanduhr"-Dates (UTC-Felder = Berliner Uhrzeit), gespeichert als 'YYYY-MM-DD HH:MM'.

const offsetCache = new Map();
function berlinOffset(d) {
  const key = d.toISOString().slice(0, 13);
  if (!offsetCache.has(key)) {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(d).map((x) => [x.type, x.value]));
    const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    offsetCache.set(key, wall - Math.floor(d.getTime() / 1000) * 1000);
  }
  return offsetCache.get(key);
}
export const berlinNow = (d = new Date()) => new Date(d.getTime() + berlinOffset(d));
const pad = (n) => String(n).padStart(2, "0");
export const fmt = (d) =>
  `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
export const parseLocal = (s) => new Date(s.replace(" ", "T") + ":00Z");
export const addMin = (d, m) => new Date(d.getTime() + m * 60000);
export const minutes = (a, b) => (b - a) / 60000;
const iso2wall = (iso) => (iso ? fmt(berlinNow(new Date(iso))) : null);
const hhmm = (s) => s?.slice(11) ?? null;
const addTime = (hm, min) => {
  if (!hm) return null;
  const [h, mm] = hm.split(":").map(Number), t = (((h * 60 + mm + min) % 1440) + 1440) % 1440;
  return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
};
const delayOf = (planned, est) => (planned && est ? Math.round(minutes(parseLocal(planned), parseLocal(est))) : null);

// ---------------------------------------------------------------- Wetter & Feiertage

/** Wetter stündlich holen (höchstens einmal pro Stunde) und die letzten Tage aufheben. */
export async function updateWeather(db, fetchJson, now) {
  const at = await getMeta(db, "weather_at");
  if (at && at > fmt(addMin(now, -60))) return;
  const d = await fetchJson(WEATHER_URL);
  const h = d?.hourly;
  if (!h?.time) return;
  const map = JSON.parse((await getMeta(db, "weather")) ?? "{}");
  h.time.forEach((t, i) => {
    map[t.replace("T", " ").slice(0, 13)] = {
      t: h.temperature_2m[i], p: h.precipitation[i], s: h.snowfall[i], g: h.wind_gusts_10m[i],
    };
  });
  const cutoff = fmt(addMin(now, -4 * 1440)).slice(0, 13);
  for (const k of Object.keys(map)) if (k < cutoff) delete map[k];
  await db.batch([setMeta(db, "weather", JSON.stringify(map)), setMeta(db, "weather_at", fmt(now))]);
}
const weatherAt = (map, wall) => map?.[wall.slice(0, 13)] ?? null;
/** Schlimmste zutreffende Wetterkategorie zu einer Stunde (oder null). */
export function weatherCategory(h) {
  if (!h) return null;
  const c = WEATHER.find((w) => w.test(h));
  return c ? { key: c.key, label: c.label(h) } : null;
}

/** Gesetzliche Feiertage NRW – zählen wie Sonntag. */
const holidayCache = new Map();
function holidays(year) {
  if (!holidayCache.has(year)) {
    const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
    const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
    const easter = Date.UTC(year, Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1);
    const rel = [-2, 1, 39, 50, 60].map((o) => fmt(new Date(easter + o * 864e5)).slice(0, 10));
    const fixed = ["01-01", "05-01", "10-03", "11-01", "12-25", "12-26"].map((x) => `${year}-${x}`);
    holidayCache.set(year, new Set([...rel, ...fixed]));
  }
  return holidayCache.get(year);
}
const isHoliday = (d) => holidays(d.getUTCFullYear()).has(fmt(d).slice(0, 10));

// ---------------------------------------------------------------- EFA

export function dmPath(stationId, lineIds = [], { arr = false, longDistance = false } = {}) {
  const q = new URLSearchParams({
    outputFormat: "rapidJSON", language: "de", mode: "direct", type_dm: "stop", name_dm: stationId,
    useRealtime: "1", limit: lineIds.length ? "30" : longDistance ? "16" : "60", itdDateTimeDepArr: arr ? "arr" : "dep",
    includeCompleteStopSeq: "1", useAllStops: "1", depType: "stopEvents", coordOutputFormat: "WGS84[dd.ddddd]",
  });
  for (const l of lineIds) q.append("line", l);
  if (longDistance) { q.set("includedMeans", "checkbox"); for (const m of [0, 14, 15, 16]) q.set(`inclMOT_${m}`, "1"); }
  return `/XML_DM_REQUEST?${q}`;
}

const isRB50 = (t) => !!t && (t.disassembledName === LINE || (t.number ?? "").replace(/\s/g, "") === LINE);
const stationIdOf = (loc) => (loc?.parent?.type === "stop" ? loc.parent.id : (loc?.id ?? "").split(":").slice(0, 3).join(":"));
const stationNameOf = (loc) => (loc?.parent?.type === "stop" ? loc.parent.name : loc?.name) ?? "?";
const isCancelled = (x) => !!(x?.isCancelled || (x?.realtimeStatus ?? []).some((s) => /CANCEL/i.test(s)));

function dirOf(t, stops) {
  // VRR-Konvention: ":R:" = Richtung Münster, ":H:" = Richtung Dortmund; sonst über den Laufweg
  if (/:R:/.test(t.id ?? "")) return "ms";
  if (/:H:/.test(t.id ?? "")) return "do";
  const first = stops[0]?.n ?? "", last = stops.at(-1)?.n ?? "";
  if (/Dortmund/.test(first) || /Münster/.test(last)) return "ms";
  if (/Münster/.test(first) || /Dortmund/.test(last)) return "do";
  return null;
}

/** Ein EFA-stopEvent -> Beobachtung einer ganzen Fahrt. */
export function parseEvent(e) {
  const t = e.transportation;
  if (!isRB50(t)) return null;
  const toStop = (loc, src = loc) => ({
    id: stationIdOf(loc), n: stationNameOf(loc),
    a: iso2wall(src.arrivalTimePlanned), d: iso2wall(src.departureTimePlanned),
    ae: iso2wall(src.arrivalTimeEstimated), de: iso2wall(src.departureTimeEstimated),
    c: isCancelled(src) ? 1 : 0,
    pl: loc.properties?.platformName ?? loc.properties?.platform ?? null,
    ll: (loc.parent?.type === "stop" && loc.parent.coord) || loc.coord || null,   // [lat, lon], nur für die Karte
  });
  const stops = [
    ...(e.previousLocations ?? []).map((l) => toStop(l)),
    toStop(e.location, e),
    ...(e.onwardLocations ?? []).map((l) => toStop(l)),
  ];
  const dir = dirOf(t, stops);
  if (!dir) return null;
  const first = stops[0].d ?? stops[0].a;
  const train = t.properties?.trainNumber ?? t.properties?.AVMSTripID ?? "?";
  const infos = [...new Set((e.infos ?? []).map((i) => i.subtitle || i.title || i.content)
    .filter(Boolean).map((s) => s.replace(/<[^>]+>/g, "").trim()).filter(Boolean))];
  const tripCancelled = isCancelled(e) && (e.realtimeStatus ?? []).some((s) => /TRIP/i.test(s));
  return { key: `${train}@${first.slice(0, 10)}`, dir, train, lineId: t.id, cancelled: tripCancelled ? 1 : 0, stops, infos };
}

/** Neue Beobachtung mit gespeichertem Stand zusammenführen (merkt sich, seit wann ein Ausfall bekannt ist). */
function merge(old, obs, now) {
  const byId = new Map((old?.stops ?? []).map((s) => [s.id, s]));
  const nowS = fmt(now);
  const stops = obs.stops.map((s) => {
    const c = s.c || obs.cancelled ? 1 : 0;
    return { ...s, c, cAt: c ? (byId.get(s.id)?.cAt ?? nowS) : null };
  });
  return { ...obs, stops, cAt: obs.cancelled ? (old?.c_at ?? nowS) : null };
}

// ---------------------------------------------------------------- Speicher

export async function getMeta(db, key) {
  return (await db.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first())?.value ?? null;
}
const setMeta = (db, key, value) =>
  db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value);

export const rowToTrip = (r) => r && { ...r, stops: JSON.parse(r.stops), infos: JSON.parse(r.infos ?? "[]") };

/** Abfahrtstafel einer Station abrufen und alle RB50-Fahrten speichern. */
export async function collect(db, fetchJson, stationId = POLL_STATION, now = berlinNow()) {
  let lineIds = JSON.parse((await getMeta(db, "lineIds")) ?? "[]");
  let data = await fetchJson(dmPath(stationId, lineIds));
  let events = (data?.stopEvents ?? []).filter((e) => isRB50(e.transportation));
  if (!events.length && lineIds.length) {
    // Linien-IDs wechseln z. B. zum Fahrplanwechsel -> neu ermitteln
    data = await fetchJson(dmPath(stationId));
    events = (data?.stopEvents ?? []).filter((e) => isRB50(e.transportation));
    lineIds = [];
  }
  const ids = [...new Set([...lineIds, ...events.map((e) => e.transportation.id)])].slice(-4);
  const writes = [setMeta(db, "lineIds", JSON.stringify(ids))];

  const parsed = events.map(parseEvent).filter(Boolean);
  await storeTrips(db, parsed, now, writes);
  writes.push(setMeta(db, `seen:${stationId}`, fmt(now)));
  // Stationsliste der Linie (Reihenfolge Dortmund -> Münster) aus einer vollständigen Fahrt
  const full = parsed.find((o) => o.dir === "ms" && /Dortmund/.test(o.stops[0].n) && /Münster/.test(o.stops.at(-1).n));
  if (full) {
    const t0 = parseLocal(sDep(full.stops[0])), tN = parseLocal(sDep(full.stops.at(-1)));
    writes.push(setMeta(db, "line", JSON.stringify(full.stops.map((s) => ({
      id: s.id, name: s.n, frac: Math.round((minutes(t0, parseLocal(sDep(s))) / minutes(t0, tN)) * 1000) / 1000,
      ...(s.ll ? { lat: s.ll[0], lon: s.ll[1] } : {}),
    })))));
  }
  // Koordinaten nachtragen, falls die gespeicherte Linie noch keine hat
  const ll = new Map(parsed.flatMap((o) => o.stops).filter((x) => x.ll).map((x) => [x.id, x.ll]));
  const stored = JSON.parse((await getMeta(db, "line")) ?? "[]");
  if (!full && stored.some((x) => x.lat == null && ll.has(x.id))) {
    writes.push(setMeta(db, "line", JSON.stringify(stored.map((x) =>
      x.lat == null && ll.has(x.id) ? { ...x, lat: ll.get(x.id)[0], lon: ll.get(x.id)[1] } : x))));
  }
  await db.batch(writes);
  if (stationId === POLL_STATION) {
    try { await followRunning(db, fetchJson, now, ids); } catch (e) { console.error("Verfolgen:", e.message); }
    try { await collectLongDistance(db, fetchJson, now); } catch (e) { console.error("Fernzüge:", e.message); }
    try { await updateWeather(db, fetchJson, now); } catch (e) { console.error("Wetter:", e.message); }
  }
  await finalize(db, now);
  if (stationId === POLL_STATION) {
    try { await logPredictions(db, now); } catch (e) { console.error("Prognose-Log:", e.message); }
  }
  return parsed.length;
}

/** Beobachtungen speichern (nur geänderte Fahrten werden neu geschrieben). */
async function storeTrips(db, parsed, now, writes) {
  for (const o of parsed) {
    const obs = { ...o, stops: o.stops.map(({ ll, ...x }) => x) };
    const old = rowToTrip(await db.prepare("SELECT * FROM trips WHERE key = ?").bind(obs.key).first());
    if (old?.final) continue;
    // Eine Abfahrtstafel weiter hinten kennt nicht alle früheren Halte: Bekanntes behalten
    if (old && obs.stops.length < old.stops.length) {
      const seen = new Set(obs.stops.map((x) => x.id));
      obs.stops = [...old.stops.filter((x) => !seen.has(x.id) && old.stops.indexOf(x) < old.stops.findIndex((y) => seen.has(y.id))), ...obs.stops];
    }
    const m = merge(old, obs, now);
    const first = m.stops[0], last = m.stops.at(-1);
    const stopsJson = JSON.stringify(m.stops), infosJson = JSON.stringify(m.infos);
    if (old && JSON.stringify(old.stops) === stopsJson && JSON.stringify(old.infos) === infosJson) {
      writes.push(db.prepare("UPDATE trips SET seen_at = ? WHERE key = ?").bind(fmt(now), m.key));
      continue;
    }
    writes.push(db.prepare(
      `INSERT INTO trips(key, dir, train, line_id, first_dep, last_arr, stops, cancelled, c_at, infos, seen_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(key) DO UPDATE SET stops=excluded.stops, cancelled=excluded.cancelled, c_at=excluded.c_at,
         infos=excluded.infos, seen_at=excluded.seen_at, last_arr=excluded.last_arr`
    ).bind(m.key, m.dir, m.train, m.lineId, first.d ?? first.a, last.a ?? last.d, stopsJson,
      m.cancelled, m.cAt, infosJson, fmt(now)));
  }
}

/**
 * Fahrten, die Werne schon verlassen haben, bis zur Ankunft weiterverfolgen: Für jede wird die
 * Tafel des nächsten Halts vor ihr abgefragt (am Endbahnhof die Ankunftstafel). So werden auch
 * Teilausfälle erkannt, die erst unterwegs gemeldet werden (z. B. "endet in Davensberg").
 */
async function followRunning(db, fetchJson, now, lineIds) {
  const { results } = await db.prepare(
    "SELECT key, stops FROM trips WHERE final = 0 AND first_dep <= ? AND last_arr >= ?"
  ).bind(fmt(now), fmt(addMin(now, -180))).all();   // auch stark verspätete Züge bis zur Ankunft (k < 0 = angekommen)
  const targets = new Map();
  for (const r of results) {
    const stops = JSON.parse(r.stops);
    const iPoll = stops.findIndex((x) => x.id === POLL_STATION);
    const k = stops.findIndex((x) => addMin(parseLocal(sDep(x)), late(x)) >= addMin(now, -2));
    if (k < 0 || k <= iPoll) continue;                       // noch vor Werne: dort sichtbar
    const arr = k === stops.length - 1;
    targets.set(`${stops[k].id}|${arr}`, { id: stops[k].id, arr });
  }
  const writes = [];
  for (const t of [...targets.values()].slice(0, 4)) {
    const data = await fetchJson(dmPath(t.id, lineIds, { arr: t.arr }));
    const parsed = (data?.stopEvents ?? []).filter((e) => isRB50(e.transportation)).map(parseEvent).filter(Boolean);
    await storeTrips(db, parsed, now, writes);
  }
  if (writes.length) await db.batch(writes);
}

/** Prognose für die nächsten Abfahrten in Werne festhalten, um sie später mit der Realität zu vergleichen. */
async function logPredictions(db, now) {
  const writes = [];
  for (const dir of Object.keys(DIRS)) {
    const st = await status(db, POLL_STATION, dir, now, 2);
    for (const d of st.departures) {
      const left = minutes(now, parseLocal(d.planned));
      const lead = LOG_LEADS.find((L) => left <= L && left > L - 10);
      if (lead == null) continue;
      writes.push(db.prepare(
        "INSERT OR IGNORE INTO predictions(trip, station, lead, p_raw, p_shown, p_ontime, at) VALUES (?,?,?,?,?,?,?)"
      ).bind(d.trip, POLL_STATION, lead, d.pRaw, d.pRun, d.pOnTime, fmt(now)));
    }
  }
  if (writes.length) await db.batch(writes);
}

/** Wie gut lagen frühere Prognosen? Liefert Kalibrierung (je 10-%-Bereich) und Kennzahlen. */
export async function accuracy(db, now = berlinNow(), days = 60) {
  const { results } = await db.prepare(
    `SELECT p.lead, p.p_raw, p.p_shown, p.p_ontime, o.outcome, o.arr_delay FROM predictions p
     JOIN outcomes o ON o.trip = p.trip AND o.station = p.station
     WHERE p.at >= ?`
  ).bind(fmt(addMin(now, -days * 1440))).all();
  const bins = Array.from({ length: 10 }, () => ({ n: 0, ran: 0 }));
  const shown = [
    { label: "unter 60 %", lo: 0, hi: 0.6 }, { label: "60–85 %", lo: 0.6, hi: 0.85 }, { label: "über 85 %", lo: 0.85, hi: 1.01 },
  ].map((b) => ({ ...b, n: 0, ran: 0, sum: 0 }));
  let brier = 0, fails = 0, warned = 0;
  const ot = { n: 0, brier: 0, late: 0, warned: 0, hit: 0 };   // Pünktlichkeits-Prognose (30 min vorher)
  for (const r of results) {
    if (r.lead === 30 && r.p_ontime != null && (r.outcome !== "ran" || r.arr_delay != null)) {
      const ok = r.outcome === "ran" && r.arr_delay <= LATE_LIMIT ? 1 : 0;
      ot.n++; ot.brier += (r.p_ontime - ok) ** 2; ot.hit += (r.p_ontime >= 0.6) === !!ok ? 1 : 0;
      if (!ok) { ot.late++; if (r.p_ontime < 0.6) ot.warned++; }
    }
    const ran = r.outcome === "ran" ? 1 : 0;
    const b = bins[Math.min(9, Math.floor(r.p_raw * 10))]; b.n++; b.ran += ran;
    const g = shown.find((x) => r.p_shown >= x.lo && r.p_shown < x.hi); g.n++; g.ran += ran; g.sum += r.p_shown;
    brier += (r.p_shown - ran) ** 2;
    if (r.lead === 30 && !ran) { fails++; if (r.p_shown < 0.6) warned++; }
  }
  return {
    n: results.length, brier: results.length ? brier / results.length : null,
    bins, groups: shown.map(({ label, n, ran, sum }) => ({ label, n, ran, avg: n ? sum / n : null })),
    fails30: fails, warned30: warned,
    onTime: { n: ot.n, hit: ot.hit, late: ot.late, warned: ot.warned, brier: ot.n ? ot.brier / ot.n : null },
  };
}

/** Selbstkorrektur: Modellwert in Richtung der tatsächlich beobachteten Quote dieses Bereichs schieben. */
function calibrate(pRun, calib) {
  const b = calib?.bins?.[Math.min(9, Math.floor(pRun * 10))];
  if (!b?.n) return pRun;
  return (b.ran + pRun * CALIB_K) / (b.n + CALIB_K);
}

/** Fernzüge, die ohne Halt zwischen Dortmund und Münster fahren (also über Lünen/Werne). */
export async function collectLongDistance(db, fetchJson, now = berlinNow()) {
  const writes = [];
  for (const arr of [false, true]) {
    const data = await fetchJson(dmPath(MUENSTER, [], { arr, longDistance: true }));
    for (const e of data?.stopEvents ?? []) {
      const t = e.transportation ?? {};
      if (isRB50(t)) continue;
      // Abfahrt in Münster -> nächster Halt Dortmund; Ankunft in Münster <- vorheriger Halt Dortmund
      const other = arr ? e.previousLocations?.at(-1) : e.onwardLocations?.[0];
      if (!other || !/^Dortmund Hbf/.test(stationNameOf(other))) continue;
      const dir = arr ? "ms" : "do";
      const from = arr ? other : e, to = arr ? e : other;
      const d0 = iso2wall(from.departureTimePlanned), a1 = iso2wall(to.arrivalTimePlanned);
      if (!d0 || !a1) continue;
      const train = (t.name ?? "").match(/^[A-Z]+ \d+/)?.[0] ?? `${t.properties?.trainType ?? "Fernzug"} ${t.number ?? ""}`.trim();
      writes.push(db.prepare(
        `INSERT INTO longdist(key, dir, train, d0, a1, d0e, a1e, cancelled, seen_at) VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET d0e=excluded.d0e, a1e=excluded.a1e, cancelled=excluded.cancelled, seen_at=excluded.seen_at`
      ).bind(`${train}@${d0}`, dir, train, d0, a1, iso2wall(from.departureTimeEstimated), iso2wall(to.arrivalTimeEstimated),
        isCancelled(e) ? 1 : 0, fmt(now)));
    }
  }
  writes.push(db.prepare("DELETE FROM longdist WHERE a1 < ?").bind(fmt(addMin(now, -3 * 1440))));
  await db.batch(writes);
}

/**
 * Andere Züge auf derselben Strecke, die um meine Abfahrt herum an meiner Station vorbeikommen:
 * Gegenzug der RB50 und Fernzüge (Durchfahrtszeit aus Dortmund/Münster interpoliert).
 */
async function conflicts(db, trip, i, line) {
  const me = trip.stops[i];
  const dep = parseLocal(me.d);
  const lo = fmt(addMin(dep, -CONFLICT_WINDOW - 60)), hi = fmt(addMin(dep, CONFLICT_WINDOW + 60));
  const out = [];
  const near = (planned, delay) => {
    const at = addMin(parseLocal(planned), delay);
    return Math.abs(minutes(dep, at)) <= CONFLICT_WINDOW && delay >= CONFLICT_MIN_DELAY ? at : null;
  };
  // Gegenzug RB50 an meiner Station
  const { results: opp } = await db.prepare(
    "SELECT key, train, stops FROM trips WHERE dir != ? AND first_dep BETWEEN ? AND ?"
  ).bind(trip.dir, fmt(addMin(dep, -120)), fmt(addMin(dep, 60))).all();
  for (const r of opp) {
    const s = JSON.parse(r.stops).find((x) => x.id === me.id);
    if (!s || s.c) continue;
    const d = late(s), at = near(sDep(s), d);
    if (at) out.push({ train: `RB50 ${r.train}`, delay: d, at: fmt(at), kind: "RB50 Gegenrichtung" });
  }
  // Fernzüge
  const frac = line.find((x) => x.id === me.id)?.frac;
  if (frac != null) {
    const { results: fv } = await db.prepare(
      "SELECT * FROM longdist WHERE d0 BETWEEN ? AND ? AND cancelled = 0"
    ).bind(lo, hi).all();
    for (const f of fv) {
      const f0 = f.dir === "ms" ? frac : 1 - frac;             // Anteil der Strecke ab Abfahrt
      const run = minutes(parseLocal(f.d0), parseLocal(f.a1));
      const planned = fmt(addMin(parseLocal(f.d0), Math.round(run * f0)));
      const dDep = Math.max(delayOf(f.d0, f.d0e) ?? 0, 0), dArr = Math.max(delayOf(f.a1, f.a1e) ?? 0, 0);
      const d = Math.round(dDep + (dArr - dDep) * f0);
      const at = near(planned, d);
      if (at) out.push({ train: f.train, delay: d, at: fmt(at), kind: f.dir === trip.dir ? "Fernzug gleiche Richtung" : "Fernzug Gegenrichtung" });
    }
  }
  return out.sort((a, b) => b.delay - a.delay);
}

// ---------------------------------------------------------------- Auswertung einer Fahrt

const sDep = (s) => s.d ?? s.a;
export const late = (s) => Math.max(delayOf(s.d, s.de) ?? delayOf(s.a, s.ae) ?? 0, 0);

/** Endet die Fahrt hinter Halt i vorzeitig, bevor sie Halt j (Standard: Endhalt) erreicht? -> letzter angefahrener Halt */
export function endsEarly(trip, i, j = trip.stops.length - 1) {
  for (let k = i + 1; k <= j; k++) if (trip.stops[k].c) return trip.stops[k - 1].n;
  return null;
}
/** Verspätung bei Ankunft am Ziel (Halt j, Standard: letzter Halt der Fahrt). */
const arrLate = (trip, j = trip.stops.length - 1) => late(trip.stops[j]);
export const arrAt = (trip, j = trip.stops.length - 1) => { const e = trip.stops[j]; return addMin(parseLocal(e.a ?? e.d), late(e)); };
/** Gemessene Ankunftsverspätung – nur wenn die Fahrt kurz vor Ankunft noch beobachtet wurde, sonst null. */
const arrObserved = (trip, seenAt) =>
  seenAt && seenAt >= fmt(addMin(arrAt(trip), -OBSERVED_WINDOW)) ? arrLate(trip) : null;
/**
 * Fährt eine Fahrt gar nicht bis zum Ziel (z. B. nur Lünen – Münster: die Auskunft lässt den Rest weg),
 * wird das Ziel als ausgefallener Halt angehängt -> sie erscheint als "endet in Lünen", nicht als "fährt bis Dortmund"
 */
export const withGoal = (t, to) => (t.stops.some((x) => x.id === to.id) ? t
  : { ...t, stops: [...t.stops, { id: to.id, n: to.name, a: t.stops.at(-1).a ?? t.stops.at(-1).d, c: 1, cAt: null, virt: 1 }] });
const upstreamCancel = (trip, i) => trip.stops.slice(0, i).find((s) => s.c) ?? null;

/** Gegenzug, der am Startbahnhof kurz vor Abfahrt ankommt (meist dasselbe Fahrzeug). */
async function inbound(db, trip) {
  const dep = parseLocal(trip.first_dep ?? sDep(trip.stops[0]));
  const r = await db.prepare(
    "SELECT * FROM trips WHERE dir != ? AND last_arr BETWEEN ? AND ? ORDER BY last_arr DESC LIMIT 1"
  ).bind(trip.dir, fmt(addMin(dep, -60)), fmt(addMin(dep, -TURN_MIN))).first();
  if (!r) return null;
  const t = rowToTrip(r);
  const end = t.stops.at(-1);
  const slack = minutes(parseLocal(end.a ?? end.d), dep) - TURN_MIN;
  const arrDelay = Math.max(delayOf(end.a, end.ae) ?? 0, 0);
  return { endCancelled: !!(end.c || t.cancelled), endCAt: end.cAt ?? t.c_at, arrDelay,
    pushDelay: Math.max(0, Math.round(arrDelay - slack)), endName: end.n };
}

/** Seit wann ist bekannt, dass die Fahrt hinter Halt i vorzeitig endet? */
const partialKnownAt = (trip, i) =>
  trip.stops.slice(i + 1).filter((x) => x.c && x.cAt).map((x) => x.cAt).sort()[0] ?? null;

export function stopOutcome(trip, i, j) {
  if (trip.stops[i].c || trip.cancelled) return "cancelled";
  return endsEarly(trip, i, j) ? "partial" : "ran";
}

/** Abgeschlossene Fahrten in Ergebnisse je Halt umwandeln (Grundlage der Statistik). */
async function finalize(db, now) {
  const { results } = await db.prepare("SELECT * FROM trips WHERE final = 0 AND last_arr < ?")
    .bind(fmt(addMin(now, -30))).all();
  const writes = [];
  for (const r of results) {
    const trip = rowToTrip(r);
    // verspätete Fahrt noch unterwegs: erst nach der tatsächlichen Ankunft abschließen (max. 3 h)
    if (arrAt(trip) > addMin(now, -10) && r.last_arr >= fmt(addMin(now, -180))) continue;
    const inb = await inbound(db, trip);
    const line = await lineStations(db);
    const wmap = JSON.parse((await getMeta(db, "weather")) ?? "{}");
    const conf = new Map();
    for (const [i, s] of trip.stops.entries()) if (s.d) conf.set(i, (await conflicts(db, trip, i, line))[0] ?? null);
    trip.stops.forEach((s, i) => {
      if (!s.d) return;                                          // Endhalt: keine Abfahrt
      if (r.seen_at < fmt(addMin(parseLocal(s.d), -OBSERVED_WINDOW))) return; // nicht nah genug beobachtet
      const myAt = s.cAt ?? (trip.cancelled ? trip.c_at : null);
      // Signal zählt nur, wenn es bekannt war, bevor der Ausfall hier gemeldet wurde
      const before = (t) => (t && t <= s.d && (!myAt || t < myAt) ? 1 : 0);
      writes.push(db.prepare(
        `INSERT OR REPLACE INTO outcomes(trip, station, dir, dep, outcome, cancel_known_at, delay, sig_upstream, sig_inbound, conflict_delay, weather, partial_known_at, arr_delay)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(trip.key, s.id, trip.dir, s.d, stopOutcome(trip, i), myAt, late(s),
        before(upstreamCancel(trip, i)?.cAt), inb?.endCancelled ? before(inb.endCAt) : 0, conf.get(i)?.delay ?? 0,
        weatherCategory(weatherAt(wmap, s.d))?.key ?? (weatherAt(wmap, s.d) ? "ok" : null),
        partialKnownAt(trip, i), stopOutcome(trip, i) === "ran" ? arrObserved(trip, r.seen_at) : null));
    });
    writes.push(db.prepare("UPDATE trips SET final = 1 WHERE key = ?").bind(trip.key));
  }
  // Ankunftsverspätung für ältere Ergebnisse nachtragen, solange die Rohdaten noch da sind
  const { results: miss } = await db.prepare(
    `SELECT DISTINCT o.trip, t.stops, t.seen_at FROM outcomes o JOIN trips t ON t.key = o.trip
     WHERE o.station = ? AND o.dir IN ('ms', 'do') AND o.dep >= ? AND o.arr_delay IS NULL AND o.outcome = 'ran' LIMIT 40`)
    .bind(POLL_STATION, fmt(addMin(now, -3 * 1440))).all();
  for (const r of miss) {
    const a = arrObserved({ stops: JSON.parse(r.stops) }, r.seen_at);
    if (a != null) writes.push(db.prepare("UPDATE outcomes SET arr_delay = ? WHERE trip = ? AND outcome = 'ran' AND arr_delay IS NULL")
      .bind(a, r.trip));
  }
  // alte Rohdaten aufräumen (Ergebnisse bleiben)
  writes.push(db.prepare("DELETE FROM trips WHERE final = 1 AND last_arr < ?").bind(fmt(addMin(now, -3 * 1440))));
  await db.batch(writes);
}

// ---------------------------------------------------------------- Schätzen

const dayGroup = (d) => (d.getUTCDay() === 0 || isHoliday(d) ? "So" : d.getUTCDay() === 6 ? "Sa" : "Mo-Fr");
const odds = (p) => p / (1 - p);

function model(hist, now) {
  let wSum = 0, fSum = 0;
  const slots = new Map();
  const leads = [];
  const sig = { up: [0, 0], in: [0, 0], cf: [0, 0] };
  // eigene Verspätung über dem Normalfall je Minute Verspätung des störenden Zuges
  const push = { w: 0, mine: 0, other: 0 }, calm = { w: 0, d: 0 };
  const wx = {};                     // Wetterkategorie -> [n, Ausfälle]
  let lateW = 0;                     // Teilausfälle, die erst nach der Abfahrt bekannt wurden
  const arr = [];                    // bis zum Ziel gefahren: Ankunftsverspätung und Zuwachs ab hier
  for (const h of hist) {
    const hp = parseLocal(h.dep);
    const w = 0.5 ** (minutes(hp, now) / 1440 / HALF_LIFE_DAYS);
    const f = h.outcome === "ran" ? 0 : 1;
    if (h.outcome === "partial" && (!h.partial_known_at || h.partial_known_at > h.dep)) lateW += w;
    wSum += w; fSum += w * f;
    const key = `${h.dep.slice(11)}|${dayGroup(hp)}`;
    if (h.outcome === "ran" && h.arr_delay != null) arr.push({ w, key, a: h.arr_delay, g: h.arr_delay - (h.delay ?? 0), wx: h.weather });
    const s = slots.get(key) ?? { w: 0, f: 0 };
    s.w += w; s.f += w * f; slots.set(key, s);
    if (h.outcome === "cancelled" && h.cancel_known_at) leads.push(minutes(parseLocal(h.cancel_known_at), hp));
    if (h.sig_upstream) { sig.up[0]++; sig.up[1] += f; }
    if (h.sig_inbound) { sig.in[0]++; sig.in[1] += f; }
    if (h.weather) { const x = (wx[h.weather] ??= [0, 0]); x[0]++; x[1] += f; }
    if (h.conflict_delay > 0) {
      sig.cf[0]++; sig.cf[1] += f;
      if (!f) { push.w += w; push.mine += w * (h.delay ?? 0); push.other += w * h.conflict_delay; }
    } else if (!f) { calm.w += w; calm.d += w * (h.delay ?? 0); }
  }
  const rLine = (fSum + PRIOR_FAIL * PRIOR_STRENGTH) / (wSum + PRIOR_STRENGTH);
  // Wetterfaktor als Odds-Verhältnis gegenüber "normalem" Wetter, Annahme -> gemessen
  const ok = wx.ok ?? [0, 0];
  const pOk = (ok[1] + rLine * WEATHER_PRIOR_N) / (ok[0] + WEATHER_PRIOR_N);
  const wxOr = Object.fromEntries(WEATHER.map((w) => {
    const [n, c] = wx[w.key] ?? [0, 0];
    const priorP = (odds(pOk) * w.or) / (1 + odds(pOk) * w.or);
    return [w.key, odds((c + priorP * WEATHER_PRIOR_N) / (n + WEATHER_PRIOR_N)) / odds(pOk)];
  }));
  return {
    rLine, slots, leads, wxOr, wLine: wSum, arr,
    lateRate: (lateW + PRIOR_LATE_PARTIAL * LATE_PARTIAL_N) / (wSum + LATE_PARTIAL_N), nUp: sig.up[0], nIn: sig.in[0], nConf: sig.cf[0],
    pUp: (sig.up[1] + PRIOR_FAIL_IF_UPSTREAM * SIGNAL_PRIOR_N) / (sig.up[0] + SIGNAL_PRIOR_N),
    pIn: (sig.in[1] + PRIOR_FAIL_IF_INBOUND * SIGNAL_PRIOR_N) / (sig.in[0] + SIGNAL_PRIOR_N),
    pConf: (sig.cf[1] + PRIOR_FAIL_IF_CONFLICT * SIGNAL_PRIOR_N) / (sig.cf[0] + SIGNAL_PRIOR_N),
    // wie viel der Verspätung des anderen Zuges bei mir ankommt: nur der Überschuss über die übliche
    // eigene Verspätung zählt (die hätte ich auch ohne den anderen Zug), geschrumpft zur Annahme
    pushRatio: Math.min(Math.max((push.mine - push.w * (calm.w ? calm.d / calm.w : 0) + CONFLICT_PRIOR_PUSH * CONFLICT_PRIOR_MIN)
      / (push.other + CONFLICT_PRIOR_MIN), 0), 1),
  };
}

// ---------------------------------------------------------------- Pünktlichkeit am Ziel

/** Gewichteter Anteil der Historie mit Wert ≥ x, zur Annahme hin geschrumpft. */
function tail(list, val, x, prior, n = TAIL_PRIOR_N) {
  let w = 0, hit = 0;
  for (const h of list) { w += h.w; if (val(h) >= x) hit += h.w; }
  return { p: (hit + prior(x) * n) / (w + n), n: w };
}

/** P(Ankunft am Ziel mehr als T min zu spät) aus der Statistik: Abfahrtszeit, heutige Lage, Wetter. */
function lateFromHistory(m, slotKey, T, todayLate, wcat) {
  const line = tail(m.arr, (h) => h.a, T + 1, priorArrTail).p;
  const sl = m.arr.filter((h) => h.key === slotKey);
  const slW = sl.reduce((a, h) => a + h.w, 0);
  const rSlot = (sl.reduce((a, h) => a + (h.a > T ? h.w : 0), 0) + SLOT_SHRINK * line) / (slW + SLOT_SHRINK);
  const rToday = (TODAY_STRENGTH * line + todayLate.filter((x) => x > T).length) / (TODAY_STRENGTH + todayLate.length);
  // Wetter: gleiche Annahme wie beim Ausfall, gelernt aus den eigenen Ankünften
  let wxOr = 1;
  if (wcat) {
    const ok = m.arr.filter((h) => h.wx === "ok"), bad = m.arr.filter((h) => h.wx === wcat.key);
    const wSum = (l) => l.reduce((a, h) => a + h.w, 0), wLate = (l) => wSum(l.filter((h) => h.a > T));
    const pOk = (wLate(ok) + line * WEATHER_PRIOR_N) / (wSum(ok) + WEATHER_PRIOR_N);
    const wor = WEATHER.find((w) => w.key === wcat.key)?.or ?? 1;
    const prior = (odds(pOk) * wor) / (1 + odds(pOk) * wor);
    wxOr = odds((wLate(bad) + prior * WEATHER_PRIOR_N) / (wSum(bad) + WEATHER_PRIOR_N)) / odds(pOk);
  }
  const clampP = (x) => Math.min(Math.max(x, 0.002), 0.998);
  const o = (odds(clampP(rSlot)) * odds(clampP(rToday))) / odds(clampP(line)) * wxOr;
  return { p: o / (1 + o), nSlot: slW, wxOr };
}

/** P(bis zum Ziel kommen noch mindestens x min Verspätung dazu), aus der eigenen Historie gelernt. */
const growTail = (m, x) => tail(m.arr, (h) => h.g, x, priorGrowTail).p;

/**
 * Pünktlich am Ziel = fährt bis zum Ziel × kommt mit höchstens T min Verspätung an.
 * Weit vor Abfahrt zählt die Statistik, kurz davor die Live-Verspätung plus typischer Zuwachs bis zum Ziel.
 */
function onTime(m, { pRun, slotKey, T, todayLate, wcat, delayNow, left }) {
  const hist = lateFromHistory(m, slotKey, T, todayLate, wcat);
  const live = growTail(m, T + 1 - delayNow);
  const lam = left > 0 ? 1 - Math.exp(-left / LIVE_TAU) : 0;
  const pLate = Math.max(live, lam * hist.p + (1 - lam) * live);
  return { pOnTime: Math.min(Math.max(pRun * (1 - pLate), 0.01), 0.99), pLate, delayNow, nArr: Math.round(m.arr.reduce((a, h) => a + h.w, 0)) };
}

async function predictOne(db, trip, i, j, dest, m, today, now, fresh, line, wmap, calib, T = LATE_LIMIT, todayLate = []) {
  const s = trip.stops[i];
  const reasons = [];
  const timeline = trip.stops.map((x, k) => ({
    station: x.n, time: x.virt ? null : hhmm(x.d ?? x.a), delay: late(x) || null, cancelled: !!x.c, mine: k === i, dest: k === j,
    past: addMin(parseLocal(sDep(x)), late(x)) < now,
  }));
  const delay = late(s);
  const base = { timeline, reasons, delay, expectedDelay: delay, endsAt: null, state: "ok", infos: trip.infos };
  const planned = parseLocal(s.d);
  const slotKey = `${s.d.slice(11)}|${dayGroup(planned)}`;
  const wcat = weatherCategory(weatherAt(wmap, s.d));
  const last = trip.stops[j];
  const arrPlanned = hhmm(last.a ?? last.d);
  const punct = (pRun, expectedDelay) => {
    const delayNow = Math.max(expectedDelay, late(last));
    const r = onTime(m, { pRun, slotKey, T, todayLate, wcat, delayNow, left: minutes(now, planned) });
    return { ...r, limit: T, arrPlanned, arrExpected: addTime(arrPlanned, delayNow) };
  };

  if (s.c || trip.cancelled) {
    reasons.push({ level: "bad", text: `Ausfall hier gemeldet${s.cAt ? ` (seit ${hhmm(s.cAt)})` : ""}` });
    return { ...base, pRun: P_RUN_IF_CANCELLED, pRaw: P_RUN_IF_CANCELLED, state: "cancelled", range: [0.01, 0.1], confidence: "hoch", confidenceNote: "offiziell gemeldet", ...punct(P_RUN_IF_CANCELLED, 0) };
  }
  const end = endsEarly(trip, i, j);
  if (end) {
    reasons.push({ level: "bad", text: `Fährt nicht bis ${dest} – endet in ${end}` });
    return { ...base, pRun: P_RUN_IF_CANCELLED, pRaw: P_RUN_IF_CANCELLED, state: "partial", endsAt: end, range: [0.01, 0.1], confidence: "hoch", confidenceNote: "offiziell gemeldet", ...punct(P_RUN_IF_CANCELLED, 0) };
  }

  const sl = m.slots.get(slotKey) ?? { w: 0, f: 0 };
  const rSlot = (sl.f + SLOT_SHRINK * m.rLine) / (sl.w + SLOT_SHRINK);
  const others = today.filter((t) => t.trip !== trip.key);
  const rToday = (TODAY_STRENGTH * m.rLine + others.filter((t) => t.failed).length) / (TODAY_STRENGTH + others.length);
  const o = (odds(rSlot) * odds(rToday)) / odds(m.rLine) * (wcat ? m.wxOr[wcat.key] : 1);
  const p0 = o / (1 + o);
  if (wcat) reasons.push({ level: m.wxOr[wcat.key] >= 1.3 ? "warn" : "info",
    text: `${wcat.label}${m.wxOr[wcat.key] >= 1.3 ? ` – Ausfallrisiko ca. ×${m.wxOr[wcat.key].toFixed(1)}` : ""}` });
  let signal = false;
  // Jeder Schritt wird auf Schätzung und Spannen-Grenzen angewendet (alle Schritte sind monoton)
  const steps = [];
  const sd = (p, n) => Math.sqrt((p * (1 - p)) / (n + 1));
  const floorTo = (pSig, n) => (x, bound) => Math.max(x, pSig + bound * Z * sd(pSig, n + SIGNAL_PRIOR_N));

  const up = upstreamCancel(trip, i);
  if (up) {
    signal = true;
    steps.push(floorTo(m.pUp, m.nUp));
    reasons.push({ level: "bad", text: `Fällt weiter vorn aus (${up.n}) – hier noch nicht gemeldet` });
  }
  const inb = await inbound(db, trip);
  if (inb?.endCancelled) {
    signal = true;
    steps.push(floorTo(m.pIn, m.nIn));
    reasons.push({ level: "warn", text: `Gegenzug nach ${inb.endName} fällt aus – Fahrzeug fehlt evtl.` });
  } else if (inb?.pushDelay > 0) {
    reasons.push({ level: "warn", text: `Gegenzug kommt ${inb.arrDelay} min später in ${inb.endName} an → hier ca. +${inb.pushDelay} min` });
  }
  let expectedDelay = Math.max(delay, inb && !inb.endCancelled ? inb.pushDelay : 0);

  // Streckenlage: verspätete Züge auf demselben Gleis um meine Abfahrt herum
  const conf = await conflicts(db, trip, i, line);
  if (conf.length) {
    steps.push(floorTo(m.pConf, m.nConf));   // kein harter Ausfall-Hinweis: Meldevorlauf (unten) wirkt weiter
    const c = conf[0];
    const wait = Math.round(c.delay * m.pushRatio);
    expectedDelay = Math.max(expectedDelay, wait);
    reasons.push({ level: "warn", text: `${c.train} (${c.kind}, +${c.delay} min) kommt gegen ${hhmm(c.at)} durch – kann deine Bahn aufhalten${wait > delay ? `, eher +${wait} min` : ""}` });
    for (const o of conf.slice(1)) reasons.push({ level: "info", text: `Außerdem auf der Strecke: ${o.train} +${o.delay} min` });
  }

  // Kurz vor Abfahrt nichts gemeldet -> Risiko sinkt (auch bei Warnsignalen: je näher die Abfahrt
  // ohne Ausfallmeldung, desto wahrscheinlicher fährt die Bahn doch)
  const left = minutes(now, planned);
  if (left > 0 && fresh) {
    const fPrior = Math.exp(-left / LEAD_PRIOR_TAU);
    const early = m.leads.filter((L) => L >= left).length;
    const f = (early + LEAD_PRIOR_N * fPrior) / (m.leads.length + LEAD_PRIOR_N);
    steps.push((x) => (x * (1 - f)) / (x * (1 - f) + (1 - x)));
  }
  const apply = (x, bound) => steps.reduce((v, fn) => fn(v, bound), x);

  // Unsicherheit: wie viele vergleichbare Fahrten stecken in der Grundschätzung?
  const nEff = sl.w + SLOT_SHRINK * Math.min(1, m.wLine / 30) + 2;
  const clamp = (x) => Math.min(Math.max(x, 0.005), 0.995);
  // Späte Teilausfälle (erst nach Abfahrt gemeldet) sind vorher unsichtbar: dieser Anteil wird
  // nicht durch "bisher nichts gemeldet" gesenkt, sondern am Ende wieder aufgeschlagen.
  const pLate = Math.min(m.lateRate, p0 * 0.9);
  const pc0 = (p0 - pLate) / (1 - pLate);
  const withLate = (x) => 1 - (1 - x) * (1 - pLate);
  const p = withLate(apply(pc0, 0));
  const pHi = withLate(apply(clamp(pc0 + Z * sd(p0, nEff)), 1));
  const pLo = withLate(apply(clamp(pc0 - Z * sd(p0, nEff)), -1));
  if (m.lateRate >= 0.03 && m.wLine >= 20) reasons.push({ level: "info",
    text: `${Math.round(m.lateRate * 100)} % der Fahrten enden unterwegs vorzeitig, gemeldet erst nach der Abfahrt` });
  const run = (x) => Math.min(Math.max(1 - x, 0.01), 0.99);
  const range = [run(pHi), run(pLo)];
  const nSlot = Math.round(sl.w);
  const confidenceNote = !fresh ? "keine aktuellen Live-Daten"
    : m.wLine < 20 ? "noch kaum Historie, vor allem Annahmen und Live-Meldungen"
    : nSlot < 3 ? "noch kaum Historie zu dieser Abfahrt"
    : `${nSlot} vergleichbare Fahrten${signal ? ", Live-Signal" : ""}`;

  if (!fresh) reasons.push({ level: "warn", text: "Keine aktuellen Live-Daten – Schätzung nur aus der Statistik" });
  const overdue = minutes(addMin(planned, expectedDelay), now);
  if (overdue > 3) reasons.push({ level: "warn", text: `Seit ${Math.round(overdue)} min überfällig – keine neue Prognose` });
  if (delay >= 5) reasons.push({ level: "warn", text: `Verspätet: +${delay} min` });

  // Selbstkorrektur aus dem Abgleich früherer Prognosen mit der Realität
  const pRaw = run(p);
  // Fahrten mit Live-Warnsignal nicht verschieben: dafür gibt es eigene gelernte Werte (pUp, pIn)
  const shift = (x) => (signal ? x : Math.min(Math.max(calibrate(x, calib), 0.01), 0.99));
  const pRun = shift(pRaw);
  const r2 = [Math.min(shift(range[0]), pRun), Math.max(shift(range[1]), pRun)];
  const width = r2[1] - r2[0];
  // Solange die Zahlen vor allem aus Annahmen stammen, nie "hoch" (bzw. "mittel") melden
  const cap = m.wLine < 20 ? 1 : nSlot < 3 ? 2 : 3;
  const byWidth = width <= 0.12 ? 3 : width <= 0.3 ? 2 : 1;
  const confidence = ["gering", "mittel", "hoch"][Math.min(fresh ? byWidth : 1, cap) - 1];
  const pt = punct(pRun, expectedDelay);
  if (pt.delayNow > T) reasons.push({ level: "bad", text: `Schon +${pt.delayNow} min – Ankunft ${dest} eher nach ${pt.arrExpected}` });
  return { ...base, pRun, pRaw, range: r2, confidence, confidenceNote, expectedDelay, state: signal ? "risk" : "ok", ...pt };
}

export async function lineStations(db) {
  return JSON.parse((await getMeta(db, "line")) ?? "[]");
}

export async function status(db, stationId, dir, now = berlinNow(), limit = 8, T = LATE_LIMIT, toId = null) {
  if (!DIRS[dir]) dir = "ms";
  if (!LATE_LIMITS.includes(T)) T = LATE_LIMIT;
  const line = await lineStations(db);
  const st = line.find((s) => s.id === stationId) ?? line.find((s) => s.id === POLL_STATION)
    ?? { id: POLL_STATION, name: "Werne a. d. Lippe" };
  // Ziel: frei wählbarer Halt (bestimmt die Richtung), sonst der Endhalt der Richtung
  const si = line.findIndex((s) => s.id === st.id);
  let to = toId && toId !== st.id ? line.find((s) => s.id === toId) : null;
  if (to && si >= 0) dir = line.indexOf(to) > si ? "ms" : "do"; else to = null;
  const endOf = (d) => (line.length ? (d === "ms" ? line.at(-1) : line[0]) : null);
  if (!to && endOf(dir)?.id === st.id) dir = dir === "ms" ? "do" : "ms";   // vom Endhalt aus gibt es nur eine Richtung
  const terminus = endOf(dir);
  to ??= terminus ?? { id: null, name: DIRS[dir].dest };
  const toEnd = !terminus || to.id === terminus.id;
  const dest = toEnd ? DIRS[dir].dest : to.name;
  const toGoal = (t) => (terminus ? withGoal(t, to) : t);
  const jOf = (t) => (!terminus ? t.stops.length - 1 : t.stops.findIndex((x) => x.id === to.id));

  const { results: hist } = await db.prepare(
    `SELECT dep, outcome, cancel_known_at, delay, sig_upstream, sig_inbound, conflict_delay, weather, partial_known_at, arr_delay FROM outcomes
     WHERE station = ? AND dir = ? AND dep >= ? AND dep < ?`
  ).bind(st.id, dir, fmt(addMin(now, -HISTORY_DAYS * 1440)), fmt(now).slice(0, 10)).all();
  const m = model(hist, now);

  const { results: rows } = await db.prepare(
    "SELECT * FROM trips WHERE dir = ? AND first_dep BETWEEN ? AND ? ORDER BY first_dep"
  ).bind(dir, fmt(addMin(now, -TODAY_WINDOW_H * 60 - 120)), fmt(addMin(now, 12 * 60))).all();

  // heutige Lage an dieser Station: abgefahrene der letzten Stunden + bereits gemeldete Ausfälle
  const today = [], upcoming = [], todayLate = [];
  for (const t of rows.map(rowToTrip).map(toGoal)) {
    const i = t.stops.findIndex((s) => s.id === st.id), j = jOf(t);
    if (i < 0 || !t.stops[i].d || j <= i) continue;
    const dep = parseLocal(t.stops[i].d);
    const failed = stopOutcome(t, i, j) !== "ran";
    if (dep < now && dep >= addMin(now, -TODAY_WINDOW_H * 60)) {
      today.push({ trip: t.key, failed });
      if (!failed) todayLate.push(arrLate(t, j));   // heutige Ankünfte (bzw. aktuelle Prognose) am Ziel
    }
    else if (dep >= now && dep <= addMin(now, 120) && failed) today.push({ trip: t.key, failed: true });
    if (addMin(dep, t.stops[i].c ? 0 : late(t.stops[i])) >= now) upcoming.push([t, i, j]);   // noch nicht abgefahren
  }
  upcoming.sort((a, b) => (a[0].stops[a[1]].d < b[0].stops[b[1]].d ? -1 : 1));

  const seen = (await getMeta(db, `seen:${st.id}`)) ?? (await getMeta(db, `seen:${POLL_STATION}`));
  const wmap = JSON.parse((await getMeta(db, "weather")) ?? "{}");
  const wNow = weatherAt(wmap, fmt(now));
  const calib = await accuracy(db, now);

  // Streckenlage: alle Züge, die gerade auf der Strecke unterwegs sind (RB50 beide Richtungen + Fernzüge)
  const traffic = [];
  const { results: running } = await db.prepare(
    "SELECT dir, train, stops FROM trips WHERE first_dep BETWEEN ? AND ? ORDER BY first_dep"
  ).bind(fmt(addMin(now, -70)), fmt(addMin(now, 20))).all();
  for (const r of running) {
    const stops = JSON.parse(r.stops);
    const cancelled = stops.every((x) => x.c);
    const partial = !cancelled && stops.some((x) => x.c);
    const next = stops.find((x) => addMin(parseLocal(sDep(x)), late(x)) >= now) ?? stops.at(-1);
    traffic.push({ train: `RB50 ${r.train}`, dir: r.dir, delay: late(next), cancelled, partial, at: next.n });
  }
  const { results: ld } = await db.prepare("SELECT * FROM longdist WHERE d0 BETWEEN ? AND ? ORDER BY d0")
    .bind(fmt(addMin(now, -35)), fmt(addMin(now, 15))).all();
  for (const f of ld) {
    traffic.push({ train: f.train, dir: f.dir, delay: Math.max(delayOf(f.d0, f.d0e) ?? 0, delayOf(f.a1, f.a1e) ?? 0, 0),
      cancelled: !!f.cancelled, at: f.dir === "ms" ? "Dortmund → Münster" : "Münster → Dortmund" });
  }
  const fresh = !!seen && minutes(parseLocal(seen), now) <= 15;
  const departures = [];
  for (const [t, i, j] of upcoming.slice(0, limit)) {
    const s = t.stops[i];
    departures.push({
      planned: s.d, time: hhmm(s.d), train: `RB50 · ${t.train}`, platform: s.pl, destination: dest,
      trip: t.key,
      ...(await predictOne(db, t, i, j, dest, m, today, now, fresh, line, wmap, calib, T, todayLate)),
    });
  }

  // Bahnen, die hier schon abgefahren, aber noch nicht am Ziel sind ("Deine Bahn ist unterwegs")
  const onboard = [];
  for (const t of rows.map(rowToTrip).map(toGoal)) {
    const i = t.stops.findIndex((x) => x.id === st.id), j = jOf(t);
    if (i < 0 || !t.stops[i].d || j <= i || t.stops[i].c || t.cancelled) continue;
    const gone = addMin(parseLocal(t.stops[i].d), late(t.stops[i]));
    if (gone >= now || minutes(gone, now) > 120) continue;      // noch nicht abgefahren: steht oben als "nächste Bahn"
    const end = endsEarly(t, i, j);
    const lastIdx = end ? t.stops.findIndex((x, k) => k > i && x.c) - 1 : j;
    const last = t.stops[lastIdx];
    const eta = addMin(parseLocal(last.a ?? last.d), late(last));
    if (minutes(eta, now) > 5) continue;                         // angekommen
    const k = t.stops.findIndex((x, n) => n > i && !x.c && addMin(parseLocal(sDep(x)), late(x)) >= now);
    const prev = k > 0 ? t.stops.slice(0, k).filter((x) => !x.c).at(-1) : null;
    const nextStop = k >= 0 ? t.stops[k] : null;
    const remaining = Math.max(0, minutes(now, eta)) / Math.max(1, minutes(gone, eta));
    onboard.push({
      key: t.key, train: `RB50 · ${t.train}`, depTime: hhmm(t.stops[i].d), destination: dest,
      endsAt: end, endsKnownAt: hhmm(partialKnownAt(t, i)),
      eta: fmt(eta).slice(11), etaDelay: late(last), arrPlanned: hhmm(last.a ?? last.d),
      position: !nextStop ? `in ${last.n}` : prev && prev.id !== nextStop.id && minutes(now, addMin(parseLocal(sDep(nextStop)), late(nextStop))) > 1
        ? `zwischen ${prev.n} und ${nextStop.n}` : `in ${nextStop.n}`,
      pReach: end ? 0 : 1 - m.lateRate * remaining,
      // pünktlich am Ziel: aktuelle Prognose + was auf der Reststrecke typischerweise noch dazukommt
      pOnTime: end ? 0 : Math.min(Math.max((1 - m.lateRate * remaining)
        * (1 - growTail(m, (T + 1 - late(last)) / Math.max(remaining, 0.15))), 0.01), 0.99),
      limit: T,
      seen: t.seen_at, infos: t.infos,
      timeline: t.stops.map((x, n) => ({ station: x.n, time: x.virt ? null : hhmm(x.d ?? x.a), delay: late(x) || null, cancelled: !!x.c,
        mine: n === i, dest: n === j, past: addMin(parseLocal(sDep(x)), late(x)) < now })),
    });
  }

  // Historie: heutige, schon abgefahrene Fahrten an dieser Station (mit der vorherigen Prognose)
  const history = [];
  const today0 = fmt(now).slice(0, 10);
  const { results: todays } = await db.prepare(
    "SELECT * FROM trips WHERE dir = ? AND first_dep BETWEEN ? AND ? ORDER BY first_dep"
  ).bind(dir, `${today0} 00:00`, fmt(now)).all();
  for (const t of todays.map(rowToTrip).map(toGoal)) {
    const i = t.stops.findIndex((x) => x.id === st.id), j = jOf(t);
    if (i < 0 || j <= i || !t.stops[i].d || !t.stops[i].d.startsWith(today0)) continue;
    const s = t.stops[i];
    if (addMin(parseLocal(s.d), s.c ? 0 : late(s)) >= now) continue;
    const pred = await db.prepare(
      "SELECT p_shown, p_ontime FROM predictions WHERE trip = ? AND station = ? ORDER BY ABS(lead - 30) LIMIT 1"
    ).bind(t.key, st.id).first();
    const outcome = stopOutcome(t, i, j);
    const lastIdx = outcome === "partial" ? t.stops.findIndex((x, k) => k > i && x.c) - 1 : j;
    const arrived = outcome !== "ran" || arrAt(t, j) < now;   // Pünktlichkeit erst nach Ankunft bewerten
    history.push({
      time: hhmm(s.d), train: t.train, delay: s.c ? null : late(s), outcome,
      endsAt: outcome === "partial" ? endsEarly(t, i, j) : null,
      arrDelay: outcome === "ran" ? late(t.stops[lastIdx]) : null,
      predicted: toEnd ? (pred?.p_shown ?? null) : null,   // protokolliert wird bis zum Endhalt
      arrived,
      onTime: !arrived ? null : outcome === "ran" ? late(t.stops[lastIdx]) <= T : false,
      predictedOnTime: arrived && toEnd && T === LATE_LIMIT ? (pred?.p_ontime ?? null) : null,   // protokolliert wird für 30 min
    });
  }
  history.reverse();

  // Karte: alle Züge auf der Strecke mit ihren Zeiten je Halt (die App rechnet die Position live aus)
  const mapTrains = [];
  const { results: live } = await db.prepare(
    "SELECT key, dir, train, stops, cancelled FROM trips WHERE first_dep <= ? AND last_arr >= ?"
  ).bind(fmt(addMin(now, 15)), fmt(addMin(now, -10))).all();
  const nextKey = upcoming[0]?.[0]?.key;
  const onboardKeys = new Set(onboard.map((o) => o.key));
  for (const r of live) {
    const stops = JSON.parse(r.stops);
    if (r.cancelled || stops.every((x) => x.c)) continue;
    mapTrains.push({
      kind: "rb", train: r.train, dir: r.dir, mine: r.key === nextKey || onboardKeys.has(r.key),
      delay: Math.max(...stops.map((x) => (x.c ? 0 : late(x)))), partial: stops.some((x) => x.c),
      pts: stops.filter((x) => !x.c).map((x) => ({ id: x.id, t: fmt(addMin(parseLocal(x.a ?? x.d), late(x))),
        ...(x.a && x.d ? { t2: fmt(addMin(parseLocal(x.d), late(x))) } : {}) })),
    });
  }
  const { results: fvLive } = await db.prepare(
    "SELECT * FROM longdist WHERE d0 <= ? AND a1 >= ? AND cancelled = 0"
  ).bind(fmt(addMin(now, 10)), fmt(addMin(now, -10))).all();
  const lineFirst = line[0]?.id, lineLast = line.at(-1)?.id;
  for (const f of fvLive) {
    const d0 = f.d0e ?? f.d0, a1 = f.a1e ?? f.a1;
    const [from, to] = f.dir === "ms" ? [lineFirst, lineLast] : [lineLast, lineFirst];
    mapTrains.push({ kind: "fv", train: f.train, dir: f.dir, delay: Math.max(delayOf(f.a1, f.a1e) ?? 0, delayOf(f.d0, f.d0e) ?? 0, 0),
      pts: [{ id: from, t: d0 }, { id: to, t: a1 }] });
  }

  const { results: [last14] } = await db.prepare(
    "SELECT COUNT(*) AS n, SUM(outcome != 'ran') AS c FROM outcomes WHERE station = ? AND dir = ? AND dep >= ?"
  ).bind(st.id, dir, fmt(addMin(now, -14 * 1440))).all();

  return {
    station: st, to: { id: to.id, name: to.name }, toEnd, dir, now: fmt(now), lastSeen: seen,
    weather: wNow && { temp: wNow.t, gusts: wNow.g, precip: wNow.p, snow: wNow.s, alert: weatherCategory(wNow)?.label ?? null },
    stations: line.length ? line : [st],
    dirs: Object.entries(DIRS).map(([id, d]) => ({ id, label: d.label })),
    departures,
    traffic, onboard, history, map: { trains: mapTrains }, lateLimit: T, lateLimits: LATE_LIMITS,
    accuracy: { n: calib.n, brier: calib.brier, groups: calib.groups, fails30: calib.fails30, warned30: calib.warned30, onTime: calib.onTime },
    basis: {
      nHist: hist.length, rLine: m.rLine, pUp: m.pUp, pIn: m.pIn, pConf: m.pConf, pushRatio: m.pushRatio,
      nToday: today.length, cToday: today.filter((t) => t.failed).length,
      last14: { n: last14?.n ?? 0, c: last14?.c ?? 0 },
    },
  };
}

export async function slotStats(db, stationId, dir) {
  const { results } = await db.prepare(
    `SELECT substr(dep, 12, 5) AS slot, COUNT(*) AS n, SUM(outcome = 'cancelled') AS c,
            SUM(outcome = 'partial') AS p, AVG(CASE WHEN outcome = 'ran' THEN delay END) AS delay, MAX(dep) AS last
     FROM outcomes WHERE station = ? AND dir = ? GROUP BY slot ORDER BY slot`
  ).bind(stationId ?? POLL_STATION, dir ?? "ms").all();
  return results;
}
