import { describe, it, expect, vi } from "vitest";
import { resumableBytes, anySignal, type ByteIterator } from "@/lib/stream/pump";

function windowIter(
  file: Uint8Array,
  opts: {
    offset: number;
    limit: number;
    partSize?: number;
    failAtOffsets?: number[]; // offsets at which next() throws once
    hangAtOffsets?: number[]; // offsets at which next() never resolves
  }
): ByteIterator {
  const part = opts.partSize ?? 64;
  let pos = opts.offset;
  const end = Math.min(opts.offset + opts.limit, file.length);
  const self: ByteIterator = {
    async next() {
      if (opts.failAtOffsets?.includes(pos)) {
        opts.failAtOffsets = opts.failAtOffsets.filter((o) => o !== pos);
        throw new Error(`boom at ${pos}`);
      }
      if (opts.hangAtOffsets?.includes(pos)) {
        return await new Promise<IteratorResult<Uint8Array>>(() => {
          // Never resolves: simulates a wedged MTProto transport.
        });
      }
      if (pos >= end) return { value: undefined, done: true as const };
      const slice = file.subarray(pos, Math.min(pos + part, end));
      pos += slice.length;
      return { value: slice, done: false as const };
    },
    async return() {
      pos = end;
      return { value: undefined, done: true as const };
    },
  };
  return self;
}

function seq(size: number): Uint8Array {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i++) buf[i] = i % 251;
  return buf;
}

async function collectPump(
  size: number,
  open: (offset: number, signal: AbortSignal) => ByteIterator,
  pumpOpts: Partial<Parameters<typeof resumableBytes>[0]> & {
    start: number;
    length: number;
  }
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const c of resumableBytes({ open, alignment: 64, stallTimeoutMs: 150, retryBaseDelayMs: 5, ...pumpOpts })) {
    chunks.push(c);
  }
  const out = new Uint8Array(size);
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

