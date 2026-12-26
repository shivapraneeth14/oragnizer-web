import LegalShell from "../components/legal-shell"
import { termsSections } from "../legal/terms-content"

export default function TermsPage() {
  return (
    <LegalShell title="Terms of Service" updated="December 27, 2026">
      <p>
        These Terms of Service ("Terms") govern your use of the chigzo mobile app, the organizer
        web app, and related services (together, the "Services"), operated by chigzo ("we", "us").
        By using the Services, you agree to these Terms.
      </p>
      {termsSections.map((s) => (
        <section key={s.heading}>
          <h2 className="font-display text-lg font-bold tracking-[-0.03em] text-neutral-800">{s.heading}</h2>
          <div className="mt-2 space-y-3">{s.body}</div>
        </section>
      ))}
    </LegalShell>
  )
}
