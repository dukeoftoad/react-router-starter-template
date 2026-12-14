/**
 * Converts an async byte iterator (MTProto download / upstream fetch body)
 * into a Web ReadableStream with:
 *  - natural backpressure (pull-based: one chunk buffered max),
 *  - optional leading-byte skip (for 4096-aligned Telegram offsets),
 *  - a hard byte cap per response,
 *  - abort propagation (client disconnect cancels the upstream download).
 *
 * Also hosts the ?audio=N substitution helpers: every patch is a SAME-LENGTH
 * byte rewrite of a container-header region, so chunk sizes, Content-Length
 * and Range arithmetic are never affected.
 */

import type { BytePatch } from "./mkv";

export interface PipeOptions {
  capBytes: number;
  skipBytes?: number;
  signal?: AbortSignal;
}

/** Substitute same-length patch bytes into a buffer at absolute `absStart`. */
export function patchedSlice(buf: Uint8Array, absStart: number, patches: BytePatch[]): Uint8Array {
  const endPos = absStart + buf.length;
  let affected = false;
  for (const p of patches) {
    if (p.start < endPos && p.end > absStart) {
      affected = true;
      break;
    }
  }
  if (!affected) return buf;

  const pieces: Uint8Array[] = [];
  let cPos = absStart;
  let cOff = 0;
  for (const p of patches) {
    const ovStart = Math.max(cPos, p.start);
    const ovEnd = Math.min(endPos, p.end);
    if (ovStart >= ovEnd) continue;
    if (ovStart > cPos) pieces.push(Buffer.from(buf.subarray(cOff, cOff + (ovStart - cPos))));
    pieces.push(Buffer.from(p.bytes.subarray(ovStart - p.start, ovEnd - p.start)));
    cOff += ovStart - cPos + (ovEnd - ovStart);
    cPos = ovEnd;
  }
  if (cPos < endPos) pieces.push(Buffer.from(buf.subarray(cOff)));
  return Buffer.concat(pieces);
}

/** Async-iterator wrapper: applies patches to every chunk in order. */
export async function* applyPatches(
  iter: AsyncIterable<Uint8Array>,
  startPos: number,
  patches: BytePatch[]
): AsyncGenerator<Uint8Array> {
  let pos = startPos;
  for await (const chunk of iter) {
    yield patchedSlice(chunk, pos, patches);
    pos += chunk.length;
  }
}

export function iteratorToStream(
  iter: AsyncIterator<Uint8Array | Buffer>,
  opts: PipeOptions
): ReadableStream<Uint8Array> {
  let served = 0;
  let toSkip = Math.max(0, opts.skipBytes ?? 0);
  let done = false;

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (done) return;
        try {
          while (!done) {
            if (opts.signal?.aborted || served >= opts.capBytes) {
              controller.close();
              done = true;
              // Cleanup is best-effort: a source that rejects its return()
              // (aborted MTProto window, dead transport) must never escape —
              // an unhandled rejection here kills the whole isolate and every
              // subsequent request on it starts failing instantly.
              try {
                await iter.return?.(undefined as never);
              } catch {
                /* ignore cleanup failures after the response completed */
              }
              return;
            }
            const remaining = opts.capBytes - served;
            const res = await iter.next();
            if (res.done || !res.value || res.value.length === 0) {
              done = true;
              if (opts.signal?.aborted) {
                controller.close();
                return;
              }
              if (served < opts.capBytes) {
                controller.error(
                  new Error(`Upstream stream ended early (${served}/${opts.capBytes} bytes)`)
                );
                return;
              }
              controller.close();
              return;
            }
            let chunk: Uint8Array = res.value;
            if (toSkip > 0) {
              if (chunk.length <= toSkip) {
                toSkip -= chunk.length;
                continue;
              }
              chunk = chunk.subarray(toSkip);
              toSkip = 0;
            }
            if (chunk.length > remaining) {
              chunk = chunk.subarray(0, remaining);
            }
            controller.enqueue(chunk);
            served += chunk.length;
            return;
          }
        } catch (err) {
          done = true;
          try {
            controller.error(err);
          } catch {
            /* stream already closed by client abort */
          }
        }
      },
      async cancel() {
        done = true;
        // A rejected cleanup (dead transport, aborted pump) must never surface
        // as an unhandled rejection — that kills the whole isolate and every
        // SUBSEQUENT request on it starts failing with error 1101.
        try {
          await iter.return?.(undefined as never);
        } catch {
          /* cleanup after client disconnect is best-effort */
        }
      },
    },
    { highWaterMark: 1 }
  );
}
