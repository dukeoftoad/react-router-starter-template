import { json, guard } from "@/lib/api";
export { corsOptions as OPTIONS } from "@/lib/api";
import { withRequestConfig, requestTelegramConfigured } from "@/lib/reqctx";
import { selectTelegramBotResult } from "@/lib/telegram/bot-search";
import {
  formatTelegramError,
  isSessionInvalidatedError,
  resetTelegramClient,
  withTelegramLock,
} from "@/lib/telegram/client";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;
export async function POST(req: Request) {
  const blocked = guard(req); if (blocked) return blocked;
  if (!(await requestTelegramConfigured())) return json({ error: "Telegram is not configured. Enter your own Telegram keys in Settings \u2192 Your API keys, or set TELEGRAM_API_ID, TELEGRAM_API_HASH and TELEGRAM_SESSION on the server." }, { status: 503 });
  let body: { token?: string };
  try { body = await req.json() as { token?: string }; }
  catch { return json({ error: "Invalid request body." }, { status: 400 }); }
  if (!body.token || typeof body.token !== "string" || body.token.length > 8192) return json({ error: "A valid search result is required." }, { status: 400 });
  try {
    const source = await withRequestConfig(req, () =>
      withTelegramLock(() => selectTelegramBotResult(body.token!))
    );
    return json({ source });
  } catch (error) {
    if (isSessionInvalidatedError(error)) {
      await resetTelegramClient();
    }
    const message = formatTelegramError(error);
    return json({ error: message }, { status: 502 });
  }
}
