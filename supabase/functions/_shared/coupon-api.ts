import type { SupabaseClient } from "jsr:@supabase/supabase-js@2.112.2"
import { adminMfaRequiredResponse, adminMfaSatisfied } from "./admin-mfa.ts"
import { checkRateLimit, rateLimitResponse } from "./rate-limit.ts"
import { getCorsHeaders } from "./cors.ts"


function normalizeScopes(input: unknown): Array<{ scope_type: string; community_id: string | null; event_id: string | null }> {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const out: Array<{ scope_type: string; community_id: string | null; event_id: string | null }> = []
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue
    const item = raw as Record<string, unknown>
    const scope = {
      scope_type: String(item.scope_type ?? ""),
      community_id: item.community_id ? String(item.community_id) : null,
      event_id: item.event_id ? String(item.event_id) : null,
    }
    if (!["global", "community", "event"].includes(scope.scope_type)) continue
    const key = `${scope.scope_type}:${scope.community_id ?? ""}:${scope.event_id ?? ""}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(scope)
  }
  return out
}

export async function handleCouponManagement(
  req: Request,
  supabase: SupabaseClient,
  creatorType: "admin" | "organizer",
): Promise<Response> {
  const corsHeaders = getCorsHeaders(req, {
    methods: "POST, OPTIONS",
    headers: "Content-Type, Authorization, apikey, x-client-info",
  })
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    })

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405)

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Please sign in to manage coupons." }, 401)
    const token = authHeader.slice(7)
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) return json({ error: "Your session has expired. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "coupon-management")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter, req)

    const body = await req.json().catch(() => null)
    const action = String(body?.action ?? "list")
    if (creatorType === "admin") {
      const { data: profile, error: profileErr } = await supabase
        .from("profiles").select("is_admin").eq("id", user.id).maybeSingle()
      if (profileErr) throw profileErr
      if (profile?.is_admin !== true) {
        return json({ error: "Only platform administrators can manage platform coupons." }, 403)
      }
      if (!(await adminMfaSatisfied(supabase, req))) return adminMfaRequiredResponse(req)
    }

    // The database decides what this person may see and counts the totals, so
    // nothing here depends on the 1000-row limit of the data API.
    async function managedCoupons(): Promise<any[]> {
      const { data, error } = await supabase.rpc("list_managed_coupons", { p_actor: user!.id, p_creator_type: creatorType })
      if (error) throw error
      return data ?? []
    }

    if (action === "list") return json({ ok: true, coupons: await managedCoupons() })

    if (action === "options") {
      const { data, error } = await supabase.rpc("coupon_scope_options", { p_actor: user.id, p_creator_type: creatorType })
      if (error) throw error
      return json({ ok: true, communities: data?.communities ?? [], events: data?.events ?? [] })
    }

    if (action === "save") {
      const payload = body?.coupon && typeof body.coupon === "object" ? body.coupon : null
      const scopes = normalizeScopes(body?.scopes)
      if (!payload) return json({ error: "Coupon details are required." }, 400)
      const { data, error } = await supabase.rpc("save_coupon", {
        p_actor: user.id,
        p_coupon_id: body?.coupon_id ?? null,
        p_creator_type: creatorType,
        p_payload: payload,
        p_scopes: scopes,
      })
      if (error) throw error
      if (data?.error) return json({ error: data.error, code: data.code, field: data.field }, data.code === "forbidden" || data.code === "forbidden_scope" ? 403 : 400)
      return json(data)
    }

    if (action === "set_status") {
      const couponId = String(body?.coupon_id ?? "")
      const status = String(body?.status ?? "")
      if (!couponId) return json({ error: "Coupon is required." }, 400)
      if (!["active", "paused", "archived"].includes(status)) return json({ error: "Invalid coupon status." }, 400)
      const { data, error } = await supabase.rpc("set_coupon_status", {
        p_actor: user.id, p_coupon_id: couponId, p_creator_type: creatorType, p_status: status,
      })
      if (error) throw error
      if (data?.error) {
        return json({ error: data.error, code: data.code }, data.code === "forbidden" ? 403 : data.code === "not_found" ? 404 : 400)
      }
      return json(data)
    }

    if (action === "detail") {
      const couponId = String(body?.coupon_id ?? "")
      if (!couponId) return json({ error: "Coupon is required." }, 400)
      const coupon = (await managedCoupons()).find((c) => c.id === couponId)
      if (!coupon) return json({ error: "You do not have permission to manage this coupon." }, 403)
      const [{ data: redemptions, error: redErr }, { data: audit, error: auditErr }] = await Promise.all([
        supabase.from("coupon_redemptions")
          .select("id, status, discount_amount, funding_source, created_at, redeemed_at, released_at, refunded_at, user_id, payment_id, event_id, source")
          .eq("coupon_id", couponId)
          .order("created_at", { ascending: false })
          .limit(200),
        supabase.from("audit_log")
          .select("id, action, actor_id, details, created_at")
          .eq("target_type", "coupon").eq("target_id", couponId)
          .order("created_at", { ascending: false }).limit(100),
      ])
      if (redErr) throw redErr
      if (auditErr) throw auditErr
      return json({
        ok: true,
        coupon,
        scopes: coupon.scopes,
        redemptions: redemptions ?? [],
        audit: audit ?? [],
      })
    }

    return json({ error: "Unknown coupon action." }, 400)
  } catch (err) {
    console.error("coupon-management failed:", err)
    const code = (err as { code?: string } | null)?.code
    const rawMessage = err instanceof Error ? err.message : ""
    const message = code === "23505" || rawMessage.includes("coupons_active_code_unique")
      ? "An active coupon with this code already exists. Choose a different code."
      : rawMessage.includes("coupon_scopes_unique")
        ? "The selected scope is duplicated. Remove the repeated community or event and try again."
        : "We could not complete that coupon request. Please try again."
    const status = code === "23505" || rawMessage.includes("coupons_active_code_unique") ? 409 : 500
    return json({ error: message }, status)
  }
}
