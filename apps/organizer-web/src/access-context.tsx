import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  type AccessRelation,
  type PermissionId,
  relationCan,
} from "./lib/access"
import { fetchAccessRelations, AccessApiError } from "./lib/access-api"
import { useAuth } from "./auth-context"
import { supabase } from "./supabase"

const ACTIVE_COMMUNITY_KEY = "cluvo_organizer_active_community"
const ACCESS_POLL_INTERVAL_MS = 30_000
const ACCESS_CHANGED_EVENT = "clvo:access-changed"

interface AccessContextValue {
  loading: boolean
  error: string | null
  relations: AccessRelation[]
  activeRelation: AccessRelation | null
  activeCommunityId: string | null
  switchCommunity: (communityId: string) => void
  refresh: () => Promise<void>
  can: (permission: PermissionId, eventId?: string | null) => boolean
}

const AccessContext = createContext<AccessContextValue | null>(null)

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/** Deep value comparison so background polling never replaces unchanged access data. */
function accessRelationsEqual(previous: AccessRelation[], next: AccessRelation[]): boolean {
  if (previous === next) return true
  return stableSerialize(previous) === stableSerialize(next)
}

export function AccessProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [relations, setRelations] = useState<AccessRelation[]>([])
  const [activeCommunityId, setActiveCommunityId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(ACTIVE_COMMUNITY_KEY)
    } catch {
      return null
    }
  })

  const hasLoadedRef = useRef(false)
  const requestIdRef = useRef(0)
  const relationsRef = useRef<AccessRelation[]>([])

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current
    if (!hasLoadedRef.current) setLoading(true)
    try {
      const next = await fetchAccessRelations()
      if (requestId !== requestIdRef.current) return
      hasLoadedRef.current = true
      setError(null)
      if (!accessRelationsEqual(relationsRef.current, next)) {
        relationsRef.current = next
        setRelations(next)
      }
      setActiveCommunityId((prev) => {
        const saved = prev ?? (() => { try { return localStorage.getItem(ACTIVE_COMMUNITY_KEY) } catch { return null } })()
        const chosen = next.find((r) => r.community.id === saved)?.community.id ?? next[0]?.community.id ?? null
        if (chosen) {
          try { localStorage.setItem(ACTIVE_COMMUNITY_KEY, chosen) } catch { /* ignore */ }
        }
        return chosen
      })
    } catch (err) {
      if (requestId !== requestIdRef.current) return
      // Background refresh failures must not blank out an already-loaded UI;
      // server-side authorization still blocks revoked access immediately.
      if (!hasLoadedRef.current) {
        setError(err instanceof AccessApiError ? err.message : "Could not load your access. Try again.")
      }
    } finally {
      if (requestId === requestIdRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!user?.id) return
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") void load()
    }
    const onFocus = () => { void load() }
    const onAccessChanged = () => { void load() }

    document.addEventListener("visibilitychange", refreshIfVisible)
    window.addEventListener("focus", onFocus)
    window.addEventListener(ACCESS_CHANGED_EVENT, onAccessChanged)
    const timer = window.setInterval(refreshIfVisible, ACCESS_POLL_INTERVAL_MS)

    // Realtime signal from access-grant/update/revoke — payload carries no
    // permissions; we always re-fetch from the server.
    const channel = supabase
      .channel(`access-user-${user.id}`)
      .on("broadcast", { event: "access-changed" }, () => { void load() })
      .subscribe()

    return () => {
      document.removeEventListener("visibilitychange", refreshIfVisible)
      window.removeEventListener("focus", onFocus)
      window.removeEventListener(ACCESS_CHANGED_EVENT, onAccessChanged)
      window.clearInterval(timer)
      void supabase.removeChannel(channel)
    }
  }, [user?.id, load])

  const activeRelation = useMemo(
    () => relations.find((r) => r.community.id === activeCommunityId) ?? relations[0] ?? null,
    [relations, activeCommunityId],
  )

  const switchCommunity = useCallback((communityId: string) => {
    const found = relations.find((r) => r.community.id === communityId)
    if (!found) return
    setActiveCommunityId(communityId)
    try { localStorage.setItem(ACTIVE_COMMUNITY_KEY, communityId) } catch { /* ignore */ }
  }, [relations])

  const can = useCallback(
    (permission: PermissionId, eventId?: string | null) => relationCan(activeRelation, permission, eventId),
    [activeRelation],
  )

  return (
    <AccessContext.Provider
      value={{
        loading,
        error,
        relations,
        activeRelation,
        activeCommunityId: activeRelation?.community.id ?? null,
        switchCommunity,
        refresh: load,
        can,
      }}
    >
      {children}
    </AccessContext.Provider>
  )
}

export function useAccess(): AccessContextValue {
  const ctx = useContext(AccessContext)
  if (!ctx) throw new Error("useAccess must be used inside AccessProvider")
  return ctx
}

export function useOptionalAccess(): AccessContextValue | null {
  return useContext(AccessContext)
}
