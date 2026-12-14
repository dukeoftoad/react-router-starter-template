/**
 * Server-side per-request user configuration resolution.
 *
 * Precedence per request:
 *   1. `x-nebula-config` header installed by `withRequestConfig` (API route
 *      handlers) — surfaced through AsyncLocalStorage.
 *   2. The raw incoming `x-nebula-config` header, read through next/headers
 *      `headers()`. This is what lets SERVER-RENDERED PAGES (movie / genre /
 *      home) see keys injected by the Cloudflare gateway: a browser
 *      navigating to /movie/<id> sends no custom header itself, but the
 *      gateway adds one before the page render reaches this code.
 *   3. `nb_ucfg` cookie (mirrors the user's saved keys so server-rendered
 *      pages and <video> stream requests — which cannot carry custom
 *      headers — receive the same configuration).
 *   4. Deployment environment (process.env) as the fallback layer, applied
 *      by the requestTmdbKey / requestTelegramConfigured helpers.
 *
 * User keys are only held in memory for the lifetime of the request; they are
 * never written to disk or logged.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  USER_CONFIG_COOKIE,
  USER_CONFIG_HEADER,
  decodeUserConfig,
  tgCredsComplete,
  type UserConfig,
} from "@/lib/userconfig";

const als = new AsyncLocalStorage<UserConfig>();

/** Extract and validate the header payload from a request. */
export function parseUserConfigHeader(req: Request): UserConfig | null {
  const raw = req.headers.get(USER_CONFIG_HEADER);
  return decodeUserConfig(raw);
}

/**
 * Extract and validate the `cfg` query parameter — the same encoded payload
 * as the header. This exists for clients that can neither send custom
 * headers nor store cookies (the bundled webOS IPK runs from file://, where
 * <video> stream requests carry the keys in the URL). The value is capped
 * and validated by decodeUserConfig; only endpoints that opt in
 * (withRequestConfig) accept it.
 */
export function parseUserConfigQuery(req: Request): UserConfig | null {
  try {
    const raw = new URL(req.url).searchParams.get("cfg");
    return decodeUserConfig(raw);
  } catch {
    return null;
  }
}

/**
 * Run `fn` with the request's user configuration (if any) installed as the
 * async-local context, so every nested call can resolve it without explicit
 * parameter threading. Precedence: header, then `cfg` query parameter.
 */
export async function withRequestConfig<T>(req: Request, fn: () => Promise<T>): Promise<T> {
  const cfg = parseUserConfigHeader(req) ?? parseUserConfigQuery(req);
  if (!cfg) return fn();
  return als.run(cfg, fn);
}

/** Async-local user config when set by withRequestConfig; null otherwise. */
function contextConfig(): UserConfig | null {
  const cfg = als.getStore();
  return cfg ?? null;
}

let cookiesModule: typeof import("next/headers") | null | undefined;
async function cookieConfig(): Promise<UserConfig | null> {
  if (cookiesModule === undefined) {
    try {
      cookiesModule = (await import("next/headers")) as typeof import("next/headers");
    } catch {
      cookiesModule = null;
    }
  }
  if (!cookiesModule) return null;
  try {
    const store = await cookiesModule.cookies();
    return decodeUserConfig(store.get(USER_CONFIG_COOKIE)?.value);
  } catch {
    // Outside a request scope (unit tests, isolated code paths).
    return null;
  }
}

let headersModule: typeof import("next/headers") | null | undefined;
async function incomingHeaderConfig(): Promise<UserConfig | null> {
  if (headersModule === undefined) {
    try {
      headersModule = (await import("next/headers")) as typeof import("next/headers");
    } catch {
      headersModule = null;
    }
  }
  if (!headersModule) return null;
  try {
    const h = await headersModule.headers();
    return decodeUserConfig(h.get(USER_CONFIG_HEADER));
  } catch {
    // Outside a request scope (unit tests, static prerender).
    return null;
  }
}

/**
 * Resolve the per-user configuration for the current request:
 * API-route context first, then the raw incoming header (gateway-injected
 * keys during server-side page renders), then the saved-keys cookie, and
 * null when the visitor has none (env fallback applies downstream).
 */
export async function resolveUserConfig(): Promise<UserConfig | null> {
  return contextConfig() ?? (await incomingHeaderConfig()) ?? (await cookieConfig());
}

/** Effective TMDB key for this request: user key first, then env. */
export async function requestTmdbKey(): Promise<string | null> {
  const cfg = await resolveUserConfig();
  const userKey = cfg?.tmdbApiKey?.trim();
  if (userKey) return userKey;
  return process.env.TMDB_API_KEY?.trim() || null;
}

/** Telegram credentials configured for this request (user or env)? */
export async function requestTelegramConfigured(): Promise<boolean> {
  const cfg = await resolveUserConfig();
  if (tgCredsComplete(cfg)) return true;
  return Boolean(
    process.env.TELEGRAM_API_ID?.trim() &&
      process.env.TELEGRAM_API_HASH?.trim() &&
      process.env.TELEGRAM_SESSION?.trim()
  );
}

/**
 * Demo mode for this request. An explicit DEMO_MODE env wins ("on" forces
 * demo, "off" forces the live catalog); the default "auto" is live whenever
 * either the user's or the deployment's TMDB key is present.
 */
export async function requestDemoMode(): Promise<boolean> {
  const mode = (process.env.DEMO_MODE ?? "auto").trim().toLowerCase();
  if (mode === "on") return true;
  if (mode === "off") return false;
  return (await requestTmdbKey()) === null;
}
