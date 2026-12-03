// Fragt die echte EFA-Auskunft ab (ohne Schlüssel) und zeigt, was die App daraus macht.
// node test/live-check.mjs [stationId]
import { d1 } from "./fake.mjs";
import { collect, status, lineStations, POLL_STATION } from "../src/core.js";
const fetchJson = async (p) => {
  const r = await fetch("https://efa.vrr.de/standard" + p, { headers: { Accept: "application/json", "User-Agent": "rb50-tracker" } });
  if (!r.ok) throw new Error(`EFA ${r.status}`);
  return r.json();
};
const db = d1();
const station = process.argv[2] ?? POLL_STATION;
console.log("Fahrten gefunden:", await collect(db, fetchJson, POLL_STATION));
if (station !== POLL_STATION) console.log("an", station, ":", await collect(db, fetchJson, station));
console.log("Linie:", (await lineStations(db)).map((s) => s.name).join(" → "));
const meta = (await db.prepare("SELECT value FROM meta WHERE key='lineIds'").first())?.value;
console.log("Linien-IDs:", meta);
console.log("Zweiter Abruf mit Linienfilter:", await collect(db, fetchJson, POLL_STATION));
const { results: fv } = await db.prepare("SELECT * FROM longdist ORDER BY d0").all();
console.log("Fernzüge über die Strecke:", fv.map((f) => `${f.train} ${f.dir} ${f.d0.slice(11)}→${f.a1.slice(11)}${f.a1e ? " (an " + f.a1e.slice(11) + ")" : ""}`).join(" | "));
for (const dir of ["ms", "do"]) {
  const s = await status(db, station, dir);
  console.log(`\n${s.station.name} – ${dir}`);
  for (const d of s.departures) console.log(`  ${d.time} Gl.${d.platform} ${d.train}  ${Math.round(d.pRun * 100)}%  ${d.state}  +${d.delay}  ${d.reasons.map((r) => r.text).join(" | ")}  ${d.infos.join(" | ")}`);
  console.log("  Zuglauf erste:", s.departures[0]?.timeline.map((t) => `${t.station.slice(0, 12)} ${t.time}${t.delay ? "+" + t.delay : ""}${t.cancelled ? " X" : ""}`).join(" · "));
}
