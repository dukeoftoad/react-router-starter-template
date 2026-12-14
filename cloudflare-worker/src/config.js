/**
 * Wire-format helpers for the Nebula Cloudflare Worker gateway.
 *
 * Mirrors src/lib/userconfig.ts in the main app: the same base64url JSON
 * payload the website/TV clients send as `x-nebula-config` is built here
 * from Worker secrets and injected server-side, so no client ever holds
 * the API keys.
 *
 * Pure functions only (no Workers-specific APIs) so they are unit-testable
 * with the repo's vitest suite (tests/gatewayConfig.test.ts).
 */

const USER_CONFIG_HEADER = "x-nebula-config";
/** Mirror of USER_CONFIG_MAX_ENCODED in src/lib/userconfig.ts. */
const USER_CONFIG_MAX_ENCODED = 6000;

/**
 * Encode a user config into the exact wire format the Nebula backend
 * expects: base64url (no padding) of the canonical JSON object.
 */
export function encodeUserConfigWire(cfg) {
  const wire = {
    tmdbApiKey: cfg.tmdbApiKey || "",
    telegramApiId: cfg.telegramApiId || 0,
    telegramApiHash: cfg.telegramApiHash || "",
    telegramSession: cfg.telegramSession || "",
    telegramChannels: cfg.telegramChannels || [],
    telegramSearchBot: cfg.telegramSearchBot || "",
  };
  const json = JSON.stringify(wire);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Build the user config from Worker secret environment variables. Returns
 * null when nothing is configured (the gateway then proxies transparently
 * and the backend falls back to its own environment).
 *
 * Secrets:
 *   TMDB_API_KEY          — free key from themoviedb.org
 *   TELEGRAM_API_ID       — my.telegram.org → API development tools (digits)
 *   TELEGRAM_API_HASH     — my.telegram.org → API development tools
 *   TELEGRAM_SESSION      — `npm run session` generator output
 *   TELEGRAM_CHANNELS     — optional, comma-separated channel usernames/ids
 *   TELEGRAM_SEARCH_BOT   — optional bot username
 */
export function buildUserConfigFromEnv(env) {
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : "");
  const cfg = {
    tmdbApiKey: str(env.TMDB_API_KEY),
    telegramApiId: str(env.TELEGRAM_API_ID),
    telegramApiHash: str(env.TELEGRAM_API_HASH),
    telegramSession: str(env.TELEGRAM_SESSION),
    telegramChannels: [],
    telegramSearchBot: str(env.TELEGRAM_SEARCH_BOT).replace(/^@/, ""),
  };
  const rawChannels = str(env.TELEGRAM_CHANNELS);
  if (rawChannels) {
    for (const part of rawChannels.split(",")) {
      const c = part.trim().replace(/^@/, "");
      if (c && cfg.telegramChannels.length < 50) cfg.telegramChannels.push(c);
    }
  }
  const hasKeys = Boolean(
    cfg.tmdbApiKey ||
      (cfg.telegramApiId && cfg.telegramApiHash && cfg.telegramSession) ||
      cfg.telegramChannels.length ||
      cfg.telegramSearchBot
  );
  if (!hasKeys) return null;
  return { ...cfg, telegramApiId: /^\d+$/.test(cfg.telegramApiId) ? Number(cfg.telegramApiId) : 0 };
}

export { USER_CONFIG_HEADER, USER_CONFIG_MAX_ENCODED };
