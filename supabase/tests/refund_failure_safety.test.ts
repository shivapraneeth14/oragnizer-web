// Regression checks for CHIGZO-C-02: the refund provider-error path must not
// mask the provider error with a `.catch` TypeError, must release the claim,
// and the DB must not debit organizer books before a refund is processed.
//
// Run:
//   deno test --allow-read --allow-env --no-lock --node-modules-dir=none \
//     supabase/tests/refund_failure_safety.test.ts

import { assert, assertEquals, assertRejects } from "jsr:@std/assert"

Deno.env.set("APP_ENV", "test")
Deno.env.set("RAZORPAY_KEY_ID", "rzp_test_id")
Deno.env.set("RAZORPAY_KEY_SECRET", "rzp_test_secret")

// PostgREST builders are thenables with .then but no .catch. Reproduce that
// shape so this test cannot pass with a native Promise mock.
function postgrestThenable<T>(value: T) {
  return {
    then(
      onFulfilled?: ((v: T) => unknown) | null,
      onRejected?: ((e: unknown) => unknown) | null,
    ) {
      return Promise.resolve(value).then(onFulfilled, onRejected)
    },
  }
}

function makeProvider(opts: { postStatus?: number; postFails?: boolean } = {}) {
  const state = { posts: 0, gets: 0 }
  globalThis.fetch = (async (url: URL | RequestInfo | string, init?: RequestInit) => {
    const u = String(url)
    const method = (init?.method ?? "GET").toUpperCase()

    if (method === "GET" && u.endsWith("/refunds")) {
      state.gets++
      return new Response(JSON.stringify({ items: [] }), { status: 200 })
    }
    if (method === "POST" && u.endsWith("/refund")) {
      state.posts++
      if (opts.postFails) return new Response(JSON.stringify({ error: { description: "provider refund failed" } }), { status: 400 })
      if (opts.postStatus && opts.postStatus >= 500) {
        return new Response(JSON.stringify({ error: { description: "server error" } }), {
          status: opts.postStatus,
        })
      }
      const body = JSON.parse(String(init?.body))
      return new Response(
        JSON.stringify({ id: "ref_new", status: "processed", amount: body.amount }),
        { status: 200 },
      )
    }
    throw new Error(`unexpected fetch: ${method} ${u}`)
  }) as typeof fetch
  return state
}

function makeDb(opts: { releaseReturnsRpcError?: boolean } = {}) {
  const row = {
    id: "pay_failure_1",
    razorpay_payment_id: "payid_failure_1",
    status: "success",
    amount: 1000,
    refund_claim_state: "none",
    refund_status: null as string | null,
    refund_attempt_count: 0,
    walletDebits: 0,
  }
  const calls: Array<{ name: string; args: any; result: any }> = []
  const rpc = (name: string, args: any) => {
    let result: any
    if (name === "claim_payment_refund") {
      row.refund_claim_state = "claimed"
      row.refund_attempt_count += 1
      result = {
        data: { ok: true, attempt: row.refund_attempt_count, stale_reclaimed: false },
        error: null,
      }
    } else if (name === "complete_payment_refund") {
      if (!args.p_success && opts.releaseReturnsRpcError) {
        result = { data: null, error: { message: "release rpc failed" } }
      } else if (!args.p_success) {
        row.refund_claim_state = "failed"
        row.refund_status = "failed"
        result = { data: { ok: true, issued: false, owed: true }, error: null }
      } else {
        row.refund_claim_state = "issued"
        row.refund_status = args.p_status ?? "pending"
        result = { data: { ok: true, issued: true }, error: null }
      }
    } else {
      throw new Error(`unexpected rpc ${name}`)
    }
    calls.push({ name, args, result })
    return postgrestThenable(result)
  }

  return { row, calls, supabase: { rpc } }
}

const importRefunds = () => import("../functions/_shared/refunds.ts")

