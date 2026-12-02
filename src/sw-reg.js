export function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    if (import.meta.env.DEV) {
      // In development mode, unregister any active service worker so HMR and changes are always live!
      navigator.serviceWorker.getRegistrations().then(registrations => {
        for (const registration of registrations) {
          registration.unregister();
        }
      }).catch(() => {});
      if ('caches' in window) {
        caches.keys().then(keys => keys.forEach(k => caches.delete(k))).catch(() => {});
      }
      return;
    }

    // In production mode: register and check for updates
    window.addEventListener('load', () => {
      let refreshing = false;
      const reloadOnce = () => {
        if (refreshing) return;
        if (typeof window !== 'undefined' && window.__tutorioSigningIn) return;
        refreshing = true;
        window.location.reload();
      };

      let hadController = Boolean(navigator.serviceWorker.controller);

      navigator.serviceWorker.register('/sw.js')
        .then(reg => {
          // Immediately check if a newer SW version is available
          reg.update().catch(() => {});

          reg.onupdatefound = () => {
            const installingWorker = reg.installing;
            if (installingWorker) {
              installingWorker.onstatechange = () => {
                if (installingWorker.state === 'installed' && navigator.serviceWorker.controller) {
                  // New version installed - reload to apply latest changes!
                  reloadOnce();
                }
              };
            }
          };
        })
        .catch(err => {
          console.warn('SW registration notice:', err);
        });

      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!hadController) {
          hadController = true;
          return;
        }
        reloadOnce();
      });
    });
  }
}
