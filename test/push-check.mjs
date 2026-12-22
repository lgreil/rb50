// Prüft die Glocken: Verschlüsselung (Beispiel aus RFC 8291), API und Meldungen einer Fahrt (läuft in CI).
//   node test/push-check.mjs
import assert from "node:assert/strict";
import { createVerify, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";
import { addMin, fmt, parseLocal } from "../src/core.js";
import { b64, decide, encrypt, unb64 } from "../src/push.js";
import { d1, fakeApi, simulate, makeClock } from "./fake.mjs";

const EC = { name: "ECDH", namedCurve: "P-256" };
const pair = async (pub, d) => {
  const raw = unb64(pub), jwk = { kty: "EC", crv: "P-256", x: b64(raw.slice(1, 33)), y: b64(raw.slice(33)) };
  return { publicKey: await crypto.subtle.importKey("jwk", jwk, EC, true, []), privateKey: await crypto.subtle.importKey("jwk", { ...jwk, d }, EC, true, ["deriveBits"]) };
};

// ---- RFC 8291, Anhang A
const UA = { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg", d: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94" };
const asKeys = await pair("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8", "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw");
assert.equal(b64(await encrypt("When I grow up, I want to be a watermelon", UA.p256dh, UA.auth, asKeys, unb64("DGv6ra1nlYgDCS1FRnbzlw"))),
  "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");

/** Gegenstück zu encrypt(): was das Gerät liest */
async function decrypt(body) {
  const { hkdfSync, createDecipheriv } = await import("node:crypto");
  const salt = body.slice(0, 16), as = body.slice(21, 86), ct = body.slice(86);
  const me = await pair(UA.p256dh, UA.d);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: await crypto.subtle.importKey("raw", as, EC, false, []) }, me.privateKey, 256);
  const ikm = hkdfSync("sha256", new Uint8Array(shared), unb64(UA.auth), Buffer.concat([Buffer.from("WebPush: info\0"), unb64(UA.p256dh), as]), 32);
  const key = (info, n) => new Uint8Array(hkdfSync("sha256", new Uint8Array(ikm), salt, info, n));
  const dec = createDecipheriv("aes-128-gcm", key("Content-Encoding: aes128gcm\0", 16), key("Content-Encoding: nonce\0", 12));
  dec.setAuthTag(ct.slice(-16));
  return JSON.parse(Buffer.concat([dec.update(ct.slice(0, -16)), dec.final()]).slice(0, -1).toString());
}

// ---- Entscheidung, was gemeldet wird
const cur = (o) => ({ trip: "t", kind: "ran", endsAt: null, delay: 0, left: 90, gone: false, ...o });
const run = (...steps) => { let told = null; return steps.map((s) => { const r = decide(told, cur(s)); told = r.next; return r.type; }); };
assert.deepEqual(run({}, { delay: 4 }, { delay: 6 }, { delay: 8 }, { delay: 3 }), [null, null, "delay", null, "delay"]);
assert.deepEqual(run({ left: 28 }, { left: 23 }, { left: 18, delay: 7 }), ["remind", null, "delay"]);
assert.deepEqual(run({ kind: "cancelled" }, { kind: "cancelled", left: 25 }, { left: 20 }, { left: 15 }), ["cancelled", null, "back", null]);
assert.deepEqual(run({ left: 25 }, { left: -2, gone: true, delay: 9 }, { left: -7, gone: true, kind: "partial", endsAt: "Davensberg" }), ["remind", null, "partial"]);
assert.equal(decide({ trip: "gestern", kind: "cancelled", endsAt: null, delay: 0, reminded: true }, cur({ left: 25 })).type, "remind", "neuer Tag beginnt neu");

// ---- API und Versand gegen die simulierte Strecke
let now = parseLocal("2026-12-03 07:00");
const db = d1(), clock = makeClock(null), api = fakeApi(clock);
await simulate(db, api, clock, new Date(+now - 864e5), now);
const env = { DB: db, __now: () => now, __fetchJson: (p) => { clock.set(now); return api.fetchJson(p); } };
const post = async (path, body) => {
  const r = await worker.fetch(new Request(`http://x/api/push/${path}`, { method: "POST", body: JSON.stringify(body) }), env);
  return { status: r.status, ...(await r.json()) };
};
const subOf = (id, host = "fcm.googleapis.com") => ({ endpoint: `https://${host}/fcm/send/${id}`, keys: { p256dh: UA.p256dh, auth: UA.auth } });
const st = await (await worker.fetch(new Request("http://x/api/status"), env)).json();
const W = st.station.id, MS = st.to.id;
const dep = st.departures.find((d) => d.state !== "cancelled" && d.state !== "partial" && Date.parse(d.planned.replace(" ", "T") + "Z") - now > 40 * 60000);
const base = { station: W, to: MS, time: dep.time, date: dep.planned.slice(0, 10) };

