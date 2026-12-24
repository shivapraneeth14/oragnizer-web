import { createContext, useContext, useEffect, useReducer, type ReactNode } from "react"
import { useNavigate } from "react-router-dom"
import { supabase } from "./supabase"
import { loadMfaState, verifyLoginCode, recoverWithCode } from "./lib/mfa"
import type { Session, User } from "@supabase/supabase-js"

interface AuthState {
  user: User | null
  session: Session | null
  loading: boolean
  isAdmin: boolean
  error: string | null
  success: string | null
  isRecovery: boolean
  // MFA
  mfaReady: boolean // the MFA snapshot has been loaded for this session
  mfaRequired: boolean // has a verified factor but the live session is still aal1
  mfaEnforced: boolean
  hasFactor: boolean
}

type Action =
  | { type: "SET_USER"; user: User | null; session: Session | null }
  | { type: "SET_LOADING"; loading: boolean }
  | { type: "SET_ERROR"; error: string | null }
  | { type: "SET_SUCCESS"; success: string | null }
  | { type: "SET_RECOVERY"; isRecovery: boolean }
  | { type: "SET_ADMIN"; isAdmin: boolean }
  | { type: "SET_MFA"; mfaRequired: boolean; mfaEnforced: boolean; hasFactor: boolean }
  | { type: "CLEAR_MESSAGES" }

function reducer(state: AuthState, action: Action): AuthState {
  switch (action.type) {
    case "SET_USER":
      return { ...state, user: action.user, session: action.session }
    case "SET_LOADING":
      return { ...state, loading: action.loading }
    case "SET_ERROR":
      return { ...state, error: action.error, success: null }
    case "SET_SUCCESS":
      return { ...state, success: action.success, error: null }
    case "SET_RECOVERY":
      return { ...state, isRecovery: action.isRecovery }
    case "SET_ADMIN":
      return { ...state, isAdmin: action.isAdmin }
    case "SET_MFA":
      return {
        ...state,
        mfaReady: true,
        mfaRequired: action.mfaRequired,
        mfaEnforced: action.mfaEnforced,
        hasFactor: action.hasFactor,
      }
    case "CLEAR_MESSAGES":
      return { ...state, error: null, success: null }
    default:
      return state
  }
}

const initialState: AuthState = {
  user: null,
  session: null,
  loading: true,
  isAdmin: false,
  error: null,
  success: null,
  isRecovery: false,
  mfaReady: false,
  mfaRequired: false,
  mfaEnforced: false,
  hasFactor: false,
}

