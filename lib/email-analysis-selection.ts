import { nanoid } from "nanoid"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"

type UserContext = {
  id: string
  business?: { id?: string | null; follow_up_pilot_enabled?: boolean } | null
}

export type InboxEmailForAnalysis = {
  id: string
  messageId?: string | null
  mailboxKey?: string | null
  threadId?: string | null
  from?: string
  fromEmail?: string
  fromName?: string
  to?: string
  cc?: string
  bcc?: string
  subject?: string
  dateFull?: string
  contentText?: string
  html?: string
  content?: string
}

function safeText(value: unknown) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : ""
}

export function normalizeEmailForSave(email: InboxEmailForAnalysis, userId: string) {
  const messageId = safeText(email.id) || `import-${nanoid()}`
  const date = email.dateFull ? new Date(email.dateFull) : new Date()
  return {
    user_id: userId,
    explicitly_selected: true,
    gmail_message_id: messageId,
    thread_id: email.threadId || null,
    rfc_message_id: email.messageId || null,
    mailbox_key: email.mailboxKey || null,
    follow_up_key: email.mailboxKey && email.messageId && /^<[^<>\s]+@[^<>\s]+>$/.test(email.messageId)
      ? `${email.mailboxKey}:${email.messageId}` : null,
    sender_name: safeText(email.fromName) || null,
    sender_email: safeText(email.fromEmail || email.from),
    recipient_to: safeText(email.to) || null,
    recipient_cc: safeText(email.cc) || null,
    recipient_bcc: safeText(email.bcc) || null,
    subject: safeText(email.subject) || null,
    date: Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString(),
    content_text: (email.contentText || "").replace(/\r\n?/g, "\n").trim() || null,
    content_html: safeText(email.html) || safeText(email.content) || null,
  }
}

export async function saveEmailsForAnalysis(user: UserContext, emails: InboxEmailForAnalysis[]) {
  const normalized = emails
    .map((email) => normalizeEmailForSave(email, user.id))
    .filter((email) => email.sender_email || email.subject || email.content_text)

  if (normalized.length === 0) return { saved: [] as string[], skipped: 0, errors: [] as string[] }

  const { data: inserted, error } = await supabase.from("emails")
    .upsert(normalized, { onConflict: "user_id,gmail_message_id", ignoreDuplicates: true })
    .select("gmail_message_id")
  if (error) return { saved: [], skipped: 0, errors: ["Could not save selected messages"] }

  const saved = (inserted || []).map((email) => email.gmail_message_id)
  const insertedIds = new Set(saved)
  const existing = normalized.filter((email) => !insertedIds.has(email.gmail_message_id))
  for (const { user_id, gmail_message_id, follow_up_key, ...evidence } of existing) {
    const { error } = await supabase.from("emails").update(evidence)
      .eq("user_id", user_id).eq("gmail_message_id", gmail_message_id).is("mailbox_key", null)
    if (error) return { saved, skipped: 0, errors: ["Could not confirm message selection"] }
  }
  if (!user.business?.follow_up_pilot_enabled) {
    await autoCreateCustomersFromEmails(user, normalized.filter((email) => insertedIds.has(email.gmail_message_id)))
  }
  return { saved, skipped: existing.length, errors: [] as string[] }
}

async function autoCreateCustomersFromEmails(user: UserContext, emails: ReturnType<typeof normalizeEmailForSave>[]) {
  const businessId = user.business?.id
  if (!businessId || emails.length === 0) return

  for (const email of emails) {
    const senderEmail = safeText(email.sender_email).toLowerCase()
    if (!senderEmail || /(no-?reply|newsletter|notification|mailer|calendar)/i.test(senderEmail)) continue

    const senderName = safeText(email.sender_name) || senderEmail
    const { data: existing } = await supabase
      .from("customers")
      .select("id, name, data")
      .eq("business_id", businessId)
      .eq("email", senderEmail)
      .maybeSingle()

    let customerId = existing?.id as string | undefined
    if (customerId && existing) {
      const data = existing.data && typeof existing.data === "object" ? existing.data : {}
      await supabase
        .from("customers")
        .update({
          name: safeText(existing.name) || senderName,
          data: { ...data, last_saved_email_subject: email.subject, last_saved_email_at: email.date },
          updated_at: new Date().toISOString(),
        })
        .eq("business_id", businessId)
        .eq("id", customerId)
    } else {
      const { data: created } = await supabase
        .from("customers")
        .insert({
          business_id: businessId,
          name: senderName,
          email: senderEmail,
          relationship_type: "customer",
          data: {
            source: "saved_email",
            first_saved_email_subject: email.subject,
            first_saved_email_at: email.date,
          },
        })
        .select("id")
        .single()
      customerId = created?.id
    }

    if (!customerId) continue
    const { data: existingMapping } = await supabase
      .from("email_relationship_mappings")
      .select("id")
      .eq("user_id", user.id)
      .eq("email_id", email.gmail_message_id)
      .maybeSingle()

    if (!existingMapping) {
      await supabase.from("email_relationship_mappings").insert({
        id: nanoid(),
        user_id: user.id,
        email_id: email.gmail_message_id,
        relationship_id: customerId,
      })
    }
  }
}
