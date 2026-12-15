// オフラインでも開けるようにするサービスワーカー。
// アプリ本体は先にキャッシュし、読み取り用の大きなファイルは初めて使ったときにキャッシュする。
const VERSION = 'v1.0.0';
const SHELL = `kakeibo-shell-${VERSION}`;
const VENDOR = 'kakeibo-vendor-v7';
const SHELL_FILES = [
  './',
  'index.html',
  'style.css',
  'manifest.webmanifest',
  'js/app.js',
  'js/db.js',
  'js/receipt.js',
  'js/recurring.js',
  'js/ocr.js',
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== VENDOR).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;

  // 読み取り用ファイル（数MB）：一度取ったらキャッシュから
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(
      caches.open(VENDOR).then(async (c) => {
        const hit = await c.match(e.request);
        if (hit) return hit;
        const res = await fetch(e.request);
        if (res.ok) c.put(e.request, res.clone());
        return res;
      })
    );
    return;
  }

  // アプリ本体：ネットにつながれば最新を取り、つながらなければキャッシュ
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) caches.open(SHELL).then((c) => c.put(e.request, res.clone()));
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html')))
  );
});
