// Service worker: saves every game file on the device so Boxing Birdies plays offline.
// When you change any game file, bump VERSION so devices download the new copy.
const VERSION = 'boxing-birdies-v5';

const FILES = [
  './',
  './index.html',
  './style.css',
  './manifest.webmanifest',
  './assets/apple-touch-icon.png',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-maskable-512.png',
  './assets/icon.svg',
  './assets/logo.svg',
  './src/audio.js',
  './src/bird.js',
  './src/career.js',
  './src/fight.js',
  './src/input.js',
  './src/main.js',
  './src/particles.js',
  './src/textures.js',
  './src/training.js',
  './src/ui.js',
  './src/vehicles.js',
  './src/vr.js',
  './src/world.js',
  './vendor/fonts/fonts.css',
  './vendor/fonts/bungee-400.woff2',
  './vendor/fonts/nunito.woff2',
  './vendor/three/three.module.min.js',
  './vendor/three/addons/objects/Sky.js',
  './vendor/three/addons/postprocessing/EffectComposer.js',
  './vendor/three/addons/postprocessing/MaskPass.js',
  './vendor/three/addons/postprocessing/OutputPass.js',
  './vendor/three/addons/postprocessing/Pass.js',
  './vendor/three/addons/postprocessing/RenderPass.js',
  './vendor/three/addons/postprocessing/ShaderPass.js',
  './vendor/three/addons/postprocessing/UnrealBloomPass.js',
  './vendor/three/addons/shaders/CopyShader.js',
  './vendor/three/addons/shaders/LuminosityHighPassShader.js',
  './vendor/three/addons/shaders/OutputShader.js',
  './vendor/three/addons/utils/BufferGeometryUtils.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('boxing-birdies-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Serve the saved copy straight away (works offline), and refresh it in the
// background when there is a connection so the next launch gets any update.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const cached = await cache.match(req, { ignoreSearch: true }) || (req.mode === 'navigate' ? await cache.match('./index.html') : null);
      const fresh = fetch(req).then((res) => {
        if (res.ok) cache.put(req, res.clone());
        return res;
      }).catch(() => null);
      if (cached) { event.waitUntil(fresh); return cached; }
      return (await fresh) || new Response('Offline and this file was not saved yet.', { status: 503 });
    }),
  );
});
