import { json, guard } from "@/lib/api";
import { discoverByGenre } from "@/lib/catalog";
import { withRequestConfig } from "@/lib/reqctx";

export const dynamic = "force-dynamic";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const blocked = guard(req);
  if (blocked) return blocked;

  const { id } = await params;
  const genreId = Number(id);
  if (!Number.isInteger(genreId)) {
    return json({ error: "Invalid genre id" }, { status: 400 });
  }
  const page = Math.max(1, Number(new URL(req.url).searchParams.get("page") ?? "1") || 1);

  const result = await withRequestConfig(req, async () => discoverByGenre(genreId, page));
  return json(result);
}
