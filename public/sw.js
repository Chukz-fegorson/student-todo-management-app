const CACHE_NAME = "studyflow-v2";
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

function isAssetRequest(url) {
  return /\.(js|css|svg|png|jpg|jpeg|gif|webp|woff|woff2|ttf|otf|ico)$/i.test(url.pathname);
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  if (event.request.url.startsWith("http://localhost:4000")) return;

  const url = new URL(event.request.url);

  // Navigation requests: serve cached shell, fall back to network, then offline fallback.
  if (event.request.mode === "navigate" || url.pathname === "/") {
    event.respondWith(
      caches.match("/index.html").then((cached) => {
        const networkFetch = fetch("/index.html")
          .then((response) => {
            if (response.ok) {
              const clone = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put("/index.html", clone));
            }
            return response;
          })
          .catch(() => cached);
        return cached || networkFetch;
      })
    );
    return;
  }

  // Asset requests: network first, then cache. Never fall back to HTML.
  if (isAssetRequest(url)) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // Everything else (manifest, data, etc.): cache first, network fallback.
  event.respondWith(
    caches.match(event.request).then((cached) => {
      return cached || fetch(event.request);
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
