/**
 * resolveUserConfig layering: outside any request scope it must return null
 * (never throw), and the requestTmdbKey / requestDemoMode helpers must fall
 * back to the deployment env. The gateway-keyed SSR path (incoming request
 * header) can only be exercised inside a real Next render; it is verified
 * end-to-end via the gateway probe against the live deployment.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  requestDemoMode,
  requestTmdbKey,
  resolveUserConfig,
} from "@/lib/reqctx";

const ENV_BACKUP = { ...process.env };

afterEach(() => {
  process.env.TMDB_API_KEY = ENV_BACKUP.TMDB_API_KEY;
  process.env.DEMO_MODE = ENV_BACKUP.DEMO_MODE;
});

describe("resolveUserConfig outside a request scope", () => {
  it("returns null instead of throwing", async () => {
    await expect(resolveUserConfig()).resolves.toBeNull();
  });

  it("requestTmdbKey falls back to the deployment env key", async () => {
    process.env.TMDB_API_KEY = " env-key-fallback ";
    await expect(requestTmdbKey()).resolves.toBe("env-key-fallback");
  });

  it("requestTmdbKey is null without a user config or env key", async () => {
    delete process.env.TMDB_API_KEY;
    await expect(requestTmdbKey()).resolves.toBeNull();
  });

  it("requestDemoMode is true when no key is resolvable", async () => {
    delete process.env.TMDB_API_KEY;
    delete process.env.DEMO_MODE;
    await expect(requestDemoMode()).resolves.toBe(true);
  });

  it("requestDemoMode honours an explicit DEMO_MODE=off", async () => {
    process.env.DEMO_MODE = "off";
    await expect(requestDemoMode()).resolves.toBe(false);
  });
});
