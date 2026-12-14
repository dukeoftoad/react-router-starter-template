/**
 * HTTP Range header parsing and response planning (RFC 7233).
 *
 * The server never streams an unbounded response: every 206 response is
 * capped at `maxChunk` bytes. Browsers (including the Chromium-based webOS
 * browser) transparently issue follow-up range requests for the remainder,
 * which bounds per-request memory, time and serverless execution duration.
 */

export interface PlannedRange {
  /** HTTP status to respond with */
  status: 200 | 206 | 416;
  /** Inclusive byte offsets to actually serve */
  start: number;
  end: number;
  /** Total file size in bytes */
  total: number;
  /** Content-Range header value (undefined for plain 200) */
  contentRange?: string;
  /** Byte count to serve */
  contentLength: number;
}

export function planRange(
  rangeHeader: string | null | undefined,
  total: number,
  maxChunk: number
): PlannedRange {
  const safeChunk = Math.max(1024, Math.min(maxChunk, total));
  const header = rangeHeader?.trim() || "";

  const valid = /^bytes\s*=\s*(\d*-\d*(?:\s*,\s*\d+-\d*)*)$/i.test(header);

  // No usable Range header: serve the first chunk.
  if (!header || !valid) {
    if (total <= safeChunk) {
      return {
        status: 200,
        start: 0,
        end: total - 1,
        total,
        contentLength: total,
      };
    }
    return {
      status: 206,
      start: 0,
      end: safeChunk - 1,
      total,
      contentRange: `bytes 0-${safeChunk - 1}/${total}`,
      contentLength: safeChunk,
    };
  }

  // We serve only the FIRST range of a multi-range request.
  const first = header.split(",")[0].trim();
  const m = first.match(/^bytes\s*=\s*(\d*)-(\d*)$/i);
  const startRaw = m?.[1] ?? "";
  const endRaw = m?.[2] ?? "";

  if (startRaw === "" && endRaw === "") {
    // "bytes=-" is malformed
    return fullOrFirstChunk(total, safeChunk);
  }

  let start: number;
  let end: number;

  if (startRaw === "") {
    // suffix form: bytes=-N (last N bytes)
    const n = Math.max(1, parseInt(endRaw, 10) || 0);
    start = Math.max(0, total - n);
    end = total - 1;
  } else {
    start = parseInt(startRaw, 10);
    end = endRaw === "" ? total - 1 : Math.min(parseInt(endRaw, 10), total - 1);
  }

  if (!Number.isFinite(start) || start >= total || start < 0) {
    return {
      status: 416,
      start: 0,
      end: 0,
      total,
      contentRange: `bytes */${total}`,
      contentLength: 0,
    };
  }

  if (end < start) end = start;

  // Cap the served chunk
  if (end - start + 1 > safeChunk) {
    end = start + safeChunk - 1;
  }

  const contentLength = end - start + 1;
  if (start === 0 && contentLength === total) {
    return { status: 200, start, end, total, contentLength };
  }
  return {
    status: 206,
    start,
    end,
    total,
    contentRange: `bytes ${start}-${end}/${total}`,
    contentLength,
  };
}

function fullOrFirstChunk(total: number, safeChunk: number): PlannedRange {
  if (total <= safeChunk) {
    return { status: 200, start: 0, end: total - 1, total, contentLength: total };
  }
  return {
    status: 206,
    start: 0,
    end: safeChunk - 1,
    total,
    contentRange: `bytes 0-${safeChunk - 1}/${total}`,
    contentLength: safeChunk,
  };
}

/**
 * Telegram file offsets must be 4096-aligned. We align the start DOWN and
 * keep the byte count, so the served range always covers what the client
 * asked for. Browsers derive their buffer position from Content-Range.
 */
export function alignDown4096(n: number): number {
  return n - (n % 4096);
}
