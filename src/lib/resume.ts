/**
 * Resume/progress store.
 *
 * Uses localStorage for instant reads/writes and — when DATABASE_URL is
 * configured on the server — syncs in the background via /api/resume so
 * "Continue Watching" carries over between TV, phone, and desktop.
 */
import type { ResumeEntry } from "@/lib/types";

const PREFIX = "nebula:resume:";
const INDEX_KEY = "nebula:resume:index";
let lastRemoteSyncAt = 0;

function safeParse<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeLocal(entry: ResumeEntry): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PREFIX + entry.movieId, JSON.stringify(entry));
    const index: number[] = safeParse<number[]>(window.localStorage.getItem(INDEX_KEY)) ?? [];
    const next = [entry.movieId, ...index.filter((id) => id !== entry.movieId)].slice(0, 30);
    window.localStorage.setItem(INDEX_KEY, JSON.stringify(next));
  } catch {
    /* storage full or unavailable */
  }
}

export function saveResume(entry: ResumeEntry): void {
  if (typeof window === "undefined") return;
  writeLocal(entry);

  // Throttle background DB sync to at most once every 5s per client
  const now = Date.now();
  if (now - lastRemoteSyncAt > 5000) {
    lastRemoteSyncAt = now;
    void fetch("/api/resume", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(entry),
      keepalive: true,
    }).catch(() => {});
  }
}

export function getResume(movieId: number): ResumeEntry | null {
  if (typeof window === "undefined") return null;
  return safeParse<ResumeEntry>(window.localStorage.getItem(PREFIX + movieId));
}

export function listResume(): ResumeEntry[] {
  if (typeof window === "undefined") return [];
  const index = safeParse<number[]>(window.localStorage.getItem(INDEX_KEY)) ?? [];
  const entries: ResumeEntry[] = [];
  for (const id of index) {
    const e = safeParse<ResumeEntry>(window.localStorage.getItem(PREFIX + id));
    if (e) entries.push(e);
  }
  return entries;
}

export async function syncResumeFromServer(): Promise<ResumeEntry[]> {
  if (typeof window === "undefined") return [];
  try {
    const res = await fetch("/api/resume", { cache: "no-store" });
    if (!res.ok) return listResume();
    const body = (await res.json()) as { entries?: ResumeEntry[]; synced?: boolean };
    if (!body.synced || !Array.isArray(body.entries)) return listResume();

    const local = new Map(listResume().map((e) => [e.movieId, e]));
    for (const remote of body.entries) {
      const existing = local.get(remote.movieId);
      if (!existing || remote.updatedAt > existing.updatedAt) {
        writeLocal(remote);
      }
    }
    return listResume();
  } catch {
    return listResume();
  }
}

export function clearResume(movieId: number): void {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(PREFIX + movieId);
  const index = safeParse<number[]>(window.localStorage.getItem(INDEX_KEY)) ?? [];
  window.localStorage.setItem(
    INDEX_KEY,
    JSON.stringify(index.filter((id) => id !== movieId))
  );
  void fetch(`/api/resume?movieId=${encodeURIComponent(String(movieId))}`, {
    method: "DELETE",
  }).catch(() => {});
}
