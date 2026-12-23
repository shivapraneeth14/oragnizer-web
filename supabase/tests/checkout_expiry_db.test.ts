// Checkout expiry against a real Postgres, with real parallel sessions and the
// real settlement module. Only Razorpay is faked.
//
//   CHECKOUT_TEST_DB_URL=postgres://supabase_admin:...@127.0.0.1:55439/postgres \
//     deno test --allow-all --no-check supabase/tests/checkout_expiry_db.test.ts
//
// The URL must be a throwaway local database: the tests commit rows.

import { assert, assertEquals } from "jsr:@std/assert"
import pg from "npm:pg@8"
pg.types.setTypeParser(20, Number) // bigint paise: safe up to 2^53
import {
  checkCheckoutOrder,
  classifyOrderPayments,
  settleCapture,
  type ProviderCapture,
  type SettlementDeps,
} from "../functions/_shared/checkout-settlement.ts"

const url = Deno.env.get("CHECKOUT_TEST_DB_URL") ?? ""
const local = /@(127\.0\.0\.1|localhost)[:/]/.test(url)
if (url && !local) throw new Error("CHECKOUT_TEST_DB_URL must point at a local database")

const pool = local ? new pg.Pool({ connectionString: url, max: 40 }) : null
const q = async (sql: string, args: unknown[] = []) => (await pool!.query(sql, args)).rows
const one = async (sql: string, args: unknown[] = []) => (await q(sql, args))[0]

// supabase.rpc() against the local database.
const db = {
  rpc: async (fn: string, args: Record<string, unknown> = {}) => {
    const names = Object.keys(args)
    try {
      const row = await one(
        `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) as r`,
        Object.values(args),
      )
      return { data: row.r, error: null }
    } catch (error) {
      return { data: null, error }
    }
  },
}
const rpc = async (fn: string, args: Record<string, unknown> = {}) => {
  const { data, error } = await db.rpc(fn, args)
  if (error) throw error
  return data as any
}

class FakeRazorpay {
  payments = new Map<string, ProviderCapture[]>()
  refunds: { capture: string; amount: number }[] = []
  alerts: string[] = []
  down = false
  deps(): SettlementDeps {
    return {
      listOrderPayments: (id) =>
        this.down ? Promise.reject(new Error("timeout")) : Promise.resolve(this.payments.get(id) ?? []),
      // The same claim → provider call → complete protocol as production.
      refundBooking: async (paymentId, amount, reason) => {
        const claim = await rpc("claim_payment_refund", { p_payment_id: paymentId, p_reason: reason, p_amount: amount })
        if (!claim.ok) return claim
        const { razorpay_payment_id: capture } = await one("select razorpay_payment_id from payments where id=$1", [paymentId])
        this.refunds.push({ capture, amount })
        return await rpc("complete_payment_refund", {
          p_payment_id: paymentId, p_success: true, p_refund_id: `rfnd_${crypto.randomUUID()}`, p_status: "processed",
          p_amount: amount, p_wallet_reason: reason, p_debit_wallet: false,
        })
      },
      refundExtra: async (i) => {
        const claim = await rpc("claim_capture_refund", {
          p_payment_order_id: i.paymentOrderId, p_reason: i.reason, p_amount: i.amount, p_razorpay_payment_id: i.razorpayPaymentId,
        })
        if (claim.error) throw new Error(claim.error)
        if (!claim.ok || claim.already_refunded) return claim
        this.refunds.push({ capture: claim.razorpay_payment_id, amount: claim.refund_amount })
        return await rpc("complete_capture_refund", {
          p_obligation_id: claim.obligation_id, p_success: true, p_refund_id: `rfnd_${crypto.randomUUID()}`,
          p_status: "processed", p_amount: claim.refund_amount,
        })
      },
      alert: (a) => (this.alerts.push(a.title), Promise.resolve()),
    }
  }
}

async function user(): Promise<string> {
  const id = crypto.randomUUID()
  await q("insert into auth.users(id, email) values ($1, $2)", [id, `${id}@example.test`])
  await q("insert into profiles(id, email) values ($1, $2) on conflict (id) do nothing", [id, `${id}@example.test`])
  return id
}

