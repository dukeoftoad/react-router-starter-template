"use client";

import { usePathname, useRouter } from "next/navigation";
import { Focusable } from "@/components/tv/SpatialNav";

/** Brand + touch- and remote-friendly primary navigation. */
export function TopBar({ demo }: { demo: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const items = [
    { id: "nav-home", label: "Home", href: "/" },
    { id: "nav-search", label: "Search", href: "/search" },
    { id: "nav-settings", label: "Settings", href: "/settings" },
  ];

  return (
    <header className="fixed top-0 left-0 right-0 z-50 backdrop-blur-card border-b border-white/5">
      <div className="mx-auto flex h-16 max-w-[1800px] items-center gap-4 px-[4vw] sm:gap-8">
        <button type="button" onClick={() => router.push("/")} className="shrink-0 text-2xl font-black tracking-tight text-[var(--nb-accent)]" style={{ letterSpacing: "-0.02em" }} aria-label="Nebula home">
          NEBULA
        </button>
        <nav aria-label="Main navigation" className="flex min-w-0 items-center gap-1 sm:gap-2">
          {items.map((item) => {
            const active = pathname === item.href;
            return (
              <Focusable
                key={item.id}
                id={item.id}
                autoFocus={item.href === "/" && pathname === "/"}
                onClick={() => router.push(item.href)}
                ariaLabel={item.label}
                className={"rounded-md px-3 py-2 text-sm font-semibold transition-colors sm:px-4 " + (active ? "bg-white/10 text-white" : "text-white/80 hover:bg-white/10 hover:text-white")}
              >
                {item.label}
              </Focusable>
            );
          })}
        </nav>
        <div className="ml-auto flex items-center gap-3">
          {demo && <span className="badge badge-outline" title="Demo mode is active — add TMDB_API_KEY for the full catalog">DEMO MODE</span>}
        </div>
      </div>
    </header>
  );
}
