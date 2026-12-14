/**
 * Nebula Cloudflare Worker gateway.
 *
 * Sits in front of any Nebula backend (Vercel, Docker, home server) and
 * injects the TMDB / Telegram API keys server-side, so no client — the LG
 * TV app, the website, or any browser — ever types or stores the keys.
 *
 *   TV / browser ──▶ Worker (holds keys as secrets) ──▶ Nebula backend ──▶ TMDB / Telegram
 *
 * - Streams every method and path through untouched (including Range-based
 *   video and audio-track metadata), so playback behaves exactly as if the
 *   client talked to the backend directly.
 * - Strips any client-sent `x-nebula-config` header first: keys can only
 *   come from the Worker secrets, never from callers.
 * - Optional `GATEWAY_PIN` secret adds a shared-secret gate for
 *   programmatic clients (`x-nebula-pin` header or `?pin=` query).
 * - CORS: echoes the request Origin (or `*` for no-Origin requests such as
 *   `<video>` from file://), handles preflights.
 *
 * Deploy: see cloudflare-worker/README.md (`npx wrangler deploy`).
 */

import { buildUserConfigFromEnv, encodeUserConfigWire, USER_CONFIG_HEADER } from "./config.js";

/** Headers we must not copy verbatim onto the upstream request. */
const STRIP_REQUEST_HEADERS = [
  "host",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
  "cf-ew-preview-success",
  "cf-trace-id",
  "cf-in-visitor-region",
  "cf-warp-tag-id",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "accept-encoding",
  "content-length",
  "x-nebula-config",
];

/** Pin only protects programmatic use; keep it simple and comparable. */
function normalizePin(value) {
  return String(value ?? "").trim();
}

export function gatewayPinRequired(env) {
  return Boolean(normalizePin(env.GATEWAY_PIN));
}

/** True when the request carries the configured gateway PIN (header or query). */
export function requestHasValidPin(request, env) {
  const expected = normalizePin(env.GATEWAY_PIN);
  if (!expected) return true;
  if (normalizePin(request.headers.get("x-nebula-pin")) === expected) return true;
  try {
    const url = new URL(request.url);
    return normalizePin(url.searchParams.get("pin")) === expected;
  } catch {
    return false;
  }
}

/** Remove the `pin` query parameter so it never reaches the backend. */
function stripPinFromSearch(search, env) {
  if (!gatewayPinRequired(env) || !search) return search;
  try {
    const url = new URL("https://gateway.invalid/" + (search.startsWith("?") ? search.slice(1) : search));
    url.searchParams.delete("pin");
    const next = url.searchParams.toString();
    return next ? `?${next}` : "";
  } catch {
    return search;
  }
}

function corsHeaders(request) {
  const origin = request.headers.get("origin");
  const headers = {
    "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Range, x-nebula-config, x-nebula-pin",
    "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, Content-Length, Content-Type",
    "Access-Control-Max-Age": "86400",
  };
  if (origin) {
    // Echo the caller's origin instead of `*` so credentialed XHR from the
    // hosted web app and the /tv/ page keeps working.
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
    headers["Vary"] = "Origin";
  } else {
    // No-Origin requests (native <video src>, file:// IPK) can take `*`.
    headers["Access-Control-Allow-Origin"] = "*";
  }
  return headers;
}

function json(body, status, request) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(request),
    },
  });
}

function buildUpstreamTarget(request, env) {
  const url = new URL(request.url);
  const origin = String(env.BACKEND_ORIGIN || "").trim().replace(/\/+$/, "");
  const search = stripPinFromSearch(url.search, env);
  return { origin, path: url.pathname, search, full: origin + url.pathname + search };
}

async function handleRequest(request, env) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  if (!String(env.BACKEND_ORIGIN || "").trim()) {
    return json(
      { ok: false, error: "Gateway is not configured: set the BACKEND_ORIGIN secret (see cloudflare-worker/README.md)." },
      500,
      request
    );
  }

  if (!requestHasValidPin(request, env)) {
    return json({ ok: false, error: "Invalid gateway PIN." }, 401, request);
  }

  const cfg = buildUserConfigFromEnv(env);
  const target = buildUpstreamTarget(request, env);

  const headers = new Headers(request.headers);
  for (const name of STRIP_REQUEST_HEADERS) headers.delete(name);
  if (cfg) {
    // Keys always come from the Worker, never from the caller.
    headers.set(USER_CONFIG_HEADER, encodeUserConfigWire(cfg));
  }

  const init = { method: request.method, headers, redirect: "follow" };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    // Streaming request bodies require the half-duplex hint (undici / Node).
    init.duplex = "half";
  }

  let upstream;
  try {
    upstream = await fetch(target.full, init);
  } catch (err) {
    return json(
      { ok: false, error: `Gateway could not reach the Nebula backend at ${target.origin}.` },
      502,
      request
    );
  }

  // The Workers runtime decompresses upstream bodies; content-encoding /
  // content-length no longer describe the bytes we stream onward, so drop
  // them and let the runtime frame the response (video seeking still works
  // via the preserved Content-Range total).
  const out = new Headers(upstream.headers);
  out.delete("content-encoding");
  out.delete("content-length");
  out.delete("transfer-encoding");
  out.delete("x-nebula-config");
  for (const [name, value] of Object.entries(corsHeaders(request))) out.set(name, value);
  out.set("x-nebula-gateway", cfg ? "keys" : "passthrough");

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out,
  });
}

export default {
  async fetch(request, env) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("Bad request", { status: 400 });
    }

    // Worker-only diagnostics endpoint — never forwarded to the backend.
    if (url.pathname === "/__gateway/status") {
      const cfg = buildUserConfigFromEnv(env);
      return json(
        {
          ok: true,
          gateway: "nebula",
          backend: String(env.BACKEND_ORIGIN || "").trim() || null,
          keys: {
            tmdb: Boolean(cfg?.tmdbApiKey),
            telegram: Boolean(cfg?.telegramApiId && cfg?.telegramApiHash && cfg?.telegramSession),
            channels: cfg?.telegramChannels?.length ?? 0,
            searchBot: Boolean(cfg?.telegramSearchBot),
          },
          pin: gatewayPinRequired(env),
        },
        200,
        request
      );
    }

    return handleRequest(request, env);
  },
};
