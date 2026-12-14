import { describe, it, expect } from "vitest";
import { planRange, alignDown4096 } from "@/lib/stream/range";

const MB = 1024 * 1024;
const TOTAL = 100 * MB;
const CHUNK = 16 * MB;

describe("planRange", () => {
  it("serves full 200 for range-less requests when file fits the chunk cap", () => {
    const r = planRange(null, 5 * MB, CHUNK);
    expect(r.status).toBe(200);
    expect(r.start).toBe(0);
    expect(r.end).toBe(5 * MB - 1);
    expect(r.contentLength).toBe(5 * MB);
    expect(r.contentRange).toBeUndefined();
  });

  it("serves first capped chunk (206) for range-less requests on big files", () => {
    const r = planRange(null, TOTAL, CHUNK);
    expect(r.status).toBe(206);
    expect(r.contentLength).toBe(CHUNK);
    expect(r.contentRange).toBe(`bytes 0-${CHUNK - 1}/${TOTAL}`);
  });

  it("parses an open-ended range and caps it", () => {
    const r = planRange("bytes=0-", TOTAL, CHUNK);
    expect(r.status).toBe(206);
    expect(r.start).toBe(0);
    expect(r.end).toBe(CHUNK - 1);
    expect(r.contentRange).toBe(`bytes 0-${CHUNK - 1}/${TOTAL}`);
  });

  it("parses a bounded range and honors the requested end", () => {
    const r = planRange("bytes=100-899", TOTAL, CHUNK);
    expect(r.status).toBe(206);
    expect(r.start).toBe(100);
    expect(r.end).toBe(899);
    expect(r.contentLength).toBe(800);
  });

  it("clamps the requested end to file size - 1", () => {
    const r = planRange("bytes=9999999-999999999", 10_000_000, CHUNK);
    expect(r.end).toBe(9_999_999);
    expect(r.contentLength).toBe(1);
  });

  it("caps an oversized requested range", () => {
    const r = planRange(`bytes=0-${TOTAL - 1}`, TOTAL, CHUNK);
    expect(r.status).toBe(206);
    expect(r.contentLength).toBe(CHUNK);
    expect(r.end).toBe(CHUNK - 1);
  });

  it("handles suffix ranges (bytes=-500)", () => {
    const r = planRange("bytes=-500", TOTAL, CHUNK);
    expect(r.status).toBe(206);
    expect(r.start).toBe(TOTAL - 500);
    expect(r.end).toBe(TOTAL - 1);
    expect(r.contentLength).toBe(500);
  });

  it("handles a suffix range larger than the file", () => {
    const r = planRange("bytes=-999999999", TOTAL, CHUNK);
    expect(r.start).toBe(0);
    expect(r.contentLength).toBe(Math.min(TOTAL, CHUNK));
  });

  it("returns 416 with bytes star/total for out-of-bounds starts", () => {
    const r = planRange(`bytes=${TOTAL}-`, TOTAL, CHUNK);
    expect(r.status).toBe(416);
    expect(r.contentRange).toBe(`bytes */${TOTAL}`);
    expect(r.contentLength).toBe(0);
  });

  it("uses only the first range of a multi-range request", () => {
    const r = planRange("bytes=0-99,200-299", TOTAL, CHUNK);
    expect(r.start).toBe(0);
    expect(r.end).toBe(99);
    expect(r.status).toBe(206);
  });

  it("falls back to 200/full-or-first-chunk on malformed headers", () => {
    const r = planRange("bytes=abc", 5 * MB, CHUNK);
    expect(r.status).toBe(200);
    expect(r.contentLength).toBe(5 * MB);
  });

  it("returns 200 exactly when the served range equals the whole file", () => {
    const r = planRange(`bytes=0-${5 * MB - 1}`, 5 * MB, CHUNK);
    expect(r.status).toBe(200);
  });

  it("start beyond size minus 1 is 416 even when range is bounded", () => {
    const r = planRange("bytes=52428800-", TOTAL, CHUNK);
    expect(r.status).toBe(206); // still in bounds
    const r2 = planRange("bytes=104857600-", TOTAL, CHUNK);
    expect(r2.status).toBe(416);
  });
});

describe("alignDown4096", () => {
  it("aligns arbitrary offsets down to a 4096 boundary", () => {
    expect(alignDown4096(0)).toBe(0);
    expect(alignDown4096(4095)).toBe(0);
    expect(alignDown4096(4096)).toBe(4096);
    expect(alignDown4096(10_000_123)).toBe(9_998_336);
  });
});
