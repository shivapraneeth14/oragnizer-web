// Regression checks for CHIGZO-H-02 cross-tenant delete-media authorization.
// Run:
//   deno test --allow-read --no-lock --node-modules-dir=none \
//     supabase/tests/media_delete_security.test.ts

import { assert } from "jsr:@std/assert"

const src = await Deno.readTextFile(
  new URL("../functions/delete-media/index.ts", import.meta.url),
)

Deno.test("delete-media requires DB-bound scope for non-admin and has no unscoped owner fallback", () => {
  assert(!src.includes("Boolean(owned)"), "unscoped owner fallback removed")
  assert(!src.includes('.from("communities")\n      .select("id")\n      .eq("owner_id"'), "no owns-any-community fallback")
  assert(src.includes("async function hasAuthorizedAssetBinding("), "explicit binding resolver exists")
  assert(src.includes("await hasAuthorizedAssetBinding("), "non-admin path calls binding resolver")
  assert(src.includes('select("mediable_type,mediable_id,url,thumbnail_url")'), "binds gallery rows to real parent")
  assert(src.includes(".from(\"profiles\")\n      .select(\"avatar_url\")"), "own-profile binding")
  assert(src.includes("requestedCommunityId && requestedCommunityId !== row.mediable_id"), "rejects scope mismatch")
  assert(src.includes("eventBelongsToCommunity(row.mediable_id, requestedCommunityId)"), "validates event community")
})

Deno.test("delete-media keeps exact active-asset anti-destruction checks", () => {
  assert(src.includes("Cannot destroy active profile avatar"))
  assert(src.includes("Cannot destroy active community asset"))
  assert(src.includes("Cannot destroy active event asset"))
  assert(src.includes("Cannot destroy active gallery media asset"))
  assert(src.includes("cloudinaryPublicId(value) === targetPublicId"), "exact public-id matching")
})

Deno.test("cloudinaryDestroy requires provider result === ok and distinguishes not found", () => {
  assert(!src.includes("return res.ok"), "HTTP 200 alone is not success")
  assert(src.includes('providerResult === "ok"'), "requires result ok")
  assert(src.includes('providerResult === "not found"'), "distinguishes provider not found")
  assert(src.includes('status: "not_configured"'), "missing config fails closed")
  assert(src.includes('destroyed.status === "not_found"'), "not-found handled explicitly")
  assert(src.includes("status: 404"), "not found is not reported as 200 success")
  assert(src.includes('destroyed.status !== "ok"'), "other provider failures fail")
})
