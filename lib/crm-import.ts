import "server-only"
import { createHash } from "node:crypto"
import * as XLSX from "xlsx"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"
import { normalizeEmailForSave, type InboxEmailForAnalysis } from "@/lib/email-analysis-selection"
import type { UserContext } from "@/lib/crm-agent-tools"

type ImportCustomer = {
  name?: string
  email?: string
  phone?: string
  location?: string
  age?: number
  notes?: string
  relationship_type?: string
}

const CUSTOMER_TYPES = new Set(["customer", "lead", "partner", "vendor", "supplier", "contractor", "affiliate", "donor", "volunteer", "other"])

function clean(value: unknown) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : value == null ? "" : String(value).trim()
}

function pick(row: Record<string, any>, keys: string[]) {
  const normalized = Object.fromEntries(Object.entries(row).map(([key, value]) => [key.toLowerCase().replace(/[\s_-]+/g, ""), value]))
  for (const key of keys) {
    const value = normalized[key.toLowerCase().replace(/[\s_-]+/g, "")]
    if (value != null && clean(value)) return clean(value)
  }
  return ""
}

export function parseCsv(text: string) {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ""
  let quoted = false

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    const next = text[i + 1]
    if (char === '"' && quoted && next === '"') {
      cell += '"'
      i += 1
    } else if (char === '"') {
      quoted = !quoted
    } else if (char === "," && !quoted) {
      row.push(cell)
      cell = ""
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && next === "\n") i += 1
      row.push(cell)
      if (row.some((value) => value.trim())) rows.push(row)
      row = []
      cell = ""
    } else {
      cell += char
    }
  }

  row.push(cell)
  if (row.some((value) => value.trim())) rows.push(row)
  if (rows.length === 0) return []

  const headers = rows[0].map((header) => header.trim())
  return rows.slice(1).map((values) =>
    Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""])),
  )
}

export function parseXlsx(buffer: ArrayBuffer) {
  const workbook = XLSX.read(buffer, { type: "array" })
  return workbook.SheetNames.flatMap((sheetName) => {
    const sheet = workbook.Sheets[sheetName]
    return XLSX.utils.sheet_to_json<Record<string, any>>(sheet, { defval: "" }).map((row) => ({
      ...row,
      sheet: row.sheet || sheetName,
    }))
  })
}

export function flattenInput(input: any): any[] {
  if (Array.isArray(input)) return input
  if (Array.isArray(input?.customers) || Array.isArray(input?.emails)) {
    return [
      ...(input.customers || []).map((row: any) => ({ ...row, type: row.type || "customer" })),
      ...(input.emails || []).map((row: any) => ({ ...row, type: row.type || "email" })),
    ]
  }
  return []
}

function rowKind(row: Record<string, any>) {
  const explicit = pick(row, ["type", "record_type", "kind"]).toLowerCase()
  if (explicit.includes("email")) return "email"
  if (explicit.includes("customer") || explicit.includes("contact") || explicit.includes("lead")) return "customer"
  if (pick(row, ["subject", "from", "from_email", "sender", "sender_email"])) return "email"
  return "customer"
}

function toCustomer(row: Record<string, any>): ImportCustomer | null {
  const email = pick(row, ["email", "customer_email", "contact_email", "work_email"]).toLowerCase()
  const name = pick(row, ["name", "customer_name", "contact_name", "full_name", "company"])
  if (!email && !name) return null
  const relationship = pick(row, ["relationship_type", "relationship", "type", "status"]).toLowerCase()
  const age = Number(pick(row, ["age"]))
  return {
    name: name || email,
    email,
    phone: pick(row, ["phone", "phone_number", "mobile"]),
    location: pick(row, ["location", "city", "address", "region"]),
    age: Number.isFinite(age) && age > 0 ? age : undefined,
    notes: pick(row, ["notes", "note", "description", "summary"]),
    relationship_type: CUSTOMER_TYPES.has(relationship) ? relationship : undefined,
  }
}

function toEmail(row: Record<string, any>): InboxEmailForAnalysis | null {
  const fromEmail = pick(row, ["from_email", "sender_email", "email", "from"])
  const subject = pick(row, ["subject", "title"])
  const body = pick(row, ["body", "content", "message", "content_text", "text", "notes"])
  if (!fromEmail && !subject && !body) return null
  return {
    id: pick(row, ["id", "message_id", "gmail_message_id"]) ||
      `import-${createHash("sha256").update(JSON.stringify([fromEmail, subject, body, pick(row, ["date", "sent_at", "created_at", "timestamp"])] )).digest("hex")}`,
    threadId: pick(row, ["thread_id", "threadId"]) || null,
    from: pick(row, ["from", "sender", "from_name", "sender_name"]) || fromEmail,
    fromEmail,
    fromName: pick(row, ["from_name", "sender_name", "name"]),
    to: pick(row, ["to", "recipient", "recipient_to"]),
    cc: pick(row, ["cc", "recipient_cc"]),
    bcc: pick(row, ["bcc", "recipient_bcc"]),
    subject,
    dateFull: pick(row, ["date", "sent_at", "created_at", "timestamp"]) || "1970-01-01T00:00:00Z",
    contentText: body,
    html: pick(row, ["html", "content_html"]),
    content: body,
  }
}

export class ImportError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export async function previewCRMImport(user: UserContext, rows: unknown[], agent = false) {
  if (rows.length > 500) throw new ImportError("Import at most 500 rows at a time", 400)
  const contacts = []
  const messages = []
  let empty = 0
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      empty++
      continue
    }
    if (rowKind(row) === "email") {
      if (agent) throw new ImportError("Use manual file review or inbox selection to import messages", 400)
      const email = toEmail(row)
      if (email) messages.push(normalizeEmailForSave(email, user.id))
      else empty++
    } else {
      const contact = toCustomer(row)
      if (contact) contacts.push(Object.fromEntries(Object.entries(contact).filter(([, value]) => value !== "" && value !== undefined)))
      else empty++
    }
  }
  return callImport(user, { p_contacts: contacts, p_emails: messages, p_empty: empty, p_agent: agent })
}

export async function commitCRMImport(user: UserContext, previewId: string) {
  return callImport(user, { p_preview: previewId })
}

async function callImport(user: UserContext, args: Record<string, unknown>) {
  if (!user.business?.id) throw new ImportError("Workspace not found", 404)
  const { data, error } = await supabase.rpc("review_crm_import", { p_business: user.business.id, p_actor: user.id, ...args })
  if (error) throw error
  if (data.error) throw new ImportError(data.error, data.http)
  return data
}
