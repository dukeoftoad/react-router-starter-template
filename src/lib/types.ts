/** Shared domain types used by both server and client code. */
export interface MovieSummary { id: number; title: string; overview: string; poster: string | null; backdrop: string | null; year: number | null; rating: number | null; genreIds: number[]; }
export interface MovieDetail extends MovieSummary { tagline: string | null; runtime: number | null; genres: { id: number; name: string }[]; releaseDate: string | null; similar: MovieSummary[]; }
export interface CatalogRow { key: string; title: string; items: MovieSummary[]; }
export interface HomeData { rows: CatalogRow[]; hero: MovieSummary[]; genres: { id: number; name: string }[]; demo: boolean; }
export type SourceKind = "tg" | "demo" | "bot-result";
export interface MediaSource { token: string; label: string; quality: string; codec: string | null; sizeBytes: number; channel: string | null; kind: SourceKind; fileName: string; note?: string; }
export interface SourcesResponse { sources: MediaSource[]; note?: string; }
export interface ResumeEntry { movieId: number; title: string; poster: string | null; backdrop: string | null; position: number; duration: number; updatedAt: number; }
