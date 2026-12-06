"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import { CRMImportReview } from "@/components/dashboard/crm-import-review"
import { CRMReviewList } from "@/components/dashboard/crm-review-list"
import type { CRMActionProposal } from "@/lib/crm-agent-tools"

type Unresolved = {
  source_id: string
  selection_id: string
  subject: string | null
  sender_name: string | null
  sender_email: string
  ambiguous: boolean
}

type Queue = {
  enabled: boolean
  canExecute: boolean
  pending: CRMActionProposal[]
  history: CRMActionProposal[]
  unresolved: Unresolved[]
  nextHistory: string | null
}
type Person = { id: string; name: string; email: string }

async function post(url: string, body: object) {
  const response = await fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || "Could not save the change")
  return data
}

export function FollowUpQueue({ fallback }: { fallback: React.ReactNode }) {
  const [queue, setQueue] = useState<Queue | null>(null)
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [people, setPeople] = useState<Person[]>([])
  const [selection, setSelection] = useState<{ item: Unresolved; personId: string } | null>(null)
  const [sentAccess, setSentAccess] = useState<{ available: boolean; enabled: boolean } | null>(null)
  const [sentResult, setSentResult] = useState("")
  const load = useCallback(async (cursor?: string) => {
    setLoading(true)
    setError("")
    try {
      const response = await fetch(`/api/crm/follow-up${cursor ? `?history=${encodeURIComponent(cursor)}` : ""}`, { cache: "no-store" })
      const data: Queue & { error?: string } = await response.json()
      if (!response.ok) throw new Error(data.error || "Follow-up queue unavailable")
      setQueue((previous) => cursor && data.enabled && previous ? {
        ...data,
        history: [...new Map([...previous.history, ...data.history].map((item) => [item.id, item])).values()],
      } : data)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Follow-up queue unavailable")
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => { void load() }, [load])
  useEffect(() => {
    if (!queue?.enabled) return
    void (async () => {
      try {
        const response = await fetch("/api/email/sent", { cache: "no-store" })
        const data = await response.json()
        if (response.ok) setSentAccess(data)
        else setError(data.error || "Could not load Sent access")
      } catch {
        setError("Could not load Sent access")
      }
    })()
  }, [queue?.enabled])

  async function action(work: () => Promise<void>) {
    setBusy(true)
    setError("")
    try {
      await work()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the change")
    } finally {
      setBusy(false)
    }
  }

  async function choosePerson(item: Unresolved) {
    await action(async () => {
      const response = await fetch(`/api/email/relationships?forSender=${encodeURIComponent(item.sender_email)}`)
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || "Could not load people")
      setPeople(data.relationships)
      setSelection({ item, personId: "" })
    })
  }

  const markHandled = (sourceId: string) => void action(async () => {
    await post("/api/crm/follow-up", { sourceId })
    await load()
  })

  if (queue?.enabled === false) return fallback

  const pending = queue?.pending || []
  const history = queue?.history || []
  const unresolved = queue?.unresolved || []
  const onChange = (item: CRMActionProposal) => {
    setQueue((current) => {
      if (!current?.enabled) return current
      const pending = current.pending.map((proposal) => proposal.id === item.id ? item : proposal).filter((proposal) => proposal.status === "proposed")
      const history = current.history.filter((proposal) => proposal.id !== item.id)
      return { ...current, pending, history: item.status === "proposed" ? history : [item, ...history] }
    })
    if (item.status === "stale") void load()
  }

  return (
    <main className="min-h-dvh bg-white text-neutral-950 [font-family:'Helvetica_Neue',Helvetica,Arial,sans-serif]">
      <div className="mx-auto max-w-5xl space-y-7 px-4 py-8 sm:px-8 sm:py-12">
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-neutral-300 pb-5">
          <div>
            <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">Needs follow-up</h1>
            <p className="mt-2 text-neutral-700">Review requests from the inbox messages you selected.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="outline" className="min-h-11 text-[#002FA7]"><Link href="/dashboard/email">Select messages</Link></Button>
            <CRMImportReview onImport={() => void load()} />
            <Button variant="outline" className="min-h-11" disabled={loading || busy} onClick={() => void load()}>Refresh</Button>
          </div>
        </header>
        {loading && <p role="status">Loading follow-ups…</p>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {sentAccess && (sentAccess.available || sentAccess.enabled) && (
          <section className="space-y-2" aria-label="Sent reply checks">
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex min-h-11 items-center gap-2">
                <input type="checkbox" checked={sentAccess.enabled} disabled={busy || loading}
                  onChange={(event) => {
                    const enabled = event.target.checked
                    void action(async () => {
                      await post("/api/email/sent", { enabled })
                      setSentAccess({ ...sentAccess, enabled })
                      setSentResult("")
                      await load()
                    })
                  }} />
                Allow header-only Sent checks for this mailbox
              </label>
              <Button variant="outline" className="min-h-11" disabled={!sentAccess.enabled || !sentAccess.available || busy || loading} onClick={() => {
                void action(async () => {
                  setSentResult("")
                  const data = await post("/api/email/sent", { check: true })
                  setSentResult(data.status === "checked"
                    ? `${data.checked} selected requests checked. ${data.matched} matched a Sent reply.`
                    : "Reply status is Unknown. You can still review the request.")
                  await load()
                })
              }}>Check Sent for replies</Button>
            </div>
            {sentResult && <p role="status">{sentResult}</p>}
          </section>
        )}
        {!queue?.canExecute && queue?.enabled && <p role="status">Reviewed execution is paused for this workspace.</p>}
        {!pending.length && !loading && !error && (
          <p className="border-b border-neutral-300 pb-5 text-neutral-700">No follow-ups are awaiting review.</p>
        )}
        <CRMReviewList proposals={pending} onChange={onChange} onHandled={markHandled} disabled={busy} canExecute={queue?.canExecute === true} />
        {unresolved.length > 0 && (
          <section className="space-y-3 border-t border-neutral-300 pt-5" aria-label="Needs a relationship">
            <h2 className="text-xl font-semibold">Needs a relationship</h2>
            {unresolved.map((item) => (
              <article key={item.source_id} className="space-y-3 rounded-lg border p-4 text-sm">
                <h3 className="break-words font-semibold">{item.sender_name || item.sender_email}</h3>
                <p>{item.ambiguous ? "Multiple people match this sender." : "No person matches this sender."}</p>
                <p>Reply status · Unknown</p>
                <Link className="break-words underline" href={`/dashboard/email?source=${item.source_id}`}>
                  Source message · {item.subject || "(No subject)"}
                </Link>
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" className="min-h-11" disabled={busy || loading} onClick={() => void choosePerson(item)}>Choose relationship</Button>
                  <Button variant="outline" className="min-h-11" disabled={busy || loading} onClick={() => markHandled(item.source_id)}>Mark handled outside SleekCRM</Button>
                </div>
                {selection?.item.source_id === item.source_id && (
                  <form className="space-y-2" onSubmit={(event) => {
                    event.preventDefault()
                    void action(async () => {
                      await post("/api/email/relationships", {
                        emailId: item.selection_id,
                        ...(selection.personId === "new" ? { createPerson: true } : { relationshipId: selection.personId }),
                      })
                      setSelection(null)
                      await load()
                    })
                  }}>
                    <label className="block space-y-1">
                      <span>Person for {item.sender_email}</span>
                      <select className="block min-h-11 w-full rounded border bg-white px-2" required value={selection.personId}
                        onChange={(event) => setSelection({ item, personId: event.target.value })}>
                        <option value="">Choose a person</option>
                        {!item.ambiguous && <option value="new">Create a person from this sender</option>}
                        {people.map((person) => <option key={person.id} value={person.id}>{person.name} · {person.email}</option>)}
                      </select>
                    </label>
                    <div className="flex flex-wrap gap-2">
                      <Button type="submit" className="min-h-11" disabled={busy || !selection.personId}>Confirm relationship</Button>
                      <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => setSelection(null)}>Cancel</Button>
                    </div>
                  </form>
                )}
              </article>
            ))}
          </section>
        )}
        {history.length > 0 && (
          <section className="space-y-3 border-t border-neutral-300 pt-5" aria-label="Follow-up history">
            <h2 className="text-xl font-semibold">Review history</h2>
            <CRMReviewList proposals={history} onChange={onChange} canExecute={queue?.canExecute === true} />
            {queue?.nextHistory && <Button variant="outline" disabled={loading || busy} onClick={() => void load(queue.nextHistory!)}>Load older receipts</Button>}
          </section>
        )}
      </div>
    </main>
  )
}
