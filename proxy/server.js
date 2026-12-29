import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const PORT = Number(process.env.PORT || 8000);
const API_ORIGIN = process.env.API_ORIGIN || "http://api:3000";
const DATA_DIR = path.resolve(process.env.DATA_DIR || "/data");
const DASHBOARD_DIR = path.resolve(process.env.DASHBOARD_DIR || "/dashboard");
const DEPLOYMENTS_DIR = path.join(DATA_DIR, "deployments");
const ALLOW_HOSTS = (process.env.PROXY_ALLOW_HOSTS || "")
  .split(",")
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".wasm": "application/wasm",
  ".map": "application/json"
};

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Content-Type");
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function extractSubdomain(hostHeader) {
  const host = String(hostHeader || "").split(":")[0].trim().toLowerCase();
  if (!host || host === "localhost" || host === "127.0.0.1" || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return null;
  }
  if (host.endsWith(".localhost")) {
    const sub = host.slice(0, -".localhost".length);
    if (!sub || sub === "dashboard" || sub === "www") return null;
    return sub.split(".")[0];
  }
  return null;
}

function safeJoin(base, relPath) {
  const decoded = decodeURIComponent(relPath.split("?")[0]);
  const normalized = path.posix.normalize("/" + decoded).replace(/^\/+/, "");
  const full = path.resolve(base, normalized);
  if (!full.startsWith(path.resolve(base) + path.sep) && full !== path.resolve(base)) {
    return null;
  }
  return full;
}

async function serveFile(req, res, rootDir, urlPath, { spaFallback = true } = {}) {
  let filePath = safeJoin(rootDir, urlPath);
  if (!filePath) return sendJson(res, 403, { error: "Forbidden" });

  let stat = await fsp.stat(filePath).catch(() => null);
  if (stat?.isDirectory()) {
    filePath = path.join(filePath, "index.html");
    stat = await fsp.stat(filePath).catch(() => null);
  }
  if (!stat && spaFallback && !path.extname(urlPath)) {
    filePath = path.join(rootDir, "index.html");
    stat = await fsp.stat(filePath).catch(() => null);
  }
  if (!stat || !stat.isFile()) {
    return sendJson(res, 404, { error: "Not found", path: urlPath });
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || "application/octet-stream";
  const cacheControl = ext === ".html" ? "no-cache" : "public, max-age=3600";
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      return res.end();
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) {
      res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, {
      "Content-Type": contentType,
      "Content-Length": end - start + 1,
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
      "Accept-Ranges": "bytes",
      "Cache-Control": cacheControl
    });
    if (req.method === "HEAD") return res.end();
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": stat.size,
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl
  });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(filePath).pipe(res);
}

function forwardToApi(req, res) {
  const target = new URL(req.url, API_ORIGIN);
  const client = target.protocol === "https:" ? https : http;
  const headers = { ...req.headers, host: target.host };
  const upstream = client.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      path: target.pathname + target.search,
      method: req.method,
      headers
    },
    upRes => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    }
  );
  upstream.on("error", err => {
    if (!res.headersSent) {
      sendJson(res, 502, { error: "Control API unavailable", detail: err.message });
    } else {
      res.end();
    }
  });
  req.pipe(upstream);
}

function rewriteM3u8(text, baseUrl, proxyOrigin, referer) {
  const wrap = raw => {
    try {
      const abs = new URL(raw, baseUrl).href;
      const params = new URLSearchParams({ url: abs });
      if (referer) params.set("referer", referer);
      return `${proxyOrigin}/proxy?${params.toString()}`;
    } catch {
      return raw;
    }
  };
  return text
    .split(/\r?\n/)
    .map(line => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${wrap(uri)}"`);
      }
      return wrap(trimmed);
    })
    .join("\n");
}

