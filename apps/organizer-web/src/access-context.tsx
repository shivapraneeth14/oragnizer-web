import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  type AccessRelation,
  type PermissionId,
  relationCan,
} from "./lib/access"
import { fetchAccessRelations, AccessApiError } from "./lib/access-api"

const ACTIVE_COMMUNITY_KEY = "cluvo_organizer_active_community"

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

export function AccessProvider({ children }: { children: ReactNode }) {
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

  const load = useCallback(async () => {
    if (!hasLoadedRef.current) setLoading(true)
    setError(null)
    try {
      const next = await fetchAccessRelations()
      hasLoadedRef.current = true
      setRelations(next)
      setActiveCommunityId((prev) => {
        const saved = prev ?? (() => { try { return localStorage.getItem(ACTIVE_COMMUNITY_KEY) } catch { return null } })()
        const chosen = next.find((r) => r.community.id === saved)?.community.id ?? next[0]?.community.id ?? null
        if (chosen) {
          try { localStorage.setItem(ACTIVE_COMMUNITY_KEY, chosen) } catch { /* ignore */ }
        }
        return chosen
      })
    } catch (err) {
      setError(err instanceof AccessApiError ? err.message : "Could not load your access. Try again.")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    // Refresh when returning to the tab so revoked/changed access is noticed.
    const onVisible = () => {
      if (document.visibilityState === "visible") void load()
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => document.removeEventListener("visibilitychange", onVisible)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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