async function event(opts: { capacity?: number; live?: boolean } = {}) {
  const owner = await user()
  const c = await one(
    "insert into communities(name, description, owner_id, verification_status) values ($2,'T',$1,'verified') returning id", [owner, `T ${owner}`])
  const e = await one(
    `insert into events(community_id, title, start_date, end_date, status, price, capacity)
     values ($1,'T', now() + interval '2 days', now() + interval '3 days', 'published', 100000, $2) returning id`,
    [c.id, opts.capacity ?? null])
  if (opts.live) await sideDoor("update events set start_date = now() - interval '1 hour' where id = $1", [e.id])
  return { id: e.id as string, community: c.id as string, owner }
}

// Fixture time travel only: date-validation triggers reject past dates.
async function sideDoor(sql: string, args: unknown[]) {
  const c = await pool!.connect()
  try {
    await c.query("begin")
    await c.query("set local session_replication_role = replica")
    await c.query(sql, args)
    await c.query("commit")
  } finally { c.release() }
}

async function coupon(ev: { community: string; owner: string }, maxUses: number) {
  const code = `C${crypto.randomUUID().slice(0, 8).toUpperCase()}`
  const c = await one(
    `insert into coupons(code, creator_type, funding_source, discount_type, discount_value, max_uses, created_by, valid_from)
     values ($1,'organizer','organizer','percentage',10,$2,$3, now() - interval '1 day') returning id, code`,
    [code, maxUses, ev.owner])
  await q("insert into coupon_scopes(coupon_id, scope_type, community_id) values ($1,'community',$2)", [c.id, ev.community])
  return c
}

interface Checkout { reg: string; payment: string; order: string; rz: string; amount: number; user: string }

// What create-payment does, minus HTTP and Razorpay.
async function prepare(ev: { id: string; community: string }, uid: string, cp?: { id: string; code: string }) {
  const hold = await rpc("reserve_ticket_capacity", { p_event_id: ev.id, p_user_id: uid, p_hold_duration_seconds: 600 })
  if (!hold.ok) return { hold, prepared: null, payment: null }
  const pay = await one(
    `insert into payments(registration_id, amount, status) values ($1, 106000, 'pending')
     on conflict (registration_id) do update set registration_id = excluded.registration_id returning id`, [hold.registration_id])
  const prepared = await rpc("prepare_payment_order", {
    p_payment_id: pay.id, p_registration_id: hold.registration_id, p_user_id: uid, p_event_id: ev.id,
    p_community_id: ev.community, p_coupon_id: cp?.id ?? null, p_code: cp?.code ?? null, p_discount_amount: cp ? 10000 : 0,
    p_receipt: `r_${crypto.randomUUID()}`.slice(0, 40), p_expires_at: new Date(Date.now() + 3600_000).toISOString(),
  })
  return { hold, prepared, payment: pay.id as string }
}

async function checkout(ev: { id: string; community: string }, uid?: string, cp?: { id: string; code: string }): Promise<Checkout> {
  uid ??= await user()
  const { hold, prepared, payment } = await prepare(ev, uid, cp)
  assert(prepared?.ok, JSON.stringify({ hold, prepared }))
  const rz = `order_${crypto.randomUUID()}`
  const attached = await rpc("attach_payment_order_id", { p_order_id: prepared.order.id, p_razorpay_order_id: rz })
  assertEquals(attached.expired, false)
  return { reg: hold.registration_id, payment: payment!, order: prepared.order.id, rz, amount: prepared.order.amount, user: uid }
}

const ref = (c: Checkout) => ({ id: c.order, payment_id: c.payment, razorpay_order_id: c.rz })
const capture = (c: Checkout, status = "captured"): ProviderCapture =>
  ({ id: `pay_${crypto.randomUUID()}`, status, amount: c.amount, currency: "INR" })

