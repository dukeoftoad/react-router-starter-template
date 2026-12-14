/**
 * Next.js instrumentation hook — runs once when the server boots (Vercel,
 * Workers via OpenNext, self-hosted).
 *
 * On Cloudflare Workers an UNHANDLED PROMISE REJECTION does not just log a
 * warning like on Node — it kills the whole isolate, and every request that
 * later lands on it fails instantly with "error code: 1101" (an empty body
 * the client can only render as a generic HTTP 500). Long-lived streaming
 * isolates make this much worse: one rejected background promise after a
 * successful movie response poisons the isolate for all following requests.
 *
 * Every identified rejection path is fixed at its source (pump.ts
 * withTimeout losing-promise guard, pipe.ts pull/cancel cleanup). This
 * global net is the last line of defense for anything inside dependencies
 * (teleproto internals, abort races) we cannot patch — log it loudly, then
 * keep the isolate alive.
 */
export async function register(): Promise<void> {
  if (typeof globalThis.addEventListener !== "function") return;
  try {
    globalThis.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
      const reason =
        event?.reason instanceof Error ? event.reason.stack ?? event.reason.message : String(event?.reason);
      console.error("[nebula] unhandled promise rejection contained:", reason);
      event.preventDefault();
    });
  } catch {
    /* environments without global event listeners just skip the net */
  }
}
