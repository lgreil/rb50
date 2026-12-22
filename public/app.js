// RB50 – Dashboard: oben das Wichtigste, Details per Antippen im Bottom Sheet.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
// Link-Parameter (?station=…&to=…, alt: ?dir=do) haben Vorrang, z. B. für ein Lesezeichen „Rückweg“
const qp = new URLSearchParams(location.search);
let dir = qp.get("dir") || localStorage.getItem("dir") || "ms";   // nur ohne Ziel: Richtung zum Endhalt
let station = qp.get("station") || localStorage.getItem("station") || "";
let dest = qp.get("to") || (qp.get("dir") ? "" : localStorage.getItem("to")) || "";
let lateLimit = Number(qp.get("late") || localStorage.getItem("late")) || 30;   // so viel Verspätung am Ziel ist noch ok
let data = null;
let loading = false;

// ---------------------------------------------------------------- Helfer
const lvl = (p) => (p >= 0.85 ? "good" : p >= 0.6 ? "warn" : "bad");
const pct = (p) => Math.round(p * 100);
const shortName = (n) => String(n ?? "").replace(" (Westf)", "").replace(" a. d. Lippe", "").replace(/ Bf$/, "");
const toMin = (s) => Date.parse(s.replace(" ", "T") + ":00Z") / 60000;
function addTime(hhmm, min) {
  const [h, m] = hhmm.split(":").map(Number);
  const t = (h * 60 + m + min + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}
const realTime = (d) => (d.expectedDelay > 0 ? addTime(d.time, d.expectedDelay) : d.time);
const timeHtml = (d) => d.state === "cancelled" ? `<s>${d.time}</s>` : d.expectedDelay > 0 ? `<s>${d.time}</s>${realTime(d)}` : d.time;
function untilText(d) {
  const m = Math.round(toMin(d.planned) + (d.expectedDelay || 0) - toMin(data.now));
  return m <= 0 ? "jetzt" : m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)} h ${m % 60} min`;
}
function verdict(d) {
  if (d.state === "cancelled") return ["v-bad", "Fällt aus"];
  if (d.state === "partial") return ["v-bad", `Fährt nur bis ${d.endsAt}`];
  if (d.pRun >= 0.85 && d.pOnTime < 0.6) return ["v-warn", `Fährt, aber Ankunft eher nach +${d.limit} min`];
  if (d.pRun >= 0.85) return ["v-good", `Fährt sehr wahrscheinlich bis ${d.destination}`];
  if (d.pRun >= 0.6) return ["v-warn", "Wackelig – Plan B bereithalten"];
  return ["v-bad", "Fällt eher aus – Alternative suchen"];
}
const short = (d) => d.state === "cancelled" ? "Fällt aus" : d.state === "partial" ? `nur bis ${d.endsAt}`
  : d.reasons.find((r) => r.level !== "info")?.text ?? (d.expectedDelay > 0 ? `+${d.expectedDelay} min` : "planmäßig");
const BARS = { hoch: 3, mittel: 2, gering: 1 };
const bars = (c) => `<span class="bars">${[1, 2, 3].map((k) => `<i class="${k <= BARS[c] ? "on" : ""}"></i>`).join("")}</span>`;

function ring(p) {
  const r = 41, c = 2 * Math.PI * r;
  return `<div class="ring"><svg viewBox="0 0 96 96"><circle cx="48" cy="48" r="${r}" fill="none" stroke="var(--track)" stroke-width="10"/>
    <circle cx="48" cy="48" r="${r}" fill="none" stroke="var(--${lvl(p)})" stroke-width="10" stroke-linecap="round" stroke-dasharray="${c * p} ${c}"/></svg>
    <div><b class="num">${pct(p)}%</b></div></div>`;
}
/** Zwei Ringe: fährt bis zum Ziel / kommt mit höchstens +X min an */
function rings(d) {
  const arr = d.pOnTime == null ? "" : d.delayNow > 0 ? `an ~${esc(d.arrExpected)}` : `an ${esc(d.arrPlanned)}`;
  return `<div class="rings">
    <div class="rg">${ring(d.pRun)}<span><b>Fährt</b><small>bis ${esc(shortName(d.destination))}</small></span></div>
    ${d.pOnTime == null ? "" : `<div class="rg">${ring(d.pOnTime)}<span><b>Pünktlich</b><small>max. +${d.limit} min · ${arr}</small></span></div>`}
  </div>`;
}

// ---------------------------------------------------------------- Live-Karte
// Echte Streckengeometrie (Koordinaten der Halte), um 90° gedreht: Norden zeigt nach rechts.
let clockOffset = 0;                                   // Gerät vs. Berliner Serverzeit
const wallMs = (s) => Date.parse(s.replace(" ", "T") + ":00Z");
const nowWall = () => Date.now() - clockOffset;

function projector(line, W, H, pad = 18) {
  const lats = line.map((s) => s.lat), lons = line.map((s) => s.lon);
  const la0 = Math.min(...lats), la1 = Math.max(...lats), lo0 = Math.min(...lons), lo1 = Math.max(...lons);
  const kx = (W - 2 * pad) / ((la1 - la0) * 111), ky = kx;
  const cy = H / 2, lonMid = (lo0 + lo1) / 2;
  return (lat, lon) => [pad + (lat - la0) * 111 * kx, cy + (lon - lonMid) * 68.8 * ky];
}
function fracToLatLon(line, f) {
  for (let k = 1; k < line.length; k++) {
    const a = line[k - 1], b = line[k];
    if (f <= b.frac || k === line.length - 1) {
      const u = Math.min(1, Math.max(0, (f - a.frac) / Math.max(1e-6, b.frac - a.frac)));
      return [a.lat + (b.lat - a.lat) * u, a.lon + (b.lon - a.lon) * u];
    }
  }
  return [line[0].lat, line[0].lon];
}
/** Position eines Zuges jetzt: Anteil der Strecke (0 = Dortmund, 1 = Münster) oder null. */
function trainFrac(tr, fracOf, now) {
  const ev = [];
  for (const p of tr.pts) {
    const f = fracOf[p.id];
    if (f == null) continue;
    ev.push([wallMs(p.t), f]);
    if (p.t2) ev.push([wallMs(p.t2), f]);
  }
  if (!ev.length) return null;
  if (now < ev[0][0]) return ev[0][0] - now < 8 * 60000 ? { f: ev[0][1], waiting: true } : null;
  if (now > ev.at(-1)[0]) return now - ev.at(-1)[0] < 2 * 60000 ? { f: ev.at(-1)[1], waiting: true } : null;
  for (let k = 1; k < ev.length; k++) {
    if (now <= ev[k][0]) {
      const [t0, f0] = ev[k - 1], [t1, f1] = ev[k];
      return { f: f0 + (f1 - f0) * ((now - t0) / Math.max(1, t1 - t0)), waiting: f0 === f1 };
    }
  }
  return null;
}
const delayLvl = (t) => (t.partial || t.delay >= 10 ? "bad" : t.delay >= 3 ? "warn" : "good");
const MAJOR = /^(Dortmund Hbf|Lünen Hbf|Davensberg|Münster \(Westf\) Hbf)$/;

// Modellzüge, Fahrtrichtung rechts, Mitte bei 0/0: Triebwagen der eurobahn (türkis/silber) für die RB50, ICE mit rotem Streifen für den Fernverkehr
const wheels = (...xs) => xs.map((x) => `<circle cx="${x}" cy="6" r="2" fill="#2b2a28"/>`).join("");
const TRAIN = {
  rb: `<path d="M-11-7.500h8v1.500h-8zM3-7.500h8v1.500H3z" fill="#4a5157"/><path d="M-23 4.600V2q.6-5.500 4-7.600 1.400-.7 3-.7h32q1.600 0 3 .7Q22.400-3.500 23 2v2.600z" fill="#bfc5ca"/>
    <path d="M10.500-6.300h2.600L11.300 4H8.700zM-13.100-6.300h2.600L-8.700 4h-2.600z" fill="#fff"/><path d="M-12-3.900h24v3.500h-24z" fill="#27313a"/>
    <path d="M13.800-6.300H16q1.600 0 3 .7Q22.400-3.500 23 2v2H12zM-13.800-6.300H-16q-1.600 0-3 .7Q-22.400-3.500-23 2v2h11z" fill="#14a3ab"/>
    <path d="M18.200-5q3 1.600 3.900 5l-2.300-.4zM-18.200-5q-3 1.600-3.900 5l2.300-.4zM14.900-4.200h2l.9 3.800h-3.600zM-14.900-4.200h-2l-.9 3.800h3.600z" fill="#27313a"/>
    <path d="M-6.700-4.900h3.400v8h-3.400zM3.300-4.900h3.400v8H3.300z" fill="#14a3ab"/><path d="M-6-3.900h2v3h-2zM4-3.900h2v3H4z" fill="#27313a"/>
    <path d="M-23 3.100h46v1.700h-46z" fill="#3f484f"/><circle cx="21.900" cy="1.700" r=".8" fill="#fff"/>${wheels(-17, -12.500, 12.500, 17)}`,
  fv: `<path d="M-23 4.600V-6.300H5q9 0 14.500 5.200Q23 1.800 23 3.400q0 1.200-1.500 1.200z" fill="#fbfbfa" stroke="#8b9298" stroke-width=".7"/><path d="M-22.600 3.500h45.100q-.2.900-1.200.9h-43.900z" fill="#b4babf"/>
    <path d="M-22.600.8h43.500q1.100.9 1.500 1.700h-45z" fill="#e2231a"/><path d="M-20.500-4H-1.500v3.100h-19zM3-4h4.500l1.600 3.100H3z" fill="#39434c"/>
    <path d="M9.300-5.700q5.200 1 8.700 4.300l-4.300-.5q-1.600-2.400-4.400-3.800z" fill="#27313a"/><path d="M-.6-5V3.200M2-5V3.200" stroke="#9aa1a7" stroke-width=".5"/>${wheels(-18, -13.500, 7.500, 12)}`,
};
const trainArt = (kind, dir = "ms") => `<svg class="train" viewBox="-24 -11 48 20" aria-hidden="true"><g${dir === "do" ? ' transform="scale(-1 1)"' : ""}>${TRAIN[kind]}</g></svg>`;
const kindOf = (name) => (/^RB/.test(name) ? "rb" : "fv");

// Zeichnungen wie auf einer gedruckten Karte, Fußpunkt bei 0/0: Dortmunder U, Prinzipalmarkt mit Lambertikirche, Windrose
const gable = (x) => `<path d="M${x} 0v-13h1.500v-3h1.500v-3h1.500v-3h3v3h1.500v3h1.500v3h1.500v13z"/><path d="M${x + 2} 0v-3.500q1.700-2 3.400 0V0M${x + 6.600} 0v-3.500q1.700-2 3.400 0V0M${x + 3.500}-8v-3M${x + 6}-8v-3M${x + 8.500}-8v-3M${x + 6}-15v-2.500" class="fine"/>`;
const SKETCH = {
  dortmund: `<path d="M-24 0v-11h13V0zM11 0v-14h13V0z"/><path d="M-11 0v-25h22V0zM-8-25v-6H8v6zM-5.500-31v-3.500h11v3.500z"/>
    <path d="M-21-7.500h7M-21-4h7M14-10.500h7M14-7h7M14-3.500h7M-7-21v17M-3.500-21v17M0-21v17M3.500-21v17M7-21v17M-5-29.500v3M0-29.500v3M5-29.500v3" class="fine"/>
    <path d="M-4.500-45h3v5q0 1.700 1.500 1.700t1.500-1.700v-5h3v5.200q0 4.500-4.500 4.500t-4.500-4.500z" class="gold"/>`,
  muenster: `<path d="M9.500 0v-29h10V0z"/><path d="M9.500-29l5-17 5 17zM8.500-29v-4l1.200-2 1.200 2v4zM18.100-29v-4l1.200-2 1.200 2v4z"/><path d="M14.500-46v-3M13.300-48h2.400M12-25v5.500M14.500-25v5.500M17-25v5.500M14.500-40v8" class="fine"/>
    ${gable(-25)}${gable(-13)}${gable(-1)}`,
};
// Land dazwischen: Bauernhof, Schafe, Grasbüschel. Orte als Anteil der Kartenfläche, abseits von Gleis und Ortsnamen
const sheep = (x, y, flip = 1) => `<g transform="translate(${x} ${y}) scale(${flip} 1)"><path d="M-3-2.500V0M-1.200-2.200V0M1.500-2.200V0M3-2.500V0" class="fine"/>
  <path d="M-4-2.300q-2-1.200-.7-2.900.2-2 2.200-1.700 1.300-1.500 2.700-.3 1.900-.9 2.700.7 1.900.6 1.200 2.400.2 1.900-1.700 1.900-1.200 1-2.500.2-1.300.8-2.400 0-1 .4-1.500-.3z"/><path d="M4-6.200q1.800-.8 2.900.8.900 1.500-.2 1.900-1.700.3-2.700-.9z" class="dark"/></g>`;
const tree = (x, y) => `<g transform="translate(${x} ${y})"><path d="M0 0v-5" class="fine"/><path d="M-3.600-4.500q-2.200-2 0-4 0-3.300 3.400-3.300 3.500-.2 3.700 3.200 2.300 2 0 4.100-3.500 1.600-7.100 0z"/></g>`;
const farm = `<path d="M-11 0v-6h22v6z"/><path d="M-13-6l4-7.500H9L13-6z"/><path d="M-2.500 0v-4.500h5V0M-8-4.200h2.500v2H-8zM5.500-4.200H8v2H5.500zM-9.500-8.500h19M-8.500-11h17" class="fine"/>`;
const GRASS = [[0.41, 0.14], [0.43, 0.42], [0.62, 0.2], [0.72, 0.32], [0.44, 0.93], [0.5, 0.86], [0.7, 0.86], [0.71, 0.97], [0.84, 0.95]];
const meadow = (W, H) => `<g class="land">${GRASS.map(([x, y]) => `<path d="M${(x * W).toFixed(1)} ${(y * H).toFixed(1)}m-2.500-2.500 1 2.500M${(x * W).toFixed(1)} ${(y * H).toFixed(1)}v-3.500M${(x * W).toFixed(1)} ${(y * H).toFixed(1)}m2.500-2.500-1 2.500" class="fine"/>`).join("")}
  <g transform="translate(${W * 0.52} ${H * 0.36})">${farm}${tree(-18, 0)}${tree(17.500, 1)}${sheep(29, 3)}</g>
  <g transform="translate(${W * 0.77} ${H * 0.93})">${sheep(-7, 0)}${sheep(8, 2, -1)}</g></g>`;
// Hinter Werne beginnt das Ruhrgebiet: erst Zechenhäuser, dann Förderturm und Fabrik, zuletzt dicht gedrängt Dortmund
const terrace = (n) => Array.from({ length: n }, (_, k) => `<path d="M${k * 7} 0v-5.500l3.500-3.500 3.500 3.500V0z"/><path d="M${k * 7 + 5}-7.500v-2.500M${k * 7 + 2.600} 0v-3h1.800v3" class="fine"/>`).join("");
const smoke = (x, y) => `<path d="M${x} ${y}q-2.500-1.500-.5-3t-.5-3q-2-1.200 0-2.600" class="fine"/>`;
const pit = `<path d="M5 0v-6.500l4-2.500v2.500l4-2.500v2.500l4-2.500V0z"/><path d="M-9 0-1.500-17M7 0 1.500-17M-3 0v-17M3 0v-17M-3-4h6M-3-8.500h6M-3-13h6M-3 0l6-4M3-4l-6-4.500M-3-8.500l6-4.500" class="fine"/>
  <path d="M-4.500-17h9v1.500h-9z"/><circle cx="-2" cy="-19.500" r="2.500"/><circle cx="2.800" cy="-19.500" r="2.500"/>`;
const works = `<path d="M8 0l.7-14h2L11.400 0zM13 0l.6-11h1.900l.6 11z"/><path d="M-13 0v-6l5-3.500V-6l5-3.500V-6l5-3.500V-6h5V0z"/><path d="M-11-3h3M-6-3h3M-1-3h3" class="fine"/>${smoke(9.700, -14.500)}`;
const furnace = `<path d="M-15 0v-15q2.200-3 4.400 0V0zM-10 0v-15q2.200-3 4.400 0V0z"/><path d="M-4 0l1-9-1.500-6 2-7h5l2 7L3-9l1 9z"/><path d="M-2-22v-4h4v4M2-24.500h4.500L9 0M-12.800-17v-3h11M-4.500-15h8.500M-3-9h6" class="fine"/><path d="M11 0l.8-25h2l.8 25z"/>${smoke(12.800, -25.500)}`;
/** Häuserblöcke [x, Breite, Höhe] mit Fensterreihen */
const blocks = (list) => list.map(([x, w, h]) => `<path d="M${x} 0v-${h}h${w}V0z"/><path d="${Array.from({ length: Math.floor((h - 2) / 3.500) }, (_, k) => `M${x + 1.500}-${h - 2.500 - k * 3.500}h${w - 3}`).join("")}" class="fine" stroke-dasharray="1.200 1"/>`).join("");
const florian = `<path d="M-1.200 0l.7-36h1L1.200 0z"/><path d="M-4.500-33h9l-1.700-4h-5.600z"/><path d="M0-37v-8" class="fine"/>`;
const ruhr = (W, H) => `<defs><radialGradient id="soot"><stop offset="0" stop-color="var(--ink)" stop-opacity=".2"/><stop offset=".5" stop-color="var(--ink)" stop-opacity=".09"/><stop offset="1" stop-color="var(--ink)" stop-opacity="0"/></radialGradient></defs>
  <circle cx="${W * 0.05}" cy="${H * 0.75}" r="${W * 0.36}" fill="url(#soot)"/>
  <g class="land"><g transform="translate(${W * 0.35} ${H * 0.36})">${terrace(2)}${tree(19, 1)}</g>
    <g transform="translate(${W * 0.26} ${H * 0.23})">${pit}</g>
    <g transform="translate(${W * 0.155} ${H * 0.17})">${works}</g>
    <g transform="translate(${W * 0.255} ${H - 8})">${terrace(3)}</g></g>
  <g transform="translate(${W * 0.205} ${H - 8})">${furnace}</g>
  <g transform="translate(${W * 0.11} ${H - 8})">${blocks([[-40, 7, 15], [-34, 8, 22], [-18, 8, 27], [10, 8, 23], [17, 7, 17]])}<g transform="translate(-25 0)">${florian}</g></g>`;
const compass = `<circle r="11.500" class="fine"/><circle r="9.700" class="fine"/><path d="M0-9l2 7-2 2-2-2zM0 9l2-7-2-2-2 2zM-9 0l7-2 2 2-2 2z"/><path d="M15.500 0 1.800-2.400 0 0l1.800 2.400z" class="north"/><text x="22" y="3.600" text-anchor="middle" class="lbl">N</text>`;

function mapSvg(W, H, big = false) {
  const line = (data.stations ?? []).filter((s) => s.lat != null);
  if (line.length < 2) return "";
  const P = projector(line, W, H, big ? 24 : 18);
  const fracOf = Object.fromEntries(line.map((s) => [s.id, s.frac]));
  const pts = line.map((s) => P(s.lat, s.lon));
  const now = nowWall();
  const seen = [];                                     // wo Züge stehen, damit die Ortsnamen ausweichen
  const trains = (data.map?.trains ?? []).map((t) => {
    const pos = trainFrac(t, fracOf, now);
    if (!pos) return "";
    const [lat, lon] = fracToLatLon(line, pos.f);
    let [x, y] = P(lat, lon);
    const up = t.dir === "ms";
    seen.push([x, up]);
    y += up ? -9 : 9;
    const lv = t.delay == null ? "" : delayLvl(t), tag = t.delay ? `+${t.delay}` : "", w = 7 + tag.length * 5.5;
    return `<g transform="translate(${x.toFixed(1)},${y.toFixed(1)})" class="tr ${lv}">
      ${t.mine ? `<circle r="12" class="halo"/>` : ""}
      <g transform="scale(${up ? "" : "-"}${big ? 0.66 : 0.6} ${big ? 0.66 : 0.6})">${TRAIN[t.kind === "fv" ? "fv" : "rb"]}</g>
      <g transform="translate(0 ${up ? -12.5 : 12.5})">${tag ? `<rect x="${-w / 2}" y="-5.5" width="${w}" height="11" rx="2" class="sig"/><text y="3.4" text-anchor="middle" class="tag">${tag}</text>`
        : lv ? `<circle r="2.6" class="sig"/>` : ""}</g>
    </g>`;
  }).join("");
  const labels = line.map((s, k) => {
    const show = MAJOR.test(s.name) || s.id === data.station?.id || s.id === data.to?.id;
    if (!show) return "";
    const [x, y] = pts[k];
    const near = (side) => seen.some(([tx, tUp]) => tUp === side && Math.abs(tx - x) < 34);
    const up = near(k % 2 === 0) && !near(k % 2 !== 0) ? k % 2 !== 0 : k % 2 === 0;
    const name = s.name.replace(" (Westf) Hbf", "").replace(" Hbf", "").replace(" Bf", "").replace(" a. d. Lippe", "");
    return `<text x="${x}" y="${y + (up ? -12 : 20)}" text-anchor="middle" class="${s.id === data.station?.id || s.id === data.to?.id ? "lbl me" : "lbl"}">${esc(name)}</text>`;
  }).join("");
  const me = line.findIndex((s) => s.id === data.station?.id), goal = line.findIndex((s) => s.id === data.to?.id);
  return `<svg viewBox="0 0 ${W} ${H}" class="map" role="img" aria-label="Live-Karte der Strecke">
    <g class="sketch">${ruhr(W, H)}<g transform="translate(${W * 0.11} ${H - 8})">${SKETCH.dortmund}</g>
      <g transform="translate(${W - 40} ${(pts.at(-1)[1] - 40).toFixed(1)})">${SKETCH.muenster}</g>
      <g transform="translate(${W * 0.6} ${H - 18})">${compass}</g></g>
    <g class="sketch">${meadow(W, H)}</g>
    ${["rail", "rail ties"].map((c) => `<polyline points="${pts.map((p) => p.map((v) => v.toFixed(1)).join(",")).join(" ")}" class="${c}"/>`).join("")}
    ${pts.map(([x, y], k) => `<circle cx="${x}" cy="${y}" r="${k === me ? 5.5 : k === goal ? 4.5 : 3.2}" class="${k === me || k === goal ? "st me" : "st"}"/>`).join("")}
    ${labels}${trains}
  </svg>`;
}
function mapCard() {
  if (!(data.stations ?? []).some((s) => s.lat != null)) return "";
  const n = (data.map?.trains ?? []).length;
  return `<button class="card mapcard paper" data-sheet="line">
    <div class="map-head"><span class="eyebrow">Live-Karte</span><span class="legend"><i class="lg good"></i>pünktlich <i class="lg warn"></i>verspätet ${trainArt("fv")}ICE/IC</span></div>
    <div id="mapbox">${mapSvg(360, 138)}</div>
    ${n ? "" : `<div class="note" style="margin:0 0 4px">Gerade keine Züge auf der Strecke.</div>`}
  </button>`;
}

// ---------------------------------------------------------------- Historie
function histRow(h) {
  const res = h.outcome === "cancelled" ? `<span class="bad">fiel aus</span>`
    : h.outcome === "partial" ? `<span class="bad">nur bis ${esc(h.endsAt)}</span>`
    : !h.arrived ? `<span class="${h.delay >= 3 ? "warn" : "muted"}">unterwegs${h.delay >= 3 ? ` · ab +${h.delay}` : ""}</span>`
    : h.arrDelay > data.lateLimit ? `<span class="bad">an +${h.arrDelay}</span>`
    : h.arrDelay >= 3 ? `<span class="warn">gefahren · an +${h.arrDelay}</span>`
    : h.delay >= 3 ? `<span class="good">ab +${h.delay}, an pünktlich</span>` : `<span class="good">pünktlich</span>`;
  let pred = "";
  if (h.predicted != null) {
    const hit = (h.predicted >= 0.6) === (h.outcome === "ran");
    pred = `<span class="hp ${hit ? "hit" : "miss"}" title="Prognose 30 min vorher">${pct(h.predicted)} % ${hit ? "✓" : "✗"}</span>`;
  }
  if (h.predictedOnTime != null) {
    const hit = (h.predictedOnTime >= 0.6) === h.onTime;
    pred += ` <span class="hp ${hit ? "hit" : "miss"}" title="Pünktlich-Prognose 30 min vorher">⏱ ${pct(h.predictedOnTime)} % ${hit ? "✓" : "✗"}</span>`;
  }
  return `<div class="hrow"><span class="t num">${h.outcome === "cancelled" ? `<s>${h.time}</s>` : h.time}</span><span class="hres">${res}</span><span>${pred}</span></div>`;
}
function historyCard() {
  const h = data.history ?? [];
  if (!h.length) return "";
  return `<section class="card list poster">
    <h2 style="display:flex;justify-content:space-between">Heute bisher ${h.length > 4 ? `<button class="more" data-sheet="history" style="text-transform:none;letter-spacing:0">Alle ${h.length} ›</button>` : ""}</h2>
    ${h.slice(0, 4).map(histRow).join("")}
  </section>`;
}
function historySheet() {
  const h = data.history ?? [];
  const judged = h.filter((x) => x.predicted != null);
  const hits = judged.filter((x) => (x.predicted >= 0.6) === (x.outcome === "ran")).length;
  openSheet(`Heute in ${data.station.name}`, `
    <div class="kv">
      <div>Fahrten heute</div><div class="num">${h.length}</div>
      <div>davon gefahren</div><div class="num">${h.filter((x) => x.outcome === "ran").length}</div>
      <div>ausgefallen / nicht bis zum Ziel</div><div class="num">${h.filter((x) => x.outcome !== "ran").length}</div>
      ${judged.length ? `<div>Prognose lag richtig</div><div class="num">${hits} von ${judged.length}</div>` : ""}
    </div>
    <div class="sec"><h4>Alle Fahrten</h4>${h.map(histRow).join("")}</div>
    <p class="note">Prozent = Schätzung der App 30 min vor Abfahrt. ✓ wenn sie richtig lag (ab 60 % = „fährt“). ⏱ = Pünktlich-Prognose (Ankunft max. +30 min).</p>`);
}

// ---------------------------------------------------------------- Glocken (Push)
let watches = [];                                      // Glocken dieses Geräts, vom Server
const pushOk = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const ALL_DAYS = "0123456", WEEK = [["1", "Mo"], ["2", "Di"], ["3", "Mi"], ["4", "Do"], ["5", "Fr"], ["6", "Sa"], ["0", "So"]];   // 0 = Sonntag
const weekday = (date) => String(new Date(date + "T00:00:00Z").getUTCDay());
const sameSlot = (w, time) => w.station === data?.station?.id && w.to === data?.to?.id && w.time === time;
const seriesOf = (time) => watches.find((w) => sameSlot(w, time) && !w.date);
const watchOf = (time, date) => watches.find((w) => sameSlot(w, time) && (w.date ? w.date === date : w.days.includes(weekday(date))));
/** "jeden Tag", "Mo–Fr", "Mo, Mi" */
function daysLabel(days) {
  if (days.length === 7) return "jeden Tag";
  const on = WEEK.map(([d], k) => (days.includes(d) ? k : -1)).filter((k) => k >= 0), first = on[0], last = on.at(-1);
  return on.length > 2 && last - first === on.length - 1 ? `${WEEK[first][1]}–${WEEK[last][1]}` : on.map((k) => WEEK[k][1]).join(", ");
}
const dayChips = (days) => `<div class="chips days" role="group" aria-label="Wochentage">${WEEK.map(([d, n]) =>
  `<button data-day="${d}" aria-pressed="${days.includes(d)}">${n}</button>`).join("")}</div>`;
/** Tag an- oder abwählen; der letzte bleibt stehen (zum Abschalten gibt es „Aus“) */
const toggleDay = (days, d) => (days.includes(d) ? days.replace(d, "") || d : days + d);
const dayOf = (planned) => planned.slice(0, 10);
const dayLabel = (date) => date === dayOf(data.now) ? "heute"
  : new Date(date + "T00:00:00Z").toLocaleDateString("de-DE", { weekday: "short", day: "numeric", month: "numeric", timeZone: "UTC" });
const stName = (id) => shortName(data?.stations?.find((s) => s.id === id)?.name ?? "?");
const BELL = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="body" d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 21h4"/></svg>`;
function bellBtn(d, k) {
  const w = watchOf(d.time, dayOf(d.planned));
  const state = !w ? "aus" : w.date ? "nur diese Bahn" : `jede Bahn um ${d.time}, ${daysLabel(w.days)}`;
  const days = !w || w.date ? "" : w.days.length === 7 ? "täglich" : daysLabel(w.days);
  return `<button class="bell ${w ? "on" : ""}" data-bell="${k}" aria-label="Glocke ${d.time}: ${state}">${BELL}${days ? `<small>${days.length > 7 ? `${w.days.length} Tage` : days}</small>` : ""}</button>`;
}

