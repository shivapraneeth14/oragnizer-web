import { ReactNode } from "react"
import { Link } from "react-router-dom"
import { BrandLogo } from "ui"

export default function LegalShell({
  title,
  updated,
  children,
}: {
  title: string
  updated: string
  children: ReactNode
}) {
  return (
    <div className="min-h-dvh bg-neutral-50">
      <header className="border-b border-neutral-200 bg-white">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-3 px-4 py-5 sm:px-6">
          <Link to="/" className="shrink-0">
            <BrandLogo height={24} />
          </Link>
          <nav className="flex items-center gap-5 text-[13px] font-medium">
            <Link to="/privacy" className="text-neutral-500 transition hover:text-cluvo-primary">
              Privacy Policy
            </Link>
            <Link to="/terms" className="text-neutral-500 transition hover:text-cluvo-primary">
              Terms
            </Link>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 py-12 sm:px-6">
        <h1 className="font-display text-[32px] font-bold tracking-[-0.045em] text-cluvo-primary">{title}</h1>
        <p className="mt-2 text-[13px] text-neutral-500">Last updated: {updated}</p>
        <div className="prose mt-10 space-y-6 text-[15px] leading-7 text-neutral-600">{children}</div>
      </main>

      <footer className="border-t border-neutral-200 bg-white">
        <div className="mx-auto flex max-w-3xl flex-col items-center justify-between gap-3 px-6 pt-6 pb-[calc(1.5rem_+_env(safe-area-inset-bottom))] text-[13px] text-neutral-500 sm:flex-row">
          <span>&copy; {new Date().getFullYear()} chigzo</span>
          <div className="flex items-center gap-5">
            <Link to="/privacy" className="transition hover:text-cluvo-primary">
              Privacy Policy
            </Link>
            <Link to="/terms" className="transition hover:text-cluvo-primary">
              Terms
            </Link>
            <Link to="/data-deletion" className="transition hover:text-cluvo-primary">
              Data Deletion
            </Link>
            <a href="mailto:chigzo.app@gmail.com" className="transition hover:text-cluvo-primary">
              Contact
            </a>
          </div>
        </div>
      </footer>
    </div>
  )
}
