#!/usr/bin/env node
// supplier.mjs — mint fresh razdevai accounts locally and push their session cookies to the VPS pool.
// Run where Turnstile can be solved (headed Chromium under Xvfb). The VPS only processes jobs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = process.env.SUPPLIER_WORKDIR || "/root/workspace";
for (const name of [".env", "supplier.env"]) {
  try { process.loadEnvFile(path.join(ROOT, name)); } catch (_) {}
}
const { chromium } = require("playwright-extra");
const stealth = require("puppeteer-extra-plugin-stealth")();
chromium.use(stealth);

const BASE = process.env.RAZ_BASE || "https://razdevai.com";
const MAIL = process.env.RAZ_MAIL || "https://tempmailbackend.projonmoit.ltd";
const MAIL_UA = "Dart/3.5 (dart:io)";
const ONCE = process.argv.includes("--once");
const OUTBOX_DIR = process.env.SUPPLIER_OUTBOX || path.join(ROOT, "supplier-outbox");
const TARGET_STOCK = Number(process.env.SUPPLIER_TARGET_STOCK || 2);
const IDLE_MS = Number(process.env.SUPPLIER_IDLE_MS || 30000);
const MINT_RETRY_MS = Number(process.env.SUPPLIER_MINT_RETRY_MS || 60000);
const PUSH_RETRY_MS = Number(process.env.SUPPLIER_PUSH_RETRY_MS || 15000);
const TURNSTILE_TIMEOUT_MS = Number(process.env.SUPPLIER_TURNSTILE_TIMEOUT_MS || 180000);
const MAX_CYCLES = Number(process.env.SUPPLIER_MAX_CYCLES || 0);

const PUSH_URL = process.env.PUSH_URL || "";
const PUSH_STATUS_URL = process.env.PUSH_STATUS_URL || (PUSH_URL ? PUSH_URL.replace(/\/accounts\/?$/, "/accounts/status") : "");
const PUSH_TOKEN = process.env.PUSH_TOKEN || "";
const SSH_HOST = process.env.SSH_HOST || "";
const SSH_PORT = process.env.SSH_PORT || "22";
const SSH_USER = process.env.SSH_USER || "root";
const SSH_KEY = process.env.SSH_KEY || path.join(os.homedir(), ".ssh", "uploader_push");
const SSH_PASS = process.env.SSH_PASS || "";
const REMOTE_INBOX = process.env.REMOTE_INBOX || "/root/uploader/undress-inbox";
const REMOTE_ACCOUNTS = process.env.REMOTE_ACCOUNTS || "/root/uploader/undress-accounts.json";
const REMOTE_NODE = process.env.REMOTE_NODE || "/usr/local/bin/node";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log(new Date().toISOString(), ...args);
const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

