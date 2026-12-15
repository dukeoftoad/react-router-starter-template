/**
 * Generic user-account integration for Telegram movie search bots.
 * Search results are either actual documents or short-lived callback selections.
 */
import crypto from "node:crypto";
import bigInt from "big-integer";
import { Api } from "teleproto";
import type { MediaSource } from "@/lib/types";
import { appSecret } from "@/lib/env";
import { getTelegramClient } from "@/lib/telegram/client";
import { getEntity } from "@/lib/telegram/discovery";
import { signToken } from "@/lib/stream/tokens";
import { parseFileName, titleMatchScore } from "@/lib/normalize";
import { getTelegramSearchBotAsync } from "@/lib/settings";

const SEARCH_WAIT_MS = 14_000;
const FILE_WAIT_MS = 42_000;
// Worker isolates die with Cloudflare 1101/1102 when a single request burns
// too much CPU. The bot's replies are always the newest messages in the chat,
// so a smaller per-poll window (fewer MTProto decryptions per request) with a
// slightly slower cadence finds the same replies at a fraction of the cost.
const POLL_MS = 900;
// The file-wait loop runs up to FILE_WAIT_MS inside a single request. Workers cap
// subrequests per invocation (50 on the free plan), so it polls far less often and
// reads fewer messages per poll than the search loop.
const FILE_POLL_MS = 2_200;
const FILE_POLL_LIMIT = 12;
// Poll window for every loop on this isolate (see CPU note above).
const HISTORY_LIMIT = 20;
// Once a Start/deep-link step engages, the file bot usually has to PREPARE the
// video (catalog lookup, copy) before sending it. Give that flow a longer
// window and a slower cadence: 75s / 3.2s ≈ 23 polls + the fixed steps stays
// safely under the 50-subrequest free-plan cap.
const FILE_WAIT_START_MS = 45_000;
const FILE_POLL_START_MS = 3_200;
const RESULT_TTL_SEC = 5 * 60;

interface BotStartLink { bot: string; startParam: string; }
interface BotSelection {
  v: 1;
  bot: string;
  messageId: number;
  action: "callback" | "start";
  data?: string;
  startBot?: string;
  startParam?: string;
  label: string;
  sizeBytes: number;
  /** Epoch SECONDS: first selection attempt started at/after this — used by
   * resumed (pending) selections so a file delivered by an earlier attempt
   * still counts as the answer. */
  since?: number;
  exp: number;
}

/** Select wait exceeded without a file; carries the step trace for the UI. */
export class BotFileTimeoutError extends Error {
  constructor(message: string, readonly trace: string) {
    super(message);
    this.name = "BotFileTimeoutError";
  }
}
interface BotButtonAction { text: string; data?: Buffer; startLink?: BotStartLink; }
interface BotDocument { messageId: number; name: string; size: number; mime: string; height: number | null; }
function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
function encode(value: Buffer | Uint8Array | string): string { return Buffer.from(value).toString("base64url"); }

// Exported for tests: token round-trips (sign → verify → pending re-sign).
export function signSelection(payload: Omit<BotSelection, "v" | "exp">): string {
  const body = encode(JSON.stringify({ v: 1, ...payload, exp: Math.floor(Date.now() / 1000) + RESULT_TTL_SEC }));
  const signature = crypto.createHmac("sha256", appSecret()).update(body).digest("base64url");
  return body + "." + signature;
}
function isBotUsername(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(value);
}

