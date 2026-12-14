"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Focusable } from "@/components/tv/SpatialNav";
import { getLanCacheUrl, setLanCacheUrl, probeLanCache } from "@/lib/lanCache";
import {
  apiFetch,
  clearUserConfig,
  loadUserConfig,
  saveUserConfig,
  type UserConfig,
} from "@/lib/userConfigClient";

interface SettingsData {
  app: string;
  mode: "demo" | "tmdb";
  tmdbConfigured: boolean;
  telegramConfigured: boolean;
  databaseConfigured: boolean;
  storage: "neon" | "supabase" | "postgres" | "file" | "readonly";
  channels: string[];
  environmentChannels?: string[];
  canPersist: boolean;
  searchBot?: string | null;
  environmentSearchBot?: string | null;
  userKeys?: { tmdb: boolean; telegram: boolean; channels: number };
}

interface KeyDraft {
  tmdbApiKey: string;
  telegramApiId: string;
  telegramApiHash: string;
  telegramSession: string;
  telegramChannels: string;
  telegramSearchBot: string;
}

const EMPTY_DRAFT: KeyDraft = {
  tmdbApiKey: "",
  telegramApiId: "",
  telegramApiHash: "",
  telegramSession: "",
  telegramChannels: "",
  telegramSearchBot: "",
};

function draftFromConfig(cfg: UserConfig | null): KeyDraft {
  if (!cfg) return { ...EMPTY_DRAFT };
  return {
    tmdbApiKey: cfg.tmdbApiKey ?? "",
    telegramApiId: cfg.telegramApiId ? String(cfg.telegramApiId) : "",
    telegramApiHash: cfg.telegramApiHash ?? "",
    telegramSession: cfg.telegramSession ?? "",
    telegramChannels: (cfg.telegramChannels ?? []).join(", "),
    telegramSearchBot: cfg.telegramSearchBot ?? "",
  };
}

interface ProbeResult {
  configured: boolean;
  ok: boolean;
  detail?: string;
}

interface ProbeResponse {
  probes?: {
    tmdb: ProbeResult;
    telegram: ProbeResult;
    database: ProbeResult;
  };
}

interface Notice {
  kind: "success" | "error";
  text: string;
}