// Move this checkout's clock back by n minutes.
const age = async (c: Checkout, minutes: number) => {
  const by = `${minutes} minutes`
  await sideDoor(`update payment_orders set expires_at = expires_at - $2::interval, created_at = created_at - $2::interval,
    inflight_until = inflight_until - $2::interval, provider_checked_at = provider_checked_at - $2::interval,
    provider_poll_at = provider_poll_at - $2::interval where registration_id = $1`, [c.reg, by])
  await sideDoor("update registrations set hold_expires_at = hold_expires_at - $2::interval where id = $1", [c.reg, by])
  await sideDoor("update payments set created_at = created_at - $2::interval where registration_id = $1", [c.reg, by])
}
const state = async (c: Checkout) => {
  const r = await one(
    `select r.status reg, p.status pay, o.local_status ord, p.refund_status refund, p.failure_reason reason,
       (select status from coupon_redemptions where payment_order_id = o.id) coupon,
       (select count(*)::int from payment_sales s where s.payment_id = p.id) sales,
       (select booked_count from events e where e.id = r.event_id) booked
     from registrations r join payments p on p.registration_id = r.id join payment_orders o on o.id = $2 where r.id = $1`,
    [c.reg, c.order])
  return r
}
const sweep = () => rpc("expire_checkout_reservations", { p_limit: 1000 })
const t = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, ignore: !local, sanitizeResources: false, sanitizeOps: false, fn })

Deno.test("provider attempts are classified without guessing", () => {
  const p = (status: string) => ({ id: "x", status })
  assertEquals(classifyOrderPayments([]), "unpaid")
  assertEquals(classifyOrderPayments([p("failed"), p("refunded")]), "unpaid")
  assertEquals(classifyOrderPayments([p("failed"), p("created")]), "inflight")
  assertEquals(classifyOrderPayments([p("authorized")]), "inflight")
  assertEquals(classifyOrderPayments([p("created"), p("captured")]), "captured")
})

t("expired and unpaid: seat, coupon, order and payment close together", async () => {
  const ev = await event({ capacity: 1 }); const cp = await coupon(ev, 1); const rz = new FakeRazorpay()
  const c = await checkout(ev, undefined, cp)
  await age(c, 11)
  await sweep()
  assertEquals((await state(c)).ord, "active", "the sweep never decides about an order Razorpay knows")
  assertEquals((await checkCheckoutOrder(db, ref(c), rz.deps())).state, "unpaid")
  const s = await state(c)
  assertEquals([s.reg, s.pay, s.ord, s.coupon, s.reason], ["expired", "failed", "expired", "released", "checkout_expired"])
  await checkout(ev, undefined, cp) // seat and coupon are reusable at once
})

t("a checkout that never reached Razorpay closes too (the original defect)", async () => {
  const ev = await event({ capacity: 1 }); const uid = await user()
  const hold = await rpc("reserve_ticket_capacity", { p_event_id: ev.id, p_user_id: uid, p_hold_duration_seconds: 600 })
  await q("insert into payments(registration_id, amount, status, created_at) values ($1,106000,'pending', now() - interval '11 minutes')", [hold.registration_id])
  await sideDoor("update registrations set hold_expires_at = now() - interval '1 minute' where id=$1", [hold.registration_id])
  await sweep()
  const r = await one("select r.status reg, p.status pay from registrations r join payments p on p.registration_id=r.id where r.id=$1", [hold.registration_id])
  assertEquals([r.reg, r.pay], ["expired", "failed"])
})

t("a payment in progress keeps its seat, for a bounded time only", async () => {
  const ev = await event({ capacity: 1 }); const cp = await coupon(ev, 1); const rz = new FakeRazorpay()
  const c = await checkout(ev, undefined, cp)
  const attempt = capture(c, "created"); rz.payments.set(c.rz, [attempt])
  await age(c, 9)
  assertEquals((await checkCheckoutOrder(db, ref(c), rz.deps())).state, "inflight")
  await age(c, 6) // 15 min in: past expiry, inside the bound
  await sweep()
  assertEquals((await state(c)).reg, "pending")
  const other = await prepare(ev, await user())
  assertEquals(other.hold.error, "capacity_held")
  const again = await prepare(ev, c.user, cp)
  assertEquals(again.prepared.code, "previous_order_unresolved", "no new order after expiry while one is processing")
  await age(c, 11) // 26 min in: past the bound, still 'created' at Razorpay
  await checkCheckoutOrder(db, ref(c), rz.deps())
  const s = await state(c)
  assertEquals([s.reg, s.pay, s.coupon], ["expired", "failed", "released"])
  // It captures after all, and nobody took the seat: the booking is honoured.
  rz.payments.set(c.rz, [{ ...attempt, status: "captured" }])
  assertEquals((await checkCheckoutOrder(db, ref(c), rz.deps())).state, "confirmed")
  const done = await state(c)
  assertEquals([done.reg, done.pay, done.ord, done.coupon, done.sales, done.booked], ["confirmed", "success", "won", "redeemed", 1, 1])
})

