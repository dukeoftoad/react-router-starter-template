"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Focusable } from "@/components/tv/SpatialNav";
import type { MovieSummary } from "@/lib/types";
import { getResume, saveResume, clearResume } from "@/lib/resume";
import { formatClock } from "@/lib/format";

/**
 * Landscape movie card used in carousels and grids.
 * Focus scales it up and reveals the title + meta overlay.
 */
export function MovieCard({
  movie,
  id,
  showProgress = false,
}: {
  movie: MovieSummary;
  id: string;
  showProgress?: boolean;
}) {
  const router = useRouter();
  const [progress, setProgress] = useState<number | null>(null);

  function handleClick() {
    if (showProgress) {
      const r = getResume(movie.id);
      if (r) saveResume(r); // bump recency
    }
    router.push(`/movie/${movie.id}`);
  }

  function progressFor(): number | null {
    if (!showProgress) return null;
    const r = getResume(movie.id);
    if (!r || r.duration <= 0) return null;
    return Math.min(1, r.position / r.duration);
  }

  // Re-read progress on each render cycle of focus (cheap, localStorage)
  function readProgress() {
    setProgress(progressFor());
  }

  const pct = progress ?? progressFor();

  return (
    <Focusable
      id={id}
      className="card-focus group relative block w-[24vw] min-w-[220px] max-w-[340px] shrink-0 overflow-hidden bg-[var(--nb-surface)] text-left"
      onClick={handleClick}
      onFocus={readProgress}
    >
      <div className="relative aspect-video w-full overflow-hidden">
        {movie.backdrop || movie.poster ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={movie.backdrop || movie.poster || ""}
            alt=""
            loading="lazy"
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-[#1c1c28] to-[#2a2a3d] text-3xl">
            🎬
          </div>
        )}
        {/* Info overlay shown when focused */}
        <div className="pointer-events-none absolute inset-0 flex flex-col justify-end bg-gradient-to-t from-black/90 via-black/40 to-transparent p-3 opacity-0 transition-opacity duration-150 group-focus:opacity-100">
          <p className="line-clamp-2 text-sm font-bold leading-tight">{movie.title}</p>
          <div className="mt-1 flex items-center gap-2 text-[11px] font-semibold text-white/70">
            {movie.year && <span>{movie.year}</span>}
            {movie.rating != null && (
              <span className="text-[#f5d76e]">★ {movie.rating.toFixed(1)}</span>
            )}
          </div>
        </div>
        {pct != null && (
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-white/25">
            <div className="h-full bg-[var(--nb-accent)]" style={{ width: `${Math.round(pct * 100)}%` }} />
          </div>
        )}
      </div>
    </Focusable>
  );
}

/** Portrait poster variant (used on the details page for similar movies). */
export function PosterCard({ movie, id }: { movie: MovieSummary; id: string }) {
  const router = useRouter();
  return (
    <Focusable
      id={id}
      className="card-focus group relative block w-[12vw] min-w-[120px] max-w-[180px] shrink-0 overflow-hidden bg-[var(--nb-surface)] text-left"
      onClick={() => router.push(`/movie/${movie.id}`)}
    >
      <div className="relative aspect-[2/3] w-full">
        {movie.poster || movie.backdrop ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={movie.poster || movie.backdrop || ""}
            alt={movie.title}
            loading="lazy"
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-[#1c1c28] to-[#2a2a3d] p-2 text-center text-xs">
            {movie.title}
          </div>
        )}
      </div>
      <p className="line-clamp-1 px-2 py-2 text-xs font-semibold text-white/85">{movie.title}</p>
    </Focusable>
  );
}

/** Card for the Continue Watching row with explicit resume info. */
export function ResumeCard({
  movieId,
  title,
  backdrop,
  position,
  duration,
  id,
}: {
  movieId: number;
  title: string;
  backdrop: string | null;
  position: number;
  duration: number;
  id: string;
}) {
  const router = useRouter();
  const pct = duration > 0 ? Math.min(1, position / duration) : 0;
  return (
    <div className="relative w-[24vw] min-w-[220px] max-w-[340px] shrink-0">
      <Focusable
        id={id}
        className="card-focus group relative block w-full overflow-hidden bg-[var(--nb-surface)] text-left"
        onClick={() => router.push(`/movie/${movieId}`)}
      >
        <div className="relative aspect-video w-full overflow-hidden">
          {backdrop ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={backdrop} alt="" loading="lazy" className="h-full w-full object-cover" />
          ) : (
            <div className="h-full w-full bg-gradient-to-br from-[#1c1c28] to-[#2a2a3d]" />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-black/85 to-transparent" />
          <div className="absolute bottom-2 left-3 right-3">
            <p className="line-clamp-1 text-sm font-bold">{title}</p>
            <p className="text-[11px] text-white/65">
              {formatClock(position)} / {formatClock(duration)}
            </p>
          </div>
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-white/25">
            <div className="h-full bg-[var(--nb-accent)]" style={{ width: `${Math.round(pct * 100)}%` }} />
          </div>
        </div>
      </Focusable>
      <button
        onClick={() => {
          clearResume(movieId);
          window.location.reload();
        }}
        className="absolute right-2 top-2 z-40 rounded-full bg-black/70 px-2 py-0.5 text-xs text-white/60 hover:text-white"
        aria-label={`Clear progress for ${title}`}
      >
        ✕
      </button>
    </div>
  );
}
