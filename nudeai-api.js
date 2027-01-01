const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
require("dns").setDefaultResultOrder("ipv4first");

const SITE = "https://nudeai.fun";
const API = "https://api.crebots.com";
const MAIL = "https://tempmailbackend.projonmoit.ltd";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SESSION_FILE = path.join(__dirname, "nudeai-session.json");
const OUTPUT_DIR = path.join(__dirname, "undress-output");
const JOB_TTL_MS = 10 * 60 * 1000;
const MAX_QUEUE = 4;
const TENANT = "fun";
const DEFAULT_PRESET = "i2i_undress";
const DEFAULT_PROMPT = "Make the girl completely nude featuring naturally sized breasts.";
const PUSH_TOKEN = process.env.UNDRESS_PUSH_TOKEN || "";
const AUTO_SIGNUP = process.env.NUDEAI_AUTO_SIGNUP !== "0";
const FRESH_ACCOUNT = process.env.NUDEAI_FRESH_ACCOUNT === "1";
const COUNTRY_CODE = process.env.NUDEAI_COUNTRY || "ID";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function varint(value) {
  let n = Number(value);
  const out = [];
  while (n > 127) { out.push((n & 127) | 128); n >>>= 7; }
  out.push(n);
  return Buffer.from(out);
}
function pbVarint(field, value) { return Buffer.concat([varint(field * 8), varint(value)]); }
function pbBytes(field, bytes) { return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]); }
function pbString(field, value) { return pbBytes(field, Buffer.from(String(value), "utf8")); }

function readVarint(buf, pos) {
  let n = 0, shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    n |= (b & 127) << shift;
    if (!(b & 128)) return [n, pos];
    shift += 7;
    if (shift > 56) throw new Error("varint terlalu besar");
  }
  throw new Error("varint terpotong");
}
function decodeFields(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = tag >> 3, wire = tag & 7;
    if (wire === 0) {
      let v; [v, pos] = readVarint(buf, pos);
      out.push({ field, wire, varint: v });
    } else if (wire === 2) {
      let len; [len, pos] = readVarint(buf, pos);
      const bytes = buf.subarray(pos, pos + len); pos += len;
      out.push({ field, wire, bytes });
    } else if (wire === 5) {
      out.push({ field, wire, bytes: buf.subarray(pos, pos + 4) }); pos += 4;
    } else if (wire === 1) {
      out.push({ field, wire, bytes: buf.subarray(pos, pos + 8) }); pos += 8;
    } else {
      throw new Error("wire type tidak didukung: " + wire);
    }
  }
  return out;
}
function fOne(fields, field, wire) { return fields.find((f) => f.field === field && (wire === undefined || f.wire === wire)); }
function fAll(fields, field, wire) { return fields.filter((f) => f.field === field && (wire === undefined || f.wire === wire)); }
function fStr(fields, field) { const f = fOne(fields, field, 2); return f ? f.bytes.toString("utf8") : ""; }
function fVar(fields, field) { const f = fOne(fields, field, 0); return f ? f.varint : 0; }

