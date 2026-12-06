import { NextResponse } from "next/server"

export function POST() {
  return NextResponse.json({ error: "Select individual messages on the Email page to save them for analysis." }, { status: 410 })
}
