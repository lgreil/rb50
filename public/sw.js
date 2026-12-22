// App-Hülle offline verfügbar halten; Live-Daten immer zuerst aus dem Netz,
// bei fehlender Verbindung der zuletzt gespeicherte Stand.
const CACHE = "rb50-v26";
const SHELL = ["/", "/app.js", "/manifest.webmanifest", "/icons/icon-192.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/")) {
    e.respondWith(fetch(e.request).then((res) => {
      if (res.ok) caches.open(CACHE).then((c) => c.put(e.request, res.clone()));
      return res;
    }).catch(async () => {
      const hit = await caches.match(e.request);
      if (!hit) throw new Error("offline");
      const h = new Headers(hit.headers); h.set("x-from-cache", "1");
      return new Response(await hit.blob(), { status: 200, headers: h });
    }));
    return;
  }
  e.respondWith(fetch(e.request).then((res) => {
    if (res.ok) caches.open(CACHE).then((c) => c.put(e.request, res.clone()));
    return res;
  }).catch(() => caches.match(e.request).then((r) => r || caches.match("/"))));
});

// Glocken: Meldung anzeigen (gleiche Bahn ersetzt die vorige), Antippen öffnet die Strecke
self.addEventListener("push", (e) => {
  const m = e.data?.json() ?? { title: "RB50", body: "Neuigkeiten zu deiner Bahn" };
  e.waitUntil(self.registration.showNotification(m.title, {
    body: m.body, tag: m.tag, renotify: !!m.tag, icon: "/icons/icon-192.png", lang: "de", data: { url: m.url ?? "/" },
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url ?? "/", location.origin).href;
  e.waitUntil((async () => {
    const [open] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (!open) return self.clients.openWindow(url);
    await open.focus().catch(() => {});
    return open.navigate(url).catch(() => self.clients.openWindow(url));
  })());
});
