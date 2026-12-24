/**
 * 7-11 商品卡皮夾 - 離線 Service Worker 快取模組 (sw.js - v20)
 *
 * 升級重點：
 * 1. 所有條碼繪製與掃描函式庫皆已收錄於本地 ./vendor/，完全不依賴外部 CDN。
 * 2. 安裝階段採逐筆快取 (Promise.allSettled)，任一非關鍵資源失敗絕不會導致整個離線快取清空。
 * 3. Network-First 加上 2.5 秒逾時保護，在超商訊號不穩時快速回退離線快取不卡死。
 */

const CACHE_NAME = '711-wallet-cache-v20';
const NETWORK_TIMEOUT_MS = 2500;

const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './css/style.css?v=20.0',
  './vendor/JsBarcode.all.min.js',
  './vendor/html5-qrcode.min.js',
  './vendor/qrcode.min.js',
  './js/storage.js?v=20.0',
  './js/scanner.js?v=20.0',
  './js/barcode-view.js?v=20.0',
  './js/repair-tool.js?v=20.0',
  './js/cloud-sync.js?v=20.0',
  './js/settings.js?v=20.0',
  './js/wallet-view.js?v=20.0',
  './js/app.js?v=20.0',
  './manifest.json',
  './icons/icon-192.svg',
  './icons/icon-512.svg'
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      // 逐筆快取，避免單一資產暫時異常讓所有本地離線快取一併作廢
      return Promise.allSettled(
        ASSETS_TO_CACHE.map((asset) =>
          cache.add(asset).catch((err) => {
            console.warn('[SW] 單一資產快取略過:', asset, err);
          })
        )
      );
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            console.log('[SW] 清除舊版本快取:', key);
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

function fetchWithTimeout(request, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Network timeout')), timeoutMs);
    fetch(request).then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (/googleapis\.com$|firebaseapp\.com$|firebaseio\.com$|gstatic\.com$/.test(url.hostname) || url.pathname.startsWith('/__/auth')) {
    return;
  }

  event.respondWith(
    fetchWithTimeout(event.request, NETWORK_TIMEOUT_MS)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && url.origin === self.location.origin) {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      })
      .catch(() => {
        return caches.match(event.request).then((cachedResponse) => {
          if (cachedResponse) return cachedResponse;
          if (event.request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('', { status: 504, statusText: 'Offline' });
        });
      })
  );
});
