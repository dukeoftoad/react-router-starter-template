"use client";

import { Focusable } from "@/components/tv/SpatialNav";
import { MovieCard, PosterCard } from "@/components/tv/MovieCard";
import type { CatalogRow, MovieSummary } from "@/lib/types";

/** Horizontal Netflix-style carousel row. */
export function Row({ row, idPrefix }: { row: CatalogRow; idPrefix: string }) {
  if (row.items.length === 0) return null;
  return (
    <section className="mb-8">
      <h2 className="mb-3 px-[4vw] text-lg font-bold text-white/95 md:text-xl">{row.title}</h2>
      <div className="row-fade no-scrollbar overflow-x-auto px-[4vw] pb-4">
        <div className="flex gap-3">
          {row.items.map((m, i) => (
            <MovieCard key={`${row.key}-${m.id}`} movie={m} id={`${idPrefix}-${row.key}-${i}`} />
          ))}
        </div>
      </div>
    </section>
  );
}

/** Grid of cards (search results, genre pages). */
export function CardGrid({ items, idPrefix }: { items: MovieSummary[]; idPrefix: string }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-x-4 gap-y-6 px-[4vw]">
      {items.map((m, i) => (
        <div key={m.id} className="w-full">
          <MovieCard movie={m} id={`${idPrefix}-${i}`} />
        </div>
      ))}
    </div>
  );
}

/** Poster row (similar movies on the details page). */
export function PosterRow({ title, items, idPrefix }: { title: string; items: MovieSummary[]; idPrefix: string }) {
  if (items.length === 0) return null;
  return (
    <section className="mt-10">
      <h2 className="mb-3 px-[4vw] text-lg font-bold text-white/95 md:text-xl">{title}</h2>
      <div className="row-fade no-scrollbar overflow-x-auto px-[4vw] pb-4">
        <div className="flex gap-3">
          {items.map((m, i) => (
            <PosterCard key={m.id} movie={m} id={`${idPrefix}-${i}`} />
          ))}
        </div>
      </div>
    </section>
  );
}

/** Focusable "Load more" for paginated grids. */
export function LoadMoreButton({
  id,
  onClick,
  loading,
  done,
}: {
  id: string;
  onClick: () => void;
  loading: boolean;
  done: boolean;
}) {
  if (done) return null;
  return (
    <div className="mt-6 flex justify-center">
      <Focusable
        id={id}
        onClick={onClick}
        disabled={loading}
        className="rounded-md border border-white/20 bg-white/5 px-8 py-3 text-sm font-bold text-white/90 hover:bg-white/15"
      >
        {loading ? "Loading…" : "Load more"}
      </Focusable>
    </div>
  );
}
