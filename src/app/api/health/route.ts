import { json, guard } from "@/lib/api";
import {
  appName,
  isDatabaseConfigured,
  streamChunkBytes,
} from "@/lib/env";
import {
  requestDemoMode,
  requestTelegramConfigured,
  requestTmdbKey,
  resolveUserConfig,
  withRequestConfig,
} from "@/lib/reqctx";
import { getChannelsAsync } from "@/lib/settings";
import { ensureSchema, dbProvider } from "@/lib/db";
import { getTelegramClient } from "@/lib/telegram/client";

export const dynamic = "force-dynamic";

interface ProbeResult {
  configured: boolean;
  ok: boolean;
  detail?: string;
}

async function probeTmdb(): Promise<ProbeResult> {
  const key = await requestTmdbKey();
  if (!key) return { configured: false, ok: false, detail: "No TMDB key found — add one in Settings" };
  try {
    const res = await fetch(
      `https://api.themoviedb.org/3/configuration?api_key=${encodeURIComponent(key)}`,
      { signal: AbortSignal.timeout(5000), cache: "no-store" }
    );
    if (!res.ok) {
      const hint = res.status === 401 ? "API key rejected (HTTP 401)" : `HTTP ${res.status}`;
      return { configured: true, ok: false, detail: hint };
    }
    return { configured: true, ok: true, detail: "API key valid" };
  } catch (err) {
    return {
      configured: true,
      ok: false,
      detail: err instanceof Error ? err.message : "Request failed",
    };
  }
}

async function probeTelegram(): Promise<ProbeResult> {
  if (!(await requestTelegramConfigured())) {
    return {
      configured: false,
      ok: false,
      detail: "No Telegram keys found — add them in Settings",
    };
  }
  try {
    const client = await getTelegramClient();
    const authorized = await client.isUserAuthorized();
    return authorized
      ? { configured: true, ok: true, detail: "Session authorized" }
      : { configured: true, ok: false, detail: "Session not authorized" };
  } catch (err) {
    return {
      configured: true,
      ok: false,
      detail: err instanceof Error ? err.message : "Connection failed",
    };
  }
}

async function probeDatabase(): Promise<ProbeResult> {
  if (!isDatabaseConfigured()) {
    return { configured: false, ok: false, detail: "DATABASE_URL not set (optional)" };
  }
  try {
    const sql = await ensureSchema();
    if (!sql) return { configured: false, ok: false, detail: "No client" };
    await sql`SELECT 1`;
    return {
      configured: true,
      ok: true,
      detail: `Connected (${dbProvider() ?? "postgres"})`,
    };
  } catch (err) {
    return {
      configured: true,
      ok: false,
      detail: err instanceof Error ? err.message : "Connection failed",
    };
  }
}

export async function GET(req: Request) {
  const blocked = guard(req);
  if (blocked) return blocked;

  const url = new URL(req.url);
  const probe = url.searchParams.get("probe") === "1";

  return withRequestConfig(req, async () => {
    const user = await resolveUserConfig();
    const channels = await getChannelsAsync();
    const base = {
      ok: true,
      app: appName(),
      // Deploy marker: bumped with each fix build so a pushed commit can be
      // confirmed live from the outside.
      build: "2026-12-15-bot-workflow-6-xrpromise",
      mode: (await requestDemoMode()) ? "demo" : "tmdb",
      tmdb: (await requestTmdbKey()) !== null,
      telegram: await requestTelegramConfigured(),
      database: isDatabaseConfigured(),
      databaseProvider: dbProvider(),
      channels,
      streamChunkBytes: streamChunkBytes(),
      // Echoes what this device sent (header or cookie): true when the
      // visitor's own saved keys were received and are being used.
      userKeys: {
        tmdb: Boolean(user?.tmdbApiKey),
        telegram: Boolean(
          user?.telegramApiId && user?.telegramApiHash && user?.telegramSession
        ),
      },
    };

    if (!probe) {
      return json(base);
    }

    const [tmdb, telegram, database] = await Promise.all([
      probeTmdb(),
      probeTelegram(),
      probeDatabase(),
    ]);

    return json({
      ...base,
      probes: { tmdb, telegram, database },
    });
  });
}
