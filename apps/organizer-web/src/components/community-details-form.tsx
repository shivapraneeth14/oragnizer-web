import { lazy, Suspense, useState, useCallback, useRef, useEffect } from "react"
import PhoneInput from "react-phone-number-input"
import "react-phone-number-input/style.css"
import DropdownSelect from "./dropdown-select"

const LocationFields = lazy(() => import("./location-fields"))

const categories = [
  "Technology", "Sports & Fitness", "Music & Arts",
  "Education", "Health & Wellness", "Food & Drink",
  "Business & Finance", "Social & Community", "Travel & Outdoors",
  "Gaming", "Photography", "Other",
]

export interface CommunityData {
  community_name: string
  category: string
  description: string
  city: string
  state: string
  country: string
  contact_email: string
  contact_phone: string
  tags: string[]
  visibility: "public" | "private"
  rules: string
  agree18: boolean
  agreeContent: boolean
}

export const initialCommunityData: CommunityData = {
  community_name: "", category: "", description: "",
  city: "", state: "", country: "",
  contact_email: "", contact_phone: "",
  tags: [], visibility: "public", rules: "",
  agree18: false, agreeContent: false,
}

export function missingCommunityFields(data: CommunityData): { step1: string[]; step2: string[] } {
  const step1: string[] = []
  if (!data.community_name.trim()) step1.push("Community name")
  if (!data.category.trim()) step1.push("Category")
  if (!data.description.trim()) step1.push("Description")
  if (!data.country) step1.push("Country")
  if (!data.state) step1.push("State")
  if (!data.city) step1.push("City")
  if (!data.contact_email.trim()) step1.push("Contact email")
  if (!data.contact_phone.trim()) step1.push("Contact phone")
  const step2: string[] = []
  if (!data.rules.trim()) step2.push("Community rules")
  if (!data.agree18) step2.push("18+ confirmation")
  if (!data.agreeContent) step2.push("Content guidelines agreement")
  return { step1, step2 }
}

interface Props {
  data: CommunityData
  onChange: (data: CommunityData) => void
  checkName: (name: string) => Promise<boolean>
  checkEmail: (email: string) => Promise<boolean>
  step: 1 | 2
}

