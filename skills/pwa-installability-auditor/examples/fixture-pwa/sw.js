// Broken fixture service worker: installs and activates, but never
// intercepts network requests — Chrome requires a fetch handler.
const CACHE = "broken-fixture-v1";

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(["/", "/app/"]))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});
