/**
 * THE STREAMING ENDPOINT — GET/HEAD /api/stream/{token}
 *
 * Verified behaviors:
 *  - 206 Partial Content with Content-Range for byte ranges
 *  - 416 with "bytes <star>/total" for out-of-bounds ranges
 *  - 200 with full body for small files / range-less requests
 *  - Every response is chunk-capped (STREAM_CHUNK_MB) so a single request
 *    can never run unbounded; browsers issue follow-up range requests.
 *  - Client disconnects abort the upstream MTProto download (request.signal).
 *  - Telegram offsets are 4096-aligned; the served range is adjusted so it
 *    always covers the requested bytes.
 *  - CONTINUITY: every Telegram byte flows through the resumable pump
 *    (src/lib/stream/pump.ts) — stalls, transport errors and premature EOF
 *    trigger automatic resume from the last delivered byte, so a multi-hour
 *    movie never dead-ends mid-response.
 *
 * Vercel: maxDuration 300s = the Hobby plan maximum (verified Dec 2026
 * against https://vercel.com/docs/plans/hobby). Note: anonymous/temporary
 * (unclaimed) deployments are capped at 60s — the deploy fails above that —
 * so lower to 60 if deploying before claiming, or self-host. Each response
 * is chunk-capped (STREAM_CHUNK_MB), so requests complete quickly and the
 * browser fetches follow-up ranges.
 */
import { NextRequest } from "next/server";
import { json, guard, CORS_HEADERS } from "@/lib/api";
export { corsOptions as OPTIONS } from "@/lib/api";
import { verifyToken } from "@/lib/stream/tokens";
import { planRange, alignDown4096 } from "@/lib/stream/range";
import { iteratorToStream, applyPatches, patchedSlice } from "@/lib/stream/pipe";
import {
  anySignal,
  resumableBytes,
  type ByteIterator,
  type PumpRetryInfo,
} from "@/lib/stream/pump";
import {
  buildMkvAudioTrackPatch,
  findMkvClusterInChunk,
  findMkvHeaderEnd,
  patchSegmentSizeUnknown,
  type BytePatch,
} from "@/lib/stream/mkv";
import {
  buildMp4AudioTrackPatches,
  locateTopLevelMoov,
  parseMp4AudioTracks,
} from "@/lib/stream/mp4";
import { resolveSource, SourceUnavailableError } from "@/lib/telegram/resolve";
import {
  cachePut,
  CACHE_LIMITS,
  formatTelegramError,
  getTelegramClient,
  isSessionInvalidatedError,
  isTransientTransportError,
  resetTelegramClient,
  telegramCache,
  tgCachePrefix,
} from "@/lib/telegram/client";
import { streamChunkBytes, streamPartBytes } from "@/lib/env";
import { withRequestConfig } from "@/lib/reqctx";
import bigInt from "big-integer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function baseHeaders(total: number, mime: string): Record<string, string> {
  return {
    "Accept-Ranges": "bytes",
    "Content-Type": mime || "video/mp4",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...CORS_HEADERS,
  };
}

/* ---------------- ?audio=N: server-assisted audio-track switching ----------------
 *
 * Browsers without the WebKit audioTracks API (Chrome/Edge/Firefox) always
 * decode the FIRST audio track of a Matroska/MP4 file. The player reloads the
 * stream with ?audio=<index> and the route rewrites the container header on
 * the fly — MKV: non-selected audio TrackEntries become same-size Void
 * elements; MP4: non-selected audio traks become same-size `free` atoms — so
 * byte offsets, total size and every Range calculation stay untouched.
 * Same-length substitution is applied to the byte windows that overlap the
 * rewritten header region. */

