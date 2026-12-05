// Test-Hilfen: D1-Ersatz auf node:sqlite und eine simulierte EFA-Abfahrtstafel
// (rapidJSON wie efa.vrr.de) mit Teilausfällen und Fahrzeugumläufen.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fmt, collect } from "../src/core.js";

export function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const wrap = (sql, args = []) => ({
    bind: (...a) => wrap(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => ({ meta: { changes: db.prepare(sql).run(...args).changes } }),
  });
  return { prepare: (sql) => wrap(sql), batch: async (st) => { for (const s of st) await s.run(); } };
}

// echte Halte der RB50 (IDs aus der EFA), Fahrzeit ab Dortmund in Minuten
export const STATIONS = [
  ["de:05913:131", "Dortmund Hbf", 0, 51.5172, 7.4595], ["de:05913:274", "Dortmund Kirchderne Bf", 5, 51.5453, 7.5112],
  ["de:05913:114", "Dortmund Derne Bf", 8, 51.5671, 7.5274], ["de:05978:11213", "Preußen", 11, 51.5882, 7.5397],
  ["de:05978:16135", "Lünen Hbf", 15, 51.6171, 7.5295], ["de:05978:60001", "Werne a. d. Lippe", 20, 51.6703, 7.6229],
  ["de:05558:15733", "Capelle (Westf)", 26, 51.7353, 7.6111], ["de:05558:16014", "Ascheberg (Westf)", 30, 51.7830, 7.6008],
  ["de:05558:62124", "Davensberg", 35, 51.8179, 7.5985], ["de:05515:47600", "Münster-Amelsbüren", 40, 51.8837, 7.5989],
  ["de:05515:41000", "Münster (Westf) Hbf", 51, 51.9567, 7.6344],
].map(([id, name, off, lat, lon]) => ({ id, name, off, lat, lon }));
const RUN = 51;
const addMin = (d, m) => new Date(+d + m * 60000);
const isoUtc = (wall) => new Date(+wall - 3600e3).toISOString().replace(".000", ""); // Winterzeit
function hash(str) {
  let h = 2166136261;
  for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return ((h >>> 0) % 100000) / 100000;
}

// Wetter: an manchen Tagen Sturm (nachmittags) oder Schnee (morgens)
export function fakeWeather(wall) {
  const day = wall.getUTCDate(), h = wall.getUTCHours();
  const storm = day % 7 === 3 && h >= 10 && h <= 18;
  const snow = day % 9 === 5 && h <= 10;
  return { t: snow ? -1 : 6, p: snow ? 0.8 : 0.1, s: snow ? 0.5 : 0, g: storm ? 75 : 20 };
}