function frame(msg) {
  const len = Buffer.alloc(4); len.writeUInt32BE(msg.length);
  return Buffer.concat([Buffer.from([0]), len, msg]);
}
function decodeGrpcResponse(raw) {
  let pos = 0; const msgs = []; let status = 0; let message = "";
  while (pos + 5 <= raw.length) {
    const flag = raw[pos];
    const len = raw.readUInt32BE(pos + 1);
    const payload = raw.subarray(pos + 5, pos + 5 + len);
    pos += 5 + len;
    if (flag === 0) msgs.push(payload);
    else if (flag & 0x80) {
      for (const line of payload.toString("utf8").split(/\r?\n/)) {
        const i = line.indexOf(":");
        if (i < 0) continue;
        const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
        if (k === "grpc-status") status = Number(v);
        if (k === "grpc-message") { try { message = decodeURIComponent(v); } catch (_) { message = v; } }
      }
    }
  }
  return { messages: msgs, status, message };
}
async function grpcCall(method, msg, token) {
  const headers = {
    "Content-Type": "application/grpc-web-text+proto",
    Accept: "application/grpc-web-text+proto",
    Origin: SITE,
    Referer: SITE + "/",
    "User-Agent": UA,
  };
  if (token) headers.Authorization = "Bearer " + token;
  const res = await fetch(API + "/" + method, { method: "POST", headers, body: frame(msg).toString("base64"), signal: AbortSignal.timeout(90000) });
  const text = await res.text();
  if (!res.ok) throw new Error("NudeAI RPC " + method + " HTTP " + res.status + ": " + text.slice(0, 200));
  let raw;
  try { raw = Buffer.from(text, "base64"); } catch (_) { raw = Buffer.from(text, "binary"); }
  const decoded = decodeGrpcResponse(raw);
  const headerStatus = res.headers.get("grpc-status");
  const headerMessage = res.headers.get("grpc-message") || "";
  const status = headerStatus ? Number(headerStatus) : decoded.status;
  if (status && status !== 0) {
    throw new Error("NudeAI RPC " + method + " gagal (" + status + "): " + (decoded.message || headerMessage || "tanpa pesan"));
  }
  return decoded.messages[0] || Buffer.alloc(0);
}