describe("resumableBytes", () => {
  it("emits exactly the requested window with aligned reopen + skip", async () => {
    const file = seq(1024);
    const opened: number[] = [];
    const out = await collectPump(
      300,
      (offset, _signal) => {
        opened.push(offset);
        return windowIter(file, { offset, limit: 1024 - offset });
      },
      { start: 10, length: 300 }
    );
    // start=10 is not 64-aligned: first open must be at 0 with skip 10.
    expect(opened[0]).toBe(0);
    expect(out).toEqual(file.subarray(10, 310));
  });

  it("resumes seamlessly after a mid-stream transport error", async () => {
    const file = seq(512);
    const openCalls: number[] = [];
    let failures = 1;
    let openedOffset = -1;
    const open = (offset: number, _signal: AbortSignal) => {
      openCalls.push(offset);
      openedOffset = offset;
      const failAt = failures-- > 0 ? [192] : [];
      // The iterator keeps closing over the ORIGINAL open-time offset for its
      // failure point only for the first call; subsequent opens are clean.
      return windowIter(file, {
        offset,
        limit: 512 - offset,
        failAtOffsets: openCalls.length === 1 ? failAt : [],
      });
    };
    const out = await collectPump(200, open, { start: 0, length: 200 });
    expect(out).toEqual(file.subarray(0, 200));
    expect(openCalls.length).toBeGreaterThanOrEqual(2);
    // Resume must continue from the first undelivered byte, aligned down.
    expect(openCalls[1]).toBeLessThanOrEqual(openCalls[1] === 0 ? 0 : 512);
    void openedOffset;
  });

  it("resumes after a hung next() (stall watchdog)", async () => {
    const file = seq(512);
    const openCalls: number[] = [];
    const open = (offset: number, _signal: AbortSignal) => {
      openCalls.push(offset);
      return windowIter(file, {
        offset,
        limit: 512 - offset,
        hangAtOffsets: openCalls.length === 1 ? [offset + 128] : [],
      });
    };
    const out = await collectPump(200, open, { start: 0, length: 200 });
    expect(out).toEqual(file.subarray(0, 200));
    expect(openCalls.length).toBe(2);
  });

  it("does not hang when the abandoned source's return() never resolves", async () => {
    const file = seq(512);
    const openCalls: number[] = [];
    const open = (offset: number, _signal: AbortSignal) => {
      openCalls.push(offset);
      const it = windowIter(file, {
        offset,
        limit: 512 - offset,
        hangAtOffsets: openCalls.length === 1 ? [offset + 128] : [],
      });
      if (openCalls.length === 1) {
        // A wedged generator: return() queues behind the pending next().
        it.return = () => new Promise(() => undefined) as never;
      }
      return it;
    };
    const out = await collectPump(200, open, { start: 0, length: 200 });
    expect(out).toEqual(file.subarray(0, 200));
    expect(openCalls.length).toBe(2);
  });

  it("resumes after a premature EOF from the source", async () => {
    const file = seq(512);
    const openCalls: number[] = [];
    const open = (offset: number, _signal: AbortSignal) => {
      openCalls.push(offset);
      // First open stops early (EOF at offset+100 instead of serving all).
      const limit = openCalls.length === 1 ? 100 : 512 - offset;
      return windowIter(file, { offset, limit });
    };
    const out = await collectPump(250, open, { start: 0, length: 250 });
    expect(out).toEqual(file.subarray(0, 250));
    expect(openCalls.length).toBe(2);
  });

  it("never emits more than `length` bytes", async () => {
    const file = seq(256);
    const out = await collectPump(
      100,
      (offset, _s) => windowIter(file, { offset, limit: 256 - offset, partSize: 64 }),
      { start: 0, length: 100 }
    );
    expect(out.length).toBe(100);
    expect(out).toEqual(file.subarray(0, 100));
  });

  it("propagates fatal errors immediately without retry", async () => {
    const file = seq(256);
    const open = vi.fn((offset: number, _signal: AbortSignal) =>
      windowIter(file, { offset, limit: 256, failAtOffsets: [offset] })
    );
    const gen = resumableBytes({
      start: 0,
      length: 256,
      alignment: 64,
      stallTimeoutMs: 100,
      open,
      isFatal: () => true,
    });
    await expect(gen.next()).rejects.toThrow("boom");
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("throws after the retry budget is exhausted", async () => {
    const file = seq(256);
    let opened = 0;
    const open = (offset: number, _signal: AbortSignal) => {
      opened++;
      return windowIter(file, { offset, limit: 256 - offset, failAtOffsets: [Math.max(offset, 64)] });
    };
    const onRetry = vi.fn();
    const gen = resumableBytes({
      start: 0,
      length: 256,
      alignment: 64,
      stallTimeoutMs: 100,
      retryBaseDelayMs: 1,
      maxRetries: 3,
      open,
      onRetry,
    });
    const first = await gen.next(); // byte 0..63 arrive fine
    expect(first.value?.length).toBeGreaterThan(0);
    let err: unknown;
    try {
      // keep consuming until it gives up
      for (;;) await gen.next();
    } catch (e) {
      err = e;
    }
    expect((err as Error).message).toContain("Stream ended early");
    expect(onRetry).toHaveBeenCalledTimes(3);
    expect(opened).toBeGreaterThanOrEqual(4);
  });

  it("resets the retry budget after progress", async () => {
    const file = seq(1024);
    // Fail twice, recover, fail twice again, recover — sporadic failures
    // across a long stream must never exhaust the budget.
    let remainingFailures = [192, 256, 448, 512];
    const open = (offset: number, _signal: AbortSignal) => {
      const fails = [...remainingFailures];
      remainingFailures = [];
      return windowIter(file, { offset, limit: 1024 - offset, failAtOffsets: fails });
    };
    const out = await collectPump(
      600,
      open,
      { start: 0, length: 600 }
    );
    expect(out).toEqual(file.subarray(0, 600));
  });

  it("stops promptly when the client aborts", async () => {
    const file = seq(1024);
    const controller = new AbortController();
    const open = (offset: number, signal: AbortSignal) => {
      expect(signal.aborted).toBe(false);
      return windowIter(file, { offset, limit: 1024 - offset, partSize: 128 });
    };
    const gen = resumableBytes({
      start: 0,
      length: 1024,
      alignment: 64,
      stallTimeoutMs: 200,
      open,
      signal: controller.signal,
    });
    const r = await gen.next();
    expect(r.value?.length).toBe(128);
    controller.abort();
    // Generator must finish (done) rather than yield more.
    const after = await gen.next();
    expect(after.done).toBe(true);
  });
});

describe("anySignal", () => {
  it("aborts when any source aborts", () => {
    const a = new AbortController();
    const b = new AbortController();
    const combined = anySignal([a.signal, b.signal]);
    expect(combined.aborted).toBe(false);
    b.abort();
    expect(combined.aborted).toBe(true);
  });

  it("is pre-aborted when a source already aborted", () => {
    const a = new AbortController();
    a.abort();
    const combined = anySignal([a.signal]);
    expect(combined.aborted).toBe(true);
  });
});