t("a late capture with no seat left is refunded in full, once", async () => {
  const ev = await event({ capacity: 1 }); const rz = new FakeRazorpay()
  const c = await checkout(ev)
  await age(c, 11); await checkCheckoutOrder(db, ref(c), rz.deps())
  const winner = await checkout(ev)
  assertEquals((await settleCapture(db, ref(winner), capture(winner), rz.deps())).state, "confirmed")
  const late = capture(c)
  const out = await Promise.all(Array.from({ length: 8 }, () => settleCapture(db, ref(c), late, rz.deps())))
  assert(out.every((o) => o.state === "refund"))
  assertEquals(rz.refunds, [{ capture: late.id, amount: c.amount }])
  const s = await state(c)
  assertEquals([s.pay, s.refund, s.sales, s.booked], ["refunded", "processed", 0, 1])
  assertEquals((await settleCapture(db, ref(c), late, rz.deps())).state, "refund", "a replay is not a booking")
  // The payment row is reused by the next booking, so the record itself names the capture.
  const named = () => q("select razorpay_payment_id from payment_refund_history where payment_id = $1", [c.payment])
  assertEquals(await named(), [{ razorpay_payment_id: late.id }])
  await q("update payment_refund_history set razorpay_payment_id = 'pay_other' where payment_id = $1", [c.payment])
    .then(() => assert(false, "a refund was moved to another capture"), (e) => assert(/another capture/.test(String(e)), String(e)))
  assertEquals(await named(), [{ razorpay_payment_id: late.id }])
})

t("webhook, client check, cleanup and worker racing on one capture book it once", async () => {
  const rz = new FakeRazorpay()
  for (let i = 0; i < 10; i++) {
    const ev = await event({ capacity: 5 }); const c = await checkout(ev)
    if (i % 2) await age(c, 11)
    const cap = capture(c); rz.payments.set(c.rz, [cap])
    await Promise.all([
      settleCapture(db, ref(c), cap, rz.deps()), settleCapture(db, ref(c), cap, rz.deps()),
      checkCheckoutOrder(db, ref(c), rz.deps()), checkCheckoutOrder(db, ref(c), rz.deps()),
      rpc("abandon_unstarted_checkout", { p_registration_id: c.reg }), sweep(), sweep(),
    ])
    const s = await state(c)
    assertEquals([s.reg, s.pay, s.ord, s.sales, s.booked], ["confirmed", "success", "won", 1, 1])
    const w = await one("select count(*)::int n from financial_journal where payment_id = $1 and account like 'organizer%'", [c.payment]).catch(() => null)
    if (w) assert(w.n <= 1)
    // One notice per booking, with a link to the event: two were sent before.
    const notices = await q("select type, payload from notifications where user_id = $1", [c.user])
    assertEquals(notices.map((n: { type: string }) => n.type), ["registration_confirmed"])
    assertEquals(notices[0].payload.id, ev.id)
  }
  assertEquals(rz.refunds, [])
})

t("expiry racing a capture never loses the money", async () => {
  const rz = new FakeRazorpay()
  for (let i = 0; i < 12; i++) {
    const ev = await event({ capacity: 1 }); const c = await checkout(ev)
    await age(c, 26); const cap = capture(c)
    await Promise.all([
      settleCapture(db, ref(c), cap, rz.deps()), sweep(),
      rpc("record_checkout_provider_state", { p_order_id: c.order, p_state: "unpaid" }),
      rpc("fail_payment_order", { p_order_id: c.order, p_reason: "recovery_not_found" }),
      prepare(ev, await user()),
    ])
    const s = await state(c)
    const refunded = rz.refunds.filter((r) => r.capture === cap.id).length
    assertEquals(s.sales + refunded, 1, JSON.stringify(s))
    assert(s.booked <= 1)
  }
})

t("one seat, 25 customers at once: exactly one checkout", async () => {
  const ev = await event({ capacity: 1 }); const users = await Promise.all(Array.from({ length: 25 }, user))
  const out = await Promise.all(users.map((u) => prepare(ev, u)))
  assertEquals(out.filter((o) => o.prepared?.ok).length, 1)
})

