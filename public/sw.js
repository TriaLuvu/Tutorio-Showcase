// Extra-robust Service Worker for Tutorio v50 (Network-First Navigation & Instant Stale-While-Revalidate Assets)
const CACHE_NAME = 'tutorio-v50';
const ASSETS_TO_CACHE = [
    '/',
    '/index.html',
    '/app.webmanifest?v=50',
    '/tutorio-final-icon.png?v=50'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => {
            return Promise.allSettled(
                ASSETS_TO_CACHE.map(url => cache.add(url))
            );
        })
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => {
            return Promise.all(
                keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
            );
        }).then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;

    let url;
    try {
        url = new URL(event.request.url);
    } catch (e) {
        return;
    }
    if (!url.protocol.startsWith('http')) return;

    // Navigation strategy: Network First with Cache Fallback
    // Guarantees immediate access to the latest security headers (CSP) and application code online,
    // while seamlessly providing instant offline support when disconnected.
    if (event.request.mode === 'navigate') {
        event.respondWith(
            fetch(event.request)
                .then((response) => {
                    if (response && response.status === 200) {
                        const copy = response.clone();
                        caches.open(CACHE_NAME).then((cache) => {
                            cache.put('/index.html', copy.clone());
                            cache.put('/', copy);
                        });
                    }
                    return response;
                })
                .catch(() => {
                    return caches.match(event.request, { ignoreSearch: true })
                        .then((cached) => cached || caches.match('/index.html'))
                        .then((cached) => cached || new Response('Offline', { status: 503, statusText: 'Offline' }));
                })
        );
        return;
    }

    // Only cache static assets (same-origin, Google fonts, cdnjs)
    // Never intercept or cache sensitive Firebase Auth tokens, Firestore WebSockets, or private user endpoints
    const isStaticAsset = url.origin === self.location.origin ||
                          url.hostname === 'fonts.googleapis.com' ||
                          url.hostname === 'fonts.gstatic.com' ||
                          url.hostname === 'cdnjs.cloudflare.com';

    if (!isStaticAsset) {
        return;
    }

    // Asset strategy: Cache first, then Network with caching
    event.respondWith(
        caches.match(event.request, { ignoreSearch: true }).then((cached) => {
            if (cached) return cached;
            return fetch(event.request).then((response) => {
                if (response && (response.status === 200 || response.type === 'opaque')) {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
                }
                return response;
            }).catch(() => {
                return new Response('', { status: 503, statusText: 'Service Unavailable' });
            });
        })
    );
});
