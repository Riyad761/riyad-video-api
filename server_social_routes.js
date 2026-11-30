/**
 * Paste this block into your riyad-video-api server.js,
 * ABOVE the line:  app.listen(PORT, ...)
 *
 * Needs (already in your server.js): express `app`, `fs`, `path`, `execFile`,
 * `hasCookies`, `COOKIES_PATH`.
 * Add at top of server.js:  const os = require("os");  const { randomUUID } = require("crypto");
 */

const SOCIAL_DIR = path.join(os.tmpdir(), "riyad-social");
fs.mkdirSync(SOCIAL_DIR, { recursive: true });

const SOCIAL_HOST_RE = /(^|\.)(tiktok\.com|facebook\.com|fb\.watch|instagram\.com|youtube\.com|youtu\.be)$/i;
const MAX_FILE_MB = 25; // Messenger upload limit is around 25 MB

// Clean up files older than 15 minutes (ones never downloaded).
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
    "-f", "best[ext=mp4][filesize<" + MAX_FILE_MB + "M]/best[filesize<" + MAX_FILE_MB + "M]/best",
    "--max-filesize", MAX_FILE_MB + "M",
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
