/**
 * RIYAD VIDEO API - YouTube / TikTok / Facebook / Instagram download
 * GET /api/video/search?songName=
 * GET /api/video/lyrics?songName=
 * GET /api/video/download?link=<videoID or URL>&format=mp4|mp3
 * GET /api/video/formats?link=<videoID or URL>   (debug: lists available formats)
 * GET /api/social/fetch?link=<TikTok|Facebook|Instagram|YouTube URL>
 * GET /api/social/file/:name                     (streams the file, then deletes it)
 */
"use strict";

const os = require("os");
const { randomUUID } = require("crypto");
const express = require("express");
const yts = require("yt-search");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const SEARCH_CACHE_TTL = 5 * 60 * 1000;
// Resolved stream links stay valid for hours, so a longer cache makes
// repeat requests for the same video instant.
const DOWNLOAD_CACHE_TTL = 20 * 60 * 1000;
const searchCache = new Map();
const searchInflight = new Map();
const downloadCache = new Map();
const downloadInflight = new Map();

function cacheGet(cache, key, ttl) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > ttl) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(cache, key, value) {
  cache.set(key, { value, createdAt: Date.now() });
  if (cache.size > 100) cache.delete(cache.keys().next().value);
  return value;
}

function youtubeThumbnail(videoId) {
  return `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
}

// Optional YouTube cookies (env var YOUTUBE_COOKIES, Netscape cookies.txt).
const COOKIES_PATH = path.join(__dirname, "cookies.txt");
let hasCookies = false;
if (process.env.YOUTUBE_COOKIES && process.env.YOUTUBE_COOKIES.trim()) {
  try {
    fs.writeFileSync(COOKIES_PATH, process.env.YOUTUBE_COOKIES.trim() + "\n");
    hasCookies = true;
    console.log("✅ YouTube cookies loaded from YOUTUBE_COOKIES env var.");
  } catch (e) {
    console.error("⚠️ Failed to write cookies file:", e.message);
  }
} else {
  console.warn("⚠️ No YOUTUBE_COOKIES env var set — requests may be blocked on cloud IPs.");
}

// ── search ──────────────────────────────────
function mapVideos(list) {
  return list.slice(0, 10).map((v) => ({
    id: v.videoId,
    title: v.title,
    duration: v.timestamp,
    thumbnail: youtubeThumbnail(v.videoId),
    url: v.url
  }));
}

app.get("/api/video/search", async (req, res) => {
  const songName = String(req.query.songName || "").trim();
  if (!songName) {
    return res.status(400).json({ error: "songName query param is required" });
  }

  try {
    const key = songName.toLowerCase();
    const cached = cacheGet(searchCache, key, SEARCH_CACHE_TTL);
    if (cached) return res.json(cached);

    let request = searchInflight.get(key);
    if (!request) {
      request = yts(songName)
        .then((result) => cacheSet(searchCache, key, mapVideos(result.videos || [])))
        .finally(() => searchInflight.delete(key));
      searchInflight.set(key, request);
    }

    const videos = await request;
    if (videos.length === 0) return res.status(404).json([]);
    return res.json(videos);
  } catch (err) {
    console.error("[search] error:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/video/lyrics", async (req, res) => {
  const songName = String(req.query.songName || "").trim();
  if (!songName) {
    return res.status(400).json({ error: "songName query param is required" });
  }

  try {
    const key = `${songName.toLowerCase()}::lyrics`;
    const cached = cacheGet(searchCache, key, SEARCH_CACHE_TTL);
    if (cached) return res.json(cached);

    let request = searchInflight.get(key);
    if (!request) {
      request = yts(`${songName} lyrics`)
        .then((result) => {
          const all = result.videos || [];
          const lyricsOnly = all.filter((v) => /lyrics?/i.test(v.title));
          return cacheSet(searchCache, key, mapVideos(lyricsOnly.length ? lyricsOnly : all));
        })
        .finally(() => searchInflight.delete(key));
      searchInflight.set(key, request);
    }

    const videos = await request;
    if (videos.length === 0) return res.status(404).json([]);
    return res.json(videos);
  } catch (err) {
    console.error("[lyrics] error:", err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ── download via yt-dlp ─────────────────────
// clientArgs: extra yt-dlp args that choose the YouTube player client.
// useCookies: pass the cookies file or not.
function runYtDlp(url, formatArg, clientArgs, useCookies) {
  return new Promise((resolve, reject) => {
    const args = [
      "-f", formatArg,
      "-g", "--no-playlist",
      "--print", "%(title)s",
      "--no-warnings",
      "--js-runtimes", "deno",
      // PO-token provider (bgutil, local server on 4416): helps flagged
      // datacenter IPs pass YouTube bot checks. Harmless if not running.
      "--extractor-args", "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416",
      ...(clientArgs || [])
    ];
    if (useCookies && hasCookies) args.push("--cookies", COOKIES_PATH);
    args.push(url);

    execFile(
      "yt-dlp",
      args,
      { timeout: 25000, maxBuffer: 1024 * 1024 * 5 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
        resolve(stdout);
      }
    );
  });
}

// Try several player clients one by one. Forcing a single client (web)
// can leave no usable formats, so start with yt-dlp's own defaults.
const CLIENT_ATTEMPTS = [
  [],
  ["--extractor-args", "youtube:player_client=android"],
  ["--extractor-args", "youtube:player_client=ios"],
  ["--extractor-args", "youtube:player_client=web_safari"],
  ["--extractor-args", "youtube:player_client=mweb"],
  ["--extractor-args", "youtube:player_client=tv"]
];

// Errors that mean "the cookies are the problem" -> other clients with the
// same cookies will not help, so move on to the no-cookies mode.
const COOKIE_PROBLEM_RE = /Sign in to confirm|page needs to be reloaded/i;

async function resolveDownload(url, formatArg) {
  // Race player clients in parallel: sequential attempts took up to
  // 6 x 30s when YouTube blocks this IP ("Failed to extract any player
  // response"). First success wins; fail fast if all fail.
  const modes = hasCookies ? [true, false] : [false];
  const attempts = [];
  for (const useCookies of modes) {
    for (const clientArgs of CLIENT_ATTEMPTS) {
      attempts.push(runYtDlp(url, formatArg, clientArgs, useCookies));
    }
  }
  try {
    return await Promise.any(attempts);
  } catch (err) {
    const msgs = (err.errors || [err]).map((e) => String(e.message).slice(0, 160));
    throw new Error(msgs[0] + " | attempts: " + msgs.length);
  }
}

function toUrl(link) {
  return /^https?:\/\//i.test(link)
    ? link
    : `https://www.youtube.com/watch?v=${link}`;
}

