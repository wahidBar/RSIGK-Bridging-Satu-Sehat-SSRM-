# SSRME Express

Integrasi **SATUSEHAT Rekam Medis Elektronik (SSRME)** sesuai Juknis V2.0 — Node.js + Express.
Mendukung **sandbox (dev)** dan **production** dengan credential terpisah.

## Alur
```
SIMRS ──(X-API-Key)──▶ app ini ──▶ OAuth2 token ──▶ POST /ssrme/v2/ntl/chl  (consent link)
                                              └──▶ POST /ssrme/v2/ntl/shl  (shlinkUrl → buka SSRME)
```
Client Secret & access token hanya ada di backend ini, tidak pernah dikirim ke browser maupun ditulis ke log.

## Setup
```bash
npm install
cp .env.example .env     # isi credential sandbox dan/atau production
npm run dev
npm test
```

## Memilih environment
| Cara | Keterangan |
|---|---|
| `SATUSEHAT_ENV=sandbox` / `production` | Default server (wajib benar saat deploy) |
| Header `X-SS-Env: sandbox\|production` | Override per-request, **hanya** jika `NODE_ENV!=production` dan `ALLOW_ENV_OVERRIDE=true` |

Organization ID/Name selalu diambil dari konfigurasi server per-environment (ID sandbox ≠ ID production).

## Endpoint (semua butuh header `X-API-Key`)
| Method | Path | Fungsi |
|---|---|---|
| GET | `/health` | Health check (tanpa auth) |
| GET | `/api/ssrme/config` | Environment & organisasi aktif |
| GET | `/api/ssrme/ping` | Tes credential (ambil token) |
| POST | `/api/ssrme/consent` | CHLink → `verificationUrl` untuk pasien |
| POST | `/api/ssrme/open` | SHLink → `shlinkUrl` untuk buka SSRME |
| POST | `/api/ssrme/access` | **Gabungan** untuk tombol di SIMRS (lihat bawah) |

Body:
```json
{
  "patient_id": "P20395079728",
  "patient_name": "Tn. Asep Mulyana",
  "practitioner_id": "10009880010",
  "practitioner_name": "dr. Ratna Dewi, Sp.M",
  "operator_id": "user-simrs-123"
}
```
Emergency: tambahkan `"emergency": true, "emergency_reason": "...", "companion_name": "...", "companion_relation": "...", "companion_contact": "..."`.

### `/access`
- Normal → coba SHLink. Jika `CONSENT_REQUIRED`, otomatis buat CHLink → `{"status":"CONSENT_REQUIRED","data":{"verificationUrl":...}}`. Setelah pasien consent via SATUSEHAT Mobile, panggil lagi → `{"status":"READY","data":{"shlinkUrl":...}}`.
- Emergency → CHLink dengan `type_medical_summary: "EMERGENCY"`, lalu SHLink.

Contoh:
```bash
curl -X POST http://localhost:3000/api/ssrme/access \
  -H "X-API-Key: $APP_API_KEY" -H "X-SS-Env: sandbox" -H "Content-Type: application/json" \
  -d '{"patient_id":"P2039...","patient_name":"Tn. A","practitioner_id":"1000...","practitioner_name":"dr. B"}'
```

## Modul KYC (SATUSEHAT Mobile)
Memakai token & environment yang sama dengan SSRME (`X-SS-Env` juga berlaku). Header `X-API-Key` wajib.

| Method | Path | Fungsi |
|---|---|---|
| POST | `/api/kyc/generate-url` | URL form validasi KYC (iframe) + `data.token` (token sesi) |
| POST | `/api/kyc/challenge-code` | Kode verifikasi yang muncul di SATUSEHAT Mobile pasien |

Alur: **generate-url** (petugas) lalu **challenge-code** (pasien) dengan `frame_token` = `data.token` dari langkah pertama.

