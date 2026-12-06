import { type NextRequest, NextResponse } from "next/server"
import { getCurrentUser } from "@/lib/supabase/auth"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"
import { createInboxClient } from "@/lib/server-email-provider"
import { matchSentReplies, type SentSource } from "@/lib/sent-replies"

export async function GET(request: NextRequest) {
  const user = await getCurrentUser(request)
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!user.business?.follow_up_pilot_enabled) return NextResponse.json({ available: false })
  const { mailboxKey } = await createInboxClient(request)
  if (!mailboxKey) return NextResponse.json({ available: false })
  const { data, error } = await supabase.from("follow_up_sent_access").select("grant_id")
    .eq("user_id", user.id).eq("mailbox_key", mailboxKey).maybeSingle()
  if (error) return NextResponse.json({ error: "Could not load Sent access" }, { status: 503 })
  return NextResponse.json({ available: user.business.follow_up_sent_checks_enabled, enabled: Boolean(data) })
}

export async function POST(request: NextRequest) {
  const started = Date.now()
  const user = await getCurrentUser(request)
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const business = user.business
  if (!business?.id) return NextResponse.json({ error: "Follow-up is disabled" }, { status: 403 })
  const body = await request.json().catch(() => null)
  const setAccess = typeof body?.enabled === "boolean"
  if (!setAccess && body?.check !== true) return NextResponse.json({ error: "Invalid Sent request" }, { status: 400 })
  const { client, mailboxKey } = await createInboxClient(request)
  if (!client) return NextResponse.json({ error: "Email is not configured" }, { status: 409 })

  if (setAccess) {
    const { data, error } = await supabase.rpc("set_follow_up_sent_access", {
      p_business: business.id, p_actor: user.id, p_mailbox: mailboxKey, p_enabled: body.enabled,
    })
    if (error) return NextResponse.json({ error: "Could not change Sent access" }, { status: 503 })
    if (!data) return NextResponse.json({ error: "Sent checks are disabled for this workspace" }, { status: 403 })
    return NextResponse.json({ enabled: body.enabled })
  }

  if (!business.follow_up_pilot_enabled || !business.follow_up_sent_checks_enabled) {
    return NextResponse.json({ error: "Sent checks are disabled for this workspace" }, { status: 403 })
  }
  const access = () => supabase.from("follow_up_sent_access").select("grant_id")
    .eq("user_id", user.id).eq("mailbox_key", mailboxKey).maybeSingle()
  const { data: grant, error: accessError } = await access()
  if (accessError) return NextResponse.json({ error: "Could not verify Sent access" }, { status: 503 })
  if (!grant) return NextResponse.json({ error: "Enable Sent checks for this mailbox first" }, { status: 403 })

  const { data: candidates, error: queryError } = await supabase.rpc("follow_up_candidates", {
    p_business: business.id, p_actor: user.id,
  })
  if (queryError) return NextResponse.json({ error: "Could not load selected requests" }, { status: 503 })
  const sources: SentSource[] = []
  const eligibleIds = new Set(candidates.map((item: { source_id: string }) => item.source_id))
  for (let offset = 0; ; offset += 250) {
    const { data, error } = await supabase.from("emails").select("id, rfc_message_id, sender_email, date")
      .eq("user_id", user.id).eq("mailbox_key", mailboxKey).eq("explicitly_selected", true)
      .not("rfc_message_id", "is", null).gte("date", new Date(Date.now() - 30 * 86400000).toISOString())
      .order("id").range(offset, offset + 249)
    if (error) return NextResponse.json({ error: "Could not load selected requests" }, { status: 503 })
    sources.push(...data.filter((item) => eligibleIds.has(item.id)))
    if (data.length < 250) break
  }
  if (!sources.length) return NextResponse.json({ status: "unknown", matched: 0 })
  const stillAllowed = async () => {
    const [{ data: currentGrant }, { data: workspace }] = await Promise.all([
      access(),
      supabase.from("businesses").select("follow_up_pilot_enabled, follow_up_sent_checks_enabled").eq("id", business.id).single(),
    ])
    return currentGrant?.grant_id === grant.grant_id && Boolean(workspace?.follow_up_pilot_enabled && workspace.follow_up_sent_checks_enabled)
  }

  try {
    if (!await stillAllowed()) return NextResponse.json({ status: "unknown", matched: 0 })
    await client.connect()
    const matches = await matchSentReplies(client, sources, stillAllowed)
    if (matches === null) throw new Error("Sent evidence unavailable")
    const { data, error } = await supabase.rpc("store_follow_up_sent_matches", {
      p_business: business.id, p_actor: user.id, p_mailbox: mailboxKey, p_grant: grant.grant_id, p_matches: matches,
    })
    if (error || !data) throw new Error("Sent evidence unavailable")
    console.info("follow_up.sent", { status: "checked", checked: sources.length, matched: matches.length, elapsedMs: Date.now() - started })
    return NextResponse.json({ status: "checked", checked: sources.length, matched: matches.length })
  } catch {
    console.info("follow_up.sent", { status: "unknown", elapsedMs: Date.now() - started })
    return NextResponse.json({ status: "unknown", matched: 0 })
  } finally {
    await client.logout().catch(() => client.close())
  }
}
