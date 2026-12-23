/** Paise as people read it: ₹350, ₹799.50, ₹1,06,000. Never rounded. */
export function formatRupees(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", {
    minimumFractionDigits: paise % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`
}
