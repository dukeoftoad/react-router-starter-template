/**
 * Serverless-friendly Postgres client (Neon / Supabase / local Postgres).
 *
 * - Neon URLs use the Neon HTTP SQL API (`neon()` from @neondatabase/serverless),
 *   which is plain `fetch` and therefore works identically on Cloudflare
 *   Workers, Vercel and Node. This is the primary deployment target.
 * - Every other Postgres (Supabase, local Docker, self-host) uses postgres.js
 *   over raw TCP. That driver needs node:net/node:tls, so it is loaded through
 *   a runtime-only dynamic import: it works in Node (Docker / self-host) and
 *   simply stays unavailable inside the Workers bundle, where the app then
 *   degrades to the environment/file layers.
 */
import { neon } from "@neondatabase/serverless";
import { databaseUrl } from "@/lib/env";

/** Minimal postgres.js-compatible tagged-template client used across the app.
 *  T is the full result type (an array of rows), matching postgres.js generics. */
export interface SqlClient {
  <T = Record<string, unknown>[]>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

interface DbCache { sql?: SqlClient | null; schemaReady?: Promise<void>; }
const g = globalThis as unknown as { __nbDb?: DbCache };
const cache: DbCache = (g.__nbDb ??= {});

export function dbProvider(): "neon" | "supabase" | "postgres" | null {
  const url = databaseUrl(); if (!url) return null;
  const lower = url.toLowerCase();
  if (lower.includes("neon.tech")) return "neon";
  if (lower.includes("supabase.co") || lower.includes("supabase.com")) return "supabase";
  return "postgres";
}

function tagToClient(run: (text: string, params: unknown[]) => Promise<unknown[]>): SqlClient {
  return (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0];
    for (let i = 0; i < values.length; i++) text += `$${i + 1}` + strings[i + 1];
    return (await run(text, values)) as unknown;
  }) as SqlClient;
}

function neonClient(url: string): SqlClient {
  const sql = neon(url) as unknown as (text: string, params: unknown[]) => Promise<unknown[]>;
  return tagToClient(sql);
}

async function postgresClient(url: string): Promise<SqlClient | null> {
  try {
    // Runtime-only import (untraceable by bundlers): keeps postgres.js and its
    // node:net / node:tls dependencies out of the Cloudflare Workers bundle.
    // In Node (Docker / self-host) it resolves normally.
    const load = new Function("m", "return import(m)") as (m: string) => Promise<{
      default: (url: string, opts?: Record<string, unknown>) => SqlClient;
    }>;
    const mod = await load("postgres");
    const isLocal = url.includes("localhost") || url.includes("127.0.0.1") || url.includes("sslmode=disable");
    return mod.default(url, { ssl: isLocal ? false : "require", max: 3, idle_timeout: 20, connect_timeout: 8, prepare: false }) as SqlClient;
  } catch (err) {
    console.warn("[nebula] postgres.js unavailable in this runtime; DB layer disabled:", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function ensureSchema(): Promise<SqlClient | null> {
  if (!cache.sql) {
    const url = databaseUrl(); if (!url) return null;
    cache.sql = dbProvider() === "neon" ? neonClient(url) : await postgresClient(url);
    if (!cache.sql) return null;
  }
  if (!cache.schemaReady) {
    cache.schemaReady = (async () => {
      const sql = cache.sql!;
      await sql`CREATE TABLE IF NOT EXISTS nebula_channels (channel TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
      await sql`CREATE TABLE IF NOT EXISTS nebula_resume (movie_id INTEGER PRIMARY KEY, title TEXT NOT NULL, poster TEXT, backdrop TEXT, position DOUBLE PRECISION NOT NULL DEFAULT 0, duration DOUBLE PRECISION NOT NULL DEFAULT 0, updated_at BIGINT NOT NULL)`;
      await sql`ALTER TABLE nebula_resume ADD COLUMN IF NOT EXISTS poster TEXT`;
      await sql`CREATE INDEX IF NOT EXISTS idx_nebula_resume_updated_at ON nebula_resume (updated_at DESC)`;
      await sql`CREATE TABLE IF NOT EXISTS nebula_app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
    })().catch((err) => { cache.schemaReady = undefined; throw err; });
  }
  await cache.schemaReady; return cache.sql;
}