/** Accept only Telegram private-bot deep links, never arbitrary external URLs. */
function parseBotStartLink(raw: unknown): BotStartLink | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const url = new URL(raw.trim());
    let bot = "";
    let startParam = "";

    if (url.protocol === "tg:" && url.hostname.toLowerCase() === "resolve") {
      bot = url.searchParams.get("domain") ?? "";
      if (url.searchParams.has("startgroup") || url.searchParams.has("startchannel")) return null;
      startParam = url.searchParams.get("start") ?? "";
    } else if (
      (url.protocol === "https:" || url.protocol === "http:") &&
      ["t.me", "telegram.me", "telegram.dog", "www.t.me", "www.telegram.me", "www.telegram.dog"].includes(url.hostname.toLowerCase())
    ) {
      const segments = url.pathname.split("/").filter(Boolean);
      if (segments.length !== 1) return null;
      bot = segments[0];
      if (url.searchParams.has("startgroup") || url.searchParams.has("startchannel")) return null;
      startParam = url.searchParams.get("start") ?? "";
    } else {
      return null;
    }

    if (!isBotUsername(bot)) return null;
    if (startParam && !/^[A-Za-z0-9_-]{1,64}$/.test(startParam)) return null;
    return { bot, startParam };
  } catch {
    return null;
  }
}

// Exported for tests: token round-trips (sign → verify → pending re-sign).
export function verifySelection(token: string): BotSelection | null {
  const dot = token.lastIndexOf(".");
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  const received = Buffer.from(token.slice(dot + 1), "base64url");
  const expected = crypto.createHmac("sha256", appSecret()).update(body).digest();
  if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) return null;
  try {
    const value = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as BotSelection;
    // Tokens created before the start-link workflow was added remain valid
    // until their normal five-minute expiry.
    const action = value.action ?? "callback";
    if (value.v !== 1 || !isBotUsername(value.bot) ||
      !Number.isInteger(value.messageId) || typeof value.label !== "string" ||
      typeof value.sizeBytes !== "number" || !Number.isFinite(value.sizeBytes) ||
      typeof value.exp !== "number" || value.exp * 1000 < Date.now()) return null;

    if (action === "callback") {
      if (typeof value.data !== "string" || !value.data) return null;
      return { ...value, action };
    }
    if (action === "start") {
      if (!isBotUsername(value.startBot) || typeof value.startParam !== "string" ||
        value.startParam.length > 64 ||
        (value.startParam !== "" && !/^[A-Za-z0-9_-]+$/.test(value.startParam))) return null;
      return { ...value, action };
    }
    return null;
  } catch { return null; }
}

function extractDocument(message: Api.Message): BotDocument | null {
  const media = message.media;
  if (!(media instanceof Api.MessageMediaDocument) || !(media.document instanceof Api.Document)) return null;
  const doc = media.document;
  let name = "telegram-video";
  let height: number | null = null;
  for (const attr of doc.attributes ?? []) {
    if (attr instanceof Api.DocumentAttributeFilename) name = attr.fileName;
    if (attr instanceof Api.DocumentAttributeVideo) height = attr.h ?? null;
  }
  const mime = doc.mimeType ?? "application/octet-stream";
  if (!mime.startsWith("video/") && !/\.(mp4|m4v|mkv|mov|webm|avi|mpeg|mpg)$/i.test(name)) return null;
  const size = typeof doc.size === "number" ? doc.size : Number(doc.size?.toString?.() ?? 0);
  if (!Number.isFinite(size) || size <= 0) return null;
  return { messageId: message.id, name, size, mime, height };
}
function qualityFromHeight(height: number | null, fallback: string): string {
  if (height == null) return fallback;
  if (height >= 2000) return "4K UHD";
  if (height >= 1400) return "1440p";
  if (height >= 1000) return "1080p";
  if (height >= 700) return "720p";
  return "SD";
}
function sourceFor(bot: string, doc: BotDocument): MediaSource {
  const parsed = parseFileName(doc.name);
  return {
    token: signToken({ k: "tg", ch: bot, msg: doc.messageId, name: doc.name, size: doc.size }),
    label: parsed.title || doc.name, quality: qualityFromHeight(doc.height, parsed.quality),
    codec: parsed.codec, sizeBytes: doc.size, channel: bot, kind: "tg", fileName: doc.name,
  };
}
function parseSize(text: string): number {
  const match = text.match(/\[?([\d,.]+)\s*(B|KB|MB|GB|TB)\]?/i);
  if (!match) return 0;
  const amount = Number(match[1].replace(/,/g, ""));
  const unit = match[2].toUpperCase();
  const factor = unit === "B" ? 1 : unit === "KB" ? 1024 : unit === "MB" ? 1024 ** 2 : unit === "GB" ? 1024 ** 3 : 1024 ** 4;
  return Number.isFinite(amount) ? Math.round(amount * factor) : 0;
}
function buttonAction(button: unknown): BotButtonAction | null {
  const b = button as {
    text?: string;
    data?: Buffer | Uint8Array;
    url?: string;
    type?: { data?: Buffer | Uint8Array; url?: string; className?: string };
  };
  const text = b.text?.trim() ?? "";
  if (!text) return null;

  // teleproto layer 229+ wraps callback and URL buttons in KeyboardInlineButton.type.
  const typedData = b.type?.data;
  if (typedData && (Buffer.isBuffer(typedData) || typedData instanceof Uint8Array)) {
    return { text, data: Buffer.from(typedData) };
  }
  // Support older callback-button payloads as well.
  if (b.data && (Buffer.isBuffer(b.data) || b.data instanceof Uint8Array)) {
    return { text, data: Buffer.from(b.data) };
  }

  const url = b.type?.url ?? b.url;
  const startLink = parseBotStartLink(url);
  return startLink ? { text, startLink } : null;
}

