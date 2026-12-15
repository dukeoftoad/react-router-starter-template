/**
 * Telegram MTProto client (teleproto) with per-credential caching.
 *
 * A visitor may supply their own Telegram credentials (Settings →
 * "Your API keys"); those take precedence over the deployment env. Clients
 * are cached per credential set, so each user's session stays on its own
 * connection and per-user caches are never crossed.
 *
 * Warm instances can outlive their Telegram socket. Always verify the cached
 * transport before returning it, reconnect stale instances, serialize
 * discovery RPCs to avoid concurrent-session invalidation, and clear poisoned
 * clients immediately when Telegram revokes or drops a session.
 */
import crypto from "node:crypto";
import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { Logger } from "teleproto/extensions";
import { resolveUserConfig } from "@/lib/reqctx";

export class TelegramNotConfiguredError extends Error {
  constructor() {
    super(
      "Telegram is not configured. Enter your own Telegram keys in Settings → Your API keys, " +
        "or set TELEGRAM_API_ID, TELEGRAM_API_HASH and TELEGRAM_SESSION on the server."
    );
    this.name = "TelegramNotConfiguredError";
  }
}

interface CachedSources {
  sources: unknown[];
  note?: string;
  exp: number;
}

// Cached MTProto clients are recycled after this many uses. An isolate that
// served several streams can develop a degraded transport (CPU-throttled
// SessionLink tick loop, wedged socket) that fails with workerd resource
// errors; recycling proactively hands each later request a fresh connection.
const MAX_CLIENT_USES = 5;

/**
 * Bounds a cache so a long-lived isolate cannot grow past its memory ceiling
 * (crossing it kills the isolate with Cloudflare 1102 and every later request
 * it serves). Evicts expired entries first, then the oldest.
 */
