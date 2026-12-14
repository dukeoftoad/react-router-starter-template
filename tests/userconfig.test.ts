/**
 * Per-user API key store: encode/decode roundtrip and validation.
 */
import { describe, expect, it } from "vitest";
import {
  decodeUserConfig,
  encodeUserConfig,
  hasAnyUserKey,
  normalizeUserConfig,
  tgCredsComplete,
  USER_CONFIG_MAX_ENCODED,
} from "@/lib/userconfig";

describe("userconfig", () => {
  it("roundtrips a full configuration", () => {
    const cfg = {
      tmdbApiKey: "tmdb-key-123",
      telegramApiId: 123456,
      telegramApiHash: "abcdef1234567890abcdef1234567890",
      telegramSession: "1:hash:session",
      telegramChannels: ["channelA", "-1001234"],
      telegramSearchBot: "movie_search_bot",
    };
    const decoded = decodeUserConfig(encodeUserConfig(cfg));
    expect(decoded).toEqual(cfg);
  });

  it("accepts a numeric Telegram API id as a string", () => {
    const raw = JSON.stringify({
      tmdbApiKey: "",
      telegramApiId: "42",
      telegramApiHash: "hash",
      telegramSession: "sess",
      telegramChannels: [],
      telegramSearchBot: "",
    });
    const decoded = decodeUserConfig(
      Buffer.from(raw).toString("base64url")
    );
    expect(decoded?.telegramApiId).toBe(42);
  });

  it("trims channel names and strips leading @", () => {
    const decoded = decodeUserConfig(
      encodeUserConfig({ telegramChannels: ["  @Chan_X ", "y"] })
    );
    expect(decoded?.telegramChannels).toEqual(["Chan_X", "y"]);
  });

  it("rejects empty / useless payloads", () => {
    expect(decodeUserConfig(encodeUserConfig({}))).toBeNull();
    expect(decodeUserConfig(null)).toBeNull();
    expect(decodeUserConfig("")).toBeNull();
    expect(decodeUserConfig("not-base64!!")).toBeNull();
    expect(
      decodeUserConfig(Buffer.from(JSON.stringify({ tmdbApiKey: "   " })).toString("base64url"))
    ).toBeNull();
  });

  it("rejects oversize payloads", () => {
    const huge = "a".repeat(USER_CONFIG_MAX_ENCODED + 1);
    expect(decodeUserConfig(huge)).toBeNull();
  });

  it("rejects malformed shapes", () => {
    expect(normalizeUserConfig("nope")).toBeNull();
    expect(normalizeUserConfig({ telegramApiId: "abc" })).toBeNull();
    expect(normalizeUserConfig({ telegramApiId: -5 })).toBeNull();
  });

  it("reports credential completeness", () => {
    expect(tgCredsComplete({ telegramApiId: 1, telegramApiHash: "h", telegramSession: "s" })).toBe(true);
    expect(tgCredsComplete({ telegramApiId: 1, telegramApiHash: "h" })).toBe(false);
    expect(hasAnyUserKey({ tmdbApiKey: "k" })).toBe(true);
    expect(hasAnyUserKey({ telegramChannels: ["c"] })).toBe(true);
    expect(hasAnyUserKey({})).toBe(false);
  });
});
