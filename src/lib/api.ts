/** Shared helpers for API route handlers. */
import { isAuthed } from "@/lib/auth";
import { rateLimit, clientIp } from "@/lib/ratelimit";
import { rateLimits } from "@/lib/env";

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "Content-Type, Accept, Range, x-nebula-config",
  "access-control-expose-headers": "Content-Range, Content-Length, Accept-Ranges",
};

export function corsOptions(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export function json(data: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...CORS_HEADERS,
      ...(init?.headers ?? {}),
    },
  });
}

/**
 * Returns an error Response when the request must be rejected
 * (PIN gate / rate limit), or null when it may proceed.
 */
export function guard(req: Request, kind: "api" | "stream" = "api"): Response | null {
  if (!isAuthed(req)) {
    return json({ error: "PIN required" }, { status: 401 });
  }
  const limits = rateLimits();
  const limit = kind === "stream" ? limits.stream : limits.api;
  if (!rateLimit(`${kind}:${clientIp(req)}`, limit)) {
    return json({ error: "Too many requests" }, { status: 429 });
  }
  return null;
}
