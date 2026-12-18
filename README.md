# KolabPDF

Anotasi PDF bersama secara real-time, tanpa login. Cukup bagikan kode atau tautan room.

- Frontend: satu file `public/index.html` (PDF.js + SVG, vanilla JS)
- Backend: Cloudflare Worker + Durable Object SQLite (`src/worker.js`) — gratis di Workers Free plan
- Tanpa database terpusat: tiap room = 1 Durable Object, terhapus otomatis 7 hari setelah aktivitas terakhir

## Deploy (±10 menit, gratis)

Prasyarat: Node.js 18+ dan akun Cloudflare gratis (tidak perlu kartu kredit).

```bash
cd kolabpdf
npm install            # memasang wrangler
npx wrangler login     # buka browser, izinkan akses
npx wrangler deploy
```

Hasilnya URL seperti `https://kolabpdf.<subdomain-anda>.workers.dev` — langsung bisa dipakai.

### Pakai subdomain sendiri (opsional)

Kalau domain `alhazed.my.id` sudah dikelola di Cloudflare: Dashboard → Workers & Pages → kolabpdf → Settings → Domains & Routes → Add → Custom domain → `pdf.alhazed.my.id`.

### Halaman di-hosting terpisah (mis. Vercel)

Bila `index.html` tidak dilayani Worker yang sama, tambahkan sebelum `<script>` utama:

```html
<script>window.KOLABPDF_API = "https://kolabpdf.<subdomain-anda>.workers.dev";</script>
```

CORS sudah diizinkan di Worker.

## Uji lokal

```bash
npx wrangler dev       # http://localhost:8787
```

Buka di dua browser/tab berbeda (atau satu jendela samaran) untuk mencoba kolaborasi.

## Cara pakai

| Peran | Langkah |
|---|---|
| Pembuat (guru/ketua kelompok) | Isi nama → unggah PDF → bagikan kode/tautan |
| Peserta | Buka tautan, atau masukkan kode di beranda → isi nama |

Alat: Geser (G), Pena (P), Stabilo (S), Teks (T), Penghapus (E), Urungkan (Ctrl+Z), zoom (Ctrl+scroll).

Aturan hak:
- Peserta hanya bisa menghapus coretan sendiri.
- Pembuat room bisa menghapus coretan siapa pun, menghapus semua anotasi, dan menghapus room.
- Status pembuat tersimpan di browser yang dipakai untuk membuat room (bukan akun). Pindah perangkat = jadi peserta biasa.

Menyimpan hasil (menu ⋮):
- **Unduh PDF beranotasi** — coretan ditanam ke PDF (bisa dicetak / dikumpulkan).
- **Simpan/Muat cadangan (.json)** — untuk melanjutkan di room baru setelah room lama kedaluwarsa.
- Otomatis: salinan PDF + anotasi tersimpan di IndexedDB perangkat; room yang sudah terhapus dari server tetap bisa dibuka dari "Terakhir dibuka" untuk diunduh.

## Batas & kuota (Free plan)

| Hal | Batas |
|---|---|
| Ukuran PDF | 10 MB |
| Peserta per room | 60 koneksi |
| Anotasi per room | 20.000 |
| Masa simpan room | 7 hari sejak aktivitas terakhir |
| Kuota Cloudflare | 100.000 request/hari, 5 GB storage total (reset 07.00 WIB) |

Satu goresan = 1 pesan (dikirim saat pena diangkat, bukan per gerakan) agar hemat kuota.
Bila kuota harian habis, operasi gagal sementara — tidak ada tagihan otomatis.

Ubah angka di bagian atas `src/worker.js` (`TTL_MS`, `MAX_PDF_BYTES`, `MAX_PEERS`, `MAX_ANNOTS`).

## Privasi (UU PDP)

- Tidak ada akun, email, atau nama lengkap. Identitas = nama panggilan + ID acak di browser.
- Data room (PDF + anotasi) tersimpan sementara di Cloudflare dan terhapus otomatis.
- Siapa pun yang punya kode bisa masuk. Jangan unggah dokumen berisi data pribadi siswa.

## Keterbatasan versi ini

- Teks di PDF unduhan memakai Helvetica: huruf di luar Latin (Arab, emoji) diganti `?`.
- Halaman PDF yang diputar (rotate 90°) belum didukung saat ekspor.
- Tidak ada kursor langsung peserta lain (sengaja, demi kuota).
