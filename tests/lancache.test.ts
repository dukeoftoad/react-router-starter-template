/**
 * Integration tests for the LAN cache proxy (lan-cache/server.js).
 *
 * Spawns a mock Nebula origin that mimics the real stream API's contract
 * (RFC 7233 ranges → chunk-capped 206s, Content-Range, 416, probe JSON),
 * then drives the proxy through the exact request shapes the TV client and
 * React player send: plain ranges, spliced MKV seeks (?hdrEnd&fromByte),
 * probe passthrough, suffix ranges, 416s, token re-mints (cache must hit on
 * file identity, not on the token string) and client aborts.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import net from "node:net";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "..", "lan-cache", "server.js");

const TOTAL = 9 * 1024 * 1024 + 12345; // spans several 1 MB test blocks
const CHUNK_CAP = 1024 * 1024; // mock Nebula's STREAM_CHUNK_MB equivalent
const MKV_HDR_END = 512 * 1024; // virtual header size for splice tests
const MKV_FROM = 4 * 1024 * 1024; // virtual body maps to real offset MKV_FROM

/** Deterministic pseudo-random file content so assertions are trivial. */
const byteAt = (i: number) => (i * 31 + 7) % 251;
const expected = (start: number, endIncl: number) => {
  const buf = Buffer.alloc(endIncl - start + 1);
  for (let i = 0; i < buf.length; i++) buf[i] = byteAt(start + i);
  return buf;
};

const originState = { fetches: 0 };
let origin: http.Server | null = null;
let originUrl = "";
let proxy: ReturnType<typeof spawn> | null = null;
let proxyPort = 0;
let cacheDir = "";

function fakeToken(
  expOffsetSec: number,
  { ch = "@nebula.channel", msg = 42 }: { ch?: string; msg?: number } = {}
): string {
  const payload = {
    k: "tg",
    ch,
    msg,
    name: "Test.Movie.2160p.mkv",
    size: TOTAL,
    exp: Math.floor(Date.now() / 1000) + expOffsetSec,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHash("sha256").update(body).digest("base64url");
  return `${body}.${sig}`;
}

function proxyFetch(
  pathname: string,
  { method = "GET", headers = {}, signal }: { method?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}
): Promise<Response> {
  return fetch(`http://127.0.0.1:${proxyPort}${pathname}`, { method, headers, signal });
}

const readAll = async (res: Response) => Buffer.from(await res.arrayBuffer());

/** Wait until the proxy port accepts connections. */
async function waitReady(port: number, tries = 80): Promise<void> {
  for (let i = 0; i < tries; i++) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1");
      s.on("connect", () => { s.destroy(); resolve(true); });
      s.on("error", () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("proxy did not start");
}

beforeAll(async () => {
  // Mock Nebula origin: chunk-capped 206s, suffix ranges, 416, probe JSON.
  origin = http.createServer((req, res) => {
    const u = req.url ?? "";
    if (u.startsWith("/api/stream/") && u.includes("probe=1")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hdrEnd: MKV_HDR_END, fromByte: MKV_FROM, actualTime: 12.5 }));
      return;
    }
    originState.fetches += 1;
    const range = req.headers.range ?? "";
    const m = range.match(/^bytes=(\d*)-(\d*)$/i);
    let start = 0;
    let end = TOTAL - 1;
    let status = 200;
    if (m && (m[1] !== "" || m[2] !== "")) {
      if (m[1] === "") {
        start = Math.max(0, TOTAL - Number(m[2] || 0));
        end = TOTAL - 1;
        status = 206;
      } else {
        start = Number(m[1]);
        end = m[2] === "" ? TOTAL - 1 : Math.min(Number(m[2]), TOTAL - 1);
        status = start === 0 && end === TOTAL - 1 ? 200 : 206;
      }
      if (start >= TOTAL) {
        res.writeHead(416, { "content-range": `bytes */${TOTAL}`, "accept-ranges": "bytes" });
        return res.end();
      }
      if (end - start + 1 > CHUNK_CAP) end = start + CHUNK_CAP - 1;
    }
    const headers: Record<string, string> = {
      "content-type": "video/x-matroska",
      "accept-ranges": "bytes",
      "content-length": String(end - start + 1),
      "cache-control": "no-store",
    };
    if (status === 206) headers["content-range"] = `bytes ${start}-${end}/${TOTAL}`;
    res.writeHead(status, headers);
    if (req.method === "HEAD") return res.end();
    // Drip the bytes in small pieces so backpressure/tee logic is exercised.
    let pos = start;
    const timer = setInterval(() => {
      const take = Math.min(64 * 1024, end - pos + 1);
      if (take <= 0) { clearInterval(timer); res.end(); return; }
      res.write(expected(pos, pos + take - 1));
      pos += take;
    }, 5);
    req.on("close", () => clearInterval(timer));
  });
  await new Promise<void>((resolve) => origin!.listen(0, "127.0.0.1", () => resolve()));
  originUrl = `http://127.0.0.1:${(origin!.address() as net.AddressInfo).port}`;

  cacheDir = fs.mkdtempSync(path.join("/tmp", "nebula-lan-cache-test-"));
  // Pick a free port for the proxy.
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
  proxyPort = (probe.address() as net.AddressInfo).port;
  probe.close();

  proxy = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      PORT: String(proxyPort),
      ORIGIN: originUrl,
      CACHE_DIR: cacheDir,
      CACHE_BLOCK_MB: "1",
      ORIGIN_PIECE_MB: "1",
      CACHE_MAX_GB: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await waitReady(proxyPort);
}, 30_000);

