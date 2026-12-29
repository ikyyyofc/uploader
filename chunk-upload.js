/**
 * Upload per potongan tanpa batas ukuran total.
 *
 * Cloudflare di depan Koyeb menolak satu request besar (413)
 * sebelum sampai ke uploader, jadi file besar dikirim bot per
 * potongan kecil lalu digabung di sini:
 *   POST /upload-chunk    multipart: uploadId, index, total, file
 *   POST /upload-complete JSON: { uploadId, total, totalBytes, filename }
 *                         -> { message, fileUrl }
 * Potongan boleh dikirim ulang (menimpa potongan yang sama) dan
 * /upload-complete boleh diulang: hasil gabungan yang sama
 * dikembalikan, bukan file baru.
 */

const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const multer = require("multer");

const STALE_CHUNK_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_UPLOAD_MS = 7 * 24 * 60 * 60 * 1000;

function validUploadId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

function parseCount(value) {
  const num = Number(value);
  return Number.isSafeInteger(num) ? num : NaN;
}

function safeExtension(filename) {
  const ext = path.extname(String(filename || ""));
  return /^\.[A-Za-z0-9]{1,10}$/.test(ext) ? ext : "";
}

function registerChunkUploadRoutes(app, options = {}) {
  const uploadsDir = options.uploadsDir || path.join(__dirname, "uploads");
  const chunksDir = options.chunksDir || path.join(__dirname, "upload-chunks");
  const incomingDir = path.join(chunksDir, ".incoming");
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(incomingDir, { recursive: true });

  const completing = new Set();

  const chunkUpload = multer({
    storage: multer.diskStorage({
      destination: incomingDir,
      filename: (req, file, cb) => cb(null, `${randomUUID()}.part`)
    })
  }).single("file");

  function generateUploadName(ext) {
    let filename;
    do {
      const randomStr = Math.random().toString(36).substring(2, 6);
      filename = Date.now().toString(36) + "-" + randomStr + ext;
    } while (fs.existsSync(path.join(uploadsDir, filename)));
    return filename;
  }

  // Potongan yang ditinggalkan (upload batal/gagal di tengah) dan
  // penanda selesai yang sudah lama dibersihkan supaya disk tidak
  // penuh; upload yang sedang jalan tidak disentuh.
  async function sweepStaleChunks(exceptUploadId) {
    try {
      const now = Date.now();
      for (const entry of await fs.promises.readdir(chunksDir, { withFileTypes: true })) {
        if (entry.name === exceptUploadId) continue;
        const entryPath = path.join(chunksDir, entry.name);
        const stats = await fs.promises.stat(entryPath).catch(() => null);
        if (!stats || now - stats.mtimeMs <= STALE_CHUNK_MS) continue;
        if (entry.isDirectory() && entry.name !== ".incoming") {
          await fs.promises.rm(entryPath, { recursive: true, force: true });
        } else if (entry.name === ".incoming") {
          for (const temp of await fs.promises.readdir(entryPath).catch(() => [])) {
            const tempPath = path.join(entryPath, temp);
            const tempStats = await fs.promises.stat(tempPath).catch(() => null);
            if (tempStats && now - tempStats.mtimeMs > STALE_CHUNK_MS) {
              await fs.promises.unlink(tempPath).catch(() => {});
            }
          }
        }
      }
    } catch (_) {
      // Sapuan gagal tidak boleh menggagalkan upload yang sedang jalan.
    }
  }

  // Sama seperti /upload: file hasil lebih dari 7 hari dihapus.
  async function cleanupOldUploads() {
    try {
      const now = Date.now();
      for (const entry of await fs.promises.readdir(uploadsDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name === ".gitkeep") continue;
        const filePath = path.join(uploadsDir, entry.name);
        const stats = await fs.promises.stat(filePath).catch(() => null);
        if (stats && now - stats.mtimeMs > MAX_AGE_UPLOAD_MS) {
          await fs.promises.unlink(filePath).catch(() => {});
        }
      }
    } catch (_) {
      // Lihat sweepStaleChunks.
    }
  }

  app.post("/upload-chunk", (req, res) => {
    chunkUpload(req, res, async err => {
      if (err) {
        return res.status(500).json({ error: err.message });
      }
      if (!req.file) {
        return res.status(400).json({ error: "Error: Tidak Ada File yang Dipilih!" });
      }
      const { uploadId } = req.body || {};
      const index = parseCount(req.body?.index);
      const total = parseCount(req.body?.total);
      if (!validUploadId(uploadId) || !(total >= 1) || !(index >= 0) || index >= total) {
        await fs.promises.unlink(req.file.path).catch(() => {});
        return res.status(400).json({ error: "Error: uploadId/index/total tidak valid!" });
      }
      try {
        const dir = path.join(chunksDir, uploadId);
        await fs.promises.mkdir(dir, { recursive: true });
        // Kirim ulang potongan yang sama menimpa yang lama.
        await fs.promises.rename(req.file.path, path.join(dir, `${index}.part`));
        const now = new Date();
        await fs.promises.utimes(dir, now, now).catch(() => {});
        sweepStaleChunks(uploadId);
        return res.status(200).json({
          message: "Potongan diterima!",
          uploadId,
          index,
          total,
          received: req.file.size
        });
      } catch (moveErr) {
        await fs.promises.unlink(req.file.path).catch(() => {});
        return res.status(500).json({ error: moveErr.message });
      }
    });
  });

  app.post("/upload-complete", async (req, res) => {
    const { uploadId, filename } = req.body || {};
    const total = parseCount(req.body?.total);
    const totalBytes = req.body?.totalBytes === undefined
      ? null
      : parseCount(req.body.totalBytes);
    if (!validUploadId(uploadId) || !(total >= 1) || (totalBytes !== null && !(totalBytes >= 0))) {
      return res.status(400).json({ error: "Error: uploadId/total/totalBytes tidak valid!" });
    }

    // Penggabungan yang sama yang datang bersamaan ditunggu, lalu
    // penanda selesai di bawah yang menjawabnya.
    while (completing.has(uploadId)) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    completing.add(uploadId);
    try {
      const dir = path.join(chunksDir, uploadId);
      const markerPath = path.join(dir, "completed.json");
      const marker = await fs.promises.readFile(markerPath, "utf8")
        .then(text => JSON.parse(text))
        .catch(() => null);
      if (marker?.filename && fs.existsSync(path.join(uploadsDir, marker.filename))) {
        return res.status(200).json({
          message: "File Diunggah!",
          fileUrl: `https://${req.get("host")}/uploads/${marker.filename}`,
          filename: marker.filename,
          size: marker.size
        });
      }

      const parts = [];
      const missing = [];
      let size = 0;
      for (let index = 0; index < total; index++) {
        const partPath = path.join(dir, `${index}.part`);
        const stats = await fs.promises.stat(partPath).catch(() => null);
        if (!stats) {
          missing.push(index);
        } else {
          parts.push(partPath);
          size += stats.size;
        }
      }
      if (missing.length > 0) {
        return res.status(400).json({
          error: `Error: Potongan belum lengkap, kurang ${missing.length} dari ${total}!`,
          missing
        });
      }
      if (totalBytes !== null && size !== totalBytes) {
        return res.status(400).json({
          error: `Error: Ukuran gabungan ${size} tidak sama dengan totalBytes ${totalBytes}!`
        });
      }

      const finalName = generateUploadName(safeExtension(filename));
      const tempPath = path.join(uploadsDir, `.${finalName}.tmp-${randomUUID()}`);
      try {
        const out = fs.createWriteStream(tempPath);
        let outError = null;
        out.once("error", err => { outError = err; });
        for (const partPath of parts) {
          for await (const chunk of fs.createReadStream(partPath)) {
            if (outError) throw outError;
            if (!out.write(chunk)) {
              await new Promise(resolve => out.once("drain", resolve));
            }
          }
        }
        if (outError) throw outError;
        await new Promise((resolve, reject) => {
          out.end(err => (err || outError ? reject(err || outError) : resolve()));
        });
        await fs.promises.rename(tempPath, path.join(uploadsDir, finalName));
      } catch (mergeErr) {
        await fs.promises.unlink(tempPath).catch(() => {});
        throw mergeErr;
      }

      // Penanda selesai disimpan (potongannya dibuang) supaya
      // /upload-complete yang diulang karena respon hilang tetap
      // mengembalikan link yang sama.
      await fs.promises.writeFile(markerPath, JSON.stringify({ filename: finalName, size }));
      const now = new Date();
      await fs.promises.utimes(dir, now, now).catch(() => {});
      for (const partPath of parts) {
        await fs.promises.unlink(partPath).catch(() => {});
      }
      sweepStaleChunks(uploadId);
      cleanupOldUploads();

      return res.status(200).json({
        message: "File Diunggah!",
        fileUrl: `https://${req.get("host")}/uploads/${finalName}`,
        filename: finalName,
        size
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    } finally {
      completing.delete(uploadId);
    }
  });
}

module.exports = { registerChunkUploadRoutes };
