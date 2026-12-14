"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Row } from "@/components/tv/Row";
import { Hero } from "@/components/tv/Hero";
import { ResumeCard } from "@/components/tv/MovieCard";
import { Focusable } from "@/components/tv/SpatialNav";
import type { HomeData, ResumeEntry } from "@/lib/types";
import { listResume, syncResumeFromServer } from "@/lib/resume";

/** Client shell of the home page: hero + continue watching + rows. */
export function HomeContent({ data }: { data: HomeData }) {
  const router = useRouter();
  const [resume, setResume] = useState<ResumeEntry[]>([]);

  useEffect(() => {
    let cancelled = false;
    const filterActive = (items: ResumeEntry[]) =>
      items.filter((e) => e.duration > 30 && e.position / e.duration < 0.97);

    const t = setTimeout(() => {
      if (!cancelled) setResume(filterActive(listResume()));
      void syncResumeFromServer().then((merged) => {
        if (!cancelled) setResume(filterActive(merged));
      });
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, []);

  return (
    <div className="pb-16">
      <Hero movies={data.hero} />

      <div className="relative z-10 -mt-4">
        {resume.length > 0 && (
          <section className="mb-8">
            <h2 className="mb-3 px-[4vw] text-lg font-bold text-white/95 md:text-xl">
              Continue Watching
            </h2>
            <div className="row-fade no-scrollbar overflow-x-auto px-[4vw] pb-4">
              <div className="flex gap-3">
                {resume.map((e, i) => (
                  <ResumeCard
                    key={e.movieId}
                    id={`resume-${i}`}
                    movieId={e.movieId}
                    title={e.title}
                    backdrop={e.backdrop}
                    position={e.position}
                    duration={e.duration}
                  />
                ))}
              </div>
            </div>
          </section>
        )}

        {data.rows.map((row) => (
          <Row key={row.key} row={row} idPrefix="home" />
        ))}

        {/* Genre quick links */}
        <section className="mb-4 px-[4vw]">
          <h2 className="mb-3 text-lg font-bold text-white/95 md:text-xl">Browse by Genre</h2>
          <div className="flex flex-wrap gap-3">
            {data.genres.map((g, i) => (
              <Focusable
                key={g.id}
                id={`genre-${i}`}
                onClick={() => router.push(`/genre/${g.id}?name=${encodeURIComponent(g.name)}`)}
                className="rounded-md bg-white/10 px-5 py-2 text-sm font-bold text-white/85 hover:bg-[var(--nb-accent)]"
              >
                {g.name}
              </Focusable>
            ))}
          </div>
        </section>

        {data.demo && (
          <p className="mt-10 px-[4vw] text-xs leading-relaxed text-white/40">
            Demo Mode — browsing the built-in open-movie catalog. Set{" "}
            <code className="text-white/60">TMDB_API_KEY</code> and Telegram credentials in your
            environment to unlock the full catalog and your own channels. See{" "}
            <code className="text-white/60">README.md</code>.
          </p>
        )}
      </div>
    </div>
  );
}
