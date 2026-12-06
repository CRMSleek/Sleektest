import { type NextRequest, NextResponse } from "next/server"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"
import { getCurrentUser } from "@/lib/supabase/auth"
import { MailSelectionError, readSelectedMessage, withInbox } from "@/lib/selected-mail"
import { saveEmailsForAnalysis } from "@/lib/email-analysis-selection"

// GET: Fetch saved email IDs for the current user
export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser(request)
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const source = request.nextUrl.searchParams.get("source")
    const selection = request.nextUrl.searchParams.get("selection")
    if (source || selection) {
      const { data, error } = await supabase.from("emails")
        .select("sender_name, sender_email, subject, date, content_text, content_html, gmail_message_id, rfc_message_id, recipient_to")
        .eq(source ? "id" : "gmail_message_id", source || selection!).eq("user_id", user.id).eq("explicitly_selected", true).maybeSingle()
      if (error || !data) return NextResponse.json({ error: "Source message unavailable" }, { status: 404 })
      return NextResponse.json({ message: data })
    }

    const { data: savedEmails, error } = await supabase
      .from('emails')
      .select('gmail_message_id')
      .eq('user_id', user.id).eq('explicitly_selected', true)

    if (error) {
      console.error("Error fetching saved emails:", error)
      return NextResponse.json({ error: "Failed to fetch saved emails" }, { status: 500 })
    }

    const savedEmailIds = savedEmails?.map(email => email.gmail_message_id) || []
    return NextResponse.json({ savedEmailIds }, { status: 200 })
  } catch (err: any) {
    console.error("Error in GET /api/email/saved:", err)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}

// POST: Save or delete emails
export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser(request)
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { selection, selections, emailIdsToDelete } = await request.json()
    const batch = selections !== undefined
    const ids: unknown = batch ? selections : selection === undefined ? [] : [selection]
    if ((batch && selection !== undefined) || !Array.isArray(ids) || (batch && !ids.length) ||
      ids.length > 25 || ids.some((id) => typeof id !== "string" || !id || id.length > 100)) {
      return NextResponse.json({ error: "Select between 1 and 25 valid messages" }, { status: 400 })
    }
    const uniqueIds: string[] = [...new Set(ids)]
    const results = { saved: [] as string[], deleted: [] as string[], errors: [] as string[] }
    const items: { selection: string; saved: boolean; error?: string }[] = []
    let needsRelationship = 0
    let queueUpdated = true

    if (uniqueIds.length) {
      try {
        await withInbox(request, async (client, prefix, mailboxKey) => {
          for (const id of uniqueIds) {
            try {
              const message = await readSelectedMessage(client, prefix, mailboxKey, id)
              const result = await saveEmailsForAnalysis(user, [message])
              if (!result.saved.length && !result.skipped) {
                throw new MailSelectionError(result.errors[0] || "Message has no usable content", result.errors.length ? 503 : 422)
              }
              results.saved.push(id)
              items.push({ selection: id, saved: true })
            } catch (error) {
              if (!batch) throw error
              items.push({ selection: id, saved: false, error: error instanceof MailSelectionError ? error.message : "Could not save this message" })
            }
          }
        })
      } catch (error) {
        if (!batch) throw error
        for (const id of uniqueIds.slice(items.length)) {
          items.push({ selection: id, saved: false, error: error instanceof MailSelectionError ? error.message : "Could not reach the inbox" })
        }
      }

      if (results.saved.length && user.business?.id && user.business.follow_up_pilot_enabled) {
        const { data, error } = await supabase.rpc("refresh_crm_follow_up", { p_business: user.business.id, p_actor: user.id })
        const saved = new Set(results.saved)
        queueUpdated = !error && Boolean(data)
        needsRelationship = data?.unresolved?.filter((item: { selection_id: string }) => saved.has(item.selection_id)).length || 0
      }
    }

    // Delete emails
    if (emailIdsToDelete && Array.isArray(emailIdsToDelete) && emailIdsToDelete.length > 0) {
      const { error: deleteError } = await supabase
        .from('emails')
        .delete()
        .eq('user_id', user.id)
        .in('gmail_message_id', emailIdsToDelete)

      if (deleteError) {
        console.error("Error deleting emails:", deleteError)
        results.errors.push(`Failed to delete some emails: ${deleteError.message}`)
      } else {
        results.deleted = emailIdsToDelete
      }
    }

    return NextResponse.json({ ...results, items, checked: results.saved.length, attempted: items.length, needsRelationship, queueUpdated }, { status: results.errors.length ? 500 : 200 })
  } catch (err: any) {
    if (err instanceof MailSelectionError) return NextResponse.json({ error: err.message }, { status: err.status })
    console.error("Error in POST /api/email/saved:", err)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}