afterAll(async () => {
  proxy?.kill("SIGTERM");
  origin?.close();
  try { fs.rmSync(cacheDir, { recursive: true, force: true }); } catch { /* tmp */ }
});

describe("LAN cache proxy", () => {
  it("reports health with origin and limits", async () => {
    const res = await proxyFetch("/healthz");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.origin).toBe(originUrl);
    expect(body.maxBytes).toBe(1024 * 1024 * 1024);
  });

  it("serves a plain range request byte-exactly and caches it", async () => {
    const token = fakeToken(3600);
    const before = originState.fetches;
    // Start exactly at a 1 MB block boundary so the block is cacheable
    // (mid-block starts are served but not persisted — no zero holes).
    const res = await proxyFetch(`/api/stream/${token}`, { headers: { Range: "bytes=1048576-1049575" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 1048576-1049575/" + TOTAL);
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await res.arrayBuffer()).equals(expected(1048576, 1049575))).toBe(true);
    expect(originState.fetches).toBeGreaterThan(before);

    // Second request for the same range: served from cache, origin untouched.
    const frozen = originState.fetches;
    const res2 = await proxyFetch(`/api/stream/${token}`, { headers: { Range: "bytes=1048576-1049575" } });
    expect(res2.status).toBe(206);
    expect(Buffer.from(await res2.arrayBuffer()).equals(expected(1048576, 1049575))).toBe(true);
    expect(originState.fetches).toBe(frozen);
  });

  it("hits the cache across re-minted tokens (stable file identity)", async () => {
    const freshToken = fakeToken(7200); // same ch+msg, different exp → different token string
    const frozen = originState.fetches;
    const res = await proxyFetch(`/api/stream/${freshToken}`, { headers: { Range: "bytes=1048576-1049575" } });
    expect(res.status).toBe(206);
    expect(Buffer.from(await res.arrayBuffer()).equals(expected(1048576, 1049575))).toBe(true);
    expect(originState.fetches).toBe(frozen); // no origin fetch — identity cache hit
  });

  it("serves an open-ended range by composing cached and fetched blocks", async () => {
    const token = fakeToken(3600);
    const res = await proxyFetch(`/api/stream/${token}`, { headers: { Range: "bytes=2000000-" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 2000000-${TOTAL - 1}/${TOTAL}`);
    const body = await readAll(res);
    expect(body.length).toBe(TOTAL - 2000000);
    expect(body.subarray(0, 1000).equals(expected(2000000, 2000999))).toBe(true);
    // The tail (last byte) must be byte-exact too.
    expect(body.subarray(body.length - 100).equals(expected(TOTAL - 100, TOTAL - 1))).toBe(true);
  });

  it("serves suffix ranges (bytes=-N)", async () => {
    const token = fakeToken(3600);
    const res = await proxyFetch(`/api/stream/${token}`, { headers: { Range: "bytes=-50" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes ${TOTAL - 50}-${TOTAL - 1}/${TOTAL}`);
    expect(Buffer.from(await res.arrayBuffer()).equals(expected(TOTAL - 50, TOTAL - 1))).toBe(true);
  });

  it("answers 416 with Content-Range for out-of-bounds starts", async () => {
    const token = fakeToken(3600);
    const res = await proxyFetch(`/api/stream/${token}`, { headers: { Range: `bytes=${TOTAL + 10}-` } });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe(`bytes */${TOTAL}`);
  });

  it("serves range-less requests as full 200 bodies", async () => {
    const token = fakeToken(3600);
    const res = await proxyFetch(`/api/stream/${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(TOTAL));
    const body = await readAll(res);
    expect(body.length).toBe(TOTAL);
    expect(body.subarray(0, 500).equals(expected(0, 499))).toBe(true);
    expect(body.subarray(TOTAL - 500).equals(expected(TOTAL - 500, TOTAL - 1))).toBe(true);
  });

  it("maps spliced MKV virtual coordinates back to real file blocks", async () => {
    const token = fakeToken(3600);
    const virtualTotal = MKV_HDR_END + (TOTAL - MKV_FROM);

    // Entirely inside the virtual header region [0, hdrEnd).
    const head = await proxyFetch(
      `/api/stream/${token}?hdrEnd=${MKV_HDR_END}&fromByte=${MKV_FROM}`,
      { headers: { Range: "bytes=1000-1999" } }
    );
    expect(head.status).toBe(206);
    expect(head.headers.get("content-range")).toBe(`bytes 1000-1999/${virtualTotal}`);
    expect(Buffer.from(await head.arrayBuffer()).equals(expected(1000, 1999))).toBe(true);

    // Crossing the header/body boundary: virtual [hdrEnd-100 .. hdrEnd+899]
    // = real [hdrEnd-100 .. hdrEnd-1] ++ real [MKV_FROM .. MKV_FROM+899].
    const cross = await proxyFetch(
      `/api/stream/${token}?hdrEnd=${MKV_HDR_END}&fromByte=${MKV_FROM}`,
      { headers: { Range: `bytes=${MKV_HDR_END - 100}-${MKV_HDR_END + 899}` } }
    );
    expect(cross.status).toBe(206);
    const crossBody = Buffer.from(await cross.arrayBuffer());
    const want = Buffer.concat([expected(MKV_HDR_END - 100, MKV_HDR_END - 1), expected(MKV_FROM, MKV_FROM + 899)]);
    expect(crossBody.length).toBe(want.length);
    expect(crossBody.equals(want)).toBe(true);

    // Entirely inside the virtual body region.
    const body = await proxyFetch(
      `/api/stream/${token}?hdrEnd=${MKV_HDR_END}&fromByte=${MKV_FROM}`,
      { headers: { Range: `bytes=${MKV_HDR_END + 4096}-${MKV_HDR_END + 5095}` } }
    );
    expect(Buffer.from(await body.arrayBuffer()).equals(expected(MKV_FROM + 4096, MKV_FROM + 5095))).toBe(true);

    // Out-of-bounds virtual range → 416 against the virtual total.
    const oob = await proxyFetch(
      `/api/stream/${token}?hdrEnd=${MKV_HDR_END}&fromByte=${MKV_FROM}`,
      { headers: { Range: `bytes=${virtualTotal + 5}-` } }
    );
    expect(oob.status).toBe(416);
    expect(oob.headers.get("content-range")).toBe(`bytes */${virtualTotal}`);
  });

  it("passes probe requests through and never caches them", async () => {
    const token = fakeToken(3600);
    const res = await proxyFetch(`/api/stream/${token}?probe=1&t=12&dur=90`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.hdrEnd).toBe(MKV_HDR_END);
    expect(body.fromByte).toBe(MKV_FROM);
    expect(res.headers.get("x-nebula-cache")).toBe("pass");
  });

  it("keeps partial blocks valid when the client aborts mid-stream", async () => {
    // Fresh identity (msg 999) so nothing is cached yet and origin streaming
    // is actually in flight when the abort lands.
    const token = fakeToken(3600, { msg: 999 });
    // Event-driven abort: wait for the first body chunk, then cut the stream.
    const ac = new AbortController();
    const res = await proxyFetch(`/api/stream/${token}`, {
      headers: { Range: "bytes=3000000-" },
      signal: ac.signal,
    });
    expect(res.status).toBe(206);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.value!.length).toBeGreaterThan(0);
    ac.abort();
    let cut = false;
    try { await reader.read(); } catch { cut = true; }
    expect(cut).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    // A full fetch of the same region must still be byte-exact.
    const verify = await proxyFetch(`/api/stream/${token}`, { headers: { Range: "bytes=3000000-3000999" } });
    expect(verify.status).toBe(206);
    expect(Buffer.from(await verify.arrayBuffer()).equals(expected(3000000, 3000999))).toBe(true);
  });

  it("fails loudly when the origin is unreachable", async () => {
    // Restart a second proxy pointed at a dead origin.
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const deadPort = (probe.address() as net.AddressInfo).port;
    probe.close();
    const cacheDir2 = fs.mkdtempSync(path.join("/tmp", "nebula-lan-cache-dead-"));
    const p2 = spawn(process.execPath, [serverPath], {
      env: { ...process.env, PORT: String(deadPort), ORIGIN: "http://127.0.0.1:1", CACHE_DIR: cacheDir2, CACHE_BLOCK_MB: "1" },
      stdio: "ignore",
    });
    try {
      await waitReady(deadPort);
      const res = await fetch(`http://127.0.0.1:${deadPort}/api/stream/${fakeToken(600)}`, {
        headers: { Range: "bytes=0-99" },
      });
      expect(res.status).toBe(502);
      const body = await res.json();
      expect(body.error).toMatch(/reach the Nebula server/i);
    } finally {
      p2.kill("SIGTERM");
      try { fs.rmSync(cacheDir2, { recursive: true, force: true }); } catch { /* tmp */ }
    }
  }, 20_000);
});