Deno.test("provider failure releases claim via PostgREST-like thenable and preserves original error", async () => {
  makeProvider({ postFails: true })
  const db = makeDb()
  const { attemptRefund } = await importRefunds()

  // Prove the mock has the PostgREST thenable shape (no catch method).
  const probe = postgrestThenable({ data: null, error: null })
  assertEquals("catch" in probe, false)

  const err = await assertRejects(
    () =>
      attemptRefund(
        db.supabase as any,
        { id: db.row.id, razorpay_payment_id: db.row.razorpay_payment_id },
        1000,
        "event_cancellation",
      ),
    Error,
    "provider refund failed",
  )
  assert(!String(err.message).includes(".catch"), "must not surface the .catch TypeError")
  assertEquals(db.row.refund_claim_state, "failed")
  assertEquals(db.row.refund_status, "failed")
  assertEquals(db.row.walletDebits, 0)
  const releases = db.calls.filter((c) => c.name === "complete_payment_refund" && c.args.p_success === false)
  assertEquals(releases.length, 1, "provider failure must attempt exactly one claim release")
  assertEquals(releases[0].result.error, null)
})

Deno.test("release RPC failure is logged without masking the original provider error", async () => {
  makeProvider({ postFails: true })
  const db = makeDb({ releaseReturnsRpcError: true })
  const { attemptRefund } = await importRefunds()
  const row = { ...db.row, refund_claim_state: "claimed", refund_attempt_count: 1 }

  await assertRejects(
    () =>
      attemptRefund(
        { rpc: db.supabase.rpc } as any,
        { id: row.id, razorpay_payment_id: row.razorpay_payment_id },
        1000,
        "event_cancellation",
      ),
    Error,
    "provider refund failed",
  )
  const releases = db.calls.filter((c) => c.name === "complete_payment_refund" && c.args.p_success === false)
  assertEquals(releases.length, 1, "release is attempted once")
  assertEquals(releases[0].result.error?.message, "release rpc failed")
})

Deno.test("uncertain provider outcome keeps the claim held (no release)", async () => {
  makeProvider({ postStatus: 500 })
  const db = makeDb()
  const { attemptRefund } = await importRefunds()

  await assertRejects(
    () =>
      attemptRefund(
        db.supabase as any,
        { id: db.row.id, razorpay_payment_id: db.row.razorpay_payment_id },
        1000,
        "event_cancellation",
      ),
    Error,
  )
  assertEquals(db.row.refund_claim_state, "claimed", "uncertain outcomes preserve the claim")
  const releases = db.calls.filter((c) => c.name === "complete_payment_refund" && c.args.p_success === false)
  assertEquals(releases.length, 0, "must not release a claim after an uncertain provider POST")
})

Deno.test("static guards: no RPC .catch and DB defers clawback until processed", async () => {
  const src = await Deno.readTextFile(new URL("../functions/_shared/refunds.ts", import.meta.url))
  assert(!/supabase\.rpc\([\s\S]{0,300}?\)\s*\.catch\s*\(/.test(src), "RPC thenable must not use .catch()")
  assert(src.includes("const { data, error } = await supabase.rpc(\"complete_payment_refund\""))
  assert(src.includes("if (error)"))

  const sql = await Deno.readTextFile(
    new URL("../migrations/202612220008_refund_failure_safety.sql", import.meta.url),
  )
  assert(sql.includes("AND h.refund_status = 'processed'"), "retry must require processed refund history")
  assert(sql.includes("AND h.id <> v_cb.refund_id"), "duplicate guard must exclude the own refund row")
  assert(sql.includes("FOR UPDATE OF cb SKIP LOCKED"))
  assert(sql.includes("CLAWBACK_WITHOUT_PROCESSED_REFUND"))
  // Exists in both reconciliation functions.
  const occurrences = sql.split("CLAWBACK_WITHOUT_PROCESSED_REFUND").length - 1
  assert(occurrences >= 3, `expected type in both functions + header, got ${occurrences}`)
})
