/**
 * GET /api/tracks?token={streamToken} — audio-track metadata for a stream.
 *
 * Fetches only the container header (first 256 KB) and, when the MP4 `moov`
 * atom lives at the end of the file, the last 256 KB, then parses the track
 * structure server-side. This lets every client — including browsers without
 * the WebKit audioTracks API (Chrome/Edge/Firefox) — display the audio
 * languages a file contains before or during playback.
 *
 * Response: { container: "mp4" | "mkv" | "unknown", audioTracks: [{index, language, languageIetf?, name?, codec}] }
 * Results are cached in-memory per (channel, message) for 10 minutes.
 */
import { NextRequest } from "next/server";
import { json, guard } from "@/lib/api";
import { verifyToken } from "@/lib/stream/tokens";
import { alignDown4096 } from "@/lib/stream/range";
import { parseMp4AudioTracks } from "@/lib/stream/mp4";
import { parseMkvAudioTracks } from "@/lib/stream/mkv";
import { resolveSource, SourceUnavailableError } from "@/lib/telegram/resolve";
import {
  formatTelegramError,
  getTelegramClient,
  isSessionInvalidatedError,
  resetTelegramClient,
} from "@/lib/telegram/client";
import { streamPartBytes } from "@/lib/env";
import { withRequestConfig } from "@/lib/reqctx";
import bigInt from "big-integer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const PROBE_BYTES = 256 * 1024;
const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { exp: number; body: unknown }>();

function cacheKey(tokenPayload: { ch?: string; msg?: number; url?: string }): string {
  return tokenPayload.url ? `u:${tokenPayload.url}` : `t:${tokenPayload.ch ?? ""}:${tokenPayload.msg ?? ""}`;
}

/**
 * Stream-read at most `maxBytes` from a fetch response body, then abort the
 * connection. Aborting (instead of awaiting reader.cancel()) avoids deadlocks
 * with Next.js's instrumented fetch streams.
 */
async function readBodyPrefix(res: Response, maxBytes: number, ac: AbortController): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  if (!res.body) {
    ac.abort();
    return Buffer.alloc(0);
  }
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(Buffer.from(value));
      total += value.length;
      if (total >= maxBytes) {
        ac.abort(); // force-close the connection; read() below rejects and is caught
        break;
      }
    }
  } catch {
    // Abort-triggered reader error after we already have our bytes.
  }
  return Buffer.concat(chunks);
}

/** Fetch up to `maxBytes` from the start of a remote URL. */
async function fetchHead(url: string, maxBytes: number): Promise<Buffer> {
  const ac = new AbortController();
  try {
    const res = await fetch(url, {
      headers: { Range: `bytes=0-${maxBytes - 1}` },
      redirect: "follow",
      cache: "no-store",
      signal: ac.signal,
    });
    if (!res.ok && res.status !== 206) {
      ac.abort();
      return Buffer.alloc(0);
    }
    return await readBodyPrefix(res, maxBytes, ac);
  } catch {
    ac.abort();
    return Buffer.alloc(0);
  }
}

/** Fetch up to `maxBytes` from the end of a remote URL via a suffix range. */
async function fetchTail(url: string, maxBytes: number): Promise<Buffer> {
  const ac = new AbortController();
  try {
    const res = await fetch(url, {
      headers: { Range: `bytes=-${maxBytes}` },
      redirect: "follow",
      cache: "no-store",
      signal: ac.signal,
    });
    if (res.status !== 206) {
      // Upstream ignored the suffix range (200 = full body): abort, skip tail.
      ac.abort();
      return Buffer.alloc(0);
    }
    return await readBodyPrefix(res, maxBytes, ac);
  } catch {
    ac.abort();
    return Buffer.alloc(0);
  }
}

export async function GET(req: NextRequest) {
  const blocked = guard(req, "stream");
  if (blocked) return blocked;

  const token = req.nextUrl.searchParams.get("token") ?? "";
  if (!token) {
    return json({ error: "Missing token parameter" }, { status: 400 });
  }
  return withRequestConfig(req, async () => serve(req, token));
}

async function serve(req: NextRequest, token: string): Promise<Response> {
  const payload = verifyToken(token);
  if (!payload) {
    return json({ error: "Invalid or expired stream token" }, { status: 403 });
  }

  const key = cacheKey(payload);
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) {
    return json(hit.body as Record<string, unknown>);
  }

  let source;
  try {
    source = await resolveSource(payload);
  } catch (err) {
    if (err instanceof SourceUnavailableError) {
      return json({ error: err.message }, { status: 404 });
    }
    return json({ error: err instanceof Error ? err.message : "Failed to resolve source" }, { status: 502 });
  }

  if (source.total <= 0) {
    return json({ error: "Unknown file size" }, { status: 500 });
  }

  try {
    let head: Buffer;
    let tail: Buffer | null = null;

    if (source.kind === "remote" && source.url) {
      head = await fetchHead(source.url, PROBE_BYTES);
      tail = await fetchTail(source.url, PROBE_BYTES);
    } else {
      const client = await getTelegramClient();
      const headChunks: Buffer[] = [];
      const headLimit = Math.min(PROBE_BYTES, source.total);
      for await (const c of client.iterDownload(source.message!, {
        offset: bigInt(0),
        limit: headLimit,
        requestSize: Math.min(PROBE_BYTES, streamPartBytes()),
        signal: req.signal,
      })) {
        headChunks.push(Buffer.from(c));
        if (headChunks.reduce((n, b) => n + b.length, 0) >= headLimit) break;
      }
      head = Buffer.concat(headChunks);

      const tailStart = alignDown4096(Math.max(0, source.total - PROBE_BYTES));
      if (tailStart > 0) {
        const tailChunks: Buffer[] = [];
        for await (const c of client.iterDownload(source.message!, {
          offset: bigInt(tailStart),
          limit: source.total - tailStart,
          requestSize: streamPartBytes(),
          signal: req.signal,
        })) {
          tailChunks.push(Buffer.from(c));
          if (tailChunks.reduce((n, b) => n + b.length, 0) >= source.total - tailStart) break;
        }
        tail = Buffer.concat(tailChunks);
      }
    }

    const isMkv = head.length > 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
    const isMp4 =
      head.length >= 12 && head.toString("latin1", 4, 8) === "ftyp";

    let container: "mp4" | "mkv" | "unknown" = "unknown";
    let audioTracks: Array<Record<string, unknown>> = [];

    if (isMkv) {
      container = "mkv";
      audioTracks = parseMkvAudioTracks(head).map((t) => ({
        index: t.index,
        language: t.language || t.languageIetf || "und",
        languageIetf: t.languageIetf || undefined,
        name: t.name || undefined,
        codec: t.codec || undefined,
      }));
    } else if (isMp4) {
      container = "mp4";
      audioTracks = parseMp4AudioTracks(head, tail).map((t) => ({
        index: t.index,
        language: t.language,
        codec: t.codec || undefined,
      }));
    }

    const body = { container, audioTracks };
    cache.set(key, { exp: Date.now() + CACHE_TTL_MS, body });
    if (cache.size > 64) {
      // Trim the oldest entries; this cache is a nicety, not a correctness surface.
      const firstKey = cache.keys().next().value;
      if (firstKey !== undefined) cache.delete(firstKey);
    }
    return json(body);
  } catch (err) {
    if (isSessionInvalidatedError(err)) await resetTelegramClient();
    return json({ error: formatTelegramError(err) }, { status: 502 });
  }
}
