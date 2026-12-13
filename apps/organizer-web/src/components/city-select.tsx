import City from "country-state-city/lib/city"
import DropdownSelect from "./dropdown-select"
import type { CommunityData } from "./community-details-form"

interface Props {
  id?: string
  data: CommunityData
  onChange: (data: CommunityData) => void
}

/**
 * Kept separate from `location-fields.tsx` so its ~7.7 MB city dataset only
 * downloads after the user has selected a country and state.
 */
export default function CitySelect({ id, data, onChange }: Props) {
  const cities = City.getCitiesOfState(data.country, data.state)

  return (
    <DropdownSelect
      id={id}
      value={data.city}
      onChange={(v) => onChange({ ...data, city: v })}
      options={cities.map((c) => ({ value: c.name, label: c.name }))}
      placeholder="City"
    />
  )
}
