/* アプリ本体だけを端末に控え、圏外でも起動できるようにする。
   地図タイルは控えない（地理院のサーバーから都度読み込む）。 */
const CACHE = 'sanpo-app-17';
const FILES = ['./', 'index.html', 'style.css', 'js/geo.js', 'js/map.js', 'js/io.js', 'third_party/qrcode-generator/qrcode.js', 'js/app.js', 'icon.svg', 'manifest.webmanifest'];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('sanpo-app-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  // まず最新を取りに行き、だめなら控えを使う
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const c = r.clone(); e.waitUntil(caches.open(CACHE).then((k) => k.put(e.request, c))); }
    return r;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || Response.error()));
});
