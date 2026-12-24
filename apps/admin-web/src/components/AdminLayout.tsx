import { useState, useEffect } from "react"
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom"
import { BrandLogo } from "ui"
import { useAuth } from "../Auth"
import { supabase } from "../supabase"
import { optionalEnv } from "../config"
import { useIsDesktop } from "../lib/use-is-desktop"

const navItems = [
  { id: "dashboard", label: "Dashboard", path: "/dashboard", icon: "M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6" },
  { id: "communities", label: "Communities", path: "/communities", icon: "M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" },
  { id: "users", label: "Users", path: "/users", icon: "M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z" },
  { id: "events", label: "Events", path: "/events", icon: "M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" },
  { id: "coupons", label: "Coupons", path: "/coupons", icon: "M7 7h10M7 12h10M7 17h6M5 3h14a2 2 0 012 2v14a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2z" },
  { id: "financials", label: "Financials & Ledger", path: "/financials", icon: "M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" },
  { id: "alerts", label: "Alerts", path: "/alerts", icon: "M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" },
  { id: "reports", label: "Reports", path: "/reports", icon: "M3 21v-4m0 0V5a2 2 0 012-2h6.5l1 1H21l-3 6 3 6h-8.5l-1-1H5a2 2 0 00-2 2zm9-13.5V9" },
  { id: "security", label: "Security", path: "/security", icon: "M12 11c0 3.517-1.009 6.799-2.753 9.571m-3.44-2.04l.054-.09A13.916 13.916 0 008 11a4 4 0 118 0c0 1.017-.07 2.019-.203 3m-2.118 6.844A21.88 21.88 0 0015.171 17m3.839 1.132c.645-2.266.99-4.659.99-7.132A8 8 0 008 4.07M3 15.364c.64-1.319 1-2.8 1-4.364 0-1.457.39-2.823 1.07-4" },
]

