import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, Routes, Route } from "react-router-dom"
import ProtectedRoute from "./protected-route"

let session = { access_token: "token", user: { id: "u1" } }
const blockSession = vi.fn().mockResolvedValue(undefined)
vi.mock("../auth-context", () => ({ useAuth: () => ({ session, loading: false, blockSession, signOut: vi.fn() }) }))
vi.mock("../supabase", () => ({ supabase: { auth: { getSession: vi.fn() } } }))

const reply = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }))
let consent: () => Promise<Response>
const fetchMock = vi.fn((url: string) => (url.includes("record-consent") ? consent() : reply({ organizer: true })))

const tree = () => (
  <MemoryRouter initialEntries={["/dashboard/events"]}>
    <Routes>
      <Route path="/" element={<div>Login Page</div>} />
      <Route path="/dashboard/*" element={<ProtectedRoute><div>Secret Dashboard</div></ProtectedRoute>} />
    </Routes>
  </MemoryRouter>
)

// S1-01 / N01: /dashboard opened directly must ask for the current terms too.
describe("ProtectedRoute: current terms", () => {
  beforeEach(() => {
    session = { access_token: "token", user: { id: "u1" } }
    fetchMock.mockClear()
    vi.stubGlobal("fetch", fetchMock)
    sessionStorage.clear()
  })
  afterEach(() => vi.unstubAllGlobals())

  it("asks an organizer or staff member with an old acceptance, and returns them to their page", async () => {
    consent = () => reply({ consent: true, upToDate: false })
    render(tree())
    expect(await screen.findByText("Agree to our policies")).toBeInTheDocument()
    expect(screen.queryByText("Secret Dashboard")).not.toBeInTheDocument()
    expect(screen.queryByText("Login Page")).not.toBeInTheDocument()
    expect(sessionStorage.getItem("chigzo:post-login-path")).toBe("/dashboard/events")
    expect(blockSession).not.toHaveBeenCalled()
  })

  it("lets in someone who accepted the current terms", async () => {
    consent = () => reply({ consent: true, upToDate: true })
    render(tree())
    expect(await screen.findByText("Secret Dashboard")).toBeInTheDocument()
  })

  it("does not lock anyone out when the check cannot be reached, like the landing page", async () => {
    consent = () => Promise.reject(new TypeError("Failed to fetch"))
    render(tree())
    expect(await screen.findByText("Secret Dashboard")).toBeInTheDocument()
  })

  it("does not close an open page when only the token is refreshed", async () => {
    consent = () => reply({ upToDate: true })
    const { rerender } = render(tree())
    expect(await screen.findByText("Secret Dashboard")).toBeInTheDocument()
    consent = () => reply({ upToDate: false })
    session = { access_token: "token-2", user: { id: "u1" } }
    rerender(tree())
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => u.includes("check-organizer"))).toHaveLength(2))
    expect(screen.getByText("Secret Dashboard")).toBeInTheDocument()
  })
})
