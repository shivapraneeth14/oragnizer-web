import LegalShell from "../components/legal-shell"
import { privacySections } from "../legal/privacy-content"

export default function PrivacyPolicyPage() {
  return (
    <LegalShell title="Privacy Policy" updated="November 20, 2026">
      <p>
        This Privacy Policy explains how chigzo ("we", "us") collects, uses, and shares
        information about you when you use the chigzo mobile app, the organizer web app, and
        related services (together, the "Services"). By using the Services you agree to the
        practices described here.
      </p>
      {privacySections.map((s) => (
        <section key={s.heading}>
          <h2 className="font-display text-lg font-bold tracking-[-0.03em] text-neutral-800">{s.heading}</h2>
          <div className="mt-2 space-y-3">{s.body}</div>
        </section>
      ))}
    </LegalShell>
  )
}
