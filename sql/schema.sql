-- Nebula optional Postgres schema (compatible with Neon & Supabase)
-- Tables are also auto-created on first request when DATABASE_URL is set.

CREATE TABLE IF NOT EXISTS nebula_channels (
  channel TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS nebula_resume (
  movie_id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  poster TEXT,
  backdrop TEXT,
  position DOUBLE PRECISION NOT NULL DEFAULT 0,
  duration DOUBLE PRECISION NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nebula_resume_updated_at
  ON nebula_resume (updated_at DESC);
