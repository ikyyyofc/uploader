/**
 * @file undress-api.js
 * Razdevai AI clothes-remover API (https://razdevai.com/id/ai-clothes-remover).
 *
 * Endpoints:
 *   GET  /undress/health         -> session + engine status
 *   POST /undress                -> create job. JSON { image | imageUrl, breastSize?, bodyFrame?, wait? }
 *                                   or multipart with file field "image".
 *   GET  /undress/:id            -> job status
 *   GET  /undress/:id/result     -> download result image
 *
 * breastSize: auto | small | medium | huge | giant
 * bodyFrame : auto | slim | curvy
 *
 * Session: env UNDRESS_COOKIE (raw Cookie header) or ./undress-session.json.
 * Without a session the module creates a throwaway account:
 *   temp mail (tempmailbackend.projonmoit.ltd) -> Turnstile token
 *   -> email OTP -> better-auth session cookie (persisted).
 * Turnstile token: CAPSOLVER_KEY env, or Playwright + display (xvfb-run -a node app.js).
 * Sign-in from a rate-limited IP: UNDRESS_PROXIES=host:port,host:port (HTTP CONNECT).
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const net = require("net");
const tls = require("tls");
const multer = require("multer");
const { spawn } = require("child_process");
require("dns").setDefaultResultOrder("ipv4first");

const BASE = "https://razdevai.com";
const SITEKEY = "0x4AAAAAAD32QrSWn8DKfQLy";
const MAIL = "https://tempmailbackend.projonmoit.ltd";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SESSION_FILE = path.join(__dirname, "undress-session.json");
const OUTPUT_DIR = path.join(__dirname, "undress-output");
const ACCOUNT_FILE = path.join(__dirname, "undress-accounts.json");
const INBOX_DIR = path.join(__dirname, "undress-inbox");
const JOB_TTL_MS = 10 * 60 * 1000;
const MAX_QUEUE = 4;
const ACCOUNT_POOL_MAX = Math.max(1, Number(process.env.UNDRESS_ACCOUNT_POOL_MAX || 100));
const SUPPLY_WAIT_MS = Math.max(0, Number(process.env.UNDRESS_SUPPLY_WAIT_MS || 0));
const PUSH_TOKEN = process.env.UNDRESS_PUSH_TOKEN || "";


const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function mailApi(pathname, opts = {}) {
  const res = await fetch(MAIL + pathname, {
    method: opts.method || "GET",
    headers: {
      "User-Agent": "Dart/3.5 (dart:io)",
      Accept: "application/json",
      ...(opts.body ? { "Content-Type": "application/json" } : {})
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) throw new Error(`mail api ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function apiCall(pathname, { method = "GET", body, headers = {}, cookie } = {}) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: {
      "User-Agent": UA,
      Accept: "application/json",
      Origin: BASE,
      Referer: BASE + "/id/ai-clothes-remover",
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  const cookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return { status: res.status, json, text, cookies };
}

let cookieCache = process.env.UNDRESS_COOKIE || null;

function getCookie() {
  try {
    const saved = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"));
    if (saved && saved.cookie) cookieCache = saved.cookie;
  } catch (_) {}
  return cookieCache;
}

function saveCookie(cookie) {
  cookieCache = cookie;
  try {
    fs.writeFileSync(SESSION_FILE, JSON.stringify({ cookie, savedAt: new Date().toISOString() }));
  } catch (err) {
    console.error("[undress] failed to persist session:", err.message);
  }
}

function writeJsonAtomic(file, value) {
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function loadAccounts() {
  try {
    const parsed = JSON.parse(fs.readFileSync(ACCOUNT_FILE, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((a) => a && typeof a.cookie === "string" && a.cookie.includes("session_token"));
  } catch (_) {
    return [];
  }
}

function saveAccounts(accounts) {
  try {
    writeJsonAtomic(ACCOUNT_FILE, accounts);
  } catch (err) {
    console.error("[undress] failed to persist account pool:", err.message);
  }
}

function addAccounts(input) {
  const items = Array.isArray(input) ? input : [input];
  const accounts = loadAccounts();
  const seen = new Set(accounts.map((a) => a.cookie));
  let added = 0;
  let skipped = 0;
  for (const item of items) {
    const cookie = typeof item === "string" ? item : item && item.cookie;
    const email = item && typeof item === "object" ? item.email || null : null;
    if (typeof cookie !== "string" || !cookie.includes("session_token")) { skipped++; continue; }
    if (accounts.length >= ACCOUNT_POOL_MAX || seen.has(cookie)) { skipped++; continue; }
    seen.add(cookie);
    accounts.push({ cookie, email, addedAt: new Date().toISOString() });
    added++;
  }
  if (added) saveAccounts(accounts);
  return { added, skipped, total: accounts.length };
}

function popAccount() {
  const accounts = loadAccounts();
  if (!accounts.length) return null;
  const account = accounts.shift();
  saveAccounts(accounts);
  return account;
}

function ingestInbox() {
  let names;
  try {
    names = fs.readdirSync(INBOX_DIR).filter((n) => n.endsWith(".json"));
  } catch (_) {
    return 0;
  }
  let added = 0;
  for (const name of names) {
    const file = path.join(INBOX_DIR, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const payload = Array.isArray(parsed) ? parsed : parsed.accounts || parsed;
      added += addAccounts(payload).added;
      fs.unlinkSync(file);
    } catch (err) {
      console.error("[undress] inbox skip", name, err.message);
      try { fs.renameSync(file, file + ".bad"); } catch (_) {}
    }
  }
  return added;
}

async function waitForAccount(log) {
  const deadline = Date.now() + SUPPLY_WAIT_MS;
  do {
    ingestInbox();
    const account = popAccount();
    if (account) return account;
    if (Date.now() >= deadline) break;
    await sleep(1000);
  } while (Date.now() < deadline);
  return null;
}

let xvfbProc = null;

async function ensureDisplay() {
  if (process.env.UNDRESS_NO_XVFB === "1") return;
  const display = process.env.DISPLAY || ":99";
  process.env.DISPLAY = process.env.DISPLAY || display;
  if (!/^:\d+/.test(display)) return;
  const socket = "/tmp/.X11-unix/X" + display.slice(1).split(".")[0];
  const lock = "/tmp/.X" + display.slice(1).split(".")[0] + "-lock";
  if (xvfbProc && xvfbProc.exitCode === null && fs.existsSync(socket) && (await xServerAlive(display))) return;
  if (fs.existsSync(socket)) {
    if (await xServerAlive(display)) return;
    try { fs.unlinkSync(socket); } catch (_) {}
  }
  try { if (fs.existsSync(lock)) fs.unlinkSync(lock); } catch (_) {}
  try {
    xvfbProc = spawn("Xvfb", [display, "-screen", "0", "1280x1024x24", "-ac", "-nolisten", "tcp"], { stdio: "ignore", detached: true });
    xvfbProc.unref();
  } catch (_) {}
  for (let i = 0; i < 50; i++) {
    if (fs.existsSync(socket) && (await xServerAlive(display))) return;
    await sleep(100);
  }
}

async function xServerAvailable(display) {
  if (!display || !/^:\d+/.test(display)) return false;
  return xServerAlive(display);
}

function xServerAlive(display) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    try {
      const child = spawn("xdpyinfo", ["-display", display], { stdio: "ignore" });
      child.on("error", () => done(socketConnectable(display)));
      child.on("exit", (code) => done(code === 0));
    } catch (_) {
      done(socketConnectable(display));
    }
    setTimeout(() => done(false), 4000);
  });
}

function socketConnectable(display) {
  return new Promise((resolve) => {
    const socketPath = "/tmp/.X11-unix/X" + display.slice(1).split(".")[0];
    const conn = net.connect(socketPath);
    const done = (value) => { try { conn.destroy(); } catch (_) {} resolve(value); };
    conn.on("connect", () => done(true));
    conn.on("error", () => done(false));
    setTimeout(() => done(false), 2000);
  });
}

async function closeBrowserSafely(browser) {
  if (!browser) return;
  await Promise.race([browser.close().catch(() => {}), sleep(3000)]);
}

function browserArgs() {
  const args = ["--disable-blink-features=AutomationControlled", "--ignore-certificate-errors", "--no-sandbox", "--disable-dev-shm-usage"];
  if (process.env.UNDRESS_BROWSER_ARGS) {
    for (const extra of process.env.UNDRESS_BROWSER_ARGS.split(" ")) {
      if (extra.trim()) args.push(extra.trim());
    }
  }
  const brun = process.env.UNDRESS_BRUNHILD_IP;
  if (brun) args.push("--host-resolver-rules=MAP brunhild.challenges.cloudflare.com " + brun);
  return args;
}

const TURNSTILE_HTML = '<!doctype html><html lang="id"><head><meta charset="utf-8"><script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"></script></head><body><div id="tsbox" style="width:300px;height:65px"></div></body></html>';

async function clickTurnstile(page) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame() || !frame.url().includes("challenges.cloudflare.com")) continue;
    try {
      const el = await frame.frameElement();
      const box = await el.boundingBox();
      if (!box || box.width < 150 || box.height < 30) continue;
      await page.mouse.move(box.x + 5, box.y + 5);
      await page.mouse.click(box.x + 18, box.y + 32);
      return true;
    } catch (_) {}
  }
  return false;
}

async function turnstileToken() {
  const { chromium } = require("playwright");
  const browserProxy = process.env.UNDRESS_BROWSER_PROXY || (process.env.UNDRESS_PROXIES || "").split(",").map((p) => p.trim()).filter(Boolean)[0] || "";
  const wantsHeadless = process.env.UNDRESS_BROWSER_MODE === "headless";
  let headless = wantsHeadless;
  if (!wantsHeadless) {
    await ensureDisplay();
    headless = !(await xServerAvailable(process.env.DISPLAY));
    if (headless) console.warn("[undress] X server tidak tersedia, fallback ke headless");
  }
  const launchOpts = { headless, args: browserArgs() };
  if (headless) {
    const wantsShell = process.env.UNDRESS_HEADLESS_SHELL !== "0";
    if (!wantsShell) launchOpts.channel = "chromium";
  }
  if (browserProxy) launchOpts.proxy = { server: /^https?:\/\//.test(browserProxy) ? browserProxy : "http://" + browserProxy };
  console.log("[undress] DISPLAY=" + (process.env.DISPLAY || "(unset)") + " headless=" + headless + " browser launch");
  const browser = await chromium.launch(launchOpts);
  try {
    const contextOpts = { viewport: { width: 1280, height: 900 }, locale: "id-ID", timezoneId: "Asia/Jakarta", ignoreHTTPSErrors: true };
    if (headless) contextOpts.userAgent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + browser.version() + " Safari/537.36";
    const ctx = await browser.newContext(contextOpts);
    const page = await ctx.newPage();
    await page.addInitScript("Object.defineProperty(navigator,'webdriver',{get:()=>undefined})");
    const useSynthetic = process.env.UNDRESS_TURNSTILE_PAGE === "synthetic";
    const url = useSynthetic ? BASE + "/id/ai-clothes-remover?__undress_ts=" + Date.now() : BASE + "/id/ai-clothes-remover";
    if (useSynthetic) {
      await page.route(new RegExp("https://razdevai\\.com/id/ai-clothes-remover\\?__undress_ts=\\d+"), (route) =>
        route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: TURNSTILE_HTML })
      );
    } else if (process.env.UNDRESS_TURNSTILE_LIGHTWEIGHT === "1") {
      await page.route("**/*", (route) => {
        const type = route.request().resourceType();
        const host = (() => { try { return new URL(route.request().url()).hostname; } catch (_) { return ""; } })();
        const isTurnstile = /cloudflare\.com$/.test(host);
        if (!isTurnstile && ["image", "media", "font", "stylesheet"].includes(type)) return route.abort();
        return route.continue();
      });
    }
    await page.goto(url, { timeout: 60000, waitUntil: "domcontentloaded" });
    if (!useSynthetic) {
      await page.getByRole("button", { name: "Lanjutkan" }).first().click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(400);
      await page.getByRole("button", { name: "Masuk" }).first().click({ timeout: 5000 }).catch(() => {});
    }
    await page.waitForFunction("typeof window.turnstile !== 'undefined'", null, { timeout: 30000 });
    await page.evaluate((sk) => {
      let box = document.getElementById("tsbox");
      if (!box) { box = document.createElement("div"); box.id = "tsbox"; document.body.appendChild(box); }
      window.__tok = null;
      window.__err = null;
      window.turnstile.render("#tsbox", {
        sitekey: sk,
        theme: "light",
        callback: (t) => { window.__tok = t; },
        "error-callback": (e) => { window.__err = String(e); },
      });
    }, SITEKEY);
    const timeoutMs = Number(process.env.UNDRESS_TURNSTILE_TIMEOUT_MS || 180000);
    const clickAt = Number(process.env.UNDRESS_TURNSTILE_FIRST_CLICK_MS || 0);
    const started = Date.now();
    let clicked = false;
    while (Date.now() - started < timeoutMs) {
      await sleep(1000);
      const state = await page.evaluate(() => ({ tok: window.__tok || null, err: window.__err || null }));
      if (state.tok) return state.tok;
      const elapsed = Date.now() - started;
      if (state.err) throw new Error("Turnstile gagal: " + state.err);
      if (clickAt > 0 && !clicked && elapsed >= clickAt) {
        clicked = await clickTurnstile(page);
        if (clicked) console.log("[undress] turnstile clicked at " + Math.round(elapsed / 1000) + "s");
      }
    }
    throw new Error("Turnstile timeout: Cloudflare tidak memberi token. Cek koneksi IPv6 ke brunhild.challenges.cloudflare.com, atau set CAPSOLVER_KEY / UNDRESS_COOKIE.");
  } finally {
    await closeBrowserSafely(browser);
  }
}

