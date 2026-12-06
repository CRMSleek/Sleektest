import { type NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { getCurrentUser } from "@/lib/supabase/auth"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"

const selectionSchema = z.object({ proposalId: z.string().uuid(), revision: z.number().int().positive() })

export async function POST(request: NextRequest) {
  const user = await getCurrentUser(request)
  if (!user?.business?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  const selection = selectionSchema.safeParse(await request.json().catch(() => null))
  if (!selection.success) return NextResponse.json({ error: "Select a saved draft revision" }, { status: 400 })

  const businessId = user.business.id
  const { data: proposal, error } = await supabase.from("crm_ai_action_approvals")
    .select("payload, revision, status").eq("business_id", businessId).eq("user_id", user.id)
    .eq("id", selection.data.proposalId).eq("action_kind", "send_email").maybeSingle()
  if (error) return NextResponse.json({ error: "Draft could not be checked" }, { status: 503 })
  if (!proposal) return NextResponse.json({ error: "Draft was not found" }, { status: 404 })
  if (proposal.revision !== selection.data.revision || proposal.status !== "pending") {
    return NextResponse.json({ error: "Draft is no longer current. Reload the review." }, { status: 409 })
  }

  const recipient = z.string().email().safeParse(proposal.payload?.to?.[0]?.email)
  const customerId = z.string().uuid().safeParse(proposal.payload?.customerId)
  const recordId = z.string().uuid().safeParse(proposal.payload?.recordId)
  if (!recipient.success || (!customerId.success && !recordId.success) || proposal.payload.to.length !== 1) {
    return NextResponse.json({ error: "Draft requires one verified recipient" }, { status: 409 })
  }

  const businessIdFilter = { recordId: recordId.success ? recordId.data : null, customerId: customerId.success ? customerId.data : null }
  const { data: check, error: checkError } = await supabase.rpc("verify_crm_draft_recipient", {
    p_business: businessId, p_actor: user.id, p_record: businessIdFilter.recordId,
    p_customer: businessIdFilter.customerId, p_recipient: recipient.data,
  })
  if (checkError) return NextResponse.json({ error: "Recipient and suppression checks are unavailable" }, { status: 503 })
  if (check !== true) return NextResponse.json({ error: "The recipient has changed or is suppressed" }, { status: 409 })

  return NextResponse.json({ to: recipient.data, subject: proposal.payload.subject || "", draft: proposal.payload.text ?? proposal.payload.draft ?? "" })
}
