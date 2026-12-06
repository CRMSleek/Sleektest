"use client"

import { useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"

type Preview = {
  id: string
  contacts: Array<{
    row: number
    values: Record<string, string>
    previousValues?: Record<string, string>
    candidateIds: string[]
    status: "create" | "update" | "unchanged" | "ambiguous" | "duplicate"
  }>
  messages: Array<{ subject: string | null; from: string | null; date: string }>
  empty: number
}

const contactStatuses: Record<Preview["contacts"][number]["status"], string> = {
  create: "New relationship",
  update: "Update relationship",
  unchanged: "Already imported",
  ambiguous: "Needs contact review",
  duplicate: "Duplicate row",
}

export function CRMImportReview({ onImport }: { onImport: () => void }) {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [agentPreviews, setAgentPreviews] = useState<Array<{ id: string; createdAt: string; rows: number }>>([])
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState("")
  const [error, setError] = useState("")

  async function requestPreview(input?: FormData | string) {
    setError("")
    setBusy(true)
    try {
      const query = typeof input === "string" ? `?previewId=${encodeURIComponent(input)}` : ""
      const response = await fetch(`/api/crm/import${query}`, input instanceof FormData ? { method: "POST", body: input } : undefined)
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || "Could not load import preview")
      if (input) setPreview(data)
      else setAgentPreviews(data.previews)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load import preview")
    } finally {
      setBusy(false)
    }
  }

  async function commit() {
    if (!preview) return
    setError("")
    setBusy(true)
    try {
      const response = await fetch("/api/crm/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ previewId: preview.id }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || "Import could not be committed")
      setFeedback(`${result.customers.created} added, ${result.customers.updated} updated, ${result.emails.savedCount} messages saved, ${result.customers.errors.length} contacts need review.`)
      setOpen(false)
      setPreview(null)
      onImport()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import could not be committed")
    } finally {
      setBusy(false)
    }
  }

  function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void requestPreview(new FormData(event.currentTarget))
  }

  return (
    <>
      <Button variant="outline" className="min-h-11" onClick={() => {
        setFeedback("")
        setOpen(true)
        void requestPreview()
      }}>Import data</Button>
      {feedback && <p role="status" className="text-sm">{feedback}</p>}
      <Dialog open={open} onOpenChange={(next) => {
        if (busy) return
        setOpen(next)
        if (!next) setPreview(null)
      }}>
        <DialogContent className="max-h-[90dvh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-lg">
          <DialogHeader>
            <DialogTitle>{preview ? "Review import" : "Import CRM data"}</DialogTitle>
            <DialogDescription>{preview ? "Confirm the relationship changes and the messages to save for analysis." : "Choose a CSV, JSON, XLS, or XLSX file, or open an agent preview."}</DialogDescription>
          </DialogHeader>
          {!preview && (
            <>
              <form onSubmit={upload} className="space-y-3">
                <Input aria-label="CRM data file" name="file" type="file" accept=".csv,.json,.xls,.xlsx" required />
                <Button disabled={busy} type="submit">Preview file</Button>
              </form>
              {agentPreviews.map((item) => (
                <Button key={item.id} disabled={busy} variant="outline" onClick={() => void requestPreview(item.id)}>
                  Review agent import · {item.rows} rows · {new Date(item.createdAt).toLocaleTimeString()}
                </Button>
              ))}
            </>
          )}
          {preview && (
            <>
              <ul className="divide-y rounded-md border">
                {preview.contacts.map((item) => (
                  <li key={item.row} className="space-y-1 p-3 text-sm">
                    <p className="font-medium">{item.values.name} · {contactStatuses[item.status]}</p>
                    {Object.entries(item.values).map(([label, value]) => (
                      item.previousValues?.[label] === value ? null : (
                        <p key={label} className="break-words"><span className="capitalize">{label.replace(/_/g, " ")}</span> ·
                          {item.previousValues?.[label] ? <del className="mx-1 text-muted-foreground">{item.previousValues[label]}</del> : null} {value}
                        </p>
                      )
                    ))}
                    {item.status === "ambiguous" && <p>Row {item.row} will require manual review.</p>}
                  </li>
                ))}
                {preview.messages.map((item, index) => (
                  <li key={index} className="break-words p-3 text-sm">Save message · {item.subject || "(No subject)"} · {item.from}</li>
                ))}
              </ul>
              {preview.empty > 0 && <p className="text-sm">{preview.empty} empty or invalid rows will be skipped.</p>}
              <DialogFooter>
                <Button variant="outline" disabled={busy} onClick={() => setPreview(null)}>Back</Button>
                <Button disabled={busy || !(preview.contacts.length || preview.messages.length)} onClick={() => void commit()}>
                  {busy ? "Committing…" : "Commit import"}
                </Button>
              </DialogFooter>
            </>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </DialogContent>
      </Dialog>
    </>
  )
}
