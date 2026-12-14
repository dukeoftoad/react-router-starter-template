import { describe, it, expect, afterEach } from "vitest";
import { databaseUrl, isDatabaseConfigured, appPin } from "@/lib/env";
import { dbProvider } from "@/lib/db";

const ORIG = { ...process.env };

afterEach(() => {
  process.env = { ...ORIG };
});

describe("env & db provider helpers", () => {
  it("detects Neon and Supabase connection strings", () => {
    delete process.env.DATABASE_URL;
    delete process.env.POSTGRES_URL;
    expect(isDatabaseConfigured()).toBe(false);
    expect(dbProvider()).toBeNull();

    process.env.DATABASE_URL =
      "postgresql://user:pass@ep-cool-rain-123.us-east-2.aws.neon.tech/neondb?sslmode=require";
    expect(isDatabaseConfigured()).toBe(true);
    expect(databaseUrl()).toContain("neon.tech");
    expect(dbProvider()).toBe("neon");

    process.env.DATABASE_URL =
      "postgresql://postgres.abc:pass@aws-0-ap-south-1.pooler.supabase.com:6543/postgres";
    expect(dbProvider()).toBe("supabase");
  });

  it("validates 4-8 digit APP_PIN", () => {
    process.env.APP_PIN = "1234";
    expect(appPin()).toBe("1234");
    process.env.APP_PIN = "123456";
    expect(appPin()).toBe("123456");
    process.env.APP_PIN = "12";
    expect(appPin()).toBeNull();
  });
});
