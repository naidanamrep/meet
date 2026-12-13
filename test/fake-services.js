'use strict';
/**
 * Khusus uji (dimuat ke server lewat --require): layanan luar tiruan, jadi tidak ada yang keluar ke internet.
 *
 * Push: permintaan ke layanan push resmi dicegat, isinya dibuka dengan kunci perangkat uji (RFC 8291, aes128gcm), lalu
 * dicatat ke stdout. Alamat yang berakhiran flaky-* menjawab HTTP 503 dua kali dulu, gone-* menjawab 410.
 *
 * Cloudflare TURN: key "kunci-turn-uji" dengan secret "rahasia-turn-uji" dijawab seperti Cloudflare (daftar lengkap 6
 * alamat TURN). Alamatnya memakai domain .invalid supaya browser uji tidak menghubungi Cloudflare sungguhan.
 */
const crypto = require('crypto');

const realFetch = globalThis.fetch;
const key = process.env.FAKE_PUSH_KEY ? JSON.parse(process.env.FAKE_PUSH_KEY) : null; // { priv, pub, auth }, base64url
const tries = new Map();

const hmac = (k, data) => crypto.createHmac('sha256', k).update(data).digest();

function decrypt(body) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const serverPub = body.subarray(21, 21 + idlen);
  const data = body.subarray(21 + idlen);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(key.priv, 'base64url'));
  const shared = ecdh.computeSecret(serverPub);
  const prkKey = hmac(Buffer.from(key.auth, 'base64url'), shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), Buffer.from(key.pub, 'base64url'), serverPub, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  if (plain[end] !== 2) throw new Error('padding rusak');
  return JSON.parse(plain.subarray(0, end).toString());
}

function fakeCloudflare(u, opts) {
  const h = opts.headers || {};
  const ok = u.pathname === '/v1/turn/keys/kunci-turn-uji/credentials/generate-ice-servers' && h.Authorization === 'Bearer rahasia-turn-uji';
  let ttl = null;
  try { ttl = JSON.parse(opts.body).ttl; } catch { /* abaikan */ }
  console.log('[fake-cf] ' + JSON.stringify({ ok, ttl }));
  if (!ok) return Response.json({ success: false, errors: [{ message: 'Unauthorized' }] }, { status: 401 });
  const host = 'turn.cloudflare.invalid';
  return Response.json({
    iceServers: [
      { urls: ['stun:stun.cloudflare.invalid:3478', 'stun:stun.cloudflare.invalid:443'] },
      {
        urls: [
          `turn:${host}:3478?transport=udp`,
          `turn:${host}:3478?transport=tcp`,
          `turns:${host}:5349?transport=tcp`,
          `turn:${host}:443?transport=udp`,
          `turn:${host}:80?transport=tcp`,
          `turns:${host}:443?transport=tcp`,
        ],
        username: 'cf-user',
        credential: 'cf-pass',
      },
    ],
  }, { status: 201 });
}

globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(typeof url === 'string' ? url : url.url);
  if (u.hostname === 'rtc.live.cloudflare.com') return fakeCloudflare(u, opts);
  if (u.hostname !== 'fcm.googleapis.com' && !u.hostname.endsWith('.push.apple.com')) return realFetch(url, opts);
  const to = u.pathname.split('/').pop();
  const n = (tries.get(to) || 0) + 1;
  tries.set(to, n);
  let status = 201;
  if (to.startsWith('flaky-') && n <= 2) status = 503;
  if (to.startsWith('gone-')) status = 410;
  let payload;
  try {
    payload = decrypt(Buffer.from(opts.body));
  } catch (e) {
    payload = { error: e.message };
  }
  const h = opts.headers || {};
  console.log('[fake-push] ' + JSON.stringify({ to, status, ttl: h.TTL, urgency: h.Urgency, topic: h.Topic, type: payload.type, error: payload.error }));
  return new Response(null, { status });
};
