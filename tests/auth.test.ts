import { describe, it, expect, beforeAll } from "vitest";
import { checkPin, authCookieValue, AUTH_COOKIE } from "@/lib/auth";

beforeAll(() => {
  process.env.APP_SECRET = "test-secret-0123456789abcdef0123456789abcdef";
  process.env.APP_PIN = "1234";
});

describe("PIN gate", () => {
  it("accepts the correct PIN", () => {
    expect(checkPin("1234")).toBe(true);
  });

  it("rejects wrong PINs of any length", () => {
    expect(checkPin("1235")).toBe(false);
    expect(checkPin("12345")).toBe(false);
    expect(checkPin("")).toBe(false);
    expect(checkPin("abcd")).toBe(false);
  });

  it("derives a stable cookie value from the secret", () => {
    expect(authCookieValue()).toMatch(/^[a-f0-9]{64}$/);
    expect(authCookieValue()).toBe(authCookieValue());
  });

  it("cookie name is stable", () => {
    expect(AUTH_COOKIE).toBe("nb_auth");
  });
});