/** Manche Browser antworten bei Push nie: nach ms Millisekunden mit einer Meldung aufgeben, statt ewig zu warten */
const within = (ms, text, promise) => {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error(text)), ms); })]).finally(() => clearTimeout(timer));
};
async function pushPost(path, body) {
  const res = await fetch(`/api/push/${path}`, { signal: AbortSignal.timeout(15000), method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? "Server nicht erreichbar");
  return out;
}
/** Push-Anmeldung dieses Geräts holen oder anlegen. */
async function subscribe() {
  const notReady = "Die App ist noch nicht bereit. Lade die Seite neu und versuche es noch einmal.";
  // erneut anmelden: ist das beim Start gescheitert, würde „ready“ nie fertig
  const reg = await within(10000, notReady, navigator.serviceWorker.register("/sw.js")
    .then(() => navigator.serviceWorker.ready, () => { throw new Error(notReady); }));
  const old = await reg.pushManager.getSubscription();
  if (old) return old;
  const { key } = await fetch("/api/push/key", { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
  const raw = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  return within(20000, "Der Push-Dienst des Browsers antwortet nicht. Versuche es später oder in einem anderen Browser.",
    reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw }));
}
/** Beim Start: Glocken laden; hat der Browser die Push-Adresse erneuert, ziehen sie mit um. */
async function syncWatches() {
  const previous = localStorage.getItem("push");
  if (!pushOk || !previous || Notification.permission !== "granted") return;
  try {
    const sub = await subscribe();
    ({ watches } = await pushPost("watches", { subscription: sub, previous }));
    localStorage.setItem("push", sub.endpoint);
    if (data) render();
  } catch { /* offline: Glocken erscheinen beim nächsten Start */ }
}
// Aus Samsung Internet installierte Apps beantworten die Frage teils nie und zeigen keine Meldungen (SamsungInternet/support, Issue 123)
const samsungApp = /SamsungBrowser/.test(navigator.userAgent) && matchMedia("(display-mode: standalone)").matches;
const SAMSUNG_HINT = "Mit Samsung Internet installierte Apps bekommen oft keine Benachrichtigungen. Öffne die Seite in Chrome, installiere sie dort (Menü → „Zum Startbildschirm hinzufügen“) und setze die Glocke in dieser App.";
const ASK_HINT = samsungApp ? "Das liegt vermutlich an Samsung Internet, siehe Hinweis unten." : "Erlaube Benachrichtigungen im Browser. Siehst du keine Frage, tippe auf das Symbol neben der Adresse.";
/** Glocke setzen: mode = once | every | off. Liefert eine Fehlermeldung oder null. */
async function setWatch(w, mode) {
  try {
    if (mode !== "off" && Notification.permission !== "granted") {   // schon erlaubt: nicht noch einmal fragen, das kann hängen
      // Chrome und Edge zeigen die Frage oft nur als kleines Symbol neben der Adresse: darauf hinweisen
      const hint = setTimeout(() => { const el = $("bellErr"); if (el) el.textContent = ASK_HINT; }, 1500);
      // zuerst fragen: iOS erlaubt das nur direkt nach dem Antippen
      const answer = await within(samsungApp ? 15000 : 45000, `Keine Antwort auf die Frage nach Benachrichtigungen. ${ASK_HINT}`, Notification.requestPermission())
        .finally(() => clearTimeout(hint));
      if (answer !== "granted") return "Benachrichtigungen sind blockiert. Erlaube sie in den Einstellungen des Browsers bzw. der App.";
    }
    const sub = await subscribe();
    ({ watches } = await pushPost("set", { subscription: sub, station: w.station, to: w.to, time: w.time, date: w.date, mode, days: w.days ?? ALL_DAYS }));
    localStorage.setItem("push", sub.endpoint);
    return null;
  } catch (e) { return `Hat nicht geklappt: ${e.message}`; }
}
const pushHint = () => /iPhone|iPad/.test(navigator.userAgent)
  ? "Auf dem iPhone gehen Benachrichtigungen nur in der installierten App: Teilen → „Zum Home-Bildschirm“, dann von dort öffnen."
  : "Dieser Browser unterstützt keine Benachrichtigungen.";
const BELL_NOTE = `${samsungApp ? `<p class="note warn">${SAMSUNG_HINT}</p>` : ""}<p class="note">Du bekommst 30 min vorher die Prognose. Ab 2 h vorher meldet sich die App bei Ausfall, Teilausfall oder geänderter Verspätung, und nach der Abfahrt, falls die Bahn vorzeitig endet.</p>`;

function bellSheet(d, error = "") {
  const date = dayOf(d.planned), w = watchOf(d.time, date);
  const cur = !w ? "off" : w.date ? "once" : "every", series = seriesOf(d.time);
  const route = { station: data.station.id, to: data.to.id, time: d.time, date };
  const opt = (mode, title, sub) => `<button class="opt" role="radio" data-mode="${mode}" aria-checked="${mode === cur}"><i></i><span><b>${title}</b><small>${sub}</small></span></button>`;
  openSheet(`Glocke für ${d.time}`, !pushOk ? `<p class="note">${pushHint()}</p>` : `
    <p class="note" style="margin-top:0">${esc(stName(route.station))} → ${esc(stName(route.to))}</p>
    <div class="opts" role="radiogroup" aria-label="Benachrichtigung">
      ${opt("once", "Nur diese Bahn", `${dayLabel(date)}, ${d.time} Uhr`)}
      ${opt("every", `Jede Bahn um ${d.time}`, !series || series.days.length === 7 ? "an jedem Tag, an dem sie fährt" : daysLabel(series.days))}
      ${series ? dayChips(series.days) : ""}
      ${opt("off", "Aus", "keine Benachrichtigung")}
    </div>
    <p class="note bad" role="alert" id="bellErr">${esc(error)}</p>
    ${BELL_NOTE}`);
  $("sheetBody").querySelector(".opts")?.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-mode], [data-day]");
    if (!b || $("sheetBody").querySelector(".busy")) return;
    b.classList.add("busy");
    const { day } = b.dataset, mode = day ? "every" : b.dataset.mode;
    const days = day ? toggleDay(series.days, day)
      : cur !== "every" && series ? series.days + weekday(date) : series?.days ?? ALL_DAYS;   // „jede“ schließt diesen Tag ein
    const err = await setWatch({ ...route, days }, mode);
    if (data) render();
    if (!b.isConnected || !$("overlay").classList.contains("open")) return;   // inzwischen geschlossen oder andere Ansicht
    if (!err && mode !== "every") return closeSheet();
    bellSheet(d, err ?? "");                           // offen lassen: hier lassen sich Wochentage abwählen
    $("sheetBody").querySelector(day ? `[data-day="${day}"]` : `[data-mode="${mode}"]`)?.focus({ preventScroll: true });
  });
}

