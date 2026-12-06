import { defineConfig, devices } from "@playwright/test"

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  use: {
    baseURL: "http://127.0.0.1:3000",
    trace: "retain-on-failure",
  },
  webServer: {
    command: process.env.PLAYWRIGHT_PRODUCTION_BUILD === "1" ? "npm start" : "npm run dev",
    env: {
      AUTH_URL: "http://127.0.0.1:3000",
      AUTH_SECRET: process.env.AUTH_SECRET || "synthetic-release-check-secret-32-bytes",
      NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:1",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "synthetic-anon",
      SUPABASE_SERVICE_ROLE_KEY: "synthetic-service",
    },
    url: "http://127.0.0.1:3000",
    reuseExistingServer: true,
    timeout: 120_000,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
})
