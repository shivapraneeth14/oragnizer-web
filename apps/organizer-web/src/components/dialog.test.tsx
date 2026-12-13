import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, fireEvent, cleanup } from "@testing-library/react"
import Dialog from "./dialog"

const body = (
  <>
    <h2 id="dialog-title">Create Event</h2>
    <button type="button">Save</button>
  </>
)

describe("Dialog", () => {
  beforeEach(() => {
    document.body.style.overflow = ""
  })

  it("opens as a modal dialog with an accessible name and scroll lock", () => {
    const { unmount } = render(
      <Dialog onClose={vi.fn()} labelledBy="dialog-title">
        {body}
      </Dialog>,
    )

    const dialog = document.querySelector("dialog") as HTMLDialogElement
    expect(dialog).toBeTruthy()
    expect(dialog.hasAttribute("open")).toBe(true)
    expect(dialog.getAttribute("aria-modal")).toBe("true")
    expect(dialog.getAttribute("aria-labelledby")).toBe("dialog-title")
    expect(screen.getByText("Create Event")).toBeTruthy()
    expect(document.body.style.overflow).toBe("hidden")

    unmount()
    expect(document.body.style.overflow).toBe("")
  })

  it("closes on Escape when dismissible", () => {
    const onClose = vi.fn()
    render(<Dialog onClose={onClose} labelledBy="dialog-title">{body}</Dialog>)

    const dialog = document.querySelector("dialog") as HTMLDialogElement
    fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }))

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("does not close on Escape or backdrop click when not dismissible", () => {
    const onClose = vi.fn()
    render(
      <Dialog onClose={onClose} labelledBy="dialog-title" dismissible={false}>
        {body}
      </Dialog>,
    )

    const dialog = document.querySelector("dialog") as HTMLDialogElement
    fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }))
    fireEvent.click(dialog)

    expect(onClose).not.toHaveBeenCalled()
  })

  it("closes when the backdrop is clicked, but not when the panel is clicked", () => {
    const onClose = vi.fn()
    render(<Dialog onClose={onClose} labelledBy="dialog-title">{body}</Dialog>)

    const dialog = document.querySelector("dialog") as HTMLDialogElement
    fireEvent.click(screen.getByText("Save"))
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("restores focus to the element that opened it", () => {
    const trigger = document.createElement("button")
    trigger.textContent = "Open"
    document.body.appendChild(trigger)
    trigger.focus()

    const { unmount } = render(
      <Dialog onClose={vi.fn()} labelledBy="dialog-title">
        {body}
      </Dialog>,
    )

    unmount()
    expect(document.activeElement).toBe(trigger)

    cleanup()
    trigger.remove()
  })
})