// Bahnhofsuhr zum Einstellen der Abfahrtszeit. Die Zeiger drehen fortlaufend (Winkel wachsen über 360° hinaus),
// damit sie immer in Richtung der neuen Zeit laufen.
const ticks = Array.from({ length: 60 }, (_, k) => {
  const [y, w] = k % 15 === 0 ? [20, 4.4] : k % 5 === 0 ? [17, 3.2] : [10.5, 1.2];
  return `<line ${k % 5 ? 'class="thin"' : ""} x1="50" y1="7" x2="50" y2="${y}" stroke-width="${w}" transform="rotate(${k * 6} 50 50)"/>`;
}).join("");
const CLOCK = `<svg viewBox="0 0 100 100" aria-hidden="true"><circle class="face" cx="50" cy="50" r="46.5"/><g class="ticks">${ticks}</g>
  <path class="hand h" d="M47.2 60 47.6 25h4.8l.4 35z"/><path class="hand m" d="M48 62 48.4 9.5h3.2L52 62z"/>
  <g class="hand s"><path d="M49.4 64V26h1.2v38z"/><circle cx="50" cy="22" r="4"/></g><circle class="hub" cx="50" cy="50" r="2.6"/></svg>`;
/** Kleine Uhr im Kopf: geht wie am Bahnsteig. Der rote Zeiger wartet kurz auf der Zwölf, dann springt der Minutenzeiger. */
const berlin = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
let nowAt = null, nowTurn = 0;
function tickNow() {
  if (document.visibilityState !== "visible") return;
  const [h, m] = berlin.format(new Date()).split(":").map(Number), sec = new Date().getSeconds(), el = $("now").style;
  const step = nowAt == null ? h * 60 + m : wrap(h * 60 + m - nowAt);   // fortlaufend, damit kein Zeiger zurückläuft
  nowAt = (nowAt ?? 0) + step;
  if (sec < tickNow.sec || step > 1) nowTurn++;
  tickNow.sec = sec;
  el.setProperty("--h", `${nowAt / 2}deg`); el.setProperty("--m", `${nowAt * 6}deg`);
  el.setProperty("--s", `${(nowTurn + Math.min(sec / 58, 1)) * 360}deg`);
}