async function requireIpv6() {
  if (process.env.SUPPLIER_SKIP_IPV6_CHECK === "1") return;
  try {
    const r = await fetch("https://api6.ipify.org", { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error("status " + r.status);
    const ip = (await r.text()).trim();
    log("ipv6 ok", ip);
  } catch (err) {
    throw new Error("Tidak ada koneksi IPv6. Turnstile butuh brunhild.challenges.cloudflare.com (IPv6-only); pakai data seluler/VPN yang punya IPv6. (" + err.message + ")");
  }
}

async function mailApi(pathname, opts = {}) {
  const res = await fetch(MAIL + pathname, {
    method: opts.method || "GET",
    headers: {
      "User-Agent": MAIL_UA,
      Accept: "application/json",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(opts.timeout || 20000),
  });
  if (!res.ok) throw new Error("mail api " + res.status + ": " + (await res.text()).slice(0, 200));
  return res.json();
}

async function clickTurnstile(page) {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame() || !frame.url().includes("challenges.cloudflare.com")) continue;
    try {
      const el = await frame.frameElement();
      const box = await el.boundingBox();
      if (!box || box.width < 250 || box.height < 40) continue;
      const x = box.x + Math.min(18, box.width / 2);
      const y = box.y + Math.min(32, box.height / 2);
      await page.mouse.move(Math.max(0, box.x - 80), Math.max(0, box.y - 20), { steps: 8 });
      await page.mouse.move(x, y, { steps: 10 });
      await page.waitForTimeout(300);
      await page.mouse.click(x, y);
      return true;
    } catch (_) {}
  }
  return false;
}

async function mintAccount() {
  await requireIpv6();
  const mb = await mailApi("/public/mailboxes/generate", { method: "POST", body: {} });
  const email = mb && mb.address;
  if (!email) throw new Error("temp mailbox tidak memberi address");
  log("mailbox", email);

  const browser = await chromium.launch({
    headless: false,
    args: ["--disable-blink-features=AutomationControlled", "--ignore-certificate-errors"],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: "id-ID",
      timezoneId: "Asia/Jakarta",
      ignoreHTTPSErrors: true,
    });
    const page = await context.newPage();
    await page.goto(BASE + "/id/ai-clothes-remover", { timeout: 90000, waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Lanjutkan" }).first().click({ timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(400);
    await page.getByRole("button", { name: "Masuk" }).first().click({ timeout: 6000 }).catch(() => {});
    const emailInput = page.getByPlaceholder("Alamat email").first();
    await emailInput.waitFor({ state: "visible", timeout: 30000 });
    await emailInput.fill(email);
    const sendBtn = page.getByRole("button", { name: /Kirim Kode/i }).first();
    const started = Date.now();
    let lastClick = 0;
    let ready = false;
    while (Date.now() - started < TURNSTILE_TIMEOUT_MS) {
      if (await sendBtn.isEnabled().catch(() => false)) { ready = true; break; }
      const elapsed = Date.now() - started;
      if (elapsed >= 18000 && elapsed - lastClick >= 12000) {
        lastClick = elapsed;
        const clicked = await clickTurnstile(page).catch(() => false);
        if (clicked) log("clicked turnstile", Math.round(elapsed / 1000) + "s");
      }
      await sleep(1000);
    }
    if (!ready) {
      const text = await page.evaluate(() => document.body.innerText).catch(() => "");
      throw new Error("Turnstile tidak selesai; " + text.replace(/\s+/g, " ").slice(0, 220));
    }
    log("turnstile ok", Math.round((Date.now() - started) / 1000) + "s");
    await sendBtn.click({ timeout: 15000 });
    const otpInput = page.locator('input[maxlength="6"]').first();
    await otpInput.waitFor({ state: "visible", timeout: 60000 });
    let code = null;
    for (let i = 0; i < 90 && !code; i++) {
      const msgs = await mailApi("/public/messages/" + encodeURIComponent(email)).catch(() => []);
      for (const m of msgs || []) {
        const hit = ((m.text || "") + " " + (m.html || "")).match(/\b(\d{6})\b/);
        if (hit) { code = hit[1]; break; }
      }
      if (!code) await sleep(1000);
    }
    if (!code) throw new Error("OTP tidak masuk ke temp mail");
    await otpInput.fill(code);
    await otpInput.press("Enter");
    let cookie = null;
    for (let i = 0; i < 60; i++) {
      const cookies = await context.cookies().catch(() => []);
      const auth = cookies.filter((c) => /better-auth/i.test(c.name) && /(^|\.)razdevai\.com$/i.test(c.domain));
      if (auth.length) { cookie = auth.map((c) => c.name + "=" + c.value).join("; "); break; }
      await sleep(1000);
    }
    if (!cookie) {
      const text = await page.evaluate(() => document.body.innerText).catch(() => "");
      throw new Error("cookie sesi tidak muncul; " + text.replace(/\s+/g, " ").slice(-220));
    }
    log("session cookie obtained", email);
    return { email, cookie, createdAt: new Date().toISOString() };
  } finally {
    await browser.close().catch(() => {});
  }
}

function sshBaseArgs() {
  const args = [];
  if (SSH_KEY && fs.existsSync(SSH_KEY)) args.push("-i", SSH_KEY);
  args.push("-p", String(SSH_PORT), "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "ConnectTimeout=15");
  if (!SSH_PASS) args.push("-o", "BatchMode=yes");
  return args;
}

function runSsh(remoteCmd, opts = {}) {
  if (!SSH_HOST) throw new Error("SSH_HOST belum diset");
  const args = [...sshBaseArgs(), SSH_USER + "@" + SSH_HOST, remoteCmd];
  const options = { input: opts.input, encoding: "utf8", timeout: opts.timeout || 60000, maxBuffer: 4 * 1024 * 1024 };
  if (SSH_PASS) return spawnSync("sshpass", ["-p", SSH_PASS, "ssh", ...args], options);
  return spawnSync("ssh", args, options);
}

async function pushAccount(account) {
  const payload = JSON.stringify({ accounts: [account] });
  if (PUSH_URL) {
    if (!PUSH_TOKEN) throw new Error("PUSH_TOKEN belum diset");
    const r = await fetch(PUSH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-push-token": PUSH_TOKEN },
      body: payload,
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw new Error("push HTTP " + r.status + ": " + (await r.text()).slice(0, 200));
    return await r.json();
  }
  if (!SSH_HOST) throw new Error("Set PUSH_URL atau SSH_HOST untuk push akun");
  const id = Date.now().toString(36) + "-" + crypto.randomBytes(4).toString("hex");
  const remoteFile = REMOTE_INBOX + "/" + id + ".json";
  const cmd = "mkdir -p " + shq(REMOTE_INBOX) + " && cat > " + shq(remoteFile + ".tmp") + " && mv " + shq(remoteFile + ".tmp") + " " + shq(remoteFile);
  const res = runSsh(cmd, { input: payload });
  if (res.status !== 0) throw new Error("ssh push gagal: " + (res.stderr || res.error?.message || "").toString().slice(0, 220));
  return { ok: true, via: "ssh" };
}

async function getRemoteStock() {
  try {
    if (PUSH_URL) {
      if (!PUSH_STATUS_URL || !PUSH_TOKEN) return null;
      const r = await fetch(PUSH_STATUS_URL, { headers: { "x-push-token": PUSH_TOKEN }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) return null;
      const j = await r.json();
      return Number(j.pool ?? 0);
    }
    if (!SSH_HOST) return null;
    const js = "const fs=require('fs');let p=0;try{const a=JSON.parse(fs.readFileSync(" + JSON.stringify(REMOTE_ACCOUNTS) + ",'utf8'));p=Array.isArray(a)?a.length:0}catch(e){}let i=0;try{i=fs.readdirSync(" + JSON.stringify(REMOTE_INBOX) + ").filter(f=>f.endsWith('.json')).length}catch(e){}console.log(JSON.stringify({pool:p,inbox:i}))";
    const b64 = Buffer.from(js).toString("base64");
    const res = runSsh("echo " + shq(b64) + " | base64 -d | " + shq(REMOTE_NODE), { timeout: 30000 });
    if (res.status !== 0) return null;
    const j = JSON.parse((res.stdout || "").trim().split("\n").pop());
    return Number(j.pool || 0) + Number(j.inbox || 0);
  } catch (_) {
    return null;
  }
}

function outboxFiles() {
  try { return fs.readdirSync(OUTBOX_DIR).filter((f) => f.endsWith(".json")).sort(); } catch (_) { return []; }
}

function saveOutbox(account) {
  fs.mkdirSync(OUTBOX_DIR, { recursive: true });
  const file = path.join(OUTBOX_DIR, Date.now().toString(36) + "-" + crypto.randomBytes(3).toString("hex") + ".json");
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(account));
  fs.renameSync(tmp, file);
  return file;
}

async function flushOutbox() {
  for (const name of outboxFiles()) {
    const file = path.join(OUTBOX_DIR, name);
    try {
      const account = JSON.parse(fs.readFileSync(file, "utf8"));
      await pushAccount(account);
      fs.unlinkSync(file);
      log("pushed", account.email || "(no email)");
    } catch (err) {
      log("push pending:", err.message);
      return false;
    }
  }
  return true;
}

async function main() {
  log("supplier start", ONCE ? "(once)" : "(loop)", "workdir", ROOT);
  let cycles = 0;
  while (true) {
    const pending = outboxFiles();
    if (pending.length) {
      const ok = await flushOutbox();
      if (!ok) {
        if (ONCE) { process.exitCode = 1; return; }
        await sleep(PUSH_RETRY_MS);
        continue;
      }
    }
    if (ONCE) {
      const account = await mintAccount();
      saveOutbox(account);
      const ok = await flushOutbox();
      if (!ok) process.exitCode = 1;
      return;
    }
    try {
      const stock = await getRemoteStock();
      if (stock !== null) log("remote stock", stock, "target", TARGET_STOCK);
      if (stock !== null && stock >= TARGET_STOCK) {
        await sleep(IDLE_MS);
        continue;
      }
      const account = await mintAccount();
      saveOutbox(account);
      await flushOutbox();
      cycles++;
      if (MAX_CYCLES && cycles >= MAX_CYCLES && !outboxFiles().length) return;
    } catch (err) {
      log("cycle error:", err.message);
      await sleep(MINT_RETRY_MS);
    }
  }
}

main().catch((err) => {
  log("fatal:", err.message);
  process.exit(1);
});
