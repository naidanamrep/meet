'use strict';
/**
 * VCall: server ringan untuk:
 *   1. menyajikan aplikasi web (PWA) di folder public/
 *   2. login dengan akun Google lewat Supabase Auth, dan daftar teman berdasarkan email
 *   3. signaling WebRTC lewat WebSocket (/ws)
 *   4. notifikasi panggilan masuk lewat Web Push saat aplikasi tertutup
 *
 * Video & suara TIDAK lewat server ini: mengalir langsung antar perangkat (P2P),
 * atau lewat TURN bila jaringan memaksa. Server hanya menukar pesan kecil (JSON).
 *
 * Database dipakai seirit mungkin: status (pengguna, teman, perangkat) dibaca sekali saat server menyala
 * dan ditulis hanya bila ada perubahan. Tidak ada polling.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const { vapidKeys, vapidFromSecret, createPusher } = require('./push');

// ---------------------------------------------------------------------------
// Konfigurasi (lihat README untuk penjelasan setiap variabel)
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SUPABASE_KEY = (process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || '').trim();
const DB_KEY = (process.env.VCALL_DB_KEY || '').trim();
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
const ADMIN_EMAILS = (process.env.ADMIN_EMAIL || '').split(',').map(normEmail).filter(validEmail);
/** Tanpa Supabase dan email admin, server menolak semua login: lebih baik tidak bisa dipakai daripada terbuka. */
const AUTH_READY = !!(SUPABASE_URL && SUPABASE_KEY && ADMIN_EMAILS.length);
const NOT_CONFIGURED = 'Server belum diatur. Isi SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, dan ADMIN_EMAIL di pengaturan hosting.';

const MAX_ROOM = 4;                 // mesh P2P: lebih dari 4 orang terlalu berat untuk HP
const INVITE_TTL_MS = 50_000;       // undangan dianggap basi setelah ini
const ACK_TIMEOUT_MS = 3_000;       // tidak ada "berdering" → kirim juga lewat push
const RECONNECT_GRACE_MS = 30_000;  // jeda bila koneksi sinyal putus di tengah panggilan
const PING_INTERVAL_MS = 25_000;
const RING_REPEAT_MS = 5_000;       // notifikasi panggilan diulang supaya HP Android terus berdering
const LOGIN_TTL_MS = 10 * 60_000;   // batas waktu menyelesaikan login Google
const DEVICE_MAX_AGE_MS = 180 * 24 * 3600_000;
const MAX_DEVICES_PER_USER = 8;
const MAX_ADDS = 50;                // batas email yang bisa ditambahkan satu orang

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Berubah tiap server dinyalakan. Klien memakainya untuk tahu bahwa server lupa panggilan yang sedang jalan. */
const bootId = crypto.randomBytes(6).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJSON(file, obj) {
  const target = path.join(DATA_DIR, file);
  fs.writeFileSync(target + '.tmp', JSON.stringify(obj));
  fs.renameSync(target + '.tmp', target);
}

function normEmail(v) {
  return typeof v === 'string' ? v.trim().toLowerCase() : '';
}
function validEmail(e) {
  return typeof e === 'string' && e.length <= 254 && /^[^\s@<>()[\]"',;:\\]+@[^\s@<>()[\]"',;:\\]+\.[a-z0-9-]{2,}$/i.test(e);
}
const cleanId = (v) => (typeof v === 'string' && ID_RE.test(v) ? v : null);
const cleanName = (v) =>
  typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24) : '';
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------------------------------------------------------------------------
// Web Push (VAPID)
// ---------------------------------------------------------------------------
/**
 * Sumber kunci, berurutan: VAPID_PRIVATE_KEY; VAPID_SECRET (di Render dibuat otomatis lewat render.yaml, jadi kunci
 * tetap sama walau disk terhapus); data/vapid.json yang dibuat sekali (Docker dengan volume).
 */
function loadVapid() {
  if (process.env.VAPID_PRIVATE_KEY) {
    let keys;
    try {
      keys = vapidKeys(process.env.VAPID_PRIVATE_KEY.trim());
    } catch {
      console.error('VAPID_PRIVATE_KEY tidak sah.');
      process.exit(1);
    }
    const given = (process.env.VAPID_PUBLIC_KEY || '').trim();
    if (given && given !== keys.publicKey) console.warn('[push] VAPID_PUBLIC_KEY tidak cocok dengan VAPID_PRIVATE_KEY, yang dipakai kunci publik hasil hitungan.');
    return keys;
  }
  if (process.env.VAPID_SECRET) return vapidFromSecret(process.env.VAPID_SECRET.trim());
  const saved = readJSON('vapid.json', null);
  if (saved && typeof saved.privateKey === 'string') {
    try { return vapidKeys(saved.privateKey); } catch { /* rusak: buat baru */ }
  }
  const keys = vapidFromSecret(crypto.randomBytes(32).toString('base64url'));
  writeJSON('vapid.json', { publicKey: keys.publicKey, privateKey: keys.privateKey });
  console.log('[push] Kunci VAPID baru dibuat di data/vapid.json.');
  console.log('[push] Di hosting yang disknya tidak permanen, isi VAPID_SECRET dengan teks acak yang panjang.');
  return keys;
}
const vapid = loadVapid();
// Kontak untuk layanan push (Apple, Google): alamat aplikasi ini. Render mengisinya lewat RENDER_EXTERNAL_URL.
const pusher = createPusher(vapid, process.env.VAPID_SUBJECT || (PUBLIC_URL.startsWith('https://') ? PUBLIC_URL : 'mailto:vcall@example.com'));

/**
 * Token perangkat: HMAC dari ID perangkat + email + "epoch" pengguna, dengan kunci turunan kunci privat VAPID.
 * Tidak disimpan di mana pun, cukup dihitung ulang. Perangkat yang dihapus dari daftar langsung tidak berlaku.
 */
const authKey = crypto.createHmac('sha256', Buffer.from(vapid.privateKey, 'base64url')).update('vcall-device-token-v2').digest();
function deviceToken(device, email) {
  const epoch = db.users[email]?.epoch || 0;
  return crypto.createHmac('sha256', authKey).update(`${device}\0${email}\0${epoch}`).digest('base64url');
}

// ---------------------------------------------------------------------------
// ICE servers (STUN/TURN)
// ---------------------------------------------------------------------------
// Seperti WhatsApp: video dikirim langsung antar HP, dan bila jaringan (misalnya CGNAT operator seluler) memblokir,
// lewat relay TURN. Relay hanya meneruskan paket yang tetap terenkripsi (DTLS-SRTP); isinya tidak bisa dibuka.
const STUN_URLS = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478')
  .split(',').map((s) => s.trim()).filter(Boolean);
const TURN_SECRET = (process.env.TURN_SECRET || '').trim();
const TURN_URLS = turnUrls();
// TURN tanpa nama pengguna dan sandi ditolak browser, dan seluruh panggilan ikut gagal: alamat seperti itu tidak dikirim.
const OWN_TURN = TURN_URLS.length > 0 && !!(TURN_SECRET || (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL));
const CF_TURN = !!(process.env.CF_TURN_KEY_ID && process.env.CF_TURN_API_TOKEN);
const TURN_TTL_S = 48 * 3600; // umur kredensial TURN, 48 jam (batas Cloudflare)