function hasVideoHint(label: string): boolean {
  return /\.(mp4|m4v|mkv|mov|webm|avi|mpeg|mpg)\b/i.test(label) ||
    /\b(2160p|4k|1080p|720p|480p)\b/i.test(label) ||
    /\[?\d+(?:[.,]\d+)?\s*(?:MB|GB|TB)\]?/i.test(label);
}

/** Find Telegram start links in inline keyboards and explicitly linked message text. */
function startLinksFromMessage(message: Api.Message): Array<{ link: BotStartLink; label: string }> {
  const found: Array<{ link: BotStartLink; label: string }> = [];
  const seen = new Set<string>();
  const add = (raw: unknown, label: string) => {
    const link = parseBotStartLink(raw);
    if (!link) return;
    const key = link.bot.toLowerCase() + ":" + link.startParam;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ link, label: label.trim() || link.bot });
  };

  const markup = (message as unknown as { replyMarkup?: { rows?: Array<{ buttons?: unknown[] }> } }).replyMarkup;
  for (const row of markup?.rows ?? []) {
    for (const rawButton of row.buttons ?? []) {
      const action = buttonAction(rawButton);
      if (action?.startLink) add((rawButton as { type?: { url?: string }; url?: string }).type?.url ??
        (rawButton as { url?: string }).url, action.text);
    }
  }

  const text = typeof message.message === "string" ? message.message : "";
  const entities = (message as unknown as {
    entities?: Array<{ url?: string; offset?: number; length?: number }>;
  }).entities ?? [];
  for (const entity of entities) {
    const displayText = Number.isInteger(entity.offset) && Number.isInteger(entity.length)
      ? text.slice(entity.offset, entity.offset! + entity.length!)
      : "";
    const url = entity.url ?? displayText;
    // Bots often label a deep link with generic text such as "Open file".
    // Keep the surrounding message as the file label in that case.
    add(url, hasVideoHint(displayText) ? displayText : (text || displayText));
  }
  const inlineUrls = text.match(/(?:https?:\/\/(?:t\.me|telegram\.me|telegram\.dog)\/[^\s<>"']+|tg:\/\/resolve\?[^\s<>"']+)/gi) ?? [];
  for (const rawUrl of inlineUrls) add(rawUrl.replace(/[.,;!?)}\]]+$/, ""), text);
  return found;
}

