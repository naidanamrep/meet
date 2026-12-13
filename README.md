# VCall

Video call pribadi untuk keluarga. Dibuat karena video call WhatsApp sering membuat iPhone panas.
Masuk dengan akun Google, tambah teman lewat email, lalu telepon. Diuji untuk tiga perangkat ini:

| Perangkat | Browser untuk memasang |
|---|---|
| iPhone 17 | Safari |
| iQOO 12 | Chrome |
| Xiaomi Pad 8 Pro | Chrome |

## Kenapa tidak ada file .apk dan .ipa

VCall adalah aplikasi web yang dipasang ke layar utama (PWA). Satu kode untuk iPhone dan Android, dipasang langsung dari
browser, tanpa App Store atau Play Store.

* **iPhone:** file .ipa harus ditandatangani Apple. Itu butuh Mac, akun Apple Developer berbayar, dan distribusi lewat
  App Store atau TestFlight. Dari Safari, VCall terpasang dalam satu menit dan tetap bisa menerima notifikasi panggilan.
* **Android:** Chrome memasang VCall seperti aplikasi biasa: punya ikon, muncul di daftar aplikasi, dan berjalan di
  jendelanya sendiri.

Seluruh aplikasi di sisi HP sekitar 38 KB (gzip), tanpa framework.

## Kenapa lebih adem

Panas saat video call datang dari proses encode dan decode video, resolusi dan fps yang tinggi, radio seluler yang terus
mengirim, dan layar. VCall menekan semuanya:

| Penyebab panas | Yang dilakukan VCall |
|---|---|
| Video di-encode oleh CPU | **H.264 diutamakan** karena dikerjakan chip khusus di iPhone dan Snapdragon. VP8 dan VP9 di iPhone dikerjakan CPU. |
| Resolusi dan fps tinggi | Bawaan **480p 24 fps**. Mode Hemat 360p 15 fps. Kamera diatur dari sumbernya, bukan diperkecil belakangan. |
| Bitrate besar | Maksimal 700 kbps untuk berdua. Di panggilan grup jatah tiap koneksi dipotong (70% untuk bertiga, 55% untuk berempat) dan fps maksimal 20. |
| Kamera menyala di latar belakang | Kamera **mati otomatis** saat pindah aplikasi (juga saat memakai jendela mengambang), lalu menyala lagi saat kembali. |
| Radio seluler terus mengirim | Suara memakai **Opus DTX**, tidak mengirim apa pun saat diam. Koneksi ke server ditutup saat VCall tidak dipakai. |
| Video lewat server perantara | Video dan suara mengalir **langsung antar perangkat** (P2P). Relay hanya dipakai bila jaringan memblokir. |
| Layar | Latar panggilan hitam pekat (piksel OLED mati), tanpa efek blur atau animasi berat. Layar tidak mati sendiri selama panggilan. |
| HP mulai kewalahan | Bila encoder melaporkan CPU kewalahan selama 15 detik, kualitas turun satu tingkat. Baterai 20% atau kurang (Android) langsung ke Hemat. |
| Tidak butuh kamera | Video call bisa diangkat dengan **Matikan video saya**: kamera penerima tidak menyala sama sekali. |

Saat menelepon, ketuk tombol **⋯** lalu nyalakan **Info koneksi** untuk melihat codec, encoder hardware atau software,
resolusi, fps, kbps, dan jalurnya (langsung atau lewat TURN). Status hardware hanya dilaporkan Chrome; Safari tidak.

> Suhu belum diukur di perangkat fisik. Uji otomatis memakai Chromium dengan kamera palsu. Bila iPhone masih terasa
> hangat: pakai mode Hemat, turunkan kecerahan layar, dan hindari menelepon sambil mengecas.

## Cara kerja

```
  iPhone 17  <=====  video dan suara langsung (WebRTC P2P)  =====>  iQOO 12 / Xiaomi Pad
      |                                                                  |
      +----------- pesan kecil (WebSocket) --->  server  <---------------+
                                                   |
                                   notifikasi panggilan (Web Push)
                                   login Google (lewat Supabase)
```

* **Server** (Node.js, satu paket: `ws`) mengatur siapa online, siapa menelepon siapa, dan mengirim notifikasi. Video
  tidak pernah lewat server VCall, jadi server kecil pun cukup: di Docker memakai sekitar 14 MB RAM saat diam.