async function mailbox() {
  const res = await fetch(MAIL + "/public/mailboxes/generate", {
    method: "POST",
    headers: { "User-Agent": "Dart/3.5 (dart:io)", "Content-Type": "application/json", Accept: "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error("mailbox " + res.status + ": " + (await res.text()).slice(0, 200));
  const json = await res.json();
  if (!json || !json.address) throw new Error("mailbox tidak mengembalikan address");
  return json.address;
}

let tokenCache = process.env.NUDEAI_TOKEN || null;
let tokenEmail = null;
let sessionLoaded = false;
function loadSessionFile() {
  if (sessionLoaded) return;
  sessionLoaded = true;
  try {
    const saved = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8"));
    if (saved && saved.token) { tokenCache = tokenCache || saved.token; tokenEmail = saved.email || null; }
  } catch (_) {}
}
function saveSession(data) {
  loadSessionFile();
  tokenCache = data.token || tokenCache;
  tokenEmail = data.email || tokenEmail;
  try {
    const f = SESSION_FILE + ".tmp";
    fs.writeFileSync(f, JSON.stringify({ token: tokenCache, email: tokenEmail, savedAt: new Date().toISOString() }));
    fs.renameSync(f, SESSION_FILE);
  } catch (_) {}
}
function getToken() {
  loadSessionFile();
  return (process.env.NUDEAI_TOKEN || tokenCache || "").trim();
}

async function signupAccount(log = console.log) {
  const email = await mailbox();
  const password = "Nude" + crypto.randomBytes(8).toString("hex") + "9";
  const experimentSeed = crypto.randomBytes(16).toString("hex");
  const fingerprint = crypto.randomBytes(16).toString("hex");
  const user = Buffer.concat([
    pbString(3, email),
    pbString(5, password),
    pbString(27, experimentSeed),
    pbString(28, TENANT),
  ]);
  const req = Buffer.concat([
    pbBytes(1, user),
    pbString(5, fingerprint),
    pbString(6, "Asia/Jakarta"),
  ]);
  const resp = await grpcCall("service.Auth/sign_up_with_email_password", req, null);
  const fields = decodeFields(resp);
  const token = fStr(fields, 1);
  if (!token) throw new Error("signup NudeAI tidak mengembalikan auth token");
  saveSession({ token, email, password });
  log("[nudeai] akun baru dibuat:", email);
  return { token, email };
}

async function signinAccount(email, password, log = console.log) {
  const fingerprint = crypto.randomBytes(16).toString("hex");
  const user = Buffer.concat([pbString(3, email), pbString(5, password), pbString(28, TENANT)]);
  const req = Buffer.concat([pbBytes(1, user), pbString(5, fingerprint), pbString(6, "Asia/Jakarta")]);
  const resp = await grpcCall("service.Auth/sign_in_with_email_password", req, null);
  const token = fStr(decodeFields(resp), 1);
  if (!token) throw new Error("sign-in NudeAI tidak mengembalikan auth token");
  saveSession({ token, email, password });
  log("[nudeai] login:", email);
  return token;
}

async function ensureToken(log = console.log, forceNew = false) {
  if (forceNew) return (await signupAccount(log)).token;
  let token = getToken();
  if (token) return token;
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(SESSION_FILE, "utf8")); } catch (_) {}
  if (saved && saved.email && saved.password) {
    try { return await signinAccount(saved.email, saved.password, log); } catch (_) {}
  }
  if (!AUTO_SIGNUP) throw new Error("NUDEAI_TOKEN belum diset.");
  return (await signupAccount(log)).token;
}

async function getUserStates(token) {
  const resp = await grpcCall("service.Platform/fetch_user_states", Buffer.alloc(0), token);
  const fields = decodeFields(resp);
  const balances = [];
  for (const f of fAll(fields, 1, 2)) {
    const bf = decodeFields(f.bytes);
    balances.push({ symbol: fStr(bf, 3), available: Number(fStr(bf, 5) || 0) });
  }
  let user = null;
  const u = fOne(fields, 2, 2);
  if (u) {
    const uf = decodeFields(u.bytes);
    user = { id: fStr(uf, 1), email: fStr(uf, 3) };
  }
  return { balances, user };
}

let presetCache = null;
let presetCacheAt = 0;
async function getPresets(token) {
  if (presetCache && Date.now() - presetCacheAt < 10 * 60 * 1000) return presetCache;
  const resp = await grpcCall("service.Platform/get_config", Buffer.alloc(0), token);
  const fields = decodeFields(resp);
  const presets = {};
  for (const f of fAll(fields, 4, 2)) {
    const pf = decodeFields(f.bytes);
    const name = fStr(pf, 1);
    const prompts = fAll(pf, 2, 2).map((x) => x.bytes.toString("utf8"));
    if (name) presets[name] = prompts;
  }
  presetCache = presets;
  presetCacheAt = Date.now();
  return presets;
}
async function getPresetPrompt(token, preset) {
  let presets = {};
  try { presets = await getPresets(token); } catch (_) {}
  if (presets[preset] && presets[preset].length) return presets[preset][0];
  if (preset === DEFAULT_PRESET) return DEFAULT_PROMPT;
  throw new Error("Preset NudeAI tidak ditemukan: " + preset);
}

function buildImageMeta(imageBuffer) {
  const img = imageBuffer;
  let w = 0, h = 0, mime = "";
  if (img.length > 4 && img[0] === 0xff && img[1] === 0xd8) {
    mime = "image/jpeg";
    let i = 2;
    while (i + 9 < img.length) {
      if (img[i] !== 0xff) { i++; continue; }
      const m = img[i + 1]; i += 2;
      if (m === 0xd8 || m === 0xd9) continue;
      if (i + 2 > img.length) break;
      const len = img.readUInt16BE(i);
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(m) && i + 7 < img.length) {
        h = img.readUInt16BE(i + 3); w = img.readUInt16BE(i + 5); break;
      }
      if (len < 2) break;
      i += len;
    }
  } else if (img.length > 24 && img[0] === 0x89 && img[1] === 0x50 && img[2] === 0x4e && img[3] === 0x47) {
    mime = "image/png"; w = img.readUInt32BE(16); h = img.readUInt32BE(20);
  } else if (img.length > 30 && img.toString("ascii", 0, 4) === "RIFF" && img.toString("ascii", 8, 12) === "WEBP") {
    mime = "image/webp";
  }
  return { mime, width: w, height: h };
}

async function createTask(token, imageBuffer, { preset, prompt, costSymbol }) {
  const fields = [
    pbVarint(1, 2),
    pbString(2, preset),
    pbString(3, prompt),
    pbBytes(4, imageBuffer),
    pbString(6, costSymbol),
    pbVarint(8, 0),
    pbString(10, COUNTRY_CODE),
    pbVarint(14, 1),
    pbVarint(15, 1),
    pbVarint(18, 45),
  ];
  const req = Buffer.concat(fields);
  const resp = await grpcCall("service.Platform/create_task", req, token);
  const top = decodeFields(resp);
  const taskField = fOne(top, 1, 2);
  if (!taskField) throw new Error("create_task tidak mengembalikan task");
  return parseTask(taskField.bytes);
}

