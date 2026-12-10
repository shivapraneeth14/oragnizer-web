import { describe, expect, it } from "vitest";
import {
  EnvConfigError,
  expectedSupabaseRefForEnv,
  normalizeAppEnv,
  parseSupabaseProjectRef,
  validateConfig,
} from "./config";

const base = {
  supabaseUrl: "https://devref.supabase.co",
  supabaseAnonKey: "anon-key",
  supabaseProjectRefDev: "devref",
  supabaseProjectRefProd: "prodref",
};

describe("admin-web env config", () => {
  it("fails when required config is missing", () => {
    expect(() => validateConfig({ ...base, supabaseUrl: "" })).toThrow(EnvConfigError);
    expect(() => validateConfig({ ...base, supabaseAnonKey: undefined })).toThrow(/Missing required/);
  });

  it("fails on malformed supabase url", () => {
    expect(() => validateConfig({ ...base, supabaseUrl: "not-a-url" })).toThrow(/valid Supabase URL/);
    expect(() => validateConfig({ ...base, supabaseUrl: "http://devref.supabase.co" })).toThrow(/https/);
    expect(() => validateConfig({ ...base, supabaseUrl: "https://example.com" })).toThrow(/Supabase project URL/);
  });

  it("rejects unknown environment selection", () => {
    expect(() => normalizeAppEnv("prod")).toThrow(/Invalid VITE_APP_ENV/);
    expect(() => validateConfig({ ...base, appEnv: "prod" })).toThrow(/Invalid VITE_APP_ENV/);
  });

  it("supports legacy mode for backward compatibility when selector absent", () => {
    const result = validateConfig({ supabaseUrl: base.supabaseUrl, supabaseAnonKey: base.supabaseAnonKey });
    expect(result.appEnv).toBe("legacy");
    expect(result.supabaseProjectRef).toBe("devref");
  });

  it("validates supabase project identity in active dev/test/staging", () => {
    const result = validateConfig({ ...base, appEnv: "development" });
    expect(result.appEnv).toBe("development");
    expect(() =>
      validateConfig({ ...base, appEnv: "test", supabaseUrl: "https://prodref.supabase.co" }),
    ).toThrow(/project ref mismatch/);
  });

  it("validates supabase project identity in active production", () => {
    const result = validateConfig({
      ...base,
      appEnv: "production",
      supabaseUrl: "https://prodref.supabase.co",
    });
    expect(result.appEnv).toBe("production");
    expect(() => validateConfig({ ...base, appEnv: "production" })).toThrow(/project ref mismatch/);
  });

  it("fails closed when expected ref missing in active mode", () => {
    expect(() =>
      validateConfig({ ...base, appEnv: "development", supabaseProjectRefDev: undefined }),
    ).toThrow(/VITE_SUPABASE_PROJECT_REF_DEV/);
    expect(() =>
      expectedSupabaseRefForEnv("production", { dev: "devref" }),
    ).toThrow(/VITE_SUPABASE_PROJECT_REF_PROD/);
  });

  it("rejects identical dev/prod expected refs in active mode", () => {
    expect(() =>
      validateConfig({ ...base, appEnv: "development", supabaseProjectRefDev: "same", supabaseProjectRefProd: "same" }),
    ).toThrow(/must be different/);
  });

  it("extracts project ref", () => {
    expect(parseSupabaseProjectRef("https://abc123.supabase.co")).toBe("abc123");
  });
});
