import "server-only"
import { createHash } from "node:crypto"
import type { ImapFlow } from "imapflow"
import type { NextRequest } from "next/server"
import { simpleParser } from "mailparser"
import { createInboxClient } from "@/lib/server-email-provider"

export class MailSelectionError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

const maxUid = 4294967295
const uidOf = (value: string) => /^\d{1,10}$/.test(value) && Number(value) > 0 && Number(value) <= maxUid

export async function withInbox<T>(request: NextRequest, read: (client: ImapFlow, prefix: string, mailboxKey: string) => Promise<T>) {
  const { client, accountKey, mailboxKey } = await createInboxClient(request)
  if (!client) throw new MailSelectionError("Email is not configured", 400)

  try {
    await client.connect()
    const lock = await client.getMailboxLock("INBOX", { readOnly: true })
    try {
      const mailbox = client.mailbox
      if (!mailbox) throw new MailSelectionError("Inbox is unavailable", 503)
      const prefix = createHash("sha256").update(JSON.stringify([accountKey, String(mailbox.uidValidity)])).digest("hex")
      return await read(client, prefix, mailboxKey)
    } finally {
      lock.release()
    }
  } finally {
    await client.logout().catch(() => client.close())
  }
}

export async function readSelectedMessage(client: ImapFlow, prefix: string, mailboxKey: string, selection: string) {
  const [selectedMailbox, uid, ...extra] = selection.split(".")
  if (selectedMailbox !== prefix || !uidOf(uid || "") || extra.length) {
    throw new MailSelectionError("The inbox changed. Reload and select the message again.", 409)
  }
  const msg = await client.fetchOne(uid, { size: true, internalDate: true }, { uid: true })
  if (!msg) throw new MailSelectionError("Selected message is no longer in the inbox", 404)
  if (!msg.size || msg.size > 10 * 1024 * 1024) throw new MailSelectionError("Selected message exceeds the 10 MB limit", 413)
  const { content } = await client.download(uid, undefined, { uid: true })
  const parsed = await simpleParser(content)
  const from = parsed.from?.value[0]
  const dateFull = new Date(parsed.date || msg.internalDate || Date.now()).toISOString()
  return {
    id: selection, threadId: (Array.isArray(parsed.references) ? parsed.references[0] : parsed.references) || parsed.inReplyTo || parsed.messageId || null,
    messageId: parsed.messageId || null, mailboxKey, from: from?.name || from?.address || "", fromName: from?.name || "", fromEmail: from?.address || "",
    subject: parsed.subject || "", to: parsed.to?.text || "", cc: parsed.cc?.text || "", bcc: parsed.bcc?.text || "",
    dateFull, date: new Date(dateFull).toDateString(), contentText: parsed.text || "",
    html: parsed.html || "", content: parsed.html || parsed.textAsHtml || parsed.text || "",
  }
}

export async function readInboxHeaders(request: NextRequest, limit: number, cursor?: string) {
  return withInbox(request, async (client, prefix) => {
    let before = maxUid + 1
    if (cursor) {
      const decoded = Buffer.from(cursor, "base64url")
      const [mailbox, uid, ...extra] = decoded.toString().split(".")
      if (decoded.toString("base64url") !== cursor || mailbox !== prefix || !uidOf(uid || "") || extra.length) {
        throw new MailSelectionError("The inbox changed. Reload the first page.", 409)
      }
      before = Number(uid)
    }
    if (!client.mailbox || !client.mailbox.exists || before <= 1) return { emails: [], nextPageToken: null, hasMore: false }

    // UID SEARCH returns identifiers only. A strict upper bound survives arrivals and expunges.
    const found = await client.search({ uid: `1:${before - 1}` }, { uid: true })
    if (found === false) throw new MailSelectionError("Inbox search is unavailable", 503)
    const uids = found.filter((uid) => uid < before).sort((a, b) => b - a)
    const emails = []
    for (let offset = 0; emails.length <= limit && offset < uids.length; offset += limit + 1) {
      const messages = await client.fetchAll(uids.slice(offset, offset + limit + 1), {
        envelope: true, uid: true, internalDate: true,
      }, { uid: true })
      for (const msg of messages.sort((a, b) => b.uid - a.uid)) {
        const from = msg.envelope?.from?.[0]
        const dateFull = new Date(msg.envelope?.date || msg.internalDate || Date.now()).toISOString()
        emails.push({
          uid: msg.uid, id: `${prefix}.${msg.uid}`, from: from?.name || from?.address || "",
          subject: msg.envelope?.subject || "", dateFull, date: new Date(dateFull).toDateString(),
        })
      }
    }
    const page = emails.slice(0, limit)
    const hasMore = emails.length > limit
    return {
      emails: page.map(({ uid, ...message }) => message),
      nextPageToken: hasMore ? Buffer.from(`${prefix}.${page[page.length - 1].uid}`).toString("base64url") : null,
      hasMore,
    }
  })
}
