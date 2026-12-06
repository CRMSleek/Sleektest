import { type NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { getCurrentUser } from "@/lib/supabase/auth"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"
import { commitCRMImport, flattenInput, ImportError, parseCsv, parseXlsx, previewCRMImport } from "@/lib/crm-import"

export const runtime = "nodejs"

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser(request)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    if (!user.business?.id) return NextResponse.json({ error: "Workspace not found" }, { status: 404 })

    if (request.headers.get("content-type")?.includes("application/json")) {
      const { previewId } = await request.json()
      if (!z.string().uuid().safeParse(previewId).success) return NextResponse.json({ error: "Select an import preview" }, { status: 400 })
      return NextResponse.json(await commitCRMImport(user, previewId))
    }

    const file = (await request.formData()).get("file")
    if (!(file instanceof File) || file.size > 2 * 1024 * 1024) {
      return NextResponse.json({ error: "Select a CSV, JSON, XLS or XLSX file up to 2 MB" }, { status: 400 })
    }

    const buffer = await file.arrayBuffer()
    const name = file.name.toLowerCase()
    const text = new TextDecoder().decode(buffer)
    let rows
    if (name.endsWith(".json")) rows = flattenInput(JSON.parse(text))
    else if (name.endsWith(".xlsx") || name.endsWith(".xls")) rows = parseXlsx(buffer)
    else if (name.endsWith(".csv")) rows = parseCsv(text)
    else throw new ImportError("Unsupported file type", 400)

    return NextResponse.json(await previewCRMImport(user, rows))
  } catch (error) {
    if (error instanceof ImportError) return NextResponse.json({ error: error.message }, { status: error.status })
    if (error instanceof SyntaxError) return NextResponse.json({ error: "Import file could not be parsed" }, { status: 400 })
    return NextResponse.json({ error: "CRM import could not be processed" }, { status: 500 })
  }
}

export async function GET(request: NextRequest) {
  const user = await getCurrentUser(request)
  if (!user?.business?.id) return NextResponse.json({ error: "Workspace not found" }, { status: 404 })
  const previewId = request.nextUrl.searchParams.get("previewId")
  if (previewId && !z.string().uuid().safeParse(previewId).success) {
    return NextResponse.json({ error: "Invalid import preview" }, { status: 400 })
  }
  const query = supabase.from("crm_import_previews").select("id, plan, created_at")
    .eq("business_id", user.business.id).eq("user_id", user.id).is("receipt", null)
    .gt("expires_at", new Date().toISOString())
  if (previewId) {
    const { data, error } = await query.eq("id", previewId).maybeSingle()
    if (error || !data) return NextResponse.json({ error: "Import preview unavailable" }, { status: 404 })
    return NextResponse.json({
      id: data.id, contacts: data.plan.contacts, empty: data.plan.empty,
      messages: data.plan.messages.map((message: Record<string, unknown>) => ({
        subject: message.subject, from: message.sender_email, date: message.date,
      })),
    })
  }

  const { data, error } = await query.filter("plan->>agent", "eq", "true").order("created_at", { ascending: false }).limit(10)
  if (error) return NextResponse.json({ error: "Agent import previews could not be loaded" }, { status: 503 })
  return NextResponse.json({ previews: (data || []).map((row) => ({
    id: row.id, createdAt: row.created_at, rows: row.plan.contacts.length + row.plan.messages.length,
  })) })
}