const AUDIO_PATCH_TTL_MS = 10 * 60 * 1000;
const AUDIO_PATCH_NEG_TTL_MS = 2 * 60 * 1000;
const audioPatchCache = new Map<string, { exp: number; patches: BytePatch[] | null }>();
// Worker isolates have a hard 128 MB memory ceiling; crossing it kills the
// isolate with Cloudflare 1102 and EVERY later request it serves (browsers
// hold keep-alive connections, so a poisoned isolate keeps failing the same
// visitor). Bound every in-memory cache and cap the largest transient buffer
// (the MP4 moov snapshot) so a stream can never push an isolate over.
const AUDIO_PATCH_CACHE_MAX = 16;
function evictAudioPatchCache(): void {
  while (audioPatchCache.size > AUDIO_PATCH_CACHE_MAX) {
    const oldest = audioPatchCache.keys().next().value;
    if (oldest === undefined) break;
    audioPatchCache.delete(oldest);
  }
}
// Covers virtually every real moov (typically < 2 MB); bigger boxes skip the
// audio rewrite and stream untouched instead of risking the isolate.
const MOOV_SNAPSHOT_MAX = 8 * 1024 * 1024;

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const blocked = guard(req, "stream");
  if (blocked) return blocked;

  const { token } = await params;
  // User keys can arrive via the nb_ucfg cookie (video element requests carry
  // cookies but cannot carry custom headers) or the x-nebula-config header.
  try {
    return await withRequestConfig(req, async () => serve(req, token));
  } catch (err) {
    // Last-resort guard: any escape from serve() becomes a readable JSON
    // error instead of a Cloudflare 1101 page the client cannot interpret.
    const detail = err instanceof Error ? err.message : String(err);
    console.error("[nebula] stream handler crash:", err);
    return json({ error: `Stream failed: ${detail}` }, { status: 502 });
  } finally {
    // A stream request that ended early (video element aborts its range
    // request constantly) leaves pending MTProto download promises owned by
    // a request that no longer exists. Without this recycle, the NEXT
    // request reuses the cached client and workerd throws
    // "This promise was created by a request that has since ended…" the
    // moment those stale promises get settled — poisoning the isolate for
    // every later request (the intermittent 500/1101/1102 cascade).
    // Recycling hands every stream request a fresh transport instead.
    await resetTelegramClient().catch(() => undefined);
  }
}