function parseTask(msg) {
  const f = decodeFields(msg);
  const task = {
    id: fStr(f, 1),
    userId: fStr(f, 2),
    type: fVar(f, 3),
    status: fVar(f, 6),
    message: fStr(f, 7),
    preset: fStr(f, 8),
    prompt: fStr(f, 9),
    inputUrl: fStr(f, 11),
    outputUrl: fStr(f, 12),
    queue: fVar(f, 13),
    costSymbol: fStr(f, 14),
    costAmount: fStr(f, 15),
    tags: fAll(f, 18, 2).map((x) => x.bytes.toString("utf8")),
  };
  return task;
}

async function getTask(token, id) {
  const resp = await grpcCall("service.Platform/get_task", pbString(1, id), token);
  const top = decodeFields(resp);
  const taskField = fOne(top, 1, 2);
  if (!taskField) throw new Error("get_task tidak mengembalikan task");
  return parseTask(taskField.bytes);
}

async function waitForTask(token, task, log) {
  const statuses = { 1: "NEW", 2: "PROCESSING", 3: "COMPLETED", 4: "FAILED", 5: "DOWNLOADED" };
  let current = task;
  const started = Date.now();
  while (Date.now() - started < 10 * 60 * 1000) {
    if (current.status === 4) throw new Error(taskError(current));
    if (current.status === 3 || current.status === 5) {
      if (current.outputUrl) return current;
    }
    await sleep(3000);
    current = await getTask(token, current.id);
    if (log && Date.now() - started < 15000) log("[nudeai] status:", statuses[current.status] || current.status);
  }
  throw new Error("NudeAI timeout menunggu task");
}

function cdnUrl(url) {
  return String(url || "").replace(/\.(?!cdn\.)([a-z0-9]+)\.digitaloceanspaces\.com\//, ".$1.cdn.digitaloceanspaces.com/");
}
function isEncryptedUrl(url) {
  return String(url || "").includes("/enc/") || String(url || "").includes("/enc2/");
}
function decryptAesGcm(data, keyText) {
  const key = crypto.createHash("sha256").update(String(keyText)).digest();
  const iv = data.subarray(0, 12);
  const tag = data.subarray(data.length - 16);
  const ct = data.subarray(12, data.length - 16);
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}
function detectMedia(buf, fallbackUrl) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return { ext: ".jpg", mime: "image/jpeg" };
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: ".png", mime: "image/png" };
  if (buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return { ext: ".webp", mime: "image/webp" };
  const ext = (String(fallbackUrl || "").match(/\.([a-z0-9]+)(?:\?|$)/i) || [])[1] || "jpg";
  const mimes = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", mp4: "video/mp4", webm: "video/webm" };
  return { ext: "." + ext.toLowerCase(), mime: mimes[ext.toLowerCase()] || "application/octet-stream" };
}
async function downloadTaskOutput(task) {
  if (!task.outputUrl) throw new Error("Task NudeAI tidak punya output_url");
  const parent = (task.tags || []).find((t) => t.startsWith("parent_task_id:"));
  const keyId = parent ? parent.slice("parent_task_id:".length) : task.id;
  let url = cdnUrl(task.outputUrl);
  let res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) {
    res = await fetch(task.outputUrl, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(120000) });
  }
  if (!res.ok) throw new Error("download NudeAI " + res.status);
  let buf = Buffer.from(await res.arrayBuffer());
  if (isEncryptedUrl(task.outputUrl) && buf.length >= 28) {
    try { buf = decryptAesGcm(buf, keyId); } catch (err) { throw new Error("dekripsi hasil NudeAI gagal: " + err.message); }
  }
  return { buffer: buf, ...detectMedia(buf, task.outputUrl) };
}

