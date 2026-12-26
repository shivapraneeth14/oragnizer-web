import { lazy, Suspense } from "react"
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom"
import { AuthProvider } from "./auth-context"
import { AccessProvider } from "./access-context"
import LandingPage from "./pages/landing"
import PrivacyPolicyPage from "./pages/privacy-policy"
import TermsPage from "./pages/terms"
import DataDeletionPage from "./pages/data-deletion"
import ProtectedRoute from "./components/protected-route"
import ErrorBoundary from "./components/error-boundary"
import { PageLoader } from "./components/loaders"

const DashboardPage = lazy(() => import("./pages/dashboard"))

export default function App() {
  return (
    <BrowserRouter>
      <ErrorBoundary>
      <AuthProvider>
        <Routes>
          <Route path="/" element={<LandingPage />} />
          <Route path="/privacy" element={<PrivacyPolicyPage />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/data-deletion" element={<DataDeletionPage />} />
          <Route
            path="/dashboard/*"
            element={
              <ProtectedRoute>
                <AccessProvider>
                  <Suspense fallback={<PageLoader label="Loading your dashboard..." />}>
                    <DashboardPage />
                  </Suspense>
                </AccessProvider>
              </ProtectedRoute>
            }
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AuthProvider>
      </ErrorBoundary>
    </BrowserRouter>
  )
}
