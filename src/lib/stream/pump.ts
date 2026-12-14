/**
 * Resumable, watchdog-protected byte pump for long-running stream responses.
 *
 * A 3-hour movie is served as hundreds of capped range responses; a single
 * response must survive transient MTProto failures (DC reconnects, FLOOD_WAIT,
 * dropped transports) without surfacing an error to the <video> element,
 * because the browser treats a broken range response as a fatal playback
 * error. This module turns a fragile one-shot iterator into a self-healing
 * one:
 *
 *  - STALL WATCHDOG: if `iter.next()` (or `open()`) produces no chunk within
 *    `stallTimeoutMs`, the source is considered hung and is abandoned.
 *  - AUTO-RESUME: on error, stall or premature EOF the source is re-opened at
 *    the byte position following the last byte actually delivered, and
 *    streaming continues seamlessly — the client never notices.
 *  - RETRY BUDGET: consecutive failures are capped (`maxRetries`); any
 *    progress resets the budget, so a 4-hour stream can recover from an
 *    unbounded number of *sporadic* failures.
 *  - CLIENT ABORT: `opts.signal` stops the pump promptly, and every opened
 *    source gets its own child signal that is aborted when abandoned, so no
 *    orphaned MTProto downloads keep running.
 *  - ALIGNMENT: sources that require aligned offsets (Telegram: 4096) are
 *    opened at the aligned position and the pump skips the surplus bytes.
 */
export type ByteIterator = AsyncIterator<Uint8Array | Buffer>;

export interface PumpRetryInfo {
  attempt: number;
  /** Absolute file offset the resume will start from. */
  offset: number;
  reason: "stall" | "error" | "eof";
  error?: unknown;
}

export interface PumpOptions {
  /** Absolute file offset of the first byte to EMIT (may be unaligned). */
  start: number;
  /** Exact number of bytes to emit. */
  length: number;
  /** Opens a byte source at an aligned absolute offset. */
  open: (offset: number, signal: AbortSignal) => Promise<ByteIterator> | ByteIterator;
  /** Offsets passed to `open` are multiples of this (Telegram: 4096). */
  alignment?: number;
  /** No-progress timeout per `next()`/`open()` call. Default 20s. */
  stallTimeoutMs?: number;
  /** Max consecutive failures before giving up. Default 5. */
  maxRetries?: number;
  /** First retry delay; doubles per attempt, capped at 8s. Default 500ms. */
  retryBaseDelayMs?: number;
  /** Client disconnect / request abort. */
  signal?: AbortSignal;
  /** Errors that must not be retried (e.g. session invalidated). */
  isFatal?: (error: unknown) => boolean;
  onRetry?: (info: PumpRetryInfo) => void;
}

/** Combines abort signals without AbortSignal.any (needs Node 20.3+). */
export function anySignal(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  if (signals.some((s) => s.aborted)) {
    controller.abort();
    return controller.signal;
  }
  const onAbort = () => {
    controller.abort();
    for (const s of signals) s.removeEventListener("abort", onAbort);
  };
  for (const s of signals) s.addEventListener("abort", onAbort, { once: true });
  return controller.signal;
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || /aborted?/i.test(err.message))
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} stalled for ${ms}ms`)),
      ms
    );
  });
  const cleanup = () => {
    if (timer) clearTimeout(timer);
  };
  // A losing promise that rejects LATER (e.g. the pending iter.next() aborted
  // by abandon() after the stall watchdog already fired) must never surface as
  // an unhandled rejection — on Workers that kills the whole isolate and every
  // subsequent request on it starts failing instantly (error 1101).
  void promise.catch(() => undefined);
  return Promise.race([promise, timeout]).finally(cleanup);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Emits exactly `opts.length` bytes starting at absolute file offset
 * `opts.start`. Survives stalls, transport errors and premature EOF by
 * re-opening the source and resuming from the last delivered byte.
 */
export async function* resumableBytes(
  opts: PumpOptions
): AsyncGenerator<Uint8Array, void, void> {
  const alignment = Math.max(1, opts.alignment ?? 4096);
  const stallMs = opts.stallTimeoutMs ?? 20_000;
  const maxRetries = opts.maxRetries ?? 5;
  const baseDelay = opts.retryBaseDelayMs ?? 500;

  let absPos = opts.start; // absolute file offset of the next byte to EMIT
  let remaining = opts.length;
  let iter: ByteIterator | null = null;
  let child: AbortController | null = null;
  let toSkip = 0;
  let retries = 0;
  let lastError: unknown = null;

  const abandon = async (): Promise<void> => {
    child?.abort();
    child = null;
    const it = iter;
    iter = null;
    if (it) {
      // Fire-and-forget: a wedged generator's return() can hang behind its
      // own pending next(); the child-signal abort is the real lever.
      void Promise.resolve(it.return?.(undefined as never)).catch(() => undefined);
    }
  };

  /** Retries (returns true) or exhausts the budget (returns false). */
  const fail = async (
    reason: PumpRetryInfo["reason"],
    error: unknown
  ): Promise<boolean> => {
    lastError = error;
    await abandon();
    if (++retries > maxRetries) return false;
    opts.onRetry?.({ attempt: retries, offset: absPos, reason, error });
    try {
      await sleep(Math.min(baseDelay * 2 ** (retries - 1), 8_000), opts.signal);
    } catch {
      return false; // client aborted during backoff
    }
    return true;
  };

  try {
    while (remaining > 0) {
      if (opts.signal?.aborted) return;

      // (Re)open the source at the aligned position covering absPos.
      if (!iter) {
        const aligned = absPos - (absPos % alignment);
        toSkip = absPos - aligned;
        child = new AbortController();
        const openSignal = opts.signal
          ? anySignal([opts.signal, child.signal])
          : child.signal;
        try {
          iter = await withTimeout(
            Promise.resolve(opts.open(aligned, openSignal)),
            stallMs,
            "open"
          );
        } catch (err) {
          if (isAbortError(err) || opts.isFatal?.(err)) throw err;
          if (!(await fail("stall", err))) break;
          continue;
        }
      }

      // Normal pull loop.
      let res: IteratorResult<Uint8Array | Buffer, undefined>;
      try {
        res = await withTimeout(Promise.resolve(iter.next()), stallMs, "next");
      } catch (err) {
        if (isAbortError(err) || opts.isFatal?.(err)) throw err;
        if (!(await fail("stall", err))) break;
        continue;
      }

      if (res.done || !res.value || res.value.length === 0) {
        // Premature EOF: the window is not satisfied yet.
        if (!(await fail("eof", null))) break;
        continue;
      }

      retries = 0; // progress resets the consecutive-failure budget.
      let chunk: Uint8Array = res.value;
      if (toSkip > 0) {
        if (chunk.length <= toSkip) {
          toSkip -= chunk.length;
          continue;
        }
        chunk = chunk.subarray(toSkip);
        toSkip = 0;
      }
      if (chunk.length > remaining) chunk = chunk.subarray(0, remaining);
      absPos += chunk.length;
      remaining -= chunk.length;
      yield chunk;
    }

    if (remaining > 0 && !opts.signal?.aborted) {
      const detail =
        lastError instanceof Error ? ` (${lastError.message})` : "";
      throw new Error(
        `Stream ended early: delivered ${opts.length - remaining}/${opts.length} bytes${detail}`
      );
    }
  } finally {
    await abandon();
  }
}
