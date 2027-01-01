# Run langsung dengan Node.js (tanpa Docker)

Provider default sekarang **NudeAI** (`UNDRESS_PROVIDER=nudeai`). Untuk NudeAI tidak perlu browser/Playwright/Turnstile.

Instalasi:
```bash
npm ci --omit=dev
node server.js
```

## NudeAI
- `NUDEAI_TOKEN`: JWT `_auth_token` dari akun NudeAI yang punya saldo. Bisa diisi lewat env atau `POST /undress/session`.
- `NUDEAI_AUTO_SIGNUP=1`: kalau token belum ada, buat akun email baru otomatis (umumnya saldo 0 kecuali dapat trial dari NudeAI).
- `NUDEAI_FRESH_ACCOUNT=1`: buat akun baru tiap job.
- `NUDEAI_COUNTRY=ID`: country_code di request create_task.

Endpoint:
- `GET /undress/health` -> status token, email, saldo.
- `POST /undress` -> `{ image | imageUrl, preset?, prompt?, wait? }` atau multipart `image`.
- `GET /undress/:id`, `GET /undress/:id/result`.
- `POST /undress/session` -> `{ token }` atau `{ cookie: "_auth_token=..." }`.

Contoh ambil cookie: login di browser, DevTools -> Application -> Cookies -> `https://nudeai.fun` -> copy value `_auth_token`. Lalu:
```bash
curl -X POST http://localhost:3000/undress/session \
  -H 'content-type: application/json' -H 'x-push-token: SECRET' \
  -d '{"token":"eyJ..."}'
```

## Fallback Razdevai
Set `UNDRESS_PROVIDER=razdevai` untuk memakai modul lama (butuh Xvfb/Playwright dan Turnstile).
