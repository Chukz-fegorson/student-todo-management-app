const CACHE_NAME = "studyflow-v1";
const STATIC_ASSETS = ["/", "/index.html", "/manifest.json", "/vite.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ASSETS);
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    })
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  if (event.request.url.startsWith("http://localhost:4000")) return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      return (
        cached ||
        fetch(event.request).catch(() => {
          if (event.request.mode === "navigate") {
            return caches.match("/index.html");
          }
          return undefined;
        })
      );
    })
  );
});

self.addEventListener("push", (event) => {
  let payload = { title: "StudyFlow", body: "You have a new notification.", data: {} };
  try {
    payload = event.data?.json() || payload;
  } catch {
    payload.body = event.data?.text() || payload.body;
  }

  const title = payload.title || "StudyFlow";
  const options = {
    body: payload.body || "",
    icon: payload.icon || "/vite.svg",
    badge: payload.badge || "/vite.svg",
    data: payload.data || {},
    tag: payload.tag || "studyflow-notification",
    requireInteraction: false,
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  let url = "/";
  if (data.entityType && data.entityId) {
    url = `/?module=${data.entityType}&entityId=${encodeURIComponent(data.entityId)}`;
  } else if (data.type) {
    url = `/?module=${data.type}`;
  }

  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && "focus" in client) {
          client.navigate(url);
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(url);
      }
    })
  );
});
