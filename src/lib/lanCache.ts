/**
 * Per-device LAN cache preference.
 *
 * The LAN cache proxy (see lan-cache/server.js) runs on a machine inside the
 * viewer's home network — a Raspberry Pi / PC / laptop with a pendrive, or a
 * Jio ONT router's USB share mounted on it. It caches streamed films so
 * replays, seeks and rewinds load over LAN instead of re-downloading from
 * Telegram, and keep playing when the internet drops. Because it is a
 * home-network box, its address is a per-device client setting
 * (localStorage), not a deployment secret.
 */
"use client";

const LS_KEY = "nebula-lan-cache";

export function getLanCacheUrl(): string {
  if (typeof window === "undefined") return "";
  try {
    return (window.localStorage.getItem(LS_KEY) ?? "").trim().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function setLanCacheUrl(url: string): void {
  if (typeof window === "undefined") return;
  try {
    const clean = url.trim().replace(/\/+$/, "");
    if (clean) window.localStorage.setItem(LS_KEY, clean);
    else window.localStorage.removeItem(LS_KEY);
  } catch {
    // Private mode / storage disabled: the setting just won't persist.
  }
}

/** Short-lived probe result so source switches don't re-ping every time. */
let probeMemo: { url: string; ok: boolean; at: number } | null = null;

export async function probeLanCache(url: string, force = false, timeoutMs = 3000): Promise<boolean> {
  if (!url) return false;
  if (!force && probeMemo && probeMemo.url === url && Date.now() - probeMemo.at < 60_000) {
    return probeMemo.ok;
  }
  const ok = await new Promise<boolean>((resolve) => {
    const done = (result: boolean) => {
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    fetch(`${url}/healthz`, { signal: AbortSignal.timeout(timeoutMs) })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => done(Boolean(body && body.ok === true)))
      .catch(() => done(false));
  });
  probeMemo = { url, ok, at: Date.now() };
  return ok;
}

/** Resolve the <video> src: via the LAN cache when enabled+reachable, else direct. */
export function resolveStreamSrc(token: string, cacheUrl: string, cacheOk: boolean): string {
  const path = `/api/stream/${encodeURIComponent(token)}`;
  return cacheUrl && cacheOk ? `${cacheUrl}${path}` : path;
}
