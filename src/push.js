// Glocken: gemerkte Bahnen (eine einzelne oder jede zu einer Uhrzeit) überwachen und per Web Push melden.
// Verschlüsselung (RFC 8291) und Absender-Signatur (VAPID, RFC 8292) nur mit WebCrypto, ohne Abhängigkeiten.
import { addMin, arrAt, endsEarly, fmt, getMeta, late, lineStations, minutes, parseLocal, rowToTrip, status, stopOutcome, withGoal } from "./core.js";

const WATCH_FROM = 120;      // ab so vielen Minuten vor Abfahrt werden Änderungen gemeldet
const REMIND_AT = 30;        // so viele Minuten vor Abfahrt kommt die Prognose
const DELAY_UP = 5;          // neue Meldung, wenn die Verspätung um so viele Minuten wächst …
const DELAY_DOWN = 3;        // … oder schrumpft (früher als zuletzt gemeldet: sonst verpasst man sie)
const MAX_WATCHES = 20;      // je Gerät
const MAX_PUSHES = 40;       // je Lauf (Cloudflare erlaubt im Gratis-Tarif 50 Abrufe), der Rest folgt im nächsten
const MAX_FAILS = 20;        // so oft in Folge darf der Push-Dienst ablehnen, dann wird das Gerät vergessen
const SUBJECT = "https://rb50.ailabortae.workers.dev";   // Absender-Kontakt für die Push-Dienste
// Nur echte Push-Dienste: der Worker soll sich nicht zu beliebigen Adressen schicken lassen
const PUSH_HOSTS = /^(fcm\.googleapis\.com|([\w-]+\.)*push\.services\.mozilla\.com|([\w-]+\.)*push\.apple\.com|([\w-]+\.)*notify\.windows\.com)$/;

// ---------------------------------------------------------------- Kodierung & Krypto
const enc = new TextEncoder();
export const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const EC = { name: "ECDH", namedCurve: "P-256" }, SIGN = { name: "ECDSA", namedCurve: "P-256" };

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, len * 8));
}

/** Nachricht für ein Gerät verschlüsseln (aes128gcm). `keys`/`salt` nur für den Test mit dem RFC-Beispiel. */
export async function encrypt(text, p256dh, auth, keys, salt = crypto.getRandomValues(new Uint8Array(16))) {
  keys ??= await crypto.subtle.generateKey(EC, true, ["deriveBits"]);
  const ua = unb64(p256dh);
  const as = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", ua, EC, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, keys.privateKey, 256));
  const ikm = await hkdf(unb64(auth), shared, concat(enc.encode("WebPush: info\0"), ua, as), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(enc.encode(text), new Uint8Array([2])));
  return concat(salt, new Uint8Array([0, 0, 16, 0, as.length]), as, new Uint8Array(body));   // Satzlänge 4096
}

/** Schlüsselpaar des Absenders: entsteht beim ersten Gebrauch und bleibt in der Datenbank. */
async function vapid(db) {
  let v = await getMeta(db, "vapid");
  if (!v) {
    const k = await crypto.subtle.generateKey(SIGN, true, ["sign", "verify"]);
    const fresh = JSON.stringify({ pub: b64(await crypto.subtle.exportKey("raw", k.publicKey)), jwk: await crypto.subtle.exportKey("jwk", k.privateKey) });
    await db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('vapid', ?)").bind(fresh).run();
    v = await getMeta(db, "vapid");   // bei gleichzeitigen Aufrufen gilt der erste
  }
  return JSON.parse(v);
}

