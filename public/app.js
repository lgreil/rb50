// RB50 – Dashboard: oben das Wichtigste, Details per Antippen im Bottom Sheet.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const DIRS = [{ id: "ms", label: "→ Münster" }, { id: "do", label: "→ Dortmund" }];

// Link-Parameter (?dir=do&station=…) haben Vorrang, z. B. für ein Lesezeichen „Rückweg“
const qp = new URLSearchParams(location.search);
let dir = qp.get("dir") || localStorage.getItem("dir") || "ms";
let station = qp.get("station") || localStorage.getItem("station") || "";
let data = null;
let loading = false;

// ---------------------------------------------------------------- Helfer
const lvl = (p) => (p >= 0.85 ? "good" : p >= 0.6 ? "warn" : "bad");
const pct = (p) => Math.round(p * 100);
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
  if (d.pRun >= 0.85) return ["v-good", `Fährt sehr wahrscheinlich bis ${d.destination}`];
  if (d.pRun >= 0.6) return ["v-warn", "Wackelig – Plan B bereithalten"];
  return ["v-bad", "Fällt eher aus – Alternative suchen"];
}
const short = (d) => d.state === "cancelled" ? "Fällt aus" : d.state === "partial" ? `nur bis ${d.endsAt}`
  : d.reasons.find((r) => r.level !== "info")?.text ?? (d.expectedDelay > 0 ? `+${d.expectedDelay} min` : "planmäßig");
const BARS = { hoch: 3, mittel: 2, gering: 1 };
const bars = (c) => `<span class="bars">${[1, 2, 3].map((k) => `<i class="${k <= BARS[c] ? "on" : ""}"></i>`).join("")}</span>`;

function ring(p, dest) {
  const r = 41, c = 2 * Math.PI * r;
  return `<div class="ring"><svg viewBox="0 0 96 96"><circle cx="48" cy="48" r="${r}" fill="none" stroke="var(--track)" stroke-width="9"/>
    <circle cx="48" cy="48" r="${r}" fill="none" stroke="var(--${lvl(p)})" stroke-width="9" stroke-linecap="round" stroke-dasharray="${c * p} ${c}"/></svg>
    <div><b class="num">${pct(p)}%</b><small>bis ${esc(dest)}</small></div></div>`;
}

// ---------------------------------------------------------------- Dashboard
function renderControls() {
  const stations = data?.stations ?? [];
  if (stations.length) $("station").innerHTML = stations.map((s) =>
    `<option value="${esc(s.id)}"${s.id === data.station?.id ? " selected" : ""}>${esc(s.name)}</option>`).join("");
  $("dirs").innerHTML = DIRS.map((d) => `<button data-dir="${d.id}" aria-pressed="${d.id === dir}">${d.label}</button>`).join("");
}

