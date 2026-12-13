const KEY = "chigzo:post-login-path"

/** Remember a protected dashboard path so sign-in can return to it. */
export function rememberPostLoginPath(path: string): void {
  if (!path.startsWith("/dashboard")) return
  try {
    sessionStorage.setItem(KEY, path)
  } catch {
    // Storage can be unavailable in private modes; the default still works.
  }
}

/** Consume the remembered path (falling back to the dashboard). */
export function takePostLoginPath(): string {
  try {
    const next = sessionStorage.getItem(KEY)
    if (next && next.startsWith("/dashboard")) {
      sessionStorage.removeItem(KEY)
      return next
    }
  } catch {
    // ignore
  }
  return "/dashboard"
}
