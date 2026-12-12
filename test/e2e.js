'use strict';
/**
 * Uji ujung-ke-ujung: server sungguhan + Supabase tiruan + 3 "perangkat" Chromium dengan kamera palsu.
 * Jalankan: npm test   (butuh Playwright terpasang; tidak termasuk dependensi aplikasi)
 * Screenshot disimpan di test-output/.
 */
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { chromium } = require('playwright');

const PORT = 3311;
const FAKE_PORT = 3312; // Supabase tiruan
const BARE_PORT = 3313; // server tanpa pengaturan
const BASE = `http://localhost:${PORT}`;
const SB_KEY = 'sb_publishable_uji';
const DB_KEY = 'kunci-db-uji';
const ADMIN = 'ayah@example.com';
const RAW = ['raw-a@example.com', 'raw-b@example.com', 'raw-c@example.com'];
const NAMES = {
  'ayah@example.com': 'Ayah',
  'ibu@example.com': 'Ibu',
  'kakak@example.com': 'Kakak',
  'orang.asing@example.com': 'Orang Asing',
};
const OUT = path.join(__dirname, '..', 'test-output');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const pageErrors = [];
let failed = 0;
let serverLog = '';

async function step(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push(`✓ ${name} (${Date.now() - t0} ms)`);
  } catch (e) {
    failed++;
    results.push(`✗ ${name}: ${e.message}`);
  }
  console.log(results[results.length - 1]);
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha = (v) => crypto.createHash('sha256').update(v).digest('base64url');

// ---------------------------------------------------------------------------
// Supabase tiruan: login Google (PKCE) dan fungsi vcall_load / vcall_save
// ---------------------------------------------------------------------------
const fake = { flows: new Map(), codes: new Map(), data: null, loads: 0, saves: 0, revoked: 0 };

function readBodyText(req) {
  return new Promise((r) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => r(b));
  });
}

function fakeChoose(res, flowId, email) {
  const flow = fake.flows.get(flowId);
  fake.flows.delete(flowId);
  if (!flow) {
    res.writeHead(400);
    res.end('flow?');
    return;
  }
  const code = b64u(crypto.randomBytes(12));
  fake.codes.set(code, { email, challenge: flow.challenge });
  res.writeHead(302, { location: `${flow.redirect}?code=${code}` });
  res.end();
}

const fakeServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(obj === undefined ? '' : JSON.stringify(obj));
  };
  if (url.pathname === '/auth/v1/authorize') {
    const q = url.searchParams;
    if (q.get('provider') !== 'google' || q.get('code_challenge_method') !== 's256' || !q.get('code_challenge')) return json(400, { error: 'bad' });
    const flow = b64u(crypto.randomBytes(9));
    fake.flows.set(flow, { redirect: q.get('redirect_to'), challenge: q.get('code_challenge') });
    if (q.get('test_email')) return fakeChoose(res, flow, q.get('test_email'));
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>Pilih akun</title><h1>Pilih akun</h1>' +
      Object.keys(NAMES).map((e) => `<p><a data-email="${e}" href="/auth/v1/choose?flow=${flow}&email=${encodeURIComponent(e)}">${e}</a></p>`).join(''));
    return undefined;
  }
  if (url.pathname === '/auth/v1/choose') return fakeChoose(res, url.searchParams.get('flow'), url.searchParams.get('email'));
  if (req.headers.apikey !== SB_KEY) return json(401, { message: 'no apikey' });
  let body = {};
  try { body = JSON.parse((await readBodyText(req)) || '{}'); } catch { return json(400, { message: 'json' }); }
  if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'pkce') {
    const c = fake.codes.get(body.auth_code);
    fake.codes.delete(body.auth_code);
    if (!c || sha(body.code_verifier || '') !== c.challenge) return json(400, { error: 'invalid_grant' });
    return json(200, {
      access_token: 'at-' + body.auth_code,
      user: { email: c.email, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: { full_name: NAMES[c.email] || '' } },
    });
  }
  if (url.pathname === '/auth/v1/logout') {
    if (/^Bearer at-/.test(req.headers.authorization || '')) fake.revoked++;
    return json(204);
  }
  if (url.pathname === '/rest/v1/rpc/vcall_load' || url.pathname === '/rest/v1/rpc/vcall_save') {
    if (body.p_key !== DB_KEY) return json(401, { code: '42501', message: 'denied' });
    if (url.pathname.endsWith('load')) {
      fake.loads++;
      return json(200, fake.data);
    }
    fake.saves++;
    fake.data = body.p_data;
    return json(204);
  }
  return json(404, { message: 'not found' });
});

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
let dataDir = '';

function startServer(extraEnv = {}, port = PORT) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      STUN_URLS: 'stun:127.0.0.1:3478',
      CF_TURN_KEY_ID: '',
      TURN_URLS: '',
      PUBLIC_URL: '',
      RENDER_EXTERNAL_URL: '',
      SUPABASE_URL: `http://localhost:${FAKE_PORT}`,
      SUPABASE_PUBLISHABLE_KEY: SB_KEY,
      VCALL_DB_KEY: DB_KEY,
      ADMIN_EMAIL: [ADMIN, ...RAW].join(','),
      VAPID_SECRET: 'rahasia-uji-yang-panjang',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { serverLog += d; });
  child.stderr.on('data', (d) => { serverLog += d; });
  child.exited = new Promise((r) => child.on('exit', r));
  return child;
}

async function waitHealthy(port = PORT) {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://localhost:${port}/healthz`)).ok) return; } catch { /* belum siap */ }
    await sleep(100);
  }
  throw new Error('server tidak menyala');
}

/** Server menyala dan datanya sudah dimuat dari Supabase tiruan. */
async function waitReady(loadsBefore) {
  await waitHealthy();
  for (let i = 0; i < 100 && fake.loads <= loadsBefore; i++) await sleep(50);
  assert(fake.loads > loadsBefore, 'data tidak dimuat dari Supabase');
}