async function capsolverToken(key) {
  const created = await (await fetch("https://api.capsolver.com/createTask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientKey: key,
      task: { type: "AntiTurnstileTaskProxyLess", websiteURL: BASE + "/id/ai-clothes-remover", websiteKey: SITEKEY },
    }),
  })).json();
  const taskId = created && created.taskId;
  if (!taskId) throw new Error("capsolver createTask failed: " + JSON.stringify(created).slice(0, 200));
  for (let i = 0; i < 60; i++) {
    await sleep(3000);
    const r = await (await fetch("https://api.capsolver.com/getTaskResult", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientKey: key, taskId }),
    })).json();
    if (r && r.status === "ready") return r.solution.token;
    if (r && r.errorId) throw new Error("capsolver error: " + JSON.stringify(r).slice(0, 200));
  }
  throw new Error("capsolver timeout");
}

// Sign-in through an HTTP CONNECT proxy (razdevai rate-limits registrations per IP).
function signinViaProxy(proxy, body, fp) {
  return new Promise((resolve, reject) => {
    const sep = proxy.lastIndexOf(":");
    const host = proxy.slice(0, sep);
    const port = Number(proxy.slice(sep + 1));
    const sock = net.connect(port, host, () => {
      sock.write(`CONNECT razdevai.com:443 HTTP/1.1\r\nHost: razdevai.com:443\r\n\r\n`);
    });
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const head = buf.slice(0, idx).toString();
      if (!/^HTTP\/1\.[01] 200/.test(head)) {
        sock.destroy();
        return reject(new Error("proxy connect: " + head.split("\r\n")[0]));
      }
      sock.removeListener("data", onData);
      const tlsSock = tls.connect({ socket: sock, servername: "razdevai.com" }, () => {
        const payload = Buffer.from(JSON.stringify(body));
        const req = [
          "POST /api/auth/sign-in/email-otp HTTP/1.1",
          "Host: razdevai.com",
          "Connection: close",
          "Content-Type: application/json",
          "Origin: " + BASE,
          "Referer: " + BASE + "/id/ai-clothes-remover",
          "User-Agent: " + UA,
          "x-device-fingerprint: " + fp,
          "Content-Length: " + payload.length,
          "",
          "",
        ].join("\r\n");
        tlsSock.write(req);
        tlsSock.write(payload);
      });
      let raw = Buffer.alloc(0);
      tlsSock.on("data", (d) => { raw = Buffer.concat([raw, d]); });
      tlsSock.on("end", () => {
        const text = raw.toString("utf8");
        const split = text.indexOf("\r\n\r\n");
        const headLines = text.slice(0, split).split("\r\n");
        const m = headLines[0].match(/^HTTP\/[\d.]+ (\d+)/);
        const status = Number(m ? m[1] : 0);
        const cookies = headLines
          .filter((l) => /^set-cookie:/i.test(l))
          .map((l) => l.slice(l.indexOf(":") + 1).trim().split(";")[0]);
        resolve({ status, cookies, body: text.slice(split + 4) });
      });
      tlsSock.on("error", reject);
    };
    sock.on("data", onData);
    sock.on("error", reject);
    setTimeout(() => reject(new Error("proxy timeout")), 30000).unref();
  });
}

