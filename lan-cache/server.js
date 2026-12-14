#!/usr/bin/env node
/**
 * Nebula LAN Cache — a zero-dependency, pendrive-backed streaming cache proxy.
 *
 * WHY: LG webOS apps cannot read or write a pendrive plugged into the TV
 * (official LG position: "For security reasons, apps cannot access USB"), and
 * the Jio ONT router's USB port is storage-only (SMB share, closed firmware —
 * it cannot run software). The workaround that actually works: run this tiny
 * proxy on any always-on machine in your home network (Raspberry Pi, mini PC,
 * old laptop, Android phone via Termux) and point its cache directory at a
 * pendrive — either one attached to that machine, or the Jio ONT's USB share
 * mounted over SMB. The TV then fetches video bytes over your LAN (typically
 * 50–110 MB/s) instead of re-downloading every byte from Telegram on each
 * play. Seek, rewind, rewatch and multi-device viewing become instant, and
 * already-cached films keep playing even if the internet drops.
 *
 * HOW: it sits in front of the Nebula stream API and mirrors its exact
 * HTTP semantics (RFC 7233 Range → 206/416, chunk-capped upstream fetches,
 * CORS). Cache blocks live on REAL file coordinates, decoded from the stream
 * token payload (`base64url(json).hmac`, readable without the secret), so the
 * same movie hit the same cache even when Nebula re-mints tokens (they carry a
 * fresh `exp` on every play). Spliced MKV seek streams (`?hdrEnd=&fromByte=`)
 * are translated from virtual coordinates back to real file offsets and share
 * the same block store, so a seek lands on bytes that are usually cached
 * already.
 *
 * USAGE:
 *   ORIGIN=https://your-nebula.vercel.app CACHE_DIR=/media/usb CACHE_MAX_GB=100 node server.js
 *   node server.js --origin http://192.168.1.5:3000 --cache-dir /mnt/ont-usb --max-gb 200
 * Then open the TV app → Settings → LAN Cache URL → http://<this-machine-ip>:8080
 *
 * Endpoints:
 *   GET/HEAD /api/stream/{token}(?hdrEnd&fromByte|probe)   caching stream proxy
 *   GET      /healthz                                       JSON status for apps
 *   GET      /                                              human stats page
 */
"use strict";

const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { URL } = require("node:url");

/* ----------------------------- configuration ----------------------------- */

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && i + 1 < process.argv.length ? process.argv[i + 1] : undefined;
}

const CONFIG = {
  port: Number(arg("port") ?? process.env.PORT ?? 8080),
  origin: String(arg("origin") ?? process.env.ORIGIN ?? "").replace(/\/+$/, ""),
  cacheDir: String(arg("cache-dir") ?? process.env.CACHE_DIR ?? path.join(__dirname, "cache")),
  maxBytes: Math.max(1, Number(arg("max-gb") ?? process.env.CACHE_MAX_GB ?? 100)) * 1024 * 1024 * 1024,
  block: Math.max(1, Number(arg("block-mb") ?? process.env.CACHE_BLOCK_MB ?? 8)) * 1024 * 1024,
  /** One origin fetch is at most this many bytes; larger spans loop. Nebula caps 206s at STREAM_CHUNK_MB (12 MB default). */
  originPiece: Math.max(1, Number(process.env.ORIGIN_PIECE_MB ?? 12)) * 1024 * 1024,
  originTimeoutMs: 120_000,
  version: "1.0.0",
};

if (!/^https?:\/\//i.test(CONFIG.origin) && process.argv[2] !== "selftest") {
  console.error("[lan-cache] ORIGIN is not set. Point it at your Nebula server, e.g.:");
  console.error("           ORIGIN=https://your-nebula.vercel.app node server.js");
}

/* ------------------------------- runtime state ---------------------------- */

const STORE_V1 = "v1";
const entries = new Map(); // idHash -> { bytes, accessed, total, name, mime }
const inflight = new Map(); // "<idHash>:<start>:<end>" -> Promise
const stats = { hits: 0, misses: 0, bytesServed: 0, bytesFetched: 0, requests: 0, cacheHits: 0, cacheMisses: 0 };
let evicting = false;