function hasExplicitStartButton(message: Api.Message): boolean {
  const markup = (message as unknown as { replyMarkup?: { rows?: Array<{ buttons?: unknown[] }> } }).replyMarkup;
  for (const row of markup?.rows ?? []) {
    for (const rawButton of row.buttons ?? []) {
      const button = rawButton as { text?: string };
      if (/^\s*\/?start(?:@[a-zA-Z][a-zA-Z0-9_]{4,31})?\s*$/i.test(button.text ?? "")) return true;
    }
  }
  return false;
}

function selectionsFromMessage(message: Api.Message, bot: string): MediaSource[] {
  const markup = (message as unknown as { replyMarkup?: { rows?: Array<{ buttons?: unknown[] }> } }).replyMarkup;
  const sources: MediaSource[] = [];
  const seen = new Set<string>();

  const addStartSelection = (link: BotStartLink, label: string) => {
    if (!hasVideoHint(label)) return;
    const key = "start:" + link.bot.toLowerCase() + ":" + link.startParam + ":" + label.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const parsed = parseFileName(label);
    const sizeBytes = parseSize(label);
    sources.push({
      token: signSelection({
        bot, messageId: message.id, action: "start",
        startBot: link.bot, startParam: link.startParam, label, sizeBytes,
      }),
      label: parsed.title || label, quality: parsed.quality, codec: parsed.codec, sizeBytes,
      channel: bot, kind: "bot-result", fileName: label,
    });
  };

  for (const row of markup?.rows ?? []) {
    for (const rawButton of row.buttons ?? []) {
      const button = buttonAction(rawButton);
      if (!button) continue;
      const label = button.text;
      if (/send all|trending|searches|^\s*\d+\s*\/\s*\d+\s*$/i.test(label) || !hasVideoHint(label)) continue;

      if (button.startLink) {
        addStartSelection(button.startLink, label);
        continue;
      }

      const callbackKey = "callback:" + message.id + ":" + encode(button.data ?? Buffer.alloc(0));
      if (seen.has(callbackKey)) continue;
      seen.add(callbackKey);
      const parsed = parseFileName(label);
      const sizeBytes = parseSize(label);
      sources.push({
        token: signSelection({
          bot, messageId: message.id, action: "callback",
          data: encode(button.data ?? Buffer.alloc(0)), label, sizeBytes,
        }),
        label: parsed.title || label, quality: parsed.quality, codec: parsed.codec, sizeBytes,
        channel: bot, kind: "bot-result", fileName: label,
      });
    }
  }

  // Some bots put the file's t.me start link in the message text rather than a button.
  for (const item of startLinksFromMessage(message)) addStartSelection(item.link, item.label);
  return sources;
}
async function recentIncoming(
  client: Awaited<ReturnType<typeof getTelegramClient>>,
  entity: unknown,
  afterId: number,
  editedAfter?: Date,
  /** Epoch SECONDS: also return older incoming messages newer than this as
   * `fallback` — a bot that stays silent on a repeat query often answered the
   * same query minutes ago, and those result buttons still work. */
  fallbackAfterSec?: number
): Promise<{ primary: Api.Message[]; fallback: Api.Message[] }> {
  const items = await client.getMessages(entity as Parameters<typeof client.getMessages>[0], { limit: HISTORY_LIMIT });
  const primary: Api.Message[] = [];
  const fallback: Api.Message[] = [];
  for (const item of items) {
    if (!(item instanceof Api.Message) || item.out) continue;
    // New replies after our query...
    if (item.id >= afterId || (editedAfter && item.editDate && item.editDate * 1000 > editedAfter.getTime())) {
      primary.push(item);
      continue;
    }
    // ...OLD messages the bot EDITED after we asked count as primary too.
    // Several search bots answer a repeated query by editing their previous
    // result message in place instead of posting a new one — without this the
    // search sees nothing for any query the account has run recently.
    // (teleproto exposes date/editDate as epoch SECONDS numbers.)
    if (fallbackAfterSec && item.date && item.date >= fallbackAfterSec) fallback.push(item);
  }
  return { primary, fallback };
}