async function login({ log = console.log } = {}) {
  const mb = await mailApi("/public/mailboxes/generate", { method: "POST", body: {} });
  const email = mb.address;
  log("[undress] mailbox:", email);

  const tok = process.env.CAPSOLVER_KEY ? await capsolverToken(process.env.CAPSOLVER_KEY) : await turnstileToken();
  const fp = crypto.randomUUID();
  const sent = await apiCall("/api/auth/email-otp/send-verification-otp", {
    method: "POST",
    body: { email, type: "sign-in" },
    headers: { "x-turnstile-token": tok, "x-device-fingerprint": fp },
  });
  if (sent.status !== 200) throw new Error(`send-otp ${sent.status}: ${sent.text.slice(0, 200)}`);

  let code = null;
  for (let i = 0; i < 60 && !code; i++) {
    const msgs = await mailApi("/public/messages/" + encodeURIComponent(email)).catch(() => []);
    for (const m of msgs || []) {
      const hit = ((m.text || "") + " " + (m.html || "")).match(/\b(\d{6})\b/);
      if (hit) { code = hit[1]; break; }
    }
    if (!code) await sleep(2000);
  }
  if (!code) throw new Error("otp not received");

  const proxies = (process.env.UNDRESS_PROXIES || "").split(",").map((p) => p.trim()).filter(Boolean);
  let res = { status: 0, cookies: [], text: "" };
  for (const proxy of proxies) {
    try {
      log("[undress] sign-in via proxy", proxy);
      const proxied = await signinViaProxy(proxy, { email, otp: code }, fp);
      if (proxied.status === 200 && proxied.cookies && proxied.cookies.length) { res = proxied; break; }
      log("[undress] proxy response", proxied.status, (proxied.body || "").slice(0, 120));
    } catch (err) {
      log("[undress] proxy failed", proxy, err.message);
    }
  }
  if (res.status !== 200) {
    res = await apiCall("/api/auth/sign-in/email-otp", {
      method: "POST",
      body: { email, otp: code },
      headers: { "x-device-fingerprint": fp },
    });
  }
  if (res.status !== 200) throw new Error(`signin ${res.status}: ${(res.body || res.text || "").slice(0, 200)}`);

  const cookie = (res.cookies || []).map((c) => c.split(";")[0]).filter(Boolean).join("; ");
  if (!cookie) throw new Error("no session cookie in signin response");
  saveCookie(cookie);
  log("[undress] logged in as", email);
  return cookie;
}