async function runJob(taskJob, input, log) {
  let token = await ensureToken(log, FRESH_ACCOUNT);
  let account = await getUserStates(token);
  const trial = account.balances.find((b) => b.symbol === "VI_TOKEN_TRIAL" && Number(b.available) > 0);
  const normal = account.balances.find((b) => b.symbol === "VI_TOKEN" && Number(b.available) > 0);
  const costSymbol = trial ? "VI_TOKEN_TRIAL" : "VI_TOKEN";
  log("[nudeai] saldo:", account.balances.map((b) => b.symbol + "=" + b.available).join(", ") || "kosong");
  const preset = input.preset || DEFAULT_PRESET;
  const prompt = input.prompt || await getPresetPrompt(token, preset);
  log("[nudeai] preset:", preset);
  let task = await createTask(token, input.imageBuffer, { preset, prompt, costSymbol });
  if (task.status === 4) {
    throw new Error(taskError(task));
  }
  task = await waitForTask(token, task, log);
  const out = await downloadTaskOutput(task);
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const outputFile = path.join(OUTPUT_DIR, taskJob.id + out.ext);
  fs.writeFileSync(outputFile, out.buffer);
  taskJob.outputFile = outputFile;
  taskJob.outputMime = out.mime;
  taskJob.taskId = task.id;
  return { taskId: task.id, bytes: out.buffer.length, sourceUrl: task.outputUrl, balance: account.balances };
}


function taskError(task) {
  const m = String((task && task.message) || "task failed");
  if (/Insufficient available balance/i.test(m)) {
    const needed = (m.match(/< ([0-9.]+)/) || [])[1];
    return "Saldo NudeAI tidak cukup" + (needed ? " (butuh " + Number(needed) + " Desires)" : "") + ". Akun " + ((task && task.costSymbol) || "VI_TOKEN") + ": " + m + ". Isi kredit atau pakai auth token akun yang punya saldo.";
  }
  return "NudeAI menolak task: " + m;
}

