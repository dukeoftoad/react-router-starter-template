/**
 * The `cfg` query parameter carries user API keys for clients that can
 * neither send custom headers nor store cookies (bundled webOS IPK on
 * file://). It must decode exactly like the x-nebula-config header payload.
 */
import { describe, expect, it } from "vitest";
import { parseUserConfigQuery } from "@/lib/reqctx";
import { encodeUserConfig, USER_CONFIG_MAX_ENCODED } from "@/lib/userconfig";

function reqWithQuery(qs: string): Request {
  return new Request(`https://nebula.local/api/stream/abc.def?token=abc.def${qs}`);
}

describe("parseUserConfigQuery", () => {
  it("decodes the same payload the client encodes", () => {
    const cfg = {
      tmdbApiKey: "k",
      telegramApiId: 123456,
      telegramApiHash: "h",
      telegramSession: "s",
      telegramChannels: ["@movies", "news"],
      telegramSearchBot: "bot",
    };
    const res = parseUserConfigQuery(reqWithQuery(`&cfg=${encodeURIComponent(encodeUserConfig(cfg))}`));
    expect(res).not.toBeNull();
    expect(res?.tmdbApiKey).toBe("k");
    expect(res?.telegramApiId).toBe(123456);
    expect(res?.telegramChannels).toEqual(["movies", "news"]);
    expect(res?.telegramSearchBot).toBe("bot");
  });

  it("returns null when the parameter is missing or invalid", () => {
    expect(parseUserConfigQuery(reqWithQuery(""))).toBeNull();
    expect(parseUserConfigQuery(reqWithQuery("&cfg=!!!not-base64!!!"))).toBeNull();
    expect(parseUserConfigQuery(reqWithQuery("&cfg="))).toBeNull();
  });

  it("rejects oversized payloads like the header path", () => {
    const giant = "A".repeat(USER_CONFIG_MAX_ENCODED + 1);
    expect(parseUserConfigQuery(reqWithQuery(`&cfg=${giant}`))).toBeNull();
  });

  it("prefers the header when both header and query are present", async () => {
    const { withRequestConfig } = await import("@/lib/reqctx");
    const headerCfg = { tmdbApiKey: "from-header" };
    const queryCfg = { tmdbApiKey: "from-query" };
    const req = new Request("https://nebula.local/api/stream/t?cfg=" + encodeURIComponent(encodeUserConfig(queryCfg)), {
      headers: { "x-nebula-config": encodeUserConfig(headerCfg) },
    });
    await withRequestConfig(req, async () => {
      const { resolveUserConfig } = await import("@/lib/reqctx");
      expect((await resolveUserConfig())?.tmdbApiKey).toBe("from-header");
    });
  });
});
