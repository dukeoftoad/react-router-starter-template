/**
 * Runtime settings store with Postgres, local-file and environment layers.
 */
import fs from "node:fs";
import path from "node:path";
import { dataDir, isDatabaseConfigured, telegramRawChannels, telegramSearchBotEnv } from "@/lib/env";
import { ensureSchema } from "@/lib/db";
import { resolveUserConfig } from "@/lib/reqctx";
interface StoredSettings { channels?: string[]; searchBot?: string | null; loaded?: boolean; }
const g = globalThis as unknown as { __nbSettings?: StoredSettings };
const cached: StoredSettings = (g.__nbSettings ??= {});
function settingsFile(): string { return path.join(dataDir(), "settings.json"); }
function readStored(): StoredSettings {
  if (cached.loaded) return cached;
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(), "utf8")) as StoredSettings;
    cached.channels = Array.isArray(parsed.channels) ? parsed.channels : [];
    cached.searchBot = typeof parsed.searchBot === "string" ? parsed.searchBot : null;
  } catch {
    cached.channels ??= [];
    cached.searchBot ??= null;
  }
  cached.loaded = true;
  return cached;
}
function persist(s: StoredSettings): void {
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify({ channels: s.channels ?? [], searchBot: s.searchBot ?? null }, null, 2), "utf8");
}
export function isWritable(): boolean {
  if (isDatabaseConfigured()) return true;
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    const probe = path.join(dataDir(), ".probe");
    fs.writeFileSync(probe, "ok"); fs.unlinkSync(probe); return true;
  } catch { return false; }
}
function mergeChannels(env: string[], stored: string[]): string[] {
  const seen = new Set<string>(); const out: string[] = [];
  for (const ch of [...env, ...stored]) {
    const key = ch.replace(/^@/, "").toLowerCase();
    if (key && !seen.has(key)) { seen.add(key); out.push(ch); }
  }
  return out;
}
export function getChannels(): string[] { return mergeChannels(telegramRawChannels(), readStored().channels ?? []); }
export async function getChannelsAsync(): Promise<string[]> {
  const env = telegramRawChannels();
  const user = await resolveUserConfig();
  const userChannels = user?.telegramChannels ?? [];
  if (isDatabaseConfigured()) {
    try {
      const sql = await ensureSchema();
      if (sql) {
        const rows = await sql<{ channel: string }[]>`SELECT channel FROM nebula_channels ORDER BY created_at ASC`;
        return mergeChannels(env, mergeChannels(rows.map((r) => r.channel), userChannels));
      }
    } catch (err) { console.error("[nebula] DB getChannelsAsync failed, falling back:", err); }
  }
  return mergeChannels(env, mergeChannels(readStored().channels ?? [], userChannels));
}
export async function getTelegramSearchBotAsync(): Promise<string | null> {
  // Per-user bot (Settings → Your API keys) wins over the deployment env.
  const user = await resolveUserConfig();
  if (user?.telegramSearchBot) return user.telegramSearchBot;
  const envBot = telegramSearchBotEnv();
  if (envBot) return envBot;
  if (isDatabaseConfigured()) {
    try {
      const sql = await ensureSchema();
      if (sql) {
        const rows = await sql<{ value: string }[]>`SELECT value FROM nebula_app_settings WHERE key = 'telegram_search_bot' LIMIT 1`;
        if (rows[0]?.value) return rows[0].value;
      }
    } catch (err) { console.error("[nebula] DB getTelegramSearchBotAsync failed, falling back:", err); }
  }
  return readStored().searchBot ?? null;
}
export async function setTelegramSearchBotAsync(bot: string | null): Promise<boolean> {
  if (telegramSearchBotEnv()) return false;
  if (isDatabaseConfigured()) {
    const sql = await ensureSchema();
    if (!sql) return false;
    if (bot) {
      await sql`INSERT INTO nebula_app_settings (key, value) VALUES ('telegram_search_bot', ${bot}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    } else {
      await sql`DELETE FROM nebula_app_settings WHERE key = 'telegram_search_bot'`;
    }
    return true;
  }
  if (!isWritable()) return false;
  const stored = readStored(); stored.searchBot = bot; persist(stored); return true;
}
export function addChannel(channel: string): boolean {
  if (!isWritable() || isDatabaseConfigured()) return false;
  const stored = readStored(); stored.channels = stored.channels ?? [];
  const key = channel.replace(/^@/, "").toLowerCase();
  if (stored.channels.some((c) => c.replace(/^@/, "").toLowerCase() === key)) return true;
  stored.channels.push(channel); persist(stored); return true;
}
export async function addChannelAsync(channel: string): Promise<boolean> {
  if (isDatabaseConfigured()) {
    const sql = await ensureSchema(); if (!sql) return false;
    const normalized = channel.trim().replace(/^@/, "");
    await sql`INSERT INTO nebula_channels (channel) VALUES (${normalized}) ON CONFLICT (channel) DO NOTHING`;
    return true;
  }
  return addChannel(channel);
}
export function removeChannel(channel: string): boolean {
  if (!isWritable() || isDatabaseConfigured()) return false;
  const stored = readStored();
  stored.channels = (stored.channels ?? []).filter((c) => c.replace(/^@/, "").toLowerCase() !== channel.replace(/^@/, "").toLowerCase());
  persist(stored); return true;
}
export async function removeChannelAsync(channel: string): Promise<boolean> {
  if (isDatabaseConfigured()) {
    const sql = await ensureSchema(); if (!sql) return false;
    const normalized = channel.trim().replace(/^@/, "");
    await sql`DELETE FROM nebula_channels WHERE LOWER(channel) = LOWER(${normalized})`;
    return true;
  }
  return removeChannel(channel);
}
