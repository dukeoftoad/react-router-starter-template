import { NextRequest } from "next/server";
import { json, guard } from "@/lib/api";
export { corsOptions as OPTIONS } from "@/lib/api";
import { isDatabaseConfigured } from "@/lib/env";
import { ensureSchema } from "@/lib/db";
import type { ResumeEntry } from "@/lib/types";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const blocked = guard(req);
  if (blocked) return blocked;

  if (!isDatabaseConfigured()) {
    return json({ entries: [], synced: false });
  }

  try {
    const sql = await ensureSchema();
    if (!sql) return json({ entries: [], synced: false });

    const rows = await sql<{
      movie_id: number;
      title: string;
      poster: string | null;
      backdrop: string | null;
      position: number;
      duration: number;
      updated_at: string | number;
    }[]>`
      SELECT movie_id, title, poster, backdrop, position, duration, updated_at
      FROM nebula_resume
      ORDER BY updated_at DESC
      LIMIT 30
    `;

    const entries: ResumeEntry[] = rows.map((r) => ({
      movieId: r.movie_id,
      title: r.title,
      poster: r.poster,
      backdrop: r.backdrop,
      position: Number(r.position),
      duration: Number(r.duration),
      updatedAt: Number(r.updated_at),
    }));

    return json({ entries, synced: true });
  } catch (err) {
    console.error("[nebula] GET /api/resume error:", err);
    return json({ entries: [], synced: false });
  }
}

export async function POST(req: NextRequest) {
  const blocked = guard(req);
  if (blocked) return blocked;

  if (!isDatabaseConfigured()) {
    return json({ ok: false, synced: false });
  }

  let body: Partial<ResumeEntry>;
  try {
    body = (await req.json()) as Partial<ResumeEntry>;
  } catch {
    return json({ error: "Invalid body" }, { status: 400 });
  }

  if (
    typeof body.movieId !== "number" ||
    !Number.isFinite(body.movieId) ||
    typeof body.title !== "string"
  ) {
    return json({ error: "Invalid resume entry" }, { status: 400 });
  }

  const position = Number(body.position ?? 0);
  const duration = Number(body.duration ?? 0);
  const updatedAt = Number(body.updatedAt ?? Date.now());

  try {
    const sql = await ensureSchema();
    if (!sql) return json({ ok: false, synced: false });

    await sql`
      INSERT INTO nebula_resume (movie_id, title, poster, backdrop, position, duration, updated_at)
      VALUES (
        ${Math.trunc(body.movieId)},
        ${body.title.slice(0, 300)},
        ${body.poster ?? null},
        ${body.backdrop ?? null},
        ${Number.isFinite(position) ? position : 0},
        ${Number.isFinite(duration) ? duration : 0},
        ${Number.isFinite(updatedAt) ? Math.trunc(updatedAt) : Date.now()}
      )
      ON CONFLICT (movie_id) DO UPDATE SET
        title = EXCLUDED.title,
        poster = EXCLUDED.poster,
        backdrop = EXCLUDED.backdrop,
        position = EXCLUDED.position,
        duration = EXCLUDED.duration,
        updated_at = EXCLUDED.updated_at
    `;

    return json({ ok: true, synced: true });
  } catch (err) {
    console.error("[nebula] POST /api/resume error:", err);
    return json({ ok: false, synced: false }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const blocked = guard(req);
  if (blocked) return blocked;

  if (!isDatabaseConfigured()) {
    return json({ ok: true, synced: false });
  }

  const movieId = Number(new URL(req.url).searchParams.get("movieId") ?? "");
  if (!Number.isFinite(movieId)) {
    return json({ error: "Missing movieId" }, { status: 400 });
  }

  try {
    const sql = await ensureSchema();
    if (!sql) return json({ ok: false, synced: false });
    await sql`DELETE FROM nebula_resume WHERE movie_id = ${Math.trunc(movieId)}`;
    return json({ ok: true, synced: true });
  } catch (err) {
    console.error("[nebula] DELETE /api/resume error:", err);
    return json({ ok: false, synced: false }, { status: 500 });
  }
}
