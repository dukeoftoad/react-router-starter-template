/**
 * Resolves a signed stream token to a concrete, playable byte source.
 */
import { Api } from "teleproto";
import type { StreamPayload } from "@/lib/stream/tokens";
import { cachePut, CACHE_LIMITS, getTelegramClient, telegramCache, tgCachePrefix } from "@/lib/telegram/client";
import { getEntity } from "@/lib/telegram/discovery";
const MESSAGE_TTL_MS = 10 * 60 * 1000;
export interface ResolvedSource {
  kind: "remote" | "telegram"; url?: string; message?: Api.Message; total: number; mime: string; fileName: string;
}
export class SourceUnavailableError extends Error {}
export async function resolveSource(payload: StreamPayload): Promise<ResolvedSource> {
  if (payload.k === "demo") {
    if (!payload.url || !/^https:\/\//.test(payload.url)) throw new SourceUnavailableError("Invalid demo source URL");
    return { kind: "remote", url: payload.url, total: payload.size, mime: "video/mp4", fileName: payload.name };
  }
  if (!payload.ch || typeof payload.msg !== "number") throw new SourceUnavailableError("Malformed telegram token");
  const client = await getTelegramClient();
  const cacheKey = `${await tgCachePrefix()}:${payload.ch}:${payload.msg}`;
  const cache = telegramCache();
  const hit = cache.messages?.get(cacheKey);
  let message: Api.Message;
  if (hit && hit.exp > Date.now()) {
    message = hit.message as Api.Message;
  } else {
    const entity = (await getEntity(payload.ch)) as Parameters<typeof client.getMessages>[0];
    const messages = await client.getMessages(entity, { ids: [payload.msg] });
    const m = messages[0];
    if (!m || !(m instanceof Api.Message)) throw new SourceUnavailableError("Message not found in Telegram chat");
    cachePut(cache.messages, cacheKey, { message: m, exp: Date.now() + MESSAGE_TTL_MS }, CACHE_LIMITS.messages);
    message = m;
  }
  const media = message.media;
  if (!(media instanceof Api.MessageMediaDocument) || !(media.document instanceof Api.Document)) {
    throw new SourceUnavailableError("Message no longer contains a video document");
  }
  const doc = media.document;
  const declaredMime = doc.mimeType ?? "";
  const extension = payload.name.toLowerCase().match(/\.(mp4|m4v|mkv|mov|webm|avi|mpeg|mpg)$/)?.[1];
  const fallbackMime: Record<string, string> = {
    mp4: "video/mp4", m4v: "video/x-m4v", mkv: "video/x-matroska",
    mov: "video/quicktime", webm: "video/webm", avi: "video/x-msvideo",
    mpeg: "video/mpeg", mpg: "video/mpeg",
  };
  if (!declaredMime.startsWith("video/") && !extension) {
    throw new SourceUnavailableError("Message is not a recognized video file");
  }
  const size = typeof doc.size === "number" ? doc.size : Number(doc.size?.toString?.() ?? 0);
  return {
    kind: "telegram", message, total: size,
    mime: declaredMime.startsWith("video/") ? declaredMime : fallbackMime[extension ?? ""] ?? "video/mp4",
    fileName: payload.name,
  };
}