const post = (p, body, headers = {}, base = BASE) => fetch(base + p, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const postAction = (body) => post('/api/call-action', body);

// ---------------------------------------------------------------------------
// Login tanpa browser (untuk uji protokol)
// ---------------------------------------------------------------------------
/** sameBrowser: cookie dari /api/login/start ikut terkirim saat kembali dari Google. */
async function rawLogin(email, device, { sameBrowser = true, autoCode = true } = {}) {
  const pair = b64u(crypto.randomBytes(16));
  const secret = b64u(crypto.randomBytes(32));
  const start = await post('/api/login/start', { pair, secretHash: sha(secret) });
  assert(start.status === 200, 'login/start ' + start.status);
  const cookie = (start.headers.get('set-cookie') || '').split(';')[0];
  const { url } = await start.json();
  const r1 = await fetch(url + '&test_email=' + encodeURIComponent(email), { redirect: 'manual' });
  const back = r1.headers.get('location');
  const r2 = await fetch(back, { redirect: 'manual', headers: sameBrowser ? { cookie } : {} });
  const result = decodeURIComponent((r2.headers.get('location') || '').split('#')[1] || '');
  const claim = async (extra) => {
    const r = await post('/api/login/claim', { pair, secret, device, ...extra });
    return { status: r.status, ...(await r.json()) };
  };
  let out = await claim();
  if (out.confirm && autoCode) out = await claim({ code: result.split(':')[1] });
  return { ...out, result, claim, back, cookie };
}

// ---------------------------------------------------------------------------
// Klien WebSocket mentah untuk menguji protokol server
// ---------------------------------------------------------------------------
function rawClient(id, token, port = PORT) {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  const inbox = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    inbox.push(m);
    for (const w of waiters.slice()) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
  });
  const closed = new Promise((r) => ws.on('close', (code) => r(code)));
  return {
    id,
    ws,
    inbox,
    closed,
    open: new Promise((r) => ws.on('open', () => { ws.send(JSON.stringify({ type: 'hello', id, token })); r(); })),
    send: (m) => ws.send(JSON.stringify(m)),
    wait(pred, ms = 4000) {
      const hit = inbox.find(pred);
      if (hit) { inbox.splice(inbox.indexOf(hit), 1); return Promise.resolve(hit); }
      return new Promise((resolve, reject) => {
        const w = { pred, resolve: (m) => { clearTimeout(timer); inbox.splice(inbox.indexOf(m), 1); resolve(m); } };
        const timer = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error('timeout menunggu pesan')); }, ms);
        waiters.push(w);
      });
    },
    close: () => ws.close(),
  };
}
const isWelcome = (m) => m.type === 'welcome';

/** Login lalu tersambung sebagai perangkat `id` milik `email`. */
async function rawUser(email, id) {
  const r = await rawLogin(email, id);
  assert(r.token, 'login gagal: ' + JSON.stringify(r));
  const c = rawClient(id, r.token);
  c.email = email;
  c.token = r.token;
  await c.open;
  await c.wait(isWelcome);
  return c;
}

async function befriend(a, b) {
  a.send({ type: 'add-friend', email: b.email });
  await a.wait((m) => m.type === 'friend-result' && m.email === b.email);
  b.send({ type: 'add-friend', email: a.email });
  const r = await b.wait((m) => m.type === 'friend-result' && m.email === a.email);
  assert(r.result === 'friends', 'belum berteman: ' + r.result);
}

const silentFor = async (client, pred, ms) => {
  await sleep(ms);
  return !client.inbox.some(pred);
};