/** Sends the movie title as a normal message and collects the bot's complete first result batch. */
export async function searchWithTelegramBot(title: string): Promise<MediaSource[]> {
  const configuredBot = await getTelegramSearchBotAsync();
  if (!configuredBot) return [];
  const bot = configuredBot.replace(/^@/, "");
  const client = await getTelegramClient();
  const entity = await getEntity(bot);
  const sent = await client.sendMessage(entity as Parameters<typeof client.sendMessage>[0], { message: title });
  const sentAt = new Date();
  const deadline = Date.now() + SEARCH_WAIT_MS;
  const results = new Map<string, MediaSource>();
  // Selections from result messages the bot posted within the last five
  // minutes — the same window the selection tokens stay valid for. Used only
  // when the bot never answers the repeated query itself.
  const fallbackAfterSec = Math.floor(sentAt.getTime() / 1000) - RESULT_TTL_SEC;
  const fallbackResults = new Map<string, MediaSource>();
  let quietUntil = 0;
  // Last text-only bot reply — anti-spam / cooldown notices surface here so a
  // "no results" answer is never opaque again.
  let botNotice = "";

  while (Date.now() < deadline) {
    const { primary, fallback } = await recentIncoming(client, entity, sent.id, sentAt, fallbackAfterSec);
    for (const message of fallback) {
      for (const source of selectionsFromMessage(message, bot)) {
        // Only reuse results for the same movie: the fallback window can span
        // a different query the bot answered minutes earlier.
        const haystack = `${source.label} ${source.fileName ?? ""}`;
        if (titleMatchScore(parseFileName(haystack).title, title) < 0.5 &&
            titleMatchScore(haystack, title) < 0.5) continue;
        fallbackResults.set(source.token, source);
      }
    }
    for (const message of primary) {
      let usable = false;
      const doc = extractDocument(message);
      if (doc) {
        const source = sourceFor(bot, doc);
        results.set("document:" + doc.messageId, source);
        usable = true;
      }
      const selections = selectionsFromMessage(message, bot);
      for (const source of selections) {
        results.set(source.token, source);
      }
      if (selections.length > 0) usable = true;
      // Track text-only replies — anti-spam / cooldown notices surface in the
      // error so a "no results" answer is never opaque again.
      const text = (message.text ?? "").trim();
      if (!usable && text) {
        botNotice = text.length > 140 ? text.slice(0, 140) + "..." : text;
      }
    }

    // Bots often send the text result and its quality buttons as separate
    // Telegram updates. Keep collecting briefly after the first useful reply.
    if (results.size > 0) {
      if (quietUntil === 0) quietUntil = Date.now() + 1800;
      if (Date.now() >= quietUntil) break;
    }
    await delay(POLL_MS);
  }

  if (results.size > 0) return [...results.values()].slice(0, 20);
  // The bot stayed silent for this repeat query, but it answered the same
  // search minutes ago and those result buttons still start the same files —
  // the video-reference flow works exactly this way. Reuse them.
  if (fallbackResults.size > 0) return [...fallbackResults.values()].slice(0, 20);
  if (botNotice) {
    throw new Error(
      "The Telegram search bot replied without results: " + JSON.stringify(botNotice.slice(0, 140)) + ". " +
        "Wait a moment and search again — bots often rate-limit rapid requests."
    );
  }
  throw new Error("The Telegram search bot did not return a video or selectable result. Check its username and that your Telegram account has started it.");
}

/* ---------------- bot reply diagnostics (PIN-gated ?debug=1) ---------------- */

export interface BotSearchDebugEntry {
  id: number;
  /** After our query message — i.e. a NEW reply. */
  after: boolean;
  /** Edited after our query was sent — a repeat-query result edit. */
  editedAfterQuery: boolean;
  date: string | null;
  editDate: string | null;
  text: string;
  buttons: string[];
  selections: number;
}

