/**
 * @file am-render-api.js
 * Alight Motion preset rendering API powered by am-render.
 * Docs: https://am.zervida.my.id/runtime/docs.html
 *
 * Endpoints:
 *   GET  /am/health           -> renderer availability
 *   POST /am/render           -> create render job { preset, texts?, media?, audio?, resolution?, height?, fps?, quality?, startMs?, durationMs? }
 *   GET  /am/render/:id       -> job status + progress
 *   GET  /am/render/:id/result-> download rendered MP4
 *
 * Renders run one at a time (single GPU/renderer), queued in order.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

process.env.EGL_PLATFORM = process.env.EGL_PLATFORM || "surfaceless";

const OUTPUT_DIR = path.join(__dirname, "am-output");
const JOB_TTL_MS = 60 * 60 * 1000; // keep results 1 hour
const MAX_QUEUE = 10;

const jobs = new Map();
let queue = Promise.resolve();
let rendererReady = null;

function loadAM() {
  // Lazy load so the uploader still boots if the renderer is unavailable.
  const { AM, createAM } = require("am-render");
  return { AM, createAM };
}

async function checkRenderer() {
  if (rendererReady !== null) return rendererReady;
  try {
    const { AM } = loadAM();
    rendererReady = typeof AM?.loadPreset === "function";
  } catch (err) {
    console.error("[am-render] renderer unavailable:", err.message);
    rendererReady = false;
  }
  return rendererReady;
}

function publicJob(job) {
  return {
    id: job.id,
    status: job.status,
    progress: job.progress || null,
    error: job.error || null,
    resultUrl: job.status === "success" ? `/am/render/${job.id}/result` : null,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt || null
  };
}

async function runJob(job, input) {
  job.status = "running";
  const { createAM, AM } = loadAM();
  const am = typeof createAM === "function" ? createAM() : AM;
  try {
    if (typeof am.onLog === "function") {
      am.onLog((msg) => console.log(`[am-render:${job.id}]`, msg));
    }
    await am.loadPreset(input.preset);
    if (typeof am.waitReady === "function") await am.waitReady();

    // Optional text replacements: [{ layer, text }] or { layerKey: text }
    const texts = Array.isArray(input.texts)
      ? input.texts
      : Object.entries(input.texts || {}).map(([layer, text]) => ({ layer, text }));
    const textLayers = typeof am.getTextLayers === "function" ? am.getTextLayers() : [];
    for (const item of texts) {
      if (!item || typeof item.text !== "string") continue;
      const target = item.layer ?? textLayers[0]?.key;
      if (target === undefined) break;
      await am.setText(target, item.text);
    }

    // Optional media replacements: [{ slot, url }]
    const slots = typeof am.getMediaSlots === "function" ? am.getMediaSlots() : [];
    for (const item of Array.isArray(input.media) ? input.media : []) {
      if (!item || !item.url) continue;
      const target = item.slot ?? slots[0]?.id;
      if (target === undefined) break;
      await am.applyMedia(target, item.url);
    }

    if (input.audio) await am.setAudio(input.audio);

    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    const outputFile = path.join(OUTPUT_DIR, `${job.id}.mp4`);
    const options = { outputFile, overwrite: true };
    if (input.height) options.height = Number(input.height);
    else if (input.resolution) options.resolution = Number(input.resolution);
    if (input.fps) options.fps = Number(input.fps);
    if (input.quality) options.quality = String(input.quality);
    if (input.startMs !== undefined) options.startMs = Number(input.startMs);
    if (input.durationMs !== undefined) options.durationMs = Number(input.durationMs);
    if (input.audio === false) options.audio = false;
    options.onProgress = (progress) => {
      job.progress = progress;
    };

    const result = await am.renderVideo(options);
    job.outputFile = outputFile;
    job.result = {
      success: result?.success !== false,
      type: result?.type || "video/mp4",
      sizeBytes: result?.sizeBytes || (fs.existsSync(outputFile) ? fs.statSync(outputFile).size : 0)
    };
    job.status = "success";
  } catch (err) {
    job.status = "failed";
    job.error = err.message || String(err);
    console.error(`[am-render:${job.id}] failed:`, job.error);
  } finally {
    job.finishedAt = new Date().toISOString();
    try {
      if (typeof am.close === "function") await am.close();
    } catch {}
    setTimeout(() => {
      jobs.delete(job.id);
      if (job.outputFile) fs.rm(job.outputFile, { force: true }, () => {});
    }, JOB_TTL_MS).unref?.();
  }
}

function registerAmRoutes(app) {
  app.get("/am/health", async (req, res) => {
    const ready = await checkRenderer();
    res.status(ready ? 200 : 503).json({
      service: "am-render",
      status: ready ? "healthy" : "unavailable",
      ready,
      queuedJobs: [...jobs.values()].filter((j) => j.status === "queued" || j.status === "running").length
    });
  });

  app.post("/am/render", async (req, res) => {
    const input = req.body || {};
    if (!input.preset || typeof input.preset !== "string") {
      return res.status(400).json({
        error: "Field 'preset' wajib diisi (share link Alight Motion, URL XML, atau XML).",
        example: {
          preset: "https://alightcreative.com/am/share/u/.../p/...",
          texts: [{ text: "Halo!" }],
          media: [{ url: "https://contoh.com/foto.jpg" }],
          resolution: 720,
          fps: 30,
          quality: "high"
        }
      });
    }
    if (!(await checkRenderer())) {
      return res.status(503).json({ error: "Renderer am-render tidak tersedia di server ini." });
    }
    const active = [...jobs.values()].filter((j) => j.status === "queued" || j.status === "running").length;
    if (active >= MAX_QUEUE) {
      return res.status(429).json({ error: "Antrean render penuh, coba lagi nanti." });
    }

    const job = {
      id: crypto.randomBytes(8).toString("hex"),
      status: "queued",
      progress: null,
      error: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
      outputFile: null
    };
    jobs.set(job.id, job);
    queue = queue.then(() => runJob(job, input)).catch(() => {});

    if (req.query.wait === "1" || input.wait === true) {
      await queue;
      return res.status(job.status === "success" ? 200 : 500).json(publicJob(job));
    }
    return res.status(202).json({
      ...publicJob(job),
      statusUrl: `/am/render/${job.id}`
    });
  });

  app.get("/am/render/:id", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Job render tidak ditemukan atau sudah kedaluwarsa." });
    return res.json(publicJob(job));
  });

  app.get("/am/render/:id/result", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job || job.status !== "success" || !job.outputFile || !fs.existsSync(job.outputFile)) {
      return res.status(404).json({ error: "Hasil render belum tersedia." });
    }
    return res.download(job.outputFile, `am-render-${job.id}.mp4`);
  });
}

module.exports = { registerAmRoutes };