function turnUrls() {
  const given = (process.env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
  // Alamat yang salah tulis membuat browser menolak seluruh daftar ICE, jadi panggilan gagal: abaikan saja.
  const list = given.filter((u) => /^turns?:/i.test(u));
  if (list.length < given.length) {
    console.warn(`PERINGATAN: TURN_URLS harus diawali turn: atau turns:. Diabaikan: ${given.filter((u) => !list.includes(u)).join(', ')}`);
  }
  if (list.length || !TURN_SECRET) return list;
  // Profil Docker "turn": relay berjalan di server yang sama dengan VCall, jadi alamatnya mengikuti PUBLIC_URL.
  let host = '';
  try { host = new URL(PUBLIC_URL).hostname; } catch { /* PUBLIC_URL kosong */ }
  return host ? [`turn:${host}:3478?transport=udp`, `turn:${host}:3478?transport=tcp`] : [];
}

/**
 * TURN sendiri, misalnya coturn di profil Docker "turn". Dengan TURN_SECRET (coturn: use-auth-secret), tiap perangkat
 * mendapat kredensial yang habis sendiri setelah 48 jam, jadi kredensial yang tersalin dari HP tidak bisa dipakai
 * selamanya. Tanpa TURN_SECRET dipakai TURN_USERNAME dan TURN_CREDENTIAL apa adanya.
 */
function ownTurn(device) {
  if (!OWN_TURN) return null;
  if (!TURN_SECRET) return { urls: TURN_URLS, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL };
  // Setelah ":" hanya label untuk log TURN: potongan hash ID perangkat, bukan email.
  const tag = crypto.createHash('sha256').update(String(device)).digest('base64url').slice(0, 10);
  const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_S}:${tag}`;
  return { urls: TURN_URLS, username, credential: crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64') };
}

/**
 * Dari daftar Cloudflare cukup satu alamat per jenis jalur: UDP 3478 (paling cepat), UDP 443 (untuk jaringan yang hanya
 * membuka port 443), TCP 80, dan TLS 443 (lolos hampir semua firewall). Tiap alamat TURN berarti satu alokasi di setiap
 * koneksi, jadi alamat kembar (TCP 3478, TLS 5349) hanya menambah kerja. STUN Cloudflare dibuang karena sudah ada di
 * STUN_URLS, port 53 dibuang karena diblokir browser.
 */
const CF_TURN_KEEP = [
  /^turn:[^?]+:3478\?transport=udp$/i,
  /^turn:[^?]+:443\?transport=udp$/i,
  /^turn:[^?]+:80\?transport=tcp$/i,
  /^turns:[^?]+:443\?transport=tcp$/i,
];
function trimCloudflare(list) {
  const out = [];
  for (const s of list) {
    if (!s || !s.urls) continue;
    const turn = (Array.isArray(s.urls) ? s.urls : [s.urls]).filter((u) => typeof u === 'string' && /^turns?:/i.test(u) && !/:53(\?|$)/.test(u));
    if (!turn.length) continue;
    const keep = turn.filter((u) => CF_TURN_KEEP.some((re) => re.test(u)));
    out.push({ ...s, urls: keep.length ? keep : turn });
  }
  return out;
}

let cfTurnCache = { at: 0, servers: null, failedAt: 0 };
let cfTurnFetch = null;

async function cloudflareTurn() {
  if (!CF_TURN) return null;
  const now = Date.now();
  // Kredensial berlaku 48 jam dan dipakai ulang selama 12 jam, jadi yang dipegang HP masih berlaku paling sedikit 36 jam.
  if (cfTurnCache.servers && now - cfTurnCache.at < 12 * 3600 * 1000) return cfTurnCache.servers;
  // Baru saja gagal: jangan membuat setiap perangkat yang tersambung ikut menunggu Cloudflare.
  if (now - cfTurnCache.failedAt < 60_000) return cfTurnCache.servers;
  if (!cfTurnFetch) cfTurnFetch = fetchCloudflareTurn().finally(() => { cfTurnFetch = null; });
  return cfTurnFetch;
}

async function fetchCloudflareTurn() {
  try {
    const keyId = encodeURIComponent(process.env.CF_TURN_KEY_ID.trim());
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.CF_TURN_API_TOKEN.trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: TURN_TTL_S }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const servers = trimCloudflare(Array.isArray(data.iceServers) ? data.iceServers : [data.iceServers]);
    if (!servers.length) throw new Error('jawaban tanpa alamat TURN');
    cfTurnCache = { at: Date.now(), servers, failedAt: 0 };
  } catch (e) {
    console.warn('[turn] gagal mengambil kredensial Cloudflare TURN:', e.message);
    cfTurnCache.failedAt = Date.now();
  }
  return cfTurnCache.servers; // bila gagal: yang lama, selama masih ada
}

async function getIceServers(device) {
  const list = [{ urls: STUN_URLS }];
  const own = ownTurn(device);
  if (own) list.push(own);
  const cf = await cloudflareTurn();
  if (cf) list.push(...cf);
  return list;
}

// ---------------------------------------------------------------------------
// File statis (kecil, disajikan dari memori, sudah dipadatkan brotli dan gzip)
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.webmanifest', '.json', '.svg', '.txt']);

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(), geolocation=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob: mediastream:",
    "connect-src 'self' ws: wss:",
    "worker-src 'self'",
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
};

const fileCache = new Map(); // path -> { mtimeMs, raw, br, gz, etag }

function loadFile(filePath, stat) {
  const hit = fileCache.get(filePath);
  if (hit && hit.mtimeMs === stat.mtimeMs) return hit;
  const raw = fs.readFileSync(filePath);
  const ext = path.extname(filePath);
  const packable = COMPRESSIBLE.has(ext) && raw.length > 512;
  const entry = {
    mtimeMs: stat.mtimeMs,
    raw,
    // Dipadatkan sekali saat file pertama diminta, lalu dipakai ulang dari memori. Brotli menang
    // sekitar seperlima atas gzip untuk teks, dan semua browser sasaran menerimanya.
    br: packable ? zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    }) : null,
    gz: packable ? zlib.gzipSync(raw, { level: 9 }) : null,
    etag: '"' + crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 20) + '"',
  };
  fileCache.set(filePath, entry);
  return entry;
}

function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) return sendText(res, 403, 'Forbidden');

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return sendText(res, 404, 'Not found');
  }
  if (!stat.isFile()) return sendText(res, 404, 'Not found');

  const ext = path.extname(filePath);
  const file = loadFile(filePath, stat);
  const headers = {
    ...SECURITY_HEADERS,
    'X-VCall': '1', // penanda untuk service worker: jawaban ini memang dari server VCall
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache', // selalu cek versi terbaru (ETag), file kecil
    ETag: file.etag,
    Vary: 'Accept-Encoding',
  };
  if (pathname === '/sw.js') headers['Service-Worker-Allowed'] = '/';
  if (req.headers['x-forwarded-proto'] === 'https') headers['Strict-Transport-Security'] = 'max-age=31536000';

  if (req.headers['if-none-match'] === file.etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  let body = file.raw;
  const accept = req.headers['accept-encoding'] || '';
  if (file.br && /\bbr\b/.test(accept)) {
    body = file.br;
    headers['Content-Encoding'] = 'br';
  } else if (file.gz && /\bgzip\b/.test(accept)) {
    body = file.gz;
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function sendText(res, code, text) {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(text);
}

function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too-large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJSONBody(req, limit) {
  try {
    const v = JSON.parse(await readBody(req, limit));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/** IP klien untuk pembatasan percobaan. Entri paling kanan X-Forwarded-For ditambahkan oleh proxy (Render, Caddy,
 *  Cloudflare) sehingga tidak bisa dipalsukan klien, berbeda dengan entri paling kiri. */
function ipOf(req) {
  const fwd = req.headers['x-forwarded-for'];
  const last = typeof fwd === 'string' ? fwd.split(',').map((s) => s.trim()).filter(Boolean).pop() : '';
  return last || req.socket.remoteAddress || '?';
}

const rates = new Map(); // kunci -> { n, first, windowMs }
/** true bila masih di bawah batas `max` dalam jendela `windowMs`. */
function rateOk(key, max, windowMs) {
  const now = Date.now();
  const r = rates.get(key);
  if (!r || now - r.first > windowMs) {
    rates.set(key, { n: 1, first: now, windowMs });
    return true;
  }
  r.n++;
  return r.n <= max;
}

/** POST hanya dari halaman VCall sendiri (atau bukan dari browser): menangkal permintaan palsu dari situs lain. */
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try {
    return new URL(o).host === String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  } catch {
    return false;
  }
}

/** Alamat publik aplikasi, untuk alamat kembali setelah login Google. */
function originOf(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' ? 'https' : 'http';
  return /^[a-z0-9.-]+(:\d+)?$/i.test(host) ? `${proto}://${host}` : `http://localhost:${PORT}`;
}

