import { GenreClient } from "@/components/tv/GenreClient";
import { discoverByGenre } from "@/lib/catalog";
import { getHomeData } from "@/lib/catalog";

export const dynamic = "force-dynamic";

export default async function GenrePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ name?: string }>;
}) {
  const { id } = await params;
  const { name } = await searchParams;
  const genreId = Number(id);
  if (!Number.isInteger(genreId)) {
    return <p className="px-[4vw] pt-10 text-white/70">Invalid genre.</p>;
  }

  const [{ items, totalPages }, home] = await Promise.all([
    discoverByGenre(genreId, 1),
    getHomeData(),
  ]);
  const genreName = name ?? home.genres.find((g) => g.id === genreId)?.name ?? "Genre";

  return (
    <GenreClient
      genreId={genreId}
      genreName={genreName}
      initialItems={items}
      initialHasMore={totalPages > 1 && items.length > 0}
    />
  );
}
