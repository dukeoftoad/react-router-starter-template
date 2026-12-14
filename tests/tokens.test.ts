import { describe, it, expect, beforeAll } from "vitest";
import { signToken, verifyToken } from "@/lib/stream/tokens";

describe("stream tokens", () => {
  beforeAll(() => {
    process.env.APP_SECRET = "test-secret-0123456789abcdef0123456789abcdef";
  });

  it("round-trips a telegram payload", () => {
    const token = signToken({ k: "tg", ch: "my_channel", msg: 12345, name: "movie.mkv", size: 1024 });
    const payload = verifyToken(token);
    expect(payload).not.toBeNull();
    expect(payload!.k).toBe("tg");
    expect(payload!.ch).toBe("my_channel");
    expect(payload!.msg).toBe(12345);
    expect(payload!.name).toBe("movie.mkv");
    expect(payload!.size).toBe(1024);
  });

  it("round-trips a demo payload", () => {
    const token = signToken({ k: "demo", url: "https://example.com/v.mp4", name: "v", size: 5 });
    const payload = verifyToken(token);
    expect(payload!.url).toBe("https://example.com/v.mp4");
  });

  it("is URL-safe", () => {
    const token = signToken({ k: "demo", url: "https://example.com/v?x=1&y=2", name: "a+b c", size: 1 });
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  it("rejects tampered payloads", () => {
    const token = signToken({ k: "tg", ch: "c", msg: 1, name: "n", size: 1 });
    const parts = token.split(".");
    const body = Buffer.from(parts[0], "base64url").toString("utf8").replace("msg\":1", "msg\":2");
    const tampered = Buffer.from(body, "utf8").toString("base64url") + "." + parts[1];
    expect(verifyToken(tampered)).toBeNull();
  });

  it("rejects wrong signatures", () => {
    const token = signToken({ k: "tg", ch: "c", msg: 1, name: "n", size: 1 });
    expect(verifyToken(token + "x")).toBeNull();
    expect(verifyToken(token.slice(0, -2))).toBeNull();
    expect(verifyToken("garbage")).toBeNull();
    expect(verifyToken("")).toBeNull();
  });

  it("rejects expired tokens", () => {
    const token = signToken({ k: "demo", url: "https://x.test/v.mp4", name: "v", size: 1 }, -10);
    expect(verifyToken(token)).toBeNull();
  });

  it("is bound to APP_SECRET", () => {
    const token = signToken({ k: "demo", url: "https://x.test/v.mp4", name: "v", size: 1 });
    process.env.APP_SECRET = "different-secret-0123456789abcdef0123";
    expect(verifyToken(token)).toBeNull();
    process.env.APP_SECRET = "test-secret-0123456789abcdef0123456789abcdef";
    expect(verifyToken(token)).not.toBeNull();
  });
});
