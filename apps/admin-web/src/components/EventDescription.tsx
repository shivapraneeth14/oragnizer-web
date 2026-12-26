/** Organizers write a description in parts, stored as "## Schedule" headings with text under them. */
export function EventDescription({ text }: { text: string | null }) {
  if (!text?.trim()) return <p className="mt-1 text-sm text-neutral-500">No description</p>
  const parts = text.trim().split(/\r?\n(?=## )/)
  return (
    <div className="mt-2 space-y-3 text-sm text-neutral-500">
      {parts.map((part, i) => {
        const [, title, body] = part.match(/^## ([^\r\n]+)\r?\n?([\s\S]*)$/) ?? [, null, part]
        return (
          <div key={i}>
            {title && <h4 className="text-xs font-semibold text-neutral-700">{title.trim()}</h4>}
            <p className="whitespace-pre-line break-words">{(body ?? "").trim()}</p>
          </div>
        )
      })}
    </div>
  )
}