interface AuthContextValue extends AuthState {
  signIn: (email: string, password: string) => Promise<void>
  signInWithGoogle: () => Promise<void>
  signOut: () => Promise<void>
  sendResetLink: (email: string) => Promise<void>
  resetPassword: (password: string) => Promise<void>
  refreshMfa: () => Promise<void>
  verifyTotp: (code: string) => Promise<boolean>
  recoverLogin: (code: string) => Promise<boolean>
  clearMessages: () => void
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initialState)
  const navigate = useNavigate()

  useEffect(() => {
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (session) {
        dispatch({ type: "SET_USER", user: session.user, session })
        await checkAdmin(session.user.id)
        await refreshMfa()
      }
      dispatch({ type: "SET_LOADING", loading: false })
    }).catch(() => {
      dispatch({ type: "SET_LOADING", loading: false })
    })

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      try {
        dispatch({ type: "SET_USER", user: session?.user ?? null, session })
        if (event === "PASSWORD_RECOVERY") {
          dispatch({ type: "SET_RECOVERY", isRecovery: true })
          navigate("/reset-password")
          return
        }
        if (session) {
          checkAdmin(session.user.id)
            .then(() => refreshMfa())
            .then(() => {
              dispatch({ type: "SET_LOADING", loading: false })
            })
        } else {
          dispatch({ type: "SET_ADMIN", isAdmin: false })
          dispatch({ type: "SET_MFA", mfaRequired: false, mfaEnforced: false, hasFactor: false })
          dispatch({ type: "SET_LOADING", loading: false })
        }
      } catch (_) {
        dispatch({ type: "SET_LOADING", loading: false })
      }
    })

    return () => subscription.unsubscribe()
  }, [])

  async function checkAdmin(_userId: string) {
    try {
      // "Is this the admin account?" — not whether the second factor is done.
      const { data, error } = await supabase.rpc("is_admin_account")
      dispatch({ type: "SET_ADMIN", isAdmin: data === true })
      // AUTH-19: a session that is confirmed not to be an admin does not stay
      // signed in here. A failed lookup is not a confirmation.
      if (!error && data === false) {
        await supabase.auth.signOut({ scope: "local" })
        dispatch({ type: "SET_ERROR", error: "Access denied. This portal is for administrators only." })
      }
    } catch (_) {
      dispatch({ type: "SET_ADMIN", isAdmin: false })
    }
  }

  async function refreshMfa() {
    try {
      const s = await loadMfaState()
      dispatch({
        type: "SET_MFA",
        mfaRequired: s.hasVerifiedFactor && s.currentLevel === "aal1",
        mfaEnforced: s.enforced,
        hasFactor: s.hasVerifiedFactor,
      })
    } catch (_) {
      dispatch({ type: "SET_MFA", mfaRequired: false, mfaEnforced: false, hasFactor: false })
    }
  }

  const verifyTotp = async (code: string): Promise<boolean> => {
    dispatch({ type: "CLEAR_MESSAGES" })
    try {
      await verifyLoginCode(code)
      await refreshMfa()
      return true
    } catch (err) {
      dispatch({ type: "SET_ERROR", error: err instanceof Error ? err.message : "Invalid code." })
      return false
    }
  }

  const recoverLogin = async (code: string): Promise<boolean> => {
    dispatch({ type: "CLEAR_MESSAGES" })
    try {
      await recoverWithCode(code)
      await refreshMfa()
      dispatch({ type: "SET_SUCCESS", success: "Authenticator reset. Set up a new one now." })
      return true
    } catch (err) {
      dispatch({ type: "SET_ERROR", error: err instanceof Error ? err.message : "Recovery failed." })
      return false
    }
  }

  const signIn = async (email: string, password: string) => {
    dispatch({ type: "SET_LOADING", loading: true })
    dispatch({ type: "CLEAR_MESSAGES" })
    try {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password })
      dispatch({ type: "SET_LOADING", loading: false })
      if (error) {
      const raw = error.message.toLowerCase()
      const isBanned =
        raw.includes("banned") ||
        raw.includes("should not be able to sign in") ||
        // supabase-js v2 surfaces GoTrue's ban as this code on newer versions
        (error as { code?: string }).code === "user_banned"
      const msg = isBanned
        ? "This account has been suspended. Please contact customer support."
        : error.message.includes("Invalid login credentials")
        ? "Invalid email or password. Please try again."
        : error.message
      dispatch({ type: "SET_ERROR", error: msg })
      return
    }
    if (data.session) {
      const { data: isAdmin } = await supabase.rpc("is_admin_account")
      if (isAdmin !== true) {
        await supabase.auth.signOut()
        dispatch({ type: "SET_ADMIN", isAdmin: false })
        dispatch({ type: "SET_ERROR", error: "Access denied. This portal is for administrators only." })
        return
      }
      dispatch({ type: "SET_ADMIN", isAdmin: true })
      // Compute MFA state so the UI can decide between a step-up challenge,
      // forced enrollment (when enforced), or straight to the dashboard.
      await refreshMfa()
    }
    } catch (_) {
      dispatch({ type: "SET_LOADING", loading: false })
      dispatch({ type: "SET_ERROR", error: "Connection error. Try again." })
    }
  }

  const signInWithGoogle = async () => {
    try {
      // OAuth does not sign out an existing session, so a stale session could
      // survive the round-trip and briefly mis-route. Clear only this browser's
      // session (scope "local" leaves other devices signed in). Best-effort.
      try {
        await supabase.auth.signOut({ scope: "local" })
      } catch {
        // No session to clear — safe to continue.
      }
      await supabase.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: `${window.location.origin}/dashboard`, queryParams: { prompt: "select_account" } },
      })
    } catch {
      dispatch({ type: "SET_ERROR", error: "Google sign-in failed. Try again." })
    }
  }

  const signOut = async () => {
    dispatch({ type: "CLEAR_MESSAGES" })
    await Promise.race([
      supabase.auth.signOut(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 10000)),
    ]).catch(() => {
      supabase.auth.stopAutoRefresh()
    })
    dispatch({ type: "SET_USER", user: null, session: null })
    dispatch({ type: "SET_ADMIN", isAdmin: false })
  }

  const sendResetLink = async (email: string) => {
    dispatch({ type: "SET_LOADING", loading: true })
    dispatch({ type: "CLEAR_MESSAGES" })
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: `${window.location.origin}/reset-password`,
      })
      dispatch({ type: "SET_LOADING", loading: false })
      if (error) {
        dispatch({ type: "SET_ERROR", error: error.message })
        return
      }
      dispatch({ type: "SET_SUCCESS", success: "Check your email for a reset link." })
    } catch (_) {
      dispatch({ type: "SET_LOADING", loading: false })
      dispatch({ type: "SET_ERROR", error: "Connection error. Try again." })
    }
  }

  const resetPassword = async (password: string) => {
    dispatch({ type: "SET_LOADING", loading: true })
    dispatch({ type: "CLEAR_MESSAGES" })
    try {
      const { error } = await supabase.auth.updateUser({ password })
      dispatch({ type: "SET_LOADING", loading: false })
      if (error) {
        dispatch({ type: "SET_ERROR", error: error.message })
        return
      }
      // End the temporary recovery session so the admin cannot reach /dashboard
      // without signing in with the new password (matches organizer-web/mobile).
      try {
        await supabase.auth.signOut()
      } catch {
        // best effort — supabase-js clears the local session regardless
      }
      dispatch({ type: "SET_RECOVERY", isRecovery: false })
      dispatch({ type: "SET_SUCCESS", success: "Password updated. Sign in with your new password." })
    } catch (_) {
      dispatch({ type: "SET_LOADING", loading: false })
      dispatch({ type: "SET_ERROR", error: "Connection error. Try again." })
    }
  }

  const clearMessages = () => dispatch({ type: "CLEAR_MESSAGES" })

  return (
    <AuthContext.Provider value={{ ...state, signIn, signInWithGoogle, signOut, sendResetLink, resetPassword, refreshMfa, verifyTotp, recoverLogin, clearMessages }}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error("useAuth must be used within AuthProvider")
  return ctx
}
