"use client"

import { useState, type FormEvent } from "react"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { CRMActionProposal } from "@/lib/crm-agent-tools"

const labels: Record<CRMActionProposal["status"], string> = {
  proposed: "Needs review",
  rejected: "Dismissed",
  completed: "Completed",
  stale: "Stale",
  failed: "Failed",
  delivered: "Delivered",
  delivery_unknown: "Delivery unknown",
  undone: "Undone",
}

type ReviewMode = "execute_action" | "save_action" | "reject_action" | "undo_action" | "record_delivery" | "record_unsent"

export function CRMReviewList({ proposals, canExecute, onChange, onHandled, disabled = false }: {
  proposals: CRMActionProposal[]
  canExecute: boolean
  onChange: (proposal: CRMActionProposal) => void
  onHandled?: (sourceId: string) => void
  disabled?: boolean
}) {
  const [editing, setEditing] = useState<CRMActionProposal | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ id: string; text: string; error?: boolean } | null>(null)

  async function review(proposal: CRMActionProposal, mode: ReviewMode, edits?: Record<string, string>) {
    setBusy(proposal.id)
    setFeedback(null)
    try {
      const response = await fetch("/api/analytics/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode, proposalId: proposal.id, revision: proposal.revision, edits }),
      })
      const data = await response.json()
      if (!response.ok || !data.proposal) throw new Error(data.error || "Review could not be saved")
      onChange(data.proposal)
      setEditing(null)
    } catch (error) {
      setFeedback({ id: proposal.id, text: error instanceof Error ? error.message : "Review could not be saved", error: true })
    } finally {
      setBusy(null)
    }
  }

  async function copyDraft(proposal: CRMActionProposal) {
    setBusy(proposal.id)
    try {
      const response = await fetch("/api/crm/draft-handoff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proposalId: proposal.id, revision: proposal.revision }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || "Draft could not be checked")
      await navigator.clipboard.writeText(`To: ${data.to}\nSubject: ${data.subject}\n\n${data.draft}`)
      setFeedback({ id: proposal.id, text: "Draft copied" })
    } catch (error) {
      setFeedback({ id: proposal.id, text: error instanceof Error ? error.message : "Could not copy draft", error: true })
    } finally {
      setBusy(null)
    }
  }

  function submitEdit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editing) return
    const edits = Object.fromEntries(Array.from(new FormData(event.currentTarget), ([key, value]) => [key, String(value)]))
    void review(editing, "save_action", edits)
  }

  return (
    <div className="space-y-3">
      {proposals.map((proposal) => {
        const pending = proposal.status === "proposed"
        const isEmail = proposal.kind === "send_email"
        const isTask = proposal.kind === "create_task"
        const isRelationship = proposal.kind === "update_relationship"
        const sourceId = proposal.evidence.find((source) => source.recordType === "email")?.recordId
        const actionable = disabled || busy !== null || !proposal.revision
        return (
          <article key={proposal.id} className="min-w-0 space-y-3 rounded-lg border bg-card p-4 text-sm">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <h3 className="min-w-0 break-words font-semibold">{proposal.title}</h3>
              <Badge variant="outline">{labels[proposal.status] || proposal.status}</Badge>
            </div>
            {proposal.reasoning && <p className="break-words text-muted-foreground">{proposal.reasoning}</p>}
            {proposal.evidence.map((source, index) => (
              <p key={index} className="break-words text-sm">
                {source.recordType === "email" && source.recordId ? (
                  <Link className="underline underline-offset-4" href={`/dashboard/email?source=${encodeURIComponent(source.recordId)}`}>Source message · {source.detail}</Link>
                ) : <span>{source.label} · {source.detail}</span>}
              </p>
            ))}
            {proposal.diff && Object.keys(proposal.diff).length > 0 && (
              <dl className="space-y-1 rounded-md bg-muted p-3 break-words">
                {Object.entries(proposal.diff).map(([field, value]) => (
                  <div key={field} className="flex flex-wrap gap-x-2">
                    <dt className="font-medium capitalize">{field}</dt>
                    <dd className="whitespace-pre-wrap break-all">{typeof value === "string" ? value : JSON.stringify(value)}</dd>
                  </div>
                ))}
              </dl>
            )}
            {proposal.draft && <div className="whitespace-pre-wrap break-words rounded-md bg-muted p-3">{proposal.draft}</div>}
            {pending && onHandled && sourceId && <p>Reply status · Unknown</p>}
            {proposal.receipt?.message && <p role="status">{proposal.receipt.message}</p>}
            {proposal.status === "delivery_unknown" && <p>Check your mail provider for the delivery outcome before sending another message.</p>}
            {feedback?.id === proposal.id && !editing && <p role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
            <div className="flex flex-wrap gap-2">
              {pending && (isTask || isRelationship || isEmail) && (
                <Button variant="outline" className="min-h-11" disabled={actionable} onClick={() => { setFeedback(null); setEditing(proposal) }}>Edit</Button>
              )}
              {pending && <Button variant="outline" className="min-h-11" disabled={actionable} onClick={() => void review(proposal, "reject_action")}>{proposal.kind === "create_task" ? "Dismiss" : "Reject"}</Button>}
              {pending && onHandled && sourceId && (
                <Button variant="outline" className="min-h-11" disabled={actionable} onClick={() => onHandled(sourceId)}>Mark handled outside SleekCRM</Button>
              )}
              {pending && proposal.managed && canExecute && (
                <Button className="min-h-11" disabled={actionable} onClick={() => void review(proposal, "execute_action")}>Approve</Button>
              )}
              {pending && isEmail && <Button className="min-h-11" disabled={actionable} onClick={() => void copyDraft(proposal)}>Copy draft</Button>}
              {proposal.status === "delivery_unknown" && (
                <details className="w-full space-y-2">
                  <summary className="min-h-11 cursor-pointer py-2">Record provider outcome</summary>
                  <p>Use the provider’s delivery records to confirm the outcome.</p>
                  <Button variant="outline" className="mr-2 min-h-11" disabled={actionable} onClick={() => void review(proposal, "record_delivery")}>Confirmed delivered</Button>
                  <Button variant="outline" className="min-h-11" disabled={actionable} onClick={() => void review(proposal, "record_unsent")}>Confirmed unsent</Button>
                </details>
              )}
              {proposal.status === "completed" && proposal.managed && canExecute && (
                <Button variant="outline" className="min-h-11" disabled={actionable} onClick={() => void review(proposal, "undo_action")}>Undo</Button>
              )}
            </div>
          </article>
        )
      })}
      <Dialog open={Boolean(editing)} onOpenChange={(open) => { if (!open && !busy) setEditing(null) }}>
        {editing && (
          <DialogContent className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-xl overflow-y-auto rounded-lg">
            <DialogHeader>
              <DialogTitle>Edit proposal</DialogTitle>
              <DialogDescription>Save the next revision for review.</DialogDescription>
            </DialogHeader>
            <form onSubmit={submitEdit} className="space-y-4">
              <label className="block space-y-1">Title<Input name="title" defaultValue={editing.title} maxLength={240} required /></label>
              {editing.kind === "create_task" && (
                <>
                  <label className="block space-y-1">Description<Textarea name="description" defaultValue={editing.payload.description} maxLength={6000} /></label>
                  <label className="block space-y-1">Priority
                    <select name="priority" defaultValue={editing.payload.priority || "medium"} className="block h-11 w-full rounded border bg-background px-2">
                      {["low", "medium", "high", "urgent"].map((priority) => <option key={priority} value={priority}>{priority}</option>)}
                    </select>
                  </label>
                </>
              )}
              {editing.kind === "update_relationship" && (
                <label className="block space-y-1">Relationship notes<Textarea name="notes" defaultValue={editing.payload.notes} maxLength={6000} /></label>
              )}
              {editing.kind === "send_email" && (
                <>
                  <label className="block space-y-1">Subject<Input name="subject" defaultValue={editing.payload.subject} maxLength={240} /></label>
                  <label className="block space-y-1">Draft<Textarea name="text" defaultValue={editing.draft} maxLength={6000} /></label>
                </>
              )}
              {feedback?.error && <p role="alert" className="text-destructive">{feedback.text}</p>}
              <DialogFooter>
                <Button type="button" variant="outline" disabled={Boolean(busy)} onClick={() => setEditing(null)}>Cancel</Button>
                <Button type="submit" disabled={Boolean(busy)}>Save edits</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}
