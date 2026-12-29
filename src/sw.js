// Service worker mínimo de DxGPT, sin caché.
//
// Solo existe porque Chrome pide un service worker con manejador de fetch para ofrecer él solo
// la instalación (aviso de "Instalar app" y evento beforeinstallprompt); desde el menú de Chrome
// se puede instalar sin él. No guarda nada: ni index.html, ni páginas prerenderizadas, ni JS, ni
// respuestas de la API. Las navegaciones van a la red tal cual (con navigation preload para no
// esperar a que arranque el worker) y el resto de peticiones ni pasan por aquí.
//
// Para retirarlo: publicar un sw.js que haga self.registration.unregister() en 'activate'.

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    if (self.registration.navigationPreload) {
      await self.registration.navigationPreload.enable();
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith((async () => {
    const preloaded = await event.preloadResponse;
    return preloaded || fetch(event.request);
  })());
});