export default function CommunityDetailsForm({ data, onChange, checkName, checkEmail, step }: Props) {
  const [nameAvailable, setNameAvailable] = useState<boolean | null>(null)
  const [checkingName, setCheckingName] = useState(false)
  const [emailAvailable, setEmailAvailable] = useState<boolean | null>(null)
  const [checkingEmail, setCheckingEmail] = useState(false)
  const [tagInput, setTagInput] = useState("")
  const nameTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const emailTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const update = useCallback(<K extends keyof CommunityData>(key: K, value: CommunityData[K]) => {
    onChange({ ...data, [key]: value })
  }, [data, onChange])

  useEffect(() => {
    if (nameTimer.current) clearTimeout(nameTimer.current)
    const n = data.community_name.trim()
    if (n.length < 2) { setNameAvailable(null); setCheckingName(false); return }
    setCheckingName(true)
    nameTimer.current = setTimeout(async () => {
      try {
        const avail = await checkName(n)
        setNameAvailable(avail)
      } catch {
        setNameAvailable(false)
      } finally {
        setCheckingName(false)
      }
    }, 500)
    return () => { if (nameTimer.current) clearTimeout(nameTimer.current) }
  }, [data.community_name, checkName])

  useEffect(() => {
    if (emailTimer.current) clearTimeout(emailTimer.current)
    const e = data.contact_email.trim()
    if (e.length < 5 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) { setEmailAvailable(null); setCheckingEmail(false); return }
    setCheckingEmail(true)
    emailTimer.current = setTimeout(async () => {
      try {
        const avail = await checkEmail(e)
        setEmailAvailable(avail)
      } catch {
        setEmailAvailable(false)
      } finally {
        setCheckingEmail(false)
      }
    }, 500)
    return () => { if (emailTimer.current) clearTimeout(emailTimer.current) }
  }, [data.contact_email, checkEmail])

  const addTag = () => {
    const t = tagInput.trim().toLowerCase()
    if (t && !data.tags.includes(t)) {
      update("tags", [...data.tags, t])
    }
    setTagInput("")
  }

  const removeTag = (tag: string) => {
    update("tags", data.tags.filter((t) => t !== tag))
  }

  return step === 1 ? (
    <div className="space-y-4">
      <div>
        <label htmlFor="community-name" className="chigzo-label">Community name *</label>
        <div className="relative">
          <input
            id="community-name"
            value={data.community_name}
            onChange={(e) => update("community_name", e.target.value)}
            placeholder="My Awesome Community"
            aria-required="true"
            aria-invalid={nameAvailable === false}
            aria-describedby={nameAvailable === false ? "community-name-error" : undefined}
            className="chigzo-input pr-8"
          />
          <span className="absolute right-3 top-1/2 -translate-y-1/2">
            {checkingName ? (
              <svg className="h-4 w-4 animate-spin text-neutral-400" viewBox="0 0 24 24" fill="none">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
            ) : nameAvailable === true ? (
              <svg className="h-4 w-4 text-green-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            ) : nameAvailable === false ? (
              <svg className="h-4 w-4 text-red-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            ) : null}
          </span>
        </div>
        {nameAvailable === false && (
          <p id="community-name-error" className="mt-0.5 text-xs text-red-500">This name is already taken</p>
        )}
      </div>

      <div>
        <label htmlFor="community-category" className="chigzo-label">Category</label>
        <DropdownSelect
          id="community-category"
          value={data.category}
          onChange={(v) => update("category", v)}
          options={categories.map((c) => ({ value: c, label: c }))}
          placeholder="Select or type a category"
          freeInput
          emptyText="No matching category"
        />
      </div>

      <div>
        <label htmlFor="community-description" className="chigzo-label">Description *</label>
        <textarea
          id="community-description"
          value={data.description}
          onChange={(e) => update("description", e.target.value)}
          placeholder="Tell people what your community is about..."
          rows={3}
          aria-required="true"
          className="chigzo-input resize-none"
        />
      </div>

      <Suspense
        fallback={
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="status" aria-live="polite">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-[66px] animate-pulse rounded-[9px] bg-neutral-100" />
            ))}
          </div>
        }
      >
        <LocationFields data={data} onChange={onChange} />
      </Suspense>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="community-email" className="chigzo-label">Contact email</label>
          <div className="relative">
            <input
              id="community-email"
              type="email"
              value={data.contact_email}
              onChange={(e) => update("contact_email", e.target.value)}
              placeholder="community@example.com"
              aria-invalid={emailAvailable === false}
              aria-describedby={emailAvailable === false ? "community-email-error" : undefined}
              className="chigzo-input pr-8"
            />
            <span className="absolute right-3 top-1/2 -translate-y-1/2">
              {checkingEmail ? (
                <svg className="h-4 w-4 animate-spin text-neutral-400" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
              ) : emailAvailable === true ? (
                <svg className="h-4 w-4 text-green-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              ) : emailAvailable === false ? (
                <svg className="h-4 w-4 text-red-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              ) : null}
            </span>
          </div>
          {emailAvailable === false && (
            <p id="community-email-error" className="mt-0.5 text-xs text-red-500">This email is already associated with another community</p>
          )}
        </div>
        <div>
          <label htmlFor="community-phone" className="chigzo-label">Contact phone</label>
          <PhoneInput
            id="community-phone"
            aria-label="Contact phone"
            value={data.contact_phone}
            onChange={(v) => update("contact_phone", v || "")}
            defaultCountry="IN"
            flagUrl="/flags/{XX}.svg"
            className="chigzo-input flex items-center [&_.PhoneInputInput]:border-0 [&_.PhoneInputInput]:bg-transparent [&_.PhoneInputInput]:outline-none [&_.PhoneInputCountrySelect]:outline-none"
          />
        </div>
      </div>

      <div>
        <label htmlFor="community-tags" className="chigzo-label">Tags</label>
        <div className="chigzo-input flex flex-wrap items-center gap-1.5">
          {data.tags.map((tag) => (
            <span
              key={tag}
              className="flex items-center gap-1 rounded-full bg-cluvo-soft px-2.5 py-0.5 text-xs font-semibold text-cluvo-primary"
            >
              {tag}
              <button type="button" onClick={() => removeTag(tag)} className="hover:text-cluvo-primary-dark" aria-label={`Remove tag ${tag}`}>&times;</button>
            </span>
          ))}
          <input
            id="community-tags"
            value={tagInput}
            onChange={(e) => setTagInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); addTag() }
            }}
            onBlur={addTag}
            placeholder="Type + Enter to add"
            aria-label="Add a tag"
            className="min-w-[100px] flex-1 border-0 p-0 text-sm outline-none"
          />
        </div>
      </div>


    </div>
  ) : (
    <div className="space-y-4">
      <div>
        <label htmlFor="community-rules" className="chigzo-label">Community rules</label>
        <textarea
          id="community-rules"
          value={data.rules}
          onChange={(e) => update("rules", e.target.value)}
          placeholder="Any rules members should follow..."
          rows={2}
          aria-required="true"
          className="chigzo-input resize-none"
        />
      </div>

      <div className="space-y-3 rounded-xl border border-neutral-200 bg-neutral-50 px-4 py-4">
        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            checked={data.agree18}
            onChange={(e) => update("agree18", e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-neutral-300 text-cluvo-primary accent-cluvo-primary"
          />
          <span className="text-sm text-neutral-700">
            I confirm that I am <strong>18 years or older</strong>
          </span>
        </label>
        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            checked={data.agreeContent}
            onChange={(e) => update("agreeContent", e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-neutral-300 text-cluvo-primary accent-cluvo-primary"
          />
          <span className="text-sm text-neutral-700">
            I agree not to post <strong>prohibited content</strong> including hate speech, harassment, or explicit material
          </span>
        </label>
      </div>
    </div>
  )
}
