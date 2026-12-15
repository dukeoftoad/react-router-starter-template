/**
 * Resolves a catalog movie into playable Telegram and demo media sources.
 */
import { json, guard } from "@/lib/api";
export { corsOptions as OPTIONS } from "@/lib/api";
import { withRequestConfig, requestDemoMode, requestTelegramConfigured } from "@/lib/reqctx";
import { getChannelsAsync, getTelegramSearchBotAsync } from "@/lib/settings";
import { findMovieSources } from "@/lib/telegram/discovery";
import { debugBotSearchReply, searchWithTelegramBot } from "@/lib/telegram/bot-search";
import {
  cachePut,
  CACHE_LIMITS,
  formatTelegramError,
  isSessionInvalidatedError,
  resetTelegramClient,
  telegramCache,
  tgCachePrefix,
  withTelegramLock,
} from "@/lib/telegram/client";
import { DEMO_FILMS } from "@/lib/demo/catalog";
import { signToken } from "@/lib/stream/tokens";
import type { MediaSource } from "@/lib/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const SOURCES_TTL_MS = 5 * 60 * 1000;

export async function GET(req: Request) {
  const blocked = guard(req);
  if (blocked) return blocked;
  return withRequestConfig(req, async () => {
  const url = new URL(req.url);
  const movieId = Number(url.searchParams.get("movieId") ?? "");
  const title = (url.searchParams.get("title") ?? "").trim();
  const yearRaw = url.searchParams.get("year");
  const year = yearRaw && /^\d{4}$/.test(yearRaw) ? Number(yearRaw) : null;
  const demoFilm = DEMO_FILMS.find((f) => f.id === movieId);
  if (demoFilm) {
    const sources: MediaSource[] = demoFilm.sources.map((s) => ({
      token: signToken({ k: "demo", url: s.url, name: s.label, size: s.sizeBytes }),
      label: s.label, quality: s.quality, codec: s.codec, sizeBytes: s.sizeBytes,
      channel: null, kind: "demo", fileName: s.label, note: s.note,
    }));
    return json({ sources });
  }
  if (await requestDemoMode()) {
    return json({ sources: [], note: "Demo Mode: only the built-in open movies are streamable. Enter your own API keys in Settings \u2192 Your API keys (or configure TMDB/Telegram on the server) to enable your catalog and sources." });
  }
  if (!title) return json({ sources: [], note: "Missing movie title." });
  if (!(await requestTelegramConfigured())) {
    return json({ sources: [], note: "Telegram is not configured. Enter your own Telegram keys in Settings \u2192 Your API keys, or set TELEGRAM_API_ID, TELEGRAM_API_HASH and TELEGRAM_SESSION on the server." });
  }

  const cacheKey = `${await tgCachePrefix()}:${movieId}:${title.toLowerCase()}:${year ?? ""}`;
  const cache = telegramCache();
  const cached = cache.sources?.get(cacheKey);
  if (cached && cached.exp > Date.now()) {
    return json({ sources: cached.sources as MediaSource[], note: cached.note });
  }

  const [channels, searchBot] = await Promise.all([getChannelsAsync(), getTelegramSearchBotAsync()]);
  if (channels.length === 0 && !searchBot) {
    return json({ sources: [], note: "No Telegram sources configured. Add channels or configure a Telegram search bot in Settings." });
  }

  // ?debug=1: return a verbatim snapshot of the bot's reply window instead of
  // sources — diagnoses bot-flow mismatches (edits of old results, anti-spam
  // texts, slow pagination) from the API instead of guesswork.
  // ?debug=ping: no Telegram calls at all — proves the branch and JSON
  // serialization work when a full snapshot misbehaves.
  const debugParam = url.searchParams.get("debug");
  if (debugParam) {
    if (debugParam === "ping") return json({ debug: "ping", query: title });
    const botQuery = year ? `${title} ${year}` : title;
    try {
      const snapshot = await withTelegramLock(() => debugBotSearchReply(botQuery));
      return json({ debug: snapshot });
    } catch (err) {
      if (isSessionInvalidatedError(err)) await resetTelegramClient();
      return json({ debug: null, error: formatTelegramError(err) }, { status: 502 });
    }
  }

  const { sources, errors } = await withTelegramLock(async () => {
    const collectedSources: MediaSource[] = [];
    const collectedErrors: string[] = [];

    if (channels.length) {
      try {
        const result = await findMovieSources(title, year);
        collectedSources.push(...result.sources);
        if (result.errors.length) collectedErrors.push(...result.errors.slice(0, 2));
      } catch (err) {
        if (isSessionInvalidatedError(err)) await resetTelegramClient();
        collectedErrors.push(formatTelegramError(err));
      }
    }

    const sessionDead = collectedErrors.some((e) => isSessionInvalidatedError(e));
    if (searchBot && !sessionDead) {
      const botQuery = year ? `${title} ${year}` : title;
      try {
        const botSources = await searchWithTelegramBot(botQuery);
        collectedSources.push(...botSources);
      } catch (err) {
        if (isSessionInvalidatedError(err)) await resetTelegramClient();
        collectedErrors.push(formatTelegramError(err));
      }
    }

    return { sources: collectedSources, errors: collectedErrors };
  });

  // Deduplicate sources (by fileName + sizeBytes) and errors.
  const seen = new Set<string>();
  const uniqueSources = sources.filter((s) => {
    const key = `${s.fileName.toLowerCase()}:${s.sizeBytes}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // Prioritize MP4/M4V sources first (native seek + AAC audio on LG webOS 4.x TVs).
  uniqueSources.sort((a, b) => {
    const aMp4 = /\.(mp4|m4v)(\?|$)/i.test(a.fileName) ? 1 : 0;
    const bMp4 = /\.(mp4|m4v)(\?|$)/i.test(b.fileName) ? 1 : 0;
    return bMp4 - aMp4;
  });
  const uniqueErrors = Array.from(new Set(errors));
  const note = uniqueSources.length
    ? uniqueErrors.length ? "Some Telegram sources could not be searched: " + uniqueErrors.slice(0, 2).join("; ") : undefined
    : uniqueErrors.length ? uniqueErrors.slice(0, 2).join("; ") : "No matching video found.";

  if (uniqueSources.length > 0 && uniqueErrors.length === 0) {
    cachePut(cache.sources, cacheKey, { sources: uniqueSources, note, exp: Date.now() + SOURCES_TTL_MS }, CACHE_LIMITS.sources);
  }

  return json({ sources: uniqueSources, note });
  });
}
