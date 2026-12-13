import { lazy, Suspense } from "react"
import Country from "country-state-city/lib/country"
import State from "country-state-city/lib/state"
import DropdownSelect from "./dropdown-select"
import type { CommunityData } from "./community-details-form"

const CitySelect = lazy(() => import("./city-select"))

interface Props {
  data: CommunityData
  onChange: (data: CommunityData) => void
}

/**
 * Country/state are small datasets. The city dataset is ~7.7 MB, so it lives
 * in `city-select.tsx` and is only fetched once a state has been chosen.
 */
export default function LocationFields({ data, onChange }: Props) {
  const countries = Country.getAllCountries()
  const states = data.country ? State.getStatesOfCountry(data.country) : []

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
      <div>
        <label htmlFor="community-country" className="chigzo-label">Country</label>
        <DropdownSelect
          id="community-country"
          value={data.country}
          onChange={(v) => onChange({ ...data, country: v, state: "", city: "" })}
          options={countries.map((c) => ({ value: c.isoCode, label: c.name }))}
          placeholder="Country"
        />
      </div>
      <div>
        <label htmlFor="community-state" className="chigzo-label">State</label>
        <DropdownSelect
          id="community-state"
          value={data.state}
          onChange={(v) => onChange({ ...data, state: v, city: "" })}
          options={states.map((s) => ({ value: s.isoCode, label: s.name }))}
          placeholder="State"
          disabled={!data.country}
        />
      </div>
      <div>
        <label htmlFor="community-city" className="chigzo-label">City</label>
        {data.country && data.state ? (
          <Suspense
            fallback={<div className="h-[42px] animate-pulse rounded-[9px] bg-neutral-100" />}
          >
            <CitySelect id="community-city" data={data} onChange={onChange} />
          </Suspense>
        ) : (
          <DropdownSelect
            id="community-city"
            value={data.city}
            onChange={(v) => onChange({ ...data, city: v })}
            options={[]}
            placeholder="City"
            disabled
          />
        )}
      </div>
    </div>
  )
}
