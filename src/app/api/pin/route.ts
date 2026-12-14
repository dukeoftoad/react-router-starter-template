import { NextRequest, NextResponse } from "next/server";
import { json } from "@/lib/api";
export { corsOptions as OPTIONS } from "@/lib/api";
import { checkPin, isPinEnabled, AUTH_COOKIE, authCookieValue } from "@/lib/auth";
import { rateLimit, clientIp } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  if (!rateLimit(`pin:${clientIp(req)}`, 10)) {
    return json({ error: "Too many attempts" }, { status: 429 });
  }
  if (!isPinEnabled()) {
    return json({ ok: true });
  }

  let pin = "";
  try {
    const body = (await req.json()) as { pin?: string };
    pin = body.pin ?? "";
  } catch {
    return json({ error: "Invalid body" }, { status: 400 });
  }

  if (!checkPin(pin)) {
    return json({ error: "Wrong PIN" }, { status: 401 });
  }

  const res = NextResponse.json({ ok: true });
  res.cookies.set(AUTH_COOKIE, authCookieValue(), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 90 * 24 * 60 * 60,
  });
  return res;
}
