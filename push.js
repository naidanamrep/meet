'use strict';
/**
 * Web Push tanpa pustaka tambahan, hanya node:crypto dan fetch bawaan Node.
 *  - VAPID (RFC 8292): server membuktikan dirinya ke layanan push Apple/Google dengan tanda tangan ES256.
 *  - Enkripsi aes128gcm (RFC 8291 + RFC 8188): isi notifikasi hanya bisa dibuka oleh perangkat tujuan.
 */
const crypto = require('node:crypto');

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

/** Pasangan kunci VAPID dari kunci privat 32 byte (base64url). Kunci publik selalu dihitung ulang supaya pasti cocok. */
function vapidKeys(privateKeyB64u) {
  const d = Buffer.from(privateKeyB64u, 'base64url');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(d); // melempar error bila kunci tidak sah
  const pub = ecdh.getPublicKey(); // 65 byte: 0x04 || x || y
  const key = crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: b64u(d), x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) },
    format: 'jwk',
  });
  return { publicKey: b64u(pub), privateKey: b64u(d), key };
}

/** Kunci VAPID tetap yang diturunkan dari satu teks rahasia, jadi tidak perlu disimpan di disk. */
function vapidFromSecret(secret) {
  for (let i = 0; ; i++) {
    const d = crypto.createHash('sha256').update(`vcall-vapid:${i}:${secret}`).digest();
    try {
      return vapidKeys(b64u(d));
    } catch { /* di luar rentang kurva (peluangnya sekitar 1 banding 4 miliar): pakai turunan berikutnya */ }
  }
}

function vapidJwt(keys, audience, subject, exp) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const body = b64u(JSON.stringify({ aud: audience, exp, sub: subject }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: keys.key, dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64u(sig)}`;
}

/** Enkripsi satu pesan untuk satu langganan (satu record, RFC 8291 bagian 3.4). */
function encrypt(sub, plaintext) {
  const uaPublic = Buffer.from(sub.keys.p256dh, 'base64url');
  const authSecret = Buffer.from(sub.keys.auth, 'base64url');
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length < 16) throw new Error('kunci langganan tidak sah');
  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = crypto.randomBytes(16);
  const ikm = hkdf(shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const data = Buffer.concat([Buffer.from(plaintext), Buffer.from([2])]); // 0x02: penanda record terakhir
  const sealed = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(4096, 16); // ukuran record
  head[20] = asPublic.length;
  return Buffer.concat([head, asPublic, sealed]);
}

/** Pengirim notifikasi. send() mengembalikan status HTTP dari layanan push (201 = diterima). */
function createPusher(keys, subject) {
  const jwts = new Map(); // origin layanan push -> { header, exp }
  function authHeader(endpoint) {
    const aud = new URL(endpoint).origin;
    const now = Math.floor(Date.now() / 1000);
    let hit = jwts.get(aud);
    if (!hit || hit.exp - now < 3600) {
      const exp = now + 12 * 3600;
      hit = { header: `vapid t=${vapidJwt(keys, aud, subject, exp)}, k=${keys.publicKey}`, exp };
      jwts.set(aud, hit);
    }
    return hit.header;
  }
  return {
    async send(sub, text, { ttl = 60, urgency = 'high', topic, timeout = 8000 } = {}) {
      const headers = {
        TTL: String(ttl),
        Urgency: urgency,
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'aes128gcm',
        Authorization: authHeader(sub.endpoint),
      };
      if (topic) headers.Topic = topic;
      const res = await fetch(sub.endpoint, { method: 'POST', headers, body: encrypt(sub, text), signal: AbortSignal.timeout(timeout) });
      await res.arrayBuffer().catch(() => {});
      return res.status;
    },
  };
}

module.exports = { vapidKeys, vapidFromSecret, vapidJwt, encrypt, createPusher };
