// Tripwires for the free-ticket cancellation fix.
//   deno test --allow-read --allow-env supabase/tests/cancel_overload_guard.test.ts
//
// The bug: cancel_registration_and_decrement existed twice ((uuid, text) and
// (uuid, timestamptz)), so PostgREST could not choose a candidate when an edge
// function sent an untyped ISO date. The cancel handler ignored the error and
// reported success anyway, leaving the ticket confirmed and the seat taken.

import { assert } from "jsr:@std/assert"

const read = (p: string) => Deno.readTextFile(new URL(p, import.meta.url))

Deno.test("the duplicate text overload is dropped by an additive migration", async () => {
  const sql = await read("../migrations/202612150001_drop_cancel_text_overload.sql")
  assert(
    /drop function if exists public\.cancel_registration_and_decrement\(uuid, text\)/i.test(sql),
    "migration must drop the (uuid, text) overload",
  )
  assert(
    !/create or replace function public\.cancel_registration_and_decrement/i.test(sql),
    "migration must not redefine either overload",
  )
  assert(/notify pgrst, 'reload schema'/i.test(sql), "PostgREST schema cache must be reloaded")
})

Deno.test("cancel-registration never reports success for a failed free-ticket cancel", async () => {
  const src = await read("../functions/cancel-registration/index.ts")
  const start = src.indexOf("No captured payment")
  const end = src.indexOf("ONE transaction: cancel the ticket")
  assert(start >= 0 && end > start, "free-ticket branch present")

  const freeBranch = src.slice(start, end)
  assert(freeBranch.includes("error: cancelErr"), "free branch must read the RPC error")
  assert(freeBranch.includes("if (cancelErr)"), "free branch must return on error")
  assert(freeBranch.includes("status: 500"), "a failed cancel must be a 500, not success")
  assert(
    freeBranch.includes("decremented !== true"),
    "a false result (already cancelled / attended) must not be reported as success",
  )
})

Deno.test("the refund queue only completes a task after the cancel call succeeds", async () => {
  const src = await read("../functions/process-cancellation-queue/index.ts")
  assert(src.includes("async function cancelTicket"), "shared helper present")
  assert(src.includes("if (error) throw error"), "helper must throw on an RPC error")

  const rpcCalls = src.match(/supabase\.rpc\("cancel_registration_and_decrement"/g) ?? []
  assert(rpcCalls.length === 1, `exactly one RPC call (inside the helper), found ${rpcCalls.length}`)

  const helperCalls = src.match(/await cancelTicket\(task, "/g) ?? []
  assert(helperCalls.length === 4, `expected 4 helper call sites, found ${helperCalls.length}`)
})
