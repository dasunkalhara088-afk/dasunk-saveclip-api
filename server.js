const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const https = require("https");
const http = require("http");
const { spawn } = require("child_process");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Serve index.html automatically if placed in the same repo root
const indexPath = path.join(__dirname, "index.html");
if (fs.existsSync(indexPath)) {
  app.get("/", (req, res) => {
    res.sendFile(indexPath);
  });
}

const UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";

const BIN_PATH = "/tmp/yt-dlp";
const YTDLP_RELEASE_URL =
  "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp";

let binaryDownloadPromise = null;

function isValidUrl(input) {
  try {
    const parsed = new URL(input);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isTikTokUrl(input) {
  try {
    const host = new URL(input).hostname.toLowerCase();
    return host.includes("tiktok.com");
  } catch {
    return false;
  }
}

function fetchJson(targetUrl, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const client = targetUrl.startsWith("https:") ? https : http;
    const req = client.get(
      targetUrl,
      {
        headers: {
          "User-Agent": UA,
          Accept: "application/json, text/plain, */*"
        }
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          return fetchJson(nextUrl, timeoutMs).then(resolve).catch(reject);
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        let body = "";
        res.on("data", (c) => (body += c.toString()));
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(new Error("Invalid JSON response"));
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("Request timeout")));
    req.on("error", reject);
  });
}

async function getTikTokViaApi(url) {
  const apiUrl = `https://www.tikwm.com/api/?url=${encodeURIComponent(url)}&hd=1`;
  const json = await fetchJson(apiUrl, 15000);
  if (!json || json.code !== 0 || !json.data) {
    throw new Error(json?.msg || "TikTok API unavailable");
  }
  const d = json.data;
  const playUrl = d.hdplay || d.play || "";
  if (!playUrl) {
    throw new Error("No downloadable video URL found");
  }
  return {
    title: d.title || "TikTok Video",
    thumbnail: d.cover || d.origin_cover || "",
    duration: d.duration || 0,
    videoUrl: playUrl,
    audioUrl: d.music || playUrl
  };
}

function pipeRemoteFile(remoteUrl, res, req, contentType, filename, redirects = 0) {
  if (redirects > 7) {
    if (!res.headersSent) res.status(502).send("Too many redirects");
    return;
  }

  const client = remoteUrl.startsWith("https:") ? https : http;
  const upstream = client.get(
    remoteUrl,
    {
      headers: {
        "User-Agent": UA,
        Referer: "https://www.tiktok.com/"
      }
    },
    (upRes) => {
      if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location) {
        const nextUrl = new URL(upRes.headers.location, remoteUrl).toString();
        return pipeRemoteFile(nextUrl, res, req, contentType, filename, redirects + 1);
      }

      if (upRes.statusCode !== 200) {
        if (!res.headersSent) {
          res.status(502).send(`Upstream HTTP ${upRes.statusCode}`);
        }
        return;
      }

      if (!res.headersSent) {
        res.setHeader("Content-Type", contentType);
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        if (upRes.headers["content-length"]) {
          res.setHeader("Content-Length", upRes.headers["content-length"]);
        }
      }

      upRes.pipe(res);

      req.on("close", () => {
        try {
          upstream.destroy();
        } catch {}
      });
    }
  );

  upstream.setTimeout(30000, () => {
    upstream.destroy(new Error("Stream timeout"));
  });

  upstream.on("error", () => {
    if (!res.headersSent) {
      res.status(500).send("Failed to download media stream");
    } else if (!res.writableEnded) {
      res.end();
    }
  });
}

function downloadFile(targetUrl, destPath, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 7) {
      return reject(new Error("Too many redirects while fetching yt-dlp"));
    }

    const tempFile = `${destPath}.tmp.${process.pid}`;
    const writer = fs.createWriteStream(tempFile);

    const cleanupTemp = () => {
      try {
        writer.destroy();
      } catch {}
      fs.unlink(tempFile, () => {});
    };

    const req = https.get(
      targetUrl,
      {
        headers: {
          "User-Agent": UA,
          Accept: "*/*"
        }
      },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          cleanupTemp();
          const nextLocation = new URL(res.headers.location, targetUrl).toString();
          return downloadFile(nextLocation, destPath, redirects + 1)
            .then(resolve)
            .catch(reject);
        }

        if (res.statusCode !== 200) {
          cleanupTemp();
          return reject(
            new Error(`Failed to download yt-dlp binary (HTTP ${res.statusCode})`)
          );
        }

        res.pipe(writer);

        writer.on("finish", () => {
          writer.close((closeErr) => {
            if (closeErr) {
              cleanupTemp();
              return reject(closeErr);
            }

            try {
              const stat = fs.statSync(tempFile);
              if (stat.size < 2000000) {
                cleanupTemp();
                return reject(new Error("Downloaded yt-dlp binary is incomplete"));
              }
              fs.renameSync(tempFile, destPath);
              fs.chmodSync(destPath, 0o755);
              resolve(destPath);
            } catch (err) {
              cleanupTemp();
              reject(err);
            }
          });
        });

        writer.on("error", (err) => {
          cleanupTemp();
          reject(err);
        });
      }
    );

    req.setTimeout(35000, () => {
      req.destroy(new Error("Timed out downloading yt-dlp binary"));
    });

    req.on("error", (err) => {
      cleanupTemp();
      reject(err);
    });
  });
}

