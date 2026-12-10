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

Deno.test("cloudinaryUploadSignature signs sorted params with HMAC-SHA1", async () => {
  const signature = await cloudinaryUploadSignature(
    {
      upload_preset: "chigzo_test_preset",
      timestamp: "1700000000",
      folder: "chigzo/test/avatars",
    },
    "test-secret",
  )
  assertEquals(signature, "63dafba5e7bddb7b5c58118765405f1eca44d223")

  const other = await cloudinaryUploadSignature(
    { folder: "chigzo/test/avatars", timestamp: "1700000000", upload_preset: "chigzo_test_preset" },
    "another-secret",
  )
  assertNotEquals(signature, other)
})
