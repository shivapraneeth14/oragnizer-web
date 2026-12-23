import { describe, it, expect, vi, beforeEach } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import CancelEventConfirmDialog from "./cancel-event-confirm-dialog"
import CancellationProgressModal from "./cancellation-progress-modal"
import type { Event } from "shared"
import { server } from "../../test/setup"
import { http, HttpResponse } from "msw"

const BASE_URL = "http://127.0.0.1:54321"

describe("CancelEvent (Cancellation & Refund Processing Guard)", () => {
  const mockOnClose = vi.fn()
  const mockOnCancelled = vi.fn()

  const sampleEvent: Event = {
    id: "event_mock_123",
    community_id: "comm_mock_123",
    title: "Bangalore React Summit",
    description: "Annual conference",
    image_url: null,
    video_url: null,
    category: "tech",
    latitude: 12.9352,
    longitude: 77.6245,
    price: 500,
    capacity: 100,
    booked_count: 5,
    status: "published",
    created_by: "user_mock_123",
    start_date: new Date(Date.now() + 86400000).toISOString(),
    end_date: new Date(Date.now() + 90000000).toISOString(),
    location: "Koramangala, Bangalore",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    deleted_at: null,
    discussion_enabled: true,
    discussion_restricted: false,
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const show = (event = sampleEvent) =>
    render(<CancelEventConfirmDialog event={event} onClose={mockOnClose} onCancelled={mockOnCancelled} />)

  it("sends a request with the reason and explains that Chigzo decides", async () => {
    const user = userEvent.setup()
    let sent: unknown
    server.use(http.post(`${BASE_URL}/functions/v1/cancel-event`, async ({ request }) => {
      sent = await request.json()
      return HttpResponse.json({ success: true, status: "pending_approval", request_id: "r1" }, { status: 202 })
    }))
    show()
    expect(await screen.findByText(/unused ticket would be cancelled/i)).toBeInTheDocument()
    await user.type(screen.getByLabelText(/Reason/), "Venue flooded")
    await user.click(screen.getByRole("button", { name: "Send request" }))
    expect(await screen.findByRole("status")).toHaveTextContent(/sales are paused/i)
    expect(sent).toEqual({ event_id: "event_mock_123", reason: "Venue flooded" })
    expect(mockOnCancelled).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Done" }))
    expect(mockOnCancelled).toHaveBeenCalledTimes(1)
  })

  it("shows why a request was refused", async () => {
    const user = userEvent.setup()
    server.use(http.post(`${BASE_URL}/functions/v1/cancel-event`, () =>
      HttpResponse.json({ error: "This event has ended and can no longer be cancelled" }, { status: 400 })))
    show()
    await user.click(screen.getByRole("button", { name: "Send request" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("has ended")
  })

  it("deletes a draft and reports when nothing was deleted", async () => {
    const user = userEvent.setup()
    server.use(http.delete(`${BASE_URL}/rest/v1/events`, () => HttpResponse.json([])))
    show({ ...sampleEvent, status: "draft" })
    await user.click(screen.getByRole("button", { name: "Delete draft" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Only the community owner")
    server.use(http.delete(`${BASE_URL}/rest/v1/events`, () => HttpResponse.json([{ id: sampleEvent.id }])))
    await user.click(screen.getByRole("button", { name: "Delete draft" }))
    await waitFor(() => expect(mockOnCancelled).toHaveBeenCalledTimes(1))
  })

  it("CancellationProgressModal tracks progress and completes cancellation workflow", async () => {
    server.use(
      http.get(`${BASE_URL}/rest/v1/event_cancellation_jobs`, () => {
        return HttpResponse.json({
          id: "job_cancel_mock_123",
          event_id: "event_mock_123",
          status: "completed",
          total_refunds_eligible: 2,
          refunds_succeeded: 2,
          refunds_failed: 0,
          refunds_uncertain: 0,
          created_at: new Date().toISOString(),
          completed_at: new Date().toISOString(),
        })
      })
    )

    render(
      <CancellationProgressModal
        event={sampleEvent}
        jobId="job_cancel_mock_123"
        initialEligible={2}
        onClose={mockOnClose}
        onCompleted={mockOnCancelled}
      />
    )

    // Should indicate completed status
    await waitFor(() => {
      expect(screen.getByText("Completed")).toBeInTheDocument()
      expect(mockOnCancelled).toHaveBeenCalledTimes(1)
    })
  })
})