const { key } = await (await worker.fetch(new Request("http://x/api/push/key"), env)).json();
assert.equal(unb64(key).length, 65);
for (const bad of ["evil.example", "fcm.googleapis.com.evil.example", "push.apple.com@evil.example"]) {
  assert.equal((await post("set", { subscription: subOf("a", bad), ...base, mode: "every" })).status, 400, bad);
}
const badKey = { ...subOf("a"), keys: { p256dh: "B" + "A".repeat(86), auth: UA.auth } };
assert.equal((await post("set", { subscription: badKey, ...base, mode: "every" })).status, 400, "Schlüssel muss auf der Kurve liegen");
const A = subOf("a"), B = subOf("b"), C = subOf("c");
assert.equal((await post("set", { subscription: A, ...base, time: "9:55", mode: "every" })).status, 400);
assert.equal((await post("set", { subscription: A, ...base, to: "x", mode: "every" })).status, 400);
assert.equal((await post("watches", null)).status, 400);
assert.deepEqual((await post("set", { subscription: A, ...base, mode: "once" })).watches, [{ station: W, to: MS, time: dep.time, date: base.date, days: "0123456" }]);
assert.deepEqual((await post("set", { subscription: A, ...base, date: "2026-12-04", mode: "every" })).watches.map((w) => w.date), [""], "„jede“ ersetzt „nur diese“");
await post("set", { subscription: B, ...base, mode: "once" });
await post("set", { subscription: C, ...base, date: "2026-12-04", mode: "once" });   // erst morgen
assert.equal((await post("set", { subscription: C, ...base, date: "2026-12-04", mode: "off" })).watches.length, 0);
assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM push_subs").first()).n, 2, "Gerät ohne Glocken wird vergessen");
await post("set", { subscription: C, ...base, date: "2026-12-04", mode: "once" });
// Wochentage: 3.12.2026 ist ein Donnerstag, 5.12. ein Samstag
const E = subOf("e"), sat = "2026-12-05";
assert.equal((await post("set", { subscription: E, ...base, mode: "every", days: "7" })).status, 400);
assert.deepEqual((await post("set", { subscription: E, ...base, mode: "every", days: "54321" })).watches.map((w) => w.days), ["12345"]);
assert.deepEqual((await post("set", { subscription: E, ...base, date: sat, mode: "once" })).watches.map((w) => w.date), ["", sat], "Samstag einzeln neben Mo–Fr");
assert.deepEqual((await post("set", { subscription: E, ...base, date: sat, mode: "off" })).watches.map((w) => w.date), [""], "Samstag aus lässt Mo–Fr stehen");
await post("set", { subscription: E, ...base, date: sat, mode: "once" });
assert.deepEqual((await post("set", { subscription: E, ...base, mode: "every", days: "123456" })).watches.map((w) => [w.date, w.days]), [["", "123456"]], "Mo–Sa ersetzt den Samstag");
await post("set", { subscription: E, ...base, mode: "every", days: "12356" });   // ohne Donnerstag: bleibt heute still
const A2 = subOf("a2");
assert.equal((await post("watches", { subscription: A2, previous: A.endpoint })).watches.length, 1, "neue Push-Adresse übernimmt die Glocken");
assert.equal((await post("watches", { subscription: A })).watches.length, 0);
const F = subOf("f");
await post("set", { subscription: F, ...base, mode: "every", days: "4" });   // nur donnerstags: meldet sich heute

