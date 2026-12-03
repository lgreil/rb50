// Prüft die Weiterverfolgung: eine Fahrt, die erst nach Werne "endet in Davensberg" meldet.
import { d1, fakeApi, simulate, makeClock } from "./fake.mjs";
import { status, parseLocal, fmt, POLL_STATION } from "../src/core.js";
const db = d1(), clock = makeClock(null), api = fakeApi(clock);
// passende Fahrt suchen (Richtung Münster, endet erst unterwegs)
let target;
for (let d = 11; d <= 20 && !target; d++) {
  for (let h = 7; h < 20 && !target; h++) {
    const start = parseLocal(`2026-12-${d} ${String(h).padStart(2, "0")}:35`);
    clock.set(start);
    await api.fetchJson(`/XML_DM_REQUEST?name_dm=${POLL_STATION}&itdDateTimeDepArr=dep&limit=40`);
    const t = api.trips.get(`ms${fmt(start)}`);
    if (t?.type === "lateEnd") target = t;
  }
}
const day = new Date(Date.UTC(target.start.getUTCFullYear(), target.start.getUTCMonth(), target.start.getUTCDate(), 4));
console.log("Fahrt:", target.train, "ab Dortmund", fmt(target.start), "– Meldung um", fmt(target.clt));
const werne = target.stops.find((s) => s.id === POLL_STATION).time;
const t1 = new Date(+werne + 2 * 60000), t2 = new Date(Math.max(+target.clt, +werne + (target.late + 2) * 60000) + 4 * 60000), t3 = new Date(+werne + 40 * 60000);
await simulate(db, api, clock, new Date(+day - 14 * 864e5), t1);
for (const [label, t] of [["kurz nach Abfahrt Werne", t1], ["nach der Meldung", t2], ["nach Ankunft", t3]]) {
  await simulate(db, api, clock, clock(), t);
  const s = await status(db, POLL_STATION, "ms", t);
  const row = await db.prepare("SELECT stops, final, seen_at FROM trips WHERE key = ?").bind(`${target.train}@${fmt(target.start).slice(0, 10)}`).first();
  if (process.env.DBG) console.log(row && JSON.parse(row.stops).map((x) => `${x.n.slice(0, 9)}:${x.c}`).join(" "), row?.final, row?.seen_at);
  const o = s.onboard.find((x) => x.train.endsWith(target.train));
  console.log(`\n${label} (${fmt(t)}):`, o ? `${o.position} | Ziel ${o.endsAt ? "ENDET IN " + o.endsAt + " (gemeldet " + o.endsKnownAt + ")" : o.destination} | an ${o.eta} | ${Math.round(o.pReach * 100)}%` : "nicht mehr angezeigt");
  console.log("  nächste Bahn:", s.departures[0]?.time, Math.round(s.departures[0]?.pRun * 100) + "%", s.departures[0]?.reasons.map((r) => r.text).join(" | "));
}
