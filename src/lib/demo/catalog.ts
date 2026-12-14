/**
 * Demo Mode catalog.
 *
 * Uses freely-licensed films (Blender Foundation open movies, CC test clips)
 * so the entire product — browsing, details, source picking, HTTP Range
 * streaming, seeking, resume — works end-to-end with ZERO credentials.
 *
 * Video URLs are public test CDNs. Sizes are filled in lazily by the
 * streaming proxy (HEAD requests) but pre-known sizes are kept for instant UI.
 */
import type { MovieSummary, MovieDetail, HomeData, CatalogRow } from "@/lib/types";

export interface DemoSourceDef {
  label: string;
  url: string;
  quality: string;
  codec: string;
  sizeBytes: number;
  note?: string;
}

export interface DemoFilm {
  id: number;
  title: string;
  year: number;
  rating: number;
  overview: string;
  tagline: string;
  runtime: number;
  genres: number[];
  genreNames: { id: number; name: string }[];
  poster: string;
  backdrop: string;
  sources: DemoSourceDef[];
}

/** Genre ids mirror TMDB ids so the demo UI matches real-world usage. */
export const DEMO_GENRES = [
  { id: 16, name: "Animation" },
  { id: 878, name: "Sci-Fi" },
  { id: 28, name: "Action" },
  { id: 12, name: "Adventure" },
  { id: 14, name: "Fantasy" },
  { id: 99, name: "Documentary" },
];

const TV = "https://test-videos.co.uk/vids";
const ARCHIVE = "https://archive.org/download";

export const DEMO_FILMS: DemoFilm[] = [
  {
    id: 900001,
    title: "Big Buck Bunny",
    year: 2008,
    rating: 7.6,
    tagline: "A giant rabbit with a heart bigger than himself",
    runtime: 10,
    genres: [16, 35, 12],
    genreNames: [
      { id: 16, name: "Animation" },
      { id: 35, name: "Comedy" },
      { id: 12, name: "Adventure" },
    ],
    overview:
      "Big Buck Bunny tells the story of a giant rabbit with a heart bigger than himself. When one sunny day three rodents rudely harass him, something snaps... and the rabbit ain't no bunny anymore! In the typical cartoon tradition he prepares the nasty rodents a comical revenge. An award-winning open movie by the Blender Foundation.",
    poster: "/demo/poster-bbb.png",
    backdrop: "/demo/backdrop-bbb.png",
    sources: [
      {
        label: "1080p · clip",
        url: `${TV}/bigbuckbunny/mp4/h264/1080/Big_Buck_Bunny_1080_10s_10MB.mp4`,
        quality: "1080p",
        codec: "H.264",
        sizeBytes: 10 * 1024 * 1024,
      },
      {
        label: "720p · clip",
        url: `${TV}/bigbuckbunny/mp4/h264/720/Big_Buck_Bunny_720_10s_10MB.mp4`,
        quality: "720p",
        codec: "H.264",
        sizeBytes: 10 * 1024 * 1024,
      },
      {
        label: "720p · full film",
        url: `${ARCHIVE}/BigBuckBunny_124/Content/big_buck_bunny_720p_surround.mp4`,
        quality: "720p",
        codec: "H.264",
        sizeBytes: 317 * 1024 * 1024,
        note: "archive.org mirror — may be slow",
      },
    ],
  },
  {
    id: 900002,
    title: "Sintel",
    year: 2010,
    rating: 7.8,
    tagline: "A lone warrior's search for her dragon",
    runtime: 15,
    genres: [16, 14, 28],
    genreNames: [
      { id: 16, name: "Animation" },
      { id: 14, name: "Fantasy" },
      { id: 28, name: "Action" },
    ],
    overview:
      "A lonely young woman, Sintel, helps and befriends a dragon whom she calls Scales. When Scales is kidnapped by an adult dragon, Sintel decides to embark on a dangerous quest to find her lost friend. The third open movie by the Blender Foundation, produced with free and open source software.",
    poster: "/demo/poster-sintel.png",
    backdrop: "/demo/backdrop-sintel.png",
    sources: [
      {
        label: "1080p · clip",
        url: `${TV}/sintel/mp4/h264/1080/Sintel_1080_10s_5MB.mp4`,
        quality: "1080p",
        codec: "H.264",
        sizeBytes: 5 * 1024 * 1024,
      },
      {
        label: "720p · clip",
        url: `${TV}/sintel/mp4/h264/720/Sintel_720_10s_10MB.mp4`,
        quality: "720p",
        codec: "H.264",
        sizeBytes: 10 * 1024 * 1024,
      },
    ],
  },
  {
    id: 900003,
    title: "Tears of Steel",
    year: 2012,
    rating: 6.8,
    tagline: "The future is in the hands of the past",
    runtime: 12,
    genres: [878, 28, 12],
    genreNames: [
      { id: 878, name: "Sci-Fi" },
      { id: 28, name: "Action" },
      { id: 12, name: "Adventure" },
    ],
    overview:
      "In an apocalyptic future, a group of soldiers and scientists takes refuge in Amsterdam to try to stop an army of robots that threatens the planet. Their only hope lies with a fragile memory from the past. Blender Foundation's fourth open movie, mixing live-action with computer graphics.",
    poster: "/demo/poster-tos.png",
    backdrop: "/demo/backdrop-tos.png",
    sources: [
      {
        label: "1080p · full film",
        url: `${ARCHIVE}/TearsOfSteel/TOS-1080.mp4`,
        quality: "1080p",
        codec: "H.264",
        sizeBytes: 545 * 1024 * 1024,
        note: "archive.org mirror — may be slow",
      },
    ],
  },
  {
    id: 900004,
    title: "Elephants Dream",
    year: 2006,
    rating: 6.6,
    tagline: "The strangest machine you've ever seen",
    runtime: 11,
    genres: [16, 878, 14],
    genreNames: [
      { id: 16, name: "Animation" },
      { id: 878, name: "Sci-Fi" },
      { id: 14, name: "Fantasy" },
    ],
    overview:
      "The first open movie by the Blender Foundation: two strange characters explore a capricious and seemingly infinite machine. As the elder Proog guides the curious Emo through the darkness, their reality begins to fracture — or is it the machine that is fracturing them?",
    poster: "/demo/poster-ed.png",
    backdrop: "/demo/backdrop-ed.png",
    sources: [
      {
        label: "540p · full film",
        url: `${ARCHIVE}/ElephantsDream/ed_1024_512kb.mp4`,
        quality: "540p",
        codec: "H.264",
        sizeBytes: 73 * 1024 * 1024,
        note: "archive.org mirror — may be slow",
      },
    ],
  },
  {
    id: 900005,
    title: "Jellyfish Bitrate Test",
    year: 2024,
    rating: 8.0,
    tagline: "Reference footage for streaming quality checks",
    runtime: 1,
    genres: [99],
    genreNames: [{ id: 99, name: "Documentary" }],
    overview:
      "The classic Jellyfish test clip in 1080p H.264: high-motion underwater footage used across the streaming industry to judge encoders and bandwidth. Use it to verify your TV's decoding and your network's throughput before watching larger files.",
    poster: "/demo/poster-jellyfish.png",
    backdrop: "/demo/backdrop-jellyfish.png",
    sources: [
      {
        label: "1080p · test clip",
        url: `${TV}/jellyfish/mp4/h264/1080/Jellyfish_1080_10s_10MB.mp4`,
        quality: "1080p",
        codec: "H.264",
        sizeBytes: 10 * 1024 * 1024,
      },
    ],
  },
];

