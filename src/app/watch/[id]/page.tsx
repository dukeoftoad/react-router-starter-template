import { notFound } from "next/navigation";
import { Player } from "@/components/player/Player";
import { getMovie } from "@/lib/catalog";
import { verifyToken } from "@/lib/stream/tokens";

export const dynamic = "force-dynamic";

/**
 * Player route.
 * /watch/[id]?src=<signedToken>&title=<fallbackTitle>
 * Each visit is a history entry, so the remote's Back key exits the player.
 */
export default async function WatchPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ src?: string; title?: string }>;
}) {
  const { id } = await params;
  const { src, title } = await searchParams;

  const movieId = Number(id);
  if (!Number.isInteger(movieId) || !src) notFound();

  const payload = verifyToken(src);
  if (!payload) notFound();

  // Prefer the canonical title from the catalog
  const movie = await getMovie(movieId);
  const displayTitle = movie?.title ?? title ?? payload.name;

  if (!movie && !title) {
    // Unknown movie and no fallback title — still playable, keep payload name
  }

  return (
    <Player
      movieId={movieId}
      title={displayTitle}
      poster={movie?.poster ?? null}
      backdrop={movie?.backdrop ?? null}
      initialToken={src}
    />
  );
}