export interface BotSearchDebugSnapshot {
  query: string;
  sentId: number;
  windowMs: number;
  sourcesFound: number;
  messages: BotSearchDebugEntry[];
}

/**
 * Sends the query and records EVERYTHING the bot shows in the reply window —
 * new messages, edits of old results, plain texts and every button label —
 * so a mismatched bot flow can be diagnosed from the API instead of guesses.
 */
export async function debugBotSearchReply(title: string): Promise<BotSearchDebugSnapshot> {
  const configuredBot = await getTelegramSearchBotAsync();
  if (!configuredBot) throw new Error("No search bot configured.");
  const bot = configuredBot.replace(/^@/, "");
  const client = await getTelegramClient();
  const entity = await getEntity(bot);
  const sent = await client.sendMessage(entity as Parameters<typeof client.sendMessage>[0], { message: title });
  const sentAt = new Date();
  const sentId = Number((sent as unknown as { id?: unknown })?.id ?? 0);
  const windowMs = 36_000;
  const deadline = Date.now() + windowMs;

  const byId = new Map<number, BotSearchDebugEntry>();

  while (Date.now() < deadline) {
    const items = await client.getMessages(entity as Parameters<typeof client.getMessages>[0], { limit: HISTORY_LIMIT });
    for (const item of items) {
      if (!(item instanceof Api.Message) || item.out) continue;
      try {
        const markup = (item as unknown as { replyMarkup?: { rows?: Array<{ buttons?: Array<{ text?: string }> }> } }).replyMarkup;
        const buttons = (markup?.rows ?? []).flatMap((row) => (row.buttons ?? []).map((b) => b.text ?? "")).filter(Boolean);
        const selections = selectionsFromMessage(item, bot).length;
        // teleproto exposes date fields as epoch-seconds numbers, but guard
        // anyway: a malformed value must never turn the snapshot request into
        // an uncaught exception.
        const epoch = (v: unknown): string | null => {
          const n = Number(v);
          return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null;
        };
        const entry: BotSearchDebugEntry = {
          id: Number(item.id),
          after: Number(item.id) >= sentId,
          editedAfterQuery: Boolean(item.editDate && Number(item.editDate) * 1000 > sentAt.getTime()),
          date: epoch(item.date),
          editDate: epoch(item.editDate),
          text: (item.text ?? "").slice(0, 160),
          buttons,
          selections,
        };
        byId.set(entry.id, entry);
      } catch {
        // Skip malformed messages — the snapshot stays best-effort.
      }
    }
    await delay(2_000);
  }

  const messages = [...byId.values()].sort((a, b) => b.id - a.id).slice(0, 25);
  return {
    query: title,
    sentId,
    windowMs,
    sourcesFound: messages.reduce((acc, m) => acc + m.selections, 0),
    messages,
  };
}

function documentKey(message: Api.Message): string | null {
  const doc = extractDocument(message);
  if (!doc) return null;
  const media = message.media as Api.MessageMediaDocument;
  const documentId = media.document instanceof Api.Document ? media.document.id.toString() : "";
  return message.id + ":" + documentId;
}

function documentKeysFromMessages(messages: unknown[], sinceSec?: number): Set<string> {
  const keys = new Set<string>();
  for (const item of messages) {
    if (!(item instanceof Api.Message)) continue;
    // When resuming a pending selection, messages delivered AFTER the first
    // attempt began are the answer, not pre-existing files — exclude them so
    // the "is this document new?" check still passes.
    if (sinceSec && item.date && item.date >= sinceSec) continue;
    const key = documentKey(item);
    if (key) keys.add(key);
  }
  return keys;
}

async function existingDocumentKeys(
  client: Awaited<ReturnType<typeof getTelegramClient>>,
  entity: unknown,
  sinceSec?: number
): Promise<Set<string>> {
  const messages = await client.getMessages(entity as Parameters<typeof client.getMessages>[0], { limit: HISTORY_LIMIT });
  return documentKeysFromMessages(messages, sinceSec);
}