export function demoFilmToSummary(f: DemoFilm): MovieSummary {
  return {
    id: f.id,
    title: f.title,
    overview: f.overview,
    poster: f.poster,
    backdrop: f.backdrop,
    year: f.year,
    rating: f.rating,
    genreIds: f.genres,
  };
}

export function demoFilmToDetail(f: DemoFilm): MovieDetail {
  const similar = DEMO_FILMS.filter((x) => x.id !== f.id && x.genres.some((g) => f.genres.includes(g)))
    .slice(0, 6)
    .map(demoFilmToSummary);
  return {
    ...demoFilmToSummary(f),
    tagline: f.tagline,
    runtime: f.runtime,
    genres: f.genreNames,
    releaseDate: `${f.year}-01-01`,
    similar,
  };
}

export function getDemoHomeData(): Omit<HomeData, "demo"> {
  const all = DEMO_FILMS.map(demoFilmToSummary);
  const rows: CatalogRow[] = [
    { key: "trending", title: "Trending This Week", items: [all[1], all[0], all[4], all[2], all[3]] },
    { key: "popular", title: "Open Movie Classics", items: [all[0], all[2], all[1], all[3], all[4]] },
    {
      key: "top",
      title: "Top Rated",
      items: [...all].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0)),
    },
    {
      key: "tests",
      title: "Video Quality Tests",
      items: [all[4], all[0], all[1]],
    },
  ];
  return { rows, hero: [all[1], all[0], all[2]], genres: DEMO_GENRES };
}

export function demoSearch(query: string): MovieSummary[] {
  const q = query.toLowerCase().trim();
  if (!q) return [];
  return DEMO_FILMS.filter(
    (f) =>
      f.title.toLowerCase().includes(q) ||
      f.overview.toLowerCase().includes(q) ||
      f.genreNames.some((g) => g.name.toLowerCase().includes(q))
  ).map(demoFilmToSummary);
}

export function demoByGenre(genreId: number): MovieSummary[] {
  return DEMO_FILMS.filter((f) => f.genres.includes(genreId)).map(demoFilmToSummary);
}

export function getDemoFilm(id: number): MovieDetail | null {
  const f = DEMO_FILMS.find((x) => x.id === id);
  return f ? demoFilmToDetail(f) : null;
}
