import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, Routes, Route } from "react-router-dom"
import ProtectedRoute from "./protected-route"

const session = { access_token: "token", user: { id: "u1" } }
const blockSession = vi.fn().mockResolvedValue(undefined)
vi.mock("../auth-context", () => ({ useAuth: () => ({ session, loading: false, blockSession }) }))

// The real session check runs here; only the server's answer is replaced.
function answer(status: number, body: unknown) {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(body), { status }))
  render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <Routes>
        <Route path="/" element={<div>Login Page</div>} />
        <Route path="/dashboard" element={<ProtectedRoute><div>Secret Dashboard</div></ProtectedRoute>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe("organizer session check answers", () => {
  beforeEach(() => blockSession.mockClear())
  afterEach(() => vi.restoreAllMocks())

  it.each([429, 500, 503])("offers a retry and keeps the session when the check fails (%i)", async (status) => {
    answer(status, { error: "x" })
    expect(await screen.findByRole("button", { name: /Try again/i })).toBeInTheDocument()
    expect(blockSession).not.toHaveBeenCalled()
    expect(screen.queryByText("Secret Dashboard")).not.toBeInTheDocument()
  })

  it.each([401, 403])("still signs out when the session is rejected (%i)", async (status) => {
    answer(status, { error: "Invalid or expired session." })
    await waitFor(() => expect(blockSession).toHaveBeenCalledTimes(1))
    expect(screen.queryByText("Secret Dashboard")).not.toBeInTheDocument()
  })

  it("still signs out an account that is not an organizer", async () => {
    answer(200, { organizer: false, message: "No community" })
    await waitFor(() => expect(blockSession).toHaveBeenCalledWith("No community"))
  })

  it("still opens for an organizer", async () => {
    answer(200, { organizer: true, upToDate: true })
    expect(await screen.findByText("Secret Dashboard")).toBeInTheDocument()
    expect(blockSession).not.toHaveBeenCalled()
  })
})