async function refreshSession(log = console.log) {
  ingestInbox();
  let account = popAccount();
  if (!account && PUSH_TOKEN && SUPPLY_WAIT_MS > 0) {
    log("[undress] pool kosong, menunggu akun dari supplier...");
    account = await waitForAccount(log);
  }
  if (account) {
    saveCookie(account.cookie);
    log("[undress] memakai akun supplier", account.email || "");
    return account.cookie;
  }
  if (process.env.CAPSOLVER_KEY || process.env.UNDRESS_LOCAL_LOGIN !== "0") {
    return login({ log });
  }
  throw new Error("Tidak ada akun di pool supplier. Isi CAPSOLVER_KEY atau UNDRESS_COOKIE, atau push akun ke /undress/accounts.");
}

async function ensureSession(log = console.log) {
  const existing = getCookie();
  if (existing) {
    const check = await apiCall("/api/user/credits", { cookie: existing });
    if (check.status === 200) {
      const credits = check.json && check.json.credits;
      if (credits === undefined || credits === null || Number(credits) > 0) return existing;
      log("[undress] sesi lama kredit 0, ambil akun baru");
    }
  }
  return refreshSession(log);
}

async function undressOnce({ imageBuffer, mime, breastSize, bodyFrame, log }) {
  let cookie = await ensureSession(log);
  for (let attempt = 0; attempt < 2; attempt++) {
    const up = await apiCall("/api/upload-url", { cookie });
    if (up.status === 401) { cookie = await refreshSession(log); continue; }
    if (up.status !== 200) throw new Error(`upload-url ${up.status}: ${up.text.slice(0, 200)}`);

    const put = await fetch(up.json.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": mime || "image/jpeg", "Content-Length": String(imageBuffer.length) },
      body: imageBuffer,
    });
    if (!put.ok) throw new Error(`r2 put ${put.status}: ${(await put.text()).slice(0, 200)}`);

    const gen = await apiCall("/api/generate", {
      method: "POST",
      cookie,
      body: { imageUrl: up.json.publicUrl, breastSize, bodyFrame, idempotencyKey: crypto.randomUUID() },
    });
    if (gen.status !== 200) {
      const reason = gen.json && gen.json.reason;
      if (gen.status === 401 || reason === "insufficient_credits" || reason === "unauthorized") {
        cookie = await refreshSession(log);
        continue;
      }
      const reasonMessages = {
        minor_detected: "Gambar ditolak moderasi: terdeteksi wajah anak di bawah umur (minor_detected).",
        invalid_combination: "Kombinasi breastSize/bodyFrame tidak valid.",
        image_url_invalid: "URL gambar tidak valid.",
        unsupported_image_format: "Format gambar tidak didukung.",
      };
      if (reason && reasonMessages[reason]) throw new Error(reasonMessages[reason]);
      throw new Error(`generate ${gen.status}: ${gen.text.slice(0, 200)}`);
    }

    const taskId = gen.json.taskId;
    log("[undress] task", taskId);
    for (let i = 0; i < 90; i++) {
      await sleep(5000);
      const s = await apiCall("/api/generate/status?taskId=" + encodeURIComponent(taskId), { cookie });
      if (!s.json) continue;
      if (s.json.status === "completed") return { taskId, url: s.json.imageUrl || s.json.resultUrl };
      if (s.json.status === "failed") throw new Error("generation failed: " + s.text.slice(0, 300));
    }
    throw new Error("timeout waiting for result");
  }
  throw new Error("authentication failed");
}