const server = http.createServer((req, res) => {
  let url;
  let pathname;
  try {
    url = new URL(req.url, 'http://localhost');
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendText(res, 400, 'Bad request');
  }
  if (pathname === '/healthz') return sendText(res, 200, 'ok');
  if (req.method === 'POST') {
    if (!sameOrigin(req)) return sendText(res, 403, 'Forbidden');
    if (pathname === '/api/call-action') return void callAction(req, res);
    if (pathname === '/api/login/start') return void loginStart(req, res);
    if (pathname === '/api/login/claim') return void loginClaim(req, res);
    return sendText(res, 404, 'Not found');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
  if (pathname.startsWith('/auth/callback/')) return void loginCallback(req, res, pathname.slice('/auth/callback/'.length), url.searchParams);
  serveStatic(req, res, pathname);
});

// ---------------------------------------------------------------------------
// Penyimpanan: Supabase (satu baris JSON lewat fungsi vcall_load/vcall_save) atau file lokal
// ---------------------------------------------------------------------------
/**
 * db.users[email]   = { name, joined, epoch }
 * db.adds[email]    = [email...]   siapa saja yang sudah ditambahkan orang ini. Berteman = saling menambahkan.
 * db.blocks[email]  = [email...]   permintaan pertemanan yang ditolak orang ini (tidak ditampilkan lagi)
 * db.devices[id]    = { user, sub, lastSeen }
 */
let db = { v: 2, users: {}, adds: {}, blocks: {}, devices: {} };
let dbReady = false;

function supabaseHeaders(extra) {
  // Kunci "publishable" baru cukup di header apikey; kunci anon lama (JWT) juga dikirim sebagai Bearer.
  const h = { apikey: SUPABASE_KEY, 'Content-Type': 'application/json', ...extra };
  if (!h.Authorization && SUPABASE_KEY.startsWith('eyJ')) h.Authorization = `Bearer ${SUPABASE_KEY}`;
  return h;
}

async function supabasePost(pathAndQuery, body, extraHeaders) {
  const res = await fetch(`${SUPABASE_URL}${pathAndQuery}`, {
    method: 'POST',
    headers: supabaseHeaders(extraHeaders),
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 160)}`);
  return text ? JSON.parse(text) : null;
}

const storage = DB_KEY && SUPABASE_URL && SUPABASE_KEY
  ? {
    name: 'Supabase',
    load: () => supabasePost('/rest/v1/rpc/vcall_load', { p_key: DB_KEY }),
    save: (json) => supabasePost('/rest/v1/rpc/vcall_save', { p_key: DB_KEY, p_data: JSON.parse(json) }),
  }
  : {
    name: 'file',
    load: async () => readJSON('state.json', null),
    save: async (json) => {
      fs.writeFileSync(path.join(DATA_DIR, 'state.json.tmp'), json);
      fs.renameSync(path.join(DATA_DIR, 'state.json.tmp'), path.join(DATA_DIR, 'state.json'));
    },
  };

function sanitizeState(raw) {
  const out = { v: 2, users: {}, adds: {}, blocks: {}, devices: {} };
  if (!raw || typeof raw !== 'object') return out;
  for (const [email, u] of Object.entries(raw.users || {})) {
    if (!validEmail(email) || !u || typeof u !== 'object') continue;
    out.users[email] = { name: cleanName(u.name) || email.split('@')[0], joined: Number(u.joined) || Date.now(), epoch: Number(u.epoch) || 0 };
  }
  for (const key of ['adds', 'blocks']) {
    for (const [email, list] of Object.entries(raw[key] || {})) {
      if (!out.users[email] || !Array.isArray(list)) continue;
      const clean = [...new Set(list.map(normEmail).filter((e) => validEmail(e) && e !== email))].slice(0, MAX_ADDS);
      if (clean.length) out[key][email] = clean;
    }
  }
  for (const [id, d] of Object.entries(raw.devices || {})) {
    if (!ID_RE.test(id) || !d || !out.users[d.user]) continue;
    const lastSeen = Number(d.lastSeen) || 0;
    if (Date.now() - lastSeen > DEVICE_MAX_AGE_MS) continue;
    out.devices[id] = { user: d.user, sub: validSub(d.sub) ? cleanSub(d.sub) : null, lastSeen };
  }
  return out;
}

async function loadState() {
  for (let attempt = 0; ; attempt++) {
    try {
      db = sanitizeState(await storage.load());
      lastSavedJson = JSON.stringify(db);
      dbReady = true;
      console.log(`[data] dimuat dari ${storage.name}: ${Object.keys(db.users).length} pengguna, ${Object.keys(db.devices).length} perangkat.`);
      return;
    } catch (e) {
      const wait = Math.min(30_000, 1000 * 2 ** attempt);
      console.warn(`[data] gagal memuat dari ${storage.name} (${e.message}). Coba lagi dalam ${Math.round(wait / 1000)} detik.`);
      await sleep(wait);
    }
  }
}

let lastSavedJson = '';
let saveTimer = null;
let saveChain = Promise.resolve();
let saveFailures = 0;

/** Simpan beberapa detik setelah perubahan terakhir; perubahan beruntun digabung jadi satu tulisan. */
function markDirty() {
  if (!dbReady) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 2000);
}

function saveNow() {
  saveChain = saveChain.then(async () => {
    if (!dbReady) return;
    const json = JSON.stringify(db);
    if (json === lastSavedJson) return; // tidak ada yang berubah: tidak perlu menulis
    try {
      await storage.save(json);
      lastSavedJson = json;
      saveFailures = 0;
    } catch (e) {
      saveFailures++;
      const wait = Math.min(60_000, 2000 * 2 ** Math.min(saveFailures, 5));
      console.warn(`[data] gagal menyimpan ke ${storage.name} (${e.message}). Coba lagi dalam ${Math.round(wait / 1000)} detik.`);
      if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, wait);
    }
  });
  return saveChain;
}

// ---------------------------------------------------------------------------
// Pengguna dan teman
// ---------------------------------------------------------------------------
const addsOf = (e) => db.adds[e] || [];
const added = (a, b) => addsOf(a).includes(b);
const isBlocked = (by, who) => (db.blocks[by] || []).includes(who);
const areFriends = (a, b) => a !== b && added(a, b) && added(b, a);
const nameOfUser = (e) => db.users[e]?.name || String(e).split('@')[0];
const invitedBy = (e) => Object.keys(db.adds).filter((x) => db.users[x] && added(x, e));
/** Boleh masuk: admin, pengguna lama, atau email yang sudah ditambahkan oleh pengguna. */
const mayLogin = (e) => ADMIN_EMAILS.includes(e) || !!db.users[e] || invitedBy(e).length > 0;
const devicesOf = (email) => Object.keys(db.devices).filter((id) => db.devices[id].user === email);

function addTo(map, a, b) {
  const list = map[a] || (map[a] = []);
  if (!list.includes(b)) list.push(b);
}
function removeFrom(map, a, b) {
  const list = map[a];
  if (!list) return;
  const i = list.indexOf(b);
  if (i >= 0) list.splice(i, 1);
  if (!list.length) delete map[a];
}

function presence(email) {
  const p = { online: false, push: false, inCall: false };
  for (const id of devicesOf(email)) {
    if (online.has(id)) p.online = true;
    if (db.devices[id].sub) p.push = true;
    if (roomOf(id)) p.inCall = true;
  }
  return p;
}

/** Yang dilihat seorang pengguna: teman, permintaan pertemanan masuk, dan email yang ditambahkan tapi belum membalas. */
function viewFor(email) {
  const list = [];
  const incoming = [];
  const outgoing = [];
  for (const other of Object.keys(db.users)) {
    if (other === email) continue;
    if (areFriends(email, other)) list.push({ id: other, name: nameOfUser(other), ...presence(other) });
    else if (added(other, email) && !isBlocked(email, other)) incoming.push({ email: other, name: nameOfUser(other) });
  }
  for (const target of addsOf(email)) {
    if (!added(target, email)) outgoing.push({ email: target, name: db.users[target] ? nameOfUser(target) : null, joined: !!db.users[target] });
  }
  return { type: 'peers', me: { email, name: nameOfUser(email) }, list, incoming, outgoing };
}

let peersTimer = null;
function broadcastPeers() {
  if (peersTimer) return;
  peersTimer = setTimeout(() => {
    peersTimer = null;
    const views = new Map();
    for (const c of online.values()) {
      if (!views.has(c.user)) views.set(c.user, viewFor(c.user));
      sendWs(c.ws, views.get(c.user));
    }
  }, 50);
}

function registerDevice(id, email) {
  const prev = online.get(id);
  if (prev && prev.user !== email) {
    prev.replaced = true;
    try { prev.ws.close(4001, 'bad-token'); } catch { /* abaikan */ }
    online.delete(id);
    const r = roomOf(id);
    if (r) leaveRoom(id, r);
  }
  const old = db.devices[id];
  db.devices[id] = { user: email, sub: old && old.user === email ? old.sub : null, lastSeen: Date.now() };
  // Batasi jumlah perangkat per orang: yang paling lama tidak dipakai dilepas.
  const mine = devicesOf(email).sort((a, b) => db.devices[b].lastSeen - db.devices[a].lastSeen);
  for (const extra of mine.slice(MAX_DEVICES_PER_USER)) if (!online.has(extra)) delete db.devices[extra];
  markDirty();
}

/** Catat kapan perangkat terakhir dipakai, cukup sekali sehari supaya database jarang ditulis. */
function touchDevice(id) {
  const d = db.devices[id];
  if (d && Date.now() - d.lastSeen > 24 * 3600_000) {
    d.lastSeen = Date.now();
    markDirty();
  }
}

function addFriend(me, m) {
  const email = normEmail(m.email);
  const reply = (result) => sendWs(me.ws, { type: 'friend-result', email, result });
  if (!validEmail(email)) return reply('invalid');
  if (email === me.user) return reply('self');
  if (!added(me.user, email)) {
    if (addsOf(me.user).length >= MAX_ADDS) return reply('limit');
    addTo(db.adds, me.user, email);
    markDirty();
    broadcastPeers();
  }
  if (db.blocks[me.user]) {
    removeFrom(db.blocks, me.user, email); // menambahkan berarti tidak lagi menolak orang ini
    markDirty();
  }
  if (areFriends(me.user, email)) return reply('friends');
  reply(db.users[email] ? 'requested' : 'invited');
}

function declineFriend(me, m) {
  const email = normEmail(m.email);
  if (!db.users[email] || !added(email, me.user) || added(me.user, email)) return;
  addTo(db.blocks, me.user, email);
  markDirty();
  broadcastPeers();
}

/** Hapus teman, batalkan undangan, atau tarik permintaan: hubungan dua arah dihapus. */
function removeFriend(me, m) {
  const email = normEmail(m.email);
  if (!validEmail(email) || email === me.user) return;
  removeFrom(db.adds, me.user, email);
  removeFrom(db.adds, email, me.user);
  markDirty();
  broadcastPeers();
}

function setName(me, m) {
  const name = cleanName(m.name);
  if (!name || !db.users[me.user] || db.users[me.user].name === name) return;
  db.users[me.user].name = name;
  for (const c of online.values()) if (c.user === me.user) c.name = name;
  markDirty();
  broadcastPeers();
}

function logout(me) {
  if (db.devices[me.id] && db.devices[me.id].user === me.user) {
    delete db.devices[me.id];
    markDirty();
  }
  me.loggedOut = true;
  try { me.ws.close(4006, 'logout'); } catch { /* abaikan */ }
}

/** Keluar di semua perangkat (mis. HP hilang): epoch naik, jadi semua token lama tidak berlaku lagi. */
function logoutAll(me) {
  const u = db.users[me.user];
  if (!u) return;
  u.epoch = (u.epoch || 0) + 1;
  for (const id of devicesOf(me.user)) delete db.devices[id];
  markDirty();
  for (const c of [...online.values()]) {
    if (c.user !== me.user) continue;
    c.loggedOut = true;
    const self = c === me;
    if (!self) sendWs(c.ws, { type: 'error', code: 'bad-token', message: 'Akun ini dikeluarkan dari semua perangkat. Masuk lagi dengan Google.' });
    try { c.ws.close(self ? 4006 : 4001, self ? 'logout' : 'bad-token'); } catch { /* abaikan */ }
  }
}

// ---------------------------------------------------------------------------
// Login Google lewat Supabase
// ---------------------------------------------------------------------------
/**
 * Alurnya dibuat supaya jalan juga di aplikasi layar utama iPhone, yang tidak diizinkan Google untuk login di
 * dalam jendelanya sendiri:
 *   1. Aplikasi membuat pasangan acak (pair + rahasia) lalu meminta alamat login (/api/login/start).
 *   2. Login Google dibuka di jendela browser terpisah. Setelah selesai, Supabase mengarahkan ke
 *      /auth/callback/<pair>, server menukar kodenya (PKCE) dan mencatat email-nya.
 *   3. Aplikasi menanyakan hasilnya dengan rahasia yang tidak pernah keluar dari perangkat (/api/login/claim),
 *      lalu mendapat token perangkat. Sesi Supabase langsung dicabut: tidak dipakai lagi.
 *
 * Pengaman terhadap tautan login yang dikirim orang lain (phishing): bila login Google diselesaikan di browser
 * yang sama dengan aplikasi (cookie cocok), langsung berhasil. Bila tidak (mis. aplikasi layar utama iPhone yang
 * penyimpanannya terpisah dari Safari), halaman hasil login menampilkan kode 4 angka yang harus diketik di aplikasi.
 * Orang yang mengirim tautan tidak pernah melihat kode itu.
 */
const logins = new Map(); // pair -> { secretHash, cookie, verifier, created, state, email, name, code, tries, message }
const PAIR_RE = /^[A-Za-z0-9_-]{22}$/;
const HASH_RE = /^[A-Za-z0-9_-]{43}$/;
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('base64url');
const MAX_CODE_TRIES = 5;

async function loginStart(req, res) {
  if (!AUTH_READY) return sendJSON(res, 503, { error: NOT_CONFIGURED });
  const m = await readJSONBody(req, 1024);
  const pair = m && typeof m.pair === 'string' && PAIR_RE.test(m.pair) ? m.pair : null;
  const secretHash = m && typeof m.secretHash === 'string' && HASH_RE.test(m.secretHash) ? m.secretHash : null;
  if (!pair || !secretHash || logins.has(pair)) return sendJSON(res, 400, { error: 'Permintaan tidak sah.' });
  if (!rateOk('login:' + ipOf(req), 30, 10 * 60_000) || logins.size >= 500) {
    return sendJSON(res, 429, { error: 'Terlalu banyak percobaan masuk. Coba lagi nanti.' });
  }
  const verifier = crypto.randomBytes(32).toString('base64url');
  const nonce = crypto.randomBytes(18).toString('base64url');
  logins.set(pair, { secretHash, cookie: sha256(nonce), verifier, created: Date.now(), state: 'pending', tries: 0 });
  const back = `${originOf(req)}/auth/callback/${pair}`;
  const url = `${SUPABASE_URL}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(back)}` +
    `&code_challenge=${sha256(verifier)}&code_challenge_method=s256&prompt=select_account`;
  const secure = back.startsWith('https:') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `vcall_lc=${nonce}; Path=/auth/callback/${pair}; Max-Age=${LOGIN_TTL_MS / 1000}; HttpOnly; SameSite=Lax${secure}`);
  sendJSON(res, 200, { url, ttl: LOGIN_TTL_MS });
}

async function loginCallback(req, res, pair, params) {
  const done = (result) => {
    res.writeHead(302, {
      Location: '/masuk.html#' + result,
      'Set-Cookie': `vcall_lc=; Path=/auth/callback/${PAIR_RE.test(pair) ? pair : ''}; Max-Age=0`,
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
    });
    res.end();
  };
  const login = PAIR_RE.test(pair) ? logins.get(pair) : null;
  if (!login || Date.now() - login.created > LOGIN_TTL_MS) return done('expired');
  if (login.state !== 'pending') return done('used'); // jangan pernah tampilkan kode untuk kedua kalinya
  const code = params.get('code');
  if (!code) {
    login.state = 'error';
    login.message = 'Login Google dibatalkan.';
    return done('error');
  }
  login.state = 'working'; // kode hanya boleh ditukar sekali
  try {
    const session = await supabasePost('/auth/v1/token?grant_type=pkce', { auth_code: code, code_verifier: login.verifier });
    const user = (session && session.user) || {};
    // Sesi Supabase tidak dipakai lagi: cabut supaya tidak ada token yang beredar.
    if (session && session.access_token) {
      supabasePost('/auth/v1/logout?scope=local', {}, { Authorization: `Bearer ${session.access_token}` }).catch(() => {});
    }
    const email = normEmail(user.email);
    if (!validEmail(email) || !(user.email_confirmed_at || user.confirmed_at)) throw new Error('email belum terverifikasi');
    if (!dbReady) throw new Error('data server belum siap');
    login.email = email;
    if (!mayLogin(email)) {
      login.state = 'denied';
      return done('denied:' + encodeURIComponent(email));
    }
    const meta = user.user_metadata || {};
    login.name = cleanName(meta.full_name || meta.name) || email.split('@')[0];
    const cookie = /(?:^|;\s*)vcall_lc=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '');
    if (cookie && safeEqual(sha256(cookie[1]), login.cookie)) {
      login.state = 'ok';
      return done('ok');
    }
    login.state = 'confirm';
    login.code = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    return done('kode:' + login.code);
  } catch (e) {
    console.warn('[login] gagal:', e.message);
    login.state = 'error';
    login.message = 'Login Google gagal. Coba lagi.';
    return done('error');
  }
}

async function loginClaim(req, res) {
  const m = await readJSONBody(req, 1024);
  const pair = m && typeof m.pair === 'string' && PAIR_RE.test(m.pair) ? m.pair : null;
  const login = pair && logins.get(pair);
  if (!login || Date.now() - login.created > LOGIN_TTL_MS) return sendJSON(res, 410, { error: 'Waktu masuk habis. Coba lagi.' });
  if (!safeEqual(typeof m.secret === 'string' ? sha256(m.secret) : '', login.secretHash)) {
    return sendJSON(res, 403, { error: 'Permintaan tidak sah.' });
  }
  if (login.state === 'pending' || login.state === 'working') return sendJSON(res, 200, { pending: true });
  const device = cleanId(m.device);
  if (!device) return sendJSON(res, 400, { error: 'Permintaan tidak sah.' });
  if (login.state === 'confirm') {
    const code = typeof m.code === 'string' ? m.code.replace(/\D/g, '') : '';
    if (!code) return sendJSON(res, 200, { confirm: true });
    if (!safeEqual(code, login.code)) {
      if (++login.tries >= MAX_CODE_TRIES) {
        logins.delete(pair);
        return sendJSON(res, 200, { error: 'Kode salah terlalu sering. Ulangi masuk dengan Google.' });
      }
      return sendJSON(res, 200, { confirm: true, wrong: true, left: MAX_CODE_TRIES - login.tries });
    }
    login.state = 'ok';
  }
  logins.delete(pair);
  const denied = () => sendJSON(res, 200, {
    code: 'denied',
    error: 'Akun Google itu belum diundang. Minta teman yang sudah memakai VCall menambahkan email kamu, lalu coba lagi.',
  });
  if (login.state === 'denied') return denied();
  if (login.state !== 'ok' || !dbReady) return sendJSON(res, 200, { error: login.message || 'Login gagal. Coba lagi.' });
  const email = login.email;
  if (!mayLogin(email)) return denied();
  if (!db.users[email]) {
    db.users[email] = { name: login.name, joined: Date.now(), epoch: 0 };
    // Masuk lewat undangan: otomatis berteman dengan yang mengundang.
    for (const inviter of invitedBy(email)) addTo(db.adds, email, inviter);
    console.log('[login] pengguna baru bergabung.');
  }
  registerDevice(device, email);
  broadcastPeers();
  sendJSON(res, 200, { token: deviceToken(device, email), email, name: nameOfUser(email) });
}

// ---------------------------------------------------------------------------
// Koneksi, ruang panggilan, undangan
// ---------------------------------------------------------------------------
/** id perangkat -> client { ws, id, user, name } */
const online = new Map();
/** callId -> Set<id perangkat> */
const rooms = new Map();
/** id perangkat penerima -> { callId, from, fromUser, fromName, toUser, video, token, ts, acked, pushed, silenced, ackTimer, ringTimer } */
const invites = new Map();
/** id -> timer: anggota panggilan yang koneksi sinyalnya putus sementara */
const graceTimers = new Map();
/** id -> [pesan]: pesan untuk anggota yang sedang menyambung ulang */
const outbox = new Map();

function roomOf(id) {
  for (const [callId, members] of rooms) if (members.has(id)) return callId;
  return null;
}

function sendWs(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

/** Kirim ke perangkat; bila sedang menyambung ulang di tengah panggilan, simpan dulu. */
function deliver(id, msg) {
  const c = online.get(id);
  if (c) return sendWs(c.ws, msg);
  if (graceTimers.has(id)) {
    const q = outbox.get(id) || [];
    if (q.length < 200) q.push(msg);
    outbox.set(id, q);
  }
}

const userOfDevice = (id) => online.get(id)?.user || db.devices[id]?.user || null;
const memberInfo = (id) => {
  const user = userOfDevice(id);
  return { id, user, name: user ? nameOfUser(user) : 'Perangkat' };
};

// ----- Push -----
/** Layanan push resmi saja (Google untuk Android, Apple untuk iPhone, Mozilla, Microsoft): server tidak mau
 *  mengirim permintaan ke alamat sembarang. */
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.apple.com', 'push.services.mozilla.com', 'notify.windows.com'];
function validSub(sub) {
  if (!sub || typeof sub !== 'object' || typeof sub.endpoint !== 'string' || sub.endpoint.length > 2048) return false;
  let url;
  try { url = new URL(sub.endpoint); } catch { return false; }
  if (url.protocol !== 'https:' || !PUSH_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith('.' + h))) return false;
  const k = sub.keys;
  if (!k || typeof k.p256dh !== 'string' || typeof k.auth !== 'string') return false;
  return Buffer.from(k.p256dh, 'base64url').length === 65 && Buffer.from(k.auth, 'base64url').length === 16;
}
const cleanSub = (sub) => ({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });

/** Jeda sebelum mencoba lagi bila layanan push gangguan sesaat (jaringan, HTTP 429 atau 5xx). */
const PUSH_RETRY_MS = [700, 1500];

/**
 * Kirim notifikasi ke perangkat. Bila `stillWanted` diberikan (undangan panggilan), kegagalan sesaat dicoba lagi
 * dengan jeda bertahap selama undangannya masih berlaku.
 */
async function sendPush(id, payload, stillWanted = null) {
  const d = db.devices[id];
  const sub = d && d.sub;
  if (!sub) return false;
  const tries = stillWanted ? 1 + PUSH_RETRY_MS.length : 1;
  for (let i = 0; i < tries; i++) {
    if (i) {
      await sleep(PUSH_RETRY_MS[i - 1]);
      if (d.sub !== sub || !stillWanted()) return false;
    }
    let status = 0;
    try {
      status = await pusher.send(sub, JSON.stringify(payload), {
        ttl: payload.type === 'invite' ? 45 : 6 * 3600,
        urgency: 'high',
        topic: 'vcall-call', // pesan baru menggantikan yang belum terkirim
      });
    } catch (e) {
      console.warn('[push] gagal:', e.message);
      continue;
    }
    if (status >= 200 && status < 300) return true;
    if ((status === 404 || status === 410) && d.sub === sub) {
      d.sub = null; // langganan sudah tidak berlaku
      markDirty();
      broadcastPeers();
      return false;
    }
    console.warn(`[push] ditolak layanan push: HTTP ${status}`);
    if (status !== 429 && status < 500) return false; // kesalahan yang tidak akan hilang bila diulang
  }
  return false;
}

const inviteMsg = (inv) => ({ type: 'invite', callId: inv.callId, from: inv.from, user: inv.fromUser, fromName: inv.fromName, video: inv.video, token: inv.token, waiting: !!inv.waiting });
const invitePush = (inv, id) => ({ type: 'invite', callId: inv.callId, fromName: inv.fromName, video: inv.video, token: inv.token, device: id });

async function pushInvite(id, inv) {
  if (inv.pushed) return true;
  inv.pushed = true;
  const ok = await sendPush(id, invitePush(inv, id), () => invites.get(id) === inv);
  if (!ok) inv.pushed = false;
  else startRing(id, inv);
  return ok;
}

/**
 * Notifikasi web hanya berbunyi sekali. Di Android notifikasi yang sama dikirim ulang tiap 5 detik
 * (tag sama, menggantikan yang lama) supaya HP terus berdering seperti telepon biasa.
 * iPhone dikirimi sekali saja: di sana notifikasi pengganti bisa menumpuk.
 */
function startRing(id, inv) {
  const d = db.devices[id];
  if (!d || !d.sub || /^https:\/\/[^/]*push\.apple\.com\//.test(d.sub.endpoint)) return;
  clearInterval(inv.ringTimer);
  inv.ringTimer = setInterval(() => {
    if (invites.get(id) !== inv || inv.acked || Date.now() - inv.ts > INVITE_TTL_MS - 10_000) return stopRing(inv);
    sendPush(id, invitePush(inv, id));
  }, RING_REPEAT_MS);
}

function stopRing(inv) {
  clearInterval(inv.ringTimer);
  inv.ringTimer = null;
}

/**
 * Perangkat yang sedang berdering lewat aplikasi terputus (aplikasi ditutup sistem, layar dikunci lama, sinyal
 * hilang). Bila tidak tersambung lagi dalam beberapa detik, dering diteruskan lewat notifikasi push.
 */
function ringByPushWhenGone(id) {
  const inv = invites.get(id);
  if (!inv || inv.pushed || inv.silenced || Date.now() - inv.ts > INVITE_TTL_MS - 10_000) return;
  inv.acked = false;
  clearTimeout(inv.ackTimer);
  inv.ackTimer = setTimeout(() => {
    if (invites.get(id) === inv && !inv.acked && !online.has(id) && rooms.has(inv.callId)) pushInvite(id, inv);
  }, ACK_TIMEOUT_MS);
}

function dropInvite(id, inv, { notifyMissed = false } = {}) {
  if (invites.get(id) !== inv) return;
  clearTimeout(inv.ackTimer);
  stopRing(inv);
  invites.delete(id);
  if (notifyMissed && !inv.acked && inv.pushed) {
    sendPush(id, { type: 'missed', callId: inv.callId, fromName: inv.fromName, video: inv.video });
  }
}

/** Semua undangan untuk satu orang dalam satu panggilan (satu per perangkatnya). */
function groupInvites(callId, toUser) {
  const out = [];
  for (const [id, inv] of invites) if (inv.callId === callId && inv.toUser === toUser) out.push([id, inv]);
  return out;
}

/** Satu perangkat sudah menjawab atau menolak: perangkat lain milik orang yang sama berhenti berdering. */
function settleGroup(callId, toUser, exceptId, how) {
  for (const [id, inv] of groupInvites(callId, toUser)) {
    if (id === exceptId) continue;
    const pushed = inv.pushed;
    dropInvite(id, inv);
    deliver(id, { type: 'cancel', callId, from: inv.from, fromName: inv.fromName, reason: 'elsewhere', how });
    if (pushed) sendPush(id, { type: 'handled', callId, fromName: inv.fromName, video: inv.video, how });
  }
}

function joinRoom(me, m) {
  const callId = cleanId(m.callId);
  if (!callId) return;
  // restore: server ini baru dinyalakan ulang, sementara perangkat masih tersambung langsung satu sama lain.
  const restore = m.restore === true;
  let room = rooms.get(callId);
  const inv = invites.get(me.id);
  const invited = inv && inv.callId === callId;
  if (!room) {
    if (!m.create && !restore) return sendWs(me.ws, { type: 'ended', callId });
    room = new Set();
    rooms.set(callId, room);
  } else if (!room.has(me.id) && !invited && !restore) {
    return sendWs(me.ws, { type: 'ended', callId }); // tidak diundang ke panggilan ini
  }
  const already = room.has(me.id);
  if (!already && room.size >= MAX_ROOM) {
    return sendWs(me.ws, { type: 'error', code: 'room-full', callId, message: `Panggilan penuh. Maksimal ${MAX_ROOM} orang.` });
  }
  const current = roomOf(me.id);
  if (current && current !== callId) leaveRoom(me.id, current);

  room.add(me.id);
  if (invited) {
    dropInvite(me.id, inv);
    settleGroup(callId, me.user, me.id, 'answered');
  }

  const members = [...room].filter((id) => id !== me.id).map(memberInfo);
  if (restore) {
    // Cukup dicatat lagi, tanpa memberi tahu anggota lain: koneksi video mereka tidak perlu diulang.
    sendWs(me.ws, { type: 'room', callId, members, fresh: false, restored: true });
    if (!already) broadcastPeers();
    return;
  }
  sendWs(me.ws, { type: 'room', callId, members, fresh: !already });
  if (!already) {
    for (const id of room) if (id !== me.id) deliver(id, { type: 'peer-joined', callId, id: me.id, user: me.user, name: me.name });
    broadcastPeers();
  }
}

function leaveRoom(id, callId) {
  const room = rooms.get(callId);
  if (!room || !room.delete(id)) return;
  for (const other of room) deliver(other, { type: 'peer-left', callId, id });
  if (room.size === 0) {
    rooms.delete(callId);
    // Panggilan berakhir: batalkan undangan yang belum dijawab.
    for (const [to, inv] of invites) {
      if (inv.callId !== callId) continue;
      dropInvite(to, inv, { notifyMissed: true });
      deliver(to, { type: 'cancel', callId, from: inv.from, fromName: inv.fromName });
    }
  }
  broadcastPeers();
}

async function invite(me, m) {
  const to = normEmail(m.to);
  const callId = cleanId(m.callId);
  if (!callId || !db.users[to] || to === me.user || !areFriends(me.user, to)) return;
  if (!rooms.get(callId)?.has(me.id)) return; // pemanggil wajib sudah join

  const status = (s) => sendWs(me.ws, { type: 'invite-status', callId, to, status: s });
  const busy = () => sendWs(me.ws, { type: 'busy', callId, user: to, fromName: nameOfUser(to) });
  const devs = devicesOf(to);
  for (const id of devs) if (roomOf(id) === callId) return; // sudah di dalam panggilan ini
  // Perangkat yang sedang dipakai menelepon orang lain tetap diundang. Di perangkat itu panggilan ini
  // muncul sebagai panggilan menunggu, seperti WhatsApp, bukan langsung dijawab sibuk.
  const waiting = new Set(devs.filter((id) => roomOf(id)));

  const existing = groupInvites(callId, to);
  if (existing.length && existing[0][1].from === me.id) {
    // Undangan yang sama dikirim ulang karena konfirmasinya hilang di jalan: jangan buat ulang.
    let delivered = false;
    for (const [id, inv] of existing) {
      const t = online.get(id);
      if (t) {
        sendWs(t.ws, inviteMsg(inv));
        delivered = true;
      }
    }
    return status(delivered || !existing.some(([, inv]) => inv.pushed) ? 'delivered' : 'pushed');
  }
  for (const id of devs) {
    const other = invites.get(id);
    if (other && other.callId !== callId) return busy(); // sedang berdering untuk panggilan lain
  }
  for (const [id, inv] of existing) dropInvite(id, inv);
  if (!devs.length) return status('unreachable');

  const base = { callId, from: me.id, fromUser: me.user, fromName: me.name, toUser: to, video: !!m.video, token: crypto.randomBytes(16).toString('base64url'), ts: Date.now() };
  let delivered = false;
  const pushes = [];
  for (const id of devs) {
    const inv = { ...base, waiting: waiting.has(id), acked: false, pushed: false, ackTimer: null, ringTimer: null };
    invites.set(id, inv);
    const target = online.get(id);
    if (target) {
      sendWs(target.ws, inviteMsg(inv));
      delivered = true;
      // Bila perangkat tujuan "membeku" (mis. iPhone di latar belakang), kirim juga lewat notifikasi.
      // Perangkat yang sedang menelepon tidak membeku dan layarnya sudah menampilkan panggilan
      // menunggu, jadi tidak perlu notifikasi.
      if (!inv.waiting) {
        inv.ackTimer = setTimeout(() => {
          if (invites.get(id) === inv && !inv.acked) pushInvite(id, inv);
        }, ACK_TIMEOUT_MS);
      }
    } else {
      pushes.push(pushInvite(id, inv).then((ok) => {
        if (!ok) dropInvite(id, inv);
        return ok;
      }));
    }
  }
  if (delivered) return status('delivered');
  const results = await Promise.all(pushes);
  status(results.some(Boolean) ? 'pushed' : 'unreachable');
}

function cancelInvite(me, m) {
  const to = normEmail(m.to);
  const callId = cleanId(m.callId);
  if (!callId) return;
  for (const [id, inv] of groupInvites(callId, to)) {
    if (inv.from !== me.id) continue;
    dropInvite(id, inv, { notifyMissed: true });
    deliver(id, { type: 'cancel', callId, from: me.id, fromName: me.name });
  }
}

/** Teruskan pesan antar perangkat (SDP, ICE, status mic/kamera, tolak, sibuk, berdering, tutup). */
function relay(me, m) {
  const to = cleanId(m.to);
  const callId = cleanId(m.callId);
  if (!to || !callId || to === me.id) return;
  const room = rooms.get(callId);

  if (m.type === 'ringing' || m.type === 'reject' || m.type === 'busy') {
    // Jawaban untuk undangan: hanya ke perangkat yang memang ada di panggilan itu.
    if (!room || !room.has(to)) return;
    const inv = invites.get(me.id);
    if (inv && inv.callId === callId) {
      inv.acked = true;
      clearTimeout(inv.ackTimer);
      stopRing(inv);
      if (m.type === 'reject') {
        dropInvite(me.id, inv);
        settleGroup(callId, me.user, me.id, 'declined');
      } else if (m.type === 'busy') {
        dropInvite(me.id, inv);
        if (groupInvites(callId, me.user).length) return; // perangkat lain milik orang ini masih berdering
      }
    }
  } else if (!room || !room.has(me.id) || !room.has(to)) {
    return; // sinyal hanya antar anggota panggilan yang sama
  }

  const out = { type: m.type, callId, from: me.id, user: me.user, fromName: me.name };
  if (m.type === 'signal') {
    if (!m.data || typeof m.data !== 'object') return;
    out.data = m.data;
  }
  if (m.type === 'media') {
    out.video = !!m.video;
    out.audio = !!m.audio;
    out.paused = !!m.paused;
  }
  if (typeof m.reason === 'string') out.reason = m.reason.slice(0, 32);
  deliver(to, out);
}

/** Tombol "Tolak" di notifikasi, atau notifikasi diusap (berhenti berdering). Diautentikasi dengan token undangan. */
async function callAction(req, res) {
  const m = await readJSONBody(req, 2048);
  if (!m) return sendText(res, 400, 'Bad request');
  const callId = cleanId(m.callId);
  const token = typeof m.token === 'string' ? m.token : '';
  const device = cleanId(m.device);
  if (!callId || !token) return sendText(res, 400, 'Bad request');
  for (const [id, inv] of invites) {
    if (inv.callId !== callId || !safeEqual(inv.token, token) || (device && device !== id)) continue;
    if (m.action === 'decline') {
      dropInvite(id, inv);
      settleGroup(callId, inv.toUser, id, 'declined');
      deliver(inv.from, { type: 'reject', callId, from: id, user: inv.toUser, fromName: nameOfUser(inv.toUser) });
      // VCall di perangkat ini mungkin masih terbuka di latar belakang dan ikut berdering: hentikan juga.
      deliver(id, { type: 'cancel', callId, from: inv.from, fromName: inv.fromName, reason: 'declined' });
    } else {
      inv.acked = true;
      inv.silenced = true; // notifikasi diusap: jangan dibunyikan lagi
      stopRing(inv);
    }
    return sendText(res, 200, 'ok');
  }
  return sendText(res, 404, 'Not found');
}

function setSubscription(me, sub) {
  const d = db.devices[me.id];
  if (!d) return;
  const next = sub === null ? null : validSub(sub) ? cleanSub(sub) : undefined;
  if (next === undefined || JSON.stringify(next) === JSON.stringify(d.sub)) return;
  d.sub = next;
  markDirty();
  broadcastPeers();
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

async function onHello(ws, m) {
  const refuse = (code, message, closeCode) => {
    sendWs(ws, { type: 'error', code, message });
    ws.close(closeCode, code);
    return null;
  };
  if (!AUTH_READY) return refuse('not-configured', NOT_CONFIGURED, 4004);
  if (!dbReady) return refuse('not-ready', 'Server sedang menyiapkan data.', 4005);
  const id = cleanId(m.id);
  const d = id ? db.devices[id] : null;
  if (!d || !db.users[d.user] || typeof m.token !== 'string' || !safeEqual(m.token, deviceToken(id, d.user))) {
    return refuse('bad-token', 'Sesi berakhir. Masuk lagi dengan Google.', 4001);
  }

  const prev = online.get(id);
  if (prev && prev.ws !== ws) {
    prev.replaced = true;
    try { prev.ws.close(4002, 'replaced'); } catch { /* abaikan */ }
  }
  clearTimeout(graceTimers.get(id));
  graceTimers.delete(id);

  const me = { ws, id, user: d.user, name: nameOfUser(d.user) };
  online.set(id, me);
  touchDevice(id);

  const iceServers = await getIceServers(id);
  if (online.get(id) !== me) return me; // tersambung lagi dari koneksi lain selagi menunggu
  sendWs(ws, {
    type: 'welcome',
    id,
    me: { email: me.user, name: me.name },
    bootId,
    iceServers,
    vapidPublicKey: vapid.publicKey,
    maxRoom: MAX_ROOM,
    callId: roomOf(id),
  });

  // Pesan yang tertahan selama koneksi putus.
  const queued = outbox.get(id);
  outbox.delete(id);
  if (queued) for (const msg of queued) sendWs(ws, msg);

  // Undangan yang belum dijawab (mis. dibuka dari notifikasi).
  const inv = invites.get(id);
  if (inv) {
    if (Date.now() - inv.ts < INVITE_TTL_MS && rooms.has(inv.callId)) sendWs(ws, inviteMsg(inv));
    else dropInvite(id, inv);
  }
  broadcastPeers();
  return me;
}

function onClientMessage(me, m) {
  switch (m.type) {
    case 'ping': return sendWs(me.ws, { type: 'pong' });
    case 'join': return joinRoom(me, m);
    case 'leave': {
      const callId = cleanId(m.callId);
      if (callId) leaveRoom(me.id, callId);
      return;
    }
    case 'invite': return void invite(me, m);
    case 'cancel': return cancelInvite(me, m);
    case 'signal':
    case 'media':
    case 'ringing':
    case 'reject':
    case 'busy':
    case 'bye':
      return relay(me, m);
    case 'push-sub': return setSubscription(me, m.sub);
    case 'add-friend': return addFriend(me, m);
    case 'decline-friend': return declineFriend(me, m);
    case 'remove-friend': return removeFriend(me, m);
    case 'set-name': return setName(me, m);
    case 'logout': return logout(me);
    case 'logout-all': return logoutAll(me);
    default:
  }
}

function onDisconnect(me) {
  online.delete(me.id);
  if (!me.loggedOut) ringByPushWhenGone(me.id);
  const callId = roomOf(me.id);
  if (callId && !me.loggedOut) {
    // Beri kesempatan menyambung ulang (mis. pindah Wi-Fi → data seluler) tanpa memutus panggilan.
    graceTimers.set(me.id, setTimeout(() => {
      graceTimers.delete(me.id);
      outbox.delete(me.id);
      const still = roomOf(me.id);
      if (still) leaveRoom(me.id, still);
    }, RECONNECT_GRACE_MS));
  } else if (callId) {
    leaveRoom(me.id, callId);
  }
  broadcastPeers();
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  let me = null;
  let helloPending = false;
  const helloTimer = setTimeout(() => { if (!me) ws.close(4000, 'hello-timeout'); }, 10_000);

  ws.on('message', async (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (!m || typeof m.type !== 'string') return;
    if (!me) {
      if (m.type !== 'hello' || helloPending) return;
      helloPending = true;
      me = await onHello(ws, m);
      clearTimeout(helloTimer);
      if (me && ws.readyState !== 1 && online.get(me.id) === me) onDisconnect(me); // tutup saat hello diproses
      return;
    }
    try {
      onClientMessage(me, m);
    } catch (e) {
      console.warn('[ws] pesan gagal diproses:', m.type, e.message);
    }
  });

  ws.on('close', () => {
    clearTimeout(helloTimer);
    if (me && !me.replaced && online.get(me.id) === me) onDisconnect(me);
  });
  ws.on('error', () => {});
});

const pingTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* abaikan */ }
  }
  // Bersihkan undangan basi, login yang tidak diselesaikan, dan catatan pembatasan yang kedaluwarsa.
  const now = Date.now();
  for (const [to, inv] of invites) if (now - inv.ts > INVITE_TTL_MS + 15_000) dropInvite(to, inv);
  for (const [pair, l] of logins) if (now - l.created > LOGIN_TTL_MS) logins.delete(pair);
  for (const [key, r] of rates) if (now - r.first > r.windowMs) rates.delete(key);
}, PING_INTERVAL_MS);

server.listen(PORT, HOST, () => {
  console.log(`VCall berjalan di http://localhost:${PORT}`);
  if (!AUTH_READY) console.warn('PERINGATAN: ' + NOT_CONFIGURED + ' Sampai diisi, semua login ditolak.');
  if (PUBLIC_URL) console.log(`Alamat kembali login Google (masukkan di Supabase, Redirect URLs): ${PUBLIC_URL}/auth/callback/**`);
  if (process.env.RENDER && storage.name === 'file') {
    console.warn('PERINGATAN: VCALL_DB_KEY belum diisi. Di Render gratis data hilang setiap server tidur.');
  }
  checkTurn();
});
loadState();