export default function SettingsPage() {
  const router = useRouter();
  const [data, setData] = useState<SettingsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [newChannel, setNewChannel] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [workingChannel, setWorkingChannel] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probes, setProbes] = useState<ProbeResponse["probes"] | null>(null);
  const [searchBotDraft, setSearchBotDraft] = useState("");
  const [savingSearchBot, setSavingSearchBot] = useState(false);
  const [searchBotNotice, setSearchBotNotice] = useState<Notice | null>(null);
  const [lanCacheDraft, setLanCacheDraft] = useState("");
  const [probingLanCache, setProbingLanCache] = useState(false);
  const [lanCacheNotice, setLanCacheNotice] = useState<Notice | null>(null);
  const [keyDraft, setKeyDraft] = useState<KeyDraft>({ ...EMPTY_DRAFT });
  const [keyLoaded, setKeyLoaded] = useState(false);
  const [savingKeys, setSavingKeys] = useState(false);
  const [keyNotice, setKeyNotice] = useState<Notice | null>(null);

  const loadSettings = useCallback(async () => {
    try {
      const res = await apiFetch("/api/settings", { cache: "no-store" });
      const body = (await res.json().catch(() => ({}))) as SettingsData & { error?: string };
      if (!res.ok) {
        throw new Error(body.error ?? "Could not load settings (HTTP " + res.status + ").");
      }
      setData(body);
      setSearchBotDraft(body.searchBot ? "@" + body.searchBot.replace(/^@/, "") : "");
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Could not load settings.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Deferred like the local-keys effect below: the compiler forbids a
    // synchronous setState path straight out of an effect body.
    const t = setTimeout(() => {
      void loadSettings();
    }, 0);
    return () => clearTimeout(t);
  }, [loadSettings]);

  /* Per-user API keys live on this device (localStorage + cookie mirror). */
  useEffect(() => {
    const timer = setTimeout(() => {
      setKeyDraft(draftFromConfig(loadUserConfig()));
      setKeyLoaded(true);
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  /* LAN cache preference lives on this device (localStorage). */
  useEffect(() => {
    // Deferred one tick: storage reads must not run during the sync render pass.
    const timer = setTimeout(() => setLanCacheDraft(getLanCacheUrl()), 0);
    return () => clearTimeout(timer);
  }, []);

  async function saveKeys() {
    setSavingKeys(true);
    setKeyNotice(null);
    try {
      const apiId = keyDraft.telegramApiId.trim();
      if (apiId && !/^\d+$/.test(apiId)) {
        throw new Error("Telegram API ID must be a number (get it at my.telegram.org \u2192 API development tools).");
      }
      const channels = keyDraft.telegramChannels
        .split(",")
        .map((c) => c.trim().replace(/^@/, ""))
        .filter(Boolean);
      const bot = keyDraft.telegramSearchBot.trim().replace(/^@/, "");
      if (bot && !/^[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(bot)) {
        throw new Error("Search bot must be a Telegram bot username (5\u201332 letters, digits or underscores).");
      }
      saveUserConfig({
        tmdbApiKey: keyDraft.tmdbApiKey.trim() || undefined,
        telegramApiId: apiId ? Number(apiId) : undefined,
        telegramApiHash: keyDraft.telegramApiHash.trim() || undefined,
        telegramSession: keyDraft.telegramSession.trim() || undefined,
        telegramChannels: channels.length ? channels : undefined,
        telegramSearchBot: bot || null,
      });
      setKeyNotice({ kind: "success", text: "Your keys are saved on this device. The catalog and Telegram streaming now use them — press Test API Keys & Connections to verify." });
      // Refresh server-rendered data so the mode flips without a manual reload.
      router.refresh();
      void loadSettings();
    } catch (err) {
      setKeyNotice({ kind: "error", text: err instanceof Error ? err.message : "Could not save your keys." });
    } finally {
      setSavingKeys(false);
    }
  }

  function clearKeys() {
    clearUserConfig();
    setKeyDraft({ ...EMPTY_DRAFT });
    setKeyNotice({ kind: "success", text: "Your keys were removed from this device. The app falls back to the built-in demo catalog." });
    router.refresh();
    void loadSettings();
  }

  async function saveLanCache() {
    const url = lanCacheDraft.trim().replace(/\/+$/, "");
    if (url && !/^https?:\/\//i.test(url)) {
      setLanCacheNotice({ kind: "error", text: "LAN cache URL must start with http:// or https:// — or leave it empty to disable." });
      return;
    }
    setProbingLanCache(true);
    setLanCacheNotice(null);
    try {
      setLanCacheUrl(url);
      if (!url) {
        setLanCacheNotice({ kind: "success", text: "LAN cache disabled — streaming directly from the server." });
        return;
      }
      const ok = await probeLanCache(url, true);
      setLanCacheNotice(ok
        ? { kind: "success", text: `LAN cache connected at ${url} — films you watch are cached on the drive.` }
        : { kind: "error", text: `Saved, but nothing answered at ${url} yet. Playback falls back to the direct server until it is reachable. Start the proxy with: ORIGIN=<your-nebula-url> node server.js` });
    } finally {
      setProbingLanCache(false);
    }
  }

  async function saveSearchBot() {
    setSavingSearchBot(true);
    setSearchBotNotice(null);
    try {
      const res = await apiFetch("/api/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "set-search-bot", bot: searchBotDraft.trim() }),
      });
      const body = (await res.json().catch(() => ({}))) as { searchBot?: string | null; error?: string };
      if (!res.ok) throw new Error(body.error ?? "Could not save Telegram search bot.");
      setData((current) => current ? { ...current, searchBot: body.searchBot ?? null } : current);
      setSearchBotNotice({ kind: "success", text: body.searchBot ? "Telegram search bot saved." : "Telegram search bot cleared." });
    } catch (err) {
      setSearchBotNotice({ kind: "error", text: err instanceof Error ? err.message : "Could not save Telegram search bot." });
    } finally {
      setSavingSearchBot(false);
    }
  }

  async function runProbes() {
    setProbing(true);
    setProbeError(null);
    try {
      const res = await apiFetch("/api/health?probe=1", { cache: "no-store" });
      const body = (await res.json().catch(() => ({}))) as ProbeResponse & { error?: string };
      if (!res.ok) {
        throw new Error(body.error ?? "Connection test failed (HTTP " + res.status + ").");
      }
      if (!body.probes) throw new Error("The server did not return connection diagnostics.");
      setProbes(body.probes);
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : "Could not test connections.");
    } finally {
      setProbing(false);
    }
  }

  async function mutate(action: "add" | "remove", channel: string) {
    setNotice(null);
    setWorkingChannel(action + ":" + channel);
    try {
      const res = await apiFetch("/api/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, channel }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        channels?: string[];
        error?: string;
      };
      if (!res.ok) {
        throw new Error(body.error ?? "Could not " + action + " channel (HTTP " + res.status + ").");
      }
      if (!body.channels) throw new Error("The server did not confirm the channel update.");

      setData((current) => (current ? { ...current, channels: body.channels! } : current));
      setNewChannel("");
      setNotice({
        kind: "success",
        text: action === "add" ? "Channel added successfully." : "Channel removed successfully.",
      });
    } catch (err) {
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Channel update failed. Please try again.",
      });
    } finally {
      setWorkingChannel(null);
    }
  }

  const environmentChannels = data?.environmentChannels ?? [];
  const isEnvironmentChannel = (channel: string) =>
    environmentChannels.some((item) =>
      item.replace(/^@/, "").toLowerCase() === channel.replace(/^@/, "").toLowerCase()
    );

  const storageLabel: Record<SettingsData["storage"], string> = {
    neon: "Neon Postgres (synced)",
    supabase: "Supabase Postgres (synced)",
    postgres: "Postgres (synced)",
    file: "Local file (self-hosted)",
    readonly: "Read-only (use env vars)",
  };

  return (
    <div className="mx-auto max-w-3xl px-[4vw] pb-16 pt-10">
      <h1 className="mb-8 text-2xl font-black">Settings</h1>

      {loading ? (
        <div className="flex items-center gap-4 py-8" role="status">
          <div className="spinner" />
          <p className="text-sm text-white/60">Loading settings…</p>
        </div>
      ) : loadError ? (
        <section className="rounded-xl border border-rose-400/30 bg-[var(--nb-surface)] p-6" role="alert">
          <h2 className="mb-2 text-lg font-bold">Settings could not be loaded</h2>
          <p className="mb-5 text-sm text-rose-200">{loadError}</p>
          <Focusable
            id="settings-retry"
            onClick={() => {
              setLoading(true);
              setLoadError(null);
              void loadSettings();
            }}
            className="rounded-lg bg-white/10 px-4 py-2 text-sm font-bold hover:bg-white/20"
          >
            Try again
          </Focusable>
        </section>
      ) : data ? (
        <div className="space-y-6">
          <section className="rounded-xl border border-white/10 bg-[var(--nb-surface)] p-6">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg font-bold">System &amp; API Readiness</h2>
              <Focusable
                id="test-keys"
                onClick={() => void runProbes()}
                disabled={probing}
                className="rounded-lg bg-white/10 px-4 py-2 text-xs font-bold hover:bg-[var(--nb-accent)] disabled:opacity-50"
              >
                {probing ? "Testing…" : "Test API Keys & Connections"}
              </Focusable>
            </div>

            <dl className="space-y-3 text-sm">
              <div className="flex justify-between gap-4">
                <dt className="text-white/60">App</dt>
                <dd className="font-semibold">{data.app}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-white/60">Catalog mode</dt>
                <dd className="font-semibold">
                  {data.mode === "demo" ? (
                    <span className="badge badge-outline">DEMO</span>
                  ) : (
                    <span className="badge badge-quality">TMDB</span>
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-white/60">TMDB catalog</dt>
                <dd className={data.tmdbConfigured ? "font-semibold text-emerald-400" : "font-semibold text-amber-400"}>
                  {data.tmdbConfigured ? "Configured" : "Not configured"}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-white/60">Telegram streaming</dt>
                <dd className="font-semibold">
                  {data.telegramConfigured ? (
                    <span className="text-emerald-400">Configured</span>
                  ) : (
                    <span className="text-amber-400">Not configured</span>
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-white/60">Persistence</dt>
                <dd className="text-right font-semibold">
                  <span className={data.canPersist ? "text-emerald-400" : "text-white/50"}>
                    {storageLabel[data.storage]}
                  </span>
                </dd>
              </div>
            </dl>

            {probeError && (
              <p role="alert" className="mt-4 rounded-lg border border-rose-400/30 bg-rose-400/10 p-3 text-xs text-rose-200">
                {probeError}
              </p>
            )}

            {probes && (
              <div className="mt-5 space-y-2 rounded-lg border border-white/10 bg-black/25 p-4 text-xs">
                {(
                  [
                    ["TMDB API", probes.tmdb],
                    ["Telegram MTProto", probes.telegram],
                    ["Database (Neon / Supabase)", probes.database],
                  ] as const
                ).map(([label, p]) => (
                  <div key={label} className="flex items-start justify-between gap-4">
                    <span className="font-semibold text-white/80">{label}</span>
                    <span
                      className={
                        p.ok
                          ? "text-right text-emerald-400"
                          : p.configured
                            ? "text-right text-rose-400"
                            : "text-right text-white/45"
                      }
                    >
                      {p.ok ? "✓ " : p.configured ? "✕ " : "— "}
                      {p.detail}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-white/10 bg-[var(--nb-surface)] p-6">
            <h2 className="mb-1 text-lg font-bold">Your API keys — stored on this device only</h2>
            <p className="mb-4 text-xs leading-relaxed text-white/55">
              Enter your own keys to replace the built-in demo catalog with the real TMDB catalog and
              stream from your own Telegram channels. They are saved per user, on this device
              (browser storage), and sent only to this site&apos;s server — never to anyone else, and never
              written to the server disk.
            </p>
            <div className={keyLoaded ? "space-y-3" : "space-y-3 opacity-60"} aria-busy={!keyLoaded}>
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-white/60">TMDB API key</span>
                <input
                  value={keyDraft.tmdbApiKey}
                  onChange={(e) => setKeyDraft((d) => ({ ...d, tmdbApiKey: e.target.value }))}
                  placeholder="themoviedb.org → Settings → API (free)"
                  aria-label="TMDB API key"
                  autoComplete="off"
                  className="w-full rounded-lg border border-white/15 bg-[var(--nb-surface-2)] px-4 py-2.5 text-sm outline-none placeholder:text-white/25 focus:border-white/40"
                />
              </label>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-white/60">Telegram API ID</span>
                  <input
                    value={keyDraft.telegramApiId}
                    onChange={(e) => setKeyDraft((d) => ({ ...d, telegramApiId: e.target.value }))}
                    placeholder="my.telegram.org (digits)"
                    aria-label="Telegram API ID"
                    inputMode="numeric"
                    autoComplete="off"
                    className="w-full rounded-lg border border-white/15 bg-[var(--nb-surface-2)] px-4 py-2.5 text-sm outline-none placeholder:text-white/25 focus:border-white/40"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-white/60">Telegram API hash</span>
                  <input
                    value={keyDraft.telegramApiHash}
                    onChange={(e) => setKeyDraft((d) => ({ ...d, telegramApiHash: e.target.value }))}
                    placeholder="32-character hash"
                    aria-label="Telegram API hash"
                    autoComplete="off"
                    className="w-full rounded-lg border border-white/15 bg-[var(--nb-surface-2)] px-4 py-2.5 text-sm outline-none placeholder:text-white/25 focus:border-white/40"
                  />
                </label>
              </div>
              <label className="block">
                <span className="mb-1 block text-xs font-semibold text-white/60">Telegram session string</span>
                <input
                  value={keyDraft.telegramSession}
                  onChange={(e) => setKeyDraft((d) => ({ ...d, telegramSession: e.target.value }))}
                  placeholder="1<AccountId>:... generated with `npm run session` on a PC"
                  aria-label="Telegram session string"
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-lg border border-white/15 bg-[var(--nb-surface-2)] px-4 py-2.5 text-sm outline-none placeholder:text-white/25 focus:border-white/40"
                />
                <span className="mt-1 block text-[11px] text-white/40">
                  Grants access to your Telegram account — keep it private. If invalidated, generate a fresh one and update it here.
                </span>
              </label>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-white/60">Your Telegram channels</span>
                  <input
                    value={keyDraft.telegramChannels}
                    onChange={(e) => setKeyDraft((d) => ({ ...d, telegramChannels: e.target.value }))}
                    placeholder="channel1, channel2, -1001234…"
                    aria-label="Your Telegram channels"
                    autoComplete="off"
                    className="w-full rounded-lg border border-white/15 bg-[var(--nb-surface-2)] px-4 py-2.5 text-sm outline-none placeholder:text-white/25 focus:border-white/40"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-xs font-semibold text-white/60">Your Telegram search bot</span>
                  <input
                    value={keyDraft.telegramSearchBot}
                    onChange={(e) => setKeyDraft((d) => ({ ...d, telegramSearchBot: e.target.value }))}
                    placeholder="@YourMovieSearchBot (optional)"
                    aria-label="Your Telegram search bot"
                    autoComplete="off"
                    className="w-full rounded-lg border border-white/15 bg-[var(--nb-surface-2)] px-4 py-2.5 text-sm outline-none placeholder:text-white/25 focus:border-white/40"
                  />
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <Focusable
                  id="keys-save"
                  onClick={() => void saveKeys()}
                  disabled={savingKeys || !keyLoaded}
                  className="rounded-lg bg-[var(--nb-accent)] px-5 py-2.5 text-sm font-bold hover:brightness-110 disabled:opacity-50"
                >
                  {savingKeys ? "Saving…" : "Save my keys"}
                </Focusable>
                <Focusable
                  id="keys-clear"
                  onClick={() => clearKeys()}
                  disabled={savingKeys || !keyLoaded}
                  className="rounded-lg bg-white/10 px-5 py-2.5 text-sm font-bold text-white/70 hover:bg-white/20 disabled:opacity-50"
                >
                  Remove keys
                </Focusable>
                {data?.userKeys && (
                  <span className="text-xs text-white/45">
                    Server received:{" "}
                    {data.userKeys.tmdb ? "TMDB ✓" : "TMDB —"}
                    {" \u00b7 "}
                    {data.userKeys.telegram ? "Telegram ✓" : "Telegram —"}
                  </span>
                )}
              </div>
              {keyNotice && (
                <p role={keyNotice.kind === "error" ? "alert" : "status"}
                  className={"rounded-lg p-3 text-xs " + (keyNotice.kind === "error" ? "bg-rose-400/10 text-rose-200" : "bg-emerald-400/10 text-emerald-200")}>
                  {keyNotice.text}
                </p>
              )}
            </div>
          </section>

          <section className="rounded-xl border border-white/10 bg-[var(--nb-surface)] p-6">
            <h2 className="mb-1 text-lg font-bold">Telegram movie search bot</h2>
            <p className="mb-4 text-xs leading-relaxed text-white/55">
              Optional. Enter the username of the existing movie-search bot (not its promotional channel).
              Nebula sends the movie title from your signed-in Telegram user account, reads its reply buttons,
              and requests the file you select. No bot token is needed.
            </p>
            {data.environmentSearchBot ? (
              <p className="rounded-lg bg-white/5 p-3 text-sm text-white/75">
                Using deployment setting <strong>@{data.environmentSearchBot}</strong>. Change TELEGRAM_SEARCH_BOT in your hosting environment to replace it.
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                <input
                  value={searchBotDraft}
                  onChange={(e) => setSearchBotDraft(e.target.value)}
                  placeholder="@YourMovieSearchBot"
                  aria-label="Telegram movie search bot username"
                  disabled={!data.canPersist || savingSearchBot}
                  className="min-w-0 flex-1 rounded-lg border border-white/15 bg-[var(--nb-surface-2)] px-4 py-2.5 text-sm outline-none placeholder:text-white/25 focus:border-white/40 disabled:opacity-50"
                />
                <Focusable
                  id="search-bot-save"
                  onClick={() => void saveSearchBot()}
                  disabled={!data.canPersist || savingSearchBot}
                  className="rounded-lg bg-[var(--nb-accent)] px-5 py-2.5 text-sm font-bold hover:brightness-110 disabled:opacity-50"
                >
                  {savingSearchBot ? "Saving…" : "Save bot"}
                </Focusable>
              </div>
            )}
            {!data.canPersist && !data.environmentSearchBot && (
              <p className="mt-3 text-xs text-amber-200/80">
                This deployment is read-only. Set TELEGRAM_SEARCH_BOT in the deployment environment to configure the bot.
              </p>
            )}
            {searchBotNotice && (
              <p role={searchBotNotice.kind === "error" ? "alert" : "status"}
                className={"mt-3 rounded-lg p-3 text-xs " + (searchBotNotice.kind === "error" ? "bg-rose-400/10 text-rose-200" : "bg-emerald-400/10 text-emerald-200")}>
                {searchBotNotice.text}
              </p>
            )}
          </section>

          <section className="rounded-xl border border-white/10 bg-[var(--nb-surface)] p-6">
            <h2 className="mb-1 text-lg font-bold">LAN cache (pendrive on your network)</h2>
            <p className="mb-4 text-xs leading-relaxed text-white/55">
              Optional, per device. Address of a Nebula LAN cache proxy running on your home network —
              a Raspberry Pi, PC or laptop with a pendrive attached, or the Jio ONT router&apos;s USB share
              mounted on it. Films you watch are cached on the drive, so replays, seeks and rewinds load
              over LAN instead of re-downloading from Telegram, and keep playing if the internet drops.
              See docs/LAN-CACHE.md in the repo for the 5-minute setup. Leave empty to stream directly.
            </p>
            <div className="flex flex-wrap gap-2">
              <input
                value={lanCacheDraft}
                onChange={(e) => setLanCacheDraft(e.target.value)}
                placeholder="http://192.168.1.9:8080"
                aria-label="LAN cache proxy URL"
                className="min-w-0 flex-1 rounded-lg border border-white/15 bg-[var(--nb-surface-2)] px-4 py-2.5 text-sm outline-none placeholder:text-white/25 focus:border-white/40"
              />
              <Focusable
                id="lan-cache-save"
                onClick={() => void saveLanCache()}
                disabled={probingLanCache}
                className="rounded-lg bg-[var(--nb-accent)] px-5 py-2.5 text-sm font-bold hover:brightness-110 disabled:opacity-50"
              >
                {probingLanCache ? "Checking…" : "Save cache"}
              </Focusable>
            </div>
            {lanCacheNotice && (
              <p role={lanCacheNotice.kind === "error" ? "alert" : "status"}
                className={"mt-3 rounded-lg p-3 text-xs " + (lanCacheNotice.kind === "error" ? "bg-rose-400/10 text-rose-200" : "bg-emerald-400/10 text-emerald-200")}>
                {lanCacheNotice.text}
              </p>
            )}
          </section>

          <section className="rounded-xl border border-white/10 bg-[var(--nb-surface)] p-6">
            <h2 className="mb-1 text-lg font-bold">Channels</h2>
            <p className="mb-4 text-xs leading-relaxed text-white/50">
              Telegram channels Nebula searches for movies. The account in
              TELEGRAM_SESSION must already be a member (and authorized) — Nebula
              never joins channels by itself.
            </p>

            <ul className="mb-4 space-y-2">
              {data.channels.length === 0 && (
                <li className="rounded-lg bg-white/5 p-3 text-sm text-white/50">
                  No channels configured. Set TELEGRAM_CHANNELS or add one below.
                </li>
              )}
              {data.channels.map((channel, i) => (
                <li
                  key={channel}
                  className="flex items-center justify-between gap-3 rounded-lg bg-white/5 px-4 py-3"
                >
                  <span className="min-w-0 break-all font-semibold">@{channel.replace(/^@/, "")}</span>
                  {data.canPersist && !isEnvironmentChannel(channel) ? (
                    <Focusable
                      id={"ch-rm-" + i}
                      onClick={() => void mutate("remove", channel)}
                      disabled={workingChannel !== null}
                      className="shrink-0 rounded-md px-3 py-1 text-xs font-bold text-white/60 hover:bg-[var(--nb-accent)] hover:text-white disabled:opacity-50"
                    >
                      {workingChannel === "remove:" + channel ? "Removing…" : "Remove"}
                    </Focusable>
                  ) : (
                    <span className="shrink-0 rounded-md bg-white/5 px-3 py-1 text-xs text-white/45">
                      {isEnvironmentChannel(channel) ? "Environment" : "Read-only"}
                    </span>
                  )}
                </li>
              ))}
            </ul>

            <div className="flex flex-wrap gap-2">
              <input
                value={newChannel}
                onChange={(e) => setNewChannel(e.target.value)}
                placeholder="Channel username or -100…"
                aria-label="Telegram channel username or ID"
                disabled={workingChannel !== null}
                className="min-w-0 flex-1 rounded-lg border border-white/15 bg-[var(--nb-surface-2)] px-4 py-2.5 text-sm outline-none placeholder:text-white/25 focus:border-white/40 disabled:opacity-50"
              />
              <Focusable
                id="ch-add"
                onClick={() => newChannel.trim() && void mutate("add", newChannel.trim())}
                disabled={!data.canPersist || !newChannel.trim() || workingChannel !== null}
                className="rounded-lg bg-[var(--nb-accent)] px-5 py-2.5 text-sm font-bold hover:brightness-110 disabled:opacity-50"
              >
                {workingChannel?.startsWith("add:") ? "Adding…" : "Add"}
              </Focusable>
            </div>
            {!data.canPersist && (
              <p className="mt-3 rounded-lg border border-amber-300/20 bg-amber-300/5 p-3 text-xs leading-relaxed text-amber-100/80">
                This deployment is read-only. You can still use the channels listed above, but edits cannot be saved here. Set TELEGRAM_CHANNELS in your deployment environment, or connect a database / writable self-hosted storage to manage channels in this page.
              </p>
            )}
            {data.canPersist && environmentChannels.length > 0 && (
              <p className="mt-3 text-xs leading-relaxed text-white/45">
                Channels marked Environment are controlled by TELEGRAM_CHANNELS in your deployment settings and cannot be removed here.
              </p>
            )}
            {notice && (
              <p
                role={notice.kind === "error" ? "alert" : "status"}
                className={"mt-3 rounded-lg p-3 text-xs " + (notice.kind === "error" ? "bg-rose-400/10 text-rose-200" : "bg-emerald-400/10 text-emerald-200")}
              >
                {notice.text}
              </p>
            )}
          </section>

          <section className="rounded-xl border border-white/10 bg-[var(--nb-surface)] p-6 text-sm leading-relaxed text-white/60">
            <h2 className="mb-3 text-lg font-bold text-white/90">About</h2>
            <p>
              Nebula is a personal streaming front-end for LG webOS TVs. It catalogs
              movies via TMDB and streams media files the operator is authorized to
              access (e.g. their own Telegram channels). Stream responsibly: you are
              responsible for complying with the laws and terms that apply to the
              content you serve.
            </p>
          </section>
        </div>
      ) : null}
    </div>
  );
}
