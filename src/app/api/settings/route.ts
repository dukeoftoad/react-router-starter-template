import { NextRequest } from "next/server";
import { json, guard } from "@/lib/api";
import { addChannelAsync, removeChannelAsync, getChannelsAsync, isWritable, getTelegramSearchBotAsync, setTelegramSearchBotAsync } from "@/lib/settings";
import { isDatabaseConfigured, appName, telegramRawChannels, telegramSearchBotEnv } from "@/lib/env";
import { dbProvider } from "@/lib/db";
import { requestDemoMode, requestTelegramConfigured, requestTmdbKey, resolveUserConfig, withRequestConfig } from "@/lib/reqctx";
export const dynamic = "force-dynamic";
export async function GET(req: NextRequest) {
  const blocked = guard(req); if (blocked) return blocked;
  return withRequestConfig(req, async () => {
  const user = await resolveUserConfig();
  const storage = isDatabaseConfigured() ? dbProvider() ?? "postgres" : isWritable() ? "file" : "readonly";
  return json({
    app: appName(), mode: (await requestDemoMode()) ? "demo" : "tmdb", tmdbConfigured: (await requestTmdbKey()) !== null,
    telegramConfigured: await requestTelegramConfigured(), databaseConfigured: isDatabaseConfigured(), storage,
    channels: await getChannelsAsync(), environmentChannels: telegramRawChannels(),
    searchBot: await getTelegramSearchBotAsync(), environmentSearchBot: telegramSearchBotEnv(),
    canPersist: isWritable(),
    userKeys: { tmdb: Boolean(user?.tmdbApiKey), telegram: Boolean(user?.telegramApiId && user?.telegramApiHash && user?.telegramSession), channels: user?.telegramChannels?.length ?? 0 },
  });
  });
}
export async function POST(req: NextRequest) {
  const blocked = guard(req); if (blocked) return blocked;
  let body: { action?: string; channel?: string; bot?: string };
  try { body = await req.json() as { action?: string; channel?: string; bot?: string }; }
  catch { return json({ error: "Invalid body" }, { status: 400 }); }
  if (body.action === "set-search-bot") {
    const raw = (body.bot ?? "").trim().replace(/^@/, "");
    if (raw && !/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(raw)) {
      return json({ error: "Enter a valid Telegram bot username (5–32 characters, letters, numbers or underscores)." }, { status: 400 });
    }
    try {
      const ok = await setTelegramSearchBotAsync(raw || null);
      if (!ok) return json({ error: "This search bot is managed by TELEGRAM_SEARCH_BOT in the deployment environment, or settings are read-only." }, { status: 501 });
      return json({ searchBot: await getTelegramSearchBotAsync() });
    } catch (err) { return json({ error: err instanceof Error ? err.message : "Could not save search bot." }, { status: 500 }); }
  }
  const channel = (body.channel ?? "").trim().replace(/^@/, "");
  if (!/^[\w.\-]{3,64}$/.test(channel) && !/^-?\d+$/.test(channel)) return json({ error: "Invalid channel name" }, { status: 400 });
  if (body.action === "add") {
    try {
      const ok = await addChannelAsync(channel);
      return ok ? json({ channels: await getChannelsAsync() }) : json({ error: "Settings are read-only on this host (set DATABASE_URL or TELEGRAM_CHANNELS env)" }, { status: 501 });
    } catch (err) { return json({ error: err instanceof Error ? err.message : "Failed to save channel" }, { status: 500 }); }
  }
  if (body.action === "remove") {
    try {
      const ok = await removeChannelAsync(channel);
      return ok ? json({ channels: await getChannelsAsync() }) : json({ error: "Settings are read-only on this host" }, { status: 501 });
    } catch (err) { return json({ error: err instanceof Error ? err.message : "Failed to remove channel" }, { status: 500 }); }
  }
  return json({ error: "Unknown action" }, { status: 400 });
}
