"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Focusable } from "@/components/tv/SpatialNav";
import type { MovieSummary } from "@/lib/types";

/** Auto-rotating hero banner over the top trending movies. */
export function Hero({ movies }: { movies: MovieSummary[] }) {
  const router = useRouter();
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || movies.length <= 1) return;
    const t = setInterval(() => setIdx((i) => (i + 1) % movies.length), 9000);
    return () => clearInterval(t);
  }, [paused, movies.length]);

  if (movies.length === 0) return null;
  const m = movies[idx];

  return (
    <section
      className="relative -mt-16 flex min-h-[62vh] items-end overflow-hidden"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      {movies.map((mm, i) => (
        <div
          key={mm.id}
          className="absolute inset-0 transition-opacity duration-700"
          style={{ opacity: i === idx ? 1 : 0 }}
          aria-hidden={i !== idx}
        >
          {mm.backdrop || mm.poster ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={mm.backdrop || mm.poster || ""}
              alt=""
              className="h-full w-full object-cover"
              style={{ objectPosition: "center 20%" }}
            />
          ) : (
            <div className="h-full w-full bg-gradient-to-br from-[#181827] to-[#2a2a3d]" />
          )}
        </div>
      ))}
      <div className="hero-gradient absolute inset-0" />

      <div className="relative z-10 max-w-2xl px-[4vw] pb-14">
        <p className="mb-2 text-sm font-bold uppercase tracking-[0.2em] text-white/70">
          Featured
        </p>
        <h1 className="mb-3 text-4xl font-black leading-tight md:text-6xl">{m.title}</h1>
        <div className="mb-4 flex flex-wrap items-center gap-3 text-sm font-semibold text-white/80">
          {m.rating != null && (
            <span className="text-[#f5d76e]">★ {m.rating.toFixed(1)}</span>
          )}
          {m.year && <span>{m.year}</span>}
          <span className="text-white/40">•</span>
          <span>Movie</span>
        </div>
        <p className="mb-6 line-clamp-3 max-w-xl text-sm leading-relaxed text-white/85 md:text-base">
          {m.overview}
        </p>
        <div className="flex gap-3">
          <Focusable
            id="hero-play"
            autoFocus
            onClick={() => router.push(`/movie/${m.id}`)}
            className="flex items-center gap-2 rounded-md bg-white px-7 py-3 text-sm font-black text-black hover:bg-white/90"
          >
            ▶ Play
          </Focusable>
          <Focusable
            id="hero-info"
            onClick={() => router.push(`/movie/${m.id}`)}
            className="flex items-center gap-2 rounded-md bg-white/20 px-7 py-3 text-sm font-bold text-white backdrop-blur hover:bg-white/30"
          >
            ⓘ More Info
          </Focusable>
        </div>
        <div className="mt-6 flex gap-2">
          {movies.map((_, i) => (
            <span
              key={i}
              className={`h-1.5 rounded-full transition-all ${
                i === idx ? "w-6 bg-[var(--nb-accent)]" : "w-2 bg-white/50"
              }`}
            />
          ))}
        </div>
      </div>
    </section>
  );
}
