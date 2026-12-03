const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const DIRS = [{ id: "ms", label: "Richtung Münster" }, { id: "do", label: "Richtung Dortmund" }];

let dir = localStorage.getItem("dir") || "ms";
let station = localStorage.getItem("station") || "";
let lastData = null;
let loading = false;
const openRows = new Set();

const level = (p) => (p >= 0.85 ? "good" : p >= 0.6 ? "warn" : "bad");
const color = (p) => `var(--${level(p)})`;
const pct = (p) => Math.round(p * 100);
const toMin = (s) => Date.parse(s.replace(" ", "T") + ":00Z") / 60000;
function addTime(hhmm, min) {
  const [h, m] = hhmm.split(":").map(Number);
  const t = (h * 60 + m + min + 1440) % 1440;
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}
function inMinutes(d, nowStr) {
  const m = Math.round(toMin(d.planned) + (d.expectedDelay || 0) - toMin(nowStr));
  if (m <= 0) return "jetzt";
  if (m < 60) return `in ${m} min`;
  return `in ${Math.floor(m / 60)} h ${m % 60} min`;
}

function verdict(d) {
  if (d.state === "cancelled") return ["v-bad", "Fällt aus"];
  if (d.state === "partial") return ["v-bad", `Fährt nur bis ${d.endsAt} – nicht bis ${d.destination}`];
  if (d.pRun >= 0.85) return ["v-good", `Kommt und fährt sehr wahrscheinlich bis ${d.destination}`];
  if (d.pRun >= 0.6) return ["v-warn", "Wackelig – Plan B im Kopf behalten"];
  return ["v-bad", "Fällt eher aus – Alternative suchen"];
}

function ring(p, dest) {
  const r = 46, c = 2 * Math.PI * r;
  return `<div class="ring" aria-label="${pct(p)} Prozent Wahrscheinlichkeit">
    <svg viewBox="0 0 108 108"><circle cx="54" cy="54" r="${r}" fill="none" stroke="var(--track)" stroke-width="10"/>
    <circle cx="54" cy="54" r="${r}" fill="none" stroke="${color(p)}" stroke-width="10" stroke-linecap="round"
      stroke-dasharray="${c * p} ${c}"/></svg>
    <div class="num"><div><b>${pct(p)}&thinsp;%</b><small>bis ${esc(dest)}</small></div></div></div>`;
}

const timeHtml = (d) => d.state === "cancelled" ? `<s>${d.time}</s>`
  : d.expectedDelay > 0 ? `<s>${d.time}</s>${addTime(d.time, d.expectedDelay)}` : d.time;

const reasonsHtml = (d) => d.reasons.length
  ? `<ul class="reasons">${d.reasons.map((r) => `<li class="${r.level}">${esc(r.text)}</li>`).join("")}</ul>` : "";
const infosHtml = (d) => d.infos?.length ? `<div class="infos">${d.infos.map(esc).join("<br>")}</div>` : "";

function routeHtml(d, open = false) {
  return `<details class="route"${open ? " open" : ""}><summary>Zuglauf anzeigen</summary><ul class="stops">${d.timeline.map((s) => `
    <li class="${[s.past && "past", s.mine && "mine", s.cancelled && "x"].filter(Boolean).join(" ")}">
      <span>${s.time ?? ""}</span><span>${esc(s.station)}</span>
      <span>${s.cancelled ? "fällt aus" : s.delay ? `<span class="d">+${s.delay}</span>` : ""}</span></li>`).join("")}
  </ul></details>`;
}

function renderControls(data) {
  const stations = data?.stations ?? [];
  if (stations.length) {
    $("station").innerHTML = stations.map((s) =>
      `<option value="${esc(s.id)}"${s.id === (data.station?.id ?? station) ? " selected" : ""}>${esc(s.name)}</option>`).join("");
  }
  $("routes").innerHTML = DIRS.map((r) =>
    `<button data-dir="${r.id}" aria-pressed="${r.id === dir}">${esc(r.label)}</button>`).join("");
}