function boundCache<T extends { exp: number }>(map: Map<string, T> | undefined, max: number): void {
  if (!map) return;
  if (map.size <= max) return;
  const now = Date.now();
  for (const [key, value] of map) {
    if (map.size <= max) break;
    if (value.exp <= now) map.delete(key);
  }
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Bounds a cache after a set — exported for every cache writer. */
export function cachePut<T extends { exp: number }>(map: Map<string, T> | undefined, key: string, value: T, max: number): void {
  if (!map) return;
  map.set(key, value);
  boundCache(map, max);
}
/** Cache ceilings (entries). Small on purpose: isolate memory is the hard wall. */
export const CACHE_LIMITS = {
  entities: 30,
  messages: 60,
  sources: 20,
  mkvHeaders: 6,
} as const;

interface Cache {
  clients?: Map<string, TelegramClient>;
  connecting?: Map<string, Promise<TelegramClient>>;
  /** Uses since creation per cached client, keyed like `clients`. */
  clientUses?: Map<string, number>;
  rpcQueue?: Promise<unknown>;
  entities?: Map<string, { entity: unknown; exp: number }>;
  messages?: Map<string, { message: unknown; exp: number }>;
  sources?: Map<string, CachedSources>;
  mkvHeaders?: Map<string, { hdrEnd: number; buf: Uint8Array; exp: number }>;
}

const g = globalThis as unknown as { __nbTg?: Cache };
const cache: Cache = (g.__nbTg ??= {
  clients: new Map(),
  connecting: new Map(),
  clientUses: new Map(),
  entities: new Map(),
  messages: new Map(),
  sources: new Map(),
  mkvHeaders: new Map(),
});

export interface TgCreds {
  apiId: number;
  apiHash: string;
  session: string;
}

/**
 * Effective credentials for the current request: the user's own keys when
 * complete, otherwise the deployment env. Null when neither is usable.
 */
export async function effectiveTelegramCreds(): Promise<TgCreds | null> {
  const cfg = await resolveUserConfig();
  if (
    cfg &&
    typeof cfg.telegramApiId === "number" &&
    Number.isInteger(cfg.telegramApiId) &&
    cfg.telegramApiId > 0 &&
    cfg.telegramApiHash &&
    cfg.telegramSession
  ) {
    return {
      apiId: cfg.telegramApiId,
      apiHash: cfg.telegramApiHash,
      session: cfg.telegramSession,
    };
  }
  const envApiId = Number(process.env.TELEGRAM_API_ID);
  const envApiHash = process.env.TELEGRAM_API_HASH?.trim();
  const envSession = process.env.TELEGRAM_SESSION?.trim();
  if (Number.isInteger(envApiId) && envApiId > 0 && envApiHash && envSession) {
    return { apiId: envApiId, apiHash: envApiHash, session: envSession };
  }
  return null;
}

/** Stable cache key for a credential set (never exposes the raw secret). */
export function telegramCredsKey(creds: TgCreds): string {
  return crypto
    .createHash("sha256")
    .update(`${creds.apiId}|${creds.apiHash}|${creds.session}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Cache-key prefix for per-user entries (entities, messages, sources) so
 * different users never read each other's cached Telegram data. Empty string
 * for the deployment env credential set.
 */
export async function tgCachePrefix(): Promise<string> {
  const creds = await effectiveTelegramCreds();
  if (!creds) return "";
  const isEnv =
    Number(process.env.TELEGRAM_API_ID) === creds.apiId &&
    (process.env.TELEGRAM_API_HASH?.trim() ?? "") === creds.apiHash &&
    (process.env.TELEGRAM_SESSION?.trim() ?? "") === creds.session;
  return isEnv ? "" : `u${telegramCredsKey(creds)}`;
}

export function isSessionInvalidatedError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  return (
    msg.includes("concurrent usage") ||
    msg.includes("invalidated by the server") ||
    msg.includes("auth_key_unregistered") ||
    // teleproto surfaces the RPC description text, not the error code, so
    // AUTH_KEY_UNREGISTERED reaches us as "The specified authorization key
    // is not registered in the system (for example, a PFS temporary key
    // has expired)". Match the human wording as well, or the wedged client
    // never gets reset and every later request keeps failing.
    msg.includes("key is not registered in the system") ||
    msg.includes("auth_key_duplicated") ||
    msg.includes("authorization key was used twice") ||
    msg.includes("auth_key_invalid") ||
    msg.includes("session_revoked") ||
    msg.includes("session_expired") ||
    msg.includes("user_deactivated")
  );
}

export function formatTelegramError(err: unknown): string {
  if (isSessionInvalidatedError(err)) {
    return (
      "Telegram rejected this session: it was revoked, expired, or its authorization key is no " +
      "longer registered. This usually happens when the same TELEGRAM_SESSION string is used by " +
      "two active backends at once. Generate a fresh session (npm run session, or Settings → Your API keys), " +
      "save it in exactly one active backend, then retry."
    );
  }
  return err instanceof Error ? err.message : String(err ?? "Telegram request failed.");
}

/**
 * Transport-level failures worth one silent retry with a recycled client:
 * wedged sockets, workerd resource aborts and generic connection resets. An
 * isolate that just served several streams can throw these once and then
 * work perfectly after the connection is rebuilt.
 */
export function isTransientTransportError(err: unknown): boolean {
  if (err instanceof TelegramNotConfiguredError) return false;
  if (isSessionInvalidatedError(err)) return false;
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  return (
    msg.includes("connection") ||
    msg.includes("transport") ||
    msg.includes("socket") ||
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("aborted") ||
    msg.includes("exceeded") ||
    msg.includes("resource") ||
    msg.includes("network") ||
    msg.includes("reset") ||
    msg.includes("eof") ||
    msg.includes("disconnected")
  );
}

/** Reset the current credential set's client (all clients when unknown). */
export async function resetTelegramClient(): Promise<void> {
  const creds = await effectiveTelegramCreds();
  const key = creds ? telegramCredsKey(creds) : null;
  const existing = key ? cache.clients?.get(key) : undefined;
  if (key) {
    cache.clients?.delete(key);
    cache.connecting?.delete(key);
    cache.clientUses?.delete(key);
  } else {
    cache.clients?.clear();
    cache.connecting?.clear();
    cache.clientUses?.clear();
  }
  cache.entities?.clear();
  cache.messages?.clear();
  if (existing) {
    try {
      await existing.disconnect();
    } catch {
      // Transport may already be closed.
    }
  }
}

/**
 * Serialize high-level Telegram RPC jobs (discovery / bot search) on this instance
 * so parallel requests do not race InvokeWithLayer or open duplicate connections.
 */
export function withTelegramLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = cache.rpcQueue ?? Promise.resolve();
  const next = prev.then(fn, fn);
  cache.rpcQueue = next.catch(() => undefined);
  return next;
}

function createClient(creds: TgCreds): TelegramClient {
  const session = new StringSession(creds.session.trim());
  const logger = new Logger("error" as unknown as ConstructorParameters<typeof Logger>[0]);

  return new TelegramClient(session, creds.apiId, creds.apiHash, {
    connectionRetries: 4,
    reconnectRetries: 6,
    retryDelay: 1000,
    timeout: 20,
    baseLogger: logger,
    autoReconnect: true,
    downloadRetries: 5,
    // Close pooled download sessions soon after they go idle. Worker isolates
    // are short-lived; each open session runs a 1s-interval read/write tick
    // loop (SessionLink) whose cost adds up across streams on one isolate.
    // The default (300s) keeps dead-weight sockets and timers alive far past
    // the isolate's useful life.
    downloadPool: { idleTimeoutMs: 15_000 },
  });
}

export async function getTelegramClient(): Promise<TelegramClient> {
  const creds = await effectiveTelegramCreds();
  if (!creds) {
    throw new TelegramNotConfiguredError();
  }
  const key = telegramCredsKey(creds);
  const pending = cache.connecting?.get(key);
  if (pending) return pending;

  const job = (async () => {
    const existing = cache.clients?.get(key);
    if (existing) {
      // Proactive recycle: a client that has served many streams carries a
      // battle-worn transport; replace it before workerd's resource limits
      // start rejecting requests on this isolate.
      const uses = (cache.clientUses?.get(key) ?? 0) + 1;
      cache.clientUses?.set(key, uses);
      if (uses > MAX_CLIENT_USES) {
        cache.clients?.delete(key);
        cache.clientUses?.delete(key);
        void existing.disconnect().catch(() => undefined);
      } else {
        if (existing.connected) return existing;

        try {
          const reconnected = await existing.connect();
          if (reconnected && existing.connected) return existing;
        } catch (err) {
          console.warn(
            "[nebula] Telegram transport reconnect failed; creating a fresh client:",
            err instanceof Error ? err.message : String(err)
          );
        }

        cache.clients?.delete(key);
        try {
          await existing.disconnect();
        } catch {
          // Transport may already be closed.
        }
      }
    }

    const client = createClient(creds);
    const connected = await client.connect();
    if (!connected || !client.connected) {
      try {
        await client.disconnect();
      } catch {
        // Preserve the connection failure as the useful error.
      }
      throw new Error("Could not establish a Telegram connection. Please retry.");
    }

    cache.clients?.set(key, client);
    cache.clientUses?.set(key, 1);
    return client;
  })();

  cache.connecting?.set(key, job);
  job
    .finally(() => {
      if (cache.connecting?.get(key) === job) cache.connecting?.delete(key);
    })
    .catch(() => {
      // The caller receives the original rejection.
    });

  return job;
}

export function telegramCache(): Cache {
  return cache;
}