async function ensureYtDlpBinary() {
  if (fs.existsSync(BIN_PATH)) {
    try {
      const stats = fs.statSync(BIN_PATH);
      if (stats.size > 2000000) {
        return BIN_PATH;
      }
      fs.unlinkSync(BIN_PATH);
    } catch {}
  }

  if (!binaryDownloadPromise) {
    binaryDownloadPromise = (async () => {
      console.log("[SaveClip] Downloading latest yt-dlp binary...");
      await downloadFile(YTDLP_RELEASE_URL, BIN_PATH);
      console.log("[SaveClip] yt-dlp binary ready.");
      return BIN_PATH;
    })().finally(() => {
      binaryDownloadPromise = null;
    });
  }

  return binaryDownloadPromise;
}

function getVideoInfo(url, timeoutMs = 45000) {
  return new Promise(async (resolve, reject) => {
    let bin;
    try {
      bin = await ensureYtDlpBinary();
    } catch (err) {
      return reject(err);
    }

    const args = [
      url,
      "--dump-single-json",
      "--no-warnings",
      "--no-check-certificates",
      "--no-playlist",
      "--user-agent",
      UA
    ];

    const child = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("Timed out while fetching video details"));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);

      if (code === 0) {
        try {
          const parsed = JSON.parse(stdout);
          resolve(parsed);
        } catch {
          reject(new Error("Failed to parse media metadata"));
        }
      } else {
        const lines = stderr
          .trim()
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        const detail = lines.slice(-2).join(" | ") || `Extractor exited with code ${code}`;
        reject(new Error(detail));
      }
    });
  });
}

function selectFormat(quality) {
  switch (String(quality || "best").toLowerCase()) {
    case "1080":
      return "best[height<=1080][ext=mp4]/best[height<=1080]/best[ext=mp4]/best";
    case "720":
      return "best[height<=720][ext=mp4]/best[height<=720]/best[ext=mp4]/best";
    case "480":
      return "best[height<=480][ext=mp4]/best[height<=480]/best[ext=mp4]/best";
    default:
      return "best[ext=mp4]/best";
  }
}

function buildSafeFilename(rawName, fallbackBase, ext) {
  const cleaned = path
    .basename(String(rawName || fallbackBase))
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");

  const base = (cleaned || fallbackBase).slice(0, 48);
  const lowerBase = base.toLowerCase();
  if (lowerBase.endsWith(ext)) return base;
  if (lowerBase.endsWith(".mp4") || lowerBase.endsWith(".mp3")) {
    return `${base.slice(0, -4)}${ext}`;
  }
  return `${base}${ext}`;
}

app.get("/status", (req, res) => {
  res.json({
    status: "online",
    service: "SaveClip API",
    version: "5.2.0",
    endpoints: ["/info", "/download", "/mp3"]
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, version: "5.2.0" });
});

app.get("/info", async (req, res) => {
  const { url } = req.query;
  if (!url || !isValidUrl(url)) {
    return res.status(400).json({ error: "Please provide a valid http/https video URL" });
  }

  if (isTikTokUrl(url)) {
    try {
      const tt = await getTikTokViaApi(url);
      return res.json({
        title: tt.title,
        thumbnail: tt.thumbnail,
        duration: tt.duration,
        has_mp3: true,
        qualities: [
          { id: "best", label: "HD No Watermark (MP4)" },
          { id: "720", label: "720p HD (MP4)" },
          { id: "480", label: "480p SD (MP4)" }
        ]
      });
    } catch {
      // Fallback to yt-dlp below
    }
  }

  try {
    const info = await getVideoInfo(url);

    let thumbnail = info.thumbnail || "";
    if (!thumbnail && Array.isArray(info.thumbnails) && info.thumbnails.length > 0) {
      thumbnail = info.thumbnails[info.thumbnails.length - 1].url || "";
    }

    res.json({
      title: info.title || info.fulltitle || "SaveClip Video",
      thumbnail,
      duration: info.duration || 0,
      has_mp3: true,
      qualities: [
        { id: "best", label: "Best Quality (MP4)" },
        { id: "1080", label: "1080p Full HD (MP4)" },
        { id: "720", label: "720p HD (MP4)" },
        { id: "480", label: "480p SD (MP4)" }
      ]
    });
  } catch (err) {
    res.status(500).json({
      error: err.message || "Failed to fetch video info"
    });
  }
});