export function fakeApi(clock, { lineIds = ["ddb:90E50: :R:j26", "ddb:90E50: :H:j26"] } = {}) {
  const trips = new Map();
  // ICE ohne Halt: Dortmund :25 -> Münster :54 und Münster :02 -> Dortmund :32
  function ice(dir, hourStart) {
    const d0 = addMin(hourStart, dir === "ms" ? 25 : 2);
    const key = `ice${dir}${fmt(d0)}`;
    const r = (salt) => hash(key + salt);
    const delay = r("d") < 0.25 ? 5 + Math.floor(r("m") * 25) : 0;
    return { dir, d0, a1: addMin(d0, dir === "ms" ? 29 : 30), delay, nr: String(600 + d0.getUTCHours() * 2 + (dir === "ms" ? 0 : 1)) };
  }
  // Richtung Münster ab Dortmund :35, Richtung Dortmund ab Münster :34 (stündlich)
  function trip(dir, start, depth = 0) {
    const key = `${dir}${fmt(start)}`;
    if (trips.has(key)) return trips.get(key);
    const r = (salt) => hash(key + salt);
    let rate = 0.08;
    if (dir === "ms" && fmt(start).slice(11) === "06:35") rate = 0.35;   // Problemzug
    if (start.getUTCDate() % 4 === 0) rate = 0.4;                          // Störungstag
    const wx = fakeWeather(addMin(start, 20));
    if (wx.g >= 60) rate += 0.3;                                           // Sturm
    if (wx.s > 0) rate += 0.15;                                            // Schnee
    let fail = r("f") < rate;
    if (depth < 3) { // Fahrzeugumlauf: Gegenzug kommt 9 bzw. 8 min vorher an
      const inb = trip(dir === "ms" ? "do" : "ms", addMin(start, dir === "ms" ? -RUN - 10 : -RUN - 8), depth + 1);
      if (inb.type === "full" && r("u") < 0.7) fail = true;
    }
    // ICE Richtung Münster fährt 10 min vor der RB50 los; verspätet blockiert er sie
    let iceLate = 0;
    if (dir === "ms") {
      const h = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate(), start.getUTCHours()));
      const i = ice("ms", h);
      if (i.delay >= 7) { iceLate = Math.round(i.delay * 0.6); if (r("i") < 0.15) fail = true; }
    }
    let type = !fail ? null : r("t") < 0.6 ? "full" : r("t") < 0.8 ? "end" : "start";
    if (!type && r("z") < 0.07) type = "lateEnd";   // endet unterwegs (Davensberg/Derne), gemeldet erst nach Werne
    const order = dir === "ms" ? STATIONS : [...STATIONS].reverse();
    const n = order.length;
    const t = {
      key, dir, type, start,
      train: String(89900 + start.getUTCHours() * 2 + (dir === "ms" ? 0 : 1)),
      clt: type === "lateEnd" ? addMin(start, (dir === "ms" ? 20 : RUN - 20) + 4)
        : addMin(start, -[5, 20, 90, 300][Math.floor(r("l") * 4)]),
      late: Math.max(r("d") < 0.25 ? Math.floor(r("m") * 15) : r("d") > 0.97 ? 25 + Math.floor(r("m") * 30) : 0, iceLate),
      // Verspätung wächst unterwegs (Kreuzungen, Signalstörung): meist kaum, manchmal deutlich
      grow: r("g") < 0.12 ? 5 + Math.floor(r("h") * 25) : Math.floor(r("h") * 3),
      stops: order.map((s, i) => ({ ...s, i, time: addMin(start, dir === "ms" ? s.off : RUN - s.off),
        cancelled: type === "full" || (type === "end" && i >= n - 3) || (type === "start" && i < 3)
          || (type === "lateEnd" && i >= n - 2) })),
    };
    trips.set(key, t);
    return t;
  }
  function tripsOfDay(day) {
    const out = [];
    for (let h = 4; h <= 23; h++) {
      out.push(trip("ms", new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, 35))));
      out.push(trip("do", new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, 34))));
    }
    return out;
  }
  // Verspätung an Halt i; für noch nicht erreichte Halte wird die aktuelle Verspätung fortgeschrieben
  const accLate = (t, i) => t.late + Math.round((t.grow * i) / (t.stops.length - 1));
  const lateAt = (t, s, now) => {
    let cur = t.late;
    for (const x of t.stops) if (addMin(x.time, accLate(t, x.i)) <= now) cur = accLate(t, x.i);
    return addMin(s.time, accLate(t, s.i)) <= now ? accLate(t, s.i) : cur;
  };
  const loc = (s, t, known, self = false) => {
    const c = known && s.cancelled;
    const d = lateAt(t, s, clock());
    const est = d && !c ? isoUtc(addMin(s.time, d)) : undefined;
    const first = s.i === 0, last = s.i === t.stops.length - 1;
    const o = {
      id: `${s.id}:91:2`, name: s.name, type: "platform",
      parent: { id: s.id, name: s.name, type: "stop", coord: [s.lat, s.lon] }, properties: { platformName: "2" },
    };
    const times = {
      ...(first ? {} : { arrivalTimePlanned: isoUtc(s.time), ...(est && { arrivalTimeEstimated: est }) }),
      ...(last ? {} : { departureTimePlanned: isoUtc(s.time), ...(est && { departureTimeEstimated: est }) }),
      ...(c ? { isCancelled: true } : {}),
    };
    return self ? { o, times } : { ...o, ...times };
  };

  const fetchJson = async (path) => {
    const now = clock();
    if (path.startsWith("https://api.open-meteo.com")) {
      const time = [], cols = { temperature_2m: [], precipitation: [], snowfall: [], wind_gusts_10m: [] };
      const start = new Date(Math.floor(+now / 864e5) * 864e5 - 2 * 864e5);
      for (let i = 0; i < 96; i++) {
        const t = addMin(start, i * 60), w = fakeWeather(t);
        time.push(fmt(t).replace(" ", "T"));
        cols.temperature_2m.push(w.t); cols.precipitation.push(w.p); cols.snowfall.push(w.s); cols.wind_gusts_10m.push(w.g);
      }
      return { hourly: { time, ...cols } };
    }
    const q = new URLSearchParams(path.split("?")[1]);
    const stationId = q.get("name_dm");
    const lines = q.getAll("line");
    if (q.get("includedMeans")) {                                    // Fernzüge in Münster
      const arr = q.get("itdDateTimeDepArr") === "arr";
      const evs = [];
      for (let h = -2; h <= 6; h++) {
        const base = new Date(Math.floor(+now / 3600e3) * 3600e3 + h * 3600e3);
        const f = ice(arr ? "ms" : "do", base);
        const t = arr ? f.a1 : f.d0;
        if (addMin(t, f.delay) < now) continue;
        const dort = { id: "de:05913:131:1:1", name: "Dortmund Hbf", parent: { id: "de:05913:131", name: "Dortmund Hbf", type: "stop" } };
        const tr = { name: `ICE ${f.nr} InterCityExpress`, number: f.nr, product: { class: 16 } };
        evs.push(arr
          ? { location: {}, arrivalTimePlanned: isoUtc(f.a1), ...(f.delay && { arrivalTimeEstimated: isoUtc(addMin(f.a1, f.delay)) }), transportation: tr,
              previousLocations: [{ ...dort, departureTimePlanned: isoUtc(f.d0), ...(f.delay && { departureTimeEstimated: isoUtc(addMin(f.d0, f.delay)) }) }] }
          : { location: {}, departureTimePlanned: isoUtc(f.d0), ...(f.delay && { departureTimeEstimated: isoUtc(addMin(f.d0, f.delay)) }), transportation: tr,
              onwardLocations: [{ ...dort, arrivalTimePlanned: isoUtc(f.a1), ...(f.delay && { arrivalTimeEstimated: isoUtc(addMin(f.a1, f.delay)) }) }] });
      }
      return { stopEvents: evs };
    }
    const events = [];
    for (const t of [...tripsOfDay(addMin(now, -1440)), ...tripsOfDay(now), ...tripsOfDay(addMin(now, 1440))]) {
      const k = t.stops.findIndex((s) => s.id === stationId);
      const s = t.stops[k];
      const arrMode = q.get("itdDateTimeDepArr") === "arr";
      if (arrMode ? k === 0 : k === t.stops.length - 1) continue;      // Ankunfts- bzw. Abfahrtstafel
      const shown = addMin(s.time, lateAt(t, s, now));
      if (shown < now || s.time - now > 10 * 3600e3) continue;
      const known = t.type && t.clt <= now;
      const lineId = t.dir === "ms" ? lineIds[0] : lineIds[1];
      if (lines.length && !lines.includes(lineId)) continue;
      const self = loc(s, t, known, true);
      events.push({
        location: self.o, ...self.times,
        realtimeStatus: known && t.type === "full" ? ["TRIP_CANCELLED"] : ["MONITORED"],
        isRealtimeControlled: true,
        transportation: {
          id: lineId, name: "Regionalzug RB 50", disassembledName: "RB50", number: "RB 50",
          destination: { name: t.dir === "ms" ? "Münster (Westf) Hbf" : "Dortmund Hbf" },
          properties: { trainNumber: t.train },
        },
        previousLocations: t.stops.slice(0, k).map((x) => loc(x, t, known)),
        onwardLocations: t.stops.slice(k + 1).map((x) => loc(x, t, known)),
        infos: known ? [{ subtitle: t.type === "full" ? "Zugausfall wegen kurzfristigen Personalausfalls"
          : t.type === "lateEnd" ? "Zug endet heute vorzeitig wegen einer Signalstörung" : "Teilausfall wegen Personalausfall" }] : [],
      });
    }
    events.sort((a, b) => (a.departureTimePlanned < b.departureTimePlanned ? -1 : 1));
    // ohne Linienfilter: ein Bus dazwischen, wie in echt
    if (!lines.length) events.push({ transportation: { id: "vgm:50215: :H:k36", number: "215", disassembledName: "215" }, location: {} });
    return { stopEvents: events.slice(0, +(q.get("limit") ?? 40)) };
  };
  return { fetchJson, trips };
}

export async function simulate(db, api, clock, from, to, stepMin = 5) {
  for (let t = from; t < to; t = addMin(t, stepMin)) {
    clock.set(t);
    if (t.getUTCHours() >= 4) await collect(db, api.fetchJson, undefined, t);
  }
}
export function makeClock(start) {
  let now = start;
  const f = () => now; f.set = (t) => (now = t); return f;
}
