/**
 * Client-side per-user API key store.
 *
 * Keys are stored per user, per device in localStorage and mirrored into the
 * `nb_ucfg` cookie so that server-rendered pages and <video> stream requests
 * (which cannot attach custom headers) receive them with every navigation.
 * `apiFetch` additionally sends them as the `x-nebula-config` header on API
 * calls. Keys never leave the user's device except to this site's own server.
 */
import {
  encodeUserConfig,
  hasAnyUserKey,
  tgCredsComplete,
  USER_CONFIG_COOKIE,
  type UserConfig,
} from "@/lib/userconfig";

const STORAGE_KEY = "nebula.userConfig.v1";

export type { UserConfig };

export function loadUserConfig(): UserConfig | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as UserConfig;
    return hasAnyUserKey(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Persist to localStorage and mirror into the cookie for server rendering. */
export function saveUserConfig(cfg: UserConfig): void {
  const trimmed: UserConfig = {
    tmdbApiKey: cfg.tmdbApiKey?.trim() || undefined,
    telegramApiId: cfg.telegramApiId || undefined,
    telegramApiHash: cfg.telegramApiHash?.trim() || undefined,
    telegramSession: cfg.telegramSession?.trim() || undefined,
    telegramChannels:
      cfg.telegramChannels && cfg.telegramChannels.length ? cfg.telegramChannels : undefined,
    telegramSearchBot: cfg.telegramSearchBot?.trim() || null,
  };
  if (hasAnyUserKey(trimmed)) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
    writeUserConfigCookie(trimmed);
  } else {
    clearUserConfig();
  }
}

export function clearUserConfig(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Private browsing or blocked storage — cookie removal still applies.
  }
  writeUserConfigCookie(null);
}

function writeUserConfigCookie(cfg: UserConfig | null): void {
  try {
    const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
    if (cfg) {
      document.cookie = `${USER_CONFIG_COOKIE}=${encodeUserConfig(cfg)}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
    } else {
      document.cookie = `${USER_CONFIG_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
    }
  } catch {
    // Cookie writes may fail on some TV browsers; the header path still works
    // for client-side fetches.
  }
}

export function hasUserKeys(): boolean {
  return hasAnyUserKey(loadUserConfig());
}

export function userConfigHeaders(): Record<string, string> {
  const cfg = loadUserConfig();
  if (!cfg || !hasAnyUserKey(cfg)) return {};
  return { "x-nebula-config": encodeUserConfig(cfg) };
}

/** fetch() wrapper that attaches the user's saved API keys. */
export async function apiFetch(url: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  for (const [k, v] of Object.entries(userConfigHeaders())) {
    headers.set(k, v);
  }
  return fetch(url, { ...init, headers });
}

export { tgCredsComplete };
