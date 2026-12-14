import { json, guard } from "@/lib/api";
import { getHomeData } from "@/lib/catalog";
import { withRequestConfig } from "@/lib/reqctx";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const blocked = guard(req);
  if (blocked) return blocked;
  try {
    return await withRequestConfig(req, async () => json(await getHomeData()));
  } catch (err) {
    console.error("[nebula] /api/catalog:", err);
    return json({ error: "Catalog unavailable" }, { status: 502 });
  }
}
