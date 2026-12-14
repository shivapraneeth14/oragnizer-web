import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent, cleanup } from "@testing-library/react"
import DropdownSelect from "./dropdown-select"
import Dialog from "./dialog"

const options = [
  { value: "Music", label: "Music" },
  { value: "Technology", label: "Technology" },
]

describe("DropdownSelect", () => {
  it("renders its options in the document body outside a dialog", () => {
    render(
      <DropdownSelect id="cat" value="" onChange={vi.fn()} options={options} placeholder="Select a category" />,
    )

    fireEvent.focus(screen.getByRole("combobox"))

    const listbox = screen.getByRole("listbox")
    expect(listbox.parentElement).toBe(document.body)
    cleanup()
  })

  it("renders its options inside the open dialog so the top layer cannot hide them", () => {
    render(
      <Dialog onClose={vi.fn()} labelledBy="dialog-title">
        <h2 id="dialog-title">Create Event</h2>
        <DropdownSelect id="cat" value="" onChange={vi.fn()} options={options} placeholder="Select a category" />
      </Dialog>,
    )

    const dialog = document.querySelector("dialog") as HTMLDialogElement
    expect(dialog).toBeTruthy()

    fireEvent.focus(screen.getByRole("combobox"))

    const listbox = screen.getByRole("listbox")
    expect(dialog.contains(listbox)).toBe(true)
    cleanup()
  })

  it("calls onChange with the picked option and closes the list", () => {
    const onChange = vi.fn()
    render(
      <DropdownSelect id="cat" value="" onChange={onChange} options={options} placeholder="Select a category" />,
    )

    fireEvent.focus(screen.getByRole("combobox"))
    fireEvent.click(screen.getByRole("option", { name: "Music" }))

    expect(onChange).toHaveBeenCalledWith("Music")
    expect(screen.queryByRole("listbox")).toBeNull()
    cleanup()
  })
})
