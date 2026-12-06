import { type NextRequest, NextResponse } from "next/server"
import { getCurrentUser } from "@/lib/supabase/auth"
import { getEmailProviderReadiness } from "@/lib/server-email-provider"
import { MailSelectionError, readInboxHeaders } from "@/lib/selected-mail"

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser(request)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const { maxResults, pageToken, selection } = await request.json()
    if (selection !== undefined || (pageToken !== undefined && (typeof pageToken !== "string" || !pageToken || pageToken.length > 110))) {
      return NextResponse.json({ error: "Invalid inbox listing request" }, { status: 400 })
    }
    const limit = Math.min(50, Math.max(1, Math.trunc(Number(maxResults)) || 10))
    return NextResponse.json(await readInboxHeaders(request, limit, pageToken))
  } catch (error) {
    if (error instanceof MailSelectionError) return NextResponse.json({ error: error.message }, { status: error.status })
    return NextResponse.json({ error: "Failed to read inbox" }, { status: 500 })
  }
}

export async function GET(request: NextRequest) {
  try {
    const readiness = await getEmailProviderReadiness(request)
    return NextResponse.json({ OAuth: readiness.ready, readiness }, { status: 200 })
  } catch (e) {
    console.error("Failed to fetch email configuration status:", e)
    return NextResponse.json({ error: "Failed to fetch email configuration status" }, { status: 500 })
  }
}