let clockAt = null, clockTurn = 0;                     // Zeigerstand in Minuten (fortlaufend), Umläufe des roten Zeigers
const wrap = (min) => ((min % 1440) + 1440) % 1440;
const hhmm = (min) => [Math.floor(wrap(min) / 60), Math.floor(wrap(min) % 60)].map((x) => String(x).padStart(2, "0")).join(":");
function setClock(el, time, back = false) {
  const [h, m] = time.split(":").map(Number), min = h * 60 + m;
  const step = back ? -wrap(clockAt - min) : wrap(min - clockAt);
  clockAt += step;
  if (step) clockTurn += back ? -1 : 1;
  el.style.setProperty("--dur", `${Math.min(0.7 + Math.abs(step) / 1000, 1.2)}s`);
  el.style.setProperty("--h", `${clockAt / 2}deg`); el.style.setProperty("--m", `${clockAt * 6}deg`); el.style.setProperty("--s", `${clockTurn * 360}deg`);
}

// Fallblattanzeige: geänderte Ziffern klappen einmal weich um. Bei schnellem Tippen folgt direkt die zuletzt gewählte Zeit.
const FLIP_MS = 300;
const flapsHtml = (time) => [...time].map((c) => (c === ":" ? `<i class="colon">:</i>`
  : `<span class="flap"><b class="up">${c}</b><b class="lo">${c}</b><b class="up fall"></b><b class="lo land"></b></span>`)).join("");