function handleStreamProxy(req, res, parsedUrl) {
  setCors(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const rawTarget = parsedUrl.searchParams.get("url");
  if (!rawTarget) {
    return sendJson(res, 400, { error: "Missing ?url= query parameter" });
  }

  let target;
  try {
    target = new URL(rawTarget);
  } catch {
    return sendJson(res, 400, { error: "Invalid target URL" });
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return sendJson(res, 400, { error: "Only http:// and https:// URLs are allowed" });
  }
  if (ALLOW_HOSTS.length && !ALLOW_HOSTS.includes(target.hostname.toLowerCase())) {
    return sendJson(res, 403, { error: `Host not in PROXY_ALLOW_HOSTS: ${target.hostname}` });
  }

  const referer = parsedUrl.searchParams.get("referer") || req.headers["x-proxy-referer"] || "";
  const origin = parsedUrl.searchParams.get("origin") || (referer ? new URL(referer).origin : "");
  const headers = {
    "User-Agent": req.headers["user-agent"] || "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36",
    "Accept": req.headers.accept || "*/*"
  };
  if (req.headers.range) headers.Range = req.headers.range;
  if (referer) headers.Referer = referer;
  if (origin) headers.Origin = origin;

  const client = target.protocol === "https:" ? https : http;
  const upstream = client.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === "https:" ? 443 : 80),
      path: target.pathname + target.search,
      method: req.method === "HEAD" ? "HEAD" : "GET",
      headers
    },
    upRes => {
      const status = upRes.statusCode || 502;
      if ([301, 302, 303, 307, 308].includes(status) && upRes.headers.location) {
        const nextUrl = new URL(upRes.headers.location, target.href).href;
        const params = new URLSearchParams({ url: nextUrl });
        if (referer) params.set("referer", referer);
        upRes.resume();
        res.writeHead(302, { Location: `/proxy?${params.toString()}` });
        return res.end();
      }

      const contentType = String(upRes.headers["content-type"] || "");
      const isM3u8 = target.pathname.toLowerCase().endsWith(".m3u8") ||
        contentType.toLowerCase().includes("mpegurl");

      if (isM3u8 && req.method !== "HEAD") {
        const chunks = [];
        upRes.on("data", c => chunks.push(c));
        upRes.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const proxyOrigin = `http://${req.headers.host || `localhost:${PORT}`}`;
          const rewritten = rewriteM3u8(text, target.href, proxyOrigin, referer);
          res.writeHead(status, {
            "Content-Type": "application/vnd.apple.mpegurl",
            "Content-Length": Buffer.byteLength(rewritten),
            "Cache-Control": "no-store"
          });
          res.end(rewritten);
        });
        return;
      }

      const outHeaders = {};
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "etag", "last-modified"]) {
        if (upRes.headers[h]) outHeaders[h] = upRes.headers[h];
      }
      res.writeHead(status, outHeaders);
      upRes.pipe(res);
    }
  );

  upstream.setTimeout(30000, () => {
    upstream.destroy(new Error("Upstream request timed out"));
  });
  upstream.on("error", err => {
    if (!res.headersSent) {
      sendJson(res, 502, { error: "Upstream fetch failed", detail: err.message });
    } else {
      res.end();
    }
  });
  upstream.end();
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || `localhost:${PORT}`}`);

    if (parsedUrl.pathname === "/healthz") {
      return sendJson(res, 200, { ok: true, service: "vercel-clone-proxy" });
    }

    if (parsedUrl.pathname === "/proxy") {
      return handleStreamProxy(req, res, parsedUrl);
    }

    const slug = extractSubdomain(req.headers.host);
    if (slug) {
      if (!/^[a-z0-9-]+$/.test(slug)) {
        return sendJson(res, 400, { error: "Invalid project subdomain" });
      }
      const activeDir = path.join(DEPLOYMENTS_DIR, slug, "current");
      const exists = await fsp.stat(activeDir).catch(() => null);
      if (!exists) {
        return sendJson(res, 404, {
          error: `No active deployment for "${slug}"`,
          hint: `Deploy "${slug}" from http://localhost:${PORT}`
        });
      }
      const realDir = await fsp.realpath(activeDir).catch(() => activeDir);
      return serveFile(req, res, realDir, parsedUrl.pathname, { spaFallback: true });
    }

    if (parsedUrl.pathname.startsWith("/api/")) {
      return forwardToApi(req, res);
    }

    return serveFile(req, res, DASHBOARD_DIR, parsedUrl.pathname, { spaFallback: true });
  } catch (err) {
    console.error("[proxy] error:", err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Internal proxy error", detail: err.message });
    } else {
      res.end();
    }
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[proxy] Listening on http://0.0.0.0:${PORT} (API -> ${API_ORIGIN})`);
});
