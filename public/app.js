/* VCall: klien PWA. Tanpa framework dan tanpa library supaya ringan dibuka di HP.
 *
 * Menjaga HP tetap dingin:
 *  - Codec H.264 diutamakan. Di iPhone dan HP Snapdragon, H.264 dikerjakan chip khusus, bukan CPU.
 *  - Resolusi dan fps dibatasi sejak kamera dibuka, bitrate dibatasi per koneksi.
 *  - Kamera mati saat aplikasi di latar belakang. Koneksi ke server ditutup saat tidak dipakai.
 *  - Suara memakai DTX: saat diam tidak ada paket suara yang dikirim.
 *  - Bila browser melapor encoder kewalahan, kualitas turun sendiri.
 *
 * Menjaga panggilan tetap tersambung:
 *  - Ping ke server tiap 20 detik. Koneksi yang mati diam-diam (pindah jaringan, HP tidur) langsung diganti,
 *    dan pesan yang mungkin hilang dikirim ulang.
 *  - Server restart di tengah panggilan: panggilan didaftarkan ulang, video tetap jalan.
 *  - Jaringan berganti: ICE restart otomatis.
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Util
  // ---------------------------------------------------------------------------
  const $ = (s) => document.querySelector(s);

  /**
   * Aplikasi Android membungkus halaman ini dalam WebView dan memasang window.VCallNative
   * (android/app/src/main/java/id/vcall/NativeBridge.java). Di browser biasa nilainya null dan
   * semua yang di bawah ini tidak pernah dipanggil, jadi halamannya tetap berjalan apa adanya.
   */
  const native = (() => {
    const bridge = typeof window !== 'undefined' ? window.VCallNative : null;
    if (!bridge) return null;
    const call = (name, ...args) => {
      try { return typeof bridge[name] === 'function' ? bridge[name](...args) : undefined; } catch { return undefined; }
    };
    return {
      version: String(call('version') || ''),
      // Layar tidak mati selama panggilan.
      keepAwake: (on) => call('keepAwake', !!on),
      // Sambungan dijaga tetap hidup di latar: di dalam WebView tidak ada Web Push.
      stayConnected: (on) => call('stayConnected', !!on),
      // Login Google ditolak Google kalau dibuka di dalam WebView.
      openExternal: (url) => call('openExternal', String(url)),
      changeServer: () => call('changeServer'),
    };
  })();

  const store = {
    get(k, d) {
      try {
        const v = localStorage.getItem('vcall.' + k);
        return v === null ? d : JSON.parse(v);
      } catch {
        return d;
      }
    },
    set(k, v) {
      try { localStorage.setItem('vcall.' + k, JSON.stringify(v)); } catch { /* penyimpanan penuh atau mode privat */ }
    },
  };

  function newId() {
    if (crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
    const a = new Uint8Array(16);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function icon(id) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'ic');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(NS, 'use');
    use.setAttribute('href', '#' + id);
    svg.append(use);
    return svg;
  }

  const cleanName = (v) => String(v || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);

  /** "Xiaomi Pad" → XP, "iPhone 17" → IP, "iQOO 12" → IQ. Angka tidak dipakai supaya tidak kembar. */
  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/);
    const first = Array.from(parts[0] || '?');
    const second = Array.from(parts[1] || '');
    const two = second.length && /\p{L}/u.test(second[0]) ? first[0] + second[0] : first.slice(0, 2).join('');
    return two.toUpperCase();
  }

  // Warna redup supaya tenang di tema gelap; semuanya kontras minimal 4.5:1 dengan teks putih.
  const COLORS = ['#3d6b8c', '#6b5b8e', '#8e5a72', '#8a6b3d', '#3f7d63', '#4d6a95', '#7d5c4b', '#4f7a80'];
  function colorFor(key) {
    let h = 0;
    for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return COLORS[h % COLORS.length];
  }

  function paintAvatar(a, name, key) {
    a.textContent = initials(name);
    a.style.background = colorFor(key || name);
  }

  function avatar(name, key, cls) {
    const a = el('div', 'avatar' + (cls ? ' ' + cls : ''));
    a.setAttribute('aria-hidden', 'true');
    paintAvatar(a, name, key);
    return a;
  }

  function fmtDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms || Math.min(7000, Math.max(3000, msg.length * 75)));
  }

  function hideToast() {
    clearTimeout(toastTimer);
    $('#toast').hidden = true;
  }

  const UA = navigator.userAgent;
  const IS_IOS = /iPhone|iPad|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const STANDALONE = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

  // ---------------------------------------------------------------------------
  // Kualitas video
  // ---------------------------------------------------------------------------
  const PIP_CORNERS = ['tl', 'tr', 'bl', 'br'];
  const RING_NOTIFY_MS = 5000; // sama dengan server: notifikasi panggilan diulang tiap 5 detik di Android
  const PROFILES = {
    eco: { label: 'Hemat', w: 480, h: 360, fps: 15, kbps: 350, desc: '360p. Paling dingin dan irit kuota.' },
    normal: { label: 'Normal', w: 640, h: 480, fps: 24, kbps: 700, desc: '480p. Pilihan seimbang.' },
    hd: { label: 'HD', w: 1280, h: 720, fps: 30, kbps: 1800, desc: '720p. Paling tajam, HP lebih cepat hangat.' },
  };
  const LEVELS = ['eco', 'normal', 'hd'];

  // ---------------------------------------------------------------------------
  // Status aplikasi
  // ---------------------------------------------------------------------------
  const S = {
    id: store.get('id', null),
    token: store.get('token', '') || '', // token perangkat dari server setelah masuk dengan Google
    email: store.get('email', '') || '',
    name: store.get('name', '') || '',
    quality: PROFILES[store.get('quality', 'normal')] ? store.get('quality', 'normal') : 'normal',
    facing: 'user',
    ws: null,
    authed: false,
    conn: 'offline', // offline | connecting | online
    bootId: null, // berubah tiap kali server dinyalakan ulang
    retry: 0,
    retryTimer: null,
    connectTimer: null,
    connectAt: 0,
    pingTimer: null,
    pongTimer: null,
    lastRx: 0,
    lastProbe: 0,
    offlineSince: 0,
    outbox: [],
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    iceKnown: false, // daftar STUN/TURN dari server sudah diterima
    turnTest: null, // uji jalur cadangan di Pengaturan: null | running | ok | fail
    vapidKey: null,
    peers: [], // teman (id = email)
    requests: [], // permintaan pertemanan yang masuk
    outgoing: [], // email yang sudah ditambahkan tapi belum membalas
    peersLoaded: false,
    call: null, // panggilan aktif
    incoming: null, // panggilan masuk yang sedang berdering
    local: null, // MediaStream kamera dan mic sendiri
    wakeLock: null,
    idleTimer: null,
    login: store.get('login', null), // login Google yang sedang berjalan: { pair, secret, url, at, confirm }
    loginPrep: null, // alamat login yang disiapkan sebelum tombol diketuk
    loginTimer: null,
    loginBusy: false,
    friendPending: null, // email yang sedang ditambahkan dari lembar "Tambah teman"
    contact: null, // email teman yang lembar infonya sedang terbuka
    serverNote: '',
    autoAnswer: null, // "Jawab" diketuk di notifikasi: angkat begitu undangannya tiba
    waiting: null, // panggilan kedua yang menunggu selagi panggilan ini masih jalan
  };
  if (!S.id) {
    S.id = newId();
    store.set('id', S.id);
  }
  // Sisa versi lama (masuk dengan PIN).
  for (const k of ['pin', 'registered', 'dir']) {
    try { localStorage.removeItem('vcall.' + k); } catch { /* abaikan */ }
  }
  // Daftar teman terakhir, supaya beranda langsung terisi sebelum tersambung ke server.
  S.peers = (S.token ? store.get('peers', []) || [] : [])
    .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string')
    .map((p) => ({ id: p.id, name: p.name, push: !!p.push, online: false, inCall: false }));

  // ---------------------------------------------------------------------------
  // Layar, lembar bawah, tombol kembali
  // ---------------------------------------------------------------------------
  const SCREENS = ['login', 'home', 'incoming', 'call'];
  function show(name) {
    // Pesan dari panggilan sebelumnya tidak dibawa ke panggilan berikutnya.
    if ((name === 'call' || name === 'incoming') && $('#' + name).hidden) hideToast();
    for (const s of SCREENS) $('#' + s).hidden = s !== name;
    document.body.classList.toggle('in-call', name === 'call');
    document.body.classList.toggle('ringing', name === 'incoming');
  }

  const openSheetEl = () => document.querySelector('.sheet-wrap:not([hidden])');
  let sheetReturn = null;

  function openSheet(wrap) {
    const cur = openSheetEl();
    if (cur && cur !== wrap) closeSheet(cur, true);
    sheetReturn = document.activeElement;
    wrap.hidden = false;
    guardOn();
    clearTimeout(S.idleTimer);
    const x = wrap.querySelector('.icon-btn[data-close]');
    if (x) x.focus({ preventScroll: true });
  }

  function closeSheet(wrap, keepGuard) {
    if (!wrap || wrap.hidden) return false;
    wrap.hidden = true;
    if (wrap.id === 'settingsSheet') stopPreview();
    if (!keepGuard && !S.call) guardOff();
    const back = sheetReturn;
    sheetReturn = null;
    if (back && back.isConnected && back.focus) back.focus({ preventScroll: true });
    if (S.call) scheduleIdle();
    return true;
  }

  // Gestur atau tombol "kembali" di Android: tutup lembar yang terbuka, dan jangan sampai panggilan ikut tertutup.
  const guard = { on: false, ignore: 0 };
  function guardOn() {
    if (guard.on) return;
    try {
      history.pushState({ vcall: 1 }, '');
      guard.on = true;
    } catch { /* abaikan */ }
  }
  function guardOff() {
    if (!guard.on) return;
    guard.on = false;
    guard.ignore++;
    history.back();
  }
  function onPopState() {
    if (guard.ignore) {
      guard.ignore--;
      return;
    }
    guard.on = false;
    if (closeSheet(openSheetEl(), true)) {
      if (S.call) guardOn();
      return;
    }
    if (S.call) {
      guardOn();
      toast('Ketuk tombol merah untuk menutup panggilan');
    }
  }

  // ---------------------------------------------------------------------------
  // Masuk dengan Google
  // ---------------------------------------------------------------------------
  /*
   * Login Google dibuka di jendela browser terpisah (di aplikasi layar utama iPhone, Google menolak login di dalam
   * aplikasi itu sendiri). Aplikasi lalu menanyakan hasilnya ke server memakai rahasia yang hanya ada di perangkat ini.
   * Bila jendela login tidak berbagi cookie dengan aplikasi, halaman setelah login menampilkan 4 angka yang harus
   * diketik di sini: orang lain yang mengirim tautan login tidak bisa memakainya.
   */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  function randomB64u(n) {
    const a = new Uint8Array(n);
    crypto.getRandomValues(a);
    return b64u(a);
  }
  async function sha256B64u(text) {
    return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
  }

  async function postJSON(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    let data = null;
    try { data = await res.json(); } catch { /* bukan JSON: server sedang dimulai */ }
    return { status: res.status, data: data && typeof data === 'object' ? data : null };
  }

  function setLoginError(text) {
    const e = $('#loginError');
    e.textContent = text || '';
    e.hidden = !text;
  }

  /** 'start': tombol Google. 'wait': menunggu login di halaman Google. 'code': ketik 4 angka. */
  function loginView(view) {
    $('#loginStart').hidden = view !== 'start';
    $('#loginWait').hidden = view !== 'wait';
    $('#codeForm').hidden = view !== 'code';
    if (view === 'code') setTimeout(() => $('#codeInput').focus(), 50);
  }

  function showLogin(error) {
    show('login');
    setLoginError(error);
    if (S.login) {
      loginView(S.login.confirm ? 'code' : 'wait');
      if (!S.login.confirm) pollLogin();
    } else {
      loginView('start');
      prepareLogin();
    }
  }

  function renderGoogleBtn() {
    const b = $('#googleBtn');
    const busy = !!(S.loginPrep && !S.loginPrep.url);
    b.disabled = busy;
    b.lastChild.nodeValue = busy ? 'Menyiapkan…' : 'Masuk dengan Google';
  }

  /**
   * Alamat login disiapkan sebelum tombol diketuk: Safari hanya mau membuka jendela baru bila window.open dipanggil
   * langsung saat tombol diketuk, tanpa menunggu jaringan.
   */
  async function prepareLogin() {
    const old = S.loginPrep;
    if (old && (!old.url || Date.now() - old.at < 8 * 60_000)) return; // sedang disiapkan, atau masih berlaku
    const prep = (S.loginPrep = { url: '', at: 0, pair: '', secret: '' });
    renderGoogleBtn();
    let error = '';
    for (let attempt = 0; attempt < 5 && S.loginPrep === prep; attempt++) {
      if (attempt) await sleep(1500 * attempt);
      const pair = randomB64u(16);
      const secret = randomB64u(32);
      try {
        const { status, data } = await postJSON('/api/login/start', { pair, secretHash: await sha256B64u(secret) });
        if (data && data.url) {
          Object.assign(prep, { url: data.url, at: Date.now(), pair, secret });
          error = '';
          break;
        }
        error = (data && data.error) || 'Server sedang dimulai. Tunggu sebentar.';
        if (data && status < 500) break; // jawaban jelas dari server: tidak perlu diulang
        if (status === 503 && data && data.error) break; // server belum diatur
      } catch {
        error = 'Tidak terhubung ke server. Periksa internet lalu coba lagi.';
      }
    }
    if (S.loginPrep !== prep) return;
    if (!prep.url) {
      S.loginPrep = null;
      setLoginError(error);
    }
    renderGoogleBtn();
  }

  function onGoogleClick() {
    const prep = S.loginPrep;
    if (!prep || !prep.url) {
      setLoginError('');
      prepareLogin();
      return;
    }
    S.loginPrep = null;
    setLoginError('');
    S.login = { pair: prep.pair, secret: prep.secret, url: prep.url, at: prep.at, confirm: false };
    store.set('login', S.login);
    openLoginPage();
    loginView('wait');
    pollLogin(3000);
  }

  function openLoginPage() {
    if (!S.login) return;
    // Google menolak halaman loginnya dibuka di dalam WebView, jadi di aplikasi Android alamatnya
    // diserahkan ke browser perangkat. Hasilnya tetap sampai lewat pollLogin saat aplikasi aktif lagi.
    if (native) {
      native.openExternal(S.login.url);
      return;
    }
    let w = null;
    try { w = window.open(S.login.url, '_blank'); } catch { /* diblokir */ }
    if (!w) location.href = S.login.url;
  }

  /** Tanya server apakah login Google sudah selesai. Diulang selama layar ini terlihat. */
  async function pollLogin(delay) {
    clearTimeout(S.loginTimer);
    S.loginTimer = null;
    const L = S.login;
    if (!L) return;
    if (delay) {
      S.loginTimer = setTimeout(() => pollLogin(), delay);
      return;
    }
    if (Date.now() - L.at > 10 * 60_000) {
      cancelLogin('Waktu masuk habis. Coba lagi.');
      return;
    }
    if (S.loginBusy) return;
    S.loginBusy = true;
    let r = null;
    try {
      r = await postJSON('/api/login/claim', { pair: L.pair, secret: L.secret, device: S.id, code: L.code || undefined });
    } catch { /* jaringan putus: coba lagi nanti */ }
    S.loginBusy = false;
    if (S.login !== L) return;
    const d = (r && r.data) || {};
    delete L.code;
    if (d.token) {
      finishLogin(d);
    } else if (r && (r.status === 410 || r.status === 403)) {
      cancelLogin(d.error || 'Waktu masuk habis. Coba lagi.');
    } else if (d.confirm) {
      L.confirm = true;
      store.set('login', L);
      if (!$('#login').hidden) {
        loginView('code');
        setLoginError(d.wrong ? `Kode salah. Sisa ${d.left} kali coba.` : '');
      }
    } else if (d.error) {
      cancelLogin(d.error);
    } else if (!$('#login').hidden && document.visibilityState === 'visible') {
      pollLogin(2500);
    }
  }

  function submitCode(e) {
    if (e) e.preventDefault();
    const input = $('#codeInput');
    const code = input.value.replace(/\D/g, '');
    if (code.length !== 4) {
      setLoginError('Ketik 4 angka dari halaman Google.');
      input.focus();
      return;
    }
    if (!S.login || S.loginBusy) return;
    S.login.code = code;
    input.value = '';
    setLoginError('');
    pollLogin();
  }

  function cancelLogin(error) {
    clearTimeout(S.loginTimer);
    S.loginTimer = null;
    S.login = null;
    store.set('login', null);
    loginView('start');
    setLoginError(error || '');
    prepareLogin();
  }

  function finishLogin(d) {
    clearTimeout(S.loginTimer);
    S.login = null;
    store.set('login', null);
    S.token = d.token;
    S.email = d.email || '';
    S.name = d.name || '';
    store.set('token', S.token);
    store.set('email', S.email);
    store.set('name', S.name);
    S.peers = [];
    S.requests = [];
    S.outgoing = [];
    S.peersLoaded = false;
    showHome();
    connect();
  }

  /** Keluar di perangkat ini: token dibuang dan perangkat ini berhenti menerima notifikasi panggilan. */
  function signOut(message) {
    S.token = '';
    if (S.incoming) stopIncoming();
    if (S.call) endCall();
    disconnect();
    S.outbox = [];
    S.email = '';
    S.name = '';
    S.peers = [];
    S.requests = [];
    S.outgoing = [];
    S.peersLoaded = false;
    for (const k of ['token', 'email', 'name', 'peers', 'vapid']) store.set(k, null);
    if (pushSupported()) {
      navigator.serviceWorker.getRegistration()
        .then((r) => r && r.pushManager.getSubscription())
        .then((sub) => sub && sub.unsubscribe())
        .catch(() => {});
    }
    S.id = newId(); // perangkat ini mulai dari awal bila masuk lagi
    store.set('id', S.id);
    closeSheet(openSheetEl());
    showLogin(message);
  }

  function logoutClick() {
    if (!confirm('Keluar dari VCall di perangkat ini? Panggilan tidak akan masuk ke perangkat ini sampai kamu masuk lagi.')) return;
    send({ type: 'logout' });
    signOut('');
  }

  /** Untuk HP yang hilang: semua perangkat dengan akun ini keluar dan harus masuk lagi dengan Google. */
  function logoutAllClick() {
    if (S.conn !== 'online') {
      toast('Tidak terhubung ke server. Coba lagi sebentar lagi');
      return;
    }
    if (!confirm('Keluarkan akun ini dari semua perangkat, termasuk yang ini? Pakai ini bila ada HP yang hilang. Setiap perangkat harus masuk lagi dengan Google.')) return;
    send({ type: 'logout-all' });
    signOut('');
  }

  // ---------------------------------------------------------------------------
  // Beranda
  // ---------------------------------------------------------------------------
  function showHome() {
    if (!S.token) {
      showLogin();
      return;
    }
    $('#meName').textContent = S.email;
    renderPeers();
    renderInstall();
    renderPushState();
    show('home');
  }

  const callable = (p) => p.online || p.push;

  function renderPeers() {
    const ul = $('#peerList');
    const list = S.peers.slice().sort((a, b) => a.name.localeCompare(b.name, 'id'));
    ul.textContent = '';
    for (const p of list) ul.append(contactRow(p));
    ul.hidden = list.length === 0;
    $('#emptyPeers').hidden = list.length > 0 || !S.peersLoaded;
    $('#groupBtn').hidden = list.filter((p) => callable(p) && !p.inCall).length < 2;
    renderRequests();
    renderOutgoing();
  }

  function statusOf(p) {
    if (p.inCall) return { text: 'Sedang di panggilan', cls: 'busy' };
    if (p.online) return { text: 'Online', cls: 'on' };
    return { text: p.push ? 'Bisa ditelepon' : 'Notifikasi belum aktif', cls: '' };
  }

  function contactRow(p) {
    const li = el('li', 'contact');
    li.append(avatar(p.name, p.id, p.online ? 'online' : ''));
    const body = el('div', 'body');
    const info = el('button', 'info');
    info.type = 'button';
    const st = statusOf(p);
    info.append(el('p', 'name', p.name), el('p', 'status' + (st.cls ? ' ' + st.cls : ''), st.text));
    info.addEventListener('click', () => openContact(p.id));
    const actions = el('div', 'actions');
    actions.append(callButton(p, false), callButton(p, true));
    body.append(info, actions);
    li.append(body);
    return li;
  }

  function callButton(p, video) {
    const b = el('button', 'call-btn');
    b.type = 'button';
    b.setAttribute('aria-label', (video ? 'Panggilan video ke ' : 'Panggilan suara ke ') + p.name);
    b.append(icon(video ? 'i-video' : 'i-phone'));
    // Teman yang sedang menelepon tetap bisa ditelepon: di HP-nya panggilan ini muncul sebagai
    // panggilan menunggu, seperti WhatsApp. Statusnya tetap ditulis supaya pemanggil tahu.
    b.disabled = !callable(p);
    b.addEventListener('click', () => startCall([p.id], video));
    return b;
  }

  /** Baris sederhana: avatar, dua baris teks, lalu tombol-tombol. */
  function personRow(name, key, sub, buttons) {
    const li = el('li', 'contact');
    li.append(avatar(name, key));
    const body = el('div', 'body');
    const info = el('div', 'info');
    info.append(el('p', 'name', name), el('p', 'status', sub));
    const actions = el('div', 'actions');
    actions.append(...buttons);
    body.append(info, actions);
    li.append(body);
    return li;
  }

  function smallButton(text, cls, label, onClick) {
    const b = el('button', 'btn small ' + cls, text);
    b.type = 'button';
    if (label) b.setAttribute('aria-label', label);
    b.addEventListener('click', onClick);
    return b;
  }

  function renderRequests() {
    const ul = $('#requestList');
    ul.textContent = '';
    for (const r of S.requests) {
      ul.append(personRow(r.name, r.email, r.email, [
        smallButton('Tolak', 'ghost', 'Tolak permintaan dari ' + r.name, () => friendAction('decline-friend', r.email)),
        smallButton('Terima', 'primary', 'Terima permintaan dari ' + r.name, () => friendAction('add-friend', r.email)),
      ]));
    }
    $('#requestBox').hidden = S.requests.length === 0;
  }

  function renderOutgoing() {
    const ul = $('#outgoingList');
    ul.textContent = '';
    for (const o of S.outgoing) {
      const buttons = [];
      if (!o.joined) {
        const share = el('button', 'call-btn');
        share.type = 'button';
        share.setAttribute('aria-label', 'Kirim alamat VCall ke ' + o.email);
        share.append(icon('i-share'));
        share.addEventListener('click', shareAddress);
        buttons.push(share);
      }
      const x = el('button', 'call-btn neutral');
      x.type = 'button';
      x.setAttribute('aria-label', 'Batalkan undangan untuk ' + o.email);
      x.append(icon('i-x'));
      x.addEventListener('click', () => {
        if (confirm(`Batalkan undangan untuk ${o.email}?`)) friendAction('remove-friend', o.email);
      });
      buttons.push(x);
      const sub = o.joined ? 'Menunggu diterima' : 'Belum bergabung';
      ul.append(personRow(o.name || o.email, o.email, o.name ? `${o.email} · ${sub}` : sub, buttons));
    }
    $('#outgoingBox').hidden = S.outgoing.length === 0;
  }

  function friendAction(type, email) {
    if (!send({ type, email })) toast('Tidak terhubung ke server. Coba lagi sebentar lagi');
  }

  // ----- Tambah teman -----
  function setFriendError(text) {
    const e = $('#friendError');
    e.textContent = text || '';
    e.hidden = !text;
  }

  function openFriendSheet() {
    $('#friendForm').hidden = false;
    $('#friendDone').hidden = true;
    $('#friendEmail').value = '';
    $('#friendSubmit').disabled = false;
    setFriendError('');
    S.friendPending = null;
    openSheet($('#friendSheet'));
    $('#friendEmail').focus({ preventScroll: true });
  }

  function submitFriend(e) {
    e.preventDefault();
    const email = $('#friendEmail').value.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      setFriendError('Tulis alamat email lengkap, misalnya nama@gmail.com.');
      return;
    }
    if (email === S.email) {
      setFriendError('Itu email kamu sendiri.');
      return;
    }
    if (!send({ type: 'add-friend', email })) {
      setFriendError('Tidak terhubung ke server. Coba lagi sebentar lagi.');
      return;
    }
    S.friendPending = email;
    $('#friendSubmit').disabled = true;
    setFriendError('');
  }

  function onFriendResult(m) {
    const fromSheet = S.friendPending === m.email && !$('#friendSheet').hidden;
    if (S.friendPending === m.email) S.friendPending = null;
    $('#friendSubmit').disabled = false;
    const errors = {
      invalid: 'Alamat email tidak valid.',
      self: 'Itu email kamu sendiri.',
      limit: 'Sudah 50 email ditambahkan. Hapus yang tidak dipakai dulu.',
    };
    if (errors[m.result]) {
      if (fromSheet) setFriendError(errors[m.result]);
      else toast(errors[m.result]);
      return;
    }
    if (m.result === 'friends') {
      if (fromSheet) closeSheet($('#friendSheet'));
      toast(`Kamu dan ${nameFor(m.email)} sekarang berteman`);
      return;
    }
    if (!fromSheet) return;
    $('#friendForm').hidden = true;
    $('#friendDone').hidden = false;
    $('#friendShare').hidden = m.result !== 'invited';
    $('#friendDoneText').textContent = m.result === 'invited'
      ? `${m.email} sekarang bisa masuk ke VCall. Kirim alamat VCall kepadanya dan minta masuk dengan akun Google itu. Kalian otomatis berteman.`
      : `Permintaan terkirim ke ${m.email}. Kalian berteman setelah dia menerimanya.`;
  }

  // ----- Info teman -----
  function openContact(email) {
    const p = S.peers.find((x) => x.id === email);
    if (!p) return;
    S.contact = email;
    renderContact();
    openSheet($('#contactSheet'));
  }

  function renderContact() {
    const p = S.peers.find((x) => x.id === S.contact);
    if (!p) {
      closeSheet($('#contactSheet'));
      return;
    }
    paintAvatar($('#contactAvatar'), p.name, p.id);
    $('#contactName').textContent = p.name;
    $('#contactEmail').textContent = p.id;
    $('#contactStatus').textContent = statusOf(p).text;
    const off = !!p.inCall || !callable(p);
    $('#contactVoice').disabled = off;
    $('#contactVideo').disabled = off;
  }

  function callContact(video) {
    const email = S.contact;
    closeSheet($('#contactSheet'), true);
    startCall([email], video);
  }

  function removeContact() {
    const email = S.contact;
    const name = nameFor(email);
    if (!confirm(`Hapus ${name} dari teman? Kalian tidak bisa saling menelepon sampai saling menambahkan lagi.`)) return;
    friendAction('remove-friend', email);
    closeSheet($('#contactSheet'));
  }

  function renderQualityList(box, value, onPick) {
    box.textContent = '';
    for (const q of LEVELS) {
      const p = PROFILES[q];
      const row = el('label', 'row');
      const main = el('span', 'row-main');
      main.append(el('span', 'row-title', p.label), el('span', 'row-sub', p.desc));
      const r = el('input', 'radio');
      r.type = 'radio';
      r.name = box.id;
      r.value = q;
      r.checked = q === value;
      r.addEventListener('change', () => { if (r.checked) onPick(q); });
      row.append(main, r);
      box.append(row);
    }
  }

  /** Pilihan nada dering. Mengetuk pilihan (juga yang sudah terpilih) memutar contohnya sekali. */
  function renderRingtoneList() {
    const box = $('#ringtoneList');
    box.textContent = '';
    const current = ringtoneName();
    for (const [key, r] of Object.entries(RINGTONES)) {
      const row = el('label', 'row');
      const main = el('span', 'row-main');
      main.append(el('span', 'row-title', r.label), el('span', 'row-sub', r.desc));
      const radio = el('input', 'radio');
      radio.type = 'radio';
      radio.name = 'ringtone';
      radio.value = key;
      radio.checked = key === current;
      radio.addEventListener('click', () => {
        store.set('ringtone', key);
        previewRingtone(key);
      });
      row.append(main, radio);
      box.append(row);
    }
  }

  function openSettings() {
    renderQualityList($('#qualityList'), S.quality, (q) => {
      S.quality = q;
      store.set('quality', q);
    });
    renderRingtoneList();
    renderPushState();
    if (S.turnTest !== 'running') S.turnTest = null; // hasil uji lama bisa sudah tidak berlaku (pindah jaringan)
    renderTurnState();
    $('#nameField').value = S.name;
    $('#emailText').textContent = S.email;
    openSheet($('#settingsSheet'));
  }

  let deferredInstall = null;
  function renderInstall() {
    const card = $('#installCard');
    if (STANDALONE || store.get('installLater', 0) > Date.now()) {
      card.hidden = true;
      return;
    }
    if (IS_IOS) {
      $('#installTitle').textContent = 'Pasang VCall di iPhone';
      $('#installBody').textContent = 'Supaya panggilan tetap masuk saat VCall ditutup, pasang dulu ke Layar Utama.';
      $('#installSteps').hidden = false;
      $('#installBtn').hidden = true;
      card.hidden = false;
    } else if (deferredInstall) {
      $('#installTitle').textContent = 'Pasang VCall';
      $('#installBody').textContent = 'Terbuka layar penuh seperti aplikasi biasa, dengan ikon sendiri.';
      $('#installSteps').hidden = true;
      $('#installBtn').hidden = false;
      card.hidden = false;
    } else {
      card.hidden = true;
    }
  }

  function saveName() {
    const input = $('#nameField');
    const name = cleanName(input.value);
    if (!name) {
      input.value = S.name;
      return;
    }
    if (name === S.name) return;
    if (!send({ type: 'set-name', name })) {
      toast('Tidak terhubung ke server. Nama belum tersimpan.');
      input.value = S.name;
      return;
    }
    S.name = name;
    store.set('name', name);
  }

  async function shareAddress() {
    const url = location.origin;
    if (navigator.share) {
      try {
        await navigator.share({ title: 'VCall', text: 'Masuk ke VCall dengan akun Google kamu supaya kita bisa telepon video.', url });
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      toast('Alamat disalin');
    } catch {
      toast(url, 8000);
    }
  }

  // ---------------------------------------------------------------------------
  // Banner koneksi: baru muncul bila putus lebih dari 1,5 detik, supaya tidak berkedip.
  // ---------------------------------------------------------------------------
  const banner = { armed: false, stage: 0, t1: null, t2: null };

  function bannerText(stage) {
    if (navigator.onLine === false) return 'Tidak ada koneksi internet.';
    return stage === 2 ? 'Tidak terhubung ke server. Mencoba lagi…' : 'Menghubungkan…';
  }
  function setBanner(text) {
    const b = $('#connBanner');
    if (b.textContent !== text) b.textContent = text;
    b.hidden = !text;
  }
  function bannerArm() {
    if (banner.armed) return;
    banner.armed = true;
    S.offlineSince = Date.now();
    banner.t1 = setTimeout(() => { banner.stage = 1; setBanner(bannerText(1)); }, 1500);
    banner.t2 = setTimeout(() => { banner.stage = 2; setBanner(bannerText(2)); }, 6000);
  }
  function bannerClear() {
    banner.armed = false;
    banner.stage = 0;
    clearTimeout(banner.t1);
    clearTimeout(banner.t2);
    S.offlineSince = 0;
    setBanner('');
  }
  function bannerRefresh() {
    if (banner.stage) setBanner(bannerText(banner.stage));
  }

  // ---------------------------------------------------------------------------
  // Koneksi ke server (WebSocket)
  // ---------------------------------------------------------------------------
  const QUEUEABLE = new Set(['leave', 'invite', 'cancel', 'signal', 'media', 'ringing', 'reject', 'busy', 'bye']);
  // Dikirim ulang bila koneksi ternyata sudah mati saat dikirim. Undangan tidak termasuk: punya mekanisme sendiri.
  const RESENDABLE = new Set(['leave', 'cancel', 'signal', 'media', 'ringing', 'reject', 'busy', 'bye']);
  const sentLog = [];

  function connect() {
    if (!S.token || S.ws) return;
    clearTimeout(S.retryTimer);
    S.retryTimer = null;
    let ws;
    try {
      ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    } catch {
      scheduleReconnect();
      return;
    }
    S.ws = ws;
    // Di aplikasi Android, sambungan yang hidup inilah pengganti Web Push, jadi Android diberi
    // tahu supaya prosesnya tidak dihentikan saat aplikasi tidak di layar.
    if (native) native.stayConnected(true);
    S.authed = false;
    S.conn = 'connecting';
    S.connectAt = Date.now();
    bannerArm();
    clearTimeout(S.connectTimer);
    S.connectTimer = setTimeout(() => { if (S.ws === ws && !S.authed) dropSocket(false); }, 10_000);

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', id: S.id, token: S.token }));
    };
    ws.onmessage = (e) => {
      if (S.ws !== ws) return;
      S.lastRx = Date.now();
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m && typeof m.type === 'string') handle(m);
    };
    ws.onclose = (e) => {
      if (S.ws !== ws) return;
      lostSocket();
      if (e.code === 4001 || e.code === 4006) return; // sesi berakhir: layar Masuk sudah tampil
      if (e.code === 4004) {
        // Server belum diatur pemiliknya: tidak perlu terus mencoba.
        bannerClear();
        setBanner(S.serverNote || 'Server belum diatur.');
        clearTimeout(S.retryTimer);
        S.retryTimer = setTimeout(() => {
          S.retryTimer = null;
          if (shouldStayConnected()) connect();
        }, 60_000);
        return;
      }
      if (e.code === 4002) {
        bannerClear();
        setBanner('VCall sedang terbuka di jendela lain.');
        return;
      }
      requeueRecent();
      if (shouldStayConnected()) scheduleReconnect();
    };
  }

  function lostSocket() {
    S.ws = null;
    S.authed = false;
    S.conn = 'offline';
    clearTimeout(S.connectTimer);
    stopPing();
  }

  function shouldStayConnected() {
    return !!S.token && (document.visibilityState === 'visible' || !!S.call || !!S.incoming);
  }

  function scheduleReconnect() {
    clearTimeout(S.retryTimer);
    bannerArm();
    const delay = Math.min(8000, 500 * 2 ** S.retry++) * (0.8 + Math.random() * 0.4);
    S.retryTimer = setTimeout(() => {
      S.retryTimer = null;
      if (shouldStayConnected()) connect();
    }, delay);
  }

  /** Buang koneksi yang macet tanpa menunggu browser menyadarinya sendiri, yang bisa makan beberapa menit. */
  function dropSocket(now) {
    const ws = S.ws;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(); } catch { /* abaikan */ }
    lostSocket();
    requeueRecent();
    if (!shouldStayConnected()) return;
    if (now) {
      S.retry = 0;
      connect();
    } else {
      scheduleReconnect();
    }
  }

  /** Tutup koneksi saat aplikasi tidak dipakai supaya HP benar-benar diam. Panggilan masuk datang lewat notifikasi. */
  function disconnect() {
    if (native) native.stayConnected(false);
    clearTimeout(S.retryTimer);
    S.retryTimer = null;
    const ws = S.ws;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(1000, 'idle'); } catch { /* abaikan */ }
    }
    lostSocket();
    bannerClear();
  }

  function startPing() {
    stopPing();
    S.pingTimer = setInterval(() => ping(6000), 20_000);
  }

  function stopPing() {
    clearInterval(S.pingTimer);
    clearTimeout(S.pongTimer);
    S.pingTimer = S.pongTimer = null;
  }

  /** Koneksi bisa mati diam-diam (pindah jaringan, HP tidur). Tidak ada balasan dalam `wait` ms: ganti koneksi. */
  function ping(wait) {
    const ws = S.ws;
    if (!ws || !S.authed || S.pongTimer) return;
    const at = Date.now();
    try {
      ws.send('{"type":"ping"}');
    } catch {
      dropSocket(true);
      return;
    }
    S.pongTimer = setTimeout(() => {
      S.pongTimer = null;
      if (S.ws === ws && S.lastRx < at) dropSocket(true);
    }, wait);
  }

  /** Dipanggil saat ada tanda jaringan berubah: pastikan koneksi ke server masih hidup. */
  function probe() {
    if (!shouldStayConnected()) return;
    if (!S.ws) {
      S.retry = 0;
      clearTimeout(S.retryTimer);
      S.retryTimer = null;
      connect();
    } else if (!S.authed) {
      if (Date.now() - S.connectAt > 3000) dropSocket(true);
    } else {
      ping(4000);
    }
  }

  function send(m) {
    const ws = S.ws;
    if (ws && S.authed && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(m));
        if (RESENDABLE.has(m.type)) {
          const now = Date.now();
          sentLog.push({ m, t: now });
          while (sentLog.length && (sentLog.length > 200 || now - sentLog[0].t > 30_000)) sentLog.shift();
        }
        return true;
      } catch { /* masuk antrean */ }
    }
    if (QUEUEABLE.has(m.type)) {
      S.outbox.push({ m, t: Date.now() });
      if (S.outbox.length > 300) S.outbox.shift();
    }
    return false;
  }

  function flushOutbox() {
    const q = S.outbox.splice(0);
    for (const { m, t } of q) if (Date.now() - t < 30_000) send(m);
  }

  /** Pesan yang dikirim setelah balasan terakhir dari server mungkin ikut hilang: kirim ulang nanti. */
  function requeueRecent() {
    const since = S.lastRx - 2000;
    const again = sentLog.filter((x) => x.t >= since);
    sentLog.length = 0;
    if (again.length) S.outbox = again.concat(S.outbox);
  }

  function handle(m) {
    switch (m.type) {
      case 'welcome': return onWelcome(m);
      case 'pong':
        clearTimeout(S.pongTimer);
        S.pongTimer = null;
        return undefined;
      case 'error': return onServerError(m);
      case 'peers': return onPeers(m);
      case 'friend-result': return onFriendResult(m);
      case 'invite': return onInvite(m);
      case 'invite-status': return onInviteStatus(m);
      case 'ringing': return onRinging(m);
      case 'cancel': return onCancel(m);
      case 'reject':
      case 'busy': return onDeclined(m);
      case 'room': return onRoom(m);
      case 'ended': return onEnded(m);
      case 'peer-joined': return onPeerJoined(m);
      case 'peer-left': return onPeerLeft(m.callId, m.id);
      case 'bye': return onPeerLeft(m.callId, m.from);
      case 'signal': return queueSignal(m);
      case 'media': return onMedia(m);
      case 'ice': return setIceServers(m.iceServers);
      default: return undefined;
    }
  }

  function onWelcome(m) {
    S.authed = true;
    S.retry = 0;
    S.conn = 'online';
    clearTimeout(S.connectTimer);
    setIceServers(m.iceServers);
    S.vapidKey = m.vapidPublicKey || null;
    S.bootId = m.bootId || null;
    S.serverNote = '';
    if (m.me) setMe(m.me);
    bannerClear();
    startPing();

    const c = S.call;
    if (c && c.joined) {
      if (c.joinBoot && c.joinBoot !== S.bootId) {
        // Server baru dinyalakan ulang dan lupa panggilan ini. Koneksi antar perangkat masih jalan:
        // cukup daftarkan ulang tanpa mengulang negosiasi.
        send({ type: 'join', callId: c.id, restore: true });
      } else {
        // Server sudah melepas kita dari panggilan (putus terlalu lama): sinyal lama tidak berguna lagi.
        if (c.joinBoot && m.callId !== c.id) S.outbox = S.outbox.filter((x) => x.m.type !== 'signal' && x.m.type !== 'media');
        send({ type: 'join', callId: c.id, create: c.isCaller && !c.joinBoot });
      }
    }
    flushOutbox();
    syncPush();
  }

  function onServerError(m) {
    if (m.code === 'bad-token') {
      bannerClear();
      signOut(m.message || 'Sesi berakhir. Masuk lagi dengan Google.');
    } else if (m.code === 'not-configured') {
      S.serverNote = m.message || '';
    } else if (m.code === 'not-ready') {
      // Server baru menyala dan masih memuat data: tersambung lagi otomatis.
    } else if (m.code === 'room-full') {
      if (S.call && S.call.id === m.callId) endCall(m.message || 'Panggilan penuh');
    } else if (m.message) {
      toast(m.message);
    }
  }

  function setMe(me) {
    if (me.email && me.email !== S.email) {
      S.email = me.email;
      store.set('email', S.email);
      if (!$('#home').hidden) $('#meName').textContent = S.email;
    }
    if (me.name && me.name !== S.name) {
      S.name = me.name;
      store.set('name', S.name);
      const f = $('#nameField');
      if (document.activeElement !== f) f.value = S.name;
    }
  }

  function onPeers(m) {
    if (m.me) setMe(m.me);
    S.peers = (Array.isArray(m.list) ? m.list : [])
      .map((p) => ({ id: p.id, name: p.name, online: !!p.online, push: !!p.push, inCall: !!p.inCall }));
    S.requests = Array.isArray(m.incoming) ? m.incoming : [];
    S.outgoing = Array.isArray(m.outgoing) ? m.outgoing : [];
    S.peersLoaded = true;
    store.set('peers', S.peers.map((p) => ({ id: p.id, name: p.name, push: p.push })));
    renderPeers();
    if (S.contact && !$('#contactSheet').hidden) renderContact();
    if (S.call) renderCall();
  }

  // ---------------------------------------------------------------------------
  // Notifikasi (Web Push)
  // ---------------------------------------------------------------------------
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  function urlB64ToUint8(b64) {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (ch) => ch.charCodeAt(0));
  }

  async function subscribePush() {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub && store.get('vapid', null) !== S.vapidKey) {
      await sub.unsubscribe().catch(() => {});
      sub = null;
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(S.vapidKey) });
    store.set('vapid', S.vapidKey);
    send({ type: 'push-sub', sub: sub.toJSON() });
  }

  async function syncPush() {
    if (pushSupported() && Notification.permission === 'granted' && S.vapidKey) {
      try { await subscribePush(); } catch (e) { console.warn('[push]', e); }
    }
    renderPushState();
  }

  async function enablePush() {
    if (!pushSupported()) {
      toast(IS_IOS && !STANDALONE ? 'Di iPhone, pasang VCall ke Layar Utama dulu, lalu buka dari ikonnya' : 'Browser ini tidak mendukung notifikasi');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      renderPushState();
      toast('Izin notifikasi tidak diberikan');
      return;
    }
    if (!S.vapidKey) {
      renderPushState();
      toast('Belum terhubung ke server. Notifikasi aktif otomatis setelah tersambung.');
      return;
    }
    try {
      await subscribePush();
      toast('Notifikasi aktif');
    } catch (e) {
      console.warn('[push]', e);
      toast('Notifikasi gagal dinyalakan. Coba lagi nanti.');
    }
    renderPushState();
  }

  function renderPushState() {
    let text;
    let canEnable = false;
    if (!pushSupported()) {
      text = IS_IOS && !STANDALONE ? 'Pasang VCall ke Layar Utama dulu.' : 'Browser ini tidak mendukung notifikasi.';
    } else if (Notification.permission === 'granted') {
      text = 'Aktif. Panggilan tetap masuk saat VCall ditutup.';
    } else if (Notification.permission === 'denied') {
      text = 'Diblokir. Izinkan notifikasi untuk VCall di pengaturan HP.';
    } else {
      text = 'Belum aktif.';
      canEnable = true;
    }
    $('#pushState').textContent = text;
    $('#pushBtn2').hidden = !canEnable;
    $('#pushCard').hidden = !canEnable;
  }

  /** Daftar STUN/TURN dari server: saat tersambung, lalu tiap 12 jam karena kredensial TURN punya masa berlaku. */
  function setIceServers(list) {
    if (Array.isArray(list) && list.length) S.iceServers = list;
    S.iceKnown = true;
    if (S.turnTest !== 'running') S.turnTest = null;
    if (!$('#settingsSheet').hidden) renderTurnState();
  }

  /** Tanpa TURN, panggilan lewat data seluler sering berhenti di "Menghubungkan…": tampilkan supaya mudah dicek. */
  function renderTurnState() {
    const box = $('#turnState');
    const b = $('#turnTestBtn');
    if (!box || !b) return; // index.html lama dari cache, app.js baru dari jaringan
    const t = S.turnTest;
    let text;
    if (!S.iceKnown) text = 'Menunggu tersambung ke server.';
    else if (!hasTurn()) text = 'Belum diatur di server. Panggilan lewat data seluler bisa gagal tersambung.';
    else if (t === 'running') text = 'Menguji…';
    else if (t === 'ok') text = 'Berfungsi di jaringan ini.';
    else if (t === 'fail') text = 'Tidak bisa dihubungi dari jaringan ini. Periksa pengaturan TURN di server.';
    else text = 'Aktif. Bila jaringan memblokir sambungan langsung, panggilan lewat jalur ini.';
    box.textContent = text;
    b.hidden = !S.iceKnown || !hasTurn();
    b.disabled = t === 'running';
  }

  /**
   * Uji dari HP ini: minta alamat relay ke server TURN, tanpa menelepon siapa pun. Berhasil berarti kredensial benar dan
   * jaringan ini tidak memblokir jalurnya.
   */
  async function testTurn() {
    if (S.turnTest === 'running') return;
    S.turnTest = 'running';
    renderTurnState();
    let ok = false;
    let pc = null;
    try {
      pc = new RTCPeerConnection({ iceServers: S.iceServers, iceTransportPolicy: 'relay' });
      pc.createDataChannel('uji');
      const found = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 10_000);
        pc.onicecandidate = (e) => {
          const cand = e.candidate;
          const relay = !!cand && (cand.type === 'relay' || /\btyp relay\b/.test(cand.candidate));
          if (cand && !relay) return;
          clearTimeout(timer);
          resolve(relay); // tanpa kandidat relay sampai pengumpulan selesai: gagal
        };
      });
      await pc.setLocalDescription(await pc.createOffer());
      ok = await found;
    } catch (e) {
      console.warn('[turn]', e);
    } finally {
      if (pc) pc.close();
    }
    S.turnTest = ok ? 'ok' : 'fail';
    renderTurnState();
  }

  /** Tutup notifikasi yang berdering. Notifikasi panggilan tak terjawab dibiarkan sampai dibaca. */
  function closeCallNotifications() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.getRegistration()
      .then((r) => r && r.getNotifications({ tag: 'vcall-call' }))
      .then((list) => list && list.forEach((n) => { if (!n.data || n.data.kind !== 'missed') n.close(); }))
      .catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Nada dering dan nada sambung. Disintesis langsung dengan Web Audio: tanpa file audio dan tanpa lagu berhak cipta.
  // ---------------------------------------------------------------------------
  let AC = null;
  let BUS = null;
  let toneTimer = null;
  let vibTimer = null;
  let preview = null; // { gain, timer } selama contoh nada dering diputar di Pengaturan
  let waitTimer = null; // bip pelan panggilan menunggu, terpisah dari nada dering biasa

  function unlockAudio() {
    try {
      if (!AC) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        AC = new Ctx();
      }
      if (AC.state === 'suspended') AC.resume().catch(() => {});
    } catch { /* abaikan */ }
  }

  /** Rantai akhir nada dering: kompresor lalu penguat, supaya keras di speaker HP yang kecil tanpa pecah.
   *  Penguatnya diukur: puncak tiap nada dering sekitar -1 dBFS, sekitar 16 dB lebih keras dari bip versi lama. */
  const RING_GAIN = 2.5;
  function makeRingBus(ctx) {
    const input = ctx.createDynamicsCompressor();
    input.threshold.value = -26;
    input.knee.value = 6;
    input.ratio.value = 12;
    input.attack.value = 0.002;
    input.release.value = 0.12;
    const out = ctx.createGain();
    out.gain.value = RING_GAIN;
    input.connect(out);
    out.connect(ctx.destination);
    return { input, out };
  }

  /** Jalur ke rantai keras-suara, dengan level akhir sesuai nada dering yang diputar. */
  function ringBus(level = 1) {
    if (!BUS || BUS.input.context !== AC) BUS = makeRingBus(AC);
    BUS.out.gain.value = RING_GAIN * level;
    return BUS.input;
  }

  /** Satu nada dengan awal dan akhir yang halus (tanpa bunyi "klik"). */
  function tone(ctx, out, freq, at, dur, vol, type = 'sine') {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, at);
    g.gain.linearRampToValueAtTime(vol, at + 0.01);
    g.gain.setValueAtTime(vol, at + dur - 0.02);
    g.gain.linearRampToValueAtTime(0, at + dur);
    g.connect(out);
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.value = freq;
    o.connect(g);
    o.start(at);
    o.stop(at + dur + 0.02);
  }

  /** Klasik: "kring-kring" telepon rumah. Nadanya bergantian cepat antara dua frekuensi seperti bel telepon. */
  function ringKlasik(ctx, out, t) {
    const STEP = 1 / 32; // 16 kali bergetar per detik
    for (const start of [0, 0.6]) {
      const at = t + start;
      const dur = 0.42;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(0.5, at + 0.01);
      g.gain.setValueAtTime(0.5, at + dur - 0.02);
      g.gain.linearRampToValueAtTime(0, at + dur);
      const soft = ctx.createBiquadFilter();
      soft.type = 'lowpass';
      soft.frequency.value = 4500;
      soft.connect(g);
      g.connect(out);
      for (const [type, vol] of [['triangle', 1], ['square', 0.3]]) {
        const o = ctx.createOscillator();
        const og = ctx.createGain();
        o.type = type;
        og.gain.value = vol;
        for (let i = 0; i * STEP < dur; i++) o.frequency.setValueAtTime(i % 2 ? 1400 : 1100, at + i * STEP);
        o.connect(og);
        og.connect(soft);
        o.start(at);
        o.stop(at + dur + 0.02);
      }
    }
  }

  /** Bilah marimba: nada dasar ditambah nada atas (4x) yang cepat hilang. */
  function mallet(ctx, out, freq, at, vol) {
    for (const [mul, v, decay] of [[1, vol, 0.55], [3.93, vol * 0.3, 0.1]]) {
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(v, at + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, at + decay);
      g.connect(out);
      const o = ctx.createOscillator();
      o.frequency.value = freq * mul;
      o.connect(g);
      o.start(at);
      o.stop(at + decay + 0.02);
    }
  }

  /** Marimba: dua frase pendek yang naik (G, B, D, G). */
  function ringMarimba(ctx, out, t) {
    const notes = [[0, 784], [0.17, 988], [0.34, 1175], [0.51, 988], [0.9, 784], [1.07, 988], [1.24, 1175], [1.41, 1568]];
    for (const [at, f] of notes) mallet(ctx, out, f, t + at, 0.5);
  }

  /** Digital: bip pendek bernada tinggi. */
  function ringDigital(ctx, out, t) {
    for (const [at, f] of [[0, 1320], [0.14, 1760], [0.28, 1320], [0.42, 1760], [0.9, 1320], [1.04, 1760], [1.18, 1320], [1.32, 1760]]) {
      tone(ctx, out, f, t + at, 0.11, 0.45, 'triangle');
    }
  }

  const RINGTONES = {
    klasik: { label: 'Klasik', desc: 'Kring-kring seperti telepon rumah', period: 3000, level: 1, play: ringKlasik },
    marimba: { label: 'Marimba', desc: 'Lembut dan bernada', period: 2800, level: 0.84, play: ringMarimba },
    digital: { label: 'Digital', desc: 'Bip pendek bernada tinggi', period: 2500, level: 1, play: ringDigital },
  };

  function ringtoneName() {
    const n = store.get('ringtone', 'klasik');
    return RINGTONES[n] ? n : 'klasik';
  }

  function clearTone() {
    clearInterval(toneTimer);
    toneTimer = null;
    clearInterval(vibTimer);
    vibTimer = null;
    try { if (navigator.vibrate) navigator.vibrate(0); } catch { /* abaikan */ }
  }

  function startTone(play, period) {
    clearTone();
    stopPreview();
    unlockAudio();
    const run = () => { if (AC && AC.state === 'running') play(); };
    if (AC && AC.state !== 'running') AC.resume().then(run).catch(() => {});
    else run();
    toneTimer = setInterval(run, period);
  }

  /** Nada sambung seperti telepon di Indonesia: 425 Hz, bunyi 1 detik, jeda 4 detik. */
  function startRingback() {
    startTone(() => tone(AC, AC.destination, 425, AC.currentTime + 0.05, 1.0, 0.12), 5000);
  }

  function startRingtone() {
    const r = RINGTONES[ringtoneName()];
    startTone(() => r.play(AC, ringBus(r.level), AC.currentTime + 0.05), r.period);
    if (navigator.vibrate) {
      const v = () => { try { navigator.vibrate([900, 500, 900]); } catch { /* butuh sentuhan dulu */ } };
      v();
      vibTimer = setInterval(v, r.period);
    }
  }

  /** Contoh nada dering di Pengaturan: diputar sekali, berhenti bila contoh lain dipilih. */
  function previewRingtone(name) {
    const r = RINGTONES[name];
    if (!r || toneTimer) return; // sedang berdering sungguhan
    stopPreview();
    unlockAudio();
    if (!AC) return;
    const gain = AC.createGain();
    gain.connect(ringBus(r.level));
    const p = (preview = { gain, timer: null });
    const go = () => { if (preview === p) r.play(AC, gain, AC.currentTime + 0.05); };
    if (AC.state !== 'running') AC.resume().then(go).catch(() => {});
    else go();
    p.timer = setTimeout(() => { if (preview === p) stopPreview(); }, r.period);
  }

  function stopPreview() {
    const p = preview;
    if (!p) return;
    preview = null;
    clearTimeout(p.timer);
    try { p.gain.disconnect(); } catch { /* abaikan */ }
    if (!toneTimer && AC && AC.state === 'running') AC.suspend().catch(() => {});
  }

  function stopTone() {
    clearTone();
    // Mesin audio yang menyala ikut menguras baterai: istirahatkan saat tidak dipakai.
    if (!preview && !waitTimer && AC && AC.state === 'running') AC.suspend().catch(() => {});
  }

  /** Bip pelan panggilan menunggu, seperti WhatsApp: dua nada pendek, diulang tiap 4 detik. Pelan
   *  supaya tidak menutupi suara lawan bicara yang sedang ditelepon. */
  function startWaitTone() {
    stopWaitTone();
    unlockAudio();
    const beep = () => {
      if (!AC || AC.state !== 'running') return;
      const t = AC.currentTime + 0.05;
      tone(AC, AC.destination, 440, t, 0.18, 0.07);
      tone(AC, AC.destination, 440, t + 0.3, 0.18, 0.07);
    };
    const run = () => { if (S.waiting) beep(); };
    if (AC && AC.state !== 'running') AC.resume().then(run).catch(() => {});
    else run();
    waitTimer = setInterval(run, 4000);
    if (navigator.vibrate) { try { navigator.vibrate([120, 120, 120]); } catch { /* butuh sentuhan dulu */ } }
  }

  function stopWaitTone() {
    clearInterval(waitTimer);
    waitTimer = null;
    if (!preview && !toneTimer && AC && AC.state === 'running') AC.suspend().catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Kamera dan mikrofon
  // ---------------------------------------------------------------------------
  function videoConstraints(quality) {
    const p = PROFILES[quality];
    return { facingMode: S.facing, width: { ideal: p.w }, height: { ideal: p.h }, frameRate: { ideal: p.fps, max: p.fps } };
  }

  const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  const gum = (c) => navigator.mediaDevices.getUserMedia(c);

  async function getStream(c) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const e = new Error('no-media');
      e.name = 'NoMediaDevices';
      throw e;
    }
    if (!c.camOn) return gum({ audio: AUDIO });
    try {
      return await gum({ audio: AUDIO, video: videoConstraints(c.quality) });
    } catch (e) {
      if (e.name === 'NotAllowedError' || e.name === 'SecurityError') {
        // Izin kamera ditolak tapi mic mungkin diizinkan: lanjut tanpa video.
        const s = await gum({ audio: AUDIO }).catch(() => { throw e; });
        c.camOn = false;
        toast('Izin kamera ditolak. Panggilan lanjut tanpa video');
        return s;
      }
      try {
        return await gum({ audio: AUDIO, video: { facingMode: S.facing } });
      } catch {
        c.camOn = false;
        toast('Kamera tidak bisa dibuka. Panggilan lanjut tanpa video');
        return gum({ audio: AUDIO });
      }
    }
  }

  /** Buka kamera dan mic untuk panggilan c. Hasil false: panggilan sudah selesai sebelum izin diberikan. */
  async function openMedia(c) {
    const stream = await getStream(c);
    if (S.call !== c) {
      stream.getTracks().forEach((t) => t.stop());
      return false;
    }
    S.local = stream;
    showLocal();
    return true;
  }

  function mediaErrorText(e) {
    if (e && e.name === 'NoMediaDevices') return 'Kamera tidak bisa dibuka. Buka VCall lewat alamat https.';
    if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) return 'Izin kamera dan mikrofon ditolak. Izinkan di pengaturan browser, lalu coba lagi.';
    if (e && e.name === 'NotFoundError') return 'Kamera atau mikrofon tidak ditemukan';
    if (e && e.name === 'NotReadableError') return 'Kamera atau mikrofon sedang dipakai aplikasi lain';
    return 'Kamera atau mikrofon tidak bisa dibuka';
  }

  function stopLocal() {
    if (S.local) S.local.getTracks().forEach((t) => t.stop());
    S.local = null;
    const v = $('#localVideo');
    v.srcObject = null;
    v.hidden = true;
  }

  function showLocal() {
    const v = $('#localVideo');
    const track = S.local && S.local.getVideoTracks()[0];
    if (!track) {
      if (v.srcObject) v.srcObject = null;
      v.hidden = true;
      return;
    }
    v.hidden = false;
    if (!v.srcObject || v.srcObject.getVideoTracks()[0] !== track) v.srcObject = new MediaStream([track]);
    v.classList.toggle('mirror', S.facing === 'user');
    if (v.paused) v.play().catch(() => {});
  }

  async function startVideoTrack() {
    const c = S.call;
    const s = await gum({ video: videoConstraints(c.quality) });
    const track = s.getVideoTracks()[0];
    if (S.call !== c || !S.local) {
      track.stop();
      return;
    }
    for (const old of S.local.getVideoTracks()) {
      old.stop();
      S.local.removeTrack(old);
    }
    S.local.addTrack(track);
    showLocal();
    for (const p of c.peers.values()) {
      if (p.videoTx) await p.videoTx.sender.replaceTrack(track).catch(() => {});
      applySenderParams(p);
    }
  }

  function stopVideoTrack() {
    const c = S.call;
    if (S.local) {
      for (const t of S.local.getVideoTracks()) {
        t.stop(); // lampu kamera benar-benar mati: hemat daya
        S.local.removeTrack(t);
      }
    }
    if (c) for (const p of c.peers.values()) if (p.videoTx) p.videoTx.sender.replaceTrack(null).catch(() => {});
    showLocal();
  }

  // ---------------------------------------------------------------------------
  // Memulai dan menerima panggilan
  // ---------------------------------------------------------------------------
  function newCall(id, video, isCaller) {
    return {
      id,
      video, // jenis panggilan: video atau suara
      isCaller,
      joined: false,
      joinBoot: null, // bootId server saat ruang panggilan terakhir dikonfirmasi
      roomTimer: null,
      quality: S.quality,
      peers: new Map(), // id -> koneksi WebRTC
      invited: new Map(), // id -> { name, status, timer, retry }
      targets: [],
      callerId: null,
      callerUser: null,
      callerName: '',
      micOn: true,
      camOn: video,
      hiddenPaused: false,
      swapped: false, // true: kamera sendiri tampil besar, lawan bicara di jendela kecil
      startedAt: 0,
      timers: [],
      cpuStrikes: 0,
    };
  }

  async function checkBattery(c) {
    try {
      if (!navigator.getBattery) return; // hanya Android
      const b = await navigator.getBattery();
      if (b.level <= 0.2 && !b.charging && c.quality !== 'eco') {
        c.quality = 'eco';
        toast('Baterai lemah. Kualitas diatur ke Hemat.');
      }
    } catch { /* abaikan */ }
  }

  async function startCall(ids, video) {
    if (S.call || S.incoming) return;
    ids = ids.filter((id) => S.peers.some((p) => p.id === id));
    if (!ids.length) return;
    if (S.conn !== 'online' && S.offlineSince && Date.now() - S.offlineSince > 6000) {
      toast('Tidak terhubung ke server. Coba lagi sebentar lagi');
      probe();
      return;
    }
    unlockAudio();
    const c = (S.call = newCall(newId(), video, true));
    c.targets = ids;
    showCall();
    await checkBattery(c);
    try {
      if (!(await openMedia(c))) return;
    } catch (e) {
      if (S.call === c) endCall(mediaErrorText(e));
      return;
    }
    joinCall(c);
    for (const id of ids) inviteTo(id);
    startRingback();
  }

  function joinCall(c) {
    c.joined = true;
    // Tidak masuk antrean: bila belum tersambung, onWelcome yang mengirimnya.
    send({ type: 'join', callId: c.id, create: c.isCaller });
    c.roomTimer = setTimeout(() => {
      if (S.call === c && !c.joinBoot) endCall('Tidak bisa terhubung ke server. Periksa internet, lalu coba lagi.');
    }, 15_000);
    acquireWakeLock();
    startCallTimers(c);
    renderCall();
  }

  function inviteTo(id) {
    const c = S.call;
    if (!c || c.peers.has(id) || c.invited.has(id)) return;
    const inv = { name: nameFor(id), status: 'Memanggil…', acked: false, timer: null, retry: null };
    inv.timer = setTimeout(() => noAnswer(id), 45_000);
    c.invited.set(id, inv);
    send({ type: 'invite', to: id, callId: c.id, video: c.video });
    // Server tidak mengonfirmasi undangan (pesan hilang di jalan): kirim sekali lagi.
    inv.retry = setTimeout(() => {
      if (S.call === c && c.invited.get(id) === inv && !inv.acked && S.authed) send({ type: 'invite', to: id, callId: c.id, video: c.video });
    }, 6000);
    renderCall();
  }

  function forgetInvite(c, id) {
    const inv = c.invited.get(id);
    if (!inv) return null;
    clearTimeout(inv.timer);
    clearTimeout(inv.retry);
    c.invited.delete(id);
    return inv;
  }

  function noAnswer(id) {
    const c = S.call;
    const inv = c && forgetInvite(c, id);
    if (!inv) return;
    send({ type: 'cancel', to: id, callId: c.id });
    const msg = inv.name + ' tidak menjawab';
    if (c.peers.size || c.invited.size) toast(msg);
    maybeEnd(msg);
  }

  function maybeEnd(reason) {
    const c = S.call;
    if (!c) return;
    if (c.peers.size === 0 && c.invited.size === 0) endCall(reason);
    else renderCall();
  }

  function onInviteStatus(m) {
    const c = S.call;
    const inv = c && c.id === m.callId && c.invited.get(m.to);
    if (!inv) return;
    inv.acked = true;
    if (m.status === 'unreachable') {
      forgetInvite(c, m.to);
      const msg = `${inv.name} tidak bisa ditelepon. Notifikasinya belum aktif.`;
      if (c.peers.size || c.invited.size) toast(msg);
      maybeEnd(msg);
      return;
    }
    renderCall();
  }

  function onRinging(m) {
    const c = S.call;
    const inv = c && c.id === m.callId && c.invited.get(m.user || m.from);
    if (!inv) return;
    inv.acked = true;
    inv.status = 'Berdering…';
    renderCall();
  }

  function onDeclined(m) {
    const c = S.call;
    const inv = c && c.id === m.callId && forgetInvite(c, m.user || m.from);
    if (!inv) return;
    let msg = inv.name + ' menolak panggilan';
    if (m.type === 'busy') msg = inv.name + ' sedang di panggilan lain';
    else if (m.reason === 'media') msg = inv.name + ' tidak bisa membuka kamera atau mikrofon';
    if (c.peers.size || c.invited.size) toast(msg);
    maybeEnd(msg);
  }

  function onInvite(m) {
    if (S.call) {
      if (S.call.id === m.callId) return;
      onWaitingInvite(m);
      return;
    }
    if (S.incoming) {
      // Undangan yang sama dikirim ulang: cukup konfirmasi lagi bahwa HP ini berdering.
      send({ type: S.incoming.callId === m.callId ? 'ringing' : 'busy', to: m.from, callId: m.callId });
      return;
    }
    const inc = (S.incoming = {
      callId: m.callId,
      from: m.from, // perangkat pemanggil
      user: m.user || null, // email pemanggil
      fromName: m.fromName || 'Seseorang',
      video: !!m.video,
      withVideo: true,
      token: m.token || '', // untuk tombol Jawab dan Tolak di notifikasi
      timer: null,
      notified: false,
      notifyTimer: null,
    });
    send({ type: 'ringing', to: m.from, callId: m.callId });
    closeCallNotifications();
    closeSheet(openSheetEl());

    paintAvatar($('#inAvatar'), inc.fromName, inc.user || inc.from);
    $('#inName').textContent = inc.fromName;
    $('#inKind').textContent = inc.video ? 'Panggilan video masuk' : 'Panggilan suara masuk';
    $('#inVideoToggle').hidden = !inc.video;
    renderIncoming();
    show('incoming');
    const auto = S.autoAnswer;
    S.autoAnswer = null;
    if (auto && auto.callId === inc.callId && Date.now() - auto.at < 60_000) {
      acceptIncoming();
      return;
    }
    startRingtone();
    if (document.visibilityState === 'hidden') ringInBackground(inc);
    inc.timer = setTimeout(() => {
      if (S.incoming !== inc) return;
      stopIncoming('missed');
      toast('Panggilan tak terjawab dari ' + inc.fromName);
    }, 50_000);
  }

  // ---------------------------------------------------------------------------
  // Panggilan menunggu: seseorang menelepon selagi panggilan lain masih jalan
  // ---------------------------------------------------------------------------

  /** Undangan yang datang saat sedang menelepon. Seperti WhatsApp: berdering pelan di atas panggilan
   *  yang sedang jalan, dengan pilihan Tolak atau Akhiri & jawab. Hanya satu yang bisa menunggu. */
  function onWaitingInvite(m) {
    const w = S.waiting;
    if (w) {
      // Undangan yang sama dikirim ulang: cukup konfirmasi lagi bahwa HP ini berdering.
      send({ type: w.callId === m.callId ? 'ringing' : 'busy', to: m.from, callId: m.callId });
      return;
    }
    const wait = (S.waiting = {
      callId: m.callId,
      from: m.from,
      user: m.user || null,
      fromName: m.fromName || 'Seseorang',
      video: !!m.video,
      token: m.token || '',
      timer: null,
    });
    send({ type: 'ringing', to: m.from, callId: m.callId });
    renderWaiting();
    startWaitTone();
    wait.timer = setTimeout(() => {
      if (S.waiting !== wait) return;
      stopWaiting();
      toast('Panggilan tak terjawab dari ' + wait.fromName);
    }, 50_000);
  }

  function renderWaiting() {
    const w = S.waiting;
    const bar = $('#waitBar');
    if (!bar) return;
    const on = !!w && !!S.call;
    bar.hidden = !on;
    // Jendela kecil di pojok bawah naik sedikit supaya tidak tertutup pita ini.
    $('#call').classList.toggle('waitshown', on);
    if (!w) return;
    paintAvatar($('#waitAvatar'), w.fromName, w.user || w.from);
    $('#waitName').textContent = w.fromName;
    $('#waitKind').textContent = w.video ? 'Panggilan video menunggu' : 'Panggilan suara menunggu';
  }

  /** Berhenti menunggu tanpa mengirim apa pun (dibatalkan pemanggil, atau tak terjawab). */
  function stopWaiting() {
    const w = S.waiting;
    if (!w) return;
    clearTimeout(w.timer);
    S.waiting = null;
    stopWaitTone();
    renderWaiting();
  }

  function declineWaiting() {
    const w = S.waiting;
    if (!w) return;
    send({ type: 'reject', to: w.from, callId: w.callId });
    stopWaiting();
  }

  /** Akhiri & jawab: panggilan yang sedang jalan ditutup, lalu yang menunggu diangkat. */
  function acceptWaiting() {
    const w = S.waiting;
    if (!w || !S.call) return;
    clearTimeout(w.timer);
    S.waiting = null;
    stopWaitTone();
    renderWaiting();
    endCall(null, true);
    S.incoming = {
      callId: w.callId,
      from: w.from,
      user: w.user,
      fromName: w.fromName,
      video: w.video,
      withVideo: true,
      token: w.token,
      timer: null,
      notified: false,
      notifyTimer: null,
    };
    acceptIncoming();
  }

  /** Panggilan yang sedang jalan selesai sementara yang kedua masih berdering: pindahkan ke layar
   *  panggilan masuk, lengkap dengan nada dering biasa, supaya masih bisa dijawab. */
  function promoteWaiting() {
    const w = S.waiting;
    if (!w || S.call || S.incoming) return;
    clearTimeout(w.timer);
    S.waiting = null;
    stopWaitTone();
    renderWaiting();
    onInvite({ type: 'invite', callId: w.callId, from: w.from, user: w.user, fromName: w.fromName, video: w.video, token: w.token });
  }

  /** VCall terbuka tapi tertutup aplikasi lain: munculkan notifikasi panggilan dengan tombol Jawab dan Tolak.
   *  Di Android diulang supaya terus berbunyi dan muncul lagi di atas aplikasi lain, seperti dari server. */
  function ringInBackground(inc) {
    if (inc.notified) return;
    inc.notified = true;
    const once = () => {
      if (S.incoming !== inc || document.visibilityState === 'visible') {
        clearInterval(inc.notifyTimer);
        inc.notifyTimer = null;
        return;
      }
      notifyViaWorker({ type: 'invite', callId: inc.callId, fromName: inc.fromName, video: inc.video, token: inc.token, device: S.id });
    };
    once();
    if (!IS_IOS) inc.notifyTimer = setInterval(once, RING_NOTIFY_MS);
  }

  /** Notifikasi dibuat oleh service worker, sama persis dengan notifikasi dari server. Pesan dikirim langsung
   *  (tanpa menunggu) karena iPhone membekukan halaman beberapa saat setelah pindah aplikasi. */
  async function notifyViaWorker(payload) {
    try {
      if (!('serviceWorker' in navigator) || !window.Notification || Notification.permission !== 'granted') return;
      const msg = { type: 'notify', payload };
      if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller.postMessage(msg);
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && reg.active) reg.active.postMessage(msg);
    } catch { /* abaikan */ }
  }

  /** Notifikasi diusap: diam, tapi panggilan masih bisa dijawab dari aplikasi. */
  function silenceIncoming() {
    const inc = S.incoming;
    if (!inc) return;
    clearInterval(inc.notifyTimer);
    inc.notifyTimer = null;
    stopTone();
  }

  function renderIncoming() {
    const inc = S.incoming;
    if (!inc) return;
    const video = inc.video && inc.withVideo;
    $('#inVideoIcon').setAttribute('href', inc.withVideo ? '#i-video-off' : '#i-video');
    $('#inVideoText').textContent = inc.withVideo ? 'Matikan video saya' : 'Nyalakan video saya';
    $('#acceptIcon').setAttribute('href', video ? '#i-video' : '#i-phone');
    $('#acceptBtn').setAttribute('aria-label', video ? 'Jawab dengan video' : 'Jawab tanpa video');
  }

  /** outcome: 'missed', 'answered' atau 'declined' (di perangkat lain), atau kosong (ditolak di sini). */
  function stopIncoming(outcome) {
    const inc = S.incoming;
    if (!inc) return;
    clearTimeout(inc.timer);
    clearInterval(inc.notifyTimer);
    S.incoming = null;
    stopTone();
    if (inc.notified && document.visibilityState === 'hidden' && outcome) {
      // Notifikasi yang berdering diganti (tag sama) dengan keterangan akhirnya.
      const base = { callId: inc.callId, fromName: inc.fromName, video: inc.video };
      notifyViaWorker(outcome === 'missed' ? { ...base, type: 'missed' } : { ...base, type: 'handled', how: outcome });
    } else {
      closeCallNotifications();
    }
    if (!S.call) showHome();
    if (!S.call && document.visibilityState === 'hidden') disconnect();
  }

  function declineIncoming() {
    const inc = S.incoming;
    if (!inc) return;
    send({ type: 'reject', to: inc.from, callId: inc.callId });
    stopIncoming();
  }

  async function acceptIncoming() {
    const inc = S.incoming;
    if (!inc) return;
    clearTimeout(inc.timer);
    clearInterval(inc.notifyTimer);
    closeCallNotifications();
    S.incoming = null;
    stopTone();
    unlockAudio();
    const c = (S.call = newCall(inc.callId, inc.video, false));
    c.camOn = inc.video && inc.withVideo;
    c.callerId = inc.from;
    c.callerUser = inc.user;
    c.callerName = inc.fromName;
    showCall();
    await checkBattery(c);
    try {
      if (!(await openMedia(c))) return;
    } catch (e) {
      send({ type: 'reject', to: inc.from, callId: inc.callId, reason: 'media' });
      if (S.call === c) endCall(mediaErrorText(e));
      return;
    }
    joinCall(c);
  }

  function onCancel(m) {
    if (S.waiting && S.waiting.callId === m.callId) {
      const name = S.waiting.fromName;
      stopWaiting();
      if (!m.reason) toast('Panggilan tak terjawab dari ' + name);
      return;
    }
    if (S.incoming && S.incoming.callId === m.callId) {
      const name = S.incoming.fromName;
      if (m.reason === 'declined') {
        stopIncoming(); // ditolak lewat tombol di notifikasi perangkat ini
      } else if (m.reason === 'elsewhere') {
        // Dijawab atau ditolak di perangkat lain milikmu: bukan panggilan tak terjawab.
        stopIncoming(m.how === 'declined' ? 'declined' : 'answered');
      } else {
        stopIncoming('missed');
        toast('Panggilan tak terjawab dari ' + name);
      }
      return;
    }
    const c = S.call;
    if (c && c.id === m.callId && !c.isCaller && c.peers.size === 0) endCall('Panggilan dibatalkan');
  }

  function onEnded(m) {
    if (S.call && S.call.id === m.callId) endCall('Panggilan sudah berakhir');
  }

  // ---------------------------------------------------------------------------
  // Ruang panggilan (mesh: tiap perangkat tersambung langsung ke tiap perangkat lain)
  // ---------------------------------------------------------------------------
  function onRoom(m) {
    const c = S.call;
    if (!c || c.id !== m.callId) {
      send({ type: 'leave', callId: m.callId });
      return;
    }
    c.joinBoot = S.bootId;
    clearTimeout(c.roomTimer);
    if (m.restored) {
      renderCall();
      return;
    }
    // Yang baru masuk yang membuat offer ke semua anggota lama: tidak ada tabrakan negosiasi.
    const members = m.members || [];
    for (const mem of members) if (m.fresh || !c.peers.has(mem.id)) createPeer(mem.id, mem.name, true, mem.user);
    if (!c.isCaller && !members.length && c.peers.size === 0) {
      endCall('Panggilan sudah berakhir');
      return;
    }
    renderCall();
  }

  function onPeerJoined(m) {
    const c = S.call;
    if (!c || c.id !== m.callId) return;
    createPeer(m.id, m.name, false, m.user);
    stopTone();
    renderCall();
  }

  function onPeerLeft(callId, id) {
    const c = S.call;
    if (!c || c.id !== callId) return;
    const p = c.peers.get(id);
    if (!p) return;
    closePeer(p);
    c.peers.delete(id);
    for (const q of c.peers.values()) applySenderParams(q);
    if (c.peers.size || c.invited.size) toast(p.name + ' keluar');
    maybeEnd('Panggilan berakhir');
  }

  function onMedia(m) {
    const c = S.call;
    const p = c && c.id === m.callId && c.peers.get(m.from);
    if (!p) return;
    p.video = !!m.video;
    p.audio = !!m.audio;
    p.paused = !!m.paused;
    updateTile(p);
    scheduleIdle();
  }

  function sendMedia(peer) {
    const c = S.call;
    if (!c) return;
    send({ type: 'media', to: peer.id, callId: c.id, video: c.camOn && !c.hiddenPaused, audio: c.micOn, paused: c.camOn && c.hiddenPaused });
  }

  function broadcastMedia() {
    const c = S.call;
    if (c) for (const p of c.peers.values()) if (p.connected) sendMedia(p);
  }

  // ---------------------------------------------------------------------------
  // WebRTC
  // ---------------------------------------------------------------------------
  function nameFor(email) {
    const p = S.peers.find((x) => x.id === email);
    if (p) return p.name;
    return typeof email === 'string' && email.includes('@') ? email.split('@')[0] : 'Teman';
  }

  const hasTurn = () => S.iceServers.some((s) => [].concat(s.urls || []).some((u) => /^turns?:/i.test(u)));

  function pcState(pc) {
    if (pc.connectionState) return pc.connectionState;
    const ice = pc.iceConnectionState;
    return ice === 'completed' ? 'connected' : ice;
  }

  /** id = perangkat lawan bicara, user = email pemiliknya. */
  function createPeer(id, name, offerer, user) {
    const c = S.call;
    const old = c.peers.get(id);
    if (old) closePeer(old);
    if (user) forgetInvite(c, user);

    const pc = new RTCPeerConnection({ iceServers: S.iceServers, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
    const peer = {
      id,
      user: user || null,
      name: name || nameFor(user),
      pc,
      offerer,
      stream: new MediaStream(),
      pending: [],
      makingOffer: false,
      connected: false, // pernah tersambung
      closed: false,
      video: c.video,
      audio: true,
      paused: false,
      audioTx: null,
      videoTx: null,
      discTimer: null,
      connTimer: null,
      attachTimer: null,
      failCount: 0,
      recoverAt: 0,
      prev: null,
      tile: null,
    };
    c.peers.set(id, peer);
    peer.tile = makeTile(peer);
    // Belum tersambung juga setelah 30 detik: jaringan memblokir koneksi langsung.
    peer.connTimer = setTimeout(() => { if (!peer.connected) dropPeer(peer); }, 30_000);

    pc.onicecandidate = (e) => {
      if (e.candidate && !peer.closed) sendSignal(peer, { candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate });
    };
    pc.ontrack = (e) => {
      const tracks = peer.stream.getTracks().filter((t) => t.kind !== e.track.kind);
      tracks.push(e.track);
      peer.stream = new MediaStream(tracks);
      e.track.onmute = e.track.onunmute = () => updateTile(peer);
      attachRemote(peer);
    };
    pc.onconnectionstatechange = () => onPcState(peer);
    pc.oniceconnectionstatechange = () => onPcState(peer);

    if (offerer) {
      peer.audioTx = pc.addTransceiver('audio', { direction: 'sendrecv' });
      // Selalu ada: kamera bisa dinyalakan kapan saja tanpa negosiasi ulang.
      peer.videoTx = pc.addTransceiver('video', { direction: 'sendrecv' });
      preferHardwareCodec(peer.videoTx);
      attachLocalTracks(peer).then(() => makeOffer(peer));
    }
    renderCall();
    return peer;
  }

  function closePeer(p) {
    p.closed = true;
    clearTimeout(p.discTimer);
    clearTimeout(p.connTimer);
    clearTimeout(p.attachTimer);
    try { p.pc.close(); } catch { /* abaikan */ }
    if (p.tile) p.tile.root.remove();
  }

  /** Menyerah pada satu perangkat; panggilan dengan perangkat lain tetap jalan. */
  function dropPeer(peer) {
    const c = S.call;
    if (!c || peer.closed || c.peers.get(peer.id) !== peer) return;
    closePeer(peer);
    c.peers.delete(peer.id);
    for (const q of c.peers.values()) applySenderParams(q);
    let msg = 'Koneksi ke ' + peer.name + ' terputus';
    if (!peer.connected) {
      msg = hasTurn()
        ? 'Gagal tersambung ke ' + peer.name
        : `Gagal tersambung ke ${peer.name}. Coba pakai Wi-Fi, atau aktifkan TURN di server.`;
    }
    if (c.peers.size || c.invited.size) toast(msg);
    maybeEnd(msg);
  }

  function sendSignal(peer, data) {
    const c = S.call;
    if (!c || peer.closed) return;
    send({ type: 'signal', to: peer.id, callId: c.id, data });
  }

  async function attachLocalTracks(peer) {
    const c = S.call;
    const a = (S.local && S.local.getAudioTracks()[0]) || null;
    const v = (c && c.camOn && !c.hiddenPaused && S.local && S.local.getVideoTracks()[0]) || null;
    if (peer.audioTx) await peer.audioTx.sender.replaceTrack(a).catch(() => {});
    if (peer.videoTx) await peer.videoTx.sender.replaceTrack(v).catch(() => {});
  }

  /**
   * H.264 di urutan pertama: di iPhone dan HP Snapdragon, H.264 dikerjakan chip hardware (dingin dan hemat).
   * VP8/VP9/AV1 di iPhone dikerjakan CPU, dan itulah sumber panas yang ingin dihindari.
   * Urutan hanya diubah, tidak ada yang dibuang: bila H.264 tidak tersedia, otomatis pakai VP8.
   */
  function preferHardwareCodec(t) {
    try {
      if (!t || typeof t.setCodecPreferences !== 'function' || !window.RTCRtpReceiver || !RTCRtpReceiver.getCapabilities) return;
      const recv = RTCRtpReceiver.getCapabilities('video');
      const sendCaps = window.RTCRtpSender && RTCRtpSender.getCapabilities ? RTCRtpSender.getCapabilities('video') : recv;
      if (!recv || !recv.codecs) return;
      const canSendH264 = !!(sendCaps && sendCaps.codecs.some((x) => /h264/i.test(x.mimeType)));
      const rank = (x) => {
        const mt = x.mimeType.toLowerCase();
        const fmtp = x.sdpFmtpLine || '';
        if (mt === 'video/h264' && canSendH264) {
          if (!/packetization-mode=1/.test(fmtp)) return 3;
          return /profile-level-id=42e0/i.test(fmtp) ? 0 : /profile-level-id=4200/i.test(fmtp) ? 1 : 2;
        }
        if (mt === 'video/vp8') return 4;
        if (mt === 'video/rtx' || mt === 'video/red' || mt === 'video/ulpfec' || mt.startsWith('video/flexfec')) return 9;
        return 6; // VP9, AV1, H.265: berat bila tanpa hardware
      };
      const codecs = recv.codecs.map((x, i) => ({ x, i })).sort((a, b) => rank(a.x) - rank(b.x) || a.i - b.i).map((o) => o.x);
      t.setCodecPreferences(codecs);
    } catch (e) {
      console.warn('[rtc] setCodecPreferences', e);
    }
  }

  /** Opus DTX: saat diam tidak ada paket suara yang dikirim, radio dan CPU lebih banyak istirahat. */
  function tuneSdp(sdp) {
    const m = sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
    if (!m) return sdp;
    const re = new RegExp('a=fmtp:' + m[1] + ' ([^\\r\\n]*)');
    return sdp.replace(re, (line, params) => (/usedtx=/.test(params) ? line : `a=fmtp:${m[1]} ${params};usedtx=1`));
  }

  async function makeOffer(peer, iceRestart) {
    if (peer.closed) return;
    try {
      peer.makingOffer = true;
      const offer = await peer.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (peer.closed) return;
      await peer.pc.setLocalDescription(offer);
      sendSignal(peer, { sdp: { type: 'offer', sdp: tuneSdp(peer.pc.localDescription.sdp) } });
    } catch (e) {
      console.warn('[rtc] offer', e);
    } finally {
      peer.makingOffer = false;
    }
  }

  function bindTransceivers(peer) {
    for (const t of peer.pc.getTransceivers()) {
      const kind = t.receiver && t.receiver.track && t.receiver.track.kind;
      if (kind === 'audio' && !peer.audioTx) peer.audioTx = t;
      else if (kind === 'video' && !peer.videoTx) {
        peer.videoTx = t;
        preferHardwareCodec(t);
      } else continue;
      try { t.direction = 'sendrecv'; } catch { /* abaikan */ }
    }
  }

  // Pesan sinyal diproses berurutan supaya offer, answer, dan ICE tidak saling mendahului.
  let sigChain = Promise.resolve();
  function queueSignal(m) {
    sigChain = sigChain.then(() => handleSignal(m)).catch((e) => console.warn('[rtc] signal', e));
  }

  const byeSent = new Set();
  async function handleSignal(m) {
    const c = S.call;
    const d = m.data || {};
    if (!c || c.id !== m.callId) {
      // Perangkat lain masih mengira kita di panggilan itu (mis. pesan "tutup" hilang saat server restart).
      const key = m.from + m.callId;
      if (d.sdp && d.sdp.type === 'offer' && !byeSent.has(key)) {
        byeSent.add(key);
        send({ type: 'bye', to: m.from, callId: m.callId });
      }
      return;
    }
    let peer = c.peers.get(m.from);
    if (!peer) {
      if (!d.sdp || d.sdp.type !== 'offer') return;
      peer = createPeer(m.from, m.fromName, false, m.user);
    }
    const pc = peer.pc;
    if (peer.closed) return;

    if (d.sdp) {
      if (d.sdp.type === 'offer') {
        const collision = peer.makingOffer || pc.signalingState !== 'stable';
        if (collision) {
          if (S.id > m.from) return; // pihak yang tidak mengalah mengabaikan offer yang bertabrakan
          await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
        }
        await pc.setRemoteDescription(d.sdp);
        if (!peer.audioTx || !peer.videoTx) bindTransceivers(peer);
        await attachLocalTracks(peer);
        await pc.setLocalDescription(await pc.createAnswer());
        sendSignal(peer, { sdp: { type: 'answer', sdp: tuneSdp(pc.localDescription.sdp) } });
      } else if (d.sdp.type === 'answer') {
        if (pc.signalingState !== 'have-local-offer') return;
        await pc.setRemoteDescription(d.sdp);
      }
      for (const cand of peer.pending.splice(0)) await pc.addIceCandidate(cand).catch(() => {});
      applySenderParams(peer);
    } else if (d.candidate) {
      if (!pc.remoteDescription) peer.pending.push(d.candidate);
      else await pc.addIceCandidate(d.candidate).catch(() => {});
    }
  }

  /** Batasi bitrate dan fps per koneksi. Di panggilan grup, jatah tiap koneksi dikurangi (HP meng-encode per orang). */
  async function applySenderParams(peer) {
    const c = S.call;
    if (!c || peer.closed || !peer.videoTx) return;
    const prof = PROFILES[c.quality];
    const n = Math.max(1, c.peers.size);
    const kbps = Math.round(prof.kbps * (n === 1 ? 1 : n === 2 ? 0.7 : 0.55));
    const fps = n >= 2 ? Math.min(prof.fps, 20) : prof.fps;
    const sender = peer.videoTx.sender;
    let params;
    try {
      params = sender.getParameters();
    } catch {
      return;
    }
    if (!params.encodings || !params.encodings.length) return; // belum dinegosiasikan
    params.encodings[0].maxBitrate = kbps * 1000;
    params.encodings[0].maxFramerate = fps;
    try {
      await sender.setParameters({ ...params, degradationPreference: 'balanced' });
    } catch {
      try { await sender.setParameters(params); } catch (e) { console.warn('[rtc] setParameters', e); }
    }
  }

  function onPcState(peer) {
    if (peer.closed) return;
    const st = pcState(peer.pc);
    if (st === 'connected') {
      clearTimeout(peer.discTimer);
      peer.discTimer = null;
      peer.failCount = 0;
      if (!peer.connected) {
        peer.connected = true;
        clearTimeout(peer.connTimer);
        onPeerConnected(peer);
      }
    } else if (st === 'failed') {
      if (Date.now() - peer.recoverAt > 2000) recover(peer);
    } else if (st === 'disconnected') {
      if (!peer.discTimer) peer.discTimer = setTimeout(() => recover(peer), 4000);
      probe(); // jaringan mungkin baru berganti: pastikan jalur ke server juga masih hidup
    }
    updateTile(peer);
    renderStatus();
  }

  /** Koneksi putus (mis. pindah dari Wi-Fi ke data seluler): coba ICE restart beberapa kali. */
  function recover(peer) {
    clearTimeout(peer.discTimer);
    peer.discTimer = null;
    const c = S.call;
    if (peer.closed || !c || c.peers.get(peer.id) !== peer || pcState(peer.pc) === 'connected') return;
    peer.recoverAt = Date.now();
    peer.failCount++;
    if (peer.failCount > (peer.connected ? 6 : 2)) {
      dropPeer(peer);
      return;
    }
    // Yang membuat offer pertama yang memulai. Pihak lain ikut mencoba dari percobaan kedua, untuk berjaga-jaga
    // bila perangkat pertama sedang tidak aktif. Tabrakan offer sudah ditangani di handleSignal.
    if (peer.offerer || peer.failCount >= 2) makeOffer(peer, true);
    peer.discTimer = setTimeout(() => recover(peer), 10_000);
  }

  function onPeerConnected(peer) {
    const c = S.call;
    if (!c) return;
    stopTone();
    if (!c.startedAt) c.startedAt = Date.now();
    sendMedia(peer);
    for (const p of c.peers.values()) applySenderParams(p);
    renderCall();
    scheduleIdle();
  }

  // ---------------------------------------------------------------------------
  // Tampilan panggilan
  // ---------------------------------------------------------------------------
  function showCall() {
    const call = $('#call');
    $('#grid').textContent = '';
    call.classList.remove('idle', 'waiting', 'pre', 'swapped', 'waitshown');
    const corner = store.get('pipCorner', 'br');
    call.dataset.corner = PIP_CORNERS.includes(corner) ? corner : 'br';
    $('#statsBox').hidden = !store.get('stats', false);
    $('#tapToPlay').hidden = true;
    setupMediaSession();
    show('call');
    guardOn();
    renderCall();
    renderWaiting();
  }

  function makeTile(peer) {
    const root = el('div', 'tile');
    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    const ph = el('div', 'ph');
    const note = el('p', 'note', 'Menghubungkan…');
    ph.append(avatar(peer.name, peer.user || peer.id, 'xl'), note);
    const label = el('div', 'label');
    const lname = el('span', 'lname', peer.name);
    label.append(lname, icon('i-mic-off'));
    root.append(video, ph, label);
    const tile = { root, video, ph, note, label, lname, manualFit: null };
    video.addEventListener('resize', () => autoFit(tile));
    // Ketuk dua kali: video penuh (terpotong) atau utuh. Dideteksi manual supaya jalan juga di iPhone.
    let lastTap = 0;
    root.addEventListener('click', () => {
      if (root.classList.contains('pip')) return; // jendela kecil: ketuk untuk menukar (lihat bindPip)
      const now = Date.now();
      if (now - lastTap < 350) {
        tile.manualFit = !root.classList.contains('fit');
        root.classList.toggle('fit', tile.manualFit);
        lastTap = 0;
      } else {
        lastTap = now;
      }
    });
    return tile;
  }

  /** Satu lawan bicara: video tegak di layar mendatar (atau sebaliknya) ditampilkan utuh, tidak dipotong. */
  function autoFit(tile) {
    const v = tile.video;
    if (v.videoWidth) tile.root.classList.toggle('wide', v.videoWidth > v.videoHeight);
    if (tile.root.classList.contains('pip')) {
      tile.root.classList.remove('fit'); // jendela kecil selalu terisi penuh
      return;
    }
    if (tile.manualFit !== null) {
      tile.root.classList.toggle('fit', tile.manualFit);
      return;
    }
    const grid = tile.root.parentNode;
    if (!v.videoWidth || !grid) return;
    let fit = false;
    if (grid.classList.contains('n1')) {
      const wideTile = tile.root.clientWidth >= tile.root.clientHeight;
      fit = wideTile !== v.videoWidth >= v.videoHeight;
    }
    tile.root.classList.toggle('fit', fit);
  }

  function fitAll() {
    const c = S.call;
    if (c) for (const p of c.peers.values()) autoFit(p.tile);
  }

  function attachRemote(peer) {
    // Trek suara dan video biasanya tiba berurutan: pasang sekali saja supaya play() tidak saling membatalkan.
    clearTimeout(peer.attachTimer);
    peer.attachTimer = setTimeout(() => {
      if (peer.closed) return;
      const v = peer.tile.video;
      if (v.srcObject !== peer.stream) v.srcObject = peer.stream;
      const p = v.play();
      if (p) {
        p.then(() => { $('#tapToPlay').hidden = true; })
          .catch((e) => { if (e && e.name === 'NotAllowedError') $('#tapToPlay').hidden = false; });
      }
      updateTile(peer);
    }, 0);
  }

  function updateTile(peer) {
    const t = peer.tile;
    if (!t) return;
    const c = S.call;
    const vt = peer.stream.getVideoTracks()[0];
    const live = peer.video && vt && vt.readyState === 'live' && !vt.muted;
    const st = pcState(peer.pc);
    const broken = peer.connected && (st === 'disconnected' || st === 'failed');
    let note = '';
    if (!peer.connected) note = 'Menghubungkan…';
    else if (broken) note = 'Menyambung ulang…';
    else if (peer.paused) note = 'Video dijeda';
    else if (!peer.video && c && c.video) note = 'Kamera mati';
    t.ph.hidden = !!live && peer.connected && !broken;
    t.note.textContent = note;
    t.note.hidden = !note;
    t.label.classList.toggle('muted', !peer.audio);
  }

  function pendingTile(name, key, status) {
    const root = el('div', 'tile pending');
    const ph = el('div', 'ph');
    ph.append(avatar(name, key, 'xl'), el('p', 'note', status));
    const label = el('div', 'label');
    label.append(el('span', 'lname', name));
    root.append(ph, label);
    return root;
  }

  function callMembers(c) {
    const list = [...c.peers.values()].map((p) => ({ id: p.user || p.id, name: p.name }));
    for (const [id, inv] of c.invited) list.push({ id, name: inv.name });
    if (!list.length) for (const id of c.targets) list.push({ id, name: nameFor(id) });
    if (!list.length && c.callerId) list.push({ id: c.callerUser || c.callerId, name: c.callerName });
    return list;
  }

  function renderCall() {
    const c = S.call;
    if (!c) return;
    const call = $('#call');
    const grid = $('#grid');
    const pre = !c.startedAt; // belum ada yang tersambung
    const selfOn = c.camOn && !!(S.local && S.local.getVideoTracks().length);

    for (const t of grid.querySelectorAll('.tile.pending')) t.remove();
    const tiles = [...c.peers.values()].map((p) => p.tile.root);
    for (const [id, inv] of c.invited) tiles.push(pendingTile(inv.name, id, inv.status));
    for (const t of tiles) if (t.parentNode !== grid) grid.append(t);
    const cls = 'grid n' + Math.min(4, Math.max(1, tiles.length));
    if (grid.className !== cls) {
      grid.className = cls;
      fitAll();
    }

    call.classList.toggle('pre', pre);
    call.classList.toggle('waiting', pre && selfOn); // masih memanggil: kamera sendiri tampil penuh
    const members = callMembers(c);
    const hero = pre && !selfOn && (!c.camOn || !!S.local);
    $('#hero').hidden = !hero;
    if (hero) {
      const a = $('#heroAvatar');
      if (members.length > 1) {
        a.textContent = '';
        a.style.background = '';
        a.append(icon('i-users'));
      } else if (members.length) {
        paintAvatar(a, members[0].name, members[0].id);
      }
    }
    $('#callTitle').textContent = members.map((x) => x.name).join(', ') || 'Panggilan';
    showLocal();
    layoutVideos(c, pre, selfOn);

    const mic = $('#micBtn');
    mic.classList.toggle('on', !c.micOn);
    mic.setAttribute('aria-label', c.micOn ? 'Matikan mikrofon' : 'Nyalakan mikrofon');
    $('#micIcon').setAttribute('href', c.micOn ? '#i-mic' : '#i-mic-off');
    const cam = $('#camBtn');
    cam.classList.toggle('on', !c.camOn);
    cam.setAttribute('aria-label', c.camOn ? 'Matikan kamera' : 'Nyalakan kamera');
    $('#camIcon').setAttribute('href', c.camOn ? '#i-video' : '#i-video-off');
    $('#flipBtn').hidden = !c.camOn;
    $('#pipBtn').hidden = !(c.startedAt && canFloat(floatVideo(c)));
    syncMediaSession(c);
    renderAddList();
    renderStatus(true);
  }

  /** Siapa yang tampil besar dan siapa di jendela kecil. Tukar hanya untuk panggilan berdua dengan kamera menyala. */
  function layoutVideos(c, pre, selfOn) {
    const call = $('#call');
    const local = $('#localVideo');
    const peers = [...c.peers.values()];
    const solo = peers.length === 1 && !c.invited.size ? peers[0] : null;
    if (c.swapped && (pre || !solo || !selfOn)) c.swapped = false;
    const swapped = !!c.swapped;
    call.classList.toggle('swapped', swapped);
    local.classList.toggle('full', selfOn && (pre || swapped));
    local.classList.toggle('pip', selfOn && !pre && !swapped);
    if (!local.classList.contains('pip')) local.style.translate = '';
    for (const p of peers) {
      const small = swapped && p === solo;
      if (p.tile.root.classList.contains('pip') === small) continue;
      p.tile.root.classList.toggle('pip', small);
      p.tile.root.style.translate = '';
      autoFit(p.tile);
    }
  }

  function swapVideos() {
    const c = S.call;
    if (!c || !c.startedAt) return;
    const selfOn = c.camOn && !!(S.local && S.local.getVideoTracks().length);
    if (c.peers.size !== 1 || c.invited.size || !selfOn) return;
    c.swapped = !c.swapped;
    renderCall();
    scheduleIdle();
  }

  let pipDragEnd = 0;

  /** Jendela kecil: geser lalu lepas untuk memindahkannya ke pojok terdekat. Ketukan (menukar video) ditangani
   *  di klik #call, supaya ketukan itu tidak ikut memunculkan atau menyembunyikan tombol. */
  function bindPip() {
    const call = $('#call');
    let drag = null;
    call.addEventListener('pointerdown', (e) => {
      const pip = e.target.closest('.pip');
      if (!pip || !S.call || drag || (e.pointerType === 'mouse' && e.button !== 0)) return;
      drag = { pip, id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
      try { pip.setPointerCapture(e.pointerId); } catch { /* abaikan */ }
      pip.classList.remove('snapping');
    });
    call.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 8) return; // masih dianggap ketukan
      drag.moved = true;
      drag.pip.classList.add('dragging');
      drag.pip.style.translate = `${Math.round(dx)}px ${Math.round(dy)}px`;
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      d.pip.classList.remove('dragging');
      if (!d.moved) return;
      pipDragEnd = Date.now(); // klik yang menyusul seretan bukan ketukan
      snapPip(d.pip);
    };
    call.addEventListener('pointerup', end);
    call.addEventListener('pointercancel', end);
  }

  function snapPip(pip) {
    const call = $('#call');
    const from = pip.getBoundingClientRect();
    const cx = from.left + from.width / 2;
    const cy = from.top + from.height / 2;
    const corner = (cy < innerHeight / 2 ? 't' : 'b') + (cx < innerWidth / 2 ? 'l' : 'r');
    call.dataset.corner = corner;
    store.set('pipCorner', corner);
    // Mulai dari tempat jari dilepas, lalu meluncur ke pojok yang baru.
    pip.style.translate = '';
    const to = pip.getBoundingClientRect();
    pip.style.translate = `${Math.round(from.left - to.left)}px ${Math.round(from.top - to.top)}px`;
    void pip.offsetWidth;
    pip.classList.add('snapping');
    pip.style.translate = '';
    setTimeout(() => pip.classList.remove('snapping'), 300);
  }

  // ---------------------------------------------------------------------------
  // Jendela mengambang (Picture-in-Picture): video lawan bicara tetap tampil saat membuka aplikasi lain
  // ---------------------------------------------------------------------------
  const PIP_API = !!(document.pictureInPictureEnabled && window.HTMLVideoElement && HTMLVideoElement.prototype.requestPictureInPicture);

  function floatVideo(c) {
    const peers = [...c.peers.values()].filter((p) => p.connected && !p.closed);
    const p = peers.find((x) => x.video && x.tile.video.videoWidth) || peers[0];
    return p ? p.tile.video : null;
  }

  function canFloat(v) {
    if (!v || store.get('pipBroken', '') === navigator.userAgent) return false;
    if (PIP_API) return true;
    return typeof v.webkitSupportsPresentationMode === 'function' && v.webkitSupportsPresentationMode('picture-in-picture');
  }

  async function enterFloat() {
    const c = S.call;
    const v = c && floatVideo(c);
    if (!canFloat(v)) return;
    try {
      if (PIP_API) await v.requestPictureInPicture();
      else v.webkitSetPresentationMode('picture-in-picture');
    } catch (e) {
      console.warn('[pip]', e);
      if (e && e.name === 'NotSupportedError') {
        // Browser ini menolak: sembunyikan tombolnya sampai browser diperbarui.
        store.set('pipBroken', navigator.userAgent);
        renderCall();
      }
      toast('Jendela mengambang tidak bisa dibuka di perangkat ini');
    }
  }

  function exitFloat() {
    try {
      if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
      for (const v of document.querySelectorAll('#grid video')) {
        if (v.webkitPresentationMode === 'picture-in-picture') v.webkitSetPresentationMode('inline');
      }
    } catch { /* abaikan */ }
  }

  /** Tombol di jendela mengambang (mic, kamera, akhiri), dan jendela otomatis saat pindah aplikasi bila browser
   *  mendukungnya (Chrome). */
  function setupMediaSession() {
    const ms = navigator.mediaSession;
    if (!ms) return;
    const set = (action, fn) => {
      try { ms.setActionHandler(action, fn); } catch { /* aksi ini belum dikenal browser */ }
    };
    set('enterpictureinpicture', () => { enterFloat(); });
    set('hangup', () => endCall());
    set('togglemicrophone', () => toggleMic());
    set('togglecamera', () => { toggleCamFromFloat(); });
  }

  /** Tombol kamera di jendela mengambang. Kamera yang dijeda karena pindah aplikasi tampil "mati" di sana; bila
   *  diketuk, kamera benar-benar dinyalakan lagi, bukan dimatikan. */
  async function toggleCamFromFloat() {
    const c = S.call;
    if (!c) return;
    if (!c.hiddenPaused) return toggleCam();
    c.hiddenPaused = false;
    try {
      await startVideoTrack();
    } catch {
      c.camOn = false;
    }
    broadcastMedia();
    renderCall();
  }

  function syncMediaSession(c) {
    const ms = navigator.mediaSession;
    if (!ms) return;
    try { ms.setMicrophoneActive(c.micOn); } catch { /* abaikan */ }
    try { ms.setCameraActive(c.camOn && !c.hiddenPaused); } catch { /* abaikan */ }
  }

  function clearMediaSession() {
    const ms = navigator.mediaSession;
    if (!ms) return;
    for (const a of ['enterpictureinpicture', 'hangup', 'togglemicrophone', 'togglecamera']) {
      try { ms.setActionHandler(a, null); } catch { /* abaikan */ }
    }
  }

  function renderStatus(force) {
    const c = S.call;
    if (!c) return;
    if (!force && (document.hidden || $('#call').classList.contains('idle'))) return;
    const peers = [...c.peers.values()];
    let text;
    if (c.startedAt) {
      const anyUp = peers.some((p) => p.connected && pcState(p.pc) === 'connected');
      text = peers.length && !anyUp ? 'Menyambung ulang…' : fmtDuration(Date.now() - c.startedAt);
    } else if (peers.length) {
      text = 'Menghubungkan…';
    } else if (c.invited.size) {
      text = [...c.invited.values()].some((i) => i.status === 'Berdering…') ? 'Berdering…' : 'Memanggil…';
    } else {
      text = c.isCaller ? 'Memanggil…' : 'Menghubungkan…';
    }
    const s = $('#callStatus');
    if (s.textContent !== text) s.textContent = text;
  }

  function addCandidates(c) {
    if (c.peers.size + c.invited.size + 1 >= 4) return [];
    const inCall = new Set([...c.peers.values()].map((p) => p.user));
    return S.peers.filter((p) => callable(p) && !p.inCall && !inCall.has(p.id) && !c.invited.has(p.id));
  }

  function renderAddList(force) {
    const c = S.call;
    if (!c) return;
    const list = addCandidates(c);
    $('#addBtn').hidden = list.length === 0;
    if (!force && $('#addSheet').hidden) return;
    const ul = $('#addList');
    ul.textContent = '';
    for (const p of list) {
      const li = el('li');
      const row = el('div', 'row');
      const main = el('span', 'row-main');
      main.append(el('span', 'row-title', p.name), el('span', 'row-sub', p.online ? 'Online' : 'Bisa ditelepon'));
      const b = el('button', 'btn small primary', 'Panggil');
      b.type = 'button';
      b.setAttribute('aria-label', 'Panggil ' + p.name);
      b.addEventListener('click', () => {
        inviteTo(p.id);
        closeSheet($('#addSheet'));
      });
      row.append(avatar(p.name, p.id, p.online ? 'online' : ''), main, b);
      li.append(row);
      ul.append(li);
    }
    ul.hidden = list.length === 0;
    $('#addEmpty').hidden = list.length > 0;
  }

  /** Tombol-tombol menghilang setelah 5 detik selama ada video, supaya layar bersih. Ketuk layar untuk memunculkan. */
  function scheduleIdle() {
    clearTimeout(S.idleTimer);
    const call = $('#call');
    if (call.classList.contains('idle')) {
      call.classList.remove('idle');
      renderStatus(true);
    }
    const c = S.call;
    if (!c || !c.startedAt || openSheetEl() || !$('#statsBox').hidden) return;
    if (![...c.peers.values()].some((p) => p.video)) return;
    S.idleTimer = setTimeout(() => { if (S.call === c && !openSheetEl()) call.classList.add('idle'); }, 5000);
  }

  function startCallTimers(c) {
    c.timers.push(setInterval(() => renderStatus(), 1000));
    c.timers.push(setInterval(() => pollStats(c), 5000));
  }

  /** [handover]: panggilan lain langsung menggantikan yang ini (panggilan menunggu dijawab). Layar
   *  panggilan tetap terbuka, jadi penjaga tombol "kembali" tidak disentuh: history.back() di
   *  guardOff berjalan belakangan dan akan memakan entri baru yang baru saja didorong guardOn. */
  function endCall(reason, handover) {
    const c = S.call;
    if (!c) return;
    S.call = null;
    clearTimeout(c.roomTimer);
    for (const id of [...c.invited.keys()]) {
      forgetInvite(c, id);
      send({ type: 'cancel', to: id, callId: c.id });
    }
    for (const p of c.peers.values()) {
      // Langsung ke perangkat lain juga, tidak hanya lewat server: tetap sampai walau server baru restart.
      send({ type: 'bye', to: p.id, callId: c.id });
      closePeer(p);
    }
    c.peers.clear();
    if (c.joined) send({ type: 'leave', callId: c.id });
    for (const t of c.timers) clearInterval(t);
    clearTimeout(S.idleTimer);
    stopTone();
    exitFloat();
    clearMediaSession();
    stopLocal();
    releaseWakeLock();
    closeSheet(openSheetEl(), true);
    $('#grid').textContent = '';
    $('#call').classList.remove('idle', 'waiting', 'pre', 'swapped', 'waitshown');
    if (reason) toast(reason);
    if (handover) return;
    guardOff();
    showHome();
    // Panggilan kedua yang masih berdering tidak ikut hilang: pindah ke layar panggilan masuk.
    renderWaiting();
    promoteWaiting();
    if (document.visibilityState === 'hidden') {
      setTimeout(() => { if (!S.call && !S.incoming && !S.waiting && document.visibilityState === 'hidden') disconnect(); }, 1500);
    }
  }

  // ---------------------------------------------------------------------------
  // Kontrol dalam panggilan
  // ---------------------------------------------------------------------------
  function toggleMic() {
    const c = S.call;
    if (!c) return;
    c.micOn = !c.micOn;
    if (S.local) S.local.getAudioTracks().forEach((t) => { t.enabled = c.micOn; });
    broadcastMedia();
    renderCall();
  }

  async function toggleCam() {
    const c = S.call;
    if (!c) return;
    if (c.camOn) {
      c.camOn = false;
      stopVideoTrack();
    } else {
      try {
        c.camOn = true;
        await startVideoTrack();
      } catch (e) {
        c.camOn = false;
        toast(mediaErrorText(e));
      }
    }
    broadcastMedia();
    renderCall();
  }

  async function flipCam() {
    const c = S.call;
    if (!c || !c.camOn || !S.local) return;
    const prev = S.facing;
    S.facing = prev === 'user' ? 'environment' : 'user';
    // iPhone tidak bisa membuka dua kamera sekaligus: matikan yang lama dulu.
    S.local.getVideoTracks().forEach((t) => t.stop());
    try {
      await startVideoTrack();
    } catch {
      S.facing = prev;
      toast('Kamera lain tidak tersedia');
      try { await startVideoTrack(); } catch { /* abaikan */ }
    }
  }

  async function setCallQuality(q, message) {
    const c = S.call;
    if (!c || !PROFILES[q]) return;
    c.quality = q;
    const track = S.local && S.local.getVideoTracks()[0];
    if (track) {
      const p = PROFILES[q];
      try {
        await track.applyConstraints({ width: { ideal: p.w }, height: { ideal: p.h }, frameRate: { ideal: p.fps, max: p.fps } });
      } catch { /* sebagian kamera tidak mendukung; bitrate tetap dibatasi */ }
    }
    for (const p of c.peers.values()) applySenderParams(p);
    if (message) toast(message);
  }

  // Saat aplikasi ke latar belakang: kamera dimatikan (iPhone juga melakukannya), mic tetap.
  function pauseVideoWhileHidden() {
    const c = S.call;
    if (!c || !c.camOn || c.hiddenPaused) return;
    c.hiddenPaused = true;
    stopVideoTrack();
    broadcastMedia();
    syncMediaSession(c);
  }

  async function resumeVideoAfterHidden() {
    const c = S.call;
    if (!c || !c.hiddenPaused) return;
    c.hiddenPaused = false;
    if (c.camOn) {
      try {
        await startVideoTrack();
      } catch {
        c.camOn = false;
      }
    }
    broadcastMedia();
    renderCall();
  }

  async function acquireWakeLock() {
    if (native) native.keepAwake(true);
    try {
      if ('wakeLock' in navigator && !S.wakeLock && document.visibilityState === 'visible' && S.call) {
        const lock = await navigator.wakeLock.request('screen');
        if (!S.call) {
          lock.release();
          return;
        }
        S.wakeLock = lock;
        lock.addEventListener('release', () => { if (S.wakeLock === lock) S.wakeLock = null; });
      }
    } catch { /* tidak didukung */ }
  }

  function releaseWakeLock() {
    if (native) native.keepAwake(false);
    const lock = S.wakeLock;
    S.wakeLock = null;
    if (lock) lock.release().catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Statistik dan penjaga suhu
  // ---------------------------------------------------------------------------
  async function pollStats(c) {
    if (S.call !== c) return;
    let cpuLimited = false;
    const lines = [];
    for (const p of c.peers.values()) {
      if (p.closed || !p.connected) continue;
      let report;
      try { report = await p.pc.getStats(); } catch { continue; }
      const byId = new Map();
      report.forEach((s) => byId.set(s.id, s));
      let out = null;
      let inb = null;
      let pair = null;
      for (const s of byId.values()) {
        if (s.type === 'outbound-rtp' && s.kind === 'video') out = s;
        else if (s.type === 'inbound-rtp' && s.kind === 'video') inb = s;
        else if (s.type === 'transport' && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId) || pair;
      }
      if (!pair) for (const s of byId.values()) if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
      const local = pair && byId.get(pair.localCandidateId);
      const route = local && local.candidateType === 'relay' ? 'lewat TURN' : 'langsung';
      const rtt = pair && pair.currentRoundTripTime != null ? `, ${Math.round(pair.currentRoundTripTime * 1000)} ms` : '';

      let up = 0;
      if (out && p.prev && out.timestamp > p.prev.ts) up = Math.round(((out.bytesSent - p.prev.bytes) * 8) / (out.timestamp - p.prev.ts));
      p.prev = out ? { bytes: out.bytesSent, ts: out.timestamp } : null;
      if (out && out.qualityLimitationReason === 'cpu') cpuLimited = true;

      const codec = (s) => {
        const k = s && byId.get(s.codecId);
        return k ? k.mimeType.split('/')[1] : '-';
      };
      const hw = (flag) => (flag === true ? ' hardware' : flag === false ? ' software' : '');
      const res = (s) => (s && s.frameWidth ? `${s.frameWidth}x${s.frameHeight} ${Math.round(s.framesPerSecond || 0)}fps` : 'tanpa video');
      lines.push(`${p.name}: ${route}${rtt}`);
      if (out) {
        const limit = out.qualityLimitationReason && out.qualityLimitationReason !== 'none' ? ` (dibatasi: ${out.qualityLimitationReason})` : '';
        lines.push(` kirim  ${codec(out)}${hw(out.powerEfficientEncoder)} ${res(out)} ${up} kbps${limit}`);
      }
      if (inb) lines.push(` terima ${codec(inb)}${hw(inb.powerEfficientDecoder)} ${res(inb)}`);
    }
    const box = $('#statsBox');
    if (!box.hidden && !document.hidden) box.textContent = `Kualitas: ${PROFILES[c.quality].label}\n` + (lines.join('\n') || 'Belum tersambung');

    // Encoder kewalahan 15 detik berturut-turut: HP mulai berat atau panas, turunkan kualitas satu tingkat.
    c.cpuStrikes = cpuLimited ? c.cpuStrikes + 1 : 0;
    if (c.cpuStrikes >= 3 && c.camOn && c.quality !== 'eco') {
      c.cpuStrikes = 0;
      const q = LEVELS[LEVELS.indexOf(c.quality) - 1];
      setCallQuality(q, `Kualitas diturunkan ke ${PROFILES[q].label} agar HP tidak panas`);
    }
  }

  // ---------------------------------------------------------------------------
  // Siklus hidup halaman
  // ---------------------------------------------------------------------------
  function onVisibility() {
    if (document.visibilityState === 'visible') {
      if (S.login && !S.login.confirm) pollLogin();
      closeCallNotifications();
      if (S.incoming) {
        clearInterval(S.incoming.notifyTimer);
        S.incoming.notifyTimer = null;
        S.incoming.notified = false;
      }
      probe();
      if (S.call) {
        exitFloat();
        resumeVideoAfterHidden();
        acquireWakeLock();
        renderStatus(true);
      }
    } else if (S.call) {
      pauseVideoWhileHidden();
    } else if (S.incoming) {
      ringInBackground(S.incoming);
    } else if (!native) {
      // Tidak sedang menelepon: tutup koneksi supaya HP benar-benar diam. Panggilan masuk datang lewat notifikasi.
      disconnect();
    }
    // Di aplikasi Android sambungan dibiarkan terbuka: WebView tidak bisa berlangganan Web Push,
    // jadi hanya sambungan inilah yang membuat panggilan masuk tetap sampai. Layanan latar di
    // aplikasi yang membuat Android mengizinkannya.
  }

  function bindUI() {
    $('#googleBtn').addEventListener('click', onGoogleClick);
    $('#loginAgain').addEventListener('click', openLoginPage);
    $('#loginCancel').addEventListener('click', () => cancelLogin(''));
    $('#codeForm').addEventListener('submit', submitCode);
    $('#codeInput').addEventListener('input', (e) => {
      const v = e.target.value.replace(/\D/g, '').slice(0, 4);
      if (e.target.value !== v) e.target.value = v;
      if (v.length === 4) submitCode();
    });
    $('#codeCancel').addEventListener('click', () => cancelLogin(''));
    window.addEventListener('message', (e) => {
      // Halaman hasil login (jendela yang dibuka aplikasi ini) memberi tahu bahwa login selesai.
      if (e.origin === location.origin && e.data && e.data.type === 'vcall-login') pollLogin();
    });
    window.addEventListener('focus', () => { if (S.login && !S.login.confirm) pollLogin(); });

    $('#settingsBtn').addEventListener('click', openSettings);
    $('#nameField').addEventListener('change', saveName);
    $('#nameField').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
    // Hanya di aplikasi Android: alamat server tersimpan di aplikasinya, bukan di halaman ini.
    const serverBtn = $('#serverBtn');
    if (serverBtn && native) {
      serverBtn.hidden = false;
      $('#serverText').textContent = location.host;
      serverBtn.addEventListener('click', () => native.changeServer());
    }
    $('#logoutBtn').addEventListener('click', logoutClick);
    $('#logoutAllBtn').addEventListener('click', logoutAllClick);
    $('#addFriendBtn').addEventListener('click', openFriendSheet);
    $('#emptyAddBtn').addEventListener('click', openFriendSheet);
    $('#friendForm').addEventListener('submit', submitFriend);
    $('#friendShare').addEventListener('click', shareAddress);
    $('#friendMore').addEventListener('click', openFriendSheet);
    $('#contactVoice').addEventListener('click', () => callContact(false));
    $('#contactVideo').addEventListener('click', () => callContact(true));
    $('#contactRemove').addEventListener('click', removeContact);
    $('#pushBtn').addEventListener('click', enablePush);
    $('#pushBtn2').addEventListener('click', enablePush);
    const turnBtn = $('#turnTestBtn');
    if (turnBtn) turnBtn.addEventListener('click', testTurn);
    $('#installLater').addEventListener('click', () => {
      store.set('installLater', Date.now() + 3 * 24 * 3600 * 1000);
      renderInstall();
    });
    $('#installBtn').addEventListener('click', async () => {
      if (!deferredInstall) return;
      deferredInstall.prompt();
      try { await deferredInstall.userChoice; } catch { /* abaikan */ }
      deferredInstall = null;
      renderInstall();
    });
    $('#groupBtn').addEventListener('click', () => {
      startCall(S.peers.filter((p) => callable(p) && !p.inCall).slice(0, 3).map((p) => p.id), true);
    });

    $('#inVideoToggle').addEventListener('click', () => {
      if (!S.incoming) return;
      S.incoming.withVideo = !S.incoming.withVideo;
      renderIncoming();
    });
    $('#acceptBtn').addEventListener('click', acceptIncoming);
    $('#declineBtn').addEventListener('click', declineIncoming);

    $('#micBtn').addEventListener('click', toggleMic);
    $('#camBtn').addEventListener('click', toggleCam);
    $('#flipBtn').addEventListener('click', flipCam);
    $('#pipBtn').addEventListener('click', () => enterFloat());
    $('#endBtn').addEventListener('click', () => endCall());
    $('#waitReject').addEventListener('click', declineWaiting);
    $('#waitAccept').addEventListener('click', acceptWaiting);
    $('#addBtn').addEventListener('click', () => {
      renderAddList(true);
      openSheet($('#addSheet'));
    });
    $('#moreBtn').addEventListener('click', () => {
      const c = S.call;
      if (!c) return;
      renderQualityList($('#callQualityList'), c.quality, (q) => setCallQuality(q));
      $('#statsToggle').checked = !$('#statsBox').hidden;
      openSheet($('#moreSheet'));
    });
    $('#statsToggle').addEventListener('change', (e) => {
      const on = e.target.checked;
      store.set('stats', on);
      $('#statsBox').hidden = !on;
      if (on) $('#statsBox').textContent = 'Mengukur…';
    });
    bindPip();
    const local = $('#localVideo');
    local.addEventListener('resize', () => {
      if (local.videoWidth) local.classList.toggle('wide', local.videoWidth > local.videoHeight);
    });
    $('#tapToPlay').addEventListener('click', () => {
      $('#tapToPlay').hidden = true;
      unlockAudio();
      if (S.call) for (const p of S.call.peers.values()) p.tile.video.play().catch(() => {});
    });
    $('#call').addEventListener('click', (e) => {
      const c = S.call;
      if (!c) return;
      if (e.target.closest('.pip')) {
        if (Date.now() - pipDragEnd > 400) swapVideos();
        scheduleIdle();
        return;
      }
      if (e.target.closest('.dock, .side, .sheet-wrap, #tapToPlay, .stats')) {
        if (!e.target.closest('.sheet-wrap')) scheduleIdle();
        return;
      }
      const call = $('#call');
      if (call.classList.contains('idle')) {
        scheduleIdle();
      } else if (c.startedAt) {
        clearTimeout(S.idleTimer);
        call.classList.add('idle');
      }
    });

    document.addEventListener('click', (e) => {
      const x = e.target.closest('[data-close]');
      if (x) closeSheet(x.closest('.sheet-wrap'));
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeSheet(openSheetEl());
    });

    // iPhone hanya mengizinkan suara Web Audio setelah layar disentuh: siapkan mesinnya, lalu istirahatkan lagi.
    document.addEventListener('pointerdown', () => {
      if (!AC) {
        unlockAudio();
        setTimeout(() => { if (!toneTimer && !preview && AC && AC.state === 'running') AC.suspend().catch(() => {}); }, 500);
      } else if (toneTimer) {
        unlockAudio();
      }
    }, { passive: true });

    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('resume', probe);
    window.addEventListener('pageshow', (e) => { if (e.persisted) probe(); });
    window.addEventListener('popstate', onPopState);
    window.addEventListener('online', () => {
      bannerRefresh();
      probe();
    });
    window.addEventListener('offline', bannerRefresh);
    const nc = navigator.connection;
    if (nc && nc.addEventListener) {
      nc.addEventListener('change', () => {
        if (Date.now() - S.lastProbe < 3000) return;
        S.lastProbe = Date.now();
        probe();
      });
    }
    let fitFrame = 0;
    window.addEventListener('resize', () => {
      cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(fitAll);
    });
    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      deferredInstall = e;
      renderInstall();
    });
    window.addEventListener('appinstalled', () => {
      deferredInstall = null;
      renderInstall();
    });
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('[sw]', e));
    navigator.serviceWorker.addEventListener('message', (e) => {
      const m = e.data;
      if (!m) return;
      const mine = S.incoming && S.incoming.callId === m.callId;
      if (m.type === 'call-declined' && mine) stopIncoming();
      else if (m.type === 'call-silenced' && mine) silenceIncoming();
      else if (m.type === 'open-call') {
        if (m.answer) answerWhenInvited(m.answer);
        probe();
      }
    });
  }

  function answerWhenInvited(callId) {
    if (S.incoming && S.incoming.callId === callId) acceptIncoming();
    else S.autoAnswer = { callId, at: Date.now() };
  }

  function init() {
    bindUI();
    registerServiceWorker();
    if (location.search) {
      // Dibuka dari notifikasi: ?call=… (ketuk notifikasi) atau ?answer=… (tombol Jawab).
      const answer = new URLSearchParams(location.search).get('answer');
      if (answer) answerWhenInvited(answer);
      history.replaceState(null, '', '/');
    }
    if (!S.token) {
      showLogin();
    } else {
      showHome();
      connect();
    }
  }

  // Untuk pengujian otomatis (tidak dipakai aplikasi).
  window.__vcall = { state: S };

  init();
})();