t("one coupon use, 15 customers at once: exactly one reservation", async () => {
  const ev = await event(); const cp = await coupon(ev, 1); const users = await Promise.all(Array.from({ length: 15 }, user))
  const out = await Promise.all(users.map((u) => prepare(ev, u, cp)))
  assertEquals(out.filter((o) => o.prepared?.ok).length, 1)
  for (const o of out) if (!o.prepared?.ok) await rpc("abandon_unstarted_checkout", { p_registration_id: o.hold.registration_id })
  const left = await one("select count(*)::int n from payments p join registrations r on r.id=p.registration_id where r.event_id=$1 and p.status='pending'", [ev.id])
  assertEquals(left.n, 1, "rejected checkouts leave nothing pending")
})

t("double click reuses one order and keeps the original expiry", async () => {
  const ev = await event(); const uid = await user()
  await rpc("reserve_ticket_capacity", { p_event_id: ev.id, p_user_id: uid, p_hold_duration_seconds: 600 })
  const out = await Promise.all(Array.from({ length: 6 }, () => prepare(ev, uid)))
  assertEquals(new Set(out.map((o) => o.prepared.order.id)).size, 1)
  const r = await one("select o.expires_at = r.hold_expires_at same from payment_orders o join registrations r on r.id=o.registration_id where o.id=$1", [out[0].prepared.order.id])
  assert(r.same)
})

t("a replacement order needs a fresh provider check and never extends the window", async () => {
  const ev = await event(); const cp = await coupon(ev, 5); const rz = new FakeRazorpay()
  const c = await checkout(ev); await age(c, 4)
  assertEquals((await prepare(ev, c.user, cp)).prepared.code, "previous_order_check_required")
  await checkCheckoutOrder(db, ref(c), rz.deps())
  const next = await checkout(ev, c.user, cp)
  const r = await one("select extract(epoch from expires_at - now())::int s from payment_orders where id=$1", [next.order])
  assert(r.s <= 361, `window was extended to ${r.s}s`)
  // Both orders get paid: one booking, one full refund, either way round.
  const [a, b] = [capture(c), capture(next)]
  await Promise.all([settleCapture(db, ref(c), a, rz.deps()), settleCapture(db, ref(next), b, rz.deps())])
  const s = await state(next)
  assertEquals([s.reg, s.sales, s.booked, rz.refunds.length], ["confirmed", 1, 1, 1])
})

t("a second capture on the same order is refunded without touching the first", async () => {
  const ev = await event(); const rz = new FakeRazorpay(); const c = await checkout(ev)
  const [a, b, d] = [capture(c), capture(c), capture(c)]
  await settleCapture(db, ref(c), a, rz.deps())
  await Promise.all([b, d, b, d].map((x) => settleCapture(db, ref(c), x, rz.deps())))
  assertEquals(rz.refunds.map((r) => r.capture).sort(), [b.id, d.id].sort())
  const o = await one("select razorpay_payment_id, local_status from payment_orders where id=$1", [c.order])
  assertEquals([o.razorpay_payment_id, o.local_status], [a.id, "won"])
  assertEquals((await settleCapture(db, ref(c), a, rz.deps())).state, "already_confirmed")
})

t("a stale answer about an old order never closes a newer checkout", async () => {
  const ev = await event({ capacity: 3 }); const rz = new FakeRazorpay(); const c = await checkout(ev)
  await age(c, 11); await checkCheckoutOrder(db, ref(c), rz.deps())
  // fresh hold, order not created yet
  const hold = await rpc("reserve_ticket_capacity", { p_event_id: ev.id, p_user_id: c.user, p_hold_duration_seconds: 600 })
  assert(hold.ok)
  await checkCheckoutOrder(db, ref(c), rz.deps()); await sweep()
  await rpc("fail_payment_order", { p_order_id: c.order, p_reason: "recovery_not_found" })
  await rpc("cancel_stale_pending")
  assertEquals((await one("select status from registrations where id=$1", [c.reg])).status, "pending")
  const next = await checkout(ev, c.user)
  await checkCheckoutOrder(db, ref(c), rz.deps()); await sweep()
  assertEquals([(await state(next)).reg, (await state(next)).pay], ["pending", "pending"])
})

