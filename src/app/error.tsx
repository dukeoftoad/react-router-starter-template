"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { Focusable } from "@/components/tv/SpatialNav";

/** Route-level recovery UI; keeps runtime errors from becoming a blank screen. */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const router = useRouter();

  useEffect(() => {
    console.error("[nebula] page error:", error);
  }, [error]);

  return (
    <section className="mx-auto flex min-h-[70vh] max-w-3xl flex-col items-center justify-center px-[6vw] py-16 text-center">
      <p className="mb-3 text-xs font-bold uppercase tracking-[0.22em] text-rose-200/70">Temporary problem</p>
      <h1 className="mb-3 text-3xl font-black md:text-5xl">This page couldn’t load</h1>
      <p className="mb-8 max-w-xl text-sm leading-relaxed text-white/60">
        The app hit a temporary problem while loading this page. You can retry, return home, or open search.
      </p>
      <div className="flex flex-wrap justify-center gap-3">
        <Focusable
          id="error-retry"
          autoFocus
          onClick={reset}
          className="rounded-md bg-[var(--nb-accent)] px-6 py-3 text-sm font-black text-white hover:brightness-110"
        >
          Try Again
        </Focusable>
        <Focusable
          id="error-home"
          onClick={() => router.push("/")}
          className="rounded-md bg-white/15 px-6 py-3 text-sm font-bold text-white hover:bg-white/25"
        >
          Home
        </Focusable>
        <Focusable
          id="error-search"
          onClick={() => router.push("/search")}
          className="rounded-md bg-white/15 px-6 py-3 text-sm font-bold text-white hover:bg-white/25"
        >
          Search
        </Focusable>
      </div>
    </section>
  );
}