```bash
curl -X POST localhost:3000/api/kyc/generate-url -H "X-API-Key: $APP_API_KEY" -H "Content-Type: application/json" \
  -d '{"agent_name":"Nama Petugas","agent_nik":"3201xxxxxxxxxxxx"}'      # -> data.url, data.token
curl -X POST localhost:3000/api/kyc/challenge-code -H "X-API-Key: $APP_API_KEY" -H "Content-Type: application/json" \
  -d '{"nik":"3201xxxxxxxxxxxx","name":"Budi Santoso","frame_token":"<data.token>"}'
```

### Menonaktifkan sementara modul SSRME

Set `ENABLE_SSRME=false` lalu restart server untuk menyembunyikan tab SSRME dan menolak endpoint `/api/ssrme/*`, `/api/patients/ssrme`, serta endpoint SSRME internal UI. Modul KYC dan endpoint pasien lainnya tetap aktif. Untuk mengaktifkannya kembali, hapus variabel tersebut atau set `ENABLE_SSRME=true`, lalu restart server. Nilai default-nya `true`.

### Enkripsi KYC (`generate-url` & `challenge-code`)
SATUSEHAT menolak JSON polos pada `generate-url` (`"missing begin tag"`) maupun `challenge-code` (`"Failed to decrypt message"`). Aplikasi ini mengenkripsi kedua endpoint otomatis:
- AES-256-GCM (IV 12 byte), kunci AES dibungkus **RSA-OAEP SHA-256** dengan public key SATUSEHAT
- payload `wrappedKey || IV || ciphertext || tag` -> Base64 (baris 76 + CRLF) -> `-----BEGIN/END ENCRYPTED MESSAGE-----` (`text/plain`)
- `generate-url`: mengirim `{agent_name, agent_nik, public_key}` dengan `public_key` RSA 2048 sesi sementara. Private key sesi disimpan sementara di memory (TTL 30 menit) untuk mendekripsi respons `generate-url` dan `challenge-code`.
- `challenge-code`: wajib membawa `frame_token` (dari `data.token` hasil `generate-url`) yang dikirim sebagai header `X-Frame-Token`; respons terenkripsi didekripsi memakai private key sesi tersebut. (Catatan: pada Production, `request_per_nik` tidak diaktifkan oleh SATUSEHAT — pasien melihat kode verifikasi langsung di aplikasi SATUSEHAT Mobile).
- Public key bawaan sudah dipisahkan otomatis untuk **sandbox** dan **production**, dan tetap dapat ditimpa lewat `SS_<ENV>_KYC_PUBLIC_KEY[_FILE]`.
- Bila SATUSEHAT menolak format baris, coba `KYC_ARMOR_LINE_WIDTH=0` (Base64 satu baris).
- Server kadang membalas **HTTP 200 dengan `metadata.code` 400**; aplikasi memetakannya ke status 400 beserta detail (`data.error`).

Uji manual di Postman (request langsung): `node scripts/kyc-encrypt.js --name "..." --nik <16 digit>` lalu tempel ke `encrypted_payload`; dekripsi respons dengan `node scripts/kyc-decrypt.js respons.txt`.

Catatan:
- `X-Frame-Token` (dari `frame_token`) berasal dari SDK pihak ketiga, **tidak disebut dokumen resmi**; dikirim hanya jika diisi.
- NIK dimasking di audit log; kode verifikasi dan URL/token validasi tidak dicatat dan dikirim `no-store`.
- URL KYC production diasumsikan `https://api-satusehat.kemkes.go.id/kyc/v1` (dokumen hanya mencontohkan sandbox).
- Satu Client ID hanya untuk satu Organization ID; jika dilanggar: `resource cannot be accessed due to business rule`.

## Postman Collection (KYC)
Folder `postman/`:
- `SATUSEHAT-KYC.postman_collection.json` - 16 request, test script, dan contoh respons (sukses & error)
- `SATUSEHAT-KYC-Sandbox.postman_environment.json` / `...-Production.postman_environment.json`

Isi di environment: `client_id`, `client_secret` (request langsung ke SATUSEHAT), `app_base_url`, `app_api_key` (via aplikasi), lalu data uji `patient_nik`, `patient_name`, `agent_name`, `agent_nik`. Variabel rahasia bertipe *secret* dan dikosongkan. Jangan commit environment yang sudah terisi.

