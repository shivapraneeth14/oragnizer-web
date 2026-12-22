import type { SupabaseClient } from "jsr:@supabase/supabase-js@2"
import { userHasCommunityPermission } from "./authz.ts"
import { checkRateLimit, rateLimitResponse } from "./rate-limit.ts"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, apikey, x-client-info",
  "Access-Control-Max-Age": "86400",
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  })
}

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
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders })
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405)

  try {
    const authHeader = req.headers.get("Authorization")
    if (!authHeader?.startsWith("Bearer ")) return json({ error: "Please sign in to manage coupons." }, 401)
    const token = authHeader.slice(7)
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)
    if (authError || !user) return json({ error: "Your session has expired. Please sign in again." }, 401)

    const rl = await checkRateLimit(user.id, "coupon-management")
    if (!rl.allowed) return rateLimitResponse(rl.retryAfter)

    const body = await req.json().catch(() => null)
    const action = String(body?.action ?? "list")
    const isAdmin = (await supabase.from("profiles").select("is_admin").eq("id", user.id).maybeSingle()).data?.is_admin === true

    if (creatorType === "admin" && !isAdmin) {
      return json({ error: "Only platform administrators can manage platform coupons." }, 403)
    }

    async function usableCommunityIds(): Promise<Set<string>> {
      if (isAdmin) {
        const { data, error } = await supabase.from("communities").select("id").is("deleted_at", null)
        if (error) throw error
        return new Set((data ?? []).map((c) => String(c.id)))
      }
      const ids = new Set<string>()
      const { data: owned, error: ownedErr } = await supabase
        .from("communities").select("id").eq("owner_id", user!.id).is("deleted_at", null)
      if (ownedErr) throw ownedErr
      for (const row of owned ?? []) ids.add(String(row.id))

      const nowIso = new Date().toISOString()
      const { data: grants, error: grantErr } = await supabase
        .from("organizer_access_grants")
        .select("community_id, permissions, expires_at")
        .eq("user_id", user!.id)
        .is("revoked_at", null)
        .is("event_id", null)
      if (grantErr) throw grantErr
      for (const grant of grants ?? []) {
        if (!(grant.permissions ?? []).includes("coupons.manage")) continue
        if (grant.expires_at && String(grant.expires_at) < nowIso) continue
        if (await userHasCommunityPermission(supabase, user!.id, grant.community_id, "coupons.manage")) {
          ids.add(String(grant.community_id))
        }
      }
      return ids
    }

    async function authorizeCoupon(couponId: string): Promise<{ ok: boolean; coupon?: any; scopes?: any[]; error?: string }> {
      const { data: coupon, error } = await supabase.from("coupons").select("*").eq("id", couponId).maybeSingle()
      if (error) throw error
      if (!coupon) return { ok: false, error: "Coupon not found." }
      const { data: scopes } = await supabase.from("coupon_scopes").select("*").eq("coupon_id", couponId)
      if (creatorType === "organizer") {
        if (coupon.creator_type !== "organizer") {
          return { ok: false, error: "Platform coupons can only be managed by platform administrators." }
        }
        const communityIds = Array.from(new Set((scopes ?? []).map((s) => s.community_id).filter(Boolean)))
        for (const communityId of communityIds) {
          if (!(await userHasCommunityPermission(supabase, user!.id, String(communityId), "coupons.manage"))) {
            return { ok: false, error: "You do not have permission to manage this coupon." }
          }
        }
      }
      return { ok: true, coupon, scopes: scopes ?? [] }
    }

    if (action === "list") {
      const usable = await usableCommunityIds()
      let query = supabase.from("coupons").select("*").order("created_at", { ascending: false })
      if (creatorType === "organizer") query = query.eq("creator_type", "organizer")
      const { data: coupons, error } = await query
      if (error) throw error

      const couponIds = (coupons ?? []).map((c) => c.id)
      const [{ data: allScopes, error: scopeErr }, { data: redemptions, error: redErr }, { data: sales, error: salesErr }, { data: refunds, error: refundErr }] = await Promise.all([
        couponIds.length
          ? supabase.from("coupon_scopes").select("*").in("coupon_id", couponIds)
          : Promise.resolve({ data: [], error: null }),
        couponIds.length
          ? supabase.from("coupon_redemptions").select("coupon_id, status, user_id").in("coupon_id", couponIds)
          : Promise.resolve({ data: [], error: null }),
        couponIds.length
          ? supabase.from("payment_sales").select("id, payment_id, coupon_id, platform_coupon_cost").in("coupon_id", couponIds)
          : Promise.resolve({ data: [], error: null }),
        couponIds.length
          ? supabase.from("payment_refund_history").select("id, sale_id, payment_id, platform_coupon_cost_reversed, refund_status, created_at").not("platform_coupon_cost_reversed", "eq", 0)
          : Promise.resolve({ data: [], error: null }),
      ])
      if (scopeErr) throw scopeErr
      if (redErr) throw redErr
      if (salesErr) throw salesErr
      if (refundErr) throw refundErr

      const scopesByCoupon = new Map<string, any[]>()
      for (const s of allScopes ?? []) {
        const list = scopesByCoupon.get(s.coupon_id) ?? []
        list.push(s)
        scopesByCoupon.set(s.coupon_id, list)
      }
      const usageByCoupon = new Map<string, { reserved: number; redeemed: number; refunded: number; released: number }>()
      for (const r of redemptions ?? []) {
        const u = usageByCoupon.get(r.coupon_id) ?? { reserved: 0, redeemed: 0, refunded: 0, released: 0 }
        if (r.status in u) (u as any)[r.status] += 1
        usageByCoupon.set(r.coupon_id, u)
      }
      const promoByCoupon = new Map<string, { promo_cost: number; promo_reversed: number }>()
      const couponByPayment = new Map<string, string>()
      const couponBySale = new Map<string, string>()
      for (const sale of sales ?? []) {
        if (sale.payment_id && sale.coupon_id) couponByPayment.set(String(sale.payment_id), String(sale.coupon_id))
        if (sale.id && sale.coupon_id) couponBySale.set(String(sale.id), String(sale.coupon_id))
        const p = promoByCoupon.get(String(sale.coupon_id)) ?? { promo_cost: 0, promo_reversed: 0 }
        p.promo_cost += Number(sale.platform_coupon_cost ?? 0)
        promoByCoupon.set(String(sale.coupon_id), p)
      }
      // Failed refund attempts can share a sale with a successful retry. Count
      // the promo reversal once per effective sale/refund obligation and
      // attribute it by immutable sale_id (not the reused payment row).
      const bestRefundByKey = new Map<string, any>()
      const refundRank = (status: string | null | undefined) =>
        status === "processed" ? 0 : ["pending", "queued", "requested"].includes(String(status ?? "")) ? 1 : 2
      for (const refund of refunds ?? []) {
        const key = refund.sale_id ? `sale:${refund.sale_id}` : `refund:${refund.id ?? refund.created_at ?? ""}`
        const existing = bestRefundByKey.get(key)
        if (!existing || refundRank(refund.refund_status) < refundRank(existing.refund_status)) {
          bestRefundByKey.set(key, refund)
        }
      }
      for (const refund of bestRefundByKey.values()) {
        const couponId = refund.sale_id
          ? couponBySale.get(String(refund.sale_id))
          : refund.payment_id
            ? couponByPayment.get(String(refund.payment_id))
            : null
        if (!couponId) continue
        const p = promoByCoupon.get(couponId) ?? { promo_cost: 0, promo_reversed: 0 }
        p.promo_reversed += Number(refund.platform_coupon_cost_reversed ?? 0)
        promoByCoupon.set(couponId, p)
      }

      const rows = (coupons ?? []).filter((c) => {
        if (isAdmin) return true
        const scopes = scopesByCoupon.get(c.id) ?? []
        const communityIds = scopes.map((s) => s.community_id).filter(Boolean)
        return communityIds.length > 0 && communityIds.every((id) => usable.has(String(id)))
      }).map((c) => ({
        ...c,
        scopes: scopesByCoupon.get(c.id) ?? [],
        usage: usageByCoupon.get(c.id) ?? { reserved: 0, redeemed: 0, refunded: 0, released: 0 },
        promo: promoByCoupon.get(c.id) ?? { promo_cost: 0, promo_reversed: 0 },
      }))
      return json({ ok: true, coupons: rows })
    }

    if (action === "options") {
      const usable = await usableCommunityIds()
      if (usable.size === 0) return json({ ok: true, communities: [], events: [] })
      const ids = Array.from(usable)
      const [{ data: communities, error: cErr }, { data: events, error: eErr }] = await Promise.all([
        supabase.from("communities").select("id, name").in("id", ids).is("deleted_at", null).order("name"),
        supabase.from("events").select("id, title, community_id, status, price, start_date").in("community_id", ids).is("deleted_at", null).order("start_date", { ascending: false }),
      ])
      if (cErr) throw cErr
      if (eErr) throw eErr
      return json({ ok: true, communities: communities ?? [], events: events ?? [] })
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
      if (data?.error) return json({ error: data.error, code: data.code }, data.code === "forbidden" || data.code === "forbidden_scope" ? 403 : 400)
      return json(data)
    }

    if (action === "set_status") {
      const couponId = String(body?.coupon_id ?? "")
      const status = String(body?.status ?? "")
      if (!couponId) return json({ error: "Coupon is required." }, 400)
      if (!["active", "paused", "archived"].includes(status)) return json({ error: "Invalid coupon status." }, 400)
      const auth = await authorizeCoupon(couponId)
      if (!auth.ok) return json({ error: auth.error }, 403)
      if (auth.coupon.status === "archived" && status !== "archived") {
        return json({ error: "Archived coupons cannot be reopened. Create a new coupon instead." }, 400)
      }
      const { error } = await supabase.from("coupons")
        .update({ status, updated_at: new Date().toISOString() })
        .eq("id", couponId)
      if (error) throw error
      await supabase.from("audit_log").insert({
        actor_id: user.id,
        action: status === "archived" ? "coupon_archived" : status === "paused" ? "coupon_paused" : "coupon_resumed",
        target_type: "coupon",
        target_id: couponId,
        details: { code: auth.coupon.code, previous_status: auth.coupon.status, status },
      })
      return json({ ok: true, status })
    }

    if (action === "detail") {
      const couponId = String(body?.coupon_id ?? "")
      if (!couponId) return json({ error: "Coupon is required." }, 400)
      const auth = await authorizeCoupon(couponId)
      if (!auth.ok) return json({ error: auth.error }, 403)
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
        coupon: auth.coupon,
        scopes: auth.scopes,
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
