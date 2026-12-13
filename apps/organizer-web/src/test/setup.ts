import type {} from "@testing-library/jest-dom/vitest"
import * as matchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { setupServer } from "msw/node"
import { afterAll, afterEach, beforeAll, expect, vi } from "vitest"
import { handlers } from "./mocks/handlers"

// Register the jest-dom matchers on the `expect` the test runner actually
// uses. Importing "@testing-library/jest-dom/vitest" resolves `vitest` from
// this package's location, which can be a *different* copy than the runner's
// when the repo has both npm and Deno (.deno) node_modules present.
expect.extend(matchers)

// With `globals: true` the runner injects its own `expect`; register there too
// in case the imported one is a separate instance.
const globalExpect = (globalThis as { expect?: typeof expect }).expect
if (globalExpect && globalExpect !== expect) {
  globalExpect.extend(matchers)
}

export const server = setupServer(...handlers)

beforeAll(() => {
  // Enforce strict network boundary: block all unexpected external requests
  server.listen({ onUnhandledRequest: "error" })
})

afterEach(() => {
  cleanup()
  server.resetHandlers()
  vi.clearAllMocks()
})

afterAll(() => {
  server.close()
})

// Polyfill window.matchMedia for responsive hook testing
Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
})

// Polyfill ResizeObserver
window.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver

// jsdom does not implement the native <dialog> modal methods.
if (typeof HTMLDialogElement !== "undefined") {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "")
  }
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open")
  }
}

// Polyfill URL.createObjectURL and revokeObjectURL
if (typeof URL.createObjectURL === "undefined") {
  URL.createObjectURL = vi.fn(() => "blob:http://localhost:3000/mock-blob")
  URL.revokeObjectURL = vi.fn()
}

// Mock window.alert and window.confirm
window.alert = vi.fn()
window.confirm = vi.fn(() => true)
