import { type NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { getCurrentUser } from "@/lib/supabase/auth"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"
import { serializeProposal } from "@/lib/crm-review"

const historyCursor = z.tuple([z.string().datetime({ offset: true }), z.string().uuid()])

export async function GET(request: NextRequest) {
  const started = Date.now()
  const user = await getCurrentUser(request)
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!user.business?.id || !user.business.follow_up_pilot_enabled) return NextResponse.json({ enabled: false })

  const token = request.nextUrl.searchParams.get("history")
  let before: [string, string] | undefined
  if (token) {
    try {
      if (token.length > 140) throw new Error()
      before = historyCursor.parse(JSON.parse(Buffer.from(token, "base64url").toString()))
    } catch {
      return NextResponse.json({ error: "Invalid history cursor" }, { status: 400 })
    }
  }

  const { data, error } = await supabase.rpc("refresh_crm_follow_up", {
    p_business: user.business.id, p_actor: user.id, p_before: before?.[0] ?? null, p_before_id: before?.[1] ?? null,
  })
  if (error) return NextResponse.json({ error: "Could not load the follow-up queue" }, { status: 503 })
  if (!data) return NextResponse.json({ enabled: false })
  const history = data.history.slice(0, 25)
  const last = history.at(-1)
  console.info("follow_up.queue", { pending: data.pending.length, unresolved: data.unresolved.length, elapsedMs: Date.now() - started })
  return NextResponse.json({
    enabled: true, pending: data.pending.map(serializeProposal), history: history.map(serializeProposal),
    unresolved: data.unresolved,
    nextHistory: data.history.length > history.length ? Buffer.from(JSON.stringify([last.updated_at, last.id])).toString("base64url") : null,
    canExecute: user.business.reviewed_crm_writes_enabled === true,
  })
}

export async function POST(request: NextRequest) {
  const user = await getCurrentUser(request)
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!user.business?.id || !user.business.follow_up_pilot_enabled) return NextResponse.json({ error: "Follow-up is disabled" }, { status: 403 })
  const body = await request.json().catch(() => null)
  const source = z.string().uuid().safeParse(body?.sourceId)
  if (!source.success) return NextResponse.json({ error: "Select a valid source request" }, { status: 400 })
  const { data, error } = await supabase.rpc("resolve_crm_follow_up", {
    p_business: user.business.id, p_actor: user.id, p_source: source.data,
  })
  if (error) return NextResponse.json({ error: "Could not resolve the request" }, { status: 503 })
  if (!data) return NextResponse.json({ error: "The request changed. Refresh the queue." }, { status: 409 })
  return NextResponse.json({ success: true })
}
