import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ImapFlow } from "imapflow"
import type { NextRequest } from "next/server"
import { readInboxHeaders, readSelectedMessage } from "@/lib/selected-mail"
import { matchSentReplies } from "@/lib/sent-replies"

const { createInboxClient } = vi.hoisted(() => ({ createInboxClient: vi.fn() }))
vi.mock("server-only", () => ({}))
vi.mock("@/lib/server-email-provider", () => ({ createInboxClient }))

const request = {} as NextRequest
const source = {
  id: "source-1",
  rfc_message_id: "<inquiry@example.test>",
  sender_email: "jordan@example.test",
  date: "2026-11-01T12:00:00Z",
}

function fakeMailbox() {
  let uids = [2, 6, 9, 10, 20]
  const client = {
    mailbox: { exists: uids.length, uidValidity: BigInt(1) },
    connect: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
    search: vi.fn(async () => uids),
    fetchAll: vi.fn(async (selected: number[], _query: object, _options: object) => selected.map((uid) => ({
      uid, envelope: { subject: `Message ${uid}` }, internalDate: new Date("2026-11-01"),
    }))),
    fetchOne: vi.fn(async () => false),
    download: vi.fn(),
  }
  createInboxClient.mockResolvedValue({ client, mailboxKey: "test-key", accountKey: ["imap.example.test", 993, "owner@example.test"] })
  return { client, updateUids: (next: number[]) => { uids = next; client.mailbox.exists = next.length } }
}

beforeEach(() => vi.clearAllMocks())

describe("INBOX selection boundary", () => {
  it("paginates by UID across arrivals and deletions using header queries only", async () => {
    const { client, updateUids } = fakeMailbox()
    const first = await readInboxHeaders(request, 2)
    expect(first.emails.map((message) => message.subject)).toEqual(["Message 20", "Message 10"])
    expect(first.hasMore).toBe(true)
    updateUids([2, 6, 20, 23])
    const second = await readInboxHeaders(request, 2, first.nextPageToken!)
    expect(second.emails.map((message) => message.subject)).toEqual(["Message 6", "Message 2"])
    expect(second.nextPageToken).toBeNull()
    for (const [, query, options] of client.fetchAll.mock.calls) {
      expect(query).toEqual({ envelope: true, uid: true, internalDate: true })
      expect(options).toEqual({ uid: true })
    }
    expect(client.download).not.toHaveBeenCalled()
  })

  it("rejects old cursors and selections when UID validity changes", async () => {
    const { client } = fakeMailbox()
    const first = await readInboxHeaders(request, 2)
    client.mailbox.uidValidity = BigInt(2)
    await expect(readInboxHeaders(request, 2, first.nextPageToken!)).rejects.toMatchObject({ status: 409 })
    const current = await readInboxHeaders(request, 2)
    await expect(readSelectedMessage(client as unknown as ImapFlow, current.emails[0].id.split(".")[0], "test-key", first.emails[0].id))
      .rejects.toMatchObject({ status: 409 })
    expect(client.fetchOne).not.toHaveBeenCalled()
    expect(client.download).not.toHaveBeenCalled()
  })
})

function sentClient(...messages: string[]) {
  return {
    list: vi.fn(async () => [{ path: "Sent", specialUse: "\\Sent", flags: new Set() }]),
    getMailboxLock: vi.fn(async () => ({ release: vi.fn() })),
    search: vi.fn(async () => messages.map((_, index) => index + 1)),
    fetchAll: vi.fn(async () => messages.map((headers) => ({ headers: Buffer.from(headers + "\r\n\r\n") }))),
    download: vi.fn(),
  }
}

describe("Sent reply evidence", () => {
  it("requires a newer message, an exact reference, and the requester's address", async () => {
    const client = sentClient(
      "To: Jordan <Jordan@example.test>\r\nDate: Tue, 3 Nov 2026 18:00:00 +0000\r\nReferences: <other@example.test>\r\n <inquiry@example.test>",
      "To: stranger@example.test\r\nDate: Wed, 4 Nov 2026 18:00:00 +0000\r\nIn-Reply-To: <inquiry@example.test>",
      "To: jordan@example.test\r\nDate: Sat, 31 Oct 2026 18:00:00 +0000\r\nIn-Reply-To: <inquiry@example.test>",
      "To: jordan@example.test\r\nDate: Wed, 4 Nov 2026 18:00:00 +0000\r\nIn-Reply-To: <prefix-inquiry@example.test>",
    )
    const matches = await matchSentReplies(client as unknown as ImapFlow, [source], async () => true)
    expect(matches).toEqual([{ source_id: source.id, replied_at: "2026-11-03T18:00:00.000Z" }])
    expect(client.fetchAll).toHaveBeenCalledWith([1, 2, 3, 4], {
      headers: ["date", "to", "cc", "bcc", "in-reply-to", "references"],
    }, { uid: true })
    expect(client.download).not.toHaveBeenCalled()
  })

  it("performs no mailbox reads when revoked and stops after revocation during discovery", async () => {
    const client = sentClient()
    await expect(matchSentReplies(client as unknown as ImapFlow, [source], async () => false)).resolves.toBeNull()
    expect(client.list).not.toHaveBeenCalled()
    const access = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
    await expect(matchSentReplies(client as unknown as ImapFlow, [source], access)).resolves.toBeNull()
    expect(client.list).toHaveBeenCalledTimes(1)
    expect(client.getMailboxLock).not.toHaveBeenCalled()
    expect(client.fetchAll).not.toHaveBeenCalled()
  })
})
