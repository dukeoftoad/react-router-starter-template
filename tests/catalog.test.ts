import { describe, it, expect } from "vitest";
import { mapSummary, mapDetail } from "@/lib/tmdb/client";
import { DEMO_FILMS, demoSearch, demoByGenre, getDemoFilm } from "@/lib/demo/catalog";

describe("TMDB mappers", () => {
  const raw = {
    id: 603,
    title: "The Matrix",
    overview: "A computer hacker learns...",
    poster_path: "/f89U3ADr1oiB1s9GkdPOEpXUk5H.jpg",
    backdrop_path: "/icmmSD4vTTDKOq2vvdulafOGw93.jpg",
    release_date: "1999-03-30",
    vote_average: 8.214,
    genre_ids: [28, 878],
  };

  it("maps a summary with image URLs, year and rating", () => {
    const m = mapSummary(raw);
    expect(m.id).toBe(603);
    expect(m.title).toBe("The Matrix");
    expect(m.year).toBe(1999);
    expect(m.rating).toBe(8.2);
    expect(m.poster).toBe("https://image.tmdb.org/t/p/w500/f89U3ADr1oiB1s9GkdPOEpXUk5H.jpg");
    expect(m.backdrop).toContain("image.tmdb.org/t/p/w780");
    expect(m.genreIds).toEqual([28, 878]);
  });

  it("handles null images and missing fields", () => {
    const m = mapSummary({ id: 1 });
    expect(m.poster).toBeNull();
    expect(m.backdrop).toBeNull();
    expect(m.year).toBeNull();
    expect(m.rating).toBeNull();
    expect(m.title).toBe("Untitled");
  });

  it("maps detail with genres and similar", () => {
    const d = mapDetail(
      { ...raw, tagline: "Welcome to the Real World", runtime: 136, genres: [{ id: 28, name: "Action" }] },
      [raw, { id: 2, title: "Other" }]
    );
    expect(d.tagline).toBe("Welcome to the Real World");
    expect(d.runtime).toBe(136);
    expect(d.genres).toEqual([{ id: 28, name: "Action" }]);
    expect(d.similar).toHaveLength(2);
  });
});

describe("demo catalog", () => {
  it("has unique ids, https sources and local images", () => {
    const ids = new Set<number>();
    for (const f of DEMO_FILMS) {
      expect(ids.has(f.id)).toBe(false);
      ids.add(f.id);
      expect(f.poster).toMatch(/^\/demo\/poster-.*\.png$/);
      expect(f.backdrop).toMatch(/^\/demo\/backdrop-.*\.png$/);
      expect(f.overview.length).toBeGreaterThan(40);
      for (const s of f.sources) {
        expect(s.url.startsWith("https://")).toBe(true);
        expect(s.sizeBytes).toBeGreaterThan(0);
      }
    }
  });

  it("searches by title and genre", () => {
    expect(demoSearch("bunny").map((m) => m.title)).toContain("Big Buck Bunny");
    expect(demoSearch("sci-fi").length).toBeGreaterThan(0);
    expect(demoSearch("zzzz")).toHaveLength(0);
  });

  it("filters by genre id", () => {
    const animation = demoByGenre(16);
    expect(animation.length).toBeGreaterThan(0);
    for (const m of animation) expect(m.genreIds).toContain(16);
  });

  it("builds a detail with similar movies", () => {
    const d = getDemoFilm(900001)!;
    expect(d.title).toBe("Big Buck Bunny");
    expect(d.similar.length).toBeGreaterThan(0);
    expect(d.similar.some((s) => s.id === 900001)).toBe(false);
    expect(getDemoFilm(42)).toBeNull();
  });
});
