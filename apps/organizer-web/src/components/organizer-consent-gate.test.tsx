import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import OrganizerConsentGate from "./organizer-consent-gate"

vi.mock("../auth-context", () => ({ useAuth: () => ({ signOut: vi.fn() }) }))
vi.mock("../supabase", () => ({ supabase: { auth: { getSession: vi.fn() } } }))

describe("OrganizerConsentGate", () => {
  it("needs the policies and the 18+ box before continuing", () => {
    render(<OrganizerConsentGate onBack={() => {}} />)
    const go = screen.getByRole("button", { name: "I Agree & Continue" })
    const [policies, adult] = screen.getAllByRole("checkbox")
    expect(screen.getByLabelText("I confirm I am 18 years or older")).toBe(adult)
    expect(go).toBeDisabled()
    fireEvent.click(policies)
    expect(go).toBeDisabled()
    fireEvent.click(adult)
    expect(go).toBeEnabled()
    fireEvent.click(policies)
    expect(go).toBeDisabled()
  })
})
