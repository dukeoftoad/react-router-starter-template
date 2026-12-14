/**
 * Shared, isomorphic per-user configuration (client-stored API keys).
 *
 * A user can bring their own TMDB / Telegram credentials instead of relying on
 * deployment env vars: they are stored per user, per device (browser
 * localStorage mirrored into a cookie so server-rendered pages receive them
 * too), and sent to the server on every request via the `x-nebula-config`
 * header. The server reads them (header first, cookie fallback), resolves the
 * effective configuration per request, and never persists them server-side.
 *
 * This module must stay dependency-free and safe to import from client code,
 * server code and unit tests.
 */

export const USER_CONFIG_HEADER = "x-nebula-config";
export const USER_CONFIG_COOKIE = "nb_ucfg";

/** Max accepted encoded size (base64url chars) — guards abusive headers. */
export const USER_CONFIG_MAX_ENCODED = 6000;

export interface UserConfig {
  tmdbApiKey?: string;
  telegramApiId?: number;
  telegramApiHash?: string;
  telegramSession?: string;
  telegramChannels?: string[];
  telegramSearchBot?: string | null;
}

function b64urlEncode(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(raw: string): string {
  const padded = raw.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** Validate and normalize a decoded user config object. Returns null when unusable. */
export function normalizeUserConfig(value: unknown): UserConfig | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const str = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim() : undefined;

  const apiIdRaw = raw.telegramApiId;
  let telegramApiId: number | undefined;
  if (typeof apiIdRaw === "number" && Number.isInteger(apiIdRaw) && apiIdRaw > 0) {
    telegramApiId = apiIdRaw;
  } else if (typeof apiIdRaw === "string" && /^\d+$/.test(apiIdRaw.trim())) {
    telegramApiId = Number(apiIdRaw.trim());
  }

  const channels = Array.isArray(raw.telegramChannels)
    ? raw.telegramChannels
        .filter((c): c is string => typeof c === "string" && Boolean(c.trim()))
        .map((c) => c.trim().replace(/^@/, ""))
        .filter(Boolean)
        .slice(0, 50)
    : undefined;

  const searchBotRaw = raw.telegramSearchBot;
  const telegramSearchBot =
    typeof searchBotRaw === "string" && searchBotRaw.trim()
      ? searchBotRaw.trim().replace(/^@/, "")
      : null;

  const cfg: UserConfig = {
    tmdbApiKey: str(raw.tmdbApiKey),
    telegramApiId,
    telegramApiHash: str(raw.telegramApiHash),
    telegramSession: str(raw.telegramSession),
    telegramChannels: channels && channels.length > 0 ? channels : undefined,
    telegramSearchBot: telegramSearchBot ?? undefined,
  };

  if (!hasAnyUserKey(cfg)) return null;
  return cfg;
}

export function encodeUserConfig(cfg: UserConfig): string {
  const json = JSON.stringify({
    tmdbApiKey: cfg.tmdbApiKey ?? "",
    telegramApiId: cfg.telegramApiId ?? 0,
    telegramApiHash: cfg.telegramApiHash ?? "",
    telegramSession: cfg.telegramSession ?? "",
    telegramChannels: cfg.telegramChannels ?? [],
    telegramSearchBot: cfg.telegramSearchBot ?? "",
  });
  return b64urlEncode(json);
}

export function decodeUserConfig(encoded: string | null | undefined): UserConfig | null {
  if (!encoded || typeof encoded !== "string") return null;
  const raw = encoded.trim();
  if (!raw || raw.length > USER_CONFIG_MAX_ENCODED) return null;
  try {
    return normalizeUserConfig(JSON.parse(b64urlDecode(raw)));
  } catch {
    return null;
  }
}

export function hasAnyUserKey(cfg: UserConfig | null | undefined): boolean {
  return Boolean(
    cfg &&
      (cfg.tmdbApiKey ||
        (cfg.telegramApiId && cfg.telegramApiHash && cfg.telegramSession) ||
        (cfg.telegramChannels && cfg.telegramChannels.length) ||
        cfg.telegramSearchBot)
  );
}

export function tgCredsComplete(cfg: UserConfig | null | undefined): boolean {
  return Boolean(
    cfg &&
      typeof cfg.telegramApiId === "number" &&
      Number.isInteger(cfg.telegramApiId) &&
      cfg.telegramApiId > 0 &&
      cfg.telegramApiHash &&
      cfg.telegramSession
  );
}
