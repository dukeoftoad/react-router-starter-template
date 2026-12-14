/**
 * Optional whole-app PIN gate.
 * When APP_PIN is set, every page and API route (except /api/pin itself and
 * static assets) requires the `nb_auth` cookie, which is issued after a
 * correct PIN. The cookie value is an HMAC of the app secret, so it cannot
 * be forged without APP_SECRET.
 */
import crypto from "node:crypto";
import { appPin, appSecret } from "@/lib/env";

export const AUTH_COOKIE = "nb_auth";

export function isPinEnabled(): boolean {
  return appPin() !== null;
}

/** Cookie value a client must hold to be considered authenticated. */
export function authCookieValue(): string {
  return crypto.createHmac("sha256", appSecret()).update("nebula:pin-ok").digest("hex");
}

export function checkPin(pin: string): boolean {
  const expected = appPin();
  if (!expected) return true;
  const given = Buffer.from(pin.trim());
  const want = Buffer.from(expected);
  if (given.length !== want.length) return false;
  return crypto.timingSafeEqual(given, want);
}

/** Framework-free cookie check — works in pages and route handlers. */
export function isAuthed(req?: Request): boolean {
  if (!isPinEnabled()) return true;
  const cookieHeader =
    req?.headers.get("cookie") ??
    (typeof document !== "undefined" ? document.cookie : null);
  if (!cookieHeader) return false;
  for (const part of cookieHeader.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === AUTH_COOKIE && v.join("=") === authCookieValue()) return true;
  }
  return false;
}
