import { env } from "../config"

const MOBILE_RE = /Mobi|Android|iPhone|iPad/i;

export function isMobileDevice(): boolean {
  return MOBILE_RE.test(navigator.userAgent);
}

/**
 * Shared links are always website links: Android opens them in the app when it
 * is installed, and everyone else gets the same page on the website.
 */
export function shareBase(): string {
  const base = env.appUrl;
  return base.endsWith("/") ? base : `${base}/`;
}