function registerNudeaiRoutes(app) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
  const jobs = new Map();
  let queue = Promise.resolve();

  try {
    if (fs.existsSync(OUTPUT_DIR)) {
      for (const f of fs.readdirSync(OUTPUT_DIR)) {
        try { fs.unlinkSync(path.join(OUTPUT_DIR, f)); } catch (_) {}
      }
    }
  } catch (_) {}

  const purgeJob = (id) => {
    const job = jobs.get(id);
    if (!job) return;
    if (job.outputFile) { try { fs.unlinkSync(job.outputFile); } catch (_) {} }
    jobs.delete(id);
  };
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs) if (Number.isFinite(job.expiresAt) && now > job.expiresAt) purgeJob(id);
  }, 60 * 1000);
  sweep.unref();

  const publicJob = (job) => ({
    id: job.id,
    status: job.status,
    error: job.error || null,
    resultUrl: job.status === "success" ? "/undress/" + job.id + "/result" : null,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt || null,
  });

  const checkPushAuth = (req, res) => {
    if (!PUSH_TOKEN) return true;
    let token = req.get("x-push-token") || "";
    if (!token) token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(token), b = Buffer.from(PUSH_TOKEN);
    if (!token || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(401).json({ error: "Push token salah." });
      return false;
    }
    return true;
  };

  async function runJobWrapper(job, input) {
    job.status = "running";
    try {
      const result = await runJob(job, input, (...args) => console.log("[undress:" + job.id + "]", ...args));
      job.status = "success";
      job.finishedAt = new Date().toISOString();
      console.log("[undress:" + job.id + "] selesai (" + result.bytes + " bytes)");
    } catch (err) {
      job.status = "failed";
      job.error = err.message;
      job.finishedAt = new Date().toISOString();
      console.error("[undress:" + job.id + "] gagal:", err.message);
    }
  }

  app.get("/undress", (req, res) => res.render("undress"));

  app.get("/undress/health", async (req, res) => {
    const token = getToken();
    if (!token) {
      return res.status(503).json({
        provider: "nudeai",
        status: "no-token",
        hasToken: false,
        autoSignup: AUTO_SIGNUP,
        message: "Set NUDEAI_TOKEN atau POST /undress/session.",
      });
    }
    try {
      const states = await getUserStates(token);
      const credits = {};
      for (const b of states.balances) credits[b.symbol] = b.available;
      const total = states.balances.reduce((n, b) => n + Number(b.available || 0), 0);
      return res.status(200).json({
        provider: "nudeai",
        status: total > 0 ? "healthy" : "no-credits",
        hasToken: true,
        sessionValid: true,
        user: states.user,
        credits,
        autoSignup: AUTO_SIGNUP,
      });
    } catch (err) {
      return res.status(503).json({ provider: "nudeai", status: "invalid-token", error: err.message });
    }
  });

  app.post("/undress/session", async (req, res) => {
    if (!checkPushAuth(req, res)) return;
    const body = req.body || {};
    let token = typeof body.token === "string" ? body.token.trim() : "";
    if (!token && typeof body.cookie === "string") {
      const m = body.cookie.match(/(?:^|;\s*)_auth_token=([^;]+)/);
      token = m ? m[1].trim() : "";
    }
    if (!token) return res.status(400).json({ error: "Field 'token' atau 'cookie' berisi _auth_token wajib diisi." });
    try {
      const states = await getUserStates(token);
      saveSession({ token, email: states.user && states.user.email, password: undefined });
      return res.json({ ok: true, provider: "nudeai", user: states.user, balances: states.balances });
    } catch (err) {
      return res.status(400).json({ error: "Token NudeAI tidak valid: " + err.message });
    }
  });

  app.post("/undress", upload.single("image"), async (req, res) => {
    const body = req.body || {};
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
      if (!imgRes || !imgRes.ok) return res.status(400).json({ error: "gagal mengunduh imageUrl" });
      imageBuffer = Buffer.from(await imgRes.arrayBuffer());
      mime = imgRes.headers.get("content-type") || mime;
    }
    if (!imageBuffer || !imageBuffer.length) {
      return res.status(400).json({ error: "Field 'image' (URL/dataURL/base64) atau multipart 'image' wajib diisi.", example: { image: "https://contoh.com/foto.jpg", preset: "i2i_undress", wait: true } });
    }
    const preset = typeof body.preset === "string" && body.preset.trim() ? body.preset.trim() : DEFAULT_PRESET;
    const prompt = typeof body.prompt === "string" && body.prompt.trim() ? body.prompt.trim() : null;
    const active = [...jobs.values()].filter((j) => j.status === "queued" || j.status === "running").length;
    if (active >= MAX_QUEUE) return res.status(429).json({ error: "Antrean penuh, coba lagi nanti." });
    const job = {
      id: crypto.randomBytes(8).toString("hex"),
      status: "queued",
      error: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      outputFile: null,
      outputMime: null,
      taskId: null,
      expiresAt: Date.now() + JOB_TTL_MS,
    };
    jobs.set(job.id, job);
    setTimeout(() => purgeJob(job.id), JOB_TTL_MS).unref();
    const input = { imageBuffer, mime, preset, prompt };
    queue = queue.then(() => runJobWrapper(job, input)).catch(() => {});
    if (req.query.wait === "1" || body.wait === true || body.wait === "true") {
      await queue;
      return res.status(job.status === "success" ? 200 : 500).json(publicJob(job));
    }
    return res.status(202).json({ ...publicJob(job), statusUrl: "/undress/" + job.id });
  });

  app.get("/undress/:id/result", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job || job.status !== "success" || !job.outputFile || !fs.existsSync(job.outputFile)) {
      return res.status(404).json({ error: "Hasil belum tersedia." });
    }
    return res.download(job.outputFile, "nudeai-" + job.id + path.extname(job.outputFile), (err) => {
      if (!err) purgeJob(job.id);
    });
  });

  app.get("/undress/:id", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Job tidak ditemukan atau sudah kedaluwarsa." });
    return res.json(publicJob(job));
  });
}

module.exports = { registerNudeaiRoutes, signupAccount, signinAccount, getUserStates, createTask, getTask, downloadTaskOutput, getToken, saveSession };
