import { describe, it, expect } from "vitest";
import { iteratorToStream } from "@/lib/stream/pipe";

function makeIter(chunks: Uint8Array[], slowMs = 0): AsyncIterator<Uint8Array> {
  let i = 0;
  return {
    async next() {
      if (slowMs) await new Promise((r) => setTimeout(r, slowMs));
      if (i < chunks.length) return { value: chunks[i++], done: false as const };
      return { value: undefined, done: true as const };
    },
    async return() {
      i = chunks.length;
      return { value: undefined, done: true as const };
    },
  };
}

function kb(n: number, fill = 0xab): Uint8Array {
  return new Uint8Array(n * 1024).fill(fill);
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<{ bytes: number; chunks: number }> {
  const reader = stream.getReader();
  let bytes = 0;
  let chunks = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    chunks++;
  }
  return { bytes, chunks };
}

describe("iteratorToStream", () => {
  it("pipes all chunks", async () => {
    const stream = iteratorToStream(makeIter([kb(1), kb(2), kb(3)]), { capBytes: 6 * 1024 });
    const res = await collect(stream);
    expect(res.bytes).toBe(6 * 1024);
    expect(res.chunks).toBe(3);
  });

  it("enforces the byte cap, truncating the final chunk", async () => {
    const stream = iteratorToStream(makeIter([kb(2), kb(2), kb(2)]), { capBytes: 5 * 1024 });
    const res = await collect(stream);
    expect(res.bytes).toBe(5 * 1024);
  });

  it("stops exactly at cap when chunks align", async () => {
    const stream = iteratorToStream(makeIter([kb(2), kb(2), kb(2)]), { capBytes: 4 * 1024 });
    const res = await collect(stream);
    expect(res.bytes).toBe(4 * 1024);
    expect(res.chunks).toBe(2);
  });

  it("cancels the iterator on abort", async () => {
    let returned = false;
    const iter = makeIter([kb(1), kb(1)]);
    const origReturn = iter.return!.bind(iter);
    iter.return = async () => {
      returned = true;
      return { value: undefined, done: true as const };
    };
    void origReturn;

    const controller = new AbortController();
    const stream = iteratorToStream(iter, { capBytes: 1024 * 1024, signal: controller.signal });
    const reader = stream.getReader();
    await reader.read(); // first chunk
    controller.abort();
    const { done } = await reader.read();
    expect(done).toBe(true);
    expect(returned).toBe(true);
  });

  it("propagates iterator errors", async () => {
    const iter: AsyncIterator<Uint8Array> = {
      async next() {
        throw new Error("upstream failed");
      },
      async return() {
        return { value: undefined, done: true as const };
      },
    };
    const stream = iteratorToStream(iter, { capBytes: 1024 });
    const reader = stream.getReader();
    await expect(reader.read()).rejects.toThrow("upstream failed");
  });

  it("treats an early upstream EOF as an error, not a completed file", async () => {
    const stream = iteratorToStream(makeIter([kb(1)]), { capBytes: 3 * 1024 });
    const reader = stream.getReader();
    expect((await reader.read()).value?.byteLength).toBe(1024);
    await expect(reader.read()).rejects.toThrow("Upstream stream ended early (1024/3072 bytes)");
  });

  it("allows an empty stream only when no bytes were requested", async () => {
    const stream = iteratorToStream(makeIter([]), { capBytes: 0 });
    const res = await collect(stream);
    expect(res.bytes).toBe(0);
    expect(res.chunks).toBe(0);
  });
});
