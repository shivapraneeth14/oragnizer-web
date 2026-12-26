// Regression checks for CHIGZO-M-03 event price/date validation.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/event_input_validation.test.ts

import { assert } from "jsr:@std/assert"

const mig = await Deno.readTextFile(
  new URL("../migrations/202612220012_event_input_validation.sql", import.meta.url),
)
const hook = await Deno.readTextFile(
  new URL("../../apps/organizer-web/src/hooks/use-events.ts", import.meta.url),
)

Deno.test("events table enforces non-negative price and end after start", () => {
  assert(mig.includes("chk_events_price_non_negative"))
  assert(mig.includes("CHECK (price >= 0) NOT VALID"))
  assert(mig.includes("chk_events_end_after_start"))
  assert(mig.includes("CHECK (end_date > start_date) NOT VALID"))
})

Deno.test("friendly event validation trigger rejects invalid price/dates", () => {
  assert(mig.includes("CREATE OR REPLACE FUNCTION public.validate_event_price_and_dates()"))
  assert(mig.includes("IF NEW.price IS NULL OR NEW.price < 0 THEN"))
  assert(mig.includes("Event price cannot be negative"))
  assert(mig.includes("NEW.end_date <= NEW.start_date"))
  assert(mig.includes("Event end date must be after start date"))
  assert(mig.includes("CREATE TRIGGER trg_events_validate_price_dates"))
  assert(mig.includes("BEFORE INSERT OR UPDATE ON public.events"))
})

Deno.test("organizer-web validates finite non-negative price on create and update", () => {
  const matches = hook.match(/const parsedPrice = parseFloat\(data\.price \|\| "0"\)/g) ?? []
  assert(matches.length === 2, `expected create+update price validation, got ${matches.length}`)
  assert(hook.includes("if (!Number.isFinite(parsedPrice) || parsedPrice < 0) return \"Price cannot be negative\""))
  assert(!hook.includes("price: Math.round(parseFloat(data.price || \"0\") * 100)"))
})
