"use client";

/** Paginated genre grid with accessible loading and retry feedback. */
import { useState } from "react";
import { CardGrid, LoadMoreButton } from "@/components/tv/Row";
import { Focusable } from "@/components/tv/SpatialNav";
import type { MovieSummary } from "@/lib/types";
import { apiFetch } from "@/lib/userConfigClient";

export function GenreClient({
  genreId,
  genreName,
  initialItems,
  initialHasMore,
}: {
  genreId: number;
  genreName: string;
  initialItems: MovieSummary[];
  initialHasMore: boolean;
}) {
  const [items, setItems] = useState(initialItems);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [error, setError] = useState<string | null>(null);

  async function loadMore() {
    if (loading || !hasMore) return;
    setLoading(true);
    setError(null);
    try {
      const next = page + 1;
      const res = await apiFetch("/api/catalog/genre/" + genreId + "?page=" + next);
      const data = (await res.json().catch(() => ({}))) as {
        items?: MovieSummary[];
        totalPages?: number;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error ?? "Could not load more movies (HTTP " + res.status + ").");
      }
      const got = data.items ?? [];
      setItems((prev) => [...prev, ...got]);
      setPage(next);
      setHasMore(got.length > 0 && (data.totalPages ?? 1) > next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load more movies. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="pb-16 pt-8">
      <h1 className="mb-6 px-[4vw] text-2xl font-black">{genreName}</h1>
      {items.length > 0 ? (
        <CardGrid items={items} idPrefix="genre" />
      ) : (
        <p className="px-[4vw] text-sm text-white/55">No movies are available in this genre right now.</p>
      )}
      {error ? (
        <div className="mx-[4vw] mt-5 rounded-lg border border-rose-400/25 bg-rose-400/10 p-4" role="alert">
          <p className="mb-3 text-sm text-rose-200">{error}</p>
          <Focusable
            id="genre-retry"
            onClick={() => void loadMore()}
            disabled={loading}
            className="rounded-md bg-white/10 px-4 py-2 text-sm font-bold hover:bg-white/20 disabled:opacity-50"
          >
            {loading ? "Retrying…" : "Try again"}
          </Focusable>
        </div>
      ) : (
        <LoadMoreButton id="genre-more" onClick={loadMore} loading={loading} done={!hasMore} />
      )}
    </div>
  );
}