/* --------------------------- token & identity ----------------------------- */

/**
 * Decode the token payload. Tokens are `base64url(json).hmacsha256`; the
 * payload is readable without the signing secret (it is signed, not
 * encrypted). We never verify the HMAC — Nebula does that — we only read the
 * stable file identity so the cache survives token re-mints.
 */
function decodeTokenPayload(token) {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  try {
    const json = Buffer.from(token.slice(0, dot), "base64url").toString("utf8");
    const payload = JSON.parse(json);
    if (!payload || typeof payload !== "object") return null;
    return payload;
  } catch {
    return null;
  }
}

function resourceId(payload, token) {
  try {
    if (payload && payload.k === "tg" && payload.ch !== undefined && payload.msg !== undefined) {
      return `tg:${payload.ch}:${payload.msg}`;
    }
    if (payload && payload.k === "demo" && typeof payload.url === "string") {
      return `demo:${crypto.createHash("sha256").update(payload.url).digest("hex").slice(0, 32)}`;
    }
  } catch { /* fall through to raw token */ }
  return `raw:${crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 32)}`;
}

const idHashOf = (id) => crypto.createHash("sha256").update(id).digest("hex").slice(0, 24);
const entryDir = (hash) => path.join(CONFIG.cacheDir, STORE_V1, hash);
const blockPath = (hash, idx) => path.join(entryDir(hash), `${idx}.bin`);
const metaPath = (hash) => path.join(entryDir(hash), "meta.json");

/* ------------------------------ disk helpers ------------------------------ */