const pushes = [];
let answer = () => 201;
globalThis.fetch = async (url, o) => {
  const [, jwt, k] = o.headers.authorization.match(/^vapid t=(.+), k=(.+)$/);
  const [h, p, s] = jwt.split("."), raw = unb64(k);
  const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64(raw.slice(1, 33)), y: b64(raw.slice(33)) }, format: "jwk" });
  assert.ok(createVerify("SHA256").update(`${h}.${p}`).verify({ key: pub, dsaEncoding: "ieee-p1363" }, unb64(s)), "Signatur");
  assert.equal(JSON.parse(Buffer.from(unb64(p))).aud, new URL(url).origin);
  assert.equal(k, key);
  const status = answer(url);
  if (status === 201) pushes.push({ to: url.split("/").at(-1), ...(await decrypt(o.body)) });
  return new Response(null, { status });
};
const crons = [...readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8").match(/^crons = (.+)$/m)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
assert.equal(crons.length, 2);
const tick = async () => { pushes.length = 0; let job; await worker.scheduled({ cron: crons[1] }, env, { waitUntil: (p) => (job = p) }); await job; return pushes; };
const setStops = async (fn) => {
  const { stops } = await db.prepare("SELECT stops FROM trips WHERE key = ?").bind(dep.trip).first();
  const list = JSON.parse(stops); fn(list);
  await db.prepare("UPDATE trips SET stops = ? WHERE key = ?").bind(JSON.stringify(list), dep.trip).run();
};
const planned = parseLocal(dep.planned);
await setStops((l) => l.forEach((s) => { s.de = s.ae = null; }));

assert.equal((await tick()).length, 0, "ohne Neuigkeit still");
await setStops((l) => l.forEach((s) => { if (s.d) s.de = fmt(addMin(parseLocal(s.d), 12)); }));
answer = () => 503;
assert.equal((await tick()).length, 0);
answer = () => 201;
await tick();
assert.deepEqual(pushes.map((p) => p.to).sort(), ["a2", "b", "f"], "nach Störung des Push-Diensts nachgeholt; Glocke für morgen bleibt still");
assert.match(pushes[0].title, /\+12 min$/); assert.equal(pushes[0].tag, dep.trip);
assert.equal((await tick()).length, 0, "nichts doppelt");

now = addMin(planned, -28);
await tick();
assert.equal(pushes.length, 3); assert.match(pushes[0].body, /Fährt zu \d+ %/);
console.log("Prognose:", pushes[0].title, "|", pushes[0].body.replaceAll("\n", " | "));

await post("set", { subscription: F, ...base, mode: "every", days: "45" });
assert.equal((await tick()).length, 0, "geänderte Wochentage wiederholen keine Meldung");
await post("set", { subscription: F, ...base, mode: "off" });

await setStops((l) => l.forEach((s) => { s.c = 1; }));
answer = (url) => (url.endsWith("/b") ? 410 : 201);
await tick();
assert.equal(pushes.length, 1); assert.match(pushes[0].title, /fällt aus$/);
console.log("Ausfall: ", pushes[0].title, "|", pushes[0].body);
assert.equal((await post("watches", { subscription: B })).watches.length, 0, "abgemeldetes Gerät entfernt");

// Mehr abgelehnte Geräte, als in einen Lauf passen, dürfen die anderen nicht aussperren
for (let k = 0; k < 45; k++) await post("set", { subscription: subOf(`x${k}`), ...base, mode: "every" });
await post("set", { subscription: subOf("d"), ...base, mode: "every" });
answer = (url) => (/\/x\d+$/.test(url) ? 403 : 201);
const log = console.error; console.error = () => {};
const reached = [...await tick(), ...await tick()].map((p) => p.to);
assert.deepEqual(reached, ["d"], "gültiges Gerät kommt spätestens im zweiten Lauf dran");
const rejected = async () => (await db.prepare("SELECT COUNT(*) AS n FROM push_subs WHERE endpoint LIKE '%/x%'").first()).n;
assert.equal(await rejected(), 45, "nicht sofort vergessen");
for (let k = 0; k < 25; k++) await tick();
console.error = log;
assert.equal(await rejected(), 0, "dauerhaft abgelehnte Geräte entfernt");

now = parseLocal("2026-12-06 07:00");
await tick();
assert.equal((await post("watches", { subscription: C })).watches.length, 0, "abgelaufene Einzel-Glocke entfernt");
assert.equal((await post("watches", { subscription: A2 })).watches.length, 1, "tägliche bleibt");
console.log("Glocken ok");