app.get("/api/video/download", async (req, res) => {
  const link = String(req.query.link || "").trim();
  const format = (req.query.format || "mp4").toLowerCase();

  if (!link) {
    return res.status(400).json({ error: "link query param is required" });
  }

  const url = toUrl(link);

  // One playable stream only (the bot downloads a single URL).
  // Only plain https files (no HLS/DASH manifests): "ext=mp4" alone also
  // matches HLS playlists, which are not real video files.
  // Format 18 = 360p mp4 with audio in ONE file -> small + fast, no ffmpeg.
  // mp3: prefer ~96kbps audio (smaller file = faster download/send);
  // fall back to bestaudio only if no <=110kbps stream exists.
  const formatArg = format === "mp3"
    ? "bestaudio[ext=m4a][protocol=https][abr<=110]/bestaudio[protocol=https][abr<=110]/bestaudio[ext=m4a][protocol=https]/bestaudio[protocol=https]/bestaudio"
    : "18/best[ext=mp4][protocol=https][height<=480]/best[ext=mp4][protocol=https]/best[protocol=https]";
  const cacheKey = `${url}::${format}`;

  try {
    const cached = cacheGet(downloadCache, cacheKey, DOWNLOAD_CACHE_TTL);
    if (cached) return res.json(cached);

    let request = downloadInflight.get(cacheKey);
    if (!request) {
      request = resolveDownload(url, formatArg)
        .then((stdout) => {
          const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
          const title = lines[0] || "YouTube Video";
          const links = lines.slice(1);
          if (links.length === 0) throw new Error("No downloadable stream found");
          if (/\.m3u8|manifest\.googlevideo\.com/i.test(links[0])) {
            throw new Error("Only streaming (HLS) formats available for this video");
          }
          return cacheSet(downloadCache, cacheKey, { downloadLink: links[0], title });
        })
        .finally(() => downloadInflight.delete(cacheKey));
      downloadInflight.set(cacheKey, request);
    }

    return res.json(await request);
  } catch (err) {
    console.error("[download] yt-dlp error:", err.message);
    return res.status(500).json({ error: "yt-dlp failed", detail: err.message });
  }
});