function readMeta(hash) {
  try {
    const raw = fs.readFileSync(metaPath(hash), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeMeta(hash, patch) {
  const dir = entryDir(hash);
  fs.mkdirSync(dir, { recursive: true });
  const meta = { ...(readMeta(hash) ?? {}), ...patch };
  meta.accessed = Date.now();
  const tmp = `${metaPath(hash)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta), "utf8");
  fs.renameSync(tmp, metaPath(hash));
  return meta;
}

function blockBytes(hash, idx) {
  try {
    return fs.statSync(blockPath(hash, idx)).size;
  } catch {
    return 0;
  }
}

/** Rebuild the entries map from disk (startup). */
function scanCache() {
  entries.clear();
  let root;
  try {
    root = fs.readdirSync(path.join(CONFIG.cacheDir, STORE_V1), { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of root) {
    if (!d.isDirectory()) continue;
    const hash = d.name;
    const dir = entryDir(hash);
    const meta = readMeta(hash);
    let bytes = 0;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".bin")) continue;
      try { bytes += fs.statSync(path.join(dir, f)).size; } catch { /* raced */ }
    }
    entries.set(hash, {
      bytes,
      accessed: meta?.accessed ?? 0,
      total: meta?.total ?? 0,
      name: meta?.name ?? hash,
      mime: meta?.mime ?? "video/mp4",
    });
  }
}

/** LRU eviction of whole entries until the store fits in CONFIG.maxBytes. */
async function enforceLimit() {
  if (evicting) return;
  evicting = true;
  try {
    let totalBytes = 0;
    for (const e of entries.values()) totalBytes += e.bytes;
    if (totalBytes <= CONFIG.maxBytes) return;
    const sorted = [...entries.entries()]
      .filter(([, e]) => e.bytes > 0)
      .sort((a, b) => (a[1].accessed || 0) - (b[1].accessed || 0));
    for (const [hash, e] of sorted) {
      if (totalBytes <= CONFIG.maxBytes) break;
      fs.rmSync(entryDir(hash), { recursive: true, force: true });
      totalBytes -= e.bytes;
      entries.delete(hash);
      console.log(`[lan-cache] evicted "${e.name}" (${(e.bytes / 1048576).toFixed(1)} MB)`);
    }
  } catch (err) {
    console.error("[lan-cache] eviction failed:", err?.message ?? err);
  } finally {
    evicting = false;
  }
}

/* ------------------------------- origin fetch ----------------------------- */

function originUrl(token) {
  return `${CONFIG.origin}/api/stream/${encodeURIComponent(token)}`;
}

function originFetch(url, { method = "GET", headers = {}, signal } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (err) { return reject(err); }
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(u, { method, headers, timeout: CONFIG.originTimeoutMs }, resolve);
    req.on("timeout", () => req.destroy(new Error("origin timeout")));
    req.on("error", reject);
    if (signal) {
      if (signal.aborted) req.destroy(new Error("aborted"));
      else signal.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
    }
    req.end();
  });
}

/**
 * Learn the real file size (and mime) from the origin without downloading it:
 * a 1-byte range response always carries `Content-Range: bytes 0-0/<total>`,
 * or for tiny files a 200 with Content-Length.
 */
async function probeTotal(token, hash, signal) {
  const res = await originFetch(originUrl(token), {
    method: "GET",
    headers: { Range: "bytes=0-0", Accept: "*/*" },
    signal,
  });
  res.resume();
  const cr = res.headers["content-range"];
  const m = cr && cr.match(/bytes\s+\d+-\d+\/(\d+)/i);
  const total = m ? Number(m[1]) : Number(res.headers["content-length"] ?? 0);
  if (!Number.isFinite(total) || total <= 0) {
    throw Object.assign(new Error(`origin did not report a size (status ${res.statusCode})`), { status: 502 });
  }
  const mime = res.headers["content-type"] ?? "video/mp4";
  const payload = decodeTokenPayload(token);
  writeMeta(hash, { total, mime, name: payload?.name ?? hash });
  entries.set(hash, {
    bytes: entries.get(hash)?.bytes ?? 0,
    accessed: Date.now(),
    total,
    name: payload?.name ?? hash,
    mime,
  });
  return total;
}

/* ------------------------------ block cache ------------------------------- */

/** Largest run of cached bytes starting at `start` (inclusive), up to `end` (inclusive). */
function cachedRun(hash, start, end) {
  const firstIdx = Math.floor(start / CONFIG.block);
  const avail = blockBytes(hash, firstIdx);
  const blockStart = firstIdx * CONFIG.block;
  const usable = avail - (start - blockStart);
  if (usable <= 0) return null;
  const stop = Math.min(end, start + usable - 1);
  return { start, end: stop };
}

/**
 * Start offset of the first cached block after `pos` (exclusive of pos's own
 * block), or null when nothing up to `end` is cached. Lets the serve loop cut
 * an origin fetch short instead of re-downloading bytes already on disk.
 */
function nextCachedBlockStart(hash, pos, end) {
  const lastIdx = Math.floor(end / CONFIG.block);
  for (let idx = Math.floor(pos / CONFIG.block) + 1; idx <= lastIdx; idx++) {
    if (blockBytes(hash, idx) > 0) return idx * CONFIG.block;
  }
  return null;
}

function readRunTo(hash, run, onChunk) {
  return (async () => {
    const blockIdx = Math.floor(run.start / CONFIG.block);
    const blockStart = blockIdx * CONFIG.block;
    const stream = fs.createReadStream(blockPath(hash, blockIdx), {
      // run offsets are absolute file offsets; the block file is block-relative.
      start: run.start - blockStart,
      end: run.end - blockStart,
      autoClose: true,
    });
    try {
      for await (const chunk of stream) {
        const drain = onChunk(chunk);
        if (drain) await drain;
      }
    } finally {
      stream.destroy();
    }
  })();
}

/**
 * Fetch the real-byte span [start..end] from origin and both tee it to the
 * client (onChunk) and store it into aligned cache blocks. Origin responses
 * are chunk-capped (Nebula STREAM_CHUNK_MB), so large spans loop over pieces.
 *
 * Blocks are written DIRECTLY into `<idx>.bin` at their absolute offset — a
 * block file is always a valid prefix of the block (partial fetches are fine,
 * `cachedRun` trusts the file size), and re-writing the same real offsets is
 * idempotent, so concurrent writers cannot corrupt each other. No temp files.
 */
async function fetchSpanTo(token, hash, start, end, signal, onChunk) {
  const key = `${hash}:${start}:${end}`;
  const existing = inflight.get(key);
  if (existing) {
    await existing;
    const run = cachedRun(hash, start, end);
    if (run && run.end === end) return readRunTo(hash, run, onChunk);
    return;
  }
  const job = (async () => {
    fs.mkdirSync(entryDir(hash), { recursive: true });
    let pos = start;
    while (pos <= end) {
      const pieceEnd = Math.min(end, pos + CONFIG.originPiece - 1);
      const res = await originFetch(originUrl(token), {
        method: "GET",
        headers: { Range: `bytes=${pos}-${pieceEnd}`, Accept: "*/*" },
        signal,
      });
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        res.resume();
        const err = new Error(`origin status ${res.statusCode} for bytes ${pos}-${pieceEnd}`);
        err.status = res.statusCode === 403 ? 403 : 502;
        throw err;
      }
      let piecePos = pos;
      let fd = null;
      let fdIdx = -1;
      let validSize = 0; // bytes of the open block that are a valid prefix
      const openBlock = (idx) => {
        let size = 0;
        try { size = fs.statSync(blockPath(hash, idx)).size; } catch { /* new block */ }
        validSize = size;
        const p = blockPath(hash, idx);
        try {
          fd = fs.openSync(p, "r+");
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
          fd = fs.openSync(p, "w+");
        }
        fdIdx = idx;
      };
      const closeBlock = () => {
        if (fd !== null) { fs.closeSync(fd); fd = null; fdIdx = -1; }
      };
      const onAbort = () => {
        try { res.destroy(new Error("aborted")); } catch { /* already dead */ }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        for await (const chunk of res) {
          let view = chunk;
          while (view.length > 0) {
            const idx = Math.floor(piecePos / CONFIG.block);
            const inBlock = piecePos % CONFIG.block;
            const take = Math.min(CONFIG.block - inBlock, view.length);
            if (fdIdx !== idx) { closeBlock(); openBlock(idx); }
            // Persist only contiguous appends to the block's valid prefix.
            // Writing at an offset past the prefix would leave a zero hole
            // that cachedRun would wrongly trust, so those bytes are served
            // to the client from origin without caching.
            if (inBlock <= validSize) {
              fs.writeSync(fd, view, 0, take, inBlock);
              validSize = Math.max(validSize, inBlock + take);
            }
            piecePos += take;
            stats.bytesFetched += take;
            const drain = onChunk(view.subarray(0, take));
            view = view.subarray(take);
            if (drain) await drain;
          }
        }
      } finally {
        closeBlock();
        signal?.removeEventListener("abort", onAbort);
      }
      if (piecePos <= pos) {
        throw Object.assign(new Error("origin returned no data for the requested span"), { status: 502 });
      }
      // Continue after the last byte actually received (origin caps pieces).
      pos = piecePos;
    }
    const e = entries.get(hash);
    if (e) { e.bytes = recalcBytes(hash); e.accessed = Date.now(); }
  })();
  inflight.set(key, job);
  try {
    await job;
  } finally {
    inflight.delete(key);
  }
}

function recalcBytes(hash) {
  let bytes = 0;
  try {
    for (const f of fs.readdirSync(entryDir(hash))) {
      if (f.endsWith(".bin")) bytes += fs.statSync(path.join(entryDir(hash), f)).size;
    }
  } catch { /* entry gone */ }
  return bytes;
}

/* ------------------------------ HTTP plumbing ----------------------------- */

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "Content-Type, Accept, Range",
  "access-control-expose-headers": "Content-Range, Content-Length, Accept-Ranges, X-Nebula-Cache",
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS });
  res.end(body);
}

/** Parse a single-range Range header (first range only, like Nebula does). */
function parseRange(header) {
  const h = (header ?? "").trim();
  const m = h.match(/^bytes\s*=\s*(\d*)-(\d*)$/i);
  if (!m || (m[1] === "" && m[2] === "")) return { kind: "none" };
  if (m[1] === "") return { kind: "suffix", n: Math.max(1, Number(m[2]) || 0) };
  return { kind: "range", a: Number(m[1]), b: m[2] === "" ? Number.POSITIVE_INFINITY : Number(m[2]) };
}

function passthrough(req, res, url, method) {
  const ac = new AbortController();
  req.on("close", () => { if (!res.writableEnded) ac.abort(); });
  originFetch(url, { method, headers: { range: req.headers.range ?? "", accept: req.headers.accept ?? "*/*" }, signal: ac.signal })
    .then((up) => {
      const headers = { ...CORS_HEADERS, "cache-control": "no-store", "x-nebula-cache": "pass" };
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
        if (up.headers[h.toLowerCase()] !== undefined) headers[h.toLowerCase()] = up.headers[h.toLowerCase()];
      }
      if (!headers["content-type"]) headers["content-type"] = "video/mp4";
      if (!headers["accept-ranges"]) headers["accept-ranges"] = "bytes";
      res.writeHead(up.statusCode ?? 502, headers);
      if (method === "HEAD" || !up.statusCode || up.statusCode >= 300) { up.resume(); res.end(); return; }
      up.pipe(res);
    })
    .catch((err) => {
      if (res.headersSent) return res.destroy();
      sendJson(res, 502, { error: `LAN cache cannot reach the Nebula server: ${err?.message ?? err}` });
    });
}

/**
 * THE MAIN PATH — serve `/api/stream/{token}` from the cache, fetching only
 * the missing spans from origin. Understands Nebula's spliced MKV seek URLs
 * and maps virtual bytes back to real file coordinates.
 */
async function serveStream(req, res, token, searchParams, method) {
  const payload = decodeTokenPayload(token);
  if (!payload || payload.k !== "tg" && payload.k !== "demo") {
    // Unknown token shape: stay a transparent proxy rather than fail.
    return passthrough(req, res, originUrl(token) + (searchParams.toString() ? `?${searchParams}` : ""), method);
  }
  if (searchParams.get("probe") === "1") {
    // Tiny JSON seek metadata — no cache value, straight to origin (query
    // forwarded untouched; the origin needs probe/t/dur/hdrEnd).
    return passthrough(req, res, originUrl(token) + (searchParams.toString() ? `?${searchParams}` : ""), method);
  }

  const id = resourceId(payload, token);
  const hash = idHashOf(id);
  stats.requests += 1;

  // Abort origin work as soon as the viewer stops watching / disconnects.
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(new Error("client closed")); });

  const hdrEnd = Number(searchParams.get("hdrEnd") ?? 0) || 0;
  const fromByte = Number(searchParams.get("fromByte") ?? 0) || 0;
  const spliced = hdrEnd > 0 && fromByte >= hdrEnd;

  let realTotal;
  try {
    realTotal = entries.get(hash)?.total || readMeta(hash)?.total || (await probeTotal(token, hash, ac.signal));
  } catch (err) {
    return sendJson(res, err.status ?? 502, { error: `LAN cache could not reach the Nebula server: ${err?.message ?? err}` });
  }
  const total = spliced ? hdrEnd + (realTotal - fromByte) : realTotal;

  const range = parseRange(req.headers.range);
  let a = 0;
  let b = total - 1;
  let status = 200;
  if (range.kind === "suffix") {
    a = Math.max(0, total - range.n);
    status = 206;
  } else if (range.kind === "range") {
    if (range.a >= total) {
      res.writeHead(416, {
        "content-range": `bytes */${total}`,
        "accept-ranges": "bytes",
        "cache-control": "no-store",
        ...CORS_HEADERS,
      });
      return res.end();
    }
    a = range.a;
    b = Math.min(range.b, total - 1);
    status = a === 0 && b === total - 1 ? 200 : 206;
  } else if (range.kind === "none") {
    // Mirror Nebula: no Range header serves the whole file (200).
    a = 0;
    b = total - 1;
    status = 200;
  }

  const meta = readMeta(hash);
  const mime = meta?.mime ?? "video/mp4";
  const headers = {
    "content-type": mime,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": String(b - a + 1),
    ...CORS_HEADERS,
  };
  if (status === 206) headers["content-range"] = `bytes ${a}-${b}/${total}`;
  if (method === "HEAD") {
    res.writeHead(status, headers);
    return res.end();
  }

  res.writeHead(status, headers);
  // Backpressure-aware write: returns a drain promise when the socket buffer
  // is full, so cache reads and origin fetches pause instead of ballooning.
  const drainWait = () => new Promise((resolve) => {
    const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
    res.once("drain", done);
    res.once("close", done);
  });
  const write = (chunk) => {
    stats.bytesServed += chunk.length;
    return res.write(chunk) ? null : drainWait();
  };

  let served = 0;
  let fromCacheBytes = 0;
  const clientClosed = new Promise((resolve) => res.on("close", resolve));
  try {
    let pos = a;
    while (pos <= b) {
      if (res.writableEnded || res.destroyed) return;
      // Map virtual position back to real file position for spliced streams.
      const realPos = pos < hdrEnd ? pos : fromByte + (pos - hdrEnd);
      const virtualEnd = b;
      // How far can we go in one real-coordinate segment?
      let segEnd = virtualEnd;
      if (spliced && pos < hdrEnd) segEnd = Math.min(virtualEnd, hdrEnd - 1);
      const run = cachedRun(hash, realPos, spliced
        ? (segEnd < hdrEnd ? segEnd : fromByte + (segEnd - hdrEnd))
        : segEnd);
      if (run) {
        stats.hits += run.end - run.start + 1;
        let produced = 0;
        await readRunTo(hash, run, (chunk) => {
          // Trim the tail at the segment boundary (spliced header → body edge).
          let view = chunk;
          let drain = null;
          while (view.length > 0) {
            const remaining = segEnd - (a + served + produced) + 1;
            const take = Math.min(view.length, remaining);
            if (take <= 0) return drain;
            drain = write(view.subarray(0, take));
            produced += take;
            view = view.subarray(take);
          }
          return drain;
        });
        fromCacheBytes += produced;
        served += produced;
        pos = a + served;
        continue;
      }
      // Missing span: fetch the largest useful real span from origin, but stop
      // at the next cached block so already-downloaded bytes stay on disk.
      let missEnd;
      if (spliced && pos < hdrEnd) {
        missEnd = Math.min(b, hdrEnd - 1); // header segment: virtual == real
      } else {
        const realEnd = spliced ? fromByte + (b - hdrEnd) : b;
        const nextCache = nextCachedBlockStart(hash, realPos, realEnd);
        missEnd = Math.min(b, (nextCache ?? realEnd + 1) - 1, pos + 32 * 1024 * 1024 - 1);
      }
      const realStart = realPos;
      const realEnd = spliced && pos >= hdrEnd ? fromByte + (missEnd - hdrEnd) : missEnd;
      stats.misses += 1;
      await fetchSpanTo(token, hash, realStart, realEnd, ac.signal, (chunk) => {
        // The fetched chunk belongs to real coordinates; trim to what this
        // virtual response still needs.
        const remainingVirtual = (missEnd - (a + served)) + 1;
        const take = Math.min(chunk.length, remainingVirtual);
        if (take > 0) {
          const drain = write(chunk.subarray(0, take));
          served += take;
          return drain;
        }
        return null;
      });
      pos = a + served;
      if (served === 0 && pos <= b) {
        // Origin returned nothing for this span; avoid a tight loop.
        await Promise.race([clientClosed, new Promise((r) => setTimeout(r, 250))]);
        if (res.destroyed) return;
      }
    }
    const e = entries.get(hash);
    if (e) { e.bytes = recalcBytes(hash); e.accessed = Date.now(); }
    stats.cacheHits += fromCacheBytes > 0 ? 1 : 0;
    stats.cacheMisses += fromCacheBytes === 0 ? 1 : 0;
    res.end();
    enforceLimit();
  } catch (err) {
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent) return res.destroy();
    sendJson(res, err?.status && err.status >= 400 ? err.status : 502, { error: `LAN cache stream failure: ${err?.message ?? err}` });
  }
}

/* --------------------------------- status --------------------------------- */

function usedBytes() {
  let sum = 0;
  for (const e of entries.values()) sum += e.bytes;
  return sum;
}

function handleHealth(res) {
  sendJson(res, 200, {
    ok: true,
    service: "nebula-lan-cache",
    version: CONFIG.version,
    origin: CONFIG.origin || "(not set)",
    cacheDir: CONFIG.cacheDir,
    usedBytes: usedBytes(),
    maxBytes: CONFIG.maxBytes,
    entries: [...entries.values()].filter((e) => e.bytes > 0).length,
    stats,
  });
}

function handleStats(res) {
  const rows = [...entries.entries()]
    .filter(([, e]) => e.bytes > 0)
    .sort((x, y) => (y[1].accessed || 0) - (x[1].accessed || 0))
    .map(([hash, e]) => {
      const pct = e.total ? Math.min(100, Math.round((e.bytes / e.total) * 100)) : 0;
      return `<tr><td>${String(e.name ?? hash).replace(/[<>&]/g, "")}</td>` +
        `<td>${(e.bytes / 1048576).toFixed(1)} MB</td><td>${e.total ? (e.total / 1048576).toFixed(1) : "?"} MB</td>` +
        `<td>${pct}%</td><td>${new Date(e.accessed || Date.now()).toISOString().replace("T", " ").slice(0, 19)}</td></tr>`;
    })
    .join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>Nebula LAN Cache</title><meta http-equiv="refresh" content="10">` +
    `<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#eaeaf0;background:#0b0d12}` +
    `table{width:100%;border-collapse:collapse}td,th{padding:.4rem .5rem;border-bottom:1px solid #262b36;text-align:left;font-size:.9rem}` +
    `.kpi{display:flex;gap:1rem;flex-wrap:wrap}.kpi div{background:#141821;border-radius:10px;padding:.8rem 1.1rem;min-width:130px}` +
    `.kpi b{display:block;font-size:1.3rem}</style></head><body>` +
    `<h1>Nebula LAN Cache</h1>` +
    `<p>Origin: <code>${CONFIG.origin || "(not set — set ORIGIN env)"}</code> · Cache: <code>${CONFIG.cacheDir}</code></p>` +
    `<div class="kpi">` +
    `<div><b>${(usedBytes() / 1048576).toFixed(0)} MB</b>cached (max ${(CONFIG.maxBytes / 1073741824).toFixed(0)} GB)</div>` +
    `<div><b>${[...entries.values()].filter((e) => e.bytes > 0).length}</b>movies</div>` +
    `<div><b>${stats.cacheHits}/${stats.cacheHits + stats.cacheMisses}</b>playback cache hits</div>` +
    `<div><b>${(stats.bytesServed / 1048576).toFixed(0)} MB</b>served to LAN</div>` +
    `</div><table><tr><th>Movie</th><th>Cached</th><th>Size</th><th>Progress</th><th>Last used</th></tr>${rows}</table>` +
    `<p>Health JSON: <a href="/healthz" style="color:#7ab8ff">/healthz</a> — the TV app probes this URL.</p></body></html>`;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(html);
}

/* --------------------------------- server --------------------------------- */

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    return res.end();
  }
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/healthz") return handleHealth(res);
  if (url.pathname === "/") return handleStats(res);

  const m = url.pathname.match(/^\/api\/stream\/(.+)$/);
  if (m) {
    const token = decodeURIComponent(m[1]);
    return serveStream(req, res, token, url.searchParams, (req.method ?? "GET").toUpperCase()).catch((err) => {
      console.error("[lan-cache] stream handler error:", err);
      if (!res.headersSent) sendJson(res, 500, { error: "LAN cache internal error" });
      else res.destroy();
    });
  }
  sendJson(res, 404, { error: "Unknown path. This proxy serves /api/stream/{token}, /healthz and /." });
});

server.listen(CONFIG.port, "0.0.0.0", () => {
  fs.mkdirSync(path.join(CONFIG.cacheDir, STORE_V1), { recursive: true });
  scanCache();
  console.log(`[lan-cache] v${CONFIG.version} listening on 0.0.0.0:${CONFIG.port}`);
  console.log(`[lan-cache] origin : ${CONFIG.origin || "(NOT SET)"}`);
  console.log(`[lan-cache] cache  : ${CONFIG.cacheDir} (limit ${(CONFIG.maxBytes / 1073741824).toFixed(0)} GB, ${CONFIG.block / 1048576} MB blocks)`);
  console.log(`[lan-cache] stats  : http://<this-ip>:${CONFIG.port}/`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => server.close(() => process.exit(0)));
}

module.exports = { CONFIG, decodeTokenPayload, resourceId, idHashOf, parseRange, server };
