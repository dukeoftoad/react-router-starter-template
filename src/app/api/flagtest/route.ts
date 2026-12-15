import { json, guard } from "@/lib/api";

export const dynamic = "force-dynamic";

/**
 * ?create=1 — create a pending promise owned by THIS request (it ends right
 * after). ?settle=1 — a LATER request resolves that stale promise.
 * With handle_cross_request_promise_resolution OFF, the settle request dies
 * with workerd's "can never settle" 1101; with it ON, the settlement is
 * dropped and this returns 200. Ground truth for whether the flag is live.
 */
const g = globalThis as unknown as {
  __flagTestResolve?: ((v: string) => void) | null;
};

export async function GET(req: Request) {
  const blocked = guard(req);
  if (blocked) return blocked;
  const url = new URL(req.url);
  if (url.searchParams.get("create") === "1") {
    const created = new Promise<string>((resolve) => {
      g.__flagTestResolve = resolve;
    });
    // Prevent an unhandled rejection from the intentionally never-awaited
    // promise when its settlement is dropped by workerd.
    created.catch(() => undefined);
    return json({ created: true });
  }
  if (url.searchParams.get("settle") === "1") {
    const resolve = g.__flagTestResolve;
    if (!resolve) return json({ settled: false, reason: "no pending promise" });
    g.__flagTestResolve = null;
    resolve("done");
    return json({ settled: true, flag: "cross-request settlement accepted (or dropped)" });
  }
  return json({ usage: "?create=1 then ?settle=1" });
}
