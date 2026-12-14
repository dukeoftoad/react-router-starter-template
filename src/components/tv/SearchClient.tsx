"use client";

import { useEffect, useRef, useState } from "react";
import { CardGrid } from "@/components/tv/Row";
import { useNav } from "@/components/tv/SpatialNav";
import type { MovieSummary } from "@/lib/types";
import { apiFetch } from "@/lib/userConfigClient";

/** Search with automatic input focus for touch and TV keyboard users. */
export function SearchClient({ genres }: { genres: { id: number; name: string }[] }) {
  const nav = useNav();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<MovieSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    const q = query.trim();
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      if (!q) {
        setResults([]);
        setSearchError(null);
        setBusy(false);
        return;
      }
      setBusy(true);
      setSearchError(null);
      try {
        const res = await apiFetch("/api/search?q=" + encodeURIComponent(q), { signal: controller.signal });
        if (!res.ok) throw new Error("Search request failed (HTTP " + res.status + ").");
        const data = (await res.json()) as { items?: MovieSummary[] };
        if (!controller.signal.aborted) setResults(data.items ?? []);
      } catch (err) {
        if (!controller.signal.aborted) {
          setResults([]);
          setSearchError(err instanceof Error ? err.message : "Search is temporarily unavailable.");
        }
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    }, q ? 450 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const searching = query.trim().length > 0;
  return (
    <div className="pb-16 pt-8">
      <h1 className="mb-6 px-[4vw] text-2xl font-black">Search</h1>
      <div className="mb-8 px-[4vw]">
        <input
          id="nebula-search-input"
          name="q"
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onFocus={() => nav.setSuspended(true)}
          onBlur={() => nav.setSuspended(false)}
          placeholder="Type a movie title…"
          aria-label="Search movies"
          className="w-full max-w-xl rounded-lg border border-white/15 bg-[var(--nb-surface)] px-5 py-4 text-lg font-semibold text-white outline-none placeholder:text-white/30 focus:border-white/40"
          autoComplete="off"
          inputMode="search"
          autoFocus
        />
        <p className="mt-2 text-xs text-white/40">Start typing, or use the Magic Remote keyboard on your TV.</p>
      </div>
      {searching ? (
        searchError ? (
          <p role="alert" className="px-[4vw] text-sm text-rose-300">{searchError}</p>
        ) : busy ? (
          <div className="spinner mx-auto mt-10" role="status" aria-label="Searching" />
        ) : results.length > 0 ? (
          <CardGrid items={results} idPrefix="search" />
        ) : (
          <p className="px-[4vw] text-sm text-white/50">No results for “{query}”.</p>
        )
      ) : (
        <div>
          <h2 className="mb-3 px-[4vw] text-lg font-bold text-white/95">Browse by genre</h2>
          <div className="flex flex-wrap gap-3 px-[4vw]">
            {genres.map((g) => (
              <a key={g.id} href={"/genre/" + g.id + "?name=" + encodeURIComponent(g.name)} className="rounded-md bg-white/10 px-6 py-3 text-sm font-bold text-white/85 hover:bg-[var(--nb-accent)]">
                {g.name}
              </a>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
