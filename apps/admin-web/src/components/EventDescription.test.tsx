import { describe, expect, it } from "vitest"
import { render, screen } from "@testing-library/react"
import { EventDescription } from "./EventDescription"

describe("EventDescription", () => {
  it("shows the headings as headings, without the ## marks", () => {
    const { container } = render(<EventDescription text={"## About\nA quiet evening.\n\n## What to bring\nWater\nA mat"} />)
    expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual(["About", "What to bring"])
    expect(container.textContent).not.toContain("##")
    expect(screen.getByText(/Water/).textContent).toBe("Water\nA mat")
  })

  it("keeps plain text, and says when there is none", () => {
    const { rerender } = render(<EventDescription text={"Just text\nTwo lines"} />)
    expect(screen.queryByRole("heading")).toBeNull()
    expect(screen.getByText(/Just text/).textContent).toBe("Just text\nTwo lines")
    rerender(<EventDescription text={null} />)
    expect(screen.getByText("No description")).toBeTruthy()
  })
})
