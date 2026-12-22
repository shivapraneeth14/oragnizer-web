import { describe, it, expect, beforeEach } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import { http, HttpResponse } from "msw"
import { MemoryRouter } from "react-router-dom"
import DashboardPage from "./DashboardPage"
import { server } from "../test/setup"

const BASE_URL = "http://127.0.0.1:54321"

const seenHeadRequests: Array<{ table: string; select: string | null }> = []

function headCount(table: string, count: number) {
  return http.head(`${BASE_URL}/rest/v1/${table}`, ({ request }) => {
    const url = new URL(request.url)
    seenHeadRequests.push({ table, select: url.searchParams.get("select") })
    return new HttpResponse(null, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Range": `0-0/${count}`,
      },
    })
  })
}

describe("DashboardPage platform overview counts", () => {
  beforeEach(() => {
    seenHeadRequests.length = 0
  })

  it("loads total memberships using the real community_members.community_id column", async () => {
    server.use(
      headCount("communities", 5),
      headCount("profiles", 41),
      headCount("events", 35),
      headCount("community_members", 8),
    )

    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    )

    const membersCard = screen.getByText("Total Memberships").closest("div")!
    await waitFor(() => {
      expect(within(membersCard).getByText("8")).toBeInTheDocument()
    })

    const membersRequest = seenHeadRequests.find((r) => r.table === "community_members")
    expect(membersRequest).toEqual({ table: "community_members", select: "community_id" })
    expect(within(screen.getByText("Total Communities").closest("div")!).getByText("5")).toBeInTheDocument()
    expect(within(screen.getByText("Total Users").closest("div")!).getByText("41")).toBeInTheDocument()
    expect(within(screen.getByText("Total Events").closest("div")!).getByText("35")).toBeInTheDocument()
  })

  it("surfaces count query errors instead of silently showing 0", async () => {
    server.use(
      headCount("communities", 5),
      headCount("profiles", 41),
      headCount("events", 35),
      http.head(`${BASE_URL}/rest/v1/community_members`, () => {
        return new HttpResponse(
          JSON.stringify({ code: "42703", message: "column community_members.id does not exist" }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        )
      }),
    )

    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    )

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Some platform overview counts could not be loaded. Please refresh.",
    )
    const membersCard = screen.getByText("Total Memberships").closest("div")!
    await waitFor(() => {
      expect(within(membersCard).getByText("—")).toBeInTheDocument()
    })
    expect(within(membersCard).queryByText("0")).not.toBeInTheDocument()
    expect(within(screen.getByText("Total Communities").closest("div")!).getByText("5")).toBeInTheDocument()
  })
})
