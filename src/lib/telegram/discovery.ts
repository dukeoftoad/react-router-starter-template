/**
 * Telegram media discovery.
 *
 * Searches the operator's configured channels for video documents matching a
 * movie title, parses release filenames, scores matches and returns signed
 * stream tokens. Only channels the account can already read are queried —
 * Nebula never joins or bypasses anything.
 */
import { Api } from "teleproto";
import bigInt from "big-integer";
import type { MediaSource } from "@/lib/types";
import { signToken } from "@/lib/stream/tokens";
import { parseFileName, titleMatchScore, yearBonus } from "@/lib/normalize";
import {
  cachePut,
  CACHE_LIMITS,
  formatTelegramError,
  getTelegramClient,
  isSessionInvalidatedError,
  resetTelegramClient,
  telegramCache,
  tgCachePrefix,
} from "@/lib/telegram/client";
import { getChannelsAsync } from "@/lib/settings";

const ENTITY_TTL_MS = 10 * 60 * 1000;
// Matches are scored and the best 12 are returned; 40 server-side search hits
// cover that comfortably while keeping the per-request CPU (MTProto decrypt of
// every candidate message) well under the Workers resource ceiling.
const SEARCH_LIMIT = 40;

export interface DiscoveryResult {
  sources: MediaSource[];
  errors: string[];
}

interface VideoDoc {
  messageId: number;
  fileName: string;
  sizeBytes: number;
  mime: string;
  width: number | null;
  height: number | null;
}

/** Resolve (and cache) a channel entity. Accepts @username, username, or numeric id. */
export async function getEntity(channelRef: string): Promise<unknown> {
  const cache = telegramCache();
  const key = `${await tgCachePrefix()}:${channelRef.toLowerCase()}`;
  const hit = cache.entities?.get(key);
  if (hit && hit.exp > Date.now()) return hit.entity;

  const client = await getTelegramClient();
  const entity = await client.getEntity(
    /^-?\d+$/.test(channelRef) ? bigInt(channelRef) : channelRef.replace(/^@/, "")
  );
  cachePut(cache.entities, key, { entity, exp: Date.now() + ENTITY_TTL_MS }, CACHE_LIMITS.entities);
  return entity;
}

function extractVideoDoc(message: Api.Message): VideoDoc | null {
  const media = message.media;
  if (!(media instanceof Api.MessageMediaDocument)) return null;
  const doc = media.document;
  if (!(doc instanceof Api.Document)) return null;
  const mime = doc.mimeType ?? "";
  if (!mime.startsWith("video/")) return null;

  let fileName = `document_${doc.id.toString()}.mp4`;
  let width: number | null = null;
  let height: number | null = null;

  for (const attr of doc.attributes ?? []) {
    if (attr instanceof Api.DocumentAttributeFilename) {
      fileName = attr.fileName;
    } else if (attr instanceof Api.DocumentAttributeVideo) {
      width = attr.w ?? null;
      height = attr.h ?? null;
    }
  }

  const size =
    typeof doc.size === "number" ? doc.size : Number(doc.size?.toString?.() ?? 0);

  return { messageId: message.id, fileName, sizeBytes: size, mime, width, height };
}

/**
 * Search every configured channel for video files matching a movie.
 * Returns best matches first, each carrying a signed stream token.
 */
export async function findMovieSources(
  title: string,
  year: number | null
): Promise<DiscoveryResult> {
  const channels = await getChannelsAsync();
  if (channels.length === 0) {
    return { sources: [], errors: ["No channels configured"] };
  }
  const client = await getTelegramClient();
  const errors: string[] = [];
  const candidates: { doc: VideoDoc; channel: string; score: number }[] = [];

  for (const channel of channels) {
    try {
      const entity = (await getEntity(channel)) as Parameters<typeof client.iterMessages>[0];
      for await (const message of client.iterMessages(entity, {
        search: title,
        limit: SEARCH_LIMIT,
        filter: new Api.InputMessagesFilterVideo(),
      })) {
        const doc = extractVideoDoc(message);
        if (!doc) continue;
        const parsed = parseFileName(doc.fileName);
        const score =
          titleMatchScore(parsed.title, title) +
          yearBonus(parsed.year, year) +
          (doc.height != null ? (doc.height >= 2000 ? 0.1 : 0) : 0);
        if (score < 0.6) continue;
        candidates.push({ doc, channel, score });
      }
    } catch (err) {
      if (isSessionInvalidatedError(err)) {
        await resetTelegramClient();
        errors.push(formatTelegramError(err));
        break;
      }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${channel}: ${msg}`);
    }
  }

  candidates.sort((a, b) => b.score - a.score || b.doc.sizeBytes - a.doc.sizeBytes);

  const sources: MediaSource[] = candidates.slice(0, 12).map(({ doc, channel }) => {
    const parsed = parseFileName(doc.fileName);
    return {
      token: signToken({
        k: "tg",
        ch: channel,
        msg: doc.messageId,
        name: doc.fileName,
        size: doc.sizeBytes,
      }),
      label: parsed.title || doc.fileName,
      quality: doc.height != null ? qualityFromHeight(doc.height) : parsed.quality,
      codec: parsed.codec,
      sizeBytes: doc.sizeBytes,
      channel: channel.replace(/^@/, ""),
      kind: "tg" as const,
      fileName: doc.fileName,
    };
  });

  return { sources, errors };
}

function qualityFromHeight(h: number): string {
  if (h >= 2000) return "4K UHD";
  if (h >= 1400) return "1440p";
  if (h >= 1000) return "1080p";
  if (h >= 700) return "720p";
  return "SD";
}
