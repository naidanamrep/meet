/* VCall service worker: notifikasi panggilan masuk, dan cache kecil supaya aplikasi cepat terbuka. */
'use strict';

const CACHE = 'vcall-v5';
const SHELL = [
  '/',
  '/style.css',
  '/app.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/apple-touch-icon.png',
];
// Server sedang bangun (hosting gratis tidur saat sepi): jangan biarkan layar kosong lebih dari ini.
const NETWORK_WAIT_MS = 4000;

/** Hanya jawaban dari server VCall sendiri yang boleh disimpan. Halaman "sedang memulai" milik hosting tidak. */
const isOurs = (res) => !!res && res.ok && res.headers.get('X-VCall') === '1';

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.allSettled(SHELL.map(async (path) => {
      const res = await fetch(path, { cache: 'no-cache' });
      if (isOurs(res)) await cache.put(path, res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Jaringan dulu (supaya pembaruan langsung terpakai). Cache dipakai bila jaringan gagal, lambat, atau yang menjawab
// bukan server VCall.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  let key;
  if (req.mode === 'navigate') {
    if (url.pathname !== '/' && url.pathname !== '/index.html') return; // halaman login dsb. langsung ke server
    key = '/';
  } else {
    key = url.pathname;
  }
  if (!SHELL.includes(key)) return;
  e.respondWith(fromNetworkOrCache(req, key, e));
});

async function fromNetworkOrCache(req, key, e) {
  const cache = await caches.open(CACHE);
  const network = fetch(req).then(async (res) => {
    if (isOurs(res)) await cache.put(key, res.clone()).catch(() => {});
    return res;
  });
  e.waitUntil(network.catch(() => {}));
  const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_WAIT_MS, null));
  try {
    const res = await Promise.race([network, timeout]);
    if (isOurs(res) || (res && res.status === 304)) return res;
    const hit = await cache.match(key);
    if (hit) return hit;
    return res || (await network);
  } catch {
    return (await cache.match(key)) || Response.error();
  }
}

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { /* isi rusak */ }
  e.waitUntil(showCallNotification(d));
});

// VCall masih terbuka tapi tertutup aplikasi lain: halaman meminta notifikasi yang sama seperti dari push.
self.addEventListener('message', (e) => {
  const m = e.data;
  const from = e.source && e.source.url ? new URL(e.source.url).origin : '';
  if (from !== self.location.origin || !m || m.type !== 'notify' || !m.payload) return;
  e.waitUntil(showCallNotification(m.payload));
});

async function showCallNotification(d) {
  const from = d.fromName || 'Seseorang';
  const kind = d.video ? 'video' : 'suara';
  const base = {
    tag: 'vcall-call', // notifikasi baru menggantikan yang lama
    icon: '/icons/icon-192.png',
    badge: '/icons/badge-72.png',
    timestamp: Date.now(),
    data: { kind: d.type || '', callId: d.callId || '', token: d.token || '', device: d.device || '' },
  };
  if (d.type === 'invite') {
    await self.registration.showNotification(from, {
      ...base,
      body: `Panggilan ${kind} masuk`,
      renotify: true, // undangan yang diulang server berbunyi lagi
      requireInteraction: true,
      vibrate: [800, 400, 800, 400, 800],
      // Tombol di notifikasi (Android). iPhone tidak menampilkan tombol: cukup ketuk notifikasinya.
      actions: d.token ? [{ action: 'decline', title: 'Tolak' }, { action: 'answer', title: 'Jawab' }] : [],
    });
    return;
  }
  if (d.type === 'handled') {
    // Sudah dijawab atau ditolak di perangkat lain: ganti notifikasi yang berdering dengan yang senyap, lalu tutup.
    await self.registration.showNotification(from, {
      ...base,
      body: d.how === 'declined' ? 'Panggilan ditolak di perangkat lain' : 'Panggilan dijawab di perangkat lain',
      silent: true,
    });
    await new Promise((r) => setTimeout(r, 4000));
    const list = await self.registration.getNotifications({ tag: 'vcall-call' });
    for (const n of list) if (n.data && n.data.kind === 'handled' && n.data.callId === d.callId) n.close();
    return;
  }
  await self.registration.showNotification(`Panggilan ${kind} tak terjawab`, { ...base, body: from, vibrate: [200] });
}

self.addEventListener('notificationclick', (e) => {
  const n = e.notification;
  const d = n.data || {};
  n.close();
  if (e.action === 'decline') {
    e.waitUntil(Promise.all([callAction(d, 'decline'), tellPages({ type: 'call-declined', callId: d.callId })]));
    return;
  }
  e.waitUntil(openApp(d.kind === 'invite' ? d.callId : '', e.action === 'answer'));
});

// Notifikasi panggilan diusap: berhenti berdering, pemanggil tetap menunggu sampai waktunya habis.
self.addEventListener('notificationclose', (e) => {
  const d = e.notification.data || {};
  if (d.kind === 'invite') e.waitUntil(Promise.all([callAction(d, 'seen'), tellPages({ type: 'call-silenced', callId: d.callId })]));
});

/** VCall yang masih terbuka di latar belakang ikut berhenti berdering. */
async function tellPages(msg) {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const w of wins) if (new URL(w.url).origin === self.location.origin) w.postMessage(msg);
}

function callAction(d, action) {
  if (!d.callId || !d.token) return Promise.resolve();
  return fetch('/api/call-action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callId: d.callId, token: d.token, device: d.device || undefined, action }),
  }).catch(() => {});
}

async function openApp(callId, answer) {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const w of wins) {
    const u = new URL(w.url);
    if (u.origin !== self.location.origin || u.pathname !== '/') continue;
    try {
      await w.focus();
      w.postMessage({ type: 'open-call', answer: answer ? callId : '' });
      return;
    } catch { /* jendela tidak bisa difokuskan: buka yang baru */ }
  }
  const q = callId ? (answer ? '?answer=' : '?call=') + encodeURIComponent(callId) : '';
  await self.clients.openWindow('/' + q);
}