app.get("/download", async (req, res) => {
  const { url, quality = "best", name = "video.mp4" } = req.query;
  if (!url || !isValidUrl(url)) {
    return res.status(400).send("Invalid or missing url parameter");
  }

  const filename = buildSafeFilename(name, "saveclip_tiktok", ".mp4");

  if (isTikTokUrl(url)) {
    try {
      const tt = await getTikTokViaApi(url);
      return pipeRemoteFile(tt.videoUrl, res, req, "video/mp4", filename);
    } catch {
      // Fallback to yt-dlp below
    }
  }

  try {
    const bin = await ensureYtDlpBinary();

    const child = spawn(bin, [
      url,
      "-f",
      selectFormat(quality),
      "-o",
      "-",
      "--no-warnings",
      "--no-check-certificates",
      "--no-playlist",
      "--user-agent",
      UA
    ]);

    let headersSent = false;

    const sendAttachmentHeaders = () => {
      if (!headersSent && !res.headersSent) {
        headersSent = true;
        res.setHeader("Content-Type", "video/mp4");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      }
    };

    child.stdout.once("data", (firstChunk) => {
      sendAttachmentHeaders();
      res.write(firstChunk);
      child.stdout.pipe(res);
    });

    child.stderr.on("data", (d) => {
      console.error("[SaveClip /download]", d.toString().trim());
    });

    req.on("close", () => {
      try {
        child.kill("SIGKILL");
      } catch {}
    });

    child.on("error", (err) => {
      if (!headersSent && !res.headersSent) {
        res.status(500).send(`Download failed: ${err.message}`);
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    child.on("close", (code) => {
      if (code !== 0) {
        if (!headersSent && !res.headersSent) {
          res.status(500).send("Failed to stream video");
        } else if (!res.writableEnded) {
          res.end();
        }
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).send(`Download error: ${err.message}`);
    }
  }
});

app.get("/mp3", async (req, res) => {
  const { url, name = "audio.mp3" } = req.query;
  if (!url || !isValidUrl(url)) {
    return res.status(400).send("Invalid or missing url parameter");
  }

  const filename = buildSafeFilename(name, "saveclip_audio", ".mp3");

  if (isTikTokUrl(url)) {
    try {
      const tt = await getTikTokViaApi(url);
      return pipeRemoteFile(tt.audioUrl, res, req, "audio/mpeg", filename);
    } catch {
      // Fallback to yt-dlp below
    }
  }

  try {
    const bin = await ensureYtDlpBinary();

    const child = spawn(bin, [
      url,
      "-f",
      "bestaudio/best",
      "-o",
      "-",
      "--no-warnings",
      "--no-check-certificates",
      "--no-playlist",
      "--user-agent",
      UA
    ]);

    let headersSent = false;

    const sendAudioHeaders = () => {
      if (!headersSent && !res.headersSent) {
        headersSent = true;
        res.setHeader("Content-Type", "audio/mpeg");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      }
    };

    child.stdout.once("data", (firstChunk) => {
      sendAudioHeaders();
      res.write(firstChunk);
      child.stdout.pipe(res);
    });

    child.stderr.on("data", (d) => {
      console.error("[SaveClip /mp3]", d.toString().trim());
    });

    req.on("close", () => {
      try {
        child.kill("SIGKILL");
      } catch {}
    });

    child.on("error", (err) => {
      if (!headersSent && !res.headersSent) {
        res.status(500).send(`MP3 failed: ${err.message}`);
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    child.on("close", (code) => {
      if (code !== 0) {
        if (!headersSent && !res.headersSent) {
          res.status(500).send("Failed to stream audio");
        } else if (!res.writableEnded) {
          res.end();
        }
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).send(`MP3 error: ${err.message}`);
    }
  }
});

app.listen(PORT, () => {
  console.log(`[SaveClip] API v5.2.0 running on port ${PORT}`);
});
