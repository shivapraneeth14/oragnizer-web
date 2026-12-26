import City from "country-state-city/lib/city"
import DropdownSelect from "./dropdown-select"
import type { CommunityData } from "./community-details-form"

interface Props {
  id?: string
  data: CommunityData
  onChange: (data: CommunityData) => void
}

// The dataset still has the former names of these cities.
const RENAMED: Record<string, string> = { Cochin: "Kochi", Gurgaon: "Gurugram", Allahabad: "Prayagraj" }

/**
 * Kept separate from `location-fields.tsx` so its ~7.7 MB city dataset only
 * downloads after the user has selected a country and state.
 */
export default function CitySelect({ id, data, onChange }: Props) {
  const names = City.getCitiesOfState(data.country, data.state).map((c) => (data.country === "IN" && RENAMED[c.name]) || c.name)
  // A community saved earlier may still hold a former name; keep it selectable.
  if (data.city && !names.includes(data.city)) names.unshift(data.city)

  return (
    <DropdownSelect
      id={id}
      value={data.city}
      onChange={(v) => onChange({ ...data, city: v })}
      options={names.map((name) => ({ value: name, label: name }))}
      placeholder="City"
    />
  )
}