function render(offline = false) {
  renderControls();
  const banners = [];
  if (offline && data) banners.push(`Offline – Stand von ${esc(data.now.slice(11))} Uhr.`);
  if (data?.error) banners.push("Live-Daten gerade nicht abrufbar. Gezeigt wird der letzte Stand.");
  $("banner").innerHTML = banners.map((b) => `<div class="banner">${b}</div>`).join("");
  if (!data) return;
  const deps = data.departures;
  if (!deps.length) { $("content").innerHTML = `<div class="card skeleton">Keine Abfahrten in den nächsten Stunden.</div>`; return; }

  const [next, ...rest] = deps;
  const [vClass, vText] = verdict(next);
  const top = next.reasons.filter((r) => r.level !== "info");
  const b = data.basis;
  const delayed = (data.traffic ?? []).filter((t) => t.cancelled || t.delay >= 5).sort((x, y) => y.delay - x.delay);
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
      <div class="ob-sub">${esc(o.position)}${o.endsAt ? ` · an ${esc(o.eta)}` : ` · ${pct(o.pReach)} % kommt durch`}</div>
    </button>`).join("")}
    <section class="card hero">
      <div class="hero-row">
        <div>
          <div class="eyebrow">Nächste Bahn · ${untilText(next)}</div>
          <div class="bigtime num">${timeHtml(next)}</div>
          <div class="sub">Gleis ${esc(next.platform ?? "?")}${next.expectedDelay > 0 && next.state !== "cancelled" ? ` · <span class="bad">+${next.expectedDelay} min</span>` : ""}</div>
        </div>
        ${ring(next.pRun, next.destination)}
      </div>
      <div class="verdict ${vClass}">${esc(vText)}</div>
      ${top[0] ? `<div class="why"><span class="dot ${top[0].level}"></span><span>${esc(top[0].text)}</span></div>` : ""}
      <div class="hero-foot">
        <span class="conf">${bars(next.confidence)} Sicherheit ${esc(next.confidence)} · ${pct(next.range[0])}–${pct(next.range[1])} %</span>
        <button class="more" data-dep="0">Details${top.length > 1 ? ` (+${top.length - 1})` : ""} ›</button>
      </div>
    </section>

    <div class="tiles">
      <button class="tile" data-sheet="today">
        <span class="k">Heute</span>
        <span class="v num ${!b.cToday ? "good" : b.cToday / Math.max(b.nToday, 1) > 0.25 ? "bad" : "warn"}">${b.cToday}/${b.nToday}</span>
        <span class="s">ausgefallen · 14 Tage: ${b.last14.n ? pct(b.last14.c / b.last14.n) + " %" : "–"}</span>
      </button>
      <button class="tile" data-sheet="line">
        <span class="k">Strecke</span>
        <span class="v ${delayed.length ? "warn" : "good"}">${delayed.length ? esc(delayed[0].train) : "frei"}</span>
        <span class="s">${delayed.length ? (delayed[0].cancelled ? "fällt aus" : `+${delayed[0].delay} min`) + (delayed.length > 1 ? ` · ${delayed.length - 1} weitere` : "") : "alle Züge pünktlich"}</span>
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
        <button class="row" data-dep="${k + 1}">
          <span class="t num">${d.state === "cancelled" ? `<s>${d.time}</s>` : realTime(d)}<small>${d.expectedDelay > 0 && d.state !== "cancelled" ? `<span class="bad">+${d.expectedDelay}</span>` : `Gl. ${esc(d.platform ?? "?")}`}</small></span>
          <span class="info">${esc(short(d))}</span>
          <span class="pill num ${lvl(d.pRun)}">${pct(d.pRun)}%</span>
        </button>`).join("")}
    </section>`;
  $("footer").textContent = `Stand ${data.now.slice(11)} Uhr · Daten: EFA (VRR), Open-Meteo`;
}

// ---------------------------------------------------------------- Detail-Ansichten
function openSheet(title, html) {
  $("sheetTitle").textContent = title;
  $("sheetBody").innerHTML = html;
  $("overlay").classList.add("open");
}
const closeSheet = () => $("overlay").classList.remove("open");

function depSheet(d) {
  const [vClass, vText] = verdict(d);
  openSheet(`${d.time} nach ${d.destination}`, `
    <div class="hero-row">
      <div>
        <div class="bigtime num" style="font-size:36px">${timeHtml(d)}</div>
        <div class="sub">${esc(d.train)} · Gleis ${esc(d.platform ?? "?")}</div>
      </div>
      ${ring(d.pRun, d.destination)}
    </div>
    <div class="verdict ${vClass}">${esc(vText)}</div>
    <div class="sec"><h4>Wie sicher?</h4>
      <div class="conf">${bars(d.confidence)} <span><b>${esc(d.confidence)}</b> – vermutlich zwischen ${pct(d.range[0])} und ${pct(d.range[1])} %. Grundlage: ${esc(d.confidenceNote)}.</span></div>
    </div>
    ${d.reasons.length ? `<div class="sec"><h4>Warum</h4>${d.reasons.map((r) => `<div class="why"><span class="dot ${r.level}"></span><span>${esc(r.text)}</span></div>`).join("")}</div>` : ""}
    ${d.infos?.length ? `<div class="sec"><h4>Meldungen</h4>${d.infos.map((t) => `<div class="why"><span class="dot bad"></span><span>${esc(t)}</span></div>`).join("")}</div>` : ""}
    <div class="sec"><h4>Zuglauf</h4><ul class="stops">${d.timeline.map((s) => `
      <li class="${[s.past && "past", s.mine && "mine", s.cancelled && "x"].filter(Boolean).join(" ")}">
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
      <li class="${[s.past && "past", s.mine && "mine", s.cancelled && "x"].filter(Boolean).join(" ")}">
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
  const rows = await fetch(`/api/stats?station=${encodeURIComponent(data.station.id)}&dir=${dir}`).then((r) => r.json()).catch(() => null);
  const el = $("slots");
  if (!el) return;
  el.outerHTML = rows?.length ? `<table>${rows.map((r) => {
    const q = (r.c + r.p) / r.n;
    return `<tr><td class="num">${r.slot}</td><td style="width:40%"><div class="bar"><i style="width:${Math.max(q * 100, 2)}%;background:var(--${lvl(1 - q)})"></i></div></td>
      <td class="r num">${pct(q)} % von ${r.n}</td></tr>`;
  }).join("")}</table>` : `<p class="note">Noch keine abgeschlossenen Fahrten.</p>`;
}

function lineSheet() {
  const t = (data.traffic ?? []).slice().sort((a, b) => (b.cancelled - a.cancelled) || b.delay - a.delay);
  openSheet("Strecke Dortmund – Münster", `
    <p class="note" style="margin-top:0">Alle Züge, die gerade auf der teils eingleisigen Strecke unterwegs sind. Verspätete Züge können deine Bahn an Kreuzungen aufhalten.</p>
    ${t.length ? `<table>${t.map((x) => `<tr><td><b>${esc(x.train)}</b><br><span class="muted" style="font-size:12px">${x.dir === "ms" ? "→ Münster" : "→ Dortmund"} · ${esc(x.at)}</span></td>
      <td class="r num ${x.cancelled ? "bad" : x.delay >= 5 ? "warn" : "good"}" style="font-weight:700">${x.cancelled ? "fällt aus" : x.delay ? `+${x.delay} min` : "pünktlich"}</td></tr>`).join("")}</table>`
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
      : `<p class="note">Bisher ${a?.n ?? 0} geprüfte Prognosen – die Auswertung erscheint ab 20.</p>`}`);
}

// ---------------------------------------------------------------- Laden & Ereignisse
async function load() {
  if (loading) return;
  loading = true;
  $("refresh").classList.add("spin");
  try {
    const res = await fetch(`/api/status?station=${encodeURIComponent(station)}&dir=${dir}`);
    data = await res.json();
    if (data.station?.id && !station) station = data.station.id;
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

$("dirs").addEventListener("click", (e) => {
  const id = e.target.closest("button")?.dataset.dir;
  if (!id || id === dir) return;
  dir = id; localStorage.setItem("dir", id); renderControls(); reset();
});
$("station").addEventListener("change", (e) => { station = e.target.value; localStorage.setItem("station", station); reset(); });
$("content").addEventListener("click", (e) => {
  const ob = e.target.closest("[data-onboard]");
  if (ob) return onboardSheet(data.onboard[+ob.dataset.onboard]);
  const dep = e.target.closest("[data-dep]");
  if (dep) return depSheet(data.departures[+dep.dataset.dep]);
  const s = e.target.closest("[data-sheet]")?.dataset.sheet;
  ({ today: todaySheet, line: lineSheet, weather: weatherSheet, accuracy: accuracySheet })[s]?.();
});
$("overlay").addEventListener("click", (e) => e.target.closest("[data-close]") && closeSheet());
document.addEventListener("keydown", (e) => e.key === "Escape" && closeSheet());
$("refresh").addEventListener("click", load);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && load());
setInterval(() => document.visibilityState === "visible" && !$("overlay").classList.contains("open") && load(), 60_000);

renderControls();
load();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
