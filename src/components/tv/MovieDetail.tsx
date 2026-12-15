"use client";

/**
 * Movie details: backdrop, metadata, play (resume-aware) and source picker.
 */
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Focusable } from "@/components/tv/SpatialNav";
import { PosterRow } from "@/components/tv/Row";
import { getResume } from "@/lib/resume";
import { apiFetch } from "@/lib/userConfigClient";
import { formatRuntime, humanBytes, formatClock } from "@/lib/format";
import type { MovieDetail, MediaSource } from "@/lib/types";

export function MovieDetail({ movie }: { movie: MovieDetail }) {
  const router = useRouter();
  const [sources, setSources] = useState<MediaSource[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const [selected, setSelected] = useState<MediaSource | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [selectError, setSelectError] = useState<string | null>(null);
  const [resumePos, setResumePos] = useState<number | null>(null);
  const resumeRead = useRef(false);

  // Read resume position once on mount (after hydration, async to avoid
  // hydration mismatches and sync-setState cascades)
  useEffect(() => {
    const t = setTimeout(() => {
      if (resumeRead.current) return;
      resumeRead.current = true;
      const r = getResume(movie.id);
      if (r && r.position > 30) setResumePos(r.position);
    }, 0);
    return () => clearTimeout(t);
  }, [movie.id]);

  // The detail-page picker consumes the TV Back key before global navigation.
  useEffect(() => {
    if (!sourcesOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.keyCode === 461 || event.keyCode === 10009 || event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setSourcesOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [sourcesOpen]);

  // Notes worth another round: bot rate-limit silence and transport hiccups.
  // A note that stays the same across retries is final.
  function retryableNote(note: string): boolean {
    return /did not return|replied without results|temporarily|Could not|too many|rate/i.test(note);
  }

  // Lazy-load sources on first open; keep the picker visible while loading.
  // Worker isolates occasionally die mid-search (Cloudflare 1101/1102 HTML 5xx)
  // and the search bot rate-limits repeated queries by staying silent for a
  // few seconds — both recover on a second attempt, so retry silently before
  // surfacing any error. The user only sees a failure after 3 real rounds.
  async function loadSources() {
    setSourcesLoading(true);
    setNote(null);
    let data: { sources?: MediaSource[]; note?: string; error?: string } = {};
    let lastOk = false;
    for (let round = 0; round < 3; round += 1) {
      if (round > 0) await new Promise((r) => setTimeout(r, 1200 + 800 * round));
      try {
        const res = await apiFetch(
          `/api/sources?movieId=${movie.id}&title=${encodeURIComponent(movie.title)}${
            movie.year ? `&year=${movie.year}` : ""
          }`,
          { cache: "no-store" }
        );
        lastOk = res.ok;
        data = (await res.json().catch(() => ({}))) as {
          sources?: MediaSource[];
          note?: string;
          error?: string;
        };
        const sources = Array.isArray(data.sources) ? data.sources : [];
        // A readable bot-side error is final only after the retry budget;
        // everything else (bare 5xx with no JSON, transient bot silence) loops.
        if (res.ok && sources.length > 0) break;
        if (res.ok && sources.length === 0 && !data.note) break;
        if (res.ok && sources.length === 0 && data.note && !retryableNote(data.note)) break;
      } catch {
        // Network/JSON failure — retry.
        lastOk = false;
      }
    }
    if (lastOk) {
      setSources(Array.isArray(data.sources) ? data.sources : []);
      setNote(data.note ?? null);
    } else {
      setSources([]);
      setNote(data.error ?? data.note ?? "Could not load sources. Please try again.");
    }
    setSourcesLoading(false);
  }

  async function openSources() {
    setSourcesOpen(true);
    if (sources === null) await loadSources();
  }

  async function play(s: MediaSource | null) {
    if (!s || selecting) return;
    setSelectError(null);
    let playable = s;
    if (s.kind === "bot-result") {
      setSelecting(true);
      try {
        // Round loop: pending continuations give slow bots minutes of wall
        // time across several short server requests (each server attempt is
        // capped well under the platform's ~60s ceiling); bare 5xx responses
        // (no JSON body) are isolate hiccups worth one retry; a readable
        // bot-side error is final.
        let body: { source?: MediaSource; error?: string; pending?: boolean; token?: string } = {};
        let lastStatus = 0;
        let selectToken = s.token;
        for (let round = 0; round < 6; round += 1) {
          const res = await apiFetch("/api/telegram/select", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: selectToken }),
          });
          lastStatus = res.status;
          body = (await res.json().catch(() => ({}))) as { source?: MediaSource; error?: string; pending?: boolean; token?: string };
          if (res.ok && body.source) break;
          if (res.ok && body.pending && body.token) {
            selectToken = body.token;
            continue;
          }
          if (body.error) break;
          if (round < 5) await new Promise((r) => setTimeout(r, 900 + 900 * round));
        }
        if (!body.source) throw new Error(body.error ?? "The Telegram bot did not return a playable file. (HTTP " + lastStatus + ")");
        playable = body.source;
      } catch (err) {
        setSelectError(err instanceof Error ? err.message : "Could not retrieve the selected Telegram file.");
        return;
      } finally {
        setSelecting(false);
      }
    }
    setSourcesOpen(false);
    router.push(`/watch/${movie.id}?src=${encodeURIComponent(playable.token)}&title=${encodeURIComponent(movie.title)}`);
  }

  const activeSource = selected ?? sources?.[0] ?? null;
  const resumeLabel =
    resumePos != null ? `Resume · ${formatClock(resumePos)}` : "Play";

  return (
    <div className="pb-16">
      {/* Backdrop header */}
      <div className="relative -mt-16 min-h-[52vh] w-full overflow-hidden">
        {movie.backdrop ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={movie.backdrop}
            alt=""
            className="absolute inset-0 h-full w-full object-cover"
            style={{ objectPosition: "center 20%" }}
          />
        ) : (
          <div className="absolute inset-0 bg-gradient-to-br from-[#181827] to-[#2a2a3d]" />
        )}
        <div className="hero-gradient absolute inset-0" />
      </div>

      <div className="relative z-10 mx-auto -mt-40 max-w-[1800px] px-[4vw]">
        <div className="flex flex-col gap-8 md:flex-row">
          {/* Poster */}
          {movie.poster && (
            <div className="hidden w-48 shrink-0 overflow-hidden rounded-lg shadow-2xl md:block lg:w-60">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={movie.poster} alt={movie.title} className="h-full w-full object-cover" />
            </div>
          )}

          <div className="min-w-0 max-w-3xl">
            {movie.tagline && (
              <p className="mb-1 text-sm font-semibold italic text-white/60">
                “{movie.tagline}”
              </p>
            )}
            <h1 className="mb-3 text-3xl font-black leading-tight md:text-5xl">{movie.title}</h1>

            <div className="mb-5 flex flex-wrap items-center gap-3 text-sm font-semibold text-white/80">
              {movie.rating != null && (
                <span className="text-[#f5d76e]">★ {movie.rating.toFixed(1)}</span>
              )}
              {movie.year && <span>{movie.year}</span>}
              {movie.runtime ? <span>{formatRuntime(movie.runtime)}</span> : null}
              {movie.genres.slice(0, 3).map((g) => (
                <span key={g.id} className="badge badge-outline">
                  {g.name}
                </span>
              ))}
            </div>

            <p className="mb-7 max-w-2xl text-sm leading-relaxed text-white/85 md:text-base">
              {movie.overview}
            </p>

            <div className="mb-4 flex flex-wrap items-center gap-3">
              <Focusable
                id="detail-play"
                autoFocus
                onClick={() => {
                  if (activeSource) play(activeSource);
                  else void openSources();
                }}
                disabled={false}
                className="flex items-center gap-2 rounded-md bg-[var(--nb-accent)] px-8 py-3 text-sm font-black text-white hover:brightness-110"
              >
                ▶ {activeSource ? resumeLabel : "Find Sources"}
              </Focusable>
              <Focusable
                id="detail-sources"
                onClick={() => void openSources()}
                className="rounded-md bg-white/15 px-6 py-3 text-sm font-bold text-white hover:bg-white/25"
              >
                Sources & Quality
              </Focusable>
              {activeSource && (
                <span className="ml-2 text-xs text-white/50">
                  {activeSource.quality}
                  {activeSource.sizeBytes ? ` · ${humanBytes(activeSource.sizeBytes)}` : ""}
                  {activeSource.channel ? ` · @${activeSource.channel}` : ""}
                </span>
              )}
            </div>

            {note && !sourcesOpen && (
              <p className="max-w-xl rounded-md bg-white/5 p-3 text-xs leading-relaxed text-white/55">
                {note}
              </p>
            )}
          </div>
        </div>
      </div>

      <PosterRow title="More Like This" items={movie.similar} idPrefix="similar" />

      {/* Source picker overlay */}
      {sourcesOpen && (
        <div className="overlay-backdrop flex items-center justify-center">
          <div className="fade-in w-full max-w-2xl rounded-xl border border-white/10 bg-[var(--nb-surface)] p-6">
            <div className="mb-5 flex items-start justify-between gap-4">
              <div>
                <h2 className="mb-1 text-xl font-black">Choose a source</h2>
                <p className="text-xs text-white/50">Press OK to select · Back to close</p>
              </div>
              <Focusable
                id="detail-sources-close"
                onClick={() => setSourcesOpen(false)}
                ariaLabel="Close source picker"
                className="rounded-md bg-white/10 px-3 py-2 text-xs font-bold hover:bg-white/20"
              >
                Close
              </Focusable>
            </div>
            {selectError && <p role="alert" className="mb-3 rounded-lg bg-rose-400/10 p-3 text-xs text-rose-200">{selectError}</p>}
            {selecting && (
              <div className="mb-3 flex items-center gap-3 rounded-lg bg-white/5 p-3 text-xs text-white/70" role="status">
                <div className="spinner" />
                Requesting the selected file from Telegram…
              </div>
            )}
            <div className="no-scrollbar max-h-[50vh] space-y-2 overflow-y-auto pr-1">
              {(sources ?? []).map((s, i) => (
                <Focusable
                  key={i}
                  id={`detail-src-${i}`}
                  autoFocus={i === 0}
                  onClick={() => {
                    setSelected(s);
                    void play(s);
                  }}
                  disabled={selecting}
                  className="flex w-full items-center justify-between gap-4 rounded-lg border border-white/10 bg-[var(--nb-surface-2)]/60 p-4 text-left hover:bg-[var(--nb-surface-2)] disabled:opacity-50"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className={`badge ${s.quality.startsWith("4K") ? "badge-4k" : "badge-quality"}`}>
                        {s.quality}
                      </span>
                      {s.codec && <span className="badge badge-outline">{s.codec}</span>}
                      {s.kind === "demo" && <span className="badge badge-outline">demo</span>}
                    </div>
                    <p className="mt-1.5 truncate text-sm font-semibold text-white/90">{s.fileName}</p>
                    <p className="text-xs text-white/50">
                      {humanBytes(s.sizeBytes)}
                      {s.channel ? ` · @${s.channel}` : ""}
                      {s.note ? ` · ${s.note}` : ""}
                    </p>
                  </div>
                </Focusable>
              ))}
              {sources && sources.length === 0 && (
                <div className="rounded-lg bg-white/5 p-4 text-sm text-white/65">
                  <p role={note ? "alert" : "status"}>{note ?? "No sources found."}</p>
                  {note && retryableNote(note) && (
                    <Focusable
                      id="detail-sources-retry"
                      onClick={() => void loadSources()}
                      disabled={sourcesLoading}
                      className="mt-3 rounded-md bg-white/10 px-4 py-2 text-xs font-bold hover:bg-white/20 disabled:opacity-50"
                    >
                      {sourcesLoading ? "Retrying…" : "Try again"}
                    </Focusable>
                  )}
                </div>
              )}
              {sourcesLoading && <div className="spinner mx-auto my-6" role="status" aria-label="Loading sources" />}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