Folder: `0. Autentikasi` - `1. KYC langsung ke SATUSEHAT` (token otomatis via pre-request) - `2. KYC via aplikasi` (status, KYC, negative tests).
Urutan uji: Generate URL (form validasi/iframe + token sesi) lalu Challenge Code (kode muncul di SATUSEHAT Mobile).

## Keamanan
- API key (timing-safe), helmet, rate limit terpisah untuk integrasi `/api` dan UI `/ui-api`, body limit. Traffic API SIMRS tidak menghabiskan batas request UI atau endpoint logout.
- `shlinkUrl`/`verificationUrl` diperlakukan sensitif: `Cache-Control: no-store`, tidak di-log/audit.
- Audit trail lokal `logs/audit.jsonl` (siapa, pasien, dokter, env, emergency + alasan, request_id).
- Pasang di belakang HTTPS (reverse proxy) — wajib sesuai juknis. Batasi akses jaringan ke aplikasi ini hanya dari server SIMRS.
- Jangan letakkan repository di bawah document root web server tanpa aturan `deny`; akses langsung ke `public/` akan melewati middleware SSO Express.
- Test UI (`/`) otomatis mati di production.

### Login SSO untuk UI
UI dan endpoint internal `/ui-api/*` hanya dapat diakses setelah login SSO. `POST /auth/sso` menerima form-urlencoded `sso_token` dari PHP, memverifikasi JWT HS256 (issuer `billing2`, audience `satu-sehat`, usia maksimal 60 detik), lalu membuat session baru. `jti` disimpan sekali pakai di Redis selama 120 detik. Session dan pencatatan `jti` menggunakan Redis; tidak ada fallback ke MemoryStore. Session berakhir setelah 30 menit tanpa aktivitas.

Untuk logout berantai, arahkan browser dari SIMRS ke `https://<host-satu-sehat>/auth/logout`. Route ini menghapus session Satu Sehat dan cookie, lalu memeriksa koneksi ke `SSO_LOGOUT_RETURN_URL`. Jika host utama tidak bisa dijangkau atau timeout, browser otomatis dialihkan ke `SSO_LOGOUT_FALLBACK_URL`. URL ditentukan di konfigurasi server, bukan dari parameter request:
```bash
SSO_LOGOUT_RETURN_URL=http://sobat.rs/rsig/billing/logout_proc.php
SSO_LOGOUT_FALLBACK_URL=http://192.168.0.150/rsig/billing/logout_proc.php
```

Atur environment variable di Express:
```bash
SATU_SEHAT_SSO_SECRET=<nilai-rahasia-acak-minimal-32-karakter-yang-sama-dengan-PHP>
SESSION_SECRET=<rahasia-session-acak-lain-minimal-32-karakter>
REDIS_URL=redis://localhost:6379
```
Gunakan `rediss://` untuk koneksi Redis TLS bila sesuai deployment. Jangan commit nilai rahasia. Jika rahasia SSO diaktifkan, server menolak konfigurasi yang tidak memiliki Redis atau `SESSION_SECRET` terpisah. Cookie session memakai `httpOnly`, `sameSite=lax`, dan `secure` otomatis di production; production wajib diakses melalui HTTPS.
UI memang mati secara default di production; jika UI ini memang akan dipakai, aktifkan `ENABLE_TEST_UI=true` secara eksplisit. UI tetap mensyaratkan SSO dan session Redis.

Route API integrasi `/api/*` tetap memakai autentikasi `X-API-Key` yang sudah ada dan tidak dialihkan ke session browser. `/health` tetap publik.

## Catatan implementasi (verifikasi dengan Postman Collection resmi `s.kemkes.go.id/postmanssrme`)
1. Juknis hanya menyebut `type_medical_summary: "EMERGENCY"` pada CHLink; field form emergency (alasan, pengantar/wali) di app ini dicatat di audit lokal, tidak dikirim ke SATUSEHAT.
2. Prasyarat SIP dokter aktif & data kunjungan real-time divalidasi oleh SATUSEHAT, bukan oleh app ini.