/** Saat menyala: pastikan TURN siap. Tanpa TURN, panggilan lewat data seluler sering berhenti di "Menghubungkan…". */
async function checkTurn() {
  if (TURN_URLS.length) {
    if (TURN_SECRET) console.log(`TURN: server sendiri (${TURN_URLS.join(', ')}), kredensial sementara dari TURN_SECRET.`);
    else if (process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) console.log(`TURN: server sendiri (${TURN_URLS.join(', ')}).`);
    else console.warn('PERINGATAN: TURN_URLS diabaikan karena tanpa TURN_SECRET, atau tanpa TURN_USERNAME dan TURN_CREDENTIAL.');
  } else if (TURN_SECRET) {
    console.warn('PERINGATAN: TURN_SECRET diisi, tetapi TURN_URLS kosong. Lihat README, bagian TURN.');
  }
  if (CF_TURN) {
    const cf = await cloudflareTurn();
    if (cf && cf.length) console.log('TURN: Cloudflare aktif.');
    else console.warn('PERINGATAN: Cloudflare TURN gagal. Periksa CF_TURN_KEY_ID (key ID) dan CF_TURN_API_TOKEN (secret).');
  }
  if (!OWN_TURN && !CF_TURN) {
    console.warn('PERINGATAN: TURN belum diatur. Panggilan lewat data seluler sering gagal tersambung. Lihat README, bagian TURN.');
  }
}

// Kredensial TURN habis setelah 48 jam. Perangkat yang lama tersambung, misalnya tablet yang VCall-nya terus terbuka,
// mendapat kredensial baru setiap 12 jam.
const iceTimer = setInterval(async () => {
  if (!OWN_TURN && !CF_TURN) return;
  for (const me of [...online.values()]) {
    const iceServers = await getIceServers(me.id);
    if (online.get(me.id) === me) sendWs(me.ws, { type: 'ice', iceServers });
  }
}, 12 * 3600 * 1000);
iceTimer.unref();

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(pingTimer);
  clearTimeout(saveTimer);
  setTimeout(() => process.exit(0), 4000).unref();
  for (const ws of wss.clients) ws.close(1001, 'server-restart');
  server.close();
  try { await saveNow(); } catch { /* sudah dicatat */ }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
