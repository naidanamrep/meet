/* Halaman hasil login Google. Ditampilkan di jendela browser yang dibuka aplikasi VCall. */
(() => {
  'use strict';
  const hash = location.hash.slice(1);
  // Hapus hasil dari alamat supaya tidak tersimpan di riwayat browser.
  history.replaceState(null, '', location.pathname);
  const $ = (id) => document.getElementById(id);
  const set = (title, msg, note) => {
    $('title').textContent = title;
    $('msg').textContent = msg;
    $('note').textContent = note || '';
  };
  const tellApp = () => {
    try {
      if (window.opener) window.opener.postMessage({ type: 'vcall-login' }, location.origin);
    } catch { /* jendela aplikasi sudah tertutup */ }
  };

  if (hash === 'ok') {
    set('Berhasil masuk', 'Kembali ke aplikasi VCall.', 'Halaman ini boleh ditutup.');
    tellApp();
    setTimeout(() => window.close(), 800);
  } else if (/^kode:\d{4}$/.test(hash)) {
    set('Satu langkah lagi', 'Ketik kode ini di aplikasi VCall:', 'Setelah itu tutup halaman ini. Jangan berikan kode ini kepada siapa pun, termasuk yang mengaku dari VCall.');
    const code = $('code');
    code.textContent = hash.slice(5);
    code.hidden = false;
    tellApp();
  } else if (hash.startsWith('denied:')) {
    let email = '';
    try { email = decodeURIComponent(hash.slice(7)); } catch { /* abaikan */ }
    set('Belum diundang', `${email || 'Akun Google ini'} belum terdaftar di VCall.`, 'Minta teman yang sudah memakai VCall menambahkan email ini, lalu coba masuk lagi. Atau pilih akun Google lain.');
    tellApp();
  } else if (hash === 'used') {
    set('Tautan sudah dipakai', 'Kembali ke aplikasi VCall.', 'Bila belum berhasil masuk, ketuk Masuk dengan Google sekali lagi.');
  } else if (hash === 'expired') {
    set('Waktu masuk habis', 'Kembali ke aplikasi VCall, lalu ketuk Masuk dengan Google lagi.');
  } else {
    set('Gagal masuk', 'Kembali ke aplikasi VCall, lalu coba lagi.');
    tellApp();
  }
})();
