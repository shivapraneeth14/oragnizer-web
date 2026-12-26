import { useState, useEffect, useCallback } from "react"
import { supabase } from "../supabase"
import { useAuth } from "../auth-context"
import { useOptionalAccess } from "../access-context"
import { COMMUNITY_CLIENT_COLUMNS_SELECT, type Profile, type Community } from "shared"

export function useProfile() {
  const { user } = useAuth()
  const access = useOptionalAccess()
  const activeCommunityId = access?.activeRelation?.community.id ?? null
  const [profile, setProfile] = useState<Profile | null>(null)
  const [community, setCommunity] = useState<Community | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)

  useEffect(() => {
    if (!user) return
    Promise.all([
      supabase
        .from("profiles")
        .select("id, first_name, last_name, username, avatar_url, created_at, updated_at")
        .eq("id", user.id)
        .single(),
      activeCommunityId
        ? supabase.from("communities").select(COMMUNITY_CLIENT_COLUMNS_SELECT).eq("id", activeCommunityId).maybeSingle()
        : supabase.from("communities").select(COMMUNITY_CLIENT_COLUMNS_SELECT).eq("owner_id", user.id).maybeSingle(),
    ]).then(([profResult, commResult]) => {
      if (profResult.error) {
        setError(profResult.error.message)
      } else if (profResult.data) {
        // email/is_admin are not SELECT-granted to authenticated clients
        // (202610120005); the signed-in user's own email comes from the session.
        setProfile({
          ...(profResult.data as Omit<Profile, "email" | "is_admin" | "deleted_at">),
          deleted_at: null,
          email: user.email ?? "",
          is_admin: false,
        })
      }
      if (commResult.data) {
        setCommunity(commResult.data as unknown as Community)
      }
      setLoading(false)
    })
  }, [user, activeCommunityId])

  const updateProfile = useCallback(async (updates: Partial<Profile>): Promise<boolean> => {
    if (!user) return false
    setSaving(true)
    setError(null)
    setSuccess(null)
    const { error } = await supabase
      .from("profiles")
      .update(updates)
      .eq("id", user.id)
    if (error) {
      setError(error.code === "23505" ? "That username is already taken. Try another." : error.code === "23514" ? error.message : "Your profile was not saved. Please try again.")
    } else {
      setProfile((prev) => prev ? { ...prev, ...updates } : null)
      setSuccess("Profile updated")
    }
    setSaving(false)
    return !error
  }, [user])

  const saveCommunityField = useCallback(async (
    field: "banner_url" | "community_avatar_url",
    value: string,
    successMessage: string,
  ) => {
    if (!community) return
    setSaving(true)
    setError(null)
    setSuccess(null)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) {
        setError("Your session expired. Please sign in again.")
        setSaving(false)
        return
      }
      const { supabaseFetch } = await import("../supabase-fetch")
      const res = await supabaseFetch("/functions/v1/update-community-profile", session.access_token, {
        community_id: community.id,
        [field]: value,
      })
      const result = await res.json().catch(() => ({}))
      if (res.ok && result.success) {
        setCommunity((prev) => prev ? { ...prev, [field]: value } : null)
        setSuccess(successMessage)
      } else {
        setError(result.error || "Something went wrong. Try again.")
      }
    } catch {
      setError("Connection error. Try again.")
    }
    setSaving(false)
  }, [community])

  const updateBanner = useCallback(
    (banner_url: string) => saveCommunityField("banner_url", banner_url, "Banner updated"),
    [saveCommunityField],
  )

  const updateCommunityAvatar = useCallback(
    (community_avatar_url: string) => saveCommunityField("community_avatar_url", community_avatar_url, "Community avatar updated"),
    [saveCommunityField],
  )

  const updateCommunity = useCallback(async (updates: Record<string, unknown>) => {
    if (!community) return
    setSaving(true)
    setError(null)
    setSuccess(null)
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) { setSaving(false); return }
    try {
      const { supabaseFetch } = await import("../supabase-fetch")
      const res = await supabaseFetch("/functions/v1/update-community-profile", session.access_token, {
        ...updates,
        community_id: community.id,
      })
      const result = await res.json()
      if (result.success) {
        setCommunity((prev) => prev ? { ...prev, ...updates } : null)
        setSuccess("Community info updated")
      } else {
        setError(result.error || "Something went wrong.")
      }
    } catch {
      setError("Connection error. Try again.")
    }
    setSaving(false)
  }, [community])

  const clearMessages = useCallback(() => {
    setError(null)
    setSuccess(null)
  }, [])

  return { profile, community, loading, saving, error, success, updateProfile, updateBanner, updateCommunityAvatar, updateCommunity, clearMessages }
}
