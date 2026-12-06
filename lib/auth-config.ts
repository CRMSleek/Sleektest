import GoogleProvider from "next-auth/providers/google"
import { supabaseAdmin as supabase } from "./supabase/server"
import { findUserByEmail } from "./supabase/auth"
import { getAuthSecret, getGoogleOAuthConfig } from "@/lib/env/server"

const googleOAuth = getGoogleOAuthConfig()

export const authOptions = {
  providers: googleOAuth ? [
    GoogleProvider({
      clientId: googleOAuth.clientId,
      clientSecret: googleOAuth.clientSecret,
      authorization: {
        params: {
          scope: [
            "openid",
            "email",
            "profile",
            "https://www.googleapis.com/auth/gmail.send",
            "https://www.googleapis.com/auth/gmail.readonly",
          ].join(" "),
          access_type: "offline",
          prompt: "consent",
        },
      },
    }),
  ] : [],
  callbacks: {
    async signIn({ user, account, profile }: any) {
      if (account?.provider === "google") {
        try {
          // Check if user exists
          const { data: existingUser } = await supabase
            .from('users')
            .select('*')
            .eq('email', user.email)
            .single()

          if (!existingUser) {
            const { data: newUser, error } = await supabase
              .from('users')
              .insert({
                email: user.email!,
                name: user.name,
                google_id: profile?.sub,
                password: null,
              })
              .select()
              .single()

            if (error) return false

            await supabase
              .from('businesses')
              .insert({ name: `${user.name}'s Business`, user_id: newUser.id })
          }
        } catch (err) {
          console.error(err)
          return false
        }
      }
      return true
    },
    async jwt({ token, user, account }: any) {
      // Store Google tokens
      if (account?.provider === "google") {
        token.accessToken = account.access_token
        token.refreshToken = account.refresh_token
      }

      // Add custom Supabase user info
      if (user?.email) {
        const dbUser = await findUserByEmail(user.email)

        if (dbUser) {
          token.userId = dbUser.id
          token.business = dbUser.business
        }
      }

      return token
    },
    async session({ session, token }: any) {
      session.user.id = token.userId as string
      session.user.business = token.business
      return session
    },
  },
  pages: { signIn: "/login", signUp: "/register" },
  session: { strategy: "jwt" },
  secret: getAuthSecret(),
}
