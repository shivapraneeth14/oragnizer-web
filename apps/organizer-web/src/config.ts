// Central environment configuration — organizer-web.
//
// PERMANENT RULE: environment values are injected ONLY at build time via
// VITE_* env vars (local .env files, CI, Vercel). No environment defaults or
// hardcoded values are allowed in source code. Missing values make the app
// refuse to start (assertEnvConfigured) instead of silently picking an
// environment. Enforced by CI (scripts/check-env-hygiene.sh) and documented
// in docs/ENV.md.

export type AppEnvironment = "development" | "test" | "staging" | "production";
export type AppEnvMode = AppEnvironment | "legacy";

export const env = {
  appEnv: (import.meta.env.VITE_APP_ENV as string | undefined)?.trim() || undefined,
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL,
  supabaseAnonKey: import.meta.env.VITE_SUPABASE_ANON_KEY,
  supabaseProjectRefDev: (import.meta.env.VITE_SUPABASE_PROJECT_REF_DEV as string | undefined)?.trim() || undefined,
  supabaseProjectRefProd: (import.meta.env.VITE_SUPABASE_PROJECT_REF_PROD as string | undefined)?.trim() || undefined,
  cloudinaryCloudName: import.meta.env.VITE_CLOUDINARY_CLOUD_NAME,
  cloudinaryUploadPreset: import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET,
  appDeepLinkBase: import.meta.env.VITE_APP_DEEPLINK_BASE,
  appUrl: import.meta.env.VITE_APP_URL,
} as const;

type EnvKey = keyof typeof env;

const ALLOWED_ENVS: readonly AppEnvironment[] = [
  "development",
  "test",
  "staging",
  "production",
];

export class EnvConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvConfigError";
  }
}

export function normalizeAppEnv(value: string | undefined): AppEnvMode {
  const trimmed = value?.trim();
  if (!trimmed) return "legacy";
  if ((ALLOWED_ENVS as readonly string[]).includes(trimmed)) {
    return trimmed as AppEnvironment;
  }
  throw new EnvConfigError(
    `Invalid VITE_APP_ENV "${trimmed}". Allowed: ${ALLOWED_ENVS.join(", ")}.`,
  );
}

export function parseSupabaseProjectRef(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new EnvConfigError(
      "VITE_SUPABASE_URL must be a valid Supabase URL (https://<ref>.supabase.co or local http://127.0.0.1:54321).",
    );
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "10.0.2.2";
  if (isLocal) {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new EnvConfigError("Local VITE_SUPABASE_URL must be http(s).");
    }
    return "local";
  }
  if (parsed.protocol !== "https:") {
    throw new EnvConfigError("VITE_SUPABASE_URL must use https for non-local Supabase projects.");
  }
  const match = host.match(/^([a-z0-9-]+)\.supabase\.co$/);
  if (!match) {
    throw new EnvConfigError(
      "VITE_SUPABASE_URL must be a Supabase project URL like https://<project-ref>.supabase.co.",
    );
  }
  return match[1];
}

export function expectedSupabaseRefForEnv(
  mode: AppEnvironment,
  refs: { dev?: string; prod?: string },
): string {
  const dev = refs.dev?.trim() ?? "";
  const prod = refs.prod?.trim() ?? "";
  if (!dev || !prod) {
    const missing = [
      !dev ? "VITE_SUPABASE_PROJECT_REF_DEV" : null,
      !prod ? "VITE_SUPABASE_PROJECT_REF_PROD" : null,
    ].filter(Boolean).join(", ");
    throw new EnvConfigError(
      `Missing ${missing} while VITE_APP_ENV=${mode}. Set explicit, distinct project refs to activate strict environment validation.`,
    );
  }
  if (dev === prod) {
    throw new EnvConfigError(
      "VITE_SUPABASE_PROJECT_REF_DEV and VITE_SUPABASE_PROJECT_REF_PROD must be different when strict environment validation is active.",
    );
  }
  return mode === "production" ? prod : dev;
}

function assertHttpsUrl(name: string, value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new EnvConfigError(`${name} must be a valid URL.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new EnvConfigError(`${name} must be an http(s) URL.`);
  }
}

function assertDeepLinkBase(value: string): void {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    throw new EnvConfigError("VITE_APP_DEEPLINK_BASE must be a valid deep link base (e.g. chigzo://).");
  }
}

export interface OrganizerEnvInput {
  appEnv?: string;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  supabaseProjectRefDev?: string;
  supabaseProjectRefProd?: string;
  cloudinaryCloudName?: string;
  cloudinaryUploadPreset?: string;
  appDeepLinkBase?: string;
  appUrl?: string;
}

export function validateConfig(input: OrganizerEnvInput): { appEnv: AppEnvMode; supabaseProjectRef: string } {
  const missing = (Object.entries({
    supabaseUrl: input.supabaseUrl,
    supabaseAnonKey: input.supabaseAnonKey,
    cloudinaryCloudName: input.cloudinaryCloudName,
    cloudinaryUploadPreset: input.cloudinaryUploadPreset,
    appDeepLinkBase: input.appDeepLinkBase,
    appUrl: input.appUrl,
  }) as [EnvKey, string | undefined][])
    .filter(([, value]) => value === undefined || value.trim() === "")
    .map(([key]) => key);

  if (missing.length > 0) {
    throw new EnvConfigError(
      `Missing required environment variables: ${missing.join(", ")}. ` +
        "Set VITE_* env vars (local .env, CI, Vercel). See docs/ENV.md.",
    );
  }

  assertHttpsUrl("VITE_APP_URL", input.appUrl!.trim());
  assertDeepLinkBase(input.appDeepLinkBase!.trim());

  const mode = normalizeAppEnv(input.appEnv);
  const supabaseProjectRef = parseSupabaseProjectRef(input.supabaseUrl!.trim());
  if (mode !== "legacy") {
    const expected = expectedSupabaseRefForEnv(mode, {
      dev: input.supabaseProjectRefDev,
      prod: input.supabaseProjectRefProd,
    });
    if (supabaseProjectRef !== expected) {
      throw new EnvConfigError(
        `Supabase project ref mismatch for VITE_APP_ENV=${mode}: expected "${expected}" but got "${supabaseProjectRef}". ` +
          "Refusing to start to prevent cross-environment data access.",
      );
    }
  }

  return { appEnv: mode, supabaseProjectRef };
}

export function assertEnvConfigured(): void {
  validateConfig(env);
}
