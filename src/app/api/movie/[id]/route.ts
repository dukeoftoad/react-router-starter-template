import { json, guard } from "@/lib/api";
import { getMovie } from "@/lib/catalog";
import { withRequestConfig } from "@/lib/reqctx";

export const dynamic = "force-dynamic";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const blocked = guard(req);
  if (blocked) return blocked;

  const { id } = await params;
  const movieId = Number(id);
  if (!Number.isInteger(movieId)) {
    return json({ error: "Invalid movie id" }, { status: 400 });
  }

  const movie = await withRequestConfig(req, async () => getMovie(movieId));
  if (!movie) return json({ error: "Movie not found" }, { status: 404 });
  return json(movie);
}
