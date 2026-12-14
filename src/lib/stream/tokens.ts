/**
 * Signed, URL-safe stream tokens.
 *
 * A token is `base64url(jsonPayload).hmacSha256`. The streaming endpoint only
 * accepts tokens minted by this server, which prevents using /api/stream as an
 * open proxy to arbitrary Telegram files. Tokens expire after one week.
 */
import crypto from "node:crypto";
import { appSecret } from "@/lib/env";

export interface StreamPayload {
  k: "tg" | "demo";
  /** Telegram channel ref (username or numeric id) */
  ch?: string;
  /** Telegram message id */
  msg?: number;
  /** Direct URL (demo mode) */
  url?: string;
  name: string;
  size: number;
  exp: number;
}

const DEFAULT_TTL_SEC = 7 * 24 * 60 * 60;

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

export function signToken(
  payload: Omit<StreamPayload, "exp">,
  ttlSec: number = DEFAULT_TTL_SEC
): string {
  const full: StreamPayload = { ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec };
  const body = b64url(Buffer.from(JSON.stringify(full), "utf8"));
  const sig = b64url(crypto.createHmac("sha256", appSecret()).update(body).digest());
  return `${body}.${sig}`;
}

export function verifyToken(token: string): StreamPayload | null {
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);

  let bodyBuf: Buffer;
  try {
    bodyBuf = Buffer.from(body, "base64url");
    if (bodyBuf.length === 0 || bodyBuf.length > 4096) return null;
  } catch {
    return null;
  }

  const expected = crypto
    .createHmac("sha256", appSecret())
    .update(body)
    .digest();
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(given, expected)) return null;

  try {
    const parsed = JSON.parse(bodyBuf.toString("utf8")) as StreamPayload;
    if ((parsed.k !== "tg" && parsed.k !== "demo") || typeof parsed.exp !== "number") {
      return null;
    }
    if (parsed.exp * 1000 < Date.now()) return null;
    if (typeof parsed.name !== "string" || typeof parsed.size !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}