* **Supabase** dipakai untuk login Google. Setelah login, VCall memberi perangkat token sendiri dan sesi Supabase
  langsung dicabut.
* **Data** (pengguna, teman, perangkat) berupa satu file JSON kecil. Di Docker disimpan di volume. Di Render, yang
  disknya terhapus tiap restart, disimpan di Supabase: dibaca sekali saat server menyala, ditulis hanya bila ada
  perubahan.
* **Relay TURN** adalah jalur cadangan, seperti server relay WhatsApp. Dipakai hanya bila jaringan (biasanya data
  seluler) memblokir sambungan langsung, dan hanya meneruskan paket yang tetap terenkripsi. Perlu diatur supaya
  panggilan lewat data seluler tersambung. Lihat [TURN](#turn-wajib-untuk-data-seluler).

## Masuk dan berteman

* **Siapa yang boleh masuk:** email di `ADMIN_EMAIL`, dan email yang diundang oleh pengguna lain. Akun Google lain ditolak.
* **Di iPhone,** Google tidak mengizinkan login di dalam aplikasi layar utama, jadi VCall membuka Safari untuk memilih
  akun. Bila Safari menampilkan **kode 4 angka**, ketik kode itu di VCall. Kode ini hanya untukmu: jangan berikan ke
  siapa pun. VCall tidak pernah memintanya lewat chat atau telepon.
* **Tambah teman:** di Beranda ketuk **Tambah**, isi email Google-nya.
  * Sudah memakai VCall: dia mendapat permintaan pertemanan, lalu menerima atau menolak.
  * Belum: emailnya otomatis boleh masuk. Kirim alamat VCall lewat tombol bagikan. Begitu dia masuk, kalian langsung berteman.
* **Hanya teman yang bisa saling menelepon.**
* **Satu orang, satu akun Google.** Bila satu akun dipakai di dua perangkat (misalnya HP dan tablet milik orang yang
  sama), keduanya berdering bersamaan, dan perangkat yang tidak mengangkat berhenti berdering. Akun yang sama tidak bisa
  menelepon dirinya sendiri, jadi perangkat yang ingin saling menelepon harus memakai akun Google yang berbeda.
* **Keluar:** Pengaturan, **Keluar dari perangkat ini**. Bila HP hilang, masuk dari perangkat lain lalu pilih
  **Keluar dari semua perangkat**: token di HP yang hilang langsung tidak berlaku.

## Persiapan sekali saja: Google dan Supabase

### 1. Google Cloud

1. Buka [console.cloud.google.com](https://console.cloud.google.com), buat proyek baru (atau pakai yang ada).
2. Buka **Google Auth Platform**. Di **Branding** isi nama aplikasi (`VCall`) dan email dukungan. Di **Audience**
   pilih **External**.
3. Di **Clients** buat client baru, jenis **Web application**. Di **Authorized redirect URIs** isi
   `https://<id-proyek-supabase>.supabase.co/auth/v1/callback`. Salin **Client ID** dan **Client secret**.
4. Kembali ke **Audience**, ketuk **Publish app**. VCall hanya meminta email dan nama, jadi tidak perlu verifikasi dari
   Google. Selama masih berstatus Testing, hanya email yang didaftarkan sebagai test user yang bisa masuk.

### 2. Supabase

1. **Authentication, Sign In / Providers, Google:** aktifkan, tempel Client ID dan Client secret, simpan.
2. Di halaman yang sama pastikan **Allow new users to sign up** menyala. Yang menentukan siapa boleh masuk adalah VCall.
3. **Authentication, URL Configuration, Redirect URLs:** tambahkan `https://<alamat-vcall>/auth/callback/**`.
   Saat server menyala, alamat persisnya juga dicetak di log. Jangan ubah **Site URL** bila proyek ini dipakai aplikasi lain.
4. Catat `SUPABASE_URL` (`https://<id-proyek>.supabase.co`) dan kunci publishable (`sb_publishable_...`) dari
   **Project Settings, API Keys**.

Bila proyek Supabase dipakai bersama aplikasi lain, akun VCall ikut muncul di daftar Users proyek itu. Pastikan kebijakan
RLS aplikasi lain membatasi data per pengguna (misalnya `auth.uid() = user_id`), bukan "semua pengguna yang login".

### 3. Penyimpanan di Supabase (hanya untuk Render)

1. **SQL Editor:** tempel isi [`supabase/vcall.sql`](supabase/vcall.sql), jalankan.
2. Buat kunci acak, misalnya dengan `openssl rand -base64 32`. Jalankan baris `insert` di akhir file SQL itu dengan
   kunci tersebut, lalu isi kunci yang sama di `VCALL_DB_KEY`.

Tabelnya diberi keterangan `[VCall]` dan tidak bisa dibaca atau ditulis lewat API Supabase. Server hanya memakai dua
fungsi (`vcall_load`, `vcall_save`) yang menolak permintaan tanpa kunci yang benar.

## Docker

Cocok untuk VPS, mini PC, NAS, atau Raspberry Pi (64-bit) yang selalu menyala. Server tidak pernah tidur dan data
tersimpan di volume, jadi tidak butuh penyimpanan Supabase.

```bash
git clone https://github.com/naidanamrep/meet.git vcall
cd vcall
cp .env.example .env
nano .env      # isi ADMIN_EMAIL, SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, PUBLIC_URL
```

Kamera dan notifikasi di HP hanya jalan lewat **HTTPS**. Pilih salah satu:

**A. Server dengan IP publik dan domain sendiri.** Arahkan DNS (record A) domain ke IP server, buka port 80 dan 443,
isi `DOMAIN=vcall.domainmu.com` dan `PUBLIC_URL=https://vcall.domainmu.com`, lalu:

```bash
docker compose --profile caddy up -d --build
```

Caddy mengambil dan memperpanjang sertifikat HTTPS sendiri. Server seperti ini juga bisa menjalankan relay TURN sendiri,
lihat [TURN, pilihan B](#b-relay-sendiri-di-server-docker).

**B. Komputer di rumah tanpa IP publik (Cloudflare Tunnel).** Butuh domain yang dikelola Cloudflare.

1. Di dashboard Cloudflare Zero Trust buat tunnel baru (Networks, Tunnels), jenis Cloudflared. Salin tokennya.
2. Tambahkan public hostname, misalnya `vcall.domainmu.com`, dengan service `http://vcall:3000`.
3. Isi `CLOUDFLARE_TUNNEL_TOKEN` dan `PUBLIC_URL=https://vcall.domainmu.com`, lalu:

```bash
docker compose --profile tunnel up -d --build
```

Tidak perlu membuka port di router.

**Perintah lain:**

| Keperluan | Perintah |
|---|---|
| Lihat log (termasuk alamat yang harus ditambahkan di Supabase) | `docker compose logs -f vcall` |
| Perbarui ke versi terbaru | `git pull`, lalu perintah `up` yang sama seperti di atas |
| Cadangkan data | `docker compose cp vcall:/app/data ./cadangan` |
| Pulihkan cadangan | `docker compose cp ./cadangan/. vcall:/app/data` lalu `docker compose restart vcall` |
| Coba di komputer sendiri tanpa HTTPS | `docker compose up -d --build`, buka `http://localhost:3000` |

Volume `vcall-data` berisi data pengguna dan kunci notifikasi. Jangan memakai `docker compose down -v`: bila volume
terhapus, semua perangkat harus masuk dan mengaktifkan notifikasi lagi.

**Image siap pakai.** Setiap perubahan di cabang `main` dibuat jadi image untuk amd64 dan arm64 di
`ghcr.io/naidanamrep/meet:latest`. Untuk memakainya tanpa build, isi `VCALL_IMAGE=ghcr.io/naidanamrep/meet:latest`
di `.env`, jalankan `docker compose pull vcall`, lalu perintah `up` tanpa `--build`.

Kontainer berjalan sebagai pengguna biasa (bukan root), dengan sistem file read-only, tanpa capability Linux, dan
dibatasi 256 MB RAM. Port 3000 hanya terbuka untuk komputer itu sendiri (`127.0.0.1`); akses dari luar lewat Caddy
atau tunnel.

## Render (gratis, tanpa server sendiri)

1. Siapkan penyimpanan Supabase (langkah 3 di atas).
2. Buka [render.com/deploy?repo=https://github.com/naidanamrep/meet](https://render.com/deploy?repo=https://github.com/naidanamrep/meet).
   `render.yaml` sudah menyiapkan paket gratis di region Singapura.
3. Isi `ADMIN_EMAIL`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, dan `VCALL_DB_KEY`. `PUBLIC_URL` tidak perlu diisi.
4. Setelah alamatnya jadi (`https://<nama>.onrender.com`), tambahkan `https://<nama>.onrender.com/auth/callback/**`
   di Redirect URLs Supabase.
5. Atur Cloudflare TURN ([TURN, pilihan A](#a-cloudflare-turn-disarankan)). Render hanya meneruskan lalu lintas web,
   jadi server di Render tidak bisa menjadi relay sendiri. Tanpa TURN, panggilan lewat data seluler sering gagal.

Paket gratis Render tidur setelah 15 menit tanpa aktivitas. Saat VCall dibuka lagi, server butuh sekitar satu menit
untuk bangun. Panggilan tetap sampai ke perangkat yang tertutup, tetapi pemanggil menunggu server bangun dulu. Untuk
pemakaian sehari-hari, Docker lebih andal.

## Memasang di tiap perangkat

Buka alamat VCall (misalnya `https://vcall.domainmu.com`) di tiap perangkat.

### iPhone 17

1. Di **Safari**, ketuk **•••**, lalu **Bagikan**, lalu **Tambah ke Layar Utama**. Biarkan **Buka sebagai App Web**
   menyala, lalu ketuk **Tambah**.
2. Buka VCall **dari ikon di Layar Utama**, ketuk **Masuk dengan Google**, pilih akun di Safari. Bila muncul kode 4
   angka, ketik di VCall.
3. Ketuk **Aktifkan notifikasi**, lalu **Izinkan**. Di iPhone, notifikasi hanya bekerja dari ikon Layar Utama.
4. Disarankan: **Pengaturan, Notifikasi, VCall**: nyalakan **Suara**, **Layar Terkunci**, dan **Banner** dengan gaya
   **Tetap**, supaya panggilan tidak terlewat. Bila memakai Fokus (Jangan Ganggu), tambahkan VCall ke aplikasi yang
   diizinkan.
5. Izinkan kamera dan mikrofon saat menelepon pertama kali. Bila izinnya ditanyakan terus, atur
   **Pengaturan, Apps, Safari, Kamera** dan **Mikrofon** ke **Izinkan**.

### iQOO 12

1. Di **Chrome**, ketuk **⋮**, lalu **Tambahkan ke layar utama**, lalu **Instal**.
2. Buka dari ikon, masuk dengan Google, lalu ketuk **Aktifkan notifikasi**.
3. Supaya notifikasi panggilan tidak ditahan sistem: **Setelan, Baterai, Konsumsi daya latar belakang, Chrome**,
   izinkan aktivitas latar belakang.
4. Supaya panggilan muncul di atas aplikasi lain: **Setelan, Notifikasi & bilah status, Kelola notifikasi, VCall**.
   Nyalakan **Izinkan notifikasi**, **Banner** (notifikasi mengambang), **Layar kunci**, **Suara**, dan **Getar**.

### Xiaomi Pad 8 Pro

1. Di **Chrome**, ketuk **⋮**, lalu **Tambahkan ke layar utama**, lalu **Instal**.
2. Buka dari ikon, masuk dengan Google, lalu ketuk **Aktifkan notifikasi**.
3. Di HyperOS: **Setelan, Aplikasi, Kelola aplikasi, Chrome**: Penghemat baterai **Tanpa batasan**, nyalakan
   **Mulai otomatis**, dan izinkan notifikasi.
4. Supaya panggilan muncul di atas aplikasi lain: **Setelan, Notifikasi & Pusat kontrol, Notifikasi aplikasi, VCall**.
   Nyalakan **Notifikasi mengambang**, **Notifikasi layar kunci**, dan **Suara**.

Di Android, notifikasi VCall diterima lewat Chrome, jadi pengaturan baterai Chrome yang menentukan apakah notifikasi
sampai. Tampilannya (mengambang, layar kunci, suara) diatur di aplikasi VCall; di beberapa versi sistem pengaturannya
ada di Chrome. Nama menu bisa sedikit berbeda tergantung versi sistem.

## Dering dan notifikasi

| Keadaan | Android (iQOO, Pad) | iPhone |
|---|---|---|
| VCall terbuka | Layar panggilan masuk penuh, nada dering, dan getar | Layar panggilan masuk penuh dan nada dering |
| VCall tertutup, layar terkunci, atau sedang membuka aplikasi lain | Notifikasi muncul di atas aplikasi lain dengan tombol **Tolak** dan **Jawab**. Notifikasi dan bunyinya diulang tiap 5 detik sampai diangkat (maksimal 45 detik) | Satu notifikasi berbunyi. Ketuk untuk membuka layar panggilan masuk |
| Notifikasi diusap | Berhenti berdering. Pemanggil tetap menunggu, dan panggilan masih bisa dijawab dari VCall | Sama |
| Tidak diangkat | Notifikasi "Panggilan tak terjawab", tetap ada sampai dibaca | Sama |
| Dijawab atau ditolak di perangkat lain dengan akun yang sama | Dering berhenti, notifikasi diganti "Panggilan dijawab di perangkat lain" | Sama |

Notifikasi dikirim dengan prioritas tinggi, jadi tetap sampai walau HP sedang hemat daya. Bila VCall yang sedang
berdering ditutup sistem (misalnya memori penuh), server meneruskan deringnya lewat notifikasi dalam 3 detik.

### Nada dering

Pilih di **Pengaturan, Nada dering**. Ketuk salah satu untuk mendengar contohnya.

* **Klasik:** kring-kring seperti telepon rumah (bawaan).
* **Marimba:** lembut dan bernada, gaya nada dering HP pada umumnya.
* **Digital:** bip pendek bernada tinggi.

Nada dering dibuat langsung oleh aplikasi, tanpa file suara, dan dikeraskan dengan kompresor supaya lantang tanpa pecah.
Aplikasi web tidak bisa memakai nada dering bawaan HP, jadi:

* Di Android, keras nada dering di aplikasi mengikuti **volume media**. Saat VCall tertutup, bunyi berasal dari suara
  notifikasi VCall, yang bisa diganti di pengaturan notifikasi VCall (bagian **Suara**).
* Di iPhone, mode senyap juga membuat nada dering VCall senyap, seperti telepon biasa. Saat VCall tertutup, bunyinya
  adalah suara notifikasi iPhone.
* Nada dering di dalam aplikasi baru bisa berbunyi setelah layar pernah disentuh sejak VCall dibuka (aturan browser).

## Saat menelepon

* Tombol bawah: **⋯** (kualitas dan info koneksi), kamera, mic, akhiri. Tombol samping: tambah orang dan ganti kamera.
* Kualitas bisa diganti di tengah panggilan: **Hemat** (360p), **Normal** (480p), **HD** (720p). Bawaannya diatur di
  Pengaturan di Beranda.
* Ketuk layar untuk memunculkan atau menyembunyikan tombol. Ketuk dua kali video untuk beralih antara penuh dan utuh.
* **Ketuk jendela kecil** untuk menukar: wajahmu yang besar dan lawan bicara kecil, atau sebaliknya. Untuk panggilan
  berdua dengan kamera menyala.
* **Geser jendela kecil** ke pojok mana saja. Begitu dilepas, jendela menempel ke pojok terdekat dan posisinya diingat.
* **Jendela mengambang (Android):** ketuk tombol di kiri atas sebelum membuka aplikasi lain. Video lawan bicara tetap
  tampil di jendela kecil di atas aplikasi lain dan suara tetap jalan. Bila Chrome di HP sudah mendukungnya, jendela ini
  muncul otomatis saat pindah aplikasi. Kameramu mati selama VCall di latar belakang supaya HP tidak panas; lawan bicara
  melihat "Video dijeda".
* Maksimal 4 orang per panggilan.
* Koneksi ke server putus sebentar (misalnya pindah dari Wi-Fi ke data seluler)? Panggilan tetap jalan, dan VCall
  menyambung ulang sendiri.

## TURN (wajib untuk data seluler)

**Gejala tanpa TURN:** lancar di Wi-Fi, tetapi lewat data seluler panggilan berhenti di "Menghubungkan…" lalu gagal.
Operator seluler memakai CGNAT, yang sering memblokir sambungan langsung antar HP.

**Cara kerjanya sama dengan WhatsApp.** Video dan suara dikirim langsung antar HP bila bisa. Bila jaringan memblokir,
lewat server relay (TURN). Relay hanya meneruskan paket yang terenkripsi (DTLS-SRTP), jadi isi panggilan tidak bisa
dibuka oleh relay, juga tidak oleh server VCall. Pemilihan jalurnya otomatis di setiap panggilan.

Pilih salah satu cara di bawah. Setelah itu buka **Pengaturan, Koneksi** di VCall: **Jalur cadangan (TURN)** harus
**Aktif**. Ketuk **Uji** sambil memakai data seluler; hasilnya harus **Berfungsi di jaringan ini**. Saat menelepon,
**⋯**, **Info koneksi** menunjukkan jalurnya: `langsung` atau `lewat TURN`.

### A. Cloudflare TURN (disarankan)

Bisa dipakai di Render maupun Docker. Relay Cloudflare tersebar di ratusan lokasi dan HP otomatis tersambung ke yang
terdekat. Relay ini juga lolos dari jaringan kantor atau kampus yang hanya membuka port 443.

1. Masuk ke [dashboard Cloudflare](https://dash.cloudflare.com/), buka **Realtime**, lalu **TURN Server**.
2. Buat TURN key. Salin **Key ID** dan **secret**-nya. Secret hanya tampil sekali.
3. Isi `CF_TURN_KEY_ID` dengan Key ID dan `CF_TURN_API_TOKEN` dengan secret:
   * Render: buka layanan vcall, **Environment**, tambahkan dua variabel itu, lalu simpan. Server menyala ulang sendiri.
   * Docker: isi di `.env`, lalu jalankan lagi perintah `up` yang sama.
4. Di log server muncul `TURN: Cloudflare aktif.` Bila muncul `PERINGATAN: Cloudflare TURN gagal`, periksa dua nilai
   tadi.

Server meminta kredensial sementara ke Cloudflare (berlaku 48 jam) dan membagikannya ke perangkat. Key ID dan secret
tidak pernah dikirim ke HP.

**Biaya:** 1.000 GB pertama setiap bulan gratis, setelah itu $0,05 per GB. Yang dihitung hanya panggilan yang lewat
relay. Satu jam video call kualitas Normal lewat relay memakai sekitar 0,3 sampai 0,7 GB, jadi jatah gratis cukup untuk
lebih dari 1.000 jam per bulan.

### B. Relay sendiri di server Docker

Untuk server dengan IP publik (VPS) dan domain yang mengarah langsung ke server itu, misalnya pilihan A di
[Docker](#docker). Relay berjalan di server sendiri dengan [coturn](https://github.com/coturn/coturn), tanpa pihak lain.
Tidak bisa untuk Render, dan tidak bisa untuk komputer rumah lewat Cloudflare Tunnel.

1. Buat kunci: `openssl rand -hex 32`, lalu isi ke `TURN_SECRET` di `.env`.
2. Buka port di firewall server (dan di security group penyedia VPS): **3478 UDP dan TCP**, serta **49160-49260 UDP**.
3. Jalankan dengan profil `turn` tambahan:

   ```bash
   docker compose --profile caddy --profile turn up -d --build
   ```

4. Di log (`docker compose logs vcall`) muncul `TURN: server sendiri (turn:vcall.domainmu.com:3478...)`.

Alamat relay otomatis mengikuti `PUBLIC_URL`. Bila domainnya lewat proxy Cloudflare (awan oranye), relay tidak bisa
dihubungi lewat domain itu: isi `TURN_URLS=turn:<IP server>:3478?transport=udp,turn:<IP server>:3478?transport=tcp`.
IP publik dideteksi otomatis; bila salah, isi `TURN_EXTERNAL_IP`.

Kredensial dibuat per perangkat dan habis sendiri setelah 48 jam, jadi kredensial yang tersalin dari HP tidak bisa
dipakai selamanya. Relay menolak meneruskan ke alamat jaringan dalam (privat, loopback, metadata cloud), berjalan tanpa
root, dengan sistem file read-only dan batas 128 MB RAM. Pengaturannya ada di `turnserver.conf`. Relay ini tanpa TLS
(port 443 dipakai Caddy), jadi untuk jaringan yang hanya membuka port 443, Cloudflare TURN lebih andal.

### C. Server TURN lain

Server TURN apa pun dengan akun tetap: isi `TURN_URLS` (dipisah koma), `TURN_USERNAME`, dan `TURN_CREDENTIAL`.
Misalnya [Open Relay dari Metered](https://www.metered.ca/tools/openrelay/), gratis 20 GB per bulan setelah daftar.
Server coturn sendiri dengan `use-auth-secret` cukup diisi `TURN_URLS` dan `TURN_SECRET`.

## Keamanan

* Hanya email yang diizinkan atau diundang yang bisa masuk, dan hanya teman yang bisa menelepon.
* Video dan suara dienkripsi (DTLS-SRTP, bawaan WebRTC) dan mengalir langsung antar perangkat. Lewat relay TURN pun
  isinya tetap terenkripsi; relay hanya meneruskan.
* Kredensial TURN dibuat per perangkat dan habis setelah 48 jam. Kunci Cloudflare dan `TURN_SECRET` tidak pernah
  dikirim ke HP.
* Server tidak menyimpan token Google atau Supabase. Token perangkat dihitung ulang dari kunci rahasia server, jadi
  tidak ada token di database.
* Login dari Safari terikat ke browser yang memulainya. Bila hasil login dibuka di browser lain, VCall meminta kode 4
  angka (maksimal 5 kali salah), dan tautan login hanya berlaku sekali. Ini mencegah orang lain memancing kamu masuk
  lewat tautan miliknya.
* Permintaan dari situs lain ditolak. Halaman dikirim dengan header keamanan (CSP, HSTS, dan lainnya).
* Bila HP hilang: **Keluar dari semua perangkat** dari perangkat lain.

## Variabel lingkungan

| Variabel | Wajib | Keterangan |
|---|---|---|
| `ADMIN_EMAIL` | ya | Email Google pemilik. Boleh lebih dari satu, pisahkan dengan koma. Selalu boleh masuk. |
| `SUPABASE_URL` | ya | `https://<id-proyek>.supabase.co` |
| `SUPABASE_PUBLISHABLE_KEY` | ya | Kunci publishable (`sb_publishable_...`). Kunci `anon` lama juga bisa, lewat `SUPABASE_ANON_KEY`. |
| `PUBLIC_URL` | ya, kecuali di Render | Alamat HTTPS VCall, misalnya `https://vcall.domainmu.com`. |
| `VCALL_DB_KEY` | hanya Render | Kunci penyimpanan di Supabase. Bila kosong, data disimpan di `DATA_DIR/state.json`. |
| `VAPID_SECRET` | tidak | Bila kosong, kunci notifikasi dibuat sekali dan disimpan di `DATA_DIR/vapid.json`. Render mengisinya otomatis. |
| `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN` | untuk data seluler | Cloudflare TURN: Key ID dan secret TURN key. Lihat [TURN](#turn-wajib-untuk-data-seluler). |
| `TURN_SECRET` | tidak | Relay sendiri (coturn dengan `use-auth-secret`): kredensial sementara per perangkat. |
| `TURN_URLS` | tidak | Alamat relay sendiri, dipisah koma. Bila kosong dan `TURN_SECRET` diisi: `turn:<domain PUBLIC_URL>:3478`, UDP dan TCP. |
| `TURN_USERNAME`, `TURN_CREDENTIAL` | tidak | Akun tetap untuk server TURN lain, bila tanpa `TURN_SECRET`. |
| `STUN_URLS` | tidak | Bawaan: STUN Google dan Cloudflare. |
| `PORT`, `HOST`, `DATA_DIR` | tidak | Bawaan `3000`, `0.0.0.0`, `./data`. |

Khusus Docker (`docker-compose.yml`): `DOMAIN` (profil caddy), `CLOUDFLARE_TUNNEL_TOKEN` (profil tunnel),
`TURN_EXTERNAL_IP` (profil turn, bawaan dideteksi otomatis), `VCALL_IMAGE`, `VCALL_BIND` (bawaan `127.0.0.1`), dan
`VCALL_PORT` (bawaan `3000`).

## Keterbatasan

* **Panggilan masuk saat VCall tertutup tampil sebagai notifikasi**, bukan layar telepon penuh seperti WhatsApp, dan
  bunyinya suara notifikasi, bukan nada dering HP. Layar telepon penuh dan nada dering sistem hanya bisa dipakai aplikasi
  native: di Android lewat aplikasi .apk, di iPhone lewat CallKit, yang butuh Mac dan akun Apple Developer. Di iPhone
  notifikasinya juga hanya berbunyi sekali.
* Di iPhone, bila pindah aplikasi saat menelepon, kamera mati dan suara bisa ikut terhenti sampai kembali ke VCall.
  Jendela mengambang di aplikasi web Layar Utama dilaporkan ditolak iPhone (iOS 18). VCall tetap mencobanya; bila
  ditolak, tombolnya disembunyikan.
* Notifikasi di Android butuh layanan Google Play (ROM global). Tablet ber-ROM China tanpa layanan Google tidak menerima
  panggilan saat VCall tertutup.
* Maksimal 4 orang per panggilan, karena setiap HP terhubung langsung ke setiap HP lain.
* Tanpa relay TURN, panggilan lewat data seluler sering gagal tersambung. Lihat [TURN](#turn-wajib-untuk-data-seluler).
* Proyek Supabase gratis dijeda setelah 7 hari tanpa aktivitas. Selama dijeda, login baru gagal sampai proyek
  dipulihkan dari dashboard Supabase. Di Docker, perangkat yang sudah masuk tetap bisa menelepon. Di Render, server juga
  tidak bisa memuat data sampai proyek dipulihkan.

## Pengujian

```bash
npm install
npm install --no-save playwright && npx playwright install chromium
sudo apt install coturn    # opsional: untuk uji panggilan lewat relay
npm test
```

Menjalankan server sungguhan, Supabase tiruan, dan beberapa "perangkat" Chromium (ukuran layar iPhone 17, iQOO 12, dan
Xiaomi Pad) dengan kamera palsu. Yang diuji antara lain: login Google termasuk kode 4 angka di iPhone, akun yang belum
diundang, tambah dan terima teman, video call yang berdering di semua perangkat penerima, menukar dan menggeser jendela
kecil, jendela mengambang, panggilan grup bertiga, koneksi putus dan server restart di tengah panggilan, pilihan nada
dering, notifikasi panggilan saat VCall tertutup aplikasi lain (Tolak dari notifikasi dan panggilan tak terjawab),
keluar dari semua perangkat, dan service worker yang tidak tertimpa halaman "server sedang bangun". Screenshot disimpan
di `test-output/`.

Notifikasi push diuji dengan layanan push tiruan (`test/fake-services.js`) yang membuka isi tiap notifikasi: dicoba ulang
saat layanan push gangguan, dering berulang di Android dan sekali di iPhone, notifikasi tak terjawab, dan dering yang
menyusul lewat push bila VCall yang sedang berdering ditutup sistem. Tidak ada yang dikirim ke Google atau Apple.

TURN diuji dengan Cloudflare tiruan di file yang sama: kredensial sementara 48 jam per perangkat, daftar alamat
Cloudflare yang dirampingkan, peringatan saat kunci salah, dan status di Pengaturan. Bila coturn terpasang, kedua "HP"
dipaksa hanya boleh lewat relay (seperti jaringan yang memblokir sambungan langsung), dan video call harus tetap
tersambung. Tanpa coturn, uji itu dicatat sebagai dilewati.

## Struktur

```
server.js              server: file statis, WebSocket, login Google, teman, Web Push, TURN
push.js                Web Push tanpa library (VAPID dan enkripsi aes128gcm)
public/index.html      tampilan: masuk, beranda, panggilan masuk, panggilan
public/app.js          logika WebRTC dan tampilan, termasuk semua pengaturan anti-panas
public/style.css       gaya
public/sw.js           service worker: notifikasi panggilan dan cache
public/masuk.html      halaman hasil login Google (dibuka di Safari atau jendela login)
supabase/vcall.sql     tabel dan fungsi penyimpanan di Supabase (untuk Render)
Dockerfile, docker-compose.yml, Caddyfile, .env.example    Docker
turnserver.conf        pengaturan relay TURN sendiri (profil Docker "turn")
render.yaml            Render
test/e2e.js            uji ujung ke ujung
test/fake-services.js  layanan push dan Cloudflare TURN tiruan untuk uji
```