function setFlaps(el, time) {
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
  [...time.replace(":", "")].forEach((c, k) => {
    const f = el.querySelectorAll(".flap")[k], [up, lo, fall, land] = f.children;
    f.dataset.to = c;
    if (calm) { up.textContent = lo.textContent = c; return; }
    if (f.dataset.run) return;                         // läuft schon und findet das neue Ziel selbst
    const step = () => {
      const now = lo.textContent;
      if (now === f.dataset.to || !f.isConnected) { delete f.dataset.run; return; }
      f.dataset.run = 1;
      const next = f.dataset.to;
      fall.textContent = now; up.textContent = land.textContent = next;
      fall.animate([{ transform: "rotateX(0)", visibility: "visible" }, { transform: "rotateX(-90deg)", visibility: "visible" }], { duration: FLIP_MS / 2, easing: "ease-in" });
      land.animate([{ transform: "rotateX(90deg)", visibility: "visible" }, { transform: "rotateX(0)", visibility: "visible" }], { duration: FLIP_MS / 2, delay: FLIP_MS / 2, easing: "ease-out" });
      setTimeout(() => { lo.textContent = next; step(); }, FLIP_MS);
    };
    step();
  });
}

/** Alle Glocken dieses Geräts, plus „jede Bahn um …“ für Zeiten, die gerade nicht in der Liste stehen */
async function bellsSheet(error = "", added = "") {
  if (!data) return;
  const today = dayOf(data.now);
  const list = watches.filter((w) => !w.date || w.date >= today);
  const route = { station: data.station.id, to: data.to.id, date: "" };
  openSheet("Meine Glocken", !pushOk ? `<p class="note">${pushHint()}</p>` : `
    ${list.length ? `<div>${list.map((w) => `<div class="wrow ${!w.date && w.time === added && sameSlot(w, added) ? "new" : ""}"><span class="t num">${esc(w.time)}</span>
      <span><b>${w.date ? `nur ${dayLabel(w.date)}` : daysLabel(w.days)}</b><small>${esc(stName(w.station))} → ${esc(stName(w.to))}</small></span>
      <button class="more" data-del="${watches.indexOf(w)}" aria-label="Glocke ${esc(w.time)} entfernen">Entfernen</button></div>`).join("")}</div>`
      : `<p class="note" style="margin-top:0">Noch keine. Tippe bei einer Abfahrt auf die Glocke.</p>`}
    <div class="sec"><h4>Jede Bahn um …</h4>
      <div class="board timer">
      <div class="slot"><button class="clock" id="clock" aria-label="Nächste Abfahrtszeit" title="Antippen: nächste Abfahrt" disabled>${CLOCK}</button>
        <div><div class="step"><button class="icon" id="slotPrev" aria-label="Frühere Abfahrt" disabled>‹</button><span class="flaps"><span id="flaps" aria-hidden="true">${flapsHtml(hhmm(clockAt ??= wrap(wallMs(data.now) / 60000)))}</span><select id="slotSel" aria-label="Abfahrtszeit"><option value="">…</option></select></span><button class="icon" id="slotNext" aria-label="Spätere Abfahrt" disabled>›</button></div>
          <p class="toward"><small>${esc(stName(route.station))}</small><b>→ ${esc(stName(route.to))}</b></p></div></div>
        ${dayChips(ALL_DAYS)}</div>
      <button class="btn wide" id="slotAdd" disabled>Glocke setzen</button></div>
    <p class="note bad" role="alert" id="bellErr">${esc(error)}</p>
    ${BELL_NOTE}`);
  if (!pushOk) return;
  const act = async (btn, w, mode) => {
    btn.disabled = true;
    const err = await setWatch(w, mode);
    if (data) render();
    if (btn.isConnected) bellsSheet(err ?? "", !err && mode === "every" ? w.time : "");
  };
  $("sheetBody").querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => act(b, watches[+b.dataset.del], "off")));
  const sel = $("slotSel"), add = $("slotAdd"), clock = $("clock"), chips = $("sheetBody").querySelector(".days");
  let days = ALL_DAYS;
  chips.addEventListener("click", (e) => {
    const b = e.target.closest("[data-day]");
    if (!b) return;
    days = toggleDay(days, b.dataset.day);
    chips.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", days.includes(x.dataset.day)));
  });
  add.addEventListener("click", () => sel.value && act(add, { ...route, time: sel.value, days }, "every"));
  // Die Uhr zeigt nur an, was gewählt ist: Auswahl und Knopf gelten sofort, auch während sich die Zeiger drehen
  setClock(clock, hhmm(clockAt));
  const show = (back) => { setClock(clock, sel.value, back); setFlaps($("flaps"), sel.value); };
  const go = (n) => { sel.selectedIndex = (sel.selectedIndex + n + sel.length) % sel.length; show(n < 0); };
  clock.addEventListener("click", () => go(1));
  $("slotNext").addEventListener("click", () => go(1));
  $("slotPrev").addEventListener("click", () => go(-1));
  sel.addEventListener("change", () => show(sel.value < hhmm(clockAt)));
  // Zeiten aus den letzten 8 Tagen (ältere stammen evtl. aus einem früheren Fahrplan) und der aktuellen Liste
  const since = new Date(wallMs(data.now) - 8 * 864e5).toISOString().slice(0, 10);
  const shown = data.departures.map((d) => d.time);
  const rows = await fetch(`/api/stats?station=${encodeURIComponent(route.station)}&dir=${data.dir}`).then((r) => r.json()).catch(() => []);
  if (!sel.isConnected) return;
  const times = [...new Set([...rows.filter((r) => r.last >= since).map((r) => r.slot), ...shown])].sort()
    .filter((t) => !watches.some((w) => !w.date && w.time === t && w.station === route.station && w.to === route.to));
  sel.innerHTML = times.map((t) => `<option>${esc(t)}</option>`).join("");
  if (!times.length) { sel.innerHTML = "<option>–</option>"; sel.disabled = true; return; }
  for (const b of [add, clock, $("slotPrev"), $("slotNext")]) b.disabled = false;
  const from = hhmm(clockAt);                          // dort weiter, wo die Zeiger stehen (anfangs: jetzt)
  sel.value = times.find((t) => t >= from) ?? times[0];
  requestAnimationFrame(() => requestAnimationFrame(() => sel.isConnected && show()));
}

