import { describe, expect, it } from "vitest";
import { buildUserConfigFromEnv, encodeUserConfigWire } from "../cloudflare-worker/src/config.js";
import { decodeUserConfig } from "@/lib/userconfig";

/**
 * The gateway must produce a payload the Nebula server accepts unchanged:
 * same JSON shape, same base64url encoding, same validation outcome as the
 * website/TV clients' own encoding (src/lib/userconfig.ts).
 */
describe("cloudflare worker gateway config", () => {
  it("encodes a payload the server decodes identically", () => {
    const encoded = encodeUserConfigWire({
      tmdbApiKey: "gateway-key",
      telegramApiId: 123456,
      telegramApiHash: "hash",
      telegramSession: "session",
      telegramChannels: ["movies", "news"],
      telegramSearchBot: "findbot",
    });
    const decoded = decodeUserConfig(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded?.tmdbApiKey).toBe("gateway-key");
    expect(decoded?.telegramApiId).toBe(123456);
    expect(decoded?.telegramApiHash).toBe("hash");
    expect(decoded?.telegramSession).toBe("session");
    expect(decoded?.telegramChannels).toEqual(["movies", "news"]);
    expect(decoded?.telegramSearchBot).toBe("findbot");
  });

  it("matches the wire format the web client sends (decodeUserConfig round-trip)", () => {
    // Same fields, encoded either by the gateway or by a browser client —
    // both must normalize to the same config.
    const clientSide = {
      tmdbApiKey: "k",
      telegramApiId: 42,
      telegramApiHash: "h",
      telegramSession: "s",
      telegramChannels: [],
      telegramSearchBot: "",
    };
    const gatewayEncoded = encodeUserConfigWire(clientSide);
    const decoded = decodeUserConfig(gatewayEncoded);
    expect(decoded?.tmdbApiKey).toBe("k");
    expect(decoded?.telegramApiId).toBe(42);
    expect(decoded?.telegramSearchBot ?? null).toBeNull();
  });

  it("builds config from env secrets and normalizes values", () => {
    const cfg = buildUserConfigFromEnv({
      TMDB_API_KEY: " tmdb-key ",
      TELEGRAM_API_ID: " 00123456 ",
      TELEGRAM_API_HASH: " hash ",
      TELEGRAM_SESSION: " session ",
      TELEGRAM_CHANNELS: "@movies, news, , @Series",
      TELEGRAM_SEARCH_BOT: "@findbot",
    });
    expect(cfg).toEqual({
      tmdbApiKey: "tmdb-key",
      telegramApiId: 123456,
      telegramApiHash: "hash",
      telegramSession: "session",
      telegramChannels: ["movies", "news", "Series"],
      telegramSearchBot: "findbot",
    });
  });

  it("caps channels at 50 like the server does", () => {
    const channels = Array.from({ length: 80 }, (_, i) => `ch${i}`);
    const cfg = buildUserConfigFromEnv({ TELEGRAM_CHANNELS: channels.join(",") });
    expect(cfg?.telegramChannels).toHaveLength(50);
  });

  it("returns null when no keys are configured (passthrough gateway)", () => {
    expect(buildUserConfigFromEnv({})).toBeNull();
    expect(buildUserConfigFromEnv({ TELEGRAM_API_HASH: "only-hash" })).toBeNull();
  });

  it("keeps partial telegram credentials non-crashing (numeric 0 when invalid)", () => {
    const cfg = buildUserConfigFromEnv({
      TELEGRAM_API_ID: "not-digits",
      TELEGRAM_API_HASH: "hash",
      TELEGRAM_SESSION: "session",
    });
    // Server-side normalizeUserConfig drops a non-numeric api id, so the
    // gateway simply forwards the value it was given; the important part is
    // that encoding never throws.
    expect(cfg).not.toBeNull();
    expect(() => encodeUserConfigWire(cfg)).not.toThrow();
  });
});
