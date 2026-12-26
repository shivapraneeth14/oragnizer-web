import { describe, it, expect, vi } from "vitest"
import { useState } from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import PermissionChecklist from "./permission-checklist"
import { normalizePermissionSelection, type PermissionId } from "../../lib/access"

function Harness({ initial = [], scope = "community" as const }: { initial?: PermissionId[]; scope?: "community" | "event" }) {
  const [selected, setSelected] = useState<PermissionId[]>(initial)
  return (
    <>
      <PermissionChecklist
        selected={selected}
        onChange={(next) => setSelected(normalizePermissionSelection(next.map(String)))}
        scope={scope}
      />
      <output data-testid="selected">{selected.join(",")}</output>
    </>
  )
}

describe("PermissionChecklist", () => {
  it("hides discussion moderation until View events is selected", async () => {
    const user = userEvent.setup()
    render(<Harness />)
    expect(screen.queryByText("Discussion moderation")).not.toBeInTheDocument()
    expect(screen.queryByText("Moderate discussions")).not.toBeInTheDocument()

    await user.click(screen.getByRole("checkbox", { name: /^View events/ }))
    expect(screen.getByText("Discussion moderation")).toBeInTheDocument()
    expect(screen.getByRole("checkbox", { name: /^Moderate discussions/ })).toBeInTheDocument()
  })

  it("clears discussion moderation when View events is unticked", async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole("checkbox", { name: /^View events/ }))
    await user.click(screen.getByRole("checkbox", { name: /^Moderate discussions/ }))
    expect(screen.getByTestId("selected")).toHaveTextContent("events.view,discussions.moderate")

    await user.click(screen.getByRole("checkbox", { name: /^View events/ }))
    expect(screen.getByTestId("selected")).toHaveTextContent("")
    expect(screen.queryByText("Discussion moderation")).not.toBeInTheDocument()
  })

  it("does not include discussion moderation in Events Select all", async () => {
    const user = userEvent.setup()
    render(<Harness />)
    const eventsGroup = screen.getAllByText("Events")[0].closest("fieldset") as HTMLElement
    const selectAll = eventsGroup.querySelector("button") as HTMLButtonElement
    await user.click(selectAll)
    expect(screen.getByTestId("selected")).toHaveTextContent("events.view,events.create,events.edit,events.cancel")
    expect(screen.getByTestId("selected")).not.toHaveTextContent("discussions.moderate")
  })

  it("shows no refunds option at all", () => {
    render(<Harness />)
    expect(screen.queryByText(/Issue refunds/i)).not.toBeInTheDocument()
  })
})
