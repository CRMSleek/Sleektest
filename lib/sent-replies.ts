import "server-only"
import type { ImapFlow } from "imapflow"
import { simpleParser } from "mailparser"

type MailAddress = { address?: string; group?: MailAddress[] }

export type SentSource = { id: string; rfc_message_id: string; sender_email: string; date: string }

export async function matchSentReplies(client: ImapFlow, sources: SentSource[], stillAllowed: () => Promise<boolean>) {
  if (!sources.length) return []
  if (!await stillAllowed()) return null
  const sent = (await client.list()).find((folder) => folder.specialUse === "\\Sent" && !folder.flags.has("\\Noselect"))
  if (!sent || !await stillAllowed()) return null

  const byMessageId = new Map<string, SentSource[]>()
  for (const source of sources) {
    if (!/^<[^<>\s]+@[^<>\s]+>$/.test(source.rfc_message_id)) continue
    const group = byMessageId.get(source.rfc_message_id) || []
    group.push(source)
    byMessageId.set(source.rfc_message_id, group)
  }
  if (!byMessageId.size) return []
  const lock = await client.getMailboxLock(sent.path, { readOnly: true })
  try {
    if (!await stillAllowed()) return null
    // IMAP date searches are calendar-day based. Give the search a day of slack and compare full timestamps below.
    const since = new Date(sources.reduce((earliest, source) => Math.min(earliest, Date.parse(source.date)), Date.now()) - 86400000)
    const uids = await client.search({ sentSince: since }, { uid: true })
    if (uids === false || uids.length > 2000) return null

    const matches = new Map<string, Date>()
    for (let offset = 0; offset < uids.length; offset += 100) {
      if (!await stillAllowed()) return null
      for (const message of await client.fetchAll(uids.slice(offset, offset + 100), {
        headers: ["date", "to", "cc", "bcc", "in-reply-to", "references"],
      }, { uid: true })) {
        if (!message.headers) continue
        const parsed = await simpleParser(message.headers)
        if (!parsed.date) continue
        const addressedTo = [parsed.to, parsed.cc, parsed.bcc].flat().flatMap((header) =>
          header?.value.flatMap((address: MailAddress) => address.group || [address])
            .map((address: MailAddress) => address.address?.trim().toLowerCase()) || [])
        const references = [parsed.inReplyTo, parsed.references].flat().flatMap((value) => value?.match(/<[^<>\s]+@[^<>\s]+>/g) || [])
        for (const id of new Set(references)) {
          for (const source of byMessageId.get(id) || []) {
            if (parsed.date.getTime() <= Date.parse(source.date) || !addressedTo.includes(source.sender_email.trim().toLowerCase())) continue
            const previous = matches.get(source.id)
            if (!previous || parsed.date > previous) matches.set(source.id, parsed.date)
          }
        }
      }
    }
    return [...matches].map(([source_id, repliedAt]) => ({ source_id, replied_at: repliedAt.toISOString() }))
  } finally {
    lock.release()
  }
}