async function sendPush(sub, msg, keys) {
  const part = (o) => b64(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: new URL(sub.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SUBJECT })}`;
  const priv = await crypto.subtle.importKey("jwk", keys.jwk, SIGN, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, priv, enc.encode(unsigned));
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: { authorization: `vapid t=${unsigned}.${b64(sig)}, k=${keys.pub}`, "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream", ttl: "1800", urgency: "high" },
    body: await encrypt(JSON.stringify(msg), sub.p256dh, sub.auth),
  });
  return res.status;
}

// ---------------------------------------------------------------- API
class BadRequest extends Error {}
const need = (ok, text) => { if (!ok) throw new BadRequest(text); };

async function checkSub(s) {
  let url, ok = false;
  try {
    url = new URL(s.endpoint);
    await crypto.subtle.importKey("raw", unb64(s.keys.p256dh), EC, false, []);   // wirft, wenn es kein Punkt der Kurve ist
    ok = unb64(s.keys.auth).length === 16;
  } catch { /* unten */ }
  need(ok && url.protocol === "https:" && !url.port && PUSH_HOSTS.test(url.hostname) && s.endpoint.length < 1000, "Ungültige Push-Anmeldung");
  return { endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth };
}

const ALL_DAYS = "0123456";   // 0 = Sonntag
/** Gilt eine Glocke für die Abfahrt an diesem Tag? */
const covers = (w, date) => (w.date ? w.date === date : w.days.includes(String(parseLocal(`${date} 00:00`).getUTCDay())));
const listWatches = async (db, endpoint) =>
  (await db.prepare('SELECT station, dest AS "to", time, date, days FROM watches WHERE endpoint = ? ORDER BY time, date').bind(endpoint).all()).results;

/**
 * Glocken lesen und setzen. Die Push-Adresse des Geräts ist geheim und dient als Ausweis,
 * sie steht deshalb nur im Rumpf, nie in der URL.
 *   GET  /api/push/key                                       -> { key }
 *   POST /api/push/watches { subscription, previous? }       -> { watches }   (previous: alte Adresse, zieht um)
 *   POST /api/push/set { subscription, station, to, time, date, mode: once | every | off, days? } -> { watches }
 *        days: Wochentage für „every“, z. B. "12345" für Mo–Fr (Standard: alle)
 */
export async function handlePush(req, db, path, now) {
  try {
    if (path === "/api/push/key" && req.method === "GET") return [{ key: (await vapid(db)).pub }];
    if (req.method !== "POST" || !["/api/push/watches", "/api/push/set"].includes(path)) return [{ error: "Nicht gefunden" }, 404];
    const b = await req.json().catch(() => null);
    const sub = await checkSub(b?.subscription);
    if (path === "/api/push/watches") {
      if (typeof b.previous === "string" && b.previous !== sub.endpoint) {
        await db.batch([
          db.prepare("INSERT OR REPLACE INTO push_subs(endpoint, p256dh, auth) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM push_subs WHERE endpoint = ?)")
            .bind(sub.endpoint, sub.p256dh, sub.auth, b.previous),
          db.prepare("UPDATE OR REPLACE watches SET endpoint = ? WHERE endpoint = ?").bind(sub.endpoint, b.previous),
          db.prepare("DELETE FROM push_subs WHERE endpoint = ?").bind(b.previous),
        ]);
      }
      return [{ watches: await listWatches(db, sub.endpoint) }];
    }

    const { station, to, time, date = "", mode, days = ALL_DAYS } = b;
    need(["once", "every", "off"].includes(mode), "Unbekannter Modus");
    need(/^([01]\d|2[0-3]):[0-5]\d$/.test(time), "Ungültige Uhrzeit");
    need(date === "" || /^\d{4}-\d\d-\d\d$/.test(date), "Ungültiges Datum");
    need(mode !== "once" || date >= fmt(addMin(now, -1440)).slice(0, 10), "Ungültiges Datum");
    need(typeof days === "string" && /^[0-6]{1,7}$/.test(days), "Ungültige Wochentage");
    const week = [...ALL_DAYS].filter((d) => days.includes(d)).join("");
    // „nur diese“, „jede“ und „aus“ schließen sich für denselben Tag aus: das Bisherige dazu entfernen.
    // Eine „jede“-Glocke für andere Wochentage bleibt bestehen.
    const drop = (await listWatches(db, sub.endpoint)).filter((w) => w.station === station && w.to === to && w.time === time
      && (mode === "every" ? w.date && covers({ days: week }, w.date) : date ? covers(w, date) : !w.date));
    if (mode !== "off") {
      const line = await lineStations(db);
      need(station !== to && [station, to].every((id) => line.some((s) => s.id === id)), "Unbekannte Haltestelle");
      const others = (await listWatches(db, sub.endpoint)).filter((w) => !(w.station === station && w.to === to && w.time === time
        && ((mode === "every" && !w.date) || drop.some((x) => x.date === w.date))));
      need(others.length < MAX_WATCHES, `Höchstens ${MAX_WATCHES} Glocken`);
    }
    await db.batch([
      ...drop.map((w) => db.prepare("DELETE FROM watches WHERE endpoint = ? AND station = ? AND dest = ? AND time = ? AND date = ?")
        .bind(sub.endpoint, w.station, w.to, w.time, w.date)),
      ...(mode === "off" ? [] : [
        db.prepare("INSERT INTO push_subs(endpoint, p256dh, auth) VALUES (?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth").bind(sub.endpoint, sub.p256dh, sub.auth),
        // nur die Tage ändern, den gemeldeten Stand behalten: sonst käme dieselbe Meldung noch einmal
        db.prepare("INSERT INTO watches(endpoint, station, dest, time, date, days) VALUES (?,?,?,?,?,?) ON CONFLICT DO UPDATE SET days = excluded.days")
          .bind(sub.endpoint, station, to, time, mode === "once" ? date : "", mode === "once" ? ALL_DAYS : week),
      ]),
      db.prepare("DELETE FROM push_subs WHERE endpoint = ? AND endpoint NOT IN (SELECT endpoint FROM watches)").bind(sub.endpoint),
    ]);
    return [{ watches: await listWatches(db, sub.endpoint) }];
  } catch (e) {
    if (e instanceof BadRequest) return [{ error: e.message }, 400];
    console.error("Glocke:", e.message);
    return [{ error: "Glocke konnte nicht gespeichert werden" }, 500];
  }
}

// ---------------------------------------------------------------- Überwachen
const pct = (p) => `${Math.round(p * 100)} %`;
const shortName = (n) => n.replace(" (Westf)", "").replace(" a. d. Lippe", "").replace(/ Bf$/, "");

/**
 * Was ist zu melden? `prev` ist der Stand, den das Gerät zuletzt mitgeteilt bekam.
 * Liefert den neuen Stand und, falls nötig, die Art der Meldung.
 */
export function decide(prev, cur) {
  const told = prev?.trip === cur.trip ? prev : { trip: cur.trip, kind: "ran", endsAt: null, delay: 0, reminded: false };
  const next = { ...told, kind: cur.kind, endsAt: cur.endsAt };
  const due = cur.left <= REMIND_AT && !told.reminded;
  if (due) next.reminded = true;
  if (cur.kind !== "ran") {
    return { next, type: cur.kind !== told.kind || cur.endsAt !== told.endsAt ? cur.kind : null };
  }
  const back = told.kind !== "ran";
  if (cur.gone) return { next, type: back ? "back" : null };
  const diff = cur.delay - told.delay;
  const type = back ? "back" : due ? "remind" : diff >= DELAY_UP || diff <= -DELAY_DOWN ? "delay" : null;
  if (type) next.delay = cur.delay;   // sonst alten Wert behalten: auch langsames Anwachsen fällt auf
  return { next, type };
}

/** Alle Glocken prüfen und Neuigkeiten verschicken (läuft per Cron kurz nach dem Sammeln). */
export async function notifyWatches(db, now) {
  // Geräte, an die das Senden zuletzt scheiterte, kommen zuletzt: sie sollen den anderen keine Plätze nehmen
  const { results: watches } = await db.prepare(
    "SELECT w.rowid AS id, w.*, s.p256dh, s.auth, s.fails FROM watches w JOIN push_subs s ON s.endpoint = w.endpoint ORDER BY s.fails, w.rowid"
  ).all();
  if (!watches.length) return 0;
  const line = await lineStations(db);
  const idx = new Map(line.map((s, k) => [s.id, k]));
  const { results: rows } = await db.prepare("SELECT * FROM trips WHERE first_dep BETWEEN ? AND ? ORDER BY first_dep")
    .bind(fmt(addMin(now, -240)), fmt(addMin(now, 300))).all();
  const trips = rows.map(rowToTrip);
  const keys = await vapid(db);
  const forecasts = new Map(), dead = new Set(), writes = [];
  let sent = 0;

  for (const w of watches) {
    if (dead.has(w.endpoint)) continue;
    const from = line[idx.get(w.station)], to = line[idx.get(w.dest)];
    if (!from || !to) continue;
    const dir = idx.get(w.dest) > idx.get(w.station) ? "ms" : "do";
    const mine = trips.filter((t) => t.dir === dir).map((t) => withGoal(t, to))
      .map((t) => ({ t, i: t.stops.findIndex((x) => x.id === from.id), j: t.stops.findIndex((x) => x.id === to.id) }))
      .filter(({ t, i, j }) => i >= 0 && j > i && t.stops[i].d)
      .sort((a, b) => (a.t.stops[a.i].d < b.t.stops[b.i].d ? -1 : 1));

    const hit = mine.find(({ t, i, j }) => {
      const dep = t.stops[i].d, kind = stopOutcome(t, i, j);
      return dep.slice(11) === w.time && covers(w, dep.slice(0, 10)) && minutes(now, parseLocal(dep)) <= WATCH_FROM
        && (kind === "cancelled" ? parseLocal(dep) >= addMin(now, -30) : arrAt(t, j) >= now);
    });
    if (!hit) continue;
    const { t, i, j } = hit, stop = t.stops[i], planned = parseLocal(stop.d);
    const kind = stopOutcome(t, i, j), delay = late(stop);
    const cur = { trip: t.key, kind, endsAt: kind === "partial" ? endsEarly(t, i, j) : null, delay,
      left: minutes(now, planned), gone: addMin(planned, delay) < now };
    const { next, type } = decide(JSON.parse(w.told ?? "null"), cur);

    if (type) {
      if (sent >= MAX_PUSHES) break;
      let d = null;
      if (type === "remind") {
        const route = `${w.station}|${w.dest}`;
        if (!forecasts.has(route)) forecasts.set(route, (await status(db, w.station, dir, now, 3, undefined, w.dest)).departures);
        d = forecasts.get(route).find((x) => x.trip === t.key);
      }
      const alt = mine.find((x) => x.t.stops[x.i].d > stop.d && stopOutcome(x.t, x.i, x.j) === "ran");
      const msg = { ...message(type, cur, { time: w.time, goal: shortName(to.name), stop, d, alt: alt && alt.t.stops[alt.i] }),
        tag: t.key, url: `/?station=${encodeURIComponent(w.station)}&to=${encodeURIComponent(w.dest)}` };
      sent++;
      let code = 0;
      try { code = await sendPush(w, msg, keys); } catch (e) { console.error("Push:", e.message); }
      if (code === 404 || code === 410) { dead.add(w.endpoint); continue; }   // Gerät abgemeldet
      if (code < 200 || code >= 300) {   // nächster Lauf versucht es erneut
        console.error("Push-Dienst antwortet mit", code);
        if (code >= 400 && code < 500 && code !== 429) {   // liegt an der Anmeldung, nicht an einer Störung
          if (w.fails + 1 >= MAX_FAILS) dead.add(w.endpoint);
          else writes.push(db.prepare("UPDATE push_subs SET fails = ? WHERE endpoint = ?").bind(w.fails + 1, w.endpoint));
        }
        continue;
      }
      if (w.fails) writes.push(db.prepare("UPDATE push_subs SET fails = 0 WHERE endpoint = ?").bind(w.endpoint));
    }
    const told = JSON.stringify(next);
    if (told !== w.told) writes.push(db.prepare("UPDATE watches SET told = ? WHERE rowid = ?").bind(told, w.id));
  }

  // Abgemeldete Geräte und abgelaufene Einzel-Glocken entfernen
  const old = fmt(addMin(now, -1440)).slice(0, 10);
  for (const e of dead) writes.push(db.prepare("DELETE FROM watches WHERE endpoint = ?").bind(e));
  if (watches.some((w) => w.date && w.date < old)) writes.push(db.prepare("DELETE FROM watches WHERE date != '' AND date < ?").bind(old));
  if (writes.length) {
    writes.push(db.prepare("DELETE FROM push_subs WHERE endpoint NOT IN (SELECT endpoint FROM watches)"));
    await db.batch(writes);
  }
  return sent;
}

function message(type, cur, { time, goal, stop, d, alt }) {
  const real = fmt(addMin(parseLocal(stop.d), cur.delay)).slice(11);
  const gleis = stop.pl ? ` · Gleis ${stop.pl}` : "";
  const when = cur.delay ? `Abfahrt jetzt ${real} (+${cur.delay})` : "Abfahrt pünktlich";
  const nextTrain = alt ? `Nächste nach ${goal}: ${alt.d.slice(11)}${late(alt) ? ` (+${late(alt)})` : ""}` : `Vorerst keine weitere Bahn nach ${goal}`;
  if (type === "cancelled") return { title: `${time} nach ${goal} fällt aus`, body: nextTrain };
  if (type === "partial") return { title: `${time} fährt nur bis ${shortName(cur.endsAt)}`, body: `Nicht bis ${goal}. ${nextTrain}` };
  if (type === "back") return { title: `${time} fährt doch bis ${goal}`, body: cur.gone ? "Der Ausfall wurde zurückgenommen." : when + gleis };
  if (type === "delay") return { title: cur.delay ? `${time} nach ${goal}: +${cur.delay} min` : `${time} nach ${goal} wieder pünktlich`, body: when + gleis };
  const why = d?.reasons.find((r) => r.level !== "info")?.text;
  return {
    title: `${time} nach ${goal}${cur.delay ? `: +${cur.delay} min` : d && d.pRun < 0.6 ? ": wackelig" : ""}`,
    body: [when + gleis, d && `Fährt zu ${pct(d.pRun)}, pünktlich am Ziel ${pct(d.pOnTime)}`, why].filter(Boolean).join("\n"),
  };
}