// ---------------------------------------------------------------- Dashboard
let stationList = [];                                  // bleibt beim Streckenwechsel stehen, damit die Auswahl nie leer ist
const haltName = (s) => s.name.replace(" (Westf)", "").replace(/ Bf$/, "");
function renderControls() {
  if (data?.stations?.length) stationList = data.stations;
  for (const [el, id] of [["station", station], ["dest", dest]]) {
    const s = stationList.find((x) => x.id === id);
    if (s) $(el).querySelector("span").textContent = haltName(s);
  }
}
/** Halt wählen: die Strecke als Liste, zwischen Start und Ziel dick gezeichnet. which = station | dest */
function haltSheet(which) {
  if (!stationList.length) return;
  const a = stationList.findIndex((s) => s.id === station), b = stationList.findIndex((s) => s.id === dest);
  const lo = Math.min(a, b), hi = Math.max(a, b), cur = which === "station" ? a : b;
  openSheet(which === "station" ? "Abfahrt wählen" : "Ziel wählen", `<div class="board halts">${stationList.map((s, k) => {
    const on = lo >= 0 && k >= lo && k <= hi, tag = k === a ? "Ab" : k === b ? "Nach" : "";
    return `<button class="halt ${on ? "on" : ""} ${tag ? "end" : ""} ${k === b ? "to" : ""}" data-halt="${esc(s.id)}"${k === cur ? ' aria-current="true"' : ""}>
      ${on && k > lo ? `<i class="up"></i>` : ""}${on && k < hi ? `<i class="dn"></i>` : ""}${esc(haltName(s))}${tag ? `<b class="${k === cur ? "" : "other"}">${tag}</b>` : ""}</button>`;
  }).join("")}</div>`);
  opener = $(which);
  const list = $("sheetBody").querySelector(".halts"), items = [...list.children];
  items[Math.max(cur, 0)].focus({ preventScroll: true });
  items[Math.max(cur, 0)].scrollIntoView({ block: "nearest" });
  list.addEventListener("click", (e) => {
    const v = e.target.closest("[data-halt]")?.dataset.halt;
    if (!v) return;
    closeSheet();
    if (v === (which === "station" ? station : dest)) return;
    // Gleiche Station auf beiden Seiten -> automatisch tauschen
    if (which === "station") setRoute(v, v === dest ? station : dest); else setRoute(v === station ? dest : station, v);
  });
  list.addEventListener("keydown", (e) => {
    const k = items.indexOf(document.activeElement), to = { ArrowDown: k + 1, ArrowUp: k - 1, Home: 0, End: items.length - 1 }[e.key];
    if (to == null) return;
    e.preventDefault();
    items[Math.min(Math.max(to, 0), items.length - 1)].focus();
  });
}
/** Neue Strecke merken und laden. Gleiche Station auf beiden Seiten -> automatisch tauschen. */
function setRoute(from, to) {
  if (!from || !to) return;
  station = from; dest = to;
  localStorage.setItem("station", from); localStorage.setItem("to", to); localStorage.removeItem("dir");
  renderControls(); reset();
}

let shownTime = null;                                  // Zeit auf der Haupttafel: blättert nur um, wenn sie sich ändert
function render(offline = false) {
  renderControls();
  const banners = [];
  if (offline && data) banners.push(`Offline – Stand von ${esc(data.now.slice(11))} Uhr.`);
  if (data?.error) banners.push("Live-Daten gerade nicht abrufbar. Gezeigt wird der letzte Stand.");
  $("banner").innerHTML = banners.map((b) => `<div class="banner">${b}</div>`).join("");
  $("bells").classList.toggle("on", watches.some((w) => !w.date || (data && w.date >= dayOf(data.now))));
  if (!data) return;
  const deps = data.departures;
  if (!deps.length) { $("content").innerHTML = `<div class="card skeleton">Keine Abfahrten in den nächsten Stunden.</div>`; return; }

  const [next, ...rest] = deps;
  const [vClass, vText] = verdict(next), late = next.expectedDelay > 0 && next.state !== "cancelled";
  const time = next.state === "cancelled" ? next.time : realTime(next);
  const top = next.reasons.filter((r) => r.level !== "info");
  const b = data.basis;
  const delayed = (data.traffic ?? []).filter((t) => t.cancelled || t.partial || t.delay >= 5)
    .sort((x, y) => (y.cancelled + y.partial) - (x.cancelled + x.partial) || y.delay - x.delay);
  const w = data.weather;
  const acc = data.accuracy;
  const sure = acc?.groups?.find((g) => g.label === "über 85 %");

  $("content").innerHTML = `
    ${(data.onboard ?? []).map((o, k) => `
    <button class="card onboard ${o.endsAt ? "ob-bad" : ""}" data-onboard="${k}">
      <div class="ob-head"><span class="live"></span>Unterwegs · ${esc(o.depTime)} ab ${esc(data.station.name)}<span class="more">›</span></div>
      <div class="ob-main">${o.endsAt
        ? `<b class="bad">Endet in ${esc(o.endsAt)}</b> – nicht bis ${esc(o.destination)}${o.endsKnownAt ? ` <span class="muted">(gemeldet ${esc(o.endsKnownAt)})</span>` : ""}`
        : `Fährt bis ${esc(o.destination)} · an <b class="num">${esc(o.eta)}</b>${o.etaDelay ? ` <span class="bad">+${o.etaDelay}</span>` : ""}`}</div>
      <div class="ob-sub">${esc(o.position)}${o.endsAt ? ` · an ${esc(o.eta)}` : ` · ${pct(o.pReach)} % kommt durch${o.pOnTime != null ? ` · ${pct(o.pOnTime)} % max. +${o.limit}` : ""}`}</div>
    </button>`).join("")}
    <section class="card board hero">
      <div class="hero-row">
        <div>
          <div class="eyebrow">Nächste Bahn · ${untilText(next)}</div>
          <div class="now"><span class="sr">${next.state === "cancelled" ? "Ausgefallen: " : ""}${time} Uhr</span>
            <span class="digits ${next.state === "cancelled" ? "out" : ""}" id="heroTime" aria-hidden="true">${flapsHtml(shownTime ?? time)}</span>
            <span class="plat num"><small>Gleis</small>${esc(next.platform ?? "?")}</span></div>
          <div class="sub num">${late ? `<s>${next.time}</s> <span class="warn">+${next.expectedDelay} min</span> ` : ""}→ <b>${esc(shortName(next.destination))}</b></div>
        </div>
        ${bellBtn(next, 0)}
      </div>
      ${rings(next)}
      <div class="verdict ${vClass}">${esc(vText)}</div>
      ${top[0] ? `<div class="why"><span class="dot ${top[0].level}"></span><span>${esc(top[0].text)}</span></div>` : ""}
      <div class="hero-foot">
        <span class="conf">${bars(next.confidence)} Sicherheit ${esc(next.confidence)} · ${pct(next.range[0])}–${pct(next.range[1])} %</span>
        <button class="more" data-dep="0">Details${top.length > 1 ? ` (+${top.length - 1})` : ""} ›</button>
      </div>
    </section>

    ${mapCard()}

    <div class="tiles">
      <button class="tile" data-sheet="today">
        <span class="k">Heute</span>
        <span class="v num ${!b.cToday ? "good" : b.cToday / Math.max(b.nToday, 1) > 0.25 ? "bad" : "warn"}">${b.cToday}/${b.nToday}</span>
        <span class="s">ausgefallen · 14 Tage: ${b.last14.n ? pct(b.last14.c / b.last14.n) + " %" : "–"}</span>
      </button>
      <button class="tile" data-sheet="line">
        <span class="k">Strecke${trainArt(delayed.length ? kindOf(delayed[0].train) : "rb", delayed[0]?.dir)}</span>
        <span class="v ${delayed.length ? "warn" : "good"}">${delayed.length ? esc(delayed[0].train) : "frei"}</span>
        <span class="s">${delayed.length ? (delayed[0].cancelled ? "fällt aus" : delayed[0].partial ? "endet vorzeitig" : `+${delayed[0].delay} min`) + (delayed.length > 1 ? ` · ${delayed.length - 1} weitere` : "") : "alle Züge pünktlich"}</span>
      </button>
      <button class="tile" data-sheet="weather">
        <span class="k">Wetter</span>
        <span class="v num ${w?.alert ? "warn" : ""}">${w ? `${Math.round(w.temp)} °C` : "–"}</span>
        <span class="s">${w ? (w.alert ? esc(w.alert) : `Böen ${Math.round(w.gusts)} km/h`) : "keine Daten"}</span>
      </button>
      <button class="tile" data-sheet="accuracy">
        <span class="k">Treffsicherheit</span>
        <span class="v num">${acc?.n >= 20 && sure?.n ? `${Math.round((100 * sure.ran) / sure.n)} %` : "lernt"}</span>
        <span class="s">${acc?.n >= 20 ? `bei „sicher“ · ${acc.n} geprüft` : `${acc?.n ?? 0} Prognosen geprüft`}</span>
      </button>
    </div>

    <section class="card list">
      <h2>Danach</h2>
      ${rest.map((d, k) => `
        <div class="rowwrap"><button class="row" data-dep="${k + 1}">
          <span class="t num">${d.state === "cancelled" ? `<s>${d.time}</s>` : realTime(d)}<small>${d.expectedDelay > 0 && d.state !== "cancelled" ? `<span class="bad">+${d.expectedDelay}</span>` : `Gl. ${esc(d.platform ?? "?")}`}</small></span>
          <span class="info">${esc(short(d))}</span>
          <span class="pills"><span class="pill num ${lvl(d.pRun)}">${pct(d.pRun)}%</span>${d.pOnTime != null ? `<small class="num ${lvl(d.pOnTime)}">pünktl. ${pct(d.pOnTime)}%</small>` : ""}</span>
        </button>${bellBtn(d, k + 1)}</div>`).join("")}
    </section>
    ${historyCard()}`;
  setFlaps($("heroTime"), time);
  shownTime = time;
  $("footer").textContent = `Stand ${data.now.slice(11)} Uhr · Daten: EFA (VRR), Open-Meteo`;
}

