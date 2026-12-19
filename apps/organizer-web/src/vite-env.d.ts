/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_ENV?: "development" | "test" | "staging" | "production";
  readonly VITE_SUPABASE_URL: string;
  readonly VITE_SUPABASE_ANON_KEY: string;
  readonly VITE_SUPABASE_PROJECT_REF_DEV?: string;
  readonly VITE_SUPABASE_PROJECT_REF_PROD?: string;
  readonly VITE_APP_DEEPLINK_BASE: string;
  readonly VITE_APP_URL: string;
  readonly VITE_GOOGLE_MAPS_API_KEY: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
