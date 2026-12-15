import { json, guard } from "@/lib/api";
export { corsOptions as OPTIONS } from "@/lib/api";
import { withRequestConfig, requestTelegramConfigured } from "@/lib/reqctx";
import { BotFileTimeoutError, pendingSelectionToken, selectTelegramBotResult } from "@/lib/telegram/bot-search";
import {
  formatTelegramError,
  isSessionInvalidatedError,
  isTransientTransportError,
  resetTelegramClient,
  withTelegramLock,
} from "@/lib/telegram/client";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

// Worker isolates occasionally wedge after serving several streams; the first
// symptom is a transport-level failure on the very next Telegram RPC. A short
// retry loop that recycles the MTProto client between attempts turns those
// one-off wedges into an invisible extra second instead of a user-visible
// "did not return a playable file" error.
const SELECT_RETRIES = 2;
const RETRY_DELAY_MS = 800;

export async function POST(req: Request) {
  const blocked = guard(req); if (blocked) return blocked;
  if (!(await requestTelegramConfigured())) return json({ error: "Telegram is not configured. Enter your own Telegram keys in Settings \u2192 Your API keys, or set TELEGRAM_API_ID, TELEGRAM_API_HASH and TELEGRAM_SESSION on the server." }, { status: 503 });
  let body: { token?: string };
  try { body = await req.json() as { token?: string }; }
  catch { return json({ error: "Invalid request body." }, { status: 400 }); }
  if (!body.token || typeof body.token !== "string" || body.token.length > 8192) return json({ error: "A valid search result is required." }, { status: 400 });

  let lastError: unknown = null;
  for (let attempt = 0; attempt <= SELECT_RETRIES; attempt += 1) {
    if (attempt > 0) {
      // Fresh connection before every retry: the most common wedge is a
      // dead/throttled cached transport, and reusing it would fail again.
      await resetTelegramClient().catch(() => undefined);
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    }
    try {
      const source = await withRequestConfig(req, () =>
        withTelegramLock(() => selectTelegramBotResult(body.token!))
      );
      return json({ source });
    } catch (error) {
      lastError = error;
      if (isSessionInvalidatedError(error)) {
        await resetTelegramClient();
        return json({ error: formatTelegramError(error) }, { status: 502 });
      }
      // The wait budget ran out before the bot delivered the file. Return a
      // pending continuation instead of an error: the client re-requests with
      // the re-signed token (stamped `since`), so slow bots get minutes of
      // wall time across several short requests instead of one request that
      // gets hard-killed at the platform's ~60s ceiling (raw 500).
      if (error instanceof BotFileTimeoutError) {
        const token = pendingSelectionToken(body.token!);
        if (token) return json({ pending: true, token, trace: error.trace });
      }
      if (!isTransientTransportError(error) || attempt === SELECT_RETRIES) break;
      console.warn(
        `[nebula] select attempt ${attempt + 1} failed (${error instanceof Error ? error.message : String(error)}); retrying with a fresh client`
      );
    }
  }
  const message = formatTelegramError(lastError);
  return json({ error: message }, { status: 502 });
}
