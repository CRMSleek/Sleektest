import { expect, test } from "@playwright/test"
import { SignJWT } from "jose"

const actor = "00000000-0000-4000-8000-000000000101"
const messageId = "00000000-0000-4000-8000-000000000201"
const previewId = "00000000-0000-4000-8000-000000000301"

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test.describe(`follow-up review at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: viewport.width < 400 })

    test("previews imports and keeps review decisions after reload", async ({ page, context, baseURL }) => {
      const key = process.env.AUTH_SECRET || "synthetic-release-check-secret-32-bytes"
      const token = await new SignJWT({ userId: actor }).setProtectedHeader({ alg: "HS256" })
        .setExpirationTime("5m").sign(new TextEncoder().encode(key))
      await context.addCookies([{ name: "auth-token", value: token, url: baseURL! }])
      await page.route("**/api/auth/me", (route) => route.fulfill({ json: { user: { id: actor, name: "Test operator" } } }))
      await page.route("**/api/user/preferences", (route) => route.fulfill({ json: {} }))

      const proposals = ["Review Jordan's request", "Review Alex's request"].map((title, index) => ({
        id: `00000000-0000-4000-8000-00000000040${index}`, kind: "create_task", title, status: "proposed",
        revision: 1, managed: true, reasoning: "A selected message contains a request.",
        evidence: [{ recordType: "email", recordId: messageId, detail: "Pricing request", label: "Selected message" }],
        payload: { title, description: "Follow up on pricing", priority: "medium" },
        diff: { title, priority: "medium" },
      }))
      let failedDismiss = false
      await page.route("**/api/email/sent", (route) => route.fulfill({ json: { available: false } }))
      await page.route("**/api/crm/follow-up", (route) => route.fulfill({ json: {
        enabled: true, canExecute: true, pending: proposals.filter((item) => item.status === "proposed"),
        history: proposals.filter((item) => item.status !== "proposed"), unresolved: [], nextHistory: null,
      } }))
      await page.route("**/api/analytics/assistant", async (route) => {
        const body = route.request().postDataJSON()
        const entry = proposals.find((item) => item.id === body.proposalId)!
        expect(body.revision).toBe(entry.revision)
        expect(body.action).toBeUndefined()
        if (body.mode === "reject_action" && !failedDismiss) {
          failedDismiss = true
          return route.fulfill({ status: 503, json: { error: "Review unavailable" } })
        }
        if (body.mode === "save_action") {
          expect(body.edits.title).toBe("Send pricing details")
          entry.title = body.edits.title
          entry.diff.title = body.edits.title
        }
        if (body.mode === "execute_action") entry.status = "completed"
        if (body.mode === "reject_action") entry.status = "rejected"
        entry.revision++
        return route.fulfill({ json: { proposal: { ...entry,
          receipt: entry.status === "completed" ? { message: "CRM task created" } : undefined,
        } } })
      })
      let importCommitted = false
      await page.route("**/api/crm/import", (route) => {
        const request = route.request()
        if (request.method() === "GET") return route.fulfill({ json: { previews: [] } })
        if (request.headers()["content-type"].includes("multipart")) {
          return route.fulfill({ json: { id: previewId, contacts: [
            { row: 1, values: { name: "Jordan", email: "jordan@example.test" }, status: "create", candidateIds: [] },
          ], messages: [], empty: 0 } })
        }
        expect(request.postDataJSON()).toEqual({ previewId })
        importCommitted = true
        return route.fulfill({ json: { customers: { created: 1, updated: 0, errors: [] }, emails: { savedCount: 0 } } })
      })

      await page.goto("/dashboard")
      await expect(page.getByRole("heading", { name: "Needs follow-up" })).toBeVisible()
      await page.getByRole("button", { name: "Import data" }).click()
      await page.getByLabel("CRM data file").setInputFiles({
        name: "relationships.csv", mimeType: "text/csv", buffer: Buffer.from("name,email\nJordan,jordan@example.test\n"),
      })
      await page.getByRole("button", { name: "Preview file" }).click()
      await expect(page.getByText("Jordan · New relationship")).toBeVisible()
      expect(importCommitted).toBe(false)
      await page.getByRole("button", { name: "Commit import" }).click()
      await expect(page.getByRole("status").filter({ hasText: "1 added" })).toBeVisible()

      const jordan = page.getByRole("article").filter({ hasText: "Review Jordan" })
      await expect(jordan.getByRole("link", { name: /Source message/ })).toHaveAttribute("href", `/dashboard/email?source=${messageId}`)
      const edit = jordan.getByRole("button", { name: "Edit" })
      if (viewport.width < 400) await edit.tap()
      else await edit.press("Enter")
      await expect(page.getByRole("dialog")).toBeVisible()
      await page.getByLabel("Title", { exact: true }).fill("Send pricing details")
      await page.getByRole("button", { name: "Save edits" }).click()
      const updated = page.getByRole("article").filter({ hasText: "Send pricing details" })
      await updated.getByRole("button", { name: "Approve" }).click()
      await expect(updated.getByText("CRM task created")).toBeVisible()

      const alex = page.getByRole("article").filter({ hasText: "Review Alex" })
      await alex.getByRole("button", { name: "Dismiss" }).click()
      await expect(alex.getByRole("alert")).toHaveText("Review unavailable")
      await alex.getByRole("button", { name: "Dismiss" }).click()
      await expect(alex.getByText("Dismissed", { exact: true })).toBeVisible()
      await page.reload()
      await expect(updated.getByText("Completed", { exact: true })).toBeVisible()
      await expect(alex.getByText("Dismissed", { exact: true })).toBeVisible()
    })
  })
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test.describe(`page-two selection at ${viewport.width}px`, () => {
    test.use({ viewport })
    test("saves only on confirmation, retries a partial batch, and links a first-time sender", async ({ page, context, baseURL }) => {
      const key = process.env.AUTH_SECRET || "synthetic-release-check-secret-32-bytes"
      const token = await new SignJWT({ userId: actor }).setProtectedHeader({ alg: "HS256" })
        .setExpirationTime("5m").sign(new TextEncoder().encode(key))
      await context.addCookies([{ name: "auth-token", value: token, url: baseURL! }])
      await page.route("**/api/auth/me", (route) => route.fulfill({ json: { user: { id: actor, name: "Test operator" } } }))
      await page.route("**/api/user/preferences", (route) => route.fulfill({ json: {} }))
      await page.route("**/api/crm/import", (route) => route.fulfill({ json: { previews: [] } }))
      const first = { id: "mailbox.124", subject: "Status question", from: "Alex", date: "Dec 5" }
      const second = { id: "mailbox.123", subject: "Pricing request", from: "Jordan", date: "Dec 4" }
      let saveRequests = 0
      let linked = false
      let sentEnabled = false
      let sentChecks = 0
      const saved: string[] = []
      await page.route("**/api/email", (route) => {
        if (route.request().method() === "GET") return route.fulfill({ json: { OAuth: true } })
        const data = route.request().postDataJSON()
        expect(data.selection).toBeUndefined()
        return route.fulfill({ json: data.pageToken === "page-two"
          ? { emails: [second] } : { emails: [first], nextPageToken: "page-two" } })
      })
      await page.route("**/api/email/saved", (route) => {
        const request = route.request()
        if (request.method() === "GET") return route.fulfill({ json: { savedEmailIds: saved } })
        saveRequests++
        if (saveRequests === 1) {
          expect(request.postDataJSON()).toEqual({ selections: [first.id, second.id] })
          saved.push(second.id)
          return route.fulfill({ json: {
            saved: [second.id], checked: 1, attempted: 2, needsRelationship: 1,
            items: [{ selection: first.id, saved: false, error: "Temporary mailbox failure" }, { selection: second.id, saved: true }],
          } })
        }
        expect(request.postDataJSON()).toEqual({ selections: [first.id] })
        saved.push(first.id)
        return route.fulfill({ json: { saved: [first.id], checked: 1, needsRelationship: 0, items: [{ selection: first.id, saved: true }] } })
      })
      await page.route("**/api/email/relationships**", (route) => {
        if (route.request().method() === "GET") return route.fulfill({ json: { relationships: [], relationship: null } })
        expect(route.request().postDataJSON()).toEqual({ emailId: second.id, createPerson: true })
        linked = true
        return route.fulfill({ json: { success: true } })
      })
      await page.route("**/api/email/sent", (route) => {
        if (route.request().method() === "GET") return route.fulfill({ json: { available: true, enabled: sentEnabled } })
        const body = route.request().postDataJSON()
        if (body.check) {
          sentChecks++
          expect(sentEnabled).toBe(true)
          return route.fulfill({ json: { status: "unknown", matched: 0 } })
        }
        sentEnabled = body.enabled
        return route.fulfill({ json: { enabled: sentEnabled } })
      })
      await page.route("**/api/crm/follow-up", (route) => route.fulfill({ json: {
        enabled: true, canExecute: true, history: [], nextHistory: null,
        pending: linked ? [{
          id: "00000000-0000-4000-8000-000000000402", title: "Follow up with Jordan", kind: "create_task", status: "proposed",
          revision: 1, managed: true, evidence: [{ recordType: "email", recordId: messageId, detail: second.subject }], payload: {},
        }] : [],
        unresolved: linked ? [] : [{
          source_id: messageId, selection_id: second.id, sender_name: "Jordan", sender_email: "jordan@example.test",
          subject: second.subject, ambiguous: false,
        }],
      } }))

      await page.goto("/dashboard/email")
      await page.getByRole("checkbox", { name: "Select Status question" }).check()
      await page.getByRole("button", { name: "Load More" }).click()
      await page.getByRole("checkbox", { name: "Select Pricing request" }).check()
      await expect(page.getByText("2 of 25 selected")).toBeVisible()
      expect(saveRequests).toBe(0)
      await page.getByRole("button", { name: "Save selected messages" }).click()
      await expect(page.getByText("1 selected message checked. 1 needs a relationship.")).toBeVisible()
      await expect(page.getByRole("alert").filter({ hasText: "Temporary mailbox failure" })).toBeVisible()
      await page.getByRole("button", { name: "Retry failed messages (1)" }).click()
      await expect(page.getByText("1 selected message checked. 0 need a relationship.")).toBeVisible()
      await page.getByRole("link", { name: "Needs follow-up" }).click()
      await page.getByRole("button", { name: "Choose relationship" }).click()
      await page.getByLabel("Person for jordan@example.test").selectOption("new")
      expect(linked).toBe(false)
      await page.getByRole("button", { name: "Confirm relationship" }).click()
      await expect(page.getByRole("heading", { name: "Follow up with Jordan" })).toBeVisible()
      await expect(page.getByRole("heading", { name: "Needs a relationship" })).toHaveCount(0)
      const check = page.getByRole("button", { name: "Check Sent for replies" })
      await expect(check).toBeDisabled()
      const optIn = page.getByLabel("Allow header-only Sent checks for this mailbox")
      await optIn.click()
      await expect(optIn).toBeChecked()
      await check.click()
      await expect(page.getByText("Reply status is Unknown. You can still review the request.")).toBeVisible()
      await optIn.click()
      await expect(optIn).not.toBeChecked()
      await expect(check).toBeDisabled()
      expect(sentChecks).toBe(1)
    })
  })
}

test("the external MCP catalog excludes execution, sending, and automatic inbox tools", async ({ request }) => {
  const response = await request.get("/api/mcp/crm")
  expect(response.ok()).toBe(true)
  const data = await response.json()
  const names: string[] = data.tools.map((tool: { name: string }) => tool.name)
  expect(names).toContain("crm.prepare_relationship_change")
  expect(names.filter((name) => /execute|send_approved|auto_select|update_records|clean_records|import_rows|create_native_survey/.test(name))).toEqual([])
  const autoSelect = await request.post("/api/email/auto-select", { data: {} })
  expect(autoSelect.status()).toBe(410)
})