// ---------------------------------------------------------------------------
// Perangkat browser
// ---------------------------------------------------------------------------
async function newDevice(browser, label, viewport, extra = {}) {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, permissions: ['camera', 'microphone'], ...extra });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(`[${label}] ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(`[${label}] console: ${m.text()}`); });
  page.label = label;
  await page.goto(BASE);
  await page.waitForSelector('#login:not([hidden])');
  return page;
}

/** Login Google di jendela baru pada browser yang sama (Android, tablet): langsung masuk tanpa kode. */
async function loginPopup(page, email) {
  await page.waitForSelector('#googleBtn:not([disabled])');
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('#googleBtn')]);
  await popup.click(`a[data-email="${email}"]`);
  return popup;
}

/** Login Google di browser lain (seperti aplikasi layar utama iPhone yang penyimpanannya terpisah dari Safari). */
async function loginElsewhere(browser, page, email) {
  await page.evaluate(() => { window.open = (u) => { window.__loginUrl = u; return {}; }; });
  await page.waitForSelector('#googleBtn:not([disabled])');
  await page.click('#googleBtn');
  await page.waitForSelector('#loginWait:not([hidden])');
  const url = await page.evaluate(() => window.__loginUrl);
  const ctx = await browser.newContext({ viewport: { width: 402, height: 874 }, deviceScaleFactor: 1 });
  const safari = await ctx.newPage();
  safari.on('pageerror', (e) => pageErrors.push(`[Safari] ${e.message}`));
  await safari.goto(url);
  await safari.click(`a[data-email="${email}"]`);
  return { safari, ctx };
}

const waitOnline = (page, timeout = 10000) => page.waitForFunction(() => window.__vcall.state.conn === 'online', null, { timeout });

const connectedCount = (page) => page.evaluate(() => {
  const c = window.__vcall.state.call;
  return c ? [...c.peers.values()].filter((p) => p.connected).length : -1;
});

async function waitConnected(page, n, timeout = 15000) {
  await page.waitForFunction((n) => {
    const c = window.__vcall.state.call;
    return c && [...c.peers.values()].filter((p) => p.connected).length === n;
  }, n, { timeout });
}

async function waitRemoteVideo(page, timeout = 10000) {
  await page.waitForFunction(() => {
    const c = window.__vcall.state.call;
    return c && c.peers.size > 0 && [...c.peers.values()].every((p) => p.tile.video.videoWidth > 0);
  }, null, { timeout });
}

async function waitHome(page, timeout = 8000) {
  await page.waitForSelector('#home:not([hidden])', { timeout });
}

const toastText = (page) => page.evaluate(() => document.querySelector('#toast').textContent);

const tileOf = (page, name) => page.evaluate((name) => {
  const p = [...window.__vcall.state.call.peers.values()].find((x) => x.name === name);
  return p && { video: p.video, audio: p.audio, paused: p.paused, phHidden: p.tile.ph.hidden, note: p.tile.note.hidden ? '' : p.tile.note.textContent, muted: p.tile.label.classList.contains('muted') };
}, name);

async function rtcSummary(page) {
  return page.evaluate(async () => {
    const c = window.__vcall.state.call;
    const out = [];
    for (const p of c.peers.values()) {
      const r = await p.pc.getStats();
      const all = [...r.values()];
      const o = all.find((s) => s.type === 'outbound-rtp' && s.kind === 'video');
      const codec = o && all.find((s) => s.id === o.codecId);
      const sender = p.videoTx.sender.getParameters();
      out.push({
        peer: p.name,
        codec: codec ? codec.mimeType : null,
        size: o ? `${o.frameWidth}x${o.frameHeight}` : null,
        maxBitrate: sender.encodings && sender.encodings[0] && sender.encodings[0].maxBitrate,
        maxFramerate: sender.encodings && sender.encodings[0] && sender.encodings[0].maxFramerate,
        dtx: /usedtx=1/.test(p.pc.remoteDescription.sdp),
      });
    }
    return out;
  });
}

/** Tombol panggilan tersembunyi otomatis setelah 5 detik: ketuk layar untuk memunculkannya. */
async function showControls(page) {
  const idle = await page.evaluate(() => document.querySelector('#call').classList.contains('idle'));
  if (idle) {
    const vp = page.viewportSize();
    await page.mouse.click(vp.width / 2, vp.height / 2);
  }
}

/** Simulasi aplikasi masuk ke latar belakang atau kembali. */
async function setHidden(page, hidden) {
  await page.evaluate((hidden) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

async function shot(page, file) {
  await page.screenshot({ path: path.join(OUT, file) });
}

// ---------------------------------------------------------------------------
(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcall-test-'));
  await new Promise((r) => fakeServer.listen(FAKE_PORT, r));
  let server = startServer();
  await waitReady(0);

  const browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });

  try {
    // ----- HTTP -----
    await step('HTTP: halaman, header keamanan, gzip, ETag, path traversal, permintaan dari situs lain ditolak', async () => {
      const r = await fetch(BASE + '/', { headers: { 'accept-encoding': 'gzip' } });
      assert(r.ok, 'index tidak 200');
      assert(r.headers.get('content-security-policy').includes("script-src 'self'"), 'CSP hilang');
      assert(r.headers.get('x-vcall') === '1', 'penanda X-VCall hilang');
      const js = await fetch(BASE + '/app.js', { headers: { 'accept-encoding': 'gzip' } });
      assert(js.headers.get('content-encoding') === 'gzip', 'app.js tidak di-gzip');
      const etag = js.headers.get('etag');
      const again = await fetch(BASE + '/app.js', { headers: { 'if-none-match': etag } });
      assert(again.status === 304, 'ETag tidak menghasilkan 304');
      const trav = await fetch(BASE + '/..%2fserver.js');
      assert(trav.status === 403 || trav.status === 404, 'path traversal lolos: ' + trav.status);
      assert((await postAction('{rusak')).status === 400, 'JSON rusak tidak ditolak');
      assert((await postAction({ callId: 'tidakadaxx01', token: 'x', action: 'decline' })).status === 404, 'token asal diterima');
      const evil = await post('/api/login/start', { pair: 'a'.repeat(22), secretHash: 'b'.repeat(43) }, { origin: 'https://situs-jahat.example' });
      assert(evil.status === 403, 'permintaan dari situs lain diterima: ' + evil.status);
      assert(fake.loads === 1, 'data seharusnya dimuat tepat sekali, dimuat ' + fake.loads + ' kali');
    });

    await step('Server tanpa pengaturan Supabase menolak semua login', async () => {
      const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcall-bare-'));
      const bare = startServer({ SUPABASE_URL: '', SUPABASE_PUBLISHABLE_KEY: '', VCALL_DB_KEY: '', ADMIN_EMAIL: '', DATA_DIR: bareDir }, BARE_PORT);
      try {
        await waitHealthy(BARE_PORT);
        assert((await fetch(`http://localhost:${BARE_PORT}/`)).ok, 'halaman tidak tampil');
        const r = await post('/api/login/start', { pair: 'a'.repeat(22), secretHash: 'b'.repeat(43) }, {}, `http://localhost:${BARE_PORT}`);
        const d = await r.json();
        assert(r.status === 503 && /SUPABASE_URL/.test(d.error), 'login tidak ditolak: ' + r.status);
        const c = rawClient('bareclient01', 'x'.repeat(43), BARE_PORT);
        await c.open;
        const err = await c.wait((m) => m.type === 'error');
        assert(err.code === 'not-configured', 'kode error ' + err.code);
        assert((await c.closed) === 4004, 'tidak ditutup 4004');
      } finally {
        bare.kill('SIGTERM');
        await bare.exited;
        fs.rmSync(bareDir, { recursive: true, force: true });
      }
    });

    // ----- Masuk dengan Google -----
    const iphone = await newDevice(browser, 'iPhone 17', { width: 402, height: 874 }, {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
      isMobile: true, hasTouch: true,
    });
    const iqoo = await newDevice(browser, 'iQOO 12', { width: 412, height: 915 }, { isMobile: true, hasTouch: true });
    const pad = await newDevice(browser, 'Xiaomi Pad', { width: 1280, height: 800 }, { hasTouch: true });

    await step('Masuk dari iPhone (layar utama): halaman Google di Safari, lalu kode 4 angka', async () => {
      await iphone.waitForSelector('#googleBtn:not([disabled])');
      await shot(iphone, '01-iphone-masuk.png');
      const revokedBefore = fake.revoked;
      const { safari, ctx } = await loginElsewhere(browser, iphone, ADMIN);
      await safari.waitForSelector('#code:not([hidden])');
      const code = (await safari.textContent('#code')).trim();
      assert(/^\d{4}$/.test(code), 'kode tidak tampil: ' + code);
      assert(!(await safari.evaluate(() => location.hash)), 'kode masih ada di alamat halaman');
      await shot(safari, '02-safari-kode.png');
      await iphone.waitForSelector('#codeForm:not([hidden])', { timeout: 8000 });
      await shot(iphone, '03-iphone-ketik-kode.png');
      const wrong = code === '0000' ? '1111' : '0000';
      await iphone.fill('#codeInput', wrong);
      await iphone.waitForFunction(() => /Kode salah/.test(document.querySelector('#loginError').textContent), null, { timeout: 5000 });
      await iphone.fill('#codeInput', code);
      await waitHome(iphone);
      await waitOnline(iphone);
      assert(await iphone.evaluate(() => window.__vcall.state.email) === ADMIN, 'email salah');
      assert((await iphone.textContent('#meName')) === ADMIN, 'email tidak tampil di beranda');
      await iphone.waitForSelector('#emptyPeers:not([hidden])');
      assert(fake.revoked > revokedBefore, 'sesi Supabase tidak dicabut');
      await ctx.close();
    });

    await step('Akun Google yang belum diundang ditolak', async () => {
      const stranger = await newDevice(browser, 'Orang asing', { width: 412, height: 915 }, { isMobile: true, hasTouch: true });
      const popup = await loginPopup(stranger, 'orang.asing@example.com');
      await popup.waitForSelector('text=Belum diundang');
      await stranger.waitForFunction(() => /belum diundang/.test(document.querySelector('#loginError').textContent), null, { timeout: 8000 });
      assert(await stranger.evaluate(() => !document.querySelector('#loginStart').hidden), 'tombol masuk tidak kembali');
      assert(!(await stranger.evaluate(() => window.__vcall.state.token)), 'orang asing mendapat token');
      await shot(stranger, '04-ditolak.png');
      await stranger.context().close();
    });

    await step('Tambah teman lewat email: email yang belum pernah masuk jadi undangan', async () => {
      await iphone.click('#emptyAddBtn');
      await iphone.waitForSelector('#friendSheet:not([hidden])');
      await iphone.fill('#friendEmail', 'Ibu@Example.com ');
      await iphone.click('#friendSubmit');
      await iphone.waitForSelector('#friendDone:not([hidden])');
      const text = await iphone.textContent('#friendDoneText');
      assert(/ibu@example\.com sekarang bisa masuk/.test(text), 'teks hasil: ' + text);
      assert(await iphone.evaluate(() => !document.querySelector('#friendShare').hidden), 'tombol kirim alamat tidak tampil');
      await shot(iphone, '05-iphone-tambah-teman.png');
      await iphone.click('#friendMore');
      await iphone.fill('#friendEmail', 'kakak@example.com');
      await iphone.click('#friendSubmit');
      await iphone.waitForFunction(() => /kakak@example\.com sekarang bisa masuk/.test(document.querySelector('#friendDoneText').textContent));
      await iphone.click('#friendSheet .icon-btn[data-close]');
      await iphone.waitForFunction(() => document.querySelectorAll('#outgoingList li').length === 2, null, { timeout: 5000 });
      assert(/Belum bergabung/.test(await iphone.textContent('#outgoingList')), 'status undangan salah');
      await shot(iphone, '06-iphone-menunggu.png');
    });

    await step('Ibu masuk di iQOO (jendela Google biasa, tanpa kode): otomatis berteman dengan Ayah', async () => {
      await loginPopup(iqoo, 'ibu@example.com');
      await waitHome(iqoo);
      await waitOnline(iqoo);
      await iqoo.waitForFunction(() => document.querySelector('#peerList').textContent.includes('Ayah'), null, { timeout: 5000 });
      await iphone.waitForFunction(() => document.querySelector('#peerList').textContent.includes('Ibu')
        && document.querySelectorAll('#outgoingList li').length === 1, null, { timeout: 5000 });
    });

    await step('Kakak masuk di Pad, lalu meminta berteman dengan Ibu dan Ibu menerima', async () => {
      await loginPopup(pad, 'kakak@example.com');
      await waitHome(pad);
      await waitOnline(pad);
      await pad.click('#addFriendBtn');
      await pad.fill('#friendEmail', 'ibu@example.com');
      await pad.click('#friendSubmit');
      await pad.waitForFunction(() => /Permintaan terkirim/.test(document.querySelector('#friendDoneText').textContent), null, { timeout: 5000 });
      await pad.click('#friendSheet .icon-btn[data-close]');
      await iqoo.waitForSelector('#requestBox:not([hidden])', { timeout: 5000 });
      await shot(iqoo, '07-iqoo-permintaan.png');
      await iqoo.click('#requestList button:has-text("Terima")');
      await iqoo.waitForFunction(() => /sekarang berteman/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 });
      await iqoo.waitForSelector('#requestBox', { state: 'hidden', timeout: 3000 });
    });

    await step('Teman: tiap orang melihat 2 teman yang online', async () => {
      for (const p of [iphone, iqoo, pad]) {
        await p.waitForFunction(() => document.querySelectorAll('#peerList li.contact').length === 2, null, { timeout: 5000 });
      }
      await iphone.waitForFunction(() => [...document.querySelectorAll('#peerList .status')].every((s) => s.textContent === 'Online'), null, { timeout: 5000 });
      assert(await iphone.evaluate(() => document.querySelector('#outgoingBox').hidden), 'daftar menunggu masih tampil');
      await shot(iphone, '08-iphone-beranda.png');
      await iphone.click('#settingsBtn');
      await iphone.waitForSelector('#settingsSheet:not([hidden])');
      assert((await iphone.inputValue('#nameField')) === 'Ayah', 'nama di pengaturan salah');
      await shot(iphone, '09-iphone-pengaturan.png');
      await iphone.click('#settingsSheet .icon-btn[data-close]');
      await iphone.waitForSelector('#settingsSheet', { state: 'hidden' });
      await iphone.click('#peerList li.contact:has-text("Ibu") button.info');
      await iphone.waitForSelector('#contactSheet:not([hidden])');
      assert((await iphone.textContent('#contactEmail')) === 'ibu@example.com', 'email di info teman salah');
      await shot(iphone, '10-iphone-info-teman.png');
      await iphone.click('#contactSheet .icon-btn[data-close]');
      await iphone.waitForSelector('#contactSheet', { state: 'hidden' });
    });

    let ibuTablet = null;
    await step('Video call Ayah ke Ibu: berdering di semua perangkat Ibu, diangkat di iQOO, perangkat lain berhenti', async () => {
      ibuTablet = await rawUser('ibu@example.com', 'ibuTablet001');
      await iphone.click('#peerList li.contact:has-text("Ibu") button[aria-label^="Panggilan video"]');
      await iqoo.waitForSelector('#incoming:not([hidden])', { timeout: 5000 });
      const inv = await ibuTablet.wait((m) => m.type === 'invite');
      assert(inv.user === ADMIN && inv.fromName === 'Ayah', 'undangan di perangkat kedua salah: ' + JSON.stringify(inv));
      await iphone.waitForFunction(() => document.querySelector('#callStatus').textContent === 'Berdering…', null, { timeout: 5000 });
      assert(await iphone.evaluate(() => document.querySelector('#call').classList.contains('waiting')), 'kamera sendiri tidak tampil penuh saat memanggil');
      await iphone.waitForFunction(() => document.querySelector('#localVideo').videoWidth > 0, null, { timeout: 5000 });
      await shot(iphone, '11-iphone-memanggil.png');
      await shot(iqoo, '12-iqoo-panggilan-masuk.png');
      await iqoo.click('#acceptBtn');
      const cancel = await ibuTablet.wait((m) => m.type === 'cancel' && m.callId === inv.callId);
      assert(cancel.reason === 'elsewhere', 'perangkat kedua tidak diberi tahu bahwa sudah dijawab: ' + JSON.stringify(cancel));
      await waitConnected(iphone, 1);
      await waitConnected(iqoo, 1);
      await waitRemoteVideo(iphone);
      await waitRemoteVideo(iqoo);
      await sleep(2500);
      const s = await rtcSummary(iphone);
      console.log('   iPhone ke iQOO:', JSON.stringify(s));
      assert(s[0].maxBitrate === 700000, 'batas bitrate 1:1 seharusnya 700 kbps, dapat ' + s[0].maxBitrate);
      assert(s[0].maxFramerate === 24, 'batas fps seharusnya 24');
      assert(s[0].dtx, 'DTX tidak aktif di SDP');
      assert(/^\d+:\d\d$/.test(await iphone.evaluate(() => document.querySelector('#callStatus').textContent)), 'durasi tidak tampil');
      await shot(iphone, '13-iphone-dalam-panggilan.png');
      await shot(iqoo, '14-iqoo-dalam-panggilan.png');
      ibuTablet.send({ type: 'logout' });
      assert((await ibuTablet.closed) === 4006, 'keluar tidak ditutup 4006');
    });

    await step('Gestur kembali di tengah panggilan tidak menutup panggilan', async () => {
      await iqoo.evaluate(() => history.back());
      await iqoo.waitForFunction(() => /tombol merah/.test(document.querySelector('#toast').textContent), null, { timeout: 3000 });
      assert(await iqoo.evaluate(() => !!window.__vcall.state.call && !document.querySelector('#call').hidden), 'panggilan tertutup');
      assert((await connectedCount(iqoo)) === 1, 'iQOO kehilangan peer');
    });

    await step('Koneksi ke server putus sesaat di tengah panggilan: panggilan tetap jalan', async () => {
      await iqoo.evaluate(() => window.__vcall.state.ws.close());
      await iqoo.waitForFunction(() => window.__vcall.state.conn !== 'online', null, { timeout: 4000 });
      await waitOnline(iqoo);
      await sleep(1500);
      assert((await connectedCount(iphone)) === 1, 'iPhone kehilangan peer');
      assert((await connectedCount(iqoo)) === 1, 'iQOO kehilangan peer');
      const t = await toastText(iphone);
      assert(!/keluar/.test(t), 'iPhone melihat peer keluar: ' + t);
    });

    await step('iQOO ke latar belakang: kamera mati, iPhone melihat "Video dijeda", lalu video kembali', async () => {
      await setHidden(iqoo, true);
      await iphone.waitForFunction(() => {
        const p = [...window.__vcall.state.call.peers.values()][0];
        return p.paused && !p.tile.ph.hidden && p.tile.note.textContent === 'Video dijeda';
      }, null, { timeout: 5000 });
      assert((await iqoo.evaluate(() => window.__vcall.state.local.getVideoTracks().length)) === 0, 'kamera iQOO masih menyala di latar belakang');
      await shot(iphone, '15-iphone-video-dijeda.png');
      await setHidden(iqoo, false);
      await iphone.waitForFunction(() => {
        const p = [...window.__vcall.state.call.peers.values()][0];
        return !p.paused && p.video && p.tile.ph.hidden;
      }, null, { timeout: 8000 });
    });

    await step('Server restart di tengah panggilan: data dari Supabase, video tetap jalan, ruang panggilan dipulihkan', async () => {
      const before = await iphone.evaluate(() => ({ id: window.__vcall.state.call.id, boot: window.__vcall.state.bootId }));
      const loads = fake.loads;
      server.kill('SIGTERM');
      await server.exited;
      await iphone.waitForFunction(() => window.__vcall.state.conn !== 'online', null, { timeout: 4000 });
      server = startServer();
      await waitReady(loads);
      for (const p of [iphone, iqoo]) {
        await p.waitForFunction(() => {
          const s = window.__vcall.state;
          return s.conn === 'online' && s.call && s.call.joinBoot === s.bootId;
        }, null, { timeout: 15000 });
      }
      const after = await iphone.evaluate(() => ({ id: window.__vcall.state.call.id, boot: window.__vcall.state.bootId }));
      assert(after.id === before.id, 'panggilan berganti');
      assert(after.boot !== before.boot, 'server tidak benar-benar restart');
      assert((await connectedCount(iphone)) === 1 && (await connectedCount(iqoo)) === 1, 'koneksi video putus');
      await waitOnline(pad);
      await pad.waitForFunction(() => {
        const ps = window.__vcall.state.peers;
        return ps.length === 2 && ps.find((p) => p.name === 'Ayah').inCall && ps.find((p) => p.name === 'Ibu').inCall;
      }, null, { timeout: 8000 });
    });

    await step('Tambah Kakak (Pad): panggilan grup 3 orang (mesh)', async () => {
      await showControls(iphone);
      await iphone.click('#addBtn');
      await iphone.waitForSelector('#addSheet:not([hidden])');
      await iphone.click('#addList li:has-text("Kakak") button');
      await pad.waitForSelector('#incoming:not([hidden])', { timeout: 5000 });
      await shot(pad, '16-pad-panggilan-masuk.png');
      await pad.click('#acceptBtn');
      await waitConnected(pad, 2);
      await waitConnected(iphone, 2);
      await waitConnected(iqoo, 2);
      await waitRemoteVideo(pad);
      await sleep(2500);
      const s = await rtcSummary(pad);
      console.log('   Pad (grup):', JSON.stringify(s));
      assert(s.every((x) => x.maxBitrate === 490000), 'bitrate grup seharusnya 490 kbps per koneksi');
      assert(s.every((x) => x.maxFramerate === 20), 'fps grup seharusnya 20');
      await shot(pad, '17-pad-grup.png');
      await shot(iqoo, '18-iqoo-grup.png');
    });

    await step('Kamera dan mic Ibu dimatikan: yang lain melihat statusnya', async () => {
      await showControls(iqoo);
      await iqoo.click('#camBtn');
      await iqoo.click('#micBtn');
      await pad.waitForFunction(() => {
        const p = [...window.__vcall.state.call.peers.values()].find((x) => x.name === 'Ibu');
        return p && p.video === false && p.audio === false && !p.tile.ph.hidden;
      }, null, { timeout: 5000 });
      const t = await tileOf(pad, 'Ibu');
      assert(t.note === 'Kamera mati' && t.muted, 'status kamera/mic di kotak salah: ' + JSON.stringify(t));
      assert((await iqoo.evaluate(() => window.__vcall.state.local.getVideoTracks().length)) === 0, 'kamera iQOO masih menyala');
      assert(await iqoo.evaluate(() => document.querySelector('#micBtn').getAttribute('aria-label') === 'Nyalakan mikrofon'), 'label tombol mic tidak berubah');
      await shot(pad, '19-pad-kamera-ibu-mati.png');
      await iqoo.click('#camBtn');
      await iqoo.click('#micBtn');
      await pad.waitForFunction(() => {
        const p = [...window.__vcall.state.call.peers.values()].find((x) => x.name === 'Ibu');
        return p && p.video === true && p.audio === true && p.tile.ph.hidden;
      }, null, { timeout: 8000 });
    });

    await step('Ganti kualitas lewat menu panggilan ke Hemat', async () => {
      await showControls(iphone);
      await iphone.click('#moreBtn');
      await iphone.waitForSelector('#moreSheet:not([hidden])');
      await iphone.click('#callQualityList label:has-text("Hemat")');
      await iphone.click('#moreSheet .icon-btn[data-close]');
      await sleep(800);
      const s = await rtcSummary(iphone);
      assert(s.every((x) => x.maxBitrate === Math.round(350 * 0.7) * 1000), 'bitrate Hemat grup salah: ' + JSON.stringify(s));
      assert(s.every((x) => x.maxFramerate === 15), 'fps Hemat salah');
    });

    await step('Pad menutup panggilan: iPhone dan iQOO lanjut berdua', async () => {
      await showControls(pad);
      await pad.click('#endBtn');
      await waitHome(pad);
      await waitConnected(iphone, 1);
      await waitConnected(iqoo, 1);
    });

    await step('iPhone menutup: panggilan di iQOO ikut selesai, kamera dilepas', async () => {
      await showControls(iphone);
      await iphone.click('#endBtn');
      await waitHome(iphone);
      await waitHome(iqoo);
      const live = await iqoo.evaluate(() => window.__vcall.state.local);
      assert(live === null, 'stream lokal iQOO belum dilepas');
    });

    await step('Panggilan suara ditolak: pemanggil diberi tahu', async () => {
      await iqoo.click('#peerList li.contact:has-text("Kakak") button[aria-label^="Panggilan suara"]');
      await pad.waitForSelector('#incoming:not([hidden])', { timeout: 5000 });
      assert(await pad.evaluate(() => document.querySelector('#inVideoToggle').hidden), 'pilihan video seharusnya tersembunyi untuk panggilan suara');
      assert(await pad.evaluate(() => document.querySelector('#inKind').textContent === 'Panggilan suara masuk'), 'jenis panggilan salah');
      await pad.click('#declineBtn');
      await waitHome(iqoo);
      const t = await toastText(iqoo);
      assert(t === 'Kakak menolak panggilan', 'toast: ' + t);
    });

    await step('Video call dijawab dengan "Matikan video saya": kamera penerima tidak menyala', async () => {
      await pad.click('#peerList li.contact:has-text("Ayah") button[aria-label^="Panggilan video"]');
      await iphone.waitForSelector('#incoming:not([hidden])', { timeout: 5000 });
      await iphone.click('#inVideoToggle');
      assert(await iphone.evaluate(() => document.querySelector('#inVideoText').textContent === 'Nyalakan video saya'), 'teks tombol video tidak berubah');
      assert(await iphone.evaluate(() => document.querySelector('#acceptIcon').getAttribute('href') === '#i-phone'), 'ikon Jawab tidak berubah');
      await shot(iphone, '20-iphone-masuk-tanpa-video.png');
      await iphone.click('#acceptBtn');
      await waitConnected(pad, 1);
      await waitConnected(iphone, 1);
      assert((await iphone.evaluate(() => window.__vcall.state.local.getVideoTracks().length)) === 0, 'kamera iPhone menyala');
      await waitRemoteVideo(iphone);
      await pad.waitForFunction(() => {
        const p = [...window.__vcall.state.call.peers.values()][0];
        return p && p.video === false && !p.tile.ph.hidden && p.tile.note.textContent === 'Kamera mati';
      }, null, { timeout: 5000 });
      await shot(pad, '21-pad-lawan-tanpa-video.png');
      await showControls(pad);
      await pad.click('#endBtn');
      await waitHome(iphone);
    });

    await step('Orang yang sedang menelepon tampil sibuk di daftar teman', async () => {
      await iphone.click('#peerList li.contact:has-text("Ibu") button[aria-label^="Panggilan suara"]');
      await iqoo.waitForSelector('#incoming:not([hidden])', { timeout: 5000 });
      await iqoo.click('#acceptBtn');
      await waitConnected(iphone, 1);
      await pad.waitForFunction(() => window.__vcall.state.peers.find((p) => p.name === 'Ibu').inCall, null, { timeout: 5000 });
      const row = await pad.evaluate(() => {
        const li = [...document.querySelectorAll('#peerList li.contact')].find((x) => x.textContent.includes('Ibu'));
        return { disabled: [...li.querySelectorAll('button.call-btn')].every((b) => b.disabled), status: li.querySelector('.status').textContent };
      });
      assert(row.disabled && row.status === 'Sedang di panggilan', 'baris Ibu tidak tampil sibuk: ' + JSON.stringify(row));
      await shot(pad, '22-pad-beranda.png');
      await shot(iphone, '23-iphone-panggilan-suara.png');
      await showControls(iphone);
      await iphone.click('#endBtn');
      await waitHome(iqoo);
    });

    await step('Ganti nama di pengaturan: teman melihat nama baru', async () => {
      await iqoo.click('#settingsBtn');
      await iqoo.fill('#nameField', 'Bunda');
      await iqoo.press('#nameField', 'Enter');
      await iphone.waitForFunction(() => document.querySelector('#peerList').textContent.includes('Bunda'), null, { timeout: 5000 });
      await iqoo.fill('#nameField', 'Ibu');
      await iqoo.press('#nameField', 'Enter');
      await iphone.waitForFunction(() => document.querySelector('#peerList').textContent.includes('Ibu'), null, { timeout: 5000 });
      await iqoo.click('#settingsSheet .icon-btn[data-close]');
    });

    // ----- login dan protokol server (tanpa browser) -----
    await step('Login: kode salah 5 kali membatalkan login; tautan login tidak bisa dipakai dua kali', async () => {
      const r = await rawLogin(RAW[0], 'rawdevcode01', { sameBrowser: false, autoCode: false });
      assert(r.confirm && /^kode:\d{4}$/.test(r.result), 'seharusnya minta kode: ' + JSON.stringify(r));
      const right = r.result.slice(5);
      const wrong = right === '0000' ? '1111' : '0000';
      for (let i = 1; i <= 4; i++) {
        const x = await r.claim({ code: wrong });
        assert(x.confirm && x.wrong && x.left === 5 - i, 'percobaan ke-' + i + ': ' + JSON.stringify(x));
      }
      const last = await r.claim({ code: wrong });
      assert(last.error && !last.token, 'percobaan ke-5 tidak membatalkan login');
      assert((await r.claim({ code: right })).status === 410, 'login yang dibatalkan masih bisa dipakai');
      const again = await fetch(r.back, { redirect: 'manual' });
      assert(/#(used|expired)$/.test(again.headers.get('location')), 'tautan login dipakai ulang: ' + again.headers.get('location'));
    });

    await step('Protokol: token salah ditolak', async () => {
      const x = rawClient('rawbadtoken1', 'x'.repeat(43));
      await x.open;
      const err = await x.wait((m) => m.type === 'error');
      assert(err.code === 'bad-token', 'kode error ' + err.code);
      assert((await x.closed) === 4001, 'tidak ditutup 4001');
    });

    const [ra, rb, rc] = [await rawUser(RAW[0], 'rawdevA00001'), await rawUser(RAW[1], 'rawdevB00001'), await rawUser(RAW[2], 'rawdevC00001')];

    await step('Protokol: hanya teman yang bisa menelepon', async () => {
      ra.send({ type: 'join', callId: 'rawfriend001', create: true });
      await ra.wait((m) => m.type === 'room');
      ra.send({ type: 'invite', to: RAW[1], callId: 'rawfriend001', video: true });
      assert(await silentFor(rb, (m) => m.type === 'invite', 700), 'bukan teman tapi undangan terkirim');
      await befriend(ra, rb);
      ra.send({ type: 'invite', to: RAW[1], callId: 'rawfriend001', video: true });
      await rb.wait((m) => m.type === 'invite' && m.callId === 'rawfriend001');
      ra.send({ type: 'cancel', to: RAW[1], callId: 'rawfriend001' });
      await rb.wait((m) => m.type === 'cancel');
      ra.send({ type: 'leave', callId: 'rawfriend001' });
    });

    await step('Protokol: undangan dikirim ulang setelah menyambung ulang, lalu dibatalkan', async () => {
      ra.send({ type: 'join', callId: 'rawcall00001', create: true });
      await ra.wait((m) => m.type === 'room' && m.callId === 'rawcall00001');
      ra.send({ type: 'invite', to: RAW[1], callId: 'rawcall00001', video: true });
      const st = await ra.wait((m) => m.type === 'invite-status' && m.callId === 'rawcall00001');
      assert(st.status === 'delivered', 'status ' + st.status);
      await rb.wait((m) => m.type === 'invite' && m.callId === 'rawcall00001');
      rb.close(); // tidak sempat menjawab (mis. HP terkunci)
      await rb.closed;
      const rb2 = rawClient(rb.id, rb.token);
      await rb2.open;
      await rb2.wait((m) => m.type === 'invite' && m.callId === 'rawcall00001');
      ra.send({ type: 'cancel', to: RAW[1], callId: 'rawcall00001' });
      await rb2.wait((m) => m.type === 'cancel' && m.callId === 'rawcall00001');
      ra.send({ type: 'leave', callId: 'rawcall00001' });
      rb2.close();
      await rb2.closed;
    });

    await step('Protokol: orang yang sibuk, dan orang tanpa notifikasi yang sedang offline', async () => {
      const rb3 = rawClient(rb.id, rb.token);
      await rb3.open;
      await rb3.wait(isWelcome);
      await befriend(ra, rc);
      rb3.send({ type: 'join', callId: 'rawroomB0001', create: true });
      await rb3.wait((m) => m.type === 'room');
      ra.send({ type: 'join', callId: 'rawroomA0001', create: true });
      await ra.wait((m) => m.type === 'room' && m.callId === 'rawroomA0001');
      ra.send({ type: 'invite', to: RAW[1], callId: 'rawroomA0001', video: true });
      const busy = await ra.wait((m) => m.type === 'busy');
      assert(busy.user === RAW[1], 'sibuk dari orang yang salah: ' + JSON.stringify(busy));
      rc.close();
      await rc.closed;
      ra.send({ type: 'invite', to: RAW[2], callId: 'rawroomA0001', video: true });
      const st = await ra.wait((m) => m.type === 'invite-status' && m.to === RAW[2]);
      assert(st.status === 'unreachable', 'status ' + st.status);
      ra.send({ type: 'leave', callId: 'rawroomA0001' });
      rb3.send({ type: 'leave', callId: 'rawroomB0001' });
      rb3.close();
      await rb3.closed;
    });

    await step('Protokol: undangan ganda tidak dibuat ulang; tombol Tolak di notifikasi menolak panggilan', async () => {
      const rb4 = rawClient(rb.id, rb.token);
      await rb4.open;
      await rb4.wait(isWelcome);
      ra.send({ type: 'join', callId: 'rawnotif0001', create: true });
      await ra.wait((m) => m.type === 'room' && m.callId === 'rawnotif0001');
      ra.send({ type: 'invite', to: RAW[1], callId: 'rawnotif0001', video: true });
      const i1 = await rb4.wait((m) => m.type === 'invite');
      ra.send({ type: 'invite', to: RAW[1], callId: 'rawnotif0001', video: true });
      const i2 = await rb4.wait((m) => m.type === 'invite');
      assert(i1.token && i1.token === i2.token, 'undangan dibuat ulang');
      assert((await postAction({ callId: 'rawnotif0001', token: 'salah', action: 'decline' })).status === 404, 'token salah diterima');
      assert((await postAction({ callId: 'rawnotif0001', token: i1.token, device: 'perangkatLain1', action: 'decline' })).status === 404, 'token untuk perangkat lain diterima');
      assert((await postAction({ callId: 'rawnotif0001', token: i1.token, device: rb.id, action: 'decline' })).status === 200, 'token benar ditolak');
      const rej = await ra.wait((m) => m.type === 'reject');
      assert(rej.user === RAW[1], 'penolakan dari orang yang salah');
      ra.send({ type: 'leave', callId: 'rawnotif0001' });
      rb4.close();
      await rb4.closed;
    });

    await step('Protokol: ping dibalas; join "restore" mencatat ulang tanpa memberi tahu anggota lain; bye diteruskan', async () => {
      const rb5 = rawClient(rb.id, rb.token);
      await rb5.open;
      const wb = await rb5.wait(isWelcome);
      assert(typeof wb.bootId === 'string' && wb.bootId.length > 0, 'welcome tanpa bootId');
      assert(wb.me && wb.me.email === RAW[1], 'welcome tanpa identitas');
      ra.send({ type: 'ping' });
      await ra.wait((m) => m.type === 'pong');
      ra.send({ type: 'join', callId: 'rawrest00001', restore: true });
      const r1 = await ra.wait((m) => m.type === 'room' && m.callId === 'rawrest00001');
      assert(r1.restored && r1.members.length === 0, 'room restore A salah: ' + JSON.stringify(r1));
      rb5.send({ type: 'join', callId: 'rawrest00001', restore: true });
      const r2 = await rb5.wait((m) => m.type === 'room');
      assert(r2.restored && r2.members.some((x) => x.id === ra.id && x.user === RAW[0]), 'room restore B salah: ' + JSON.stringify(r2));
      await sleep(300);
      assert(!ra.inbox.some((m) => m.type === 'peer-joined'), 'anggota lama diberi tahu: koneksinya akan diulang');
      rb5.send({ type: 'bye', to: ra.id, callId: 'rawrest00001' });
      const bye = await ra.wait((m) => m.type === 'bye');
      assert(bye.from === rb.id, 'bye dari perangkat salah');
      ra.send({ type: 'leave', callId: 'rawrest00001' });
      rb5.send({ type: 'leave', callId: 'rawrest00001' });
      rb5.close();
      await rb5.closed;
    });

    await step('Protokol: permintaan pertemanan ditolak, teman dihapus', async () => {
      const rc2 = rawClient(rc.id, rc.token);
      await rc2.open;
      await rc2.wait(isWelcome);
      const rb6 = rawClient(rb.id, rb.token);
      await rb6.open;
      await rb6.wait(isWelcome);
      rc2.send({ type: 'add-friend', email: RAW[1] });
      const res = await rc2.wait((m) => m.type === 'friend-result');
      assert(res.result === 'requested', 'hasil ' + res.result);
      await rb6.wait((m) => m.type === 'peers' && m.incoming.some((x) => x.email === RAW[2]));
      rb6.send({ type: 'decline-friend', email: RAW[2] });
      await rb6.wait((m) => m.type === 'peers' && !m.incoming.some((x) => x.email === RAW[2]));
      rb6.send({ type: 'remove-friend', email: RAW[0] });
      await ra.wait((m) => m.type === 'peers' && !m.list.some((x) => x.id === RAW[1]));
      rc2.close();
      rb6.close();
    });

    await step('Data: tidak ada token di database, dan tidak menulis bila tidak ada perubahan', async () => {
      await sleep(2500); // tunggu penulisan tertunda
      const saves = fake.saves;
      await sleep(3000);
      assert(fake.saves === saves, 'menulis ke database tanpa perubahan');
      const json = JSON.stringify(fake.data);
      assert(json.includes('ibu@example.com') && json.includes('"adds"'), 'data teman tidak tersimpan');
      assert(!/token|secret|verifier/i.test(json), 'data rahasia ikut tersimpan');
      console.log(`   Supabase: ${fake.loads} kali baca, ${fake.saves} kali tulis, ${json.length} byte`);
    });

    await step('Keluar dari perangkat: token tidak berlaku lagi', async () => {
      ra.send({ type: 'logout' });
      assert((await ra.closed) === 4006, 'tidak ditutup 4006');
      const again = rawClient(ra.id, ra.token);
      await again.open;
      const err = await again.wait((m) => m.type === 'error');
      assert(err.code === 'bad-token', 'token lama masih berlaku');
    });

    await step('Keluar dari semua perangkat (HP hilang): token di perangkat lain ikut tidak berlaku', async () => {
      const lost = await rawUser(RAW[2], 'rawlostphone');
      const other = await rawUser(RAW[2], 'rawnewphone1');
      other.send({ type: 'logout-all' });
      assert((await other.closed) === 4006, 'perangkat ini tidak ditutup 4006');
      const kicked = await lost.wait((m) => m.type === 'error');
      assert(kicked.code === 'bad-token', 'HP yang hilang tidak dikeluarkan');
      assert((await lost.closed) === 4001, 'HP yang hilang tidak ditutup 4001');
      for (const old of [lost, other]) {
        const again = rawClient(old.id, old.token);
        await again.open;
        const err = await again.wait((m) => m.type === 'error');
        assert(err.code === 'bad-token', 'token lama masih berlaku');
      }
      const back = await rawUser(RAW[2], 'rawlostphone');
      assert(back.token !== lost.token, 'token baru sama dengan token lama');
      back.close();
    });

    await step('Service worker: halaman "server sedang bangun" dari hosting tidak menggantikan aplikasi', async () => {
      await pad.evaluate(() => navigator.serviceWorker.ready);
      await pad.reload();
      await waitHome(pad);
      assert(await pad.evaluate(() => !!navigator.serviceWorker.controller), 'service worker belum aktif');
      server.kill('SIGTERM');
      await server.exited;
      const dummy = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>Sedang memulai</title><p>Service waking up</p>');
      });
      await new Promise((r) => dummy.listen(PORT, r));
      try {
        await pad.reload();
        await pad.waitForSelector('#home:not([hidden])', { timeout: 10000 });
        assert((await pad.title()) === 'VCall', 'yang tampil bukan aplikasi');
        const cached = await pad.evaluate(async () => (await (await caches.match('/')).text()).includes('id="home"'));
        assert(cached, 'cache aplikasi tertimpa halaman lain');
      } finally {
        await new Promise((r) => { dummy.close(r); dummy.closeAllConnections(); });
      }
      const loads = fake.loads;
      server = startServer();
      await waitReady(loads);
      await waitOnline(pad, 15000);
    });

    await step('Tidak ada error JavaScript di halaman', async () => {
      const real = pageErrors.filter((e) => !/favicon|WebSocket connection|Failed to load resource/.test(e));
      assert(real.length === 0, real.join('\n'));
    });
  } catch (e) {
    failed++;
    console.error(e);
  } finally {
    await browser.close();
    server.kill('SIGTERM');
    await server.exited;
    fakeServer.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  console.log('\n' + results.join('\n'));
  if (failed) {
    console.log('\nLog server:\n' + serverLog);
    console.log(`\n${failed} uji GAGAL`);
    process.exit(1);
  }
  console.log(`\nSemua ${results.length} uji lulus. Screenshot di test-output/`);
  process.exit(0);
})();