/** Performs Telegram's native deep-link Start action, including its start parameter. */
async function startBotFromLink(
  client: Awaited<ReturnType<typeof getTelegramClient>>,
  link: BotStartLink,
  entity: unknown
): Promise<void> {
  if (!(entity instanceof Api.User) || entity.bot !== true) {
    throw new Error("The selected Telegram link does not resolve to a bot account.");
  }

  if (!link.startParam) {
    // A plain t.me/<bot> link produces Telegram's ordinary Start button.
    await client.sendMessage(entity as Parameters<typeof client.sendMessage>[0], { message: "/start" });
    return;
  }

  if (entity.accessHash == null) throw new Error("Telegram did not provide the bot access hash required to start this result.");
  await client.invoke(new Api.messages.StartBot({
    bot: new Api.InputUser({ userId: entity.id, accessHash: entity.accessHash }),
    peer: new Api.InputPeerUser({ userId: entity.id, accessHash: entity.accessHash }),
    randomId: bigInt(crypto.randomBytes(8).readBigInt64LE().toString()),
    startParam: link.startParam,
  }));
}

/** Runs the full selection → optional bot Start/deep-link → new file workflow. */
export async function selectTelegramBotResult(token: string): Promise<MediaSource> {
  const selection = verifySelection(token);
  if (!selection) throw new Error("This search result expired. Search for the movie again.");
  // Resume mode: this token is a pending continuation — the first attempt
  // already pressed the bot's buttons, so any file delivered since it started
  // is the answer even if it predates this request.
  const resuming = typeof selection.since === "number" && selection.since > 0;
  const sinceSec = resuming ? selection.since : undefined;
  const client = await getTelegramClient();

  // Step trace for diagnostics: surfaced in the timeout error so a failing
  // bot workflow can be pinpointed without server log access.
  const trace: string[] = [resuming ? `resume@${selection.bot}` : `click:${selection.action}@${selection.bot}`];
  const startedAt = Date.now();

  let activeBot = selection.bot;
  let entity = await getEntity(activeBot);
  const beforeSelection = await client.getMessages(
    entity as Parameters<typeof client.getMessages>[0],
    { limit: HISTORY_LIMIT }
  );
  let existingDocuments = documentKeysFromMessages(beforeSelection, sinceSec);
  trace.push(`dialog:${existingDocuments.size} known files`);
  const originalResultMessage = beforeSelection.find(
    (item): item is Api.Message => item instanceof Api.Message && item.id === selection.messageId
  );
  // Remember the original keyboard so we can detect a newly revealed Start
  // button or deep link when the bot edits the result message in place.
  const originalStartLinks = new Set(
    originalResultMessage
      ? startLinksFromMessage(originalResultMessage).map(({ link }) => link.bot.toLowerCase() + ":" + link.startParam)
      : []
  );
  const originallyHadStartButton = originalResultMessage
    ? hasExplicitStartButton(originalResultMessage)
    : false;

  let startLink: BotStartLink | null = selection.action === "start"
    ? { bot: selection.startBot!, startParam: selection.startParam! }
    : null;

  if (selection.action === "callback") {
    const answer = await client.invoke(new Api.messages.GetBotCallbackAnswer({
      peer: entity as never,
      msgId: selection.messageId,
      data: Buffer.from(selection.data!, "base64url"),
    })) as { url?: string | null };

    // Some bots return the file's t.me deep link as the callback answer URL.
    startLink = parseBotStartLink(answer?.url);
    trace.push(startLink ? `callback→link:${startLink.bot}` : "callback:no-link");
  }

  // Once a Start/deep-link step engages, the file bot usually has to PREPARE
  // the video first — wait longer and poll slower in that mode.
  // workers.dev requests are hard-killed around 60s, so each attempt keeps a
  // ~15s headroom under that; slow bots are handled by the client polling the
  // pending token (each attempt re-signs with `since`), not by one long wait.
  let startedFlow = startLink != null;
  let deadline = Date.now() + (startLink ? FILE_WAIT_START_MS : FILE_WAIT_MS);
  const extendForStart = () => {
    if (!startedFlow) {
      startedFlow = true;
      deadline = Math.max(deadline, Date.now() + FILE_WAIT_START_MS);
    }
  };

  if (startLink) {
    activeBot = startLink.bot;
    entity = await getEntity(activeBot);
    // Snapshot the destination chat before pressing Start, so old files are ignored.
    existingDocuments = await existingDocumentKeys(client, entity, sinceSec);
    await startBotFromLink(client, startLink, entity);
    trace.push(`start→${activeBot}`);
  }

  while (Date.now() < deadline) {
    const items = await client.getMessages(entity as Parameters<typeof client.getMessages>[0], { limit: FILE_POLL_LIMIT });
    const candidates = items
      .filter((item): item is Api.Message => item instanceof Api.Message && !item.out)
      .sort((a, b) => b.id - a.id);

    for (const message of candidates) {
      const doc = extractDocument(message);
      if (!doc) continue;
      const key = documentKey(message);
      if (key && !existingDocuments.has(key)) {
        trace.push(`file@${doc.messageId}`);
        return sourceFor(activeBot, doc);
      }
    }

    // A callback can edit its original result message or post a follow-up
    // containing a deep link or a plain Start reply-keyboard button.
    if (!startLink) {
      for (const message of candidates) {
        const isEditedOriginal = message.id === selection.messageId;
        const isNewFollowUp = message.id > selection.messageId;
        if (!isEditedOriginal && !isNewFollowUp) continue;

        const links = startLinksFromMessage(message).filter(({ link }) => {
          const key = link.bot.toLowerCase() + ":" + link.startParam;
          return !isEditedOriginal || !originalStartLinks.has(key);
        });
        const selectedLabel = selection.label.trim().toLowerCase();
        const followUp = links.find((item) => item.label.trim().toLowerCase() === selectedLabel) ??
          links.find((item) => hasVideoHint(item.label)) ?? links[0];

        if (followUp) {
          startLink = followUp.link;
          activeBot = startLink.bot;
          extendForStart();
          entity = await getEntity(activeBot);
          existingDocuments = await existingDocumentKeys(client, entity, sinceSec);
          await startBotFromLink(client, startLink, entity);
          trace.push(`followup→start:${activeBot}`);
          break;
        }

        // In some bots the selected message is edited to show a plain Start
        // button with no URL. Pressing it is equivalent to sending /start.
        const hasNewStartButton = hasExplicitStartButton(message) &&
          (isNewFollowUp || (isEditedOriginal && !originallyHadStartButton));
        if (hasNewStartButton) {
          startLink = { bot: activeBot, startParam: "" };
          extendForStart();
          await startBotFromLink(client, startLink, entity);
          trace.push(`keyboard→/start:${activeBot}`);
          break;
        }
      }
    }
    await delay(startedFlow ? FILE_POLL_START_MS : FILE_POLL_MS);
  }

  throw new BotFileTimeoutError(
    "The bot did not send a new video after the selection and Start steps. " +
      "The bot may require another confirmation or may have returned an unsupported link. " +
      `(steps: ${trace.join(" → ")}, waited ${Math.round((Date.now() - startedAt) / 1000)}s)`,
    trace.join(" → ")
  );
}

/** Re-signs a verified selection as a pending resume token, stamping `since`
 * (epoch seconds of the FIRST attempt) so resumed snapshots stay correct. */
export function pendingSelectionToken(token: string): string | null {
  const selection = verifySelection(token);
  if (!selection) return null;
  const since = selection.since ?? Math.floor(Date.now() / 1000);
  return signSelection({ ...selection, since });
}
