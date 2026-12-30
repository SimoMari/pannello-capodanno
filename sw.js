// Dopo la prima apertura la pagina funziona anche senza Internet.
const FILES = ["./", "index.html", "animazioni.js", "app.js"];
self.addEventListener("install", (e) => e.waitUntil(caches.open("pannello").then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(fetch(e.request).then((r) => { const copy = r.clone(); caches.open("pannello").then((c) => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true })));
});