// Debug: shows which formats YouTube offers for a video.
// Add &nocookies=1 to test without the cookies file.

// ── file streaming (bot downloads the FILE from here) ──
// googlevideo links are bound to this server's IP, so returning the raw
// link to the bot fails with 403. Here extraction + googlevideo fetch
// happen on this host; the finished file is cached 1h and served with
// Range support, so the bot's probe + real download share one extraction.
const FILE_CACHE_DIR = path.join(__dirname, "file-cache");
const fileInflight = new Map();
app.get("/api/video/file", async (req, res) => {
  const link = String(req.query.link || "").trim();
  const format = (req.query.format || "mp4").toLowerCase() === "mp3" ? "mp3" : "mp4";
  if (!link) return res.status(400).json({ error: "link query param is required" });
  const id = (link.match(/[\w-]{11}/) || ["video"])[0];
  const filePath = path.join(FILE_CACHE_DIR, `${id}.${format}`);
  try {
    await fs.promises.mkdir(FILE_CACHE_DIR, { recursive: true });
    let stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat || stat.size === 0 || Date.now() - stat.mtimeMs > 60 * 60 * 1000) {
      if (!fileInflight.has(filePath)) {
        fileInflight.set(filePath, (async () => {
          const formatArg = format === "mp3"
            ? "bestaudio[ext=m4a][protocol=https][abr<=110]/bestaudio[protocol=https][abr<=110]/bestaudio[ext=m4a][protocol=https]/bestaudio[protocol=https]/bestaudio"
            : "18/best[ext=mp4][protocol=https][height<=480]/best[ext=mp4][protocol=https]/best[protocol=https]";
          const stdout = await resolveDownload(toUrl(link), formatArg);
          const lines = String(stdout).trim().split(/\r?\n/).filter(Boolean);
          const streamUrl = lines.find((l) => /^https?:\/\//.test(l));
          const title = lines.find((l) => !/^https?:\/\//.test(l)) || "";
          if (!streamUrl) throw new Error("yt-dlp returned no stream URL");
          const response = await fetch(streamUrl, { signal: AbortSignal.timeout(120000) });
          if (!response.ok || !response.body) throw new Error("stream fetch HTTP " + response.status);
          const tmp = filePath + ".tmp";
          const { Readable } = require("stream");
          await new Promise((resolve, reject) => {
            const out = fs.createWriteStream(tmp);
            Readable.fromWeb(response.body).pipe(out);
            out.once("finish", resolve);
            out.once("error", reject);
          });
          await fs.promises.rename(tmp, filePath);
          await fs.promises.writeFile(filePath + ".title", title).catch(() => {});
        })().finally(() => fileInflight.delete(filePath)));
      }
      await fileInflight.get(filePath);
      stat = await fs.promises.stat(filePath);
    }
    const title = await fs.promises.readFile(filePath + ".title", "utf8").catch(() => "");
    if (title) res.setHeader("X-Video-Title", encodeURIComponent(title.trim()));
    res.setHeader("Content-Type", format === "mp3" ? "audio/mpeg" : "video/mp4");
    return res.sendFile(filePath);
  } catch (err) {
    console.error("[file] error:", err.message);
    if (!res.headersSent) return res.status(502).json({ error: "download failed", detail: String(err.message).slice(0, 300) });
  }
});

app.get("/api/video/formats", (req, res) => {
  const link = String(req.query.link || "").trim();
  if (!link) return res.status(400).json({ error: "link query param is required" });

  const args = ["-F", "--no-playlist", "--no-warnings", "--js-runtimes", "deno"];
  if (hasCookies && req.query.nocookies !== "1") args.push("--cookies", COOKIES_PATH);
  args.push(toUrl(link));

  execFile("yt-dlp", args, { timeout: 25000, maxBuffer: 1024 * 1024 * 5 }, (err, stdout, stderr) => {
    const out = String(stdout || "");
    res.type("text/plain").send(
      err ? `ERROR:\n${String(stderr || err.message).slice(0, 1500)}` : out.slice(-3500)
    );
  });
});

// ── social media (TikTok / Facebook / Instagram / YouTube) ──────
const SOCIAL_DIR = path.join(os.tmpdir(), "riyad-social");
fs.mkdirSync(SOCIAL_DIR, { recursive: true });

const SOCIAL_HOST_RE = /(^|\.)(tiktok\.com|facebook\.com|fb\.watch|fb\.com|instagram\.com|youtube\.com|youtu\.be)$/i;
const MAX_FILE_MB = 25; // Messenger upload limit is around 25 MB

// Remove files that were never downloaded (older than 15 minutes).
setInterval(() => {
  const now = Date.now();
  for (const f of fs.readdirSync(SOCIAL_DIR)) {
    const p = path.join(SOCIAL_DIR, f);
    try {
      if (now - fs.statSync(p).mtimeMs > 15 * 60 * 1000) fs.unlinkSync(p);
    } catch (_) {}
  }
}, 5 * 60 * 1000).unref();

// 1) download a social video to the server and return its file name
app.get("/api/social/fetch", (req, res) => {
  const link = String(req.query.link || "").trim();
  let host;
  try {
    host = new URL(link).hostname;
  } catch (_) {
    return res.status(400).json({ error: "bad link" });
  }
  if (!SOCIAL_HOST_RE.test(host)) {
    return res.status(400).json({ error: "unsupported site" });
  }

  const id = randomUUID();
  const outTemplate = path.join(SOCIAL_DIR, `${id}.%(ext)s`);
  const args = [
    "-o", outTemplate,
    "-f", `best[ext=mp4][filesize<${MAX_FILE_MB}M]/best[filesize<${MAX_FILE_MB}M]/best`,
    "--max-filesize", `${MAX_FILE_MB}M`,
    "--no-playlist", "--no-warnings", "--no-simulate",
    "--print", "after_move:filepath",
    "--js-runtimes", "deno"
  ];
  if (hasCookies) args.push("--cookies", COOKIES_PATH);
  args.push(link);

  execFile("yt-dlp", args, { timeout: 180000, maxBuffer: 5 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) {
      return res.status(500).json({ error: "yt-dlp failed", detail: String(stderr || err.message).slice(0, 300) });
    }
    const filePath = String(stdout).trim().split("\n").pop();
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(500).json({ error: "no file produced" });
    }
    res.json({ file: path.basename(filePath), size: fs.statSync(filePath).size });
  });
});

// 2) stream the file to the bot, then delete it
app.get("/api/social/file/:name", (req, res) => {
  const name = path.basename(req.params.name);
  const p = path.join(SOCIAL_DIR, name);
  if (!fs.existsSync(p)) return res.status(404).json({ error: "not found" });
  res.download(p, name, () => {
    try { fs.unlinkSync(p); } catch (_) {}
  });
});

let ytDlpVersion = "unknown";
execFile("yt-dlp", ["--version"], { timeout: 10000 }, (err, stdout) => {
  if (!err) ytDlpVersion = String(stdout).trim();
  console.log("yt-dlp version:", ytDlpVersion);
});

app.get("/", (req, res) => {
  res.json({
    status: "ok",
    ytDlpVersion,
    cookiesLoaded: hasCookies,
    endpoints: [
      "/api/video/search?songName=",
      "/api/video/lyrics?songName=",
      "/api/video/download?link=&format=",
      "/api/video/formats?link=",
      "/api/social/fetch?link=",
      "/api/social/file/:name"
    ]
  });
});

app.listen(PORT, () => {
  console.log(`✅ Riyad Video API listening on port ${PORT}`);
});