// ---------------------------------------------------------------- Detail-Ansichten
let opener = null;                                     // bekommt nach dem Schließen den Fokus zurück
function openSheet(title, html) {
  opener = null;
  $("sheetTitle").textContent = title;
  $("sheetBody").innerHTML = html;
  $("overlay").classList.add("open");
}
const closeSheet = () => { $("overlay").classList.remove("open"); opener?.focus({ preventScroll: true }); opener = null; };

function depSheet(d) {
  const [vClass, vText] = verdict(d);
  openSheet(`${d.time} nach ${d.destination}`, `
    <div class="hero-row">
      <div>
        <div class="bigtime num" style="font-size:36px">${timeHtml(d)}</div>
        <div class="sub">${esc(d.train)} · Gleis ${esc(d.platform ?? "?")}</div>
      </div>
    </div>
    ${rings(d)}
    <div class="verdict ${vClass}">${esc(vText)}</div>
    <div class="sec"><h4>Wie sicher?</h4>
      <div class="conf">${bars(d.confidence)} <span><b>${esc(d.confidence)}</b> – vermutlich zwischen ${pct(d.range[0])} und ${pct(d.range[1])} %. Grundlage: ${esc(d.confidenceNote)}.</span></div>
    </div>
    ${d.pOnTime != null ? `<div class="sec"><h4>Pünktlich am Ziel?</h4>
      <p class="note" style="margin:0 0 8px">${pct(d.pOnTime)} % – fährt bis ${esc(d.destination)} <b>und</b> kommt dort mit höchstens +${d.limit} min an
      (planmäßig ${esc(d.arrPlanned)}${d.delayNow > 0 ? `, jetzt erwartet ${esc(d.arrExpected)}` : ""}).
      Grundlage: ${d.nArr >= 20 ? `${d.nArr} erfasste Ankünfte` : "noch kaum eigene Ankünfte, vor allem Annahmen"} und die Live-Verspätung.</p>
      <div class="chips" data-late>${(data.lateLimits ?? [30]).map((x) => `<button data-late="${x}" aria-pressed="${x === d.limit}">+${x}</button>`).join("")}</div>
      <p class="note" style="margin-top:6px">So viel Verspätung ist für dich noch ok (z. B. bis zur Vorlesung).</p></div>` : ""}
    ${d.reasons.length ? `<div class="sec"><h4>Warum</h4>${d.reasons.map((r) => `<div class="why"><span class="dot ${r.level}"></span><span>${esc(r.text)}</span></div>`).join("")}</div>` : ""}
    ${d.infos?.length ? `<div class="sec"><h4>Meldungen</h4>${d.infos.map((t) => `<div class="why"><span class="dot bad"></span><span>${esc(t)}</span></div>`).join("")}</div>` : ""}
    <div class="sec"><h4>Zuglauf</h4><ul class="stops">${d.timeline.map((s) => `
      <li class="${[s.past && "past", (s.mine || s.dest) && "mine", s.cancelled && "x"].filter(Boolean).join(" ")}">
        <span class="num">${s.time ?? ""}</span><span>${esc(s.station)}</span>
        <span>${s.cancelled ? "fällt aus" : s.delay ? `<span class="bad">+${s.delay}</span>` : ""}</span></li>`).join("")}</ul></div>`);
}

function onboardSheet(o) {
  openSheet(`Unterwegs: ${o.depTime} ab ${data.station.name}`, `
    <div class="verdict ${o.endsAt ? "v-bad" : "v-good"}" style="margin-top:0">${o.endsAt
      ? `Endet in ${esc(o.endsAt)} – nicht bis ${esc(o.destination)}`
      : `Fährt bis ${esc(o.destination)} · Ankunft ${esc(o.eta)}${o.etaDelay ? ` (+${o.etaDelay})` : ""}`}</div>
    <div class="sec"><h4>Wo ist die Bahn?</h4><div class="why"><span class="dot"></span><span>${esc(o.position)} · Live-Daten von ${esc(o.seen?.slice(11) ?? "?")} Uhr</span></div>
      ${o.endsAt ? `<div class="why"><span class="dot bad"></span><span>Teilausfall gemeldet${o.endsKnownAt ? ` um ${esc(o.endsKnownAt)}` : ""} – Anschluss ab ${esc(o.endsAt)} planen</span></div>`
        : `<div class="why"><span class="dot"></span><span>Bis zur Ankunft wird die Bahn weiter beobachtet. Späte Teilausfälle meldet die App hier sofort.</span></div>`}</div>
    ${o.infos?.length ? `<div class="sec"><h4>Meldungen</h4>${o.infos.map((t) => `<div class="why"><span class="dot bad"></span><span>${esc(t)}</span></div>`).join("")}</div>` : ""}
    <div class="sec"><h4>Zuglauf</h4><ul class="stops">${o.timeline.map((s) => `
      <li class="${[s.past && "past", (s.mine || s.dest) && "mine", s.cancelled && "x"].filter(Boolean).join(" ")}">
        <span class="num">${s.time ?? ""}</span><span>${esc(s.station)}</span>
        <span>${s.cancelled ? "fällt aus" : s.delay ? `<span class="bad">+${s.delay}</span>` : ""}</span></li>`).join("")}</ul></div>`);
}

