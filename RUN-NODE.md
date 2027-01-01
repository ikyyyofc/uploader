# Run langsung dengan Node.js (tanpa Docker)

Instalasi sekali:
```bash
npm ci --omit=dev
npx playwright install --with-deps chromium
```

Jalankan:
```bash
node server.js
```

## Env yang berguna
- `CAPSOLVER_KEY`: bypass browser Turnstile (paling hemat RAM, direkomendasikan untuk instance kecil).
- `UNDRESS_BROWSER_MODE=headless`: langsung headless-shell (paling hemat RAM tanpa Xvfb).
- `UNDRESS_BROWSER_HEADLESS=0`: hanya headed + Xvfb.
- `UNDRESS_NO_XVFB=1`: jangan nyalakan Xvfb sama sekali (pakai headless saja).
- `UNDRESS_PROXIES` / `UNDRESS_BROWSER_PROXY`: proxy untuk login/turnstile.
- `UNDRESS_COOKIE`: session cookie yang sudah ada (opsional).

## RAM 1GB
Tanpa CAPSOLVER, headed browser + Xvfb butuh ~300-500MB saat aktif. Kalau sering OOM:
1. Set `CAPSOLVER_KEY` (paling aman).
2. Atau `UNDRESS_BROWSER_MODE=headless` (headless-shell, tanpa Xvfb).
3. Disk: Playwright chromium ~400MB; cukup 3GB.