async function serve(
  req: NextRequest,
  token: string
): Promise<Response> {
  const payload = verifyToken(token);
  if (!payload) {
    return json({ error: "Invalid or expired stream token" }, { status: 403 });
  }

  let source;
  try {
    try {
      source = await resolveSource(payload);
    } catch (err) {
      // Wedged transports (an isolate that just served several streams) fail
      // once with a connection-level error; one retry on a recycled client
      // resolves it without the video element ever seeing an error.
      if (
        err instanceof SourceUnavailableError ||
        !isTransientTransportError(err)
      ) {
        throw err;
      }
      console.warn(
        "[nebula] source resolve failed once, retrying with fresh client:",
        err instanceof Error ? err.message : String(err)
      );
      await resetTelegramClient().catch(() => undefined);
      source = await resolveSource(payload);
    }
  } catch (err) {
    if (err instanceof SourceUnavailableError) {
      return json({ error: err.message }, { status: 404 });
    }
    const msg = err instanceof Error ? err.message : "Failed to resolve source";
    return json({ error: msg }, { status: 502 });
  }

  if (source.total <= 0) {
    return json({ error: "Unknown file size" }, { status: 500 });
  }

  /* ---------------- REMOTE (demo) ---------------- */
  if (source.kind === "remote" && source.url) {
    const rangeHeader = req.headers.get("range");
    const upstream = await fetch(source.url, {
      method: req.method,
      headers: rangeHeader ? { Range: rangeHeader } : undefined,
      signal: req.signal,
      redirect: "follow",
    });

    const headers = new Headers();
    for (const h of [
      "content-type",
      "content-length",
      "content-range",
      "accept-ranges",
      "etag",
      "last-modified",
    ]) {
      const v = upstream.headers.get(h);
      if (v) headers.set(h, v);
    }
    if (!headers.has("content-type")) headers.set("content-type", "video/mp4");
    if (!headers.has("accept-ranges")) headers.set("accept-ranges", "bytes");
    headers.set("cache-control", "no-store");
    headers.set("x-nebula-source", "demo");

    if (req.method === "HEAD") {
      return new Response(null, { status: upstream.status, headers });
    }

    if (!upstream.ok && upstream.status !== 206) {
      // Relay range errors (416) transparently; map other failures to 502.
      if (upstream.status === 416) {
        return new Response(null, { status: 416, headers });
      }
      return json({ error: `Upstream ${upstream.status}` }, { status: 502 });
    }

    return new Response(upstream.body, {
      status: upstream.status === 206 ? 206 : 200,
      headers,
    });
  }

  /* ---------------- TELEGRAM (MTProto) ---------------- */
  const url = new URL(req.url);
  const tgCache = telegramCache();
  const mkvKey = `${await tgCachePrefix()}:${payload.ch ?? ""}:${payload.msg ?? ""}`;

  // 1) MKV Cluster-seek probe: returns { hdrEnd, fromByte, actualTime } for ?probe=1&t=...&dur=...
  if (url.searchParams.get("probe") === "1") {
    const targetSec = Math.max(0, Number(url.searchParams.get("t") ?? "0") || 0);
    const durSec = Math.max(1, Number(url.searchParams.get("dur") ?? "1") || 1);
    let hdrEnd = Number(url.searchParams.get("hdrEnd") ?? "0") || 0;

    try {
      const client = await getTelegramClient();
      const cachedHdr = tgCache.mkvHeaders?.get(mkvKey);
      if (cachedHdr && cachedHdr.exp > Date.now()) {
        hdrEnd = cachedHdr.hdrEnd;
      } else if (hdrEnd <= 0 || hdrEnd >= source.total) {
        const hdrChunks: Buffer[] = [];
        const hdrLimit = Math.min(131072, source.total);
        for await (const c of client.iterDownload(source.message!, {
          offset: bigInt(0),
          limit: hdrLimit,
          requestSize: Math.min(131072, streamPartBytes()),
          signal: req.signal,
        })) {
          hdrChunks.push(Buffer.from(c));
        }
        const hdrBuf = Buffer.concat(hdrChunks);
        const foundEnd = findMkvHeaderEnd(hdrBuf);
        if (!foundEnd) {
          return json({ error: "Could not locate MKV header boundary." }, { status: 422 });
        }
        hdrEnd = foundEnd;
        cachePut(tgCache.mkvHeaders, mkvKey, {
          hdrEnd,
          buf: patchSegmentSizeUnknown(hdrBuf.subarray(0, hdrEnd)),
          exp: Date.now() + 10 * 60 * 1000,
        }, CACHE_LIMITS.mkvHeaders);
      }

      if (targetSec <= 1) {
        return json({ hdrEnd, fromByte: hdrEnd, actualTime: 0 });
      }

      const ratio = Math.min(0.995, Math.max(0, targetSec / durSec));
      const approx = hdrEnd + Math.floor(ratio * Math.max(0, source.total - hdrEnd));
      const scanStart = alignDown4096(Math.max(hdrEnd, Math.min(source.total - 65536, approx)));
      const scanLimit = Math.min(4 * 1024 * 1024, source.total - scanStart);
      const scanChunks: Buffer[] = [];
      let cluster: { offset: number; timeSec: number } | null = null;
      for await (const c of client.iterDownload(source.message!, {
        offset: bigInt(scanStart),
        limit: scanLimit,
        requestSize: streamPartBytes(),
        signal: req.signal,
      })) {
        scanChunks.push(Buffer.from(c));
        const combined = Buffer.concat(scanChunks);
        cluster = findMkvClusterInChunk(combined, scanStart, targetSec);
        if (cluster && cluster.timeSec >= targetSec) break;
      }
      if (!cluster) {
        return json({ error: "Could not find a keyframe cluster near that time." }, { status: 422 });
      }
      return json({ hdrEnd, fromByte: cluster.offset, actualTime: cluster.timeSec });
    } catch (err) {
      if (isSessionInvalidatedError(err)) await resetTelegramClient();
      return json({ error: formatTelegramError(err) }, { status: 502 });
    }
  }

  // 2) Virtual spliced MKV stream: ?hdrEnd=<n>&fromByte=<m>
  const hdrEndParam = Number(url.searchParams.get("hdrEnd") ?? "0") || 0;
  const fromByteParam = Number(url.searchParams.get("fromByte") ?? "0") || 0;
  const isSpliced =
    hdrEndParam > 0 &&
    fromByteParam >= hdrEndParam &&
    fromByteParam < source.total;

  // ?audio=<n>: keep only audio track n (0-based among audio tracks).
  const audioRaw = url.searchParams.get("audio");
  const audioKeep = audioRaw === null ? NaN : Number(audioRaw);
  const wantsAudioPatch = Number.isInteger(audioKeep) && audioKeep >= 0 && audioKeep < 64;

  const virtualTotal = isSpliced ? hdrEndParam + (source.total - fromByteParam) : source.total;
  const maxChunk = streamChunkBytes();
  const planned = planRange(req.headers.get("range"), virtualTotal, maxChunk);

  if (planned.status === 416) {
    return new Response(null, {
      status: 416,
      headers: {
        ...baseHeaders(virtualTotal, source.mime),
        "Content-Range": `bytes */${virtualTotal}`,
      },
    });
  }

  const headers: Record<string, string> = {
    ...baseHeaders(virtualTotal, source.mime),
    "Content-Length": String(planned.contentLength),
  };
  if (planned.contentRange) headers["Content-Range"] = planned.contentRange;

  if (req.method === "HEAD") {
    return new Response(null, { status: planned.status, headers });
  }

  /** Fetch [start, end) bytes via MTProto, 4096-aligned, sliced to the range.
   * Downloads in ≤128KB slices (the largest size proven safe for iterDownload)
   * under a hard 20s deadline so a dead transport can never hang the request. */
  const fetchBytes = async (
    client: Awaited<ReturnType<typeof getTelegramClient>>,
    start: number,
    end: number
  ): Promise<Buffer> => {
    const aligned = Math.floor(start / 4096) * 4096;
    const deadline = anySignal([req.signal, AbortSignal.timeout(20_000)]);
    const sliceSize = Math.min(131072, streamPartBytes());
    const chunks: Buffer[] = [];
    for (let from = aligned; from < end; from += sliceSize) {
      const limit = Math.min(sliceSize, end - from);
      for await (const c of client.iterDownload(source.message!, {
        offset: bigInt(from),
        limit,
        requestSize: sliceSize,
        signal: deadline,
      })) {
        chunks.push(Buffer.from(c));
      }
    }
    return Buffer.concat(chunks).subarray(start - aligned);
  };

  const computeAudioPatches = async (
    keep: number,
    headRelevant: boolean,
    tailRelevant: boolean
  ): Promise<BytePatch[] | null> => {
    const cacheKey = `${mkvKey}:${keep}`;
    const cached = audioPatchCache.get(cacheKey);
    if (cached && cached.exp > Date.now()) return cached.patches;

    let patches: BytePatch[] | null = null;
    const client = await getTelegramClient();
    const headLimit = Math.min(262144, source.total);
    let head = await fetchBytes(client, 0, headLimit);
    const isMkv =
      head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;

    if (isMkv) {
      // The Tracks element sits near the file start; 256 KB covers it for
      // virtually every MKV. When it does not, fall back to the first track.
      const patch = buildMkvAudioTrackPatch(head, keep);
      patches = patch ? [patch] : null;
    } else {
      // MP4: moov at the start (may exceed the snapshot) or at the end.
      const headAudio = parseMp4AudioTracks(head, null);
      if (headAudio.length === 0) {
        const moov = locateTopLevelMoov(head);
        if (moov && moov.start + moov.size > head.length && moov.size <= MOOV_SNAPSHOT_MAX) {
          head = await fetchBytes(client, 0, moov.start + moov.size);
        }
      }
      let res = buildMp4AudioTrackPatches(head, null, source.total, keep);
      if (!res && tailRelevant && source.total > head.length) {
        const tailLimit = Math.min(262144, source.total);
        const tail = await fetchBytes(client, source.total - tailLimit, source.total);
        res = buildMp4AudioTrackPatches(head, tail, source.total, keep);
        if (!res) {
          // A moov larger than the tail snapshot — refetch its exact size.
          const tmoov = locateTopLevelMoov(tail);
          if (tmoov && tmoov.start + tmoov.size > tail.length && tmoov.size <= MOOV_SNAPSHOT_MAX) {
            const bigTail = await fetchBytes(client, source.total - tmoov.size, source.total);
            res = buildMp4AudioTrackPatches(head, bigTail, source.total, keep);
          }
        }
      }
      patches = res ? res.patches : null;
    }

    audioPatchCache.set(cacheKey, {
      exp: Date.now() + (patches ? AUDIO_PATCH_TTL_MS : AUDIO_PATCH_NEG_TTL_MS),
      patches,
    });
    evictAudioPatchCache();
    return patches;
  };

  // Compute the same-length header rewrite only when the served range can
  // actually overlap a header region (MKV header at the file start; MP4 moov
  // at the start or the end). Mid-file chunk requests skip the fetch entirely.
  let audioPatches: BytePatch[] | null = null;
  if (wantsAudioPatch) {
    const headRelevant = planned.start < 512 * 1024;
    const tailRelevant = planned.end >= source.total - 512 * 1024;
    if (headRelevant || tailRelevant) {
      try {
        audioPatches = await computeAudioPatches(audioKeep, headRelevant, tailRelevant);
      } catch (err) {
        // A failed header fetch most often means a broken transport — reset
        // unconditionally so the next request gets a fresh connection.
        await resetTelegramClient().catch(() => undefined);
        console.error("[nebula] audio patch failed:", err);
        audioPatches = null;
      }
    }
  }

  const retryLog = (info: PumpRetryInfo): void =>
    console.warn(
      `[nebula] stream resume #${info.attempt} at byte ${info.offset} (${info.reason})` +
        (info.error instanceof Error ? `: ${info.error.message}` : "")
    );

  /** Opens a Telegram byte window at an aligned offset; resets dead sessions. */
  const openTgWindow = async (
    offset: number,
    childSignal: AbortSignal,
    limit: number
  ): Promise<ByteIterator> => {
    try {
      // A fresh handle per (re)open: getTelegramClient() transparently
      // reconnects a transport that died mid-movie.
      const client = await getTelegramClient();
      return client.iterDownload(source.message!, {
        offset: bigInt(offset),
        limit: Math.max(0, limit),
        requestSize: streamPartBytes(),
        signal: anySignal([req.signal, childSignal]),
      }) as unknown as ByteIterator;
    } catch (err) {
      if (isSessionInvalidatedError(err)) await resetTelegramClient();
      throw err;
    }
  };

  if (isSpliced) {
    try {
      await getTelegramClient(); // fail fast before 206 headers go out
      const vEnd = planned.end;
      let vPos = planned.start; // virtual offset of the next byte to emit
      let bodyPump: ReturnType<typeof resumableBytes> | null = null;

      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            if (req.signal.aborted) {
              controller.close();
              return;
            }

            // Part A: virtual header bytes [vPos .. min(vEnd, hdrEnd-1)].
            if (vPos < hdrEndParam) {
              const sliceEnd = Math.min(vEnd, hdrEndParam - 1);
              const need = sliceEnd - vPos + 1;
              const cached = tgCache.mkvHeaders?.get(mkvKey);
              let out: Uint8Array;
              if (cached && cached.exp > Date.now() && cached.hdrEnd === hdrEndParam) {
                // Cached header is already SegmentSize-patched.
                out = cached.buf.subarray(vPos, vPos + need);
              } else {
                const parts: Uint8Array[] = [];
                for await (const c of resumableBytes({
                  start: vPos,
                  length: need,
                  alignment: 4096,
                  signal: req.signal,
                  isFatal: isSessionInvalidatedError,
                  open: (offset, childSignal) => openTgWindow(offset, childSignal, hdrEndParam - offset),
                  onRetry: retryLog,
                })) {
                  parts.push(c);
                }
                out = Buffer.concat(parts);
                if (vPos === 0) out = patchSegmentSizeUnknown(out);
              }
              // ?audio=N: substitute the audio-selected header bytes (the
              // Tracks element lives inside this header region; virtual and
              // file offsets are identical there).
              if (audioPatches && audioPatches.length > 0) {
                out = patchedSlice(out, vPos, audioPatches);
              }
              controller.enqueue(out);
              vPos += need;
              if (vPos > vEnd) controller.close();
              return;
            }

            // Part B: body bytes mapped from fromByteParam onward.
            if (!bodyPump) {
              const realStart = fromByteParam + (vPos - hdrEndParam);
              bodyPump = resumableBytes({
                start: realStart,
                length: vEnd - vPos + 1,
                alignment: 4096,
                signal: req.signal,
                isFatal: isSessionInvalidatedError,
                open: (offset, childSignal) => openTgWindow(offset, childSignal, source.total - offset),
                onRetry: retryLog,
              });
            }
            const res = await bodyPump.next();
            if (res.done) {
              controller.close();
              return;
            }
            controller.enqueue(res.value);
            vPos += res.value.length;
            if (vPos > vEnd) controller.close();
          } catch (err) {
            if (isSessionInvalidatedError(err)) await resetTelegramClient();
            controller.error(err);
          }
        },
        async cancel() {
          if (bodyPump) await bodyPump.return(undefined).catch(() => undefined);
        },
      });

      return new Response(stream, { status: planned.status, headers });
    } catch (err) {
      if (isSessionInvalidatedError(err)) await resetTelegramClient();
      return json({ error: formatTelegramError(err) }, { status: 502 });
    }
  }

  // 3) Standard contiguous Telegram stream
  const windowEnd = planned.start + planned.contentLength; // exclusive

  try {
    const pump = resumableBytes({
      start: planned.start,
      length: planned.contentLength,
      alignment: 4096,
      signal: req.signal,
      isFatal: isSessionInvalidatedError,
      open: (offset, childSignal) => openTgWindow(offset, childSignal, windowEnd - offset),
      onRetry: retryLog,
    });

    const stream = iteratorToStream(
      audioPatches && audioPatches.length > 0
        ? applyPatches(pump, planned.start, audioPatches)
        : pump,
      {
        capBytes: planned.contentLength,
        signal: req.signal,
      }
    );

    return new Response(stream, { status: planned.status, headers });
  } catch (err) {
    if (isSessionInvalidatedError(err)) {
      await resetTelegramClient();
    }
    const msg = formatTelegramError(err);
    console.error("[nebula] stream error:", err);
    return json({ error: msg }, { status: 502 });
  }
}

export async function HEAD(
  req: NextRequest,
  ctx: { params: Promise<{ token: string }> }
) {
  const res = await GET(req, ctx);
  return new Response(null, { status: res.status, headers: res.headers });
}
