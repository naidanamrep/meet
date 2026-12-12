'use strict';
/**
 * Khusus uji (dimuat ke server lewat --require): layanan push tiruan. Permintaan server ke layanan push resmi dicegat
 * di sini, isinya dibuka dengan kunci perangkat uji (RFC 8291, aes128gcm), lalu dicatat ke stdout. Tidak ada yang
 * keluar ke internet. Alamat yang berakhiran flaky-* menjawab HTTP 503 dua kali dulu, gone-* menjawab 410.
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

globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(typeof url === 'string' ? url : url.url);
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
