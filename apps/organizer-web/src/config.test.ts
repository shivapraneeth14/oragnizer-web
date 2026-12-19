import { describe, expect, it } from "vitest";
import { EnvConfigError, validateConfig } from "./config";

const base = {
  supabaseUrl: "https://devref.supabase.co",
  supabaseAnonKey: "anon-key",
  supabaseProjectRefDev: "devref",
  supabaseProjectRefProd: "prodref",
  appDeepLinkBase: "chigzo://",
  appUrl: "https://organizer.example.com",
  googleMapsApiKey: "AIza-test-key",
};

describe("organizer-web env config", () => {
  it("fails when required config is missing", () => {
    expect(() => validateConfig({ ...base, supabaseUrl: "" })).toThrow(EnvConfigError);
    expect(() => validateConfig({ ...base, supabaseAnonKey: undefined })).toThrow(/Missing required/);
  });

  it("requires the Google Maps browser key", () => {
    expect(() => validateConfig({ ...base, googleMapsApiKey: undefined })).toThrow(/googleMapsApiKey/);
    expect(() => validateConfig({ ...base, googleMapsApiKey: "  " })).toThrow(/googleMapsApiKey/);
  });

  it("fails on malformed urls/deeplink", () => {
    expect(() => validateConfig({ ...base, supabaseUrl: "not-a-url" })).toThrow(/valid Supabase URL/);
    expect(() => validateConfig({ ...base, appUrl: "ftp://bad" })).toThrow(/http\(s\) URL/);
    expect(() => validateConfig({ ...base, appDeepLinkBase: "not-a-scheme" })).toThrow(/deep link base/);
  });

  it("rejects unknown environment selection", () => {
    expect(() => validateConfig({ ...base, appEnv: "prod" })).toThrow(/Invalid VITE_APP_ENV/);
  });

  it("supports legacy mode for backward compatibility when selector absent", () => {
    const result = validateConfig({ ...base, appEnv: undefined, supabaseProjectRefDev: undefined });
    expect(result.appEnv).toBe("legacy");
  });

  it("validates supabase project identity when env active", () => {
    expect(validateConfig({ ...base, appEnv: "development" }).appEnv).toBe("development");
    expect(() =>
      validateConfig({ ...base, appEnv: "production", supabaseUrl: "https://devref.supabase.co" }),
    ).toThrow(/project ref mismatch/);
  });

  it("fails closed when expected ref missing in active mode", () => {
    expect(() =>
      validateConfig({ ...base, appEnv: "production", supabaseProjectRefProd: undefined, supabaseUrl: "https://prodref.supabase.co" }),
    ).toThrow(/VITE_SUPABASE_PROJECT_REF_PROD/);
  });

  it("rejects identical dev/prod expected refs in active mode", () => {
    expect(() =>
      validateConfig({ ...base, appEnv: "development", supabaseProjectRefDev: "same", supabaseProjectRefProd: "same" }),
    ).toThrow(/must be different/);
  });
});
