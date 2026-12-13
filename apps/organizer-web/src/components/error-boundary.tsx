import { Component, type ErrorInfo, type ReactNode } from "react"

interface Props {
  children: ReactNode
  fallback?: ReactNode
}

interface State {
  hasError: boolean
  error: Error | null
}

export default class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props)
    this.state = { hasError: false, error: null }
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("ErrorBoundary caught:", error, errorInfo)
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) return this.props.fallback

      return (
        <div className="flex min-h-dvh items-center justify-center bg-neutral-50 p-8">
          <div className="chigzo-card chigzo-card-shadow w-full max-w-md p-8 text-center">
            <svg className="mx-auto h-12 w-12 text-neutral-300" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
            </svg>
            <h2 className="mt-4 font-display text-lg font-bold tracking-[-0.03em] text-cluvo-primary">Something went wrong</h2>
            <p className="mt-2 text-sm text-neutral-500">Please refresh the page and try again.</p>
            <button
              onClick={() => window.location.reload()}
              className="mt-6 chigzo-btn chigzo-btn-primary"
            >
              Refresh this page
            </button>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}
