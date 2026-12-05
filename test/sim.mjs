// Simuliert 4 Wochen RB50 (Abfrage alle 5 min in Werne) und zeigt die Schätzung für Werne.
// node test/sim.mjs "2026-12-04 07:20"
import { d1, fakeApi, simulate, makeClock } from "./fake.mjs";
import { status, slotStats, parseLocal, POLL_STATION } from "../src/core.js";
const db = d1();
const clock = makeClock(null);
const api = fakeApi(clock);
const end = parseLocal(process.argv[2] ?? "2026-12-03 07:20");
const t0 = Date.now();
await simulate(db, api, clock, new Date(+end - 28 * 864e5), end);
console.log(`Simulation: ${((Date.now() - t0) / 1000).toFixed(1)} s`);
for (const dir of ["ms", "do"]) {
  const s = await status(db, POLL_STATION, dir, clock());
  const b = s.basis;
  console.log(`\n${s.station.name} ${dir}  Stand ${s.now}  Basis ${b.nHist}  heute ${b.cToday}/${b.nToday}  rLine ${(b.rLine * 100).toFixed(0)}%  pUp ${(b.pUp * 100).toFixed(0)}%  pIn ${(b.pIn * 100).toFixed(0)}%  pConf ${(b.pConf * 100).toFixed(0)}%  push ${b.pushRatio.toFixed(2)}  Wetter ${JSON.stringify(s.weather)}`);
  for (const d of s.departures) {
    const truth = [...api.trips.values()].find((t) => t.train === d.train.split("· ")[1] && t.stops.some((x) => fmt(x.time) === d.planned));
    console.log(`  ${d.time} ${d.train.padEnd(14)} ${String(Math.round(d.pRun * 100)).padStart(3)}% [${Math.round(d.range[0]*100)}–${Math.round(d.range[1]*100)} ${d.confidence}]  pünktl ${String(Math.round(d.pOnTime * 100)).padStart(3)}% (jetzt +${d.delayNow}, an ${d.arrExpected})  ${d.state.padEnd(9)} [wahr: ${truth?.type ?? "fährt"} +${truth ? truth.late + truth.grow : "?"}]  ${d.reasons.map((r) => r.text).join(" | ")}`);
  }
}
const acc = (await status(db, POLL_STATION, "ms", clock())).accuracy;
console.log("\nAbgleich:", acc.n, "Prognosen, Brier", acc.brier?.toFixed(3), "| Ausfälle 30 min vorher gewarnt:", acc.warned30, "von", acc.fails30);
console.log("Pünktlich-Prognose (30 min vorher):", JSON.stringify(acc.onTime));
const arrD = (await db.prepare("SELECT COUNT(*) n, SUM(arr_delay > 30) late, ROUND(AVG(arr_delay - delay), 1) g FROM outcomes WHERE station = ? AND arr_delay IS NOT NULL").bind(POLL_STATION).all()).results[0];
console.log("Ankünfte Werne-Fahrten:", JSON.stringify(arrD));
for (const g of acc.groups) console.log(`  Prognose ${g.label.padEnd(11)} Ø ${g.avg ? Math.round(g.avg * 100) : "-"}%  -> tatsächlich gefahren ${g.n ? Math.round(100 * g.ran / g.n) : "-"}%  (n=${g.n})`);
console.log("\nStationen:", (await status(db, POLL_STATION, "ms", clock())).stations.map((x) => x.name).join(", "));
const st = await slotStats(db, POLL_STATION, "ms");
console.log("Werne ms 06:55:", JSON.stringify(st.find((x) => x.slot === "06:55")), " 07:55:", JSON.stringify(st.find((x) => x.slot === "07:55")));
const { results } = await db.prepare("SELECT station = ? AS werne, outcome, COUNT(*) n FROM outcomes GROUP BY 1, 2").bind(POLL_STATION).all();
console.log(results.map((r) => `${r.werne ? "Werne" : "andere"}:${r.outcome}=${r.n}`).join("  "));
const wx = (await db.prepare("SELECT weather, COUNT(*) n, ROUND(AVG(outcome != 'ran') * 100) q FROM outcomes WHERE station = ? GROUP BY 1").bind(POLL_STATION).all()).results;
console.log("Wetter Werne:", wx.map((r) => `${r.weather}: ${r.q}% von ${r.n}`).join("  "));
const sig = (await db.prepare("SELECT sig_upstream u, sig_inbound i, outcome, COUNT(*) n FROM outcomes WHERE station = ? GROUP BY 1,2,3").bind(POLL_STATION).all()).results;
console.log("Signale Werne:", sig.map((r) => `u${r.u}i${r.i}:${r.outcome}=${r.n}`).join("  "));
function fmt(d) { return d.toISOString().slice(0, 16).replace("T", " "); }
