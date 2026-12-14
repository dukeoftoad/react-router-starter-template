/**
 * Telegram session-death errors must be recognized from the exact wording
 * teleproto surfaces. The RPC error code (AUTH_KEY_UNREGISTERED) never
 * appears in the thrown message — only its description text does — so a
 * pattern list that only matches codes left wedged clients un-reset in
 * production ("telegram did not return a playable file" with no recovery).
 */
import { describe, expect, it } from "vitest";
import {
  formatTelegramError,
  isSessionInvalidatedError,
} from "@/lib/telegram/client";

const AUTH_KEY_UNREGISTERED_TEXT =
  "The specified authorization key is not registered in the system (for example, a PFS temporary key has expired). (caused by contacts.ResolveUsername)";

describe("isSessionInvalidatedError", () => {
  it("matches the AUTH_KEY_UNREGISTERED description text", () => {
    expect(isSessionInvalidatedError(new Error(AUTH_KEY_UNREGISTERED_TEXT))).toBe(true);
  });

  it("matches the RPC error codes when they do surface", () => {
    expect(isSessionInvalidatedError(new Error("AUTH_KEY_UNREGISTERED"))).toBe(true);
    expect(isSessionInvalidatedError(new Error("AUTH_KEY_DUPLICATED"))).toBe(true);
    expect(isSessionInvalidatedError(new Error("AUTH_KEY_INVALID"))).toBe(true);
    expect(isSessionInvalidatedError(new Error("SESSION_REVOKED"))).toBe(true);
    expect(isSessionInvalidatedError(new Error("SESSION_EXPIRED"))).toBe(true);
  });

  it("matches AUTH_KEY_DUPLICATED description text", () => {
    expect(
      isSessionInvalidatedError(
        new Error("The authorization key was used twice in a short period of time on two different IP addresses")
      )
    ).toBe(true);
  });

  it("does not classify ordinary Telegram failures as session death", () => {
    expect(isSessionInvalidatedError(new Error("FLOOD_WAIT_5 (caused by messages.SendMessage)"))).toBe(false);
    expect(isSessionInvalidatedError(new Error("Could not establish a Telegram connection. Please retry."))).toBe(false);
    expect(isSessionInvalidatedError(new Error("The bot did not send a new video after the selection and Start steps."))).toBe(false);
    expect(isSessionInvalidatedError(null)).toBe(false);
    expect(isSessionInvalidatedError(undefined)).toBe(false);
  });
});

describe("formatTelegramError", () => {
  it("gives an actionable message for dead sessions", () => {
    const message = formatTelegramError(new Error(AUTH_KEY_UNREGISTERED_TEXT));
    expect(message).toContain("Generate a fresh session");
    expect(message).toContain("TELEGRAM_SESSION");
    expect(message).not.toContain("PFS");
  });

  it("passes ordinary errors through verbatim", () => {
    expect(formatTelegramError(new Error("FLOOD_WAIT_5"))).toBe("FLOOD_WAIT_5");
    expect(formatTelegramError(undefined)).toBe("Telegram request failed.");
  });
});
