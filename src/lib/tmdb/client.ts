/**
 * TMDB v3 API client with response caching.
 * Docs: https://developer.themoviedb.org/reference
 */
import type { MovieSummary, MovieDetail, HomeData, CatalogRow } from "@/lib/types";
import { isTmdbConfigured, tmdbLanguage } from "@/lib/env";
import { requestTmdbKey } from "@/lib/reqctx";

const BASE = "https://api.themoviedb.org/3";

export class TmdbError extends Error {}

export class TmdbNotConfiguredError extends TmdbError {
  constructor() {
    super("TMDB_API_KEY is not configured");
  }
}

export function tmdbImage(path: string | null, size: "w300" | "w500" | "w780" | "w1280" | "original" = "w500"): string | null {
  if (!path) return null;
  return `https://image.tmdb.org/t/p/${size}${path}`;
}

async function tmdbFetch<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
  // Per-user key first (Settings → "Your API keys"), deployment env second.
  const key = (await requestTmdbKey()) ?? undefined;
  if (!key) throw new TmdbNotConfiguredError();
  const url = new URL(BASE + path);
  url.searchParams.set("api_key", key);
  url.searchParams.set("language", tmdbLanguage());
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    next: { revalidate: 3600 },
  });
  if (!res.ok) {
    throw new TmdbError(`TMDB ${path} failed: ${res.status}`);
  }
  return (await res.json()) as T;
}

/* ---------- raw TMDB shapes (subset of fields we use) ---------- */

interface RawMovie {
  id: number;
  title?: string;
  name?: string;
  overview?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  release_date?: string;
  vote_average?: number;
  genre_ids?: number[];
  tagline?: string;
  runtime?: number | null;
  genres?: { id: number; name: string }[];
}

/* ---------- mappers (pure, unit-tested) ---------- */

export function mapSummary(raw: RawMovie): MovieSummary {
  const yearMatch = raw.release_date?.match(/^(\d{4})/);
  return {
    id: raw.id,
    title: raw.title || raw.name || "Untitled",
    overview: raw.overview ?? "",
    poster: tmdbImage(raw.poster_path ?? null, "w500"),
    backdrop: tmdbImage(raw.backdrop_path ?? null, "w780"),
    year: yearMatch ? Number(yearMatch[1]) : null,
    rating: typeof raw.vote_average === "number" ? Math.round(raw.vote_average * 10) / 10 : null,
    genreIds: raw.genre_ids ?? (raw.genres ?? []).map((g) => g.id),
  };
}

export function mapDetail(raw: RawMovie, similar: RawMovie[]): MovieDetail {
  const summary = mapSummary(raw);
  const yearMatch = raw.release_date?.match(/^(\d{4})/);
  return {
    ...summary,
    tagline: raw.tagline ?? null,
    runtime: raw.runtime ?? null,
    genres: raw.genres ?? [],
    releaseDate: raw.release_date ?? null,
    year: yearMatch ? Number(yearMatch[1]) : summary.year,
    similar: similar.map(mapSummary).slice(0, 14),
  };
}

/* ---------- high-level queries ---------- */

interface RawListResponse {
  page: number;
  total_pages: number;
  total_results: number;
  results: RawMovie[];
}

export async function getHomeData(): Promise<Omit<HomeData, "demo">> {
  const [trending, popular, topRated, upcoming, genres] = await Promise.all([
    tmdbFetch<RawListResponse>("/trending/movie/week"),
    tmdbFetch<RawListResponse>("/movie/popular"),
    tmdbFetch<RawListResponse>("/movie/top_rated"),
    tmdbFetch<RawListResponse>("/movie/upcoming"),
    tmdbFetch<{ genres: { id: number; name: string }[] }>("/genre/movie/list"),
  ]);

  const rows: CatalogRow[] = [
    { key: "trending", title: "Trending This Week", items: trending.results.map(mapSummary) },
    { key: "popular", title: "Popular on Nebula", items: popular.results.map(mapSummary) },
    { key: "top", title: "Top Rated", items: topRated.results.map(mapSummary) },
    { key: "upcoming", title: "Coming Soon", items: upcoming.results.map(mapSummary) },
  ];

  return {
    rows: rows.map((r) => ({ ...r, items: r.items.slice(0, 20) })),
    hero: trending.results.slice(0, 5).map(mapSummary),
    genres: genres.genres ?? [],
  };
}

export async function getMovie(id: number): Promise<MovieDetail> {
  const [detail, similar] = await Promise.all([
    tmdbFetch<RawMovie>(`/movie/${id}`),
    tmdbFetch<RawListResponse>(`/movie/${id}/similar`),
  ]);
  return mapDetail(detail, similar.results ?? []);
}

export async function searchMovies(query: string, page = 1): Promise<{ items: MovieSummary[]; page: number; totalPages: number }> {
  const res = await tmdbFetch<RawListResponse>("/search/movie", { query, page });
  return {
    items: (res.results ?? []).map(mapSummary),
    page: res.page,
    totalPages: Math.min(res.total_pages ?? 1, 500),
  };
}

export async function discoverByGenre(genreId: number, page = 1): Promise<{ items: MovieSummary[]; page: number; totalPages: number }> {
  const res = await tmdbFetch<RawListResponse>("/discover/movie", {
    with_genres: genreId,
    page,
    sort_by: "popularity.desc",
  });
  return {
    items: (res.results ?? []).map(mapSummary),
    page: res.page,
    totalPages: Math.min(res.total_pages ?? 1, 500),
  };
}

export function isConfigured(): boolean {
  return isTmdbConfigured();
}
