import type { NextRequest } from "next/server";

/**
 * Stable entry point for the legacy-compatible TV client.
 * The actual UI is a static ES5 page under public/tv and does not load
 * the Next.js React runtime on the television.
 *
 * Why a hand-built relative redirect instead of Response.redirect() or
 * NextResponse.rewrite():
 * - Response.redirect(new URL(...)) makes the Location absolute using
 *   request.url's host, which behind a reverse proxy can be the internal
 *   bind address (e.g. 0.0.0.0:3000) — unreachable from browsers.
 * - NextResponse.rewrite() throws in app route handlers on Next 16
 *   ("not currently supported").
 * A relative Location is RFC 7231 and handled by every browser, so the
 * redirect stays host-agnostic no matter how the app is proxied.
 */
export function GET(request: NextRequest) {
  return new Response(null, {
    status: 307,
    headers: { location: "/tv/index.html" },
  });
}
