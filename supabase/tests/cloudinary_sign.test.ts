import { assertEquals, assertNotEquals, assertThrows } from "jsr:@std/assert"
import {
  cloudinaryUploadSignature,
  resolveUploadFolder,
} from "../functions/_shared/cloudinary-sign.ts"

Deno.test("resolveUploadFolder maps a logical purpose under the project root", () => {
  assertEquals(resolveUploadFolder("chigzo/test", "avatars"), "chigzo/test/avatars")
  assertEquals(
    resolveUploadFolder("chigzo", "events/posters"),
    "chigzo/events/posters",
  )
  assertEquals(
    resolveUploadFolder("chigzo/test", "gallery/events"),
    "chigzo/test/gallery/events",
  )
})

Deno.test("resolveUploadFolder rejects unknown purposes and misconfigured roots", () => {
  assertThrows(() => resolveUploadFolder("chigzo/test", "../evil"))
  assertThrows(() => resolveUploadFolder("some-other-account", "avatars"))
})

Deno.test("cloudinaryUploadSignature hashes sorted params with the API secret appended", async () => {
  const signature = await cloudinaryUploadSignature(
    {
      upload_preset: "chigzo_test_preset",
      timestamp: "1700000000",
      folder: "chigzo/test/avatars",
    },
    "test-secret",
  )
  assertEquals(signature, "9c57808a2e7317ee375b8e2ff9399f7c08915904")

  const other = await cloudinaryUploadSignature(
    { folder: "chigzo/test/avatars", timestamp: "1700000000", upload_preset: "chigzo_test_preset" },
    "another-secret",
  )
  assertNotEquals(signature, other)
})

Deno.test("cloudinaryUploadSignature matches the Cloudinary documentation vector", async () => {
  // From Cloudinary docs: secret `abcd`, timestamp 1315060510 => a21ad0f6...
  const signature = await cloudinaryUploadSignature(
    { timestamp: "1315060510" },
    "abcd",
  )
  assertEquals(signature, "a21ad0f63beb4de2e5575204b79ab90bffb02c10")
})