async function todaySheet() {
  const b = data.basis;
  openSheet(`Lage in ${data.station.name}`, `
    <div class="kv">
      <div>Heute ausgefallen / nicht durchgefahren</div><div class="num">${b.cToday} von ${b.nToday}</div>
      <div>Ausfallquote letzte 14 Tage</div><div class="num">${b.last14.n ? pct(b.last14.c / b.last14.n) + " %" : "–"}</div>
      <div>Erfasste Fahrten (Historie)</div><div class="num">${b.nHist}</div>
    </div>
    ${b.nHist < 50 ? `<p class="note">Noch wenig Historie – die Prozentzahlen stützen sich vor allem auf Live-Meldungen und eine Annahme von ca. 10 % Ausfällen.</p>` : ""}
    <div class="sec"><h4>Ausfälle je Abfahrtszeit</h4><div id="slots" class="note">Lade …</div></div>`);
  const rows = await fetch(`/api/stats?station=${encodeURIComponent(data.station.id)}&dir=${data.dir}`).then((r) => r.json()).catch(() => null);
  const el = $("slots");
  if (!el) return;
  el.outerHTML = rows?.length ? `<table>${rows.map((r) => {
    const q = (r.c + r.p) / r.n;
    return `<tr><td class="num">${r.slot}</td><td style="width:40%"><div class="bar"><i style="width:${Math.max(q * 100, 2)}%;background:var(--${lvl(1 - q)})"></i></div></td>
      <td class="r num">${pct(q)} % von ${r.n}</td></tr>`;
  }).join("")}</table>` : `<p class="note">Noch keine abgeschlossenen Fahrten.</p>`;
}

function lineSheet() {
  const t = (data.traffic ?? []).slice().sort((a, b) => (b.cancelled + b.partial) - (a.cancelled + a.partial) || b.delay - a.delay);
  openSheet("Strecke Dortmund – Münster", `
    <div id="bigmap" class="paper">${mapSvg(400, 150, true)}</div>
    <p class="note">Alle Züge, die gerade auf der teils eingleisigen Strecke unterwegs sind. Verspätete Züge können deine Bahn an Kreuzungen aufhalten.</p>
    ${t.length ? `<table>${t.map((x) => `<tr><td><b>${esc(x.train)}</b> ${trainArt(kindOf(x.train), x.dir)}<br><span class="muted" style="font-size:12px">${x.dir === "ms" ? "→ Münster" : "→ Dortmund"} · ${esc(x.at)}</span></td>
      <td class="r num ${x.cancelled || x.partial ? "bad" : x.delay >= 5 ? "warn" : "good"}" style="font-weight:700">${x.cancelled ? "fällt aus" : x.partial ? "endet vorzeitig" : x.delay ? `+${x.delay} min` : "pünktlich"}</td></tr>`).join("")}</table>`
      : `<p class="note">Gerade keine Züge erfasst.</p>`}`);
}

function weatherSheet() {
  const w = data.weather;
  const hits = data.departures.flatMap((d) => d.reasons.filter((r) => /Sturm|Schnee|Frost|Hitze|Starkregen/.test(r.text)).map((r) => `${d.time}: ${r.text}`));
  openSheet("Wetter an der Strecke", w ? `
    <div class="kv">
      <div>Temperatur</div><div class="num">${Math.round(w.temp)} °C</div>
      <div>Windböen</div><div class="num">${Math.round(w.gusts)} km/h</div>
      <div>Niederschlag</div><div class="num">${w.precip} mm/h${w.snow ? " (Schnee)" : ""}</div>
    </div>
    ${w.alert ? `<p class="note warn"><b>${esc(w.alert)}</b></p>` : ""}
    <div class="sec"><h4>Einfluss auf deine nächsten Bahnen</h4>${hits.length ? hits.map((h) => `<div class="why"><span class="dot warn"></span><span>${esc(h)}</span></div>`).join("") : `<p class="note">Kein kritisches Wetter in den nächsten Stunden.</p>`}</div>
    <p class="note">Sturm, Schnee/Glätte, Frost, Hitze und Starkregen erhöhen das Ausfallrisiko. Wie stark, lernt die App aus den eigenen Daten.</p>` : `<p class="note">Noch keine Wetterdaten.</p>`);
}

function accuracySheet() {
  const a = data.accuracy;
  openSheet("Treffsicherheit", `
    <p class="note" style="margin-top:0">Die App hält jede Prognose 60, 30 und 10 min vor Abfahrt fest und vergleicht sie danach mit dem, was wirklich passiert ist. Liegt sie in einem Bereich daneben, korrigiert sie sich dort selbst.</p>
    ${a?.n >= 20 ? `<table>${a.groups.filter((g) => g.n).map((g) => `<tr><td>Prognose ${g.label}</td>
      <td class="r num">sagte Ø ${pct(g.avg)} % · gefahren <b style="color:var(--text)">${Math.round((100 * g.ran) / g.n)} %</b> (${g.n})</td></tr>`).join("")}</table>
      ${a.fails30 ? `<p class="note">Von ${a.fails30} Ausfällen/Teilausfällen waren ${a.warned30} schon 30 min vorher unter 60 % markiert.</p>` : ""}`
      : `<p class="note">Bisher ${a?.n ?? 0} geprüfte Prognosen – die Auswertung erscheint ab 20.</p>`}
    <div class="sec"><h4>Pünktlich am Ziel (max. +30 min)</h4>${a?.onTime?.n >= 10
      ? `<div class="kv"><div>Prognose lag richtig</div><div class="num">${a.onTime.hit} von ${a.onTime.n} (${pct(a.onTime.hit / a.onTime.n)} %)</div>
         <div>Zu spät / nicht angekommen</div><div class="num">${a.onTime.late}, davon vorher gewarnt ${a.onTime.warned}</div></div>`
      : `<p class="note">Bisher ${a?.onTime?.n ?? 0} geprüfte Pünktlich-Prognosen – Auswertung ab 10.</p>`}</div>`);
}

// ---------------------------------------------------------------- Laden & Ereignisse
async function load() {
  if (loading) return;
  loading = true;
  $("refresh").classList.add("spin");
  try {
    const res = await fetch(`/api/status?station=${encodeURIComponent(station)}&to=${encodeURIComponent(dest)}&dir=${dir}&late=${lateLimit}`);
    data = await res.json();
    clockOffset = Date.now() - (wallMs(data.now) + 30000);
    if (data.station?.id) station = data.station.id;
    if (data.to?.id) dest = data.to.id;
    if (data.dir) dir = data.dir;
    render(res.headers.get("x-from-cache") === "1");
  } catch {
    render(true);
    if (!data) $("content").innerHTML = `<div class="card skeleton">Keine Verbindung und noch keine gespeicherten Daten.</div>`;
  } finally {
    loading = false;
    $("refresh").classList.remove("spin");
  }
}
function reset() {
  data = null;
  $("content").innerHTML = `<div class="card skeleton">Lade Abfahrten …</div>`;
  load();
}

for (const id of ["station", "dest"]) $(id).addEventListener("click", () => haltSheet(id));
$("swap").addEventListener("click", () => { $("swap").classList.toggle("turn"); setRoute(dest, station); });
$("content").addEventListener("click", (e) => {
  const ob = e.target.closest("[data-onboard]");
  if (ob) return onboardSheet(data.onboard[+ob.dataset.onboard]);
  const bell = e.target.closest("[data-bell]");
  if (bell) return bellSheet(data.departures[+bell.dataset.bell]);
  const dep = e.target.closest("[data-dep]");
  if (dep) return depSheet(data.departures[+dep.dataset.dep]);
  const s = e.target.closest("[data-sheet]")?.dataset.sheet;
  ({ today: todaySheet, line: lineSheet, weather: weatherSheet, accuracy: accuracySheet, history: historySheet })[s]?.();
});
$("overlay").addEventListener("click", (e) => {
  const late = e.target.closest("button[data-late]")?.dataset.late;
  if (late) { lateLimit = +late; localStorage.setItem("late", late); closeSheet(); return reset(); }
  if (e.target.closest("[data-close]")) closeSheet();
});
document.addEventListener("keydown", (e) => e.key === "Escape" && closeSheet());
$("refresh").addEventListener("click", load);
$("bells").addEventListener("click", () => bellsSheet());
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && load());
setInterval(() => document.visibilityState === "visible" && !$("overlay").classList.contains("open") && load(), 60_000);

// Züge auf der Karte alle 5 s weiterbewegen (Position aus den Fahrzeiten, ohne neuen Abruf)
setInterval(() => {
  if (!data || document.visibilityState !== "visible") return;
  const box = $("mapbox"); if (box) box.innerHTML = mapSvg(360, 138);
  const big = $("bigmap"); if (big) big.innerHTML = mapSvg(400, 150, true);
}, 5000);

renderControls();
load();
$("now").innerHTML = CLOCK;
tickNow();
setInterval(tickNow, 1000);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});   // nächster Versuch beim Setzen einer Glocke
syncWatches();
