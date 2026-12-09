import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.join(__dirname, "frontend");
const ethersDistPath = path.join(__dirname, "node_modules", "ethers", "dist", "ethers.umd.min.js");
const localIpfsDir = path.join(__dirname, ".local-ipfs");
const port = Number(process.env.PORT || 5173);
const host = process.env.HOST || "127.0.0.1";

fs.mkdirSync(localIpfsDir, { recursive: true });

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function toBase58(buffer) {
  let num = BigInt("0x" + buffer.toString("hex"));
  let out = "";
  while (num > 0n) {
    out = BASE58_ALPHABET[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const byte of buffer) {
    if (byte === 0) out = "1" + out;
    else break;
  }
  return out;
}

function computeMockCid(buffer) {
  const digest = crypto.createHash("sha256").update(buffer).digest();
  // Standard CIDv0 multihash prefix: 0x12 (sha2-256), 0x20 (32 bytes) -> always starts with "Qm"
  const multihash = Buffer.concat([Buffer.from([0x12, 0x20]), digest]);
  return toBase58(multihash);
}

const ALLOWED_UPLOAD_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let exceeded = false;
    req.on("data", (chunk) => {
      if (exceeded) return;
      total += chunk.length;
      if (total > maxBytes) {
        exceeded = true;
        req.resume();
        reject(new HttpError(413, "Payload exceeds 10MB limit"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!exceeded) resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${host}:${port}`);
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === "/health") {
      return sendJson(res, 200, { ok: true });
    }

    // Local dev IPFS pinning fallback (used only when user selects Local Dev IPFS mode without a Pinata JWT)
    if (req.method === "POST" && pathname === "/api/local-ipfs/pin-json") {
      const raw = await readBody(req);
      let parsed;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new HttpError(400, "Invalid JSON payload");
      }
      const normalized = Buffer.from(JSON.stringify(parsed, null, 2), "utf8");
      const cid = computeMockCid(normalized);
      fs.writeFileSync(path.join(localIpfsDir, cid), normalized);
      fs.writeFileSync(
        path.join(localIpfsDir, `${cid}.meta.json`),
        JSON.stringify({ contentType: "application/json; charset=utf-8" })
      );
      return sendJson(res, 200, { IpfsHash: cid, PinSize: normalized.length });
    }

    if (req.method === "POST" && pathname === "/api/local-ipfs/pin-file") {
      const raw = await readBody(req);
      const rawType = String(req.headers["x-file-type"] || "").split(";")[0].trim().toLowerCase();
      if (!ALLOWED_UPLOAD_TYPES.has(rawType)) {
        throw new HttpError(415, "Only PNG, JPEG, WebP, GIF, and AVIF images are allowed");
      }
      if (!raw.length) throw new HttpError(400, "Empty file upload");
      const cid = computeMockCid(raw);
      fs.writeFileSync(path.join(localIpfsDir, cid), raw);
      fs.writeFileSync(
        path.join(localIpfsDir, `${cid}.meta.json`),
        JSON.stringify({ contentType: rawType })
      );
      return sendJson(res, 200, { IpfsHash: cid, PinSize: raw.length });
    }

    if (req.method === "GET" && pathname.startsWith("/local-ipfs/")) {
      const cid = pathname.slice("/local-ipfs/".length).replace(/[^a-zA-Z0-9]/g, "");
      const filePath = path.join(localIpfsDir, cid);
      if (!cid || !fs.existsSync(filePath)) {
        return sendJson(res, 404, { error: "Local IPFS object not found" });
      }
      let contentType = "application/octet-stream";
      const metaPath = path.join(localIpfsDir, `${cid}.meta.json`);
      if (fs.existsSync(metaPath)) {
        try {
          const stored = JSON.parse(fs.readFileSync(metaPath, "utf8")).contentType;
          if (stored === "application/json; charset=utf-8" || ALLOWED_UPLOAD_TYPES.has(stored)) {
            contentType = stored;
          }
        } catch {}
      }
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      return fs.createReadStream(filePath).pipe(res);
    }

    if (req.method === "GET" && pathname === "/vendor/ethers.umd.min.js") {
      if (!fs.existsSync(ethersDistPath)) {
        res.writeHead(404);
        return res.end("ethers bundle missing; run pnpm install");
      }
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=86400",
      });
      return fs.createReadStream(ethersDistPath).pipe(res);
    }

    // Serve static files from frontend/
    const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = path.resolve(frontendDir, relPath);
    if (!resolved.startsWith(frontendDir + path.sep) && resolved !== frontendDir) {
      res.writeHead(403);
      return res.end("Forbidden");
    }
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.writeHead(404);
      return res.end("Not found");
    }

    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    fs.createReadStream(resolved).pipe(res);
  } catch (err) {
    const code = err instanceof HttpError ? err.status : 500;
    sendJson(res, code, { error: err?.message || "Internal server error" });
  }
});

server.listen(port, host, () => {
  console.log(`Campus Equipment Escrow frontend running at http://${host}:${port}`);
});
