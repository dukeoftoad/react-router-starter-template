import { json, guard } from "@/lib/api";

export const dynamic = "force-dynamic";

/**
 * ?debug echo of the received request — PIN-gated. Used to compare a browser
 * request with a replayed curl request byte-for-byte while diagnosing the
 * select-route 1101 that only fired for browser-originated requests.
 */
async function echo(req: Request): Promise<Response> {
  const headers: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    headers[key] = key.toLowerCase() === "cookie" ? value.slice(0, 24) + "…" : value.slice(0, 120);
  });
  return json({ method: req.method, url: req.url, headers });
}

export async function GET(req: Request) {
  const blocked = guard(req);
  if (blocked) return blocked;
  return echo(req);
}

export async function POST(req: Request) {
  const blocked = guard(req);
  if (blocked) return blocked;
  return echo(req);
}
