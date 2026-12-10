const CACHE_NAME = "infinity-city-os-v2";
const SHELL_ASSETS = [
  "/",
  "/report",
  "/crew",
  "/docs",
  "/static/tokens.css",
  "/static/i18n.js",
  "/static/pwa-client.js",
  "/vendor/leaflet/leaflet.css",
  "/vendor/leaflet/leaflet.js",
  "/manifest.webmanifest",
  "/pwa-192x192.png",
  "/pwa-512x512.png",
  "/icon.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache mutable auth or probe endpoints; network-first for live civic JSON API
  if (url.pathname.startsWith("/api/")) {
    if (url.pathname.startsWith("/api/v1/map/tiles/")) {
      event.respondWith(
        caches.match(req).then((hit) => {
          if (hit) return hit;
          return fetch(req).then((resp) => {
            if (resp.ok) {
              const copy = resp.clone();
              caches.open(CACHE_NAME).then((c) => c.put(req, copy));
            }
            return resp;
          });
        }),
      );
      return;
    }
    event.respondWith(
      fetch(req).catch(() => caches.match(req)),
    );
    return;
  }

  // Network-first for HTML pages so updates take effect, cache fallback when offline
  if (req.mode === "navigate" || req.headers.get("accept")?.includes("text/html")) {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return resp;
        })
        .catch(() => caches.match(req).then((m) => m || caches.match("/"))),
    );
    return;
  }

  // Stale-while-revalidate for static shell assets
  event.respondWith(
    caches.match(req).then((cached) => {
      const fresh = fetch(req)
        .then((resp) => {
          if (resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return resp;
        })
        .catch(() => cached);
      return cached || fresh;
    }),
  );
});