function registerUndressRoutes(app) { console.log("[undress] DISPLAY=" + (process.env.DISPLAY || "(unset)") + " at startup");
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
  const jobs = new Map();
  let queue = Promise.resolve();
  try { fs.mkdirSync(INBOX_DIR, { recursive: true }); } catch (_) {}

  const checkPushAuth = (req, res) => {
    if (!PUSH_TOKEN) {
      res.status(503).json({ error: "UNDRESS_PUSH_TOKEN belum diset di server." });
      return false;
    }
    let token = req.get("x-push-token") || "";
    if (!token) token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(token);
    const b = Buffer.from(PUSH_TOKEN);
    if (!token || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(401).json({ error: "Push token salah." });
      return false;
    }
    return true;
  };

  app.post("/undress/accounts", (req, res) => {
    if (!checkPushAuth(req, res)) return;
    const body = req.body;
    const payload = Array.isArray(body) ? body : (body && body.accounts ? body.accounts : body);
    const result = addAccounts(payload);
    console.log("[undress] account push", { added: result.added, skipped: result.skipped, total: result.total });
    return res.json({ ok: true, ...result, pool: result.total, max: ACCOUNT_POOL_MAX });
  });

  app.get("/undress/accounts/status", (req, res) => {
    if (!checkPushAuth(req, res)) return;
    ingestInbox();
    return res.json({ ok: true, pool: loadAccounts().length, max: ACCOUNT_POOL_MAX, waitingMs: SUPPLY_WAIT_MS });
  });

  app.post("/undress/session", (req, res) => {
    if (!checkPushAuth(req, res)) return;
    const body = req.body || {};
    const cookie = typeof body.cookie === "string" ? body.cookie : (typeof req.get("x-session-cookie") === "string" ? req.get("x-session-cookie") : "");
    if (!cookie || !cookie.includes("session_token")) {
      return res.status(400).json({ error: "Field 'cookie' berisi header Cookie berisi session_token wajib diisi." });
    }
    saveCookie(cookie);
    console.log("[undress] session cookie di-set manual");
    return res.json({ ok: true, sessionSet: true });
  });

  const purgeJob = (id) => {
    const job = jobs.get(id);
    if (!job) return;
    if (job.outputFile) {
      try { fs.unlinkSync(job.outputFile); } catch (_) {}
    }
    jobs.delete(id);
  };

  // buang sisa job/output lama saat start dan tiap menit
  try {
    if (fs.existsSync(OUTPUT_DIR)) {
      for (const f of fs.readdirSync(OUTPUT_DIR)) {
        try { fs.unlinkSync(path.join(OUTPUT_DIR, f)); } catch (_) {}
      }
    }
  } catch (_) {}
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (Number.isFinite(job.expiresAt) && now > job.expiresAt) purgeJob(id);
    }
  }, 60 * 1000);
  sweep.unref();

  const publicJob = (job) => ({
    id: job.id,
    status: job.status,
    error: job.error || null,
    resultUrl: job.status === "success" ? `/undress/${job.id}/result` : null,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt || null,
  });

  async function runJob(job, input) {
    job.status = "running";
    try {
      const result = await undressOnce({ ...input, log: (msg) => console.log(`[undress:${job.id}]`, msg) });
      const bin = Buffer.from(await (await fetch(result.url)).arrayBuffer());
      fs.mkdirSync(OUTPUT_DIR, { recursive: true });
      const outputFile = path.join(OUTPUT_DIR, `${job.id}.png`);
      fs.writeFileSync(outputFile, bin);
      job.outputFile = outputFile;
      job.taskId = result.taskId;
      job.status = "success";
      job.finishedAt = new Date().toISOString();
      console.log(`[undress:${job.id}] done (${bin.length} bytes)`);
    } catch (err) {
      job.status = "failed";
      job.error = err.message;
      job.finishedAt = new Date().toISOString();
      console.error(`[undress:${job.id}] failed:`, err.message);
    }
  }

  app.get("/undress", (req, res) => {
    res.render("undress");
  });

  app.get("/undress/health", async (req, res) => {
    ingestInbox();
    const cookie = getCookie();
    let sessionValid = false;
    let credits = null;
    if (cookie) {
      const check = await apiCall("/api/user/credits", { cookie }).catch(() => null);
      sessionValid = !!check && check.status === 200;
      credits = check && check.json ? check.json.credits : null;
    }
    const queued = [...jobs.values()].filter((j) => j.status === "queued" || j.status === "running").length;
    const pool = loadAccounts().length;
    const creditsNumber = credits === null || credits === undefined ? null : Number(credits);
    const sessionUsable = sessionValid && (creditsNumber === null || creditsNumber > 0);
    const healthy = sessionUsable || pool > 0;
    let hasPlaywright = false;
    try { require.resolve("playwright"); hasPlaywright = true; } catch (_) {}
    res.status(healthy ? 200 : 503).json({
      service: "undress",
      status: healthy ? "healthy" : (sessionValid ? "no-credits" : "waiting-supply"),
      hasSession: !!cookie,
      sessionValid,
      credits,
      queuedJobs: queued,
      accounts: { pool, max: ACCOUNT_POOL_MAX, waitingMs: SUPPLY_WAIT_MS, pushTokenConfigured: !!PUSH_TOKEN },
      autoLogin: {
        captcha: process.env.CAPSOLVER_KEY ? "capsolver" : null,
        playwright: hasPlaywright,
        localFallback: process.env.UNDRESS_LOCAL_LOGIN === "1",
      },
    });
  });

  app.post("/undress", upload.single("image"), async (req, res) => {
    const body = req.body || {};
    const breastSize = body.breastSize || "auto";
    const bodyFrame = body.bodyFrame || "auto";
    const sizes = ["auto", "small", "medium", "huge", "giant"];
    const frames = ["auto", "slim", "curvy"];
    if (!sizes.includes(breastSize) || !frames.includes(bodyFrame)) {
      return res.status(400).json({ error: "breastSize harus salah satu dari " + sizes.join(", ") + "; bodyFrame salah satu dari " + frames.join(", ") });
    }

    let imageBuffer = req.file ? req.file.buffer : null;
    let mime = req.file ? req.file.mimetype : "image/jpeg";
    let imageUrl = typeof body.imageUrl === "string" ? body.imageUrl : null;
    const raw = typeof body.image === "string" ? body.image : (typeof body.imageBase64 === "string" ? body.imageBase64 : null);
    if (!imageBuffer && raw) {
      if (/^https?:\/\//i.test(raw.trim())) {
        imageUrl = raw.trim();
      } else {
        const match = raw.match(/^data:([^;]+);base64,(.*)$/s);
        const b64 = match ? match[2] : raw;
        if (match) mime = match[1];
        imageBuffer = Buffer.from(b64, "base64");
      }
    }
    if (!imageBuffer && imageUrl) {
      const imgRes = await fetch(imageUrl).catch(() => null);
      if (!imgRes || !imgRes.ok) {
        return res.status(400).json({ error: "gagal mengunduh imageUrl" });
      }
      imageBuffer = Buffer.from(await imgRes.arrayBuffer());
      mime = imgRes.headers.get("content-type") || mime;
    }
    if (!imageBuffer || !imageBuffer.length) {
      return res.status(400).json({
        error: "Field 'image' (URL / dataURL / base64) atau multipart file 'image' wajib diisi.",
        example: { image: "https://contoh.com/foto.jpg", breastSize: "auto", bodyFrame: "auto", wait: true },
      });
    }

    const active = [...jobs.values()].filter((j) => j.status === "queued" || j.status === "running").length;
    if (active >= MAX_QUEUE) {
      return res.status(429).json({ error: "Antrean penuh, coba lagi nanti." });
    }

    const job = {
      id: crypto.randomBytes(8).toString("hex"),
      status: "queued",
      error: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      outputFile: null,
      taskId: null,
      expiresAt: Date.now() + JOB_TTL_MS,
    };
    jobs.set(job.id, job);

    setTimeout(() => purgeJob(job.id), JOB_TTL_MS).unref();

    const input = { imageBuffer, mime, breastSize, bodyFrame };
    queue = queue.then(() => runJob(job, input)).catch(() => {});

    if (req.query.wait === "1" || body.wait === true || body.wait === "true") {
      await queue;
      return res.status(job.status === "success" ? 200 : 500).json(publicJob(job));
    }
    return res.status(202).json({ ...publicJob(job), statusUrl: `/undress/${job.id}` });
  });

  app.get("/undress/:id", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Job tidak ditemukan atau sudah kedaluwarsa." });
    return res.json(publicJob(job));
  });

  app.get("/undress/:id/result", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job || job.status !== "success" || !job.outputFile || !fs.existsSync(job.outputFile)) {
      return res.status(404).json({ error: "Hasil belum tersedia." });
    }
    return res.download(job.outputFile, `undress-${job.id}.png`, (err) => {
      if (!err) purgeJob(job.id);
    });
  });
}

module.exports = { registerUndressRoutes, login, ensureSession, apiCall, mailApi, turnstileToken };