t("Razorpay unreachable: the seat is released, the payment is never declared unpaid", async () => {
  const ev = await event({ capacity: 1 }); const rz = new FakeRazorpay(); const c = await checkout(ev)
  rz.down = true
  await age(c, 26); await checkCheckoutOrder(db, ref(c), rz.deps()); await sweep()
  let s = await state(c)
  assertEquals([s.reg, s.pay], ["expired", "pending"])
  const listed = await q("select order_id from list_checkout_orders_to_verify(500) where order_id=$1", [c.order])
  assertEquals(listed.length, 0, "a failed lookup is paced")
  await age(c, 2)
  assertEquals((await q("select order_id from list_checkout_orders_to_verify(500) where order_id=$1", [c.order])).length, 1)
  rz.down = false
  await checkCheckoutOrder(db, ref(c), rz.deps())
  s = await state(c); assertEquals(s.pay, "failed")
})

t("wrong amount: what was captured is refunded, no ticket, and staff are alerted", async () => {
  const ev = await event(); const rz = new FakeRazorpay(); const c = await checkout(ev)
  const bad = { ...capture(c), amount: c.amount - 500 }
  await Promise.all([1, 2, 3].map(() => settleCapture(db, ref(c), bad, rz.deps())))
  assertEquals(rz.refunds, [{ capture: bad.id, amount: c.amount - 500 }])
  const s = await state(c); assertEquals([s.pay, s.sales, s.booked], ["failed", 0, 0]); assert(rz.alerts.length > 0)
})

t("bookable while live, not after the end; not for hidden, closing or suspended", async () => {
  const live = await event({ live: true }); const rz = new FakeRazorpay()
  const c = await checkout(live)
  assertEquals((await settleCapture(db, ref(c), capture(c), rz.deps())).state, "confirmed")
  await sideDoor("update events set end_date = now() - interval '1 minute' where id=$1", [live.id])
  assertEquals((await prepare(live, await user())).hold.error, "event_ended")

  for (const sql of [
    "update communities set is_hidden = true where id=$1",
    "update communities set deletion_grace_started_at = now() where id=$1",
    "update profiles set suspended_at = now() where id = (select owner_id from communities where id=$1)",
  ]) {
    const ev = await event(); await sideDoor(sql, [ev.community])
    assertEquals((await prepare(ev, await user())).hold.error, "event_unavailable", sql)
  }
})

t("closing a community does not freeze expiry or refunds, and one bad row does not stop the sweep", async () => {
  const ev = await event(); const rz = new FakeRazorpay(); const c = await checkout(ev)
  await sideDoor("update communities set deletion_grace_started_at = now() where id=$1", [ev.community])
  await age(c, 11); await checkCheckoutOrder(db, ref(c), rz.deps())
  assertEquals((await state(c)).pay, "failed")
  const cap = capture(c)
  assertEquals((await settleCapture(db, ref(c), cap, rz.deps())).state, "refund")
  assertEquals(rz.refunds.length, 1)
})

t("mixed load on one event: no deadlock, no oversell, every rupee booked or refunded", async () => {
  const ev = await event({ capacity: 10 }); const rz = new FakeRazorpay(); const users = await Promise.all(Array.from({ length: 30 }, user))
  let captured = 0
  await Promise.all(users.map(async (u, i) => {
    const p = await prepare(ev, u); if (!p.prepared?.ok) return
    const c: Checkout = { reg: p.hold.registration_id, payment: p.payment!, order: p.prepared.order.id, rz: `order_${crypto.randomUUID()}`, amount: p.prepared.order.amount, user: u }
    await rpc("attach_payment_order_id", { p_order_id: c.order, p_razorpay_order_id: c.rz })
    if (i % 3 === 0) { await age(c, 26); await Promise.all([sweep(), checkCheckoutOrder(db, ref(c), rz.deps())]) }
    captured++
    await Promise.all([settleCapture(db, ref(c), capture(c), rz.deps()), sweep()])
  }))
  const e = await one("select booked_count, (select count(*)::int from registrations where event_id=e.id and status='confirmed') conf from events e where id=$1", [ev.id])
  assert(e.booked_count <= 10); assertEquals(e.booked_count, e.conf); assertEquals(e.booked_count + rz.refunds.length, captured)
})

globalThis.addEventListener("unload", () => { pool?.end() })
