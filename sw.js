/* Service Worker — Taller de Bordado (PWA para Vercel)
 * Cuando subas cambios nuevos a index.html, cambiá CACHE_VERSION (ej: 'v2')
 * para que la tablet actualice la caché automáticamente.
 */
const CACHE_VERSION = 'taller-bordado-v1';
const SHELL_CACHE = CACHE_VERSION + '-shell';
const RUNTIME_CACHE = CACHE_VERSION + '-runtime';
const MAX_RUNTIME_ENTRIES = 60;

// Archivos propios del App Shell (se precargan de forma individual:
// si alguno falta todavía, NO rompe la instalación del Service Worker).
const SHELL_FILES = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/icon.svg'
];

// Librería de PDF para precargar si hay conexión en el primer arranque
const EXTERNAL_WARM_URLS = [
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'
];

// Dominios CDN permitidos para caché en tiempo de ejecución (fuentes y jsPDF)
const RUNTIME_CACHE_HOSTS = new Set([
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdnjs.cloudflare.com'
]);

async function cacheSafely(cache, url, fetchOptions) {
  try {
    const req = new Request(url, fetchOptions || {});
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) {
      await cache.put(url, res.clone());
    }
  } catch (err) {
    // Si un archivo opcional no está disponible o falla la red, seguir sin abortar install
  }
}

async function trimCache(cacheName, maxEntries) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length <= maxEntries) return;
    const toDelete = keys.length - maxEntries;
    for (let i = 0; i < toDelete; i++) {
      await cache.delete(keys[i]);
    }
  } catch (err) {
    // Ignorar errores de mantenimiento de caché
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shellCache = await caches.open(SHELL_CACHE);
    await Promise.allSettled(
      SHELL_FILES.map((url) => cacheSafely(shellCache, url, { cache: 'reload' }))
    );

    const runtimeCache = await caches.open(RUNTIME_CACHE);
    await Promise.allSettled(
      EXTERNAL_WARM_URLS.map((url) => cacheSafely(runtimeCache, url))
    );

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k !== SHELL_CACHE && k !== RUNTIME_CACHE)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// Estrategia: Red primero con respaldo en caché (ideal para index.html en Vercel)
async function networkFirstNavigation(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      cache.put('./index.html', response.clone()).catch(() => {});
    }
    return response;
  } catch (err) {
    const cachedExact = await cache.match(request, { ignoreSearch: true });
    if (cachedExact) return cachedExact;
    const cachedIndex = await cache.match('./index.html');
    if (cachedIndex) return cachedIndex;
    const cachedRoot = await cache.match('./');
    if (cachedRoot) return cachedRoot;
    return new Response(
      '<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sin conexión</title><body style="background:#1b1918;color:#F4E8D8;font-family:sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;text-align:center;padding:24px"><div><h1 style="color:#C86A4B;margin:0 0 8px">Taller de Bordado</h1><p>Todavía no se guardó la app para uso sin conexión. Volvé a abrirla con Wi-Fi una vez.</p></div></body></html>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

// Estrategia: Caché primero (ideal para archivos de fuente .woff2 inmutables)
async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response && (response.ok || response.type === 'opaque')) {
    await cache.put(request, response.clone());
    trimCache(cacheName, MAX_RUNTIME_ENTRIES);
  }
  return response;
}

// Estrategia: Servir caché rápido y actualizar en segundo plano
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);

  const networkPromise = fetch(request)
    .then(async (response) => {
      if (response && (response.ok || response.type === 'opaque')) {
        await cache.put(request, response.clone());
        if (cacheName === RUNTIME_CACHE) {
          trimCache(cacheName, MAX_RUNTIME_ENTRIES);
        }
      }
      return response;
    })
    .catch(() => null);

  if (cached) {
    return cached;
  }

  const networkResponse = await networkPromise;
  if (networkResponse) return networkResponse;
  return new Response('', { status: 504, statusText: 'Offline' });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Ignorar métodos distintos de GET (POST, etc.)
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (err) {
    return;
  }

  // No interceptar data:, blob: ni extensiones del navegador (clave para PDF y subida de imágenes)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  const isSameOrigin = url.origin === self.location.origin;

  // No cachear sw.js ni vercel.json dentro del Service Worker
  if (isSameOrigin && (url.pathname.endsWith('/sw.js') || url.pathname === '/sw.js')) {
    return;
  }

  // Navegación principal (HTML)
  if (isSameOrigin && req.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(req));
    return;
  }

  // Recursos propios (manifest, iconos, posibles assets locales)
  if (isSameOrigin) {
    event.respondWith(staleWhileRevalidate(req, SHELL_CACHE));
    return;
  }

  // Recursos externos permitidos (Google Fonts y jsPDF)
  if (RUNTIME_CACHE_HOSTS.has(url.hostname)) {
    if (url.hostname === 'fonts.gstatic.com') {
      event.respondWith(cacheFirst(req, RUNTIME_CACHE));
    } else {
      event.respondWith(staleWhileRevalidate(req, RUNTIME_CACHE));
    }
  }
});
