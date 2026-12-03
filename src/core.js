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
const TURN_MIN = 3;              // Mindestwendezeit am Endbahnhof
const OBSERVED_WINDOW = 15;      // Halt gilt als beobachtet, wenn Fahrt bis x min vorher gesehen wurde
const PRIOR_FAIL_IF_CONFLICT = 0.12; // verspäteter Zug auf demselben Gleis kurz vor/nach mir (wird gelernt)
const CONFLICT_WINDOW = 12;      // ± Minuten um meine Abfahrt, in denen ein anderer Zug stört
const CONFLICT_MIN_DELAY = 5;    // ab so viel Verspätung zählt der andere Zug als Störung
const CONFLICT_PRIOR_PUSH = 0.5; // Annahme: ich warte ca. halb so lange, wie der andere Zug zu spät ist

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
const minutes = (a, b) => (b - a) / 60000;
const iso2wall = (iso) => (iso ? fmt(berlinNow(new Date(iso))) : null);
const hhmm = (s) => s?.slice(11) ?? null;
const delayOf = (planned, est) => (planned && est ? Math.round(minutes(parseLocal(planned), parseLocal(est))) : null);

// ---------------------------------------------------------------- EFA

export function dmPath(stationId, lineIds = [], { arr = false, longDistance = false } = {}) {
  const q = new URLSearchParams({
    outputFormat: "rapidJSON", language: "de", mode: "direct", type_dm: "stop", name_dm: stationId,
    useRealtime: "1", limit: lineIds.length ? "30" : longDistance ? "16" : "60", itdDateTimeDepArr: arr ? "arr" : "dep",
    includeCompleteStopSeq: "1", useAllStops: "1", depType: "stopEvents",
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

async function getMeta(db, key) {
  return (await db.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first())?.value ?? null;
}
const setMeta = (db, key, value) =>
  db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value);

const rowToTrip = (r) => r && { ...r, stops: JSON.parse(r.stops), infos: JSON.parse(r.infos ?? "[]") };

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
  for (const obs of parsed) {
    const old = rowToTrip(await db.prepare("SELECT * FROM trips WHERE key = ?").bind(obs.key).first());
    if (old?.final) continue;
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
  writes.push(setMeta(db, `seen:${stationId}`, fmt(now)));
  // Stationsliste der Linie (Reihenfolge Dortmund -> Münster) aus einer vollständigen Fahrt
  const full = parsed.find((o) => o.dir === "ms" && /Dortmund/.test(o.stops[0].n) && /Münster/.test(o.stops.at(-1).n));
  if (full) {
    const t0 = parseLocal(sDep(full.stops[0])), tN = parseLocal(sDep(full.stops.at(-1)));
    writes.push(setMeta(db, "line", JSON.stringify(full.stops.map((s) => ({
      id: s.id, name: s.n, frac: Math.round((minutes(t0, parseLocal(sDep(s))) / minutes(t0, tN)) * 1000) / 1000,
    })))));
  }
  await db.batch(writes);
  if (stationId === POLL_STATION) {
    try { await collectLongDistance(db, fetchJson, now); } catch (e) { console.error("Fernzüge:", e.message); }
  }
  await finalize(db, now);
  return parsed.length;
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
const late = (s) => Math.max(delayOf(s.d, s.de) ?? delayOf(s.a, s.ae) ?? 0, 0);

/** Endet die Fahrt hinter Halt i vorzeitig? -> letzter angefahrener Halt */
export function endsEarly(trip, i) {
  for (let k = i + 1; k < trip.stops.length; k++) if (trip.stops[k].c) return trip.stops[k - 1].n;
  return null;
}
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

function stopOutcome(trip, i) {
  if (trip.stops[i].c || trip.cancelled) return "cancelled";
  return endsEarly(trip, i) ? "partial" : "ran";
}

/** Abgeschlossene Fahrten in Ergebnisse je Halt umwandeln (Grundlage der Statistik). */
async function finalize(db, now) {
  const { results } = await db.prepare("SELECT * FROM trips WHERE final = 0 AND last_arr < ?")
    .bind(fmt(addMin(now, -30))).all();
  const writes = [];
  for (const r of results) {
    const trip = rowToTrip(r);
    const inb = await inbound(db, trip);
    const line = await lineStations(db);
    const conf = new Map();
    for (const [i, s] of trip.stops.entries()) if (s.d) conf.set(i, (await conflicts(db, trip, i, line))[0] ?? null);
    trip.stops.forEach((s, i) => {
      if (!s.d) return;                                          // Endhalt: keine Abfahrt
      if (r.seen_at < fmt(addMin(parseLocal(s.d), -OBSERVED_WINDOW))) return; // nicht nah genug beobachtet
      const myAt = s.cAt ?? (trip.cancelled ? trip.c_at : null);
      // Signal zählt nur, wenn es bekannt war, bevor der Ausfall hier gemeldet wurde
      const before = (t) => (t && t <= s.d && (!myAt || t < myAt) ? 1 : 0);
      writes.push(db.prepare(
        `INSERT OR REPLACE INTO outcomes(trip, station, dir, dep, outcome, cancel_known_at, delay, sig_upstream, sig_inbound, conflict_delay)
         VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).bind(trip.key, s.id, trip.dir, s.d, stopOutcome(trip, i), myAt, late(s),
        before(upstreamCancel(trip, i)?.cAt), inb?.endCancelled ? before(inb.endCAt) : 0, conf.get(i)?.delay ?? 0));
    });
    writes.push(db.prepare("UPDATE trips SET final = 1 WHERE key = ?").bind(trip.key));
  }
  // alte Rohdaten aufräumen (Ergebnisse bleiben)
  writes.push(db.prepare("DELETE FROM trips WHERE final = 1 AND last_arr < ?").bind(fmt(addMin(now, -3 * 1440))));
  await db.batch(writes);
}

// ---------------------------------------------------------------- Schätzen

const dayGroup = (d) => (d.getUTCDay() === 0 ? "So" : d.getUTCDay() === 6 ? "Sa" : "Mo-Fr");
const odds = (p) => p / (1 - p);

function model(hist, now) {
  let wSum = 0, fSum = 0;
  const slots = new Map();
  const leads = [];
  const sig = { up: [0, 0], in: [0, 0], cf: [0, 0] };
  const push = { n: 0, sum: 0 };     // eigene Verspätung je Minute Verspätung des störenden Zuges
  for (const h of hist) {
    const hp = parseLocal(h.dep);
    const w = 0.5 ** (minutes(hp, now) / 1440 / HALF_LIFE_DAYS);
    const f = h.outcome === "ran" ? 0 : 1;
    wSum += w; fSum += w * f;
    const key = `${h.dep.slice(11)}|${dayGroup(hp)}`;
    const s = slots.get(key) ?? { w: 0, f: 0 };
    s.w += w; s.f += w * f; slots.set(key, s);
    if (h.outcome === "cancelled" && h.cancel_known_at) leads.push(minutes(parseLocal(h.cancel_known_at), hp));
    if (h.sig_upstream) { sig.up[0]++; sig.up[1] += f; }
    if (h.sig_inbound) { sig.in[0]++; sig.in[1] += f; }
    if (h.conflict_delay > 0) {
      sig.cf[0]++; sig.cf[1] += f;
      if (!f) { push.n++; push.sum += (h.delay ?? 0) / h.conflict_delay; }
    }
  }
  return {
    rLine: (fSum + PRIOR_FAIL * PRIOR_STRENGTH) / (wSum + PRIOR_STRENGTH), slots, leads,
    pUp: (sig.up[1] + PRIOR_FAIL_IF_UPSTREAM * SIGNAL_PRIOR_N) / (sig.up[0] + SIGNAL_PRIOR_N),
    pIn: (sig.in[1] + PRIOR_FAIL_IF_INBOUND * SIGNAL_PRIOR_N) / (sig.in[0] + SIGNAL_PRIOR_N),
    pConf: (sig.cf[1] + PRIOR_FAIL_IF_CONFLICT * SIGNAL_PRIOR_N) / (sig.cf[0] + SIGNAL_PRIOR_N),
    // wie viel der Verspätung des anderen Zuges bei mir ankommt (geschrumpft zur Annahme)
    pushRatio: Math.min(1, (push.sum + CONFLICT_PRIOR_PUSH * SIGNAL_PRIOR_N) / (push.n + SIGNAL_PRIOR_N)),
  };
}

async function predictOne(db, trip, i, m, today, now, fresh, line) {
  const s = trip.stops[i];
  const dest = DIRS[trip.dir].dest;
  const reasons = [];
  const timeline = trip.stops.map((x, k) => ({
    station: x.n, time: hhmm(x.d ?? x.a), delay: late(x) || null, cancelled: !!x.c, mine: k === i,
    past: addMin(parseLocal(sDep(x)), late(x)) < now,
  }));
  const delay = late(s);
  const base = { timeline, reasons, delay, expectedDelay: delay, endsAt: null, state: "ok", infos: trip.infos };

  if (s.c || trip.cancelled) {
    reasons.push({ level: "bad", text: `Ausfall hier gemeldet${s.cAt ? ` (seit ${hhmm(s.cAt)})` : ""}` });
    return { ...base, pRun: P_RUN_IF_CANCELLED, state: "cancelled" };
  }
  const end = endsEarly(trip, i);
  if (end) {
    reasons.push({ level: "bad", text: `Fährt nicht bis ${dest} – endet in ${end}` });
    return { ...base, pRun: P_RUN_IF_CANCELLED, state: "partial", endsAt: end };
  }

  const planned = parseLocal(s.d);
  const sl = m.slots.get(`${s.d.slice(11)}|${dayGroup(planned)}`) ?? { w: 0, f: 0 };
  const rSlot = (sl.f + SLOT_SHRINK * m.rLine) / (sl.w + SLOT_SHRINK);
  const others = today.filter((t) => t.trip !== trip.key);
  const rToday = (TODAY_STRENGTH * m.rLine + others.filter((t) => t.failed).length) / (TODAY_STRENGTH + others.length);
  const o = (odds(rSlot) * odds(rToday)) / odds(m.rLine);
  let p = o / (1 + o);
  let signal = false;

  const up = upstreamCancel(trip, i);
  if (up) {
    signal = true;
    p = Math.max(p, m.pUp);
    reasons.push({ level: "bad", text: `Fällt weiter vorn aus (${up.n}) – hier noch nicht gemeldet` });
  }
  const inb = await inbound(db, trip);
  if (inb?.endCancelled) {
    signal = true;
    p = Math.max(p, m.pIn);
    reasons.push({ level: "warn", text: `Gegenzug nach ${inb.endName} fällt aus – Fahrzeug fehlt evtl.` });
  } else if (inb?.pushDelay > 0) {
    reasons.push({ level: "warn", text: `Gegenzug kommt ${inb.arrDelay} min später in ${inb.endName} an → hier ca. +${inb.pushDelay} min` });
  }
  let expectedDelay = Math.max(delay, inb && !inb.endCancelled ? inb.pushDelay : 0);

  // Streckenlage: verspätete Züge auf demselben Gleis um meine Abfahrt herum
  const conf = await conflicts(db, trip, i, line);
  if (conf.length) {
    p = Math.max(p, m.pConf);     // kein harter Ausfall-Hinweis: Meldevorlauf (unten) wirkt weiter
    const c = conf[0];
    const wait = Math.round(c.delay * m.pushRatio);
    expectedDelay = Math.max(expectedDelay, wait);
    reasons.push({ level: "warn", text: `${c.train} (${c.kind}, +${c.delay} min) kommt gegen ${hhmm(c.at)} durch – kann deine Bahn aufhalten${wait > delay ? `, eher +${wait} min` : ""}` });
    for (const o of conf.slice(1)) reasons.push({ level: "info", text: `Außerdem auf der Strecke: ${o.train} +${o.delay} min` });
  }

  const left = minutes(now, planned);
  if (!signal && left > 0 && fresh) {
    const fPrior = Math.exp(-left / LEAD_PRIOR_TAU);
    const early = m.leads.filter((L) => L >= left).length;
    const f = (early + LEAD_PRIOR_N * fPrior) / (m.leads.length + LEAD_PRIOR_N);
    p = (p * (1 - f)) / (p * (1 - f) + (1 - p));
  }
  if (!fresh) reasons.push({ level: "warn", text: "Keine aktuellen Live-Daten – Schätzung nur aus der Statistik" });
  const overdue = minutes(addMin(planned, expectedDelay), now);
  if (overdue > 3) reasons.push({ level: "warn", text: `Seit ${Math.round(overdue)} min überfällig – keine neue Prognose` });
  if (delay >= 5) reasons.push({ level: "warn", text: `Verspätet: +${delay} min` });

  return { ...base, pRun: Math.min(Math.max(1 - p, 0.01), 0.99), expectedDelay, state: signal ? "risk" : "ok" };
}

export async function lineStations(db) {
  return JSON.parse((await getMeta(db, "line")) ?? "[]");
}

export async function status(db, stationId, dir, now = berlinNow(), limit = 8) {
  if (!DIRS[dir]) dir = "ms";
  const line = await lineStations(db);
  const st = line.find((s) => s.id === stationId) ?? line.find((s) => s.id === POLL_STATION)
    ?? { id: POLL_STATION, name: "Werne a. d. Lippe" };

  const { results: hist } = await db.prepare(
    `SELECT dep, outcome, cancel_known_at, delay, sig_upstream, sig_inbound, conflict_delay FROM outcomes
     WHERE station = ? AND dir = ? AND dep >= ? AND dep < ?`
  ).bind(st.id, dir, fmt(addMin(now, -HISTORY_DAYS * 1440)), fmt(now).slice(0, 10)).all();
  const m = model(hist, now);

  const { results: rows } = await db.prepare(
    "SELECT * FROM trips WHERE dir = ? AND first_dep BETWEEN ? AND ? ORDER BY first_dep"
  ).bind(dir, fmt(addMin(now, -TODAY_WINDOW_H * 60 - 120)), fmt(addMin(now, 12 * 60))).all();

  // heutige Lage an dieser Station: abgefahrene der letzten Stunden + bereits gemeldete Ausfälle
  const today = [], upcoming = [];
  for (const t of rows.map(rowToTrip)) {
    const i = t.stops.findIndex((s) => s.id === st.id);
    if (i < 0 || !t.stops[i].d) continue;
    const dep = parseLocal(t.stops[i].d);
    const failed = stopOutcome(t, i) !== "ran";
    if (dep < now && dep >= addMin(now, -TODAY_WINDOW_H * 60)) today.push({ trip: t.key, failed });
    else if (dep >= now && dep <= addMin(now, 120) && failed) today.push({ trip: t.key, failed: true });
    if (addMin(dep, late(t.stops[i])) >= addMin(now, -1)) upcoming.push([t, i]);
  }
  upcoming.sort((a, b) => (a[0].stops[a[1]].d < b[0].stops[b[1]].d ? -1 : 1));

  const seen = (await getMeta(db, `seen:${st.id}`)) ?? (await getMeta(db, `seen:${POLL_STATION}`));
  const fresh = !!seen && minutes(parseLocal(seen), now) <= 15;
  const departures = [];
  for (const [t, i] of upcoming.slice(0, limit)) {
    const s = t.stops[i];
    departures.push({
      planned: s.d, time: hhmm(s.d), train: `RB50 · ${t.train}`, platform: s.pl, destination: DIRS[dir].dest,
      ...(await predictOne(db, t, i, m, today, now, fresh, line)),
    });
  }

  const { results: [last14] } = await db.prepare(
    "SELECT COUNT(*) AS n, SUM(outcome != 'ran') AS c FROM outcomes WHERE station = ? AND dir = ? AND dep >= ?"
  ).bind(st.id, dir, fmt(addMin(now, -14 * 1440))).all();

  return {
    station: st, dir, now: fmt(now), lastSeen: seen,
    stations: line.length ? line : [st],
    dirs: Object.entries(DIRS).map(([id, d]) => ({ id, label: d.label })),
    departures,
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
            SUM(outcome = 'partial') AS p, AVG(CASE WHEN outcome = 'ran' THEN delay END) AS delay
     FROM outcomes WHERE station = ? AND dir = ? GROUP BY slot ORDER BY slot`
  ).bind(stationId ?? POLL_STATION, dir ?? "ms").all();
  return results;
}
