import { notFound } from "next/navigation";
import { MovieDetail as MovieDetailView } from "@/components/tv/MovieDetail";
import { getMovie } from "@/lib/catalog";

export const dynamic = "force-dynamic";

export default async function MoviePage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const movieId = Number(id);
  if (!Number.isInteger(movieId)) notFound();

  const movie = await getMovie(movieId);
  if (!movie) notFound();

  return <MovieDetailView movie={movie} />;
}
