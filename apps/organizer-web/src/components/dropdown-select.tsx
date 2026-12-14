import { useEffect, useId, useRef, useState } from "react"
import { createPortal } from "react-dom"

export interface DropdownOption {
  value: string
  label: string
}

interface Props {
  id?: string
  value: string
  onChange: (value: string) => void
  options: DropdownOption[]
  placeholder?: string
  disabled?: boolean
  freeInput?: boolean
  readOnly?: boolean
  emptyText?: string
}

interface PopupPosition {
  top: number
  left: number
  width: number
  maxHeight: number
}

// Matches the previous `max-h-48` cap (12rem).
const POPUP_MAX_HEIGHT = 192
const POPUP_GAP = 4
const VIEWPORT_MARGIN = 8

const inputClasses =
  "chigzo-input pr-8"

export default function DropdownSelect({
  id,
  value,
  onChange,
  options,
  placeholder = "Select...",
  disabled = false,
  freeInput = false,
  readOnly = false,
  emptyText = "No matching options",
}: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [active, setActive] = useState(-1)
  const [position, setPosition] = useState<PopupPosition | null>(null)
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listboxId = useId()

  const selectedLabel = options.find((o) => o.value === value)?.label ?? ""
  const display = freeInput ? value : readOnly ? selectedLabel : open ? query : selectedLabel
  const filtered = options.filter((o) =>
    o.label.toLowerCase().includes(query.trim().toLowerCase())
  )

  const positionPopup = () => {
    const input = inputRef.current
    if (!input) return
    const rect = input.getBoundingClientRect()
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN
    const spaceAbove = rect.top - VIEWPORT_MARGIN
    // Open downward unless it would not fit and there is more room above.
    const openUp = spaceBelow < POPUP_MAX_HEIGHT && spaceAbove > spaceBelow
    const available = Math.max(openUp ? spaceAbove : spaceBelow, 0)
    const height = Math.min(POPUP_MAX_HEIGHT, available)
    setPosition({
      top: openUp
        ? Math.max(VIEWPORT_MARGIN, rect.top - POPUP_GAP - height)
        : rect.bottom + POPUP_GAP,
      left: rect.left,
      width: rect.width,
      maxHeight: height,
    })
  }

  useEffect(() => {
    if (!open) {
      setPortalHost(null)
      return
    }
    // A native <dialog> is painted in the browser's top layer: a portal
    // attached to document.body would render *behind* the modal. Host the
    // options inside the nearest open dialog so they stay visible/clickable.
    const dialog = inputRef.current?.closest("dialog[open]") as HTMLElement | null
    setPortalHost(dialog ?? document.body)
    positionPopup()
    const reposition = () => positionPopup()
    window.addEventListener("scroll", reposition, true)
    window.addEventListener("resize", reposition)
    return () => {
      window.removeEventListener("scroll", reposition, true)
      window.removeEventListener("resize", reposition)
    }
  }, [open])

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      const inside =
        (rootRef.current && rootRef.current.contains(target)) ||
        (popupRef.current && popupRef.current.contains(target))
      if (!inside) {
        setOpen(false)
        setQuery("")
      }
    }
    document.addEventListener("mousedown", onMouseDown)
    return () => document.removeEventListener("mousedown", onMouseDown)
  }, [])

  useEffect(() => {
    setActive(-1)
  }, [query])

  const pick = (option: DropdownOption) => {
    setOpen(false)
    setQuery("")
    if (option.value !== value) onChange(option.value)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return
    if (e.key === "Escape") {
      setOpen(false)
      setQuery("")
      return
    }
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "Enter") {
        e.preventDefault()
        setOpen(true)
      }
      return
    }
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setActive((a) => Math.min(a + 1, filtered.length - 1))
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setActive((a) => Math.max(a - 1, 0))
    } else if (e.key === "Enter") {
      e.preventDefault()
      if (active >= 0 && filtered[active]) {
        pick(filtered[active])
      } else if (freeInput) {
        setOpen(false)
        setQuery("")
      }
    }
  }

  return (
    <div ref={rootRef} className="relative">
      <input
        ref={inputRef}
        id={id}
        value={display}
        disabled={disabled}
        readOnly={readOnly}
        placeholder={placeholder}
        autoComplete="off"
        role="combobox"
        aria-label={placeholder}
        aria-expanded={open}
        aria-controls={listboxId}
        aria-autocomplete="list"
        aria-activedescendant={open && active >= 0 ? `${listboxId}-option-${active}` : undefined}
        onFocus={() => !disabled && setOpen(true)}
        onChange={(e) => {
          if (disabled || readOnly) return
          setQuery(e.target.value)
          setOpen(true)
          if (freeInput) onChange(e.target.value)
        }}
        onKeyDown={onKeyDown}
        className={`${inputClasses} ${disabled ? "cursor-not-allowed bg-neutral-100 text-neutral-400" : ""}`}
      />
      <button
        type="button"
        tabIndex={-1}
        disabled={disabled}
        aria-hidden="true"
        onClick={() => {
          if (disabled) return
          setOpen((o) => !o)
          inputRef.current?.focus()
        }}
        className="absolute right-2 top-1/2 -translate-y-1/2 text-neutral-400 disabled:cursor-not-allowed"
      >
        <svg
          className={`h-4 w-4 transition-transform ${open ? "rotate-180" : ""}`}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {open && !disabled && position && portalHost &&
        createPortal(
          <div
            ref={popupRef}
            id={listboxId}
            role="listbox"
            aria-label={placeholder}
            style={{
              top: position.top,
              left: position.left,
              width: position.width,
              maxHeight: position.maxHeight,
            }}
            className="fixed z-50 overflow-y-auto rounded-xl border border-neutral-200 bg-white py-1 shadow-medium"
          >
            {filtered.length === 0 ? (
              <div className="px-3.5 py-2 text-sm text-neutral-500" role="status">{emptyText}</div>
            ) : (
              filtered.map((o, i) => (
                <div
                  key={o.value}
                  id={`${listboxId}-option-${i}`}
                  role="option"
                  aria-selected={o.value === value}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(o)}
                  onMouseEnter={() => setActive(i)}
                  className={`block w-full cursor-pointer px-3.5 py-2 text-left text-sm hover:bg-neutral-50 ${
                    i === active ? "bg-neutral-50" : ""
                  } ${o.value === value ? "bg-cluvo-primary/5 font-medium text-cluvo-primary" : "text-neutral-900"}`}
                >
                  {o.label}
                </div>
              ))
            )}
          </div>,
          portalHost
        )}
    </div>
  )
}