function render(data, { offline = false } = {}) {
  renderControls(data);
  const banners = [];
  if (offline && data) banners.push(`Offline – angezeigt wird der Stand von ${esc(data.now?.slice(11))} Uhr.`);
  if (data?.error) banners.push(`Live-Daten gerade nicht abrufbar (${esc(data.error)}). Gezeigt wird der letzte Stand.`);
  $("banner").innerHTML = banners.map((b) => `<div class="banner">${b}</div>`).join("");
  if (!data) return;

  const deps = data.departures;
  if (!deps.length) {
    $("content").innerHTML = `<div class="card skeleton">Keine Abfahrten in den nächsten Stunden gefunden.</div>`;
    $("footer").textContent = "";
    return;
  }
  const [next, ...rest] = deps;
  const [vClass, vText] = verdict(next);
  const b = data.basis;
  const rate14 = b.last14.n ? Math.round((100 * b.last14.c) / b.last14.n) + " %" : "–";

  $("content").innerHTML = `
    <section class="card hero">
      <div>
        <div class="label">Nächste Bahn · ${inMinutes(next, data.now)}</div>
        <div class="time">${timeHtml(next)}</div>
        <div class="sub">nach ${esc(next.destination)}${next.platform ? ` · Gleis ${esc(next.platform)}` : ""}
          ${next.expectedDelay > 0 && next.state !== "cancelled" ? ` · <span class="delay">+${next.expectedDelay} min</span>` : ""}</div>
      </div>
      ${ring(next.pRun, next.destination)}
      <div class="verdict ${vClass}">${esc(vText)}</div>
      ${reasonsHtml(next)}
      ${infosHtml(next)}
      ${routeHtml(next)}
    </section>

    <section class="card">
      <div class="label">Danach</div>
      <ul class="list">${rest.map((d, k) => {
        const open = openRows.has(d.planned);
        const note = d.state === "cancelled" ? '<span class="x">Fällt aus</span>'
          : d.state === "partial" ? `<span class="x">nur bis ${esc(d.endsAt)}</span>`
          : esc(d.reasons[0]?.text ?? d.train);
        return `<li data-k="${esc(d.planned)}" class="${open ? "open" : ""}">
          <div class="t">${d.state === "cancelled" ? `<s>${d.time}</s>` : d.expectedDelay > 0 ? addTime(d.time, d.expectedDelay) : d.time}<small>${d.expectedDelay > 0 && d.state !== "cancelled" ? `<span class="delay">+${d.expectedDelay}</span>` : `Gl. ${esc(d.platform ?? "?")}`}</small></div>
          <div>
            <div class="bar"><i style="width:${pct(d.pRun)}%;background:${color(d.pRun)}"></i></div>
            <div class="meta-line">${note}</div>
          </div>
          <div class="pct" style="color:${color(d.pRun)}">${pct(d.pRun)} %</div>
          ${open ? `<div class="more">${reasonsHtml(d)}${infosHtml(d)}${routeHtml(d, true)}</div>` : ""}
        </li>`;
      }).join("")}
      </ul>
    </section>

    <section class="card">
      <div class="facts">
        <div><b>${b.cToday}/${b.nToday}</b><span>heute ausgefallen</span></div>
        <div><b>${rate14}</b><span>Ausfälle 14 Tage</span></div>
        <div><b>${b.nHist}</b><span>Fahrten erfasst</span></div>
      </div>
      ${b.nHist < 50 ? `<p class="note">Noch wenig Historie: Die Prozentzahl stützt sich vor allem auf Live-Meldungen (Ausfälle, Teilausfälle, Gegenzug) und eine Annahme von ca. 10 % Ausfällen. Nach 2–3 Wochen wird sie genauer.</p>` : ""}
    </section>

    <section class="card">
      <details id="stats"><summary>Ausfälle je Abfahrtszeit</summary><div id="statsBody" class="note">Lade …</div></details>
    </section>`;
  $("footer").textContent = `Stand ${data.now.slice(11)} Uhr${data.lastSeen ? ` · Live-Daten von ${data.lastSeen.slice(11)}` : ""} · Quelle: EFA (VRR)`;
  $("stats").addEventListener("toggle", (e) => e.target.open && loadStats());
}

async function loadStats() {
  const id = lastData?.station?.id ?? station;
  const rows = await fetch(`/api/stats?station=${encodeURIComponent(id)}&dir=${dir}`).then((r) => r.json()).catch(() => null);
  if (!rows?.length) { $("statsBody").textContent = "Noch keine abgeschlossenen Fahrten."; return; }
  $("statsBody").innerHTML = `<table>${rows.map((r) => {
    const q = (r.c + r.p) / r.n;
    return `<tr><td>${r.slot}</td><td style="width:42%"><div class="bar"><i style="width:${Math.max(q * 100, 2)}%;background:${color(1 - q)}"></i></div></td>
      <td class="r">${Math.round(q * 100)} % von ${r.n}${r.p ? ` (${r.p}× Teilausfall)` : ""}</td></tr>`;
  }).join("")}</table>`;
}

async function load() {
  if (loading) return;
  loading = true;
  $("refresh").classList.add("spin");
  try {
    const res = await fetch(`/api/status?station=${encodeURIComponent(station)}&dir=${dir}`);
    const data = await res.json();
    lastData = data;
    if (data.station?.id && !station) station = data.station.id;
    render(data, { offline: res.headers.get("x-from-cache") === "1" });
  } catch {
    render(lastData, { offline: true });
    if (!lastData) $("content").innerHTML = `<div class="card skeleton">Keine Verbindung und noch keine gespeicherten Daten.</div>`;
  } finally {
    loading = false;
    $("refresh").classList.remove("spin");
  }
}

function reset() {
  lastData = null;
  openRows.clear();
  $("content").innerHTML = `<div class="card skeleton">Lade Abfahrten …</div>`;
  load();
}

$("routes").addEventListener("click", (e) => {
  const id = e.target.closest("button")?.dataset.dir;
  if (!id || id === dir) return;
  dir = id;
  localStorage.setItem("dir", id);
  renderControls(lastData);
  reset();
});
$("station").addEventListener("change", (e) => {
  station = e.target.value;
  localStorage.setItem("station", station);
  reset();
});
$("content").addEventListener("click", (e) => {
  const li = e.target.closest(".list > li");
  if (!li || e.target.closest("details")) return;
  const k = li.dataset.k;
  openRows.has(k) ? openRows.delete(k) : openRows.add(k);
  render(lastData);
});
$("refresh").addEventListener("click", load);
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && load());
setInterval(() => document.visibilityState === "visible" && load(), 60_000);

renderControls(null);
load();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js");