export default function AdminLayout() {
  const { user, session, loading, isAdmin, signOut, mfaReady, mfaRequired, mfaEnforced, hasFactor } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const isDesktop = useIsDesktop()
  const [mobileOpen, setMobileOpen] = useState(false)
  const [railCollapsed, setRailCollapsed] = useState(false)
  const sidebarOpen = isDesktop ? !railCollapsed : mobileOpen
  const toggleSidebar = () => {
    if (isDesktop) setRailCollapsed((c) => !c)
    else setMobileOpen((o) => !o)
  }
  const [profileOpen, setProfileOpen] = useState(false)
  const [openAlerts, setOpenAlerts] = useState(0)

  useEffect(() => {
    let active = true
    const load = async () => {
      const { count } = await supabase
        .from("admin_alerts")
        .select("id", { count: "exact", head: true })
        .in("status", ["open", "acknowledged"])
      if (active) setOpenAlerts(count ?? 0)
    }
    load()
    const t = setInterval(load, 30000)
    return () => {
      active = false
      clearInterval(t)
    }
  }, [])

  useEffect(() => {
    if (loading) return
    if (!session || !isAdmin) {
      navigate("/", { replace: true })
      return
    }
    if (!mfaReady) return
    // Session has a factor but is still aal1 → finish the step-up on the login screen.
    if (mfaRequired) {
      navigate("/", { replace: true })
      return
    }
    // Mandatory MFA on but no authenticator yet → force enrollment.
    if (mfaEnforced && !hasFactor && location.pathname !== "/security") {
      navigate("/security", { replace: true })
    }
  }, [session, isAdmin, loading, mfaReady, mfaRequired, mfaEnforced, hasFactor, location.pathname, navigate])

  if (loading || !session || !isAdmin || !mfaReady || mfaRequired) {
    return (
      <div className="flex h-screen items-center justify-center bg-neutral-50">
        <svg className="h-8 w-8 animate-spin text-cluvo-primary" viewBox="0 0 24 24" fill="none">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
      </div>
    )
  }

  const sectionName = navItems.find((n) => location.pathname.startsWith(n.path))?.label || "Dashboard"

  return (
    <div className="flex h-screen bg-neutral-50">
      {!isDesktop && mobileOpen && (
        <div
          className="fixed inset-0 z-20 bg-black/30 lg:hidden"
          onClick={() => setMobileOpen(false)}
        />
      )}

      <aside
        className={`fixed left-0 top-0 z-30 flex h-full flex-col bg-white shadow-lg transition-all duration-300 ease-in-out ${
          isDesktop
            ? `translate-x-0 ${railCollapsed ? "lg:w-16" : "lg:w-64"}`
            : mobileOpen
              ? "w-64"
              : "w-0 -translate-x-full"
        }`}
      >
        <div className="flex h-16 items-center justify-between border-b border-neutral-200 px-4">
          {sidebarOpen && (
            <span className="flex items-center gap-2" data-testid="sidebar-brand">
              <BrandLogo height={22} />
              <span className="rounded bg-cluvo-primary/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-cluvo-primary">
                Admin
              </span>
            </span>
          )}
          <button
            onClick={toggleSidebar}
            className="rounded-lg p-1.5 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-700"
          >
            <svg className={`h-5 w-5 transition-transform ${sidebarOpen ? "" : "rotate-180"}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M11 19l-7-7 7-7m8 14l-7-7 7-7" />
            </svg>
          </button>
        </div>

        <nav className={`flex-1 space-y-1 overflow-y-auto overflow-x-hidden py-4 ${sidebarOpen ? "px-3" : "px-2"}`}>
          {navItems.map((item) => (
            <NavLink
              key={item.id}
              to={item.path}
              onClick={() => {
                setProfileOpen(false)
                if (!isDesktop) setMobileOpen(false)
              }}
              className={({ isActive }) =>
                `relative flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors ${
                  isActive
                    ? "bg-cluvo-primary/10 text-cluvo-primary"
                    : "text-neutral-600 hover:bg-neutral-100 hover:text-neutral-800"
                }`
              }
            >
              <svg className="h-5 w-5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d={item.icon} />
              </svg>
              {sidebarOpen && (
                <>
                  <span>{item.label}</span>
                  {item.id === "alerts" && openAlerts > 0 && (
                    <span className="ml-auto inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-cluvo-primary px-1.5 py-0.5 text-xs font-semibold text-white">
                      {openAlerts}
                    </span>
                  )}
                </>
              )}
              {!sidebarOpen && item.id === "alerts" && openAlerts > 0 && (
                <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-cluvo-primary" />
              )}
            </NavLink>
          ))}
        </nav>

        <div className="border-t border-neutral-200 px-3 py-3">
          {sidebarOpen && (
            <div className="relative">
              <button
                onClick={() => setProfileOpen(!profileOpen)}
                className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm text-neutral-600 hover:bg-neutral-100"
              >
                <div className="flex h-8 w-8 items-center justify-center rounded-full bg-cluvo-primary/20 text-xs font-bold text-cluvo-primary">
                  {user?.email?.charAt(0).toUpperCase() || "A"}
                </div>
                <div className="flex-1 truncate text-left">
                  <p className="text-xs font-medium text-neutral-700">{user?.email}</p>
                  <p className="text-xs text-neutral-400">Admin</p>
                </div>
              </button>

              {profileOpen && (
                <div className="absolute bottom-full left-0 mb-2 w-full rounded-lg border border-neutral-200 bg-white shadow-lg">
                  <button
                    onClick={() => { signOut(); setProfileOpen(false) }}
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-red-600 hover:bg-red-50"
                  >
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
                    </svg>
                    Sign Out
                  </button>
                </div>
              )}
            </div>
          )}
          {!sidebarOpen && (
            <button
              onClick={toggleSidebar}
              className="flex w-full items-center justify-center rounded-lg px-3 py-2 text-neutral-500 hover:bg-neutral-100"
              title="Expand sidebar"
            >
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M13 5l7 7-7 7M5 5l7 7-7 7" />
              </svg>
            </button>
          )}
        </div>
      </aside>

      <main className={`min-w-0 flex-1 transition-all duration-300 ${isDesktop ? (railCollapsed ? "lg:pl-16" : "lg:pl-64") : "pl-0"}`}>
        <header className="flex h-16 items-center justify-between border-b border-neutral-200 bg-white px-4 sm:px-6">
          <div className="flex items-center gap-4">
            <button
              onClick={toggleSidebar}
              className="rounded-lg p-1.5 text-neutral-500 hover:bg-neutral-100 hover:text-neutral-700 lg:hidden"
            >
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
            <h2 className="text-lg font-semibold text-neutral-900 capitalize">{sectionName}</h2>
          </div>
          <div className="flex items-center gap-3">
            {!isDesktop && <BrandLogo height={20} />}
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-cluvo-primary/20 text-xs font-bold text-cluvo-primary">
              {user?.email?.charAt(0).toUpperCase() || "A"}
            </div>
          </div>
        </header>

        <div className="overflow-y-auto p-4 sm:p-6">
          <Outlet />
          {optionalEnv.publicSiteUrl && (
            <footer className="mt-8 flex items-center justify-center gap-4 border-t border-neutral-200 pt-4 text-xs text-neutral-400">
              <a href={`${optionalEnv.publicSiteUrl}/privacy`} target="_blank" rel="noreferrer" className="transition hover:text-neutral-600">
                Privacy Policy
              </a>
              <a href={`${optionalEnv.publicSiteUrl}/terms`} target="_blank" rel="noreferrer" className="transition hover:text-neutral-600">
                Terms of Service
              </a>
            </footer>
          )}
        </div>
      </main>
    </div>
  )
}
