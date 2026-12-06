import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GET as getMe } from "@/app/api/auth/me/route"
import { GET as getPreferences } from "@/app/api/user/preferences/route"
import { findUserByEmail, generateToken } from "@/lib/supabase/auth"

const { user, business } = vi.hoisted(() => ({
  user: { id: "user-1", email: "user@example.test", name: "Test User" },
  business: { id: "business-1", name: "Test Business" },
}))

vi.mock("@/lib/supabase/server", async () => {
  const { createClient } = await import("@supabase/supabase-js")
  return {
    supabaseAdmin: createClient("https://db.example.test", "synthetic-key", {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input) => {
          const url = new URL(String(input))
          if (url.pathname === "/rest/v1/user_preferences") {
            return Response.json([{ theme: "light" }])
          }

          // PostgREST sees both ownership and the follow-up resolutions join table.
          if (url.searchParams.get("select") !== "*,businesses!user_id(*)") {
            return Response.json({ code: "PGRST201", message: "Ambiguous business relationship" }, { status: 300 })
          }

          return Response.json({ ...user, businesses: [business] })
        },
      },
    }),
  }
})

beforeEach(() => vi.stubEnv("AUTH_SECRET", "synthetic-auth-business-lookup-secret"))
afterEach(() => vi.unstubAllEnvs())

describe("business ownership during authentication", () => {
  it("loads the signed-in user and preferences with the app session cookie", async () => {
    const token = await generateToken(user.id)
    const headers = { cookie: `auth-token=${token}` }

    const me = await getMe(new NextRequest("http://localhost/api/auth/me", { headers }))
    expect(me.status).toBe(200)
    await expect(me.json()).resolves.toEqual({ user: { ...user, business } })

    const preferences = await getPreferences(new NextRequest("http://localhost/api/user/preferences", { headers }))
    expect(preferences.status).toBe(200)
    await expect(preferences.json()).resolves.toMatchObject({ theme: "light" })
  })

  it("loads the owned business when signing in by email", async () => {
    await expect(findUserByEmail(user.email)).resolves.toMatchObject({ ...user, business })
  })
})
