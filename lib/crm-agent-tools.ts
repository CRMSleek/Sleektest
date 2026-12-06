import { createHash } from "crypto"
import { z } from "zod"
import { previewCRMImport } from "@/lib/crm-import"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"
import { getIntegrationSummary } from "@/lib/crm-platform"
import { proposedDiffForAction, riskTierForAction } from "@/lib/crm-agent-risk"
import { getEmailProviderReadiness } from "@/lib/server-email-provider"
import { serializeProposal } from "@/lib/crm-review"
import type { NextRequest } from "next/server"

export type UserContext = {
  id: string
  name?: string | null
  email?: string | null
  business?: {
    id?: string | null
    name?: string | null
    reviewed_crm_writes_enabled?: boolean
    follow_up_pilot_enabled?: boolean
  } | null
}

export type ToolStatus = {
  id: string
  label: string
  status: "running" | "complete" | "cached" | "error"
  detail: string
}

export type EvidenceItem = {
  label: string
  detail: string
  recordType?:
    | "customer"
    | "survey"
    | "survey_response"
    | "email"
    | "analysis"
    | "crm_record"
    | "donation"
    | "event"
    | "automation"
    | "report"
    | "integration"
  recordId?: string
}

export type AnalysisType =
  | "sentiment"
  | "themes"
  | "pain_points"
  | "trends"
  | "churn_risk"
  | "health_scores"
  | "feature_requests"
  | "opportunities"

export type CRMActionKind = "send_email" | "create_task" | "update_customer" | "create_report" | "create_survey" | "prepare_donor_research" | "update_relationship"

export type CRMActionProposal = {
  id: string
  kind: CRMActionKind
  title: string
  status: "proposed" | "rejected" | "completed" | "stale" | "failed" | "delivered" | "delivery_unknown" | "undone"
  revision?: number
  diff?: Record<string, unknown>
  managed?: boolean
  receipt?: { message?: string }
  reasoning: string
  evidence: EvidenceItem[]
  payload: Record<string, any>
  draft?: string
  createdAt: string
}

export type CRMAnalysisResult = {
  id?: string
  type: AnalysisType
  description: string
  cached: boolean
  createdAt: string
  expiresAt: string
  result: Record<string, any>
  evidence: EvidenceItem[]
}

export type CRMAgentContext = {
  reviewedWritesEnabled?: boolean
  snapshot: {
    customerCount: number | null
    surveyCount: number | null
    activeSurveyCount: number | null
    responseCount: number | null
    emailCount: number | null
    latestActivityAt: string | null
  }
  customers: Array<Record<string, any>>
  surveys: Array<Record<string, any>>
  responses: Array<Record<string, any>>
  emails: Array<Record<string, any>>
  analyses: CRMAnalysisResult[]
  proposals: CRMActionProposal[]
  statuses: ToolStatus[]
  platform?: {
    metrics: Record<string, number>
    objectTypes: Array<{ id: string; api_name: string; label: string; plural_label: string; module: string }>
    integrations: Array<{ key: string; type: string; name: string; status: string; configured: boolean }>
    complianceReadiness: { label: string; note: string }
  } | null
}

export const DEFAULT_AGENT_SKILLS = [
  {
    id: "sales-follow-up",
    name: "Sales Follow-Up Expert",
    description: "Prioritizes high-intent accounts, next steps, and concise outreach.",
    instructions:
      "When sales follow-up is relevant, identify high-intent customers, recommend a small next step, and draft direct outreach with a concrete ask.",
  },
  {
    id: "customer-success",
    name: "Customer Success Analyst",
    description: "Focuses on health, churn risk, account coverage, and retention work.",
    instructions:
      "When customer health is relevant, score risk from real signals, separate urgent retention work from routine follow-up, and explain evidence.",
  },
  {
    id: "survey-insight",
    name: "Survey Insight Analyst",
    description: "Finds themes, pain points, and trends in custom survey answers.",
    instructions:
      "When survey responses are relevant, ground claims in named responses, quote short snippets, and cluster repeated feedback into themes.",
  },
  {
    id: "email-drafting",
    name: "Email Drafting Assistant",
    description: "Drafts plain, specific emails based on CRM evidence.",
    instructions:
      "When drafting emails, write short professional messages, include why the recipient is being contacted, and avoid unsupported claims.",
  },
  {
    id: "fundraising-ops",
    name: "Fundraising Operations Analyst",
    description: "Finds donor follow-ups, campaign gaps, pledge work, and receipt tasks.",
    instructions:
      "When fundraising is relevant, separate recorded donations from payment-provider scaffolds, cite donor/campaign data, and propose reviewable follow-ups.",
  },
  {
    id: "event-ops",
    name: "Event Operations Planner",
    description: "Connects event registrations, attendee work, event communications, and follow-up tasks.",
    instructions:
      "When events are relevant, inspect event and registration records, identify missing check-in or communication work, and draft approval-gated next steps.",
  },
  {
    id: "governance-admin",
    name: "Governance and Compliance-Readiness Reviewer",
    description: "Reviews audit logs, consent, suppression, integrations, approvals, and admin settings.",
    instructions:
      "When compliance or admin controls are relevant, say readiness not legal compliance, cite controls present, and require approval for sensitive changes.",
  },
]

const STOPWORDS = new Set([
  "about",
  "after",
  "again",
  "also",
  "because",
  "been",
  "being",
  "could",
  "from",
  "have",
  "into",
  "just",
  "like",
  "more",
  "much",
  "need",
  "only",
  "other",
  "over",
  "really",
  "should",
  "some",
  "than",
  "that",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "very",
  "want",
  "were",
  "what",
  "when",
  "where",
  "which",
  "with",
  "would",
  "your",
])

const POSITIVE_WORDS = new Set([
  "amazing",
  "best",
  "clear",
  "easy",
  "excellent",
  "fast",
  "good",
  "great",
  "happy",
  "helpful",
  "improved",
  "love",
  "reliable",
  "smooth",
  "useful",
])

const NEGATIVE_WORDS = new Set([
  "angry",
  "bad",
  "bug",
  "cancel",
  "confusing",
  "cost",
  "difficult",
  "expensive",
  "frustrated",
  "hard",
  "issue",
  "missing",
  "poor",
  "price",
  "pricing",
  "problem",
  "slow",
  "stuck",
  "unhappy",
])

const THEME_KEYWORDS: Record<string, string[]> = {
  pricing: ["price", "pricing", "cost", "expensive", "cheap", "plan", "billing", "invoice"],
  onboarding: ["onboard", "setup", "start", "training", "learn", "confusing", "documentation"],
  support: ["support", "help", "reply", "response", "ticket", "agent", "service"],
  performance: ["slow", "speed", "fast", "loading", "lag", "performance", "timeout"],
  usability: ["easy", "hard", "confusing", "workflow", "interface", "ui", "navigation"],
  integrations: ["integration", "api", "zapier", "slack", "hubspot", "salesforce", "sync"],
  reliability: ["bug", "broken", "error", "crash", "missing", "lost", "reliable"],
  features: ["feature", "request", "wish", "add", "need", "export", "report", "dashboard"],
}

function safeText(value: unknown) {
  if (typeof value !== "string") return ""
  return value.replace(/\s+/g, " ").trim()
}

function toDate(value: unknown) {
  const date = new Date(typeof value === "string" ? value : "")
  return Number.isNaN(date.getTime()) ? null : date
}

function hashObject(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function daysAgo(days: number) {
  const date = new Date()
  date.setDate(date.getDate() - days)
  return date
}

function addHours(date: Date, hours: number) {
  const next = new Date(date)
  next.setHours(next.getHours() + hours)
  return next
}

function answerText(answers: any): string {
  if (!answers) return ""
  if (typeof answers === "string") return answers
  if (Array.isArray(answers)) return answers.map(answerText).filter(Boolean).join(" ")
  if (typeof answers === "object") {
    return Object.values(answers)
      .map((value: any): string => {
        if (typeof value === "string") return value
        if (value?.value != null) return String(value.value)
        if (value?.answer != null) return String(value.answer)
        return answerText(value)
      })
      .filter(Boolean)
      .join(" ")
  }
  return String(answers)
}

function tokenize(text: string) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 2 && !STOPWORDS.has(word))
}

function scoreSentiment(text: string) {
  const words = tokenize(text)
  let positive = 0
  let negative = 0
  for (const word of words) {
    if (POSITIVE_WORDS.has(word)) positive += 1
    if (NEGATIVE_WORDS.has(word)) negative += 1
  }
  const score = positive - negative
  const label = score > 0 ? "positive" : score < 0 ? "negative" : "neutral"
  return { score, label, positive, negative }
}

function findThemes(text: string) {
  const lower = text.toLowerCase()
  return Object.entries(THEME_KEYWORDS)
    .map(([theme, words]) => ({
      theme,
      count: words.reduce((count, word) => count + (lower.includes(word) ? 1 : 0), 0),
    }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count)
}

function makeEvidence(label: string, detail: string, recordType?: EvidenceItem["recordType"], recordId?: string): EvidenceItem {
  return { label, detail: detail.slice(0, 260), recordType, recordId }
}

async function loadCRMData(user: UserContext, types: AnalysisType[]) {
  const businessId = user.business?.id
  if (!businessId) {
    return { customers: [], responses: [], emails: [] }
  }

  const includeRelationships = types.some((type) => type === "health_scores" || type === "churn_risk")
  const [customersResult, responsesResult, emailsResult] = await Promise.all([
    includeRelationships
      ? supabase.from("crm_records")
        .select("id, display_name, values, created_at, updated_at, crm_object_types!inner(api_name)")
        .eq("business_id", businessId).eq("crm_object_types.api_name", "people").eq("lifecycle_status", "active")
        .order("updated_at", { ascending: false }).limit(250)
      : Promise.resolve({ data: [], error: null }),
    supabase
      .from("survey_responses")
      .select("id, survey_id, customer_id, customer_email, customer_name, answers, submitted_at")
      .eq("business_id", businessId)
      .order("submitted_at", { ascending: false })
      .limit(500),
    supabase
      .from("emails")
      .select("id, gmail_message_id, thread_id, sender_name, sender_email, recipient_to, subject, date, content_text, created_at")
      .eq("user_id", user.id)
      .eq("explicitly_selected", true)
      .order("date", { ascending: false })
      .limit(250),
  ])

  const failure = [customersResult, responsesResult, emailsResult].find((result) => result.error)
  if (failure?.error) throw new Error("One or more CRM analysis sources are unavailable")

  return {
    customers: (customersResult.data || []).map((record) => ({
      ...record.values, id: record.id, name: record.display_name, created_at: record.created_at, updated_at: record.updated_at,
    })),
    responses: responsesResult.data || [],
    emails: emailsResult.data || [],
  }
}

function buildSourceHash(data: Awaited<ReturnType<typeof loadCRMData>>, type: AnalysisType) {
  const source = {
    type,
    customers: data.customers.map((row: any) => [row.id, row.updated_at, row.notes, row.relationship_type]),
    version: 2,
    responses: data.responses.map((row: any) => [row.id, row.submitted_at, row.answers]),
    emails: data.emails.map((row: any) => [row.id, row.date, row.subject, row.content_text]),
  }
  return hashObject(source)
}

async function purgeExpiredAnalyses(user: UserContext) {
  await supabase
    .from("crm_data_analyses")
    .delete()
    .eq("user_id", user.id)
    .lt("expires_at", new Date().toISOString())
}

async function getCachedAnalysis(user: UserContext, type: AnalysisType, sourceHash: string): Promise<CRMAnalysisResult | null> {
  const { data, error } = await supabase
    .from("crm_data_analyses")
    .select("id, analysis_type, description, result, evidence, created_at, expires_at")
    .eq("user_id", user.id)
    .eq("business_id", user.business?.id || null)
    .eq("analysis_type", type)
    .eq("source_hash", sourceHash)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error || !data) return null
  return {
    id: data.id,
    type,
    description: data.description,
    cached: true,
    createdAt: data.created_at,
    expiresAt: data.expires_at,
    result: (data.result as Record<string, any>) || {},
    evidence: (data.evidence as EvidenceItem[]) || [],
  }
}

async function storeAnalysis(
  user: UserContext,
  type: AnalysisType,
  description: string,
  sourceHash: string,
  result: Record<string, any>,
  evidence: EvidenceItem[],
) {
  const now = new Date()
  const expiresAt = addHours(now, type === "trends" || type === "churn_risk" ? 12 : 24).toISOString()
  const { data } = await supabase
    .from("crm_data_analyses")
    .insert({
      user_id: user.id,
      business_id: user.business?.id || null,
      analysis_type: type,
      description,
      source_hash: sourceHash,
      result,
      evidence,
      created_at: now.toISOString(),
      expires_at: expiresAt,
    })
    .select("id")
    .single()

  return {
    id: data?.id,
    type,
    description,
    cached: false,
    createdAt: now.toISOString(),
    expiresAt,
    result,
    evidence,
  }
}

function responseDocs(data: Awaited<ReturnType<typeof loadCRMData>>) {
  return data.responses.map((response: any) => ({
    id: response.id,
    type: "survey_response" as const,
    customerId: response.customer_id,
    customerName: safeText(response.customer_name) || "Anonymous",
    customerEmail: safeText(response.customer_email),
    date: response.submitted_at,
    text: answerText(response.answers),
  }))
}

function emailDocs(data: Awaited<ReturnType<typeof loadCRMData>>) {
  return data.emails.map((email: any) => ({
    id: email.id,
    type: "email" as const,
    customerName: safeText(email.sender_name) || safeText(email.sender_email) || "Unknown sender",
    customerEmail: safeText(email.sender_email),
    date: email.date,
    subject: safeText(email.subject) || "(no subject)",
    text: `${safeText(email.subject)} ${safeText(email.content_text)}`,
  }))
}

function analyzeSentiment(data: Awaited<ReturnType<typeof loadCRMData>>) {
  const docs = [...responseDocs(data), ...emailDocs(data)].filter((doc) => doc.text)
  const scored = docs.map((doc) => ({ ...doc, sentiment: scoreSentiment(doc.text) }))
  const negative = scored.filter((doc) => doc.sentiment.label === "negative")
  const positive = scored.filter((doc) => doc.sentiment.label === "positive")
  const average =
    scored.length > 0 ? Math.round((scored.reduce((sum, doc) => sum + doc.sentiment.score, 0) / scored.length) * 10) / 10 : 0
  const evidence = [...negative.slice(0, 5), ...positive.slice(0, 3)].map((doc) =>
    makeEvidence(`${doc.customerName} ${doc.type}`, doc.text, doc.type, doc.id),
  )
  return {
    description: "Sentiment analysis over saved email text and survey answers.",
    result: {
      averageScore: average,
      negativeCount: negative.length,
      positiveCount: positive.length,
      neutralCount: scored.length - negative.length - positive.length,
      mostNegative: negative.slice(0, 8).map((doc) => ({
        id: doc.id,
        type: doc.type,
        customerName: doc.customerName,
        customerEmail: doc.customerEmail,
        date: doc.date,
        score: doc.sentiment.score,
        excerpt: doc.text.slice(0, 220),
      })),
    },
    evidence,
  }
}

function analyzeThemes(data: Awaited<ReturnType<typeof loadCRMData>>) {
  const docs = [...responseDocs(data), ...emailDocs(data)].filter((doc) => doc.text)
  const keywordCounts = new Map<string, number>()
  const themeCounts = new Map<string, number>()
  for (const doc of docs) {
    for (const word of tokenize(doc.text)) keywordCounts.set(word, (keywordCounts.get(word) || 0) + 1)
    for (const item of findThemes(doc.text)) themeCounts.set(item.theme, (themeCounts.get(item.theme) || 0) + item.count)
  }
  const topKeywords = [...keywordCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 18)
    .map(([keyword, count]) => ({ keyword, count }))
  const topThemes = [...themeCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([theme, count]) => ({ theme, count }))
  return {
    description: "Keyword and theme extraction over CRM text.",
    result: { topThemes, topKeywords, documentCount: docs.length },
    evidence: topThemes.slice(0, 6).map((theme) => makeEvidence("theme", `${theme.theme}: ${theme.count} mention(s)`, "analysis")),
  }
}

function analyzePainPoints(data: Awaited<ReturnType<typeof loadCRMData>>) {
  const docs = [...responseDocs(data), ...emailDocs(data)].filter((doc) => doc.text)
  const pain: Record<string, any[]> = {}
  for (const doc of docs) {
    const sentiment = scoreSentiment(doc.text)
    if (sentiment.label !== "negative" && !findThemes(doc.text).some((item) => ["pricing", "support", "performance", "reliability", "usability"].includes(item.theme))) {
      continue
    }
    for (const theme of findThemes(doc.text)) {
      if (!pain[theme.theme]) pain[theme.theme] = []
      pain[theme.theme].push({
        id: doc.id,
        type: doc.type,
        customerName: doc.customerName,
        customerEmail: doc.customerEmail,
        date: doc.date,
        excerpt: doc.text.slice(0, 220),
        sentimentScore: sentiment.score,
      })
    }
  }
  const painPoints = Object.entries(pain)
    .map(([theme, items]) => ({ theme, count: items.length, customers: items.slice(0, 8) }))
    .sort((a, b) => b.count - a.count)
  const evidence = painPoints.flatMap((point) =>
    point.customers.slice(0, 2).map((item: any) => makeEvidence(`${point.theme}: ${item.customerName}`, item.excerpt, item.type, item.id)),
  )
  return {
    description: "Customer pain-point detection from negative or friction-heavy CRM text.",
    result: { painPoints, totalPainMentions: painPoints.reduce((sum, point) => sum + point.count, 0) },
    evidence: evidence.slice(0, 10),
  }
}

function analyzeTrends(data: Awaited<ReturnType<typeof loadCRMData>>) {
  const docs = [...responseDocs(data), ...emailDocs(data)].filter((doc) => doc.text)
  const recentCutoff = daysAgo(30)
  const previousCutoff = daysAgo(60)
  const bucket = (from: Date, to: Date) =>
    docs.filter((doc) => {
      const date = toDate(doc.date)
      return date && date >= from && date < to
    })
  const current = bucket(recentCutoff, new Date())
  const previous = bucket(previousCutoff, recentCutoff)
  const countTheme = (items: typeof docs) => {
    const counts: Record<string, number> = {}
    for (const doc of items) {
      for (const theme of findThemes(doc.text)) counts[theme.theme] = (counts[theme.theme] || 0) + 1
    }
    return counts
  }
  const currentThemes = countTheme(current)
  const previousThemes = countTheme(previous)
  const deltas = Object.keys({ ...currentThemes, ...previousThemes })
    .map((theme) => ({
      theme,
      current: currentThemes[theme] || 0,
      previous: previousThemes[theme] || 0,
      delta: (currentThemes[theme] || 0) - (previousThemes[theme] || 0),
    }))
    .sort((a, b) => b.delta - a.delta)
  const currentNegative = current.filter((doc) => scoreSentiment(doc.text).label === "negative").length
  const previousNegative = previous.filter((doc) => scoreSentiment(doc.text).label === "negative").length
  return {
    description: "Trend detection comparing last 30 days with prior 30 days.",
    result: {
      currentDocumentCount: current.length,
      previousDocumentCount: previous.length,
      negativeMentionsCurrent: currentNegative,
      negativeMentionsPrevious: previousNegative,
      risingThemes: deltas.filter((item) => item.delta > 0).slice(0, 8),
      fallingThemes: deltas.filter((item) => item.delta < 0).slice(-8).reverse(),
    },
    evidence: deltas
      .filter((item) => item.delta !== 0)
      .slice(0, 8)
      .map((item) => makeEvidence("theme trend", `${item.theme}: ${item.previous} -> ${item.current}`, "analysis")),
  }
}

function analyzeChurnRisk(data: Awaited<ReturnType<typeof loadCRMData>>) {
  const docs = [...responseDocs(data), ...emailDocs(data)].filter((doc) => doc.text)
  const byEmail = new Map<string, any[]>()
  for (const doc of docs) {
    const email = doc.customerEmail?.toLowerCase()
    if (!email) continue
    if (!byEmail.has(email)) byEmail.set(email, [])
    byEmail.get(email)?.push(doc)
  }
  const risks = data.customers
    .map((customer: any) => {
      const email = safeText(customer.email).toLowerCase()
      const docsForCustomer = byEmail.get(email) || []
      const negative = docsForCustomer.filter((doc) => scoreSentiment(doc.text).label === "negative")
      const themes = docsForCustomer.flatMap((doc) => findThemes(doc.text).map((item) => item.theme))
      const staleDays = customer.updated_at ? Math.floor((Date.now() - new Date(customer.updated_at).getTime()) / 86400000) : 0
      const riskScore = Math.min(100, negative.length * 25 + (themes.includes("pricing") ? 20 : 0) + (staleDays > 60 ? 15 : 0))
      return {
        customerId: customer.id,
        name: safeText(customer.name) || "Unnamed customer",
        email,
        riskScore,
        reasons: [
          negative.length ? `${negative.length} negative signal(s)` : "",
          themes.includes("pricing") ? "pricing mentioned" : "",
          staleDays > 60 ? `record stale for ${staleDays} days` : "",
        ].filter(Boolean),
        evidence: negative.slice(0, 3).map((doc) => ({ id: doc.id, type: doc.type, excerpt: doc.text.slice(0, 180) })),
      }
    })
    .filter((item) => item.riskScore > 0)
    .sort((a, b) => b.riskScore - a.riskScore)
  return {
    description: "Churn-risk indicators from negative signals, pricing friction, and stale CRM records.",
    result: { atRiskCustomers: risks.slice(0, 15), atRiskCount: risks.length },
    evidence: risks.slice(0, 8).map((risk) => makeEvidence(risk.name, risk.reasons.join("; "), "customer", risk.customerId)),
  }
}

function analyzeHealthScores(data: Awaited<ReturnType<typeof loadCRMData>>) {
  const docs = [...responseDocs(data), ...emailDocs(data)].filter((doc) => doc.text)
  const byEmail = new Map<string, any[]>()
  for (const doc of docs) {
    const email = doc.customerEmail?.toLowerCase()
    if (!email) continue
    if (!byEmail.has(email)) byEmail.set(email, [])
    byEmail.get(email)?.push(doc)
  }
  const scores = data.customers
    .map((customer: any) => {
      const email = safeText(customer.email).toLowerCase()
      const docsForCustomer = byEmail.get(email) || []
      const sentimentSum = docsForCustomer.reduce((sum, doc) => sum + scoreSentiment(doc.text).score, 0)
      const score = Math.max(0, Math.min(100, 70 + sentimentSum * 8 + Math.min(docsForCustomer.length * 3, 12)))
      return {
        customerId: customer.id,
        name: safeText(customer.name) || "Unnamed customer",
        email,
        score,
        signalCount: docsForCustomer.length,
        status: score >= 75 ? "healthy" : score >= 50 ? "watch" : "at-risk",
      }
    })
    .sort((a, b) => a.score - b.score)
  return {
    description: "Customer health scoring from sentiment and CRM engagement signals.",
    result: {
      scores: scores.slice(0, 30),
      averageHealth: scores.length ? Math.round(scores.reduce((sum, row) => sum + row.score, 0) / scores.length) : 0,
    },
    evidence: scores.slice(0, 8).map((score) => makeEvidence(score.name, `${score.status}, score ${score.score}`, "customer", score.customerId)),
  }
}

function analyzeFeatureRequests(data: Awaited<ReturnType<typeof loadCRMData>>) {
  const docs = [...responseDocs(data), ...emailDocs(data)].filter((doc) => /feature|request|wish|add|need|integration|export|report|dashboard/i.test(doc.text))
  const clusters: Record<string, any[]> = {}
  for (const doc of docs) {
    const themes = findThemes(doc.text).filter((item) => ["features", "integrations", "usability"].includes(item.theme))
    for (const theme of themes.length ? themes : [{ theme: "features", count: 1 }]) {
      if (!clusters[theme.theme]) clusters[theme.theme] = []
      clusters[theme.theme].push({
        id: doc.id,
        type: doc.type,
        customerName: doc.customerName,
        customerEmail: doc.customerEmail,
        excerpt: doc.text.slice(0, 220),
      })
    }
  }
  const featureClusters = Object.entries(clusters)
    .map(([theme, items]) => ({ theme, count: items.length, examples: items.slice(0, 8) }))
    .sort((a, b) => b.count - a.count)
  return {
    description: "Feature request clustering from survey and email language.",
    result: { featureClusters, requestCount: docs.length },
    evidence: featureClusters.flatMap((cluster) =>
      cluster.examples.slice(0, 2).map((item: any) => makeEvidence(`${cluster.theme}: ${item.customerName}`, item.excerpt, item.type, item.id)),
    ),
  }
}

function analyzeOpportunities(data: Awaited<ReturnType<typeof loadCRMData>>) {
  const docs = [...responseDocs(data), ...emailDocs(data)].filter((doc) => /upgrade|expand|more seats|team|budget|renew|contract|recommend|love|great|useful/i.test(doc.text))
  const opportunities = docs
    .map((doc) => ({
      id: doc.id,
      type: doc.type,
      customerName: doc.customerName,
      customerEmail: doc.customerEmail,
      score: scoreSentiment(doc.text).score + (/(upgrade|expand|more seats|renew|contract)/i.test(doc.text) ? 3 : 0),
      excerpt: doc.text.slice(0, 220),
    }))
    .sort((a, b) => b.score - a.score)
  return {
    description: "Opportunity detection from positive intent and expansion language.",
    result: { opportunities: opportunities.slice(0, 15), opportunityCount: opportunities.length },
    evidence: opportunities.slice(0, 8).map((item) => makeEvidence(item.customerName, item.excerpt, item.type, item.id)),
  }
}

function runAnalysis(type: AnalysisType, data: Awaited<ReturnType<typeof loadCRMData>>) {
  switch (type) {
    case "sentiment":
      return analyzeSentiment(data)
    case "themes":
      return analyzeThemes(data)
    case "pain_points":
      return analyzePainPoints(data)
    case "trends":
      return analyzeTrends(data)
    case "churn_risk":
      return analyzeChurnRisk(data)
    case "health_scores":
      return analyzeHealthScores(data)
    case "feature_requests":
      return analyzeFeatureRequests(data)
    case "opportunities":
      return analyzeOpportunities(data)
  }
}

export function selectAnalysisTypes(prompt: string): AnalysisType[] {
  const text = prompt.toLowerCase()
  const selected = new Set<AnalysisType>()
  if (/sentiment|happy|unhappy|satisfaction|emotion|tone/.test(text)) selected.add("sentiment")
  if (/keyword|theme|topic|mention|cluster/.test(text)) selected.add("themes")
  if (/pain|problem|complaint|friction|issue|why.*unhappy|unhappy/.test(text)) selected.add("pain_points")
  if (/trend|increase|decrease|change|week|month|recent|outdated/.test(text)) selected.add("trends")
  if (/churn|risk|cancel|at-risk|at risk|retention/.test(text)) selected.add("churn_risk")
  if (/health|score|healthy|account/.test(text)) selected.add("health_scores")
  if (/feature|request|roadmap|product|build|integration/.test(text)) selected.add("feature_requests")
  if (/opportunity|upsell|sales|focus|pipeline|follow.?up|this week/.test(text)) selected.add("opportunities")

  if (/what should|focus|why|analy[sz]e|summary|overview|recommend/.test(text) || selected.size === 0) {
    selected.add("sentiment")
    selected.add("themes")
    selected.add("pain_points")
    selected.add("trends")
    selected.add("churn_risk")
    selected.add("health_scores")
    selected.add("feature_requests")
    selected.add("opportunities")
  }
  return [...selected]
}

export async function runCachedAnalyses(user: UserContext, types: AnalysisType[]) {
  const data = await loadCRMData(user, types)
  await purgeExpiredAnalyses(user)

  const statuses: ToolStatus[] = [
    {
      id: "crm.query",
      label: "CRM data query",
      status: "complete",
      detail: `Sample used: ${data.customers.length} customers, ${data.responses.length} survey responses, ${data.emails.length} selected messages`,
    },
  ]
  const analyses: CRMAnalysisResult[] = []

  for (const type of types) {
    const sourceHash = buildSourceHash(data, type)
    const cached = await getCachedAnalysis(user, type, sourceHash)
    if (cached) {
      statuses.push({ id: `analysis.${type}`, label: `${type} analysis`, status: "cached", detail: "Fresh cached result used" })
      analyses.push(cached)
      continue
    }

    const analysis = runAnalysis(type, data)
    const saved = await storeAnalysis(user, type, analysis.description, sourceHash, analysis.result, analysis.evidence)
    statuses.push({ id: `analysis.${type}`, label: `${type} analysis`, status: "complete", detail: "New analysis stored in Supabase cache" })
    analyses.push(saved)
  }

  return { data, analyses, statuses }
}

const proposalColumns = "id, action_kind, title, reasoning, evidence, payload, status, proposed_diff, created_at, revision, managed_review, execution_result"

async function persistActionProposals(
  user: UserContext,
  proposals: CRMActionProposal[],
  target?: { id: string; updated_at: string },
) {
  const businessId = user.business?.id
  if (!businessId) throw new Error("Business scope missing")
  const rows = proposals.map((proposal) => ({
    business_id: businessId,
    user_id: user.id,
    proposal_id: proposal.id,
    action_kind: proposal.kind,
    title: proposal.title,
    reasoning: proposal.reasoning,
    evidence: proposal.evidence,
    payload: { ...proposal.payload, draft: proposal.draft || null },
    status: "pending",
    approval_status: "pending",
    risk_tier: riskTierForAction(proposal.kind),
    proposed_diff: proposal.diff || proposedDiffForAction(proposal),
    managed_review: Boolean(target),
    target_table: target ? "crm_records" : null,
    target_id: target?.id,
    target_version: target?.updated_at,
  }))
  const { error } = await supabase.from("crm_ai_action_approvals").upsert(rows, {
    onConflict: "business_id,user_id,proposal_id", ignoreDuplicates: true,
  })
  if (error) throw error
  const result = await supabase.from("crm_ai_action_approvals").select(proposalColumns)
    .eq("business_id", businessId).eq("user_id", user.id).in("proposal_id", proposals.map((proposal) => proposal.id))
  if (result.error) throw result.error
  return (result.data || []).map(serializeProposal)
}

async function listActionApprovals(user: UserContext) {
  const businessId = user.business?.id
  if (!businessId) return []
  const { data, error } = await supabase.from("crm_ai_action_approvals").select(proposalColumns)
    .eq("business_id", businessId).eq("user_id", user.id).order("updated_at", { ascending: false }).limit(24)
  if (error) throw error
  return (data || []).map(serializeProposal)
}

export async function buildCRMAgentContext(user: UserContext, _prompt: string, _request?: NextRequest): Promise<CRMAgentContext> {
  const businessId = user.business?.id
  const snapshot: CRMAgentContext["snapshot"] = {
    customerCount: 0, surveyCount: 0, activeSurveyCount: 0, responseCount: 0, emailCount: 0, latestActivityAt: null,
  }
  const statuses: ToolStatus[] = []
  let proposals: CRMActionProposal[] = []
  if (businessId) {
    const reads = await Promise.allSettled([
      supabase.from("crm_records").select("id", { count: "exact", head: true }).eq("business_id", businessId),
      supabase.from("surveys").select("id", { count: "exact", head: true }).eq("user_id", user.id),
      supabase.from("surveys").select("id", { count: "exact", head: true }).eq("user_id", user.id).eq("is_active", true),
      supabase.from("survey_responses").select("id", { count: "exact", head: true }).eq("business_id", businessId),
      supabase.from("emails").select("id", { count: "exact", head: true }).eq("user_id", user.id).eq("explicitly_selected", true),
    ])
    const metrics = [
      ["customerCount", "Relationship records"], ["surveyCount", "Surveys"], ["activeSurveyCount", "Active surveys"],
      ["responseCount", "Survey responses"], ["emailCount", "Selected messages"],
    ] as const
    reads.forEach((read, index) => {
      const [metric, label] = metrics[index]
      if (read.status === "fulfilled" && !read.value.error && read.value.count !== null) {
        snapshot[metric] = read.value.count
      } else {
        snapshot[metric] = null
        statuses.push({ id: metric, label, status: "error", detail: "Count unavailable" })
      }
    })
    try {
      proposals = await listActionApprovals(user)
    } catch {
      statuses.push({ id: "review", label: "Action history", status: "error", detail: "Action history is unavailable" })
    }
  }
  return { reviewedWritesEnabled: user.business?.reviewed_crm_writes_enabled === true, snapshot, customers: [], surveys: [], responses: [], emails: [], analyses: [], proposals, statuses }
}

export function formatAgentContext(context: CRMAgentContext | null) {
  if (!context) return "No CRM context available."
  return JSON.stringify(
    {
      snapshot: context.snapshot,
      toolPolicy:
        "Use CRM tools for record details. Do not rely on prompt-loaded raw rows. Tools can read scoped records and create proposals. Changes require review in the app. Email drafts are for manual handoff.",
      availableTools: CRM_MCP_TOOLS.map((tool) => tool.name),
      platform: context.platform,
      analyses: context.analyses.map((analysis) => ({
        type: analysis.type,
        cached: analysis.cached,
        description: analysis.description,
        createdAt: analysis.createdAt,
        summary: summarizeAnalysisForPrompt(analysis),
        evidence: analysis.evidence.slice(0, 4),
      })),
      proposedActions: context.proposals.filter((proposal) => proposal.status === "proposed").map(({ id, title, kind, revision }) => ({ id, title, kind, revision })),
      statuses: context.statuses,
    },
    null,
    2,
  )
}

function summarizeAnalysisForPrompt(analysis: CRMAnalysisResult) {
  const result = analysis.result || {}
  if (analysis.type === "sentiment") {
    return {
      averageScore: result.averageScore,
      negativeCount: result.negativeCount,
      positiveCount: result.positiveCount,
      neutralCount: result.neutralCount,
    }
  }
  if (analysis.type === "themes") return { topThemes: result.topThemes?.slice?.(0, 5), documentCount: result.documentCount }
  if (analysis.type === "pain_points") return { painPoints: result.painPoints?.slice?.(0, 5), totalPainMentions: result.totalPainMentions }
  if (analysis.type === "trends") return { risingThemes: result.risingThemes?.slice?.(0, 5), fallingThemes: result.fallingThemes?.slice?.(0, 5) }
  if (analysis.type === "churn_risk") return { atRiskCustomers: result.atRiskCustomers?.slice?.(0, 8), atRiskCount: result.atRiskCount }
  if (analysis.type === "health_scores") return { scores: result.scores?.slice?.(0, 8), averageHealth: result.averageHealth }
  if (analysis.type === "feature_requests") return { featureClusters: result.featureClusters?.slice?.(0, 5), requestCount: result.requestCount }
  if (analysis.type === "opportunities") return { opportunities: result.opportunities?.slice?.(0, 8), opportunityCount: result.opportunityCount }
  return result
}

type CRMEntity =
  | "customers"
  | "surveys"
  | "survey_responses"
  | "emails"
  | "tasks"
  | "activities"
  | "crm_object_types"
  | "crm_field_definitions"
  | "crm_records"
  | "crm_record_relationships"
  | "crm_engagement_events"
  | "crm_duplicate_sets"
  | "crm_communication_templates"
  | "crm_public_forms"
  | "crm_automation_rules"
  | "crm_automation_runs"
  | "crm_reports"
  | "crm_dashboards"
  | "crm_dashboard_widgets"
  | "crm_campaigns"
  | "crm_funds"
  | "crm_donations"
  | "crm_pledges"
  | "crm_events"
  | "crm_event_registrations"
  | "crm_integration_configs"
  | "crm_webhook_events"
  | "crm_roles"
  | "crm_user_roles"
  | "crm_consent_preferences"
  | "crm_suppression_list"
  | "crm_usage_events"
  | "crm_ai_action_approvals"
  | "crm_donor_research_requests"

const CRM_SCHEMA: Record<CRMEntity, { scope: "business" | "user"; readable: string[] }> = {
  customers: {
    scope: "business",
    readable: ["id", "name", "email", "phone", "location", "age", "notes", "relationship_type", "data", "created_at", "updated_at"],
  },
  surveys: {
    scope: "user",
    readable: ["id", "title", "description", "questions", "is_active", "times_opened", "created_at", "updated_at"],
  },
  survey_responses: {
    scope: "business",
    readable: ["id", "survey_id", "customer_id", "customer_email", "customer_name", "answers", "submitted_at"],
  },
  emails: {
    scope: "user",
    readable: ["id", "gmail_message_id", "thread_id", "sender_name", "sender_email", "recipient_to", "recipient_cc", "recipient_bcc", "subject", "date", "content_text", "created_at"],
  },
  tasks: {
    scope: "business",
    readable: ["id", "record_id", "title", "description", "status", "priority", "due_at", "created_at", "updated_at"],
  },
  activities: {
    scope: "business",
    readable: ["id", "record_id", "activity_type", "subject", "occurred_at", "source_type", "status", "created_at"],
  },
  crm_object_types: {
    scope: "business",
    readable: ["id", "api_name", "label", "plural_label", "description", "module", "is_system", "is_active", "display_field", "settings", "created_at", "updated_at"],
  },
  crm_field_definitions: {
    scope: "business",
    readable: ["id", "object_type_id", "api_name", "label", "field_type", "is_required", "is_system", "is_unique", "options", "relationship_object_type_id", "position", "help_text", "created_at", "updated_at"],
  },
  crm_records: {
    scope: "business",
    readable: ["id", "object_type_id", "owner_user_id", "source_table", "source_id", "display_name", "values", "lifecycle_status", "duplicate_key", "created_at", "updated_at"],
  },
  crm_record_relationships: {
    scope: "business",
    readable: ["id", "from_record_id", "to_record_id", "relationship_type", "metadata", "created_at"],
  },
  crm_engagement_events: {
    scope: "business",
    readable: ["id", "record_id", "customer_id", "actor_user_id", "event_type", "subject", "body", "occurred_at", "source_table", "source_id", "status", "metadata", "created_at"],
  },
  crm_duplicate_sets: {
    scope: "business",
    readable: ["id", "object_type_id", "match_key", "confidence", "status", "record_ids", "suggested_primary_record_id", "metadata", "created_at", "resolved_at"],
  },
  crm_communication_templates: {
    scope: "business",
    readable: ["id", "user_id", "channel", "name", "subject", "body", "variables", "is_active", "created_at", "updated_at"],
  },
  crm_public_forms: {
    scope: "business",
    readable: ["id", "object_type_id", "name", "slug", "form_type", "custom_domain", "schema", "settings", "is_active", "created_at", "updated_at"],
  },
  crm_automation_rules: {
    scope: "business",
    readable: ["id", "name", "description", "trigger_type", "trigger_config", "actions", "requires_approval", "is_active", "created_at", "updated_at"],
  },
  crm_automation_runs: {
    scope: "business",
    readable: ["id", "automation_rule_id", "status", "trigger_payload", "actions_run", "output", "error_message", "started_at", "finished_at", "created_at"],
  },
  crm_reports: {
    scope: "business",
    readable: ["id", "user_id", "name", "description", "report_type", "definition", "is_shared", "created_at", "updated_at"],
  },
  crm_dashboards: {
    scope: "business",
    readable: ["id", "user_id", "name", "layout", "filters", "is_default", "created_at", "updated_at"],
  },
  crm_dashboard_widgets: {
    scope: "business",
    readable: ["id", "dashboard_id", "widget_type", "title", "config", "position", "created_at"],
  },
  crm_campaigns: {
    scope: "business",
    readable: ["id", "name", "description", "campaign_type", "goal_amount", "start_date", "end_date", "status", "metadata", "created_at", "updated_at"],
  },
  crm_funds: {
    scope: "business",
    readable: ["id", "name", "description", "is_active", "created_at"],
  },
  crm_donations: {
    scope: "business",
    readable: ["id", "donor_record_id", "customer_id", "campaign_id", "fund_id", "amount", "currency", "donation_date", "payment_provider", "payment_status", "receipt_status", "metadata", "created_at"],
  },
  crm_pledges: {
    scope: "business",
    readable: ["id", "donor_record_id", "campaign_id", "amount", "currency", "due_date", "status", "metadata", "created_at"],
  },
  crm_events: {
    scope: "business",
    readable: ["id", "campaign_id", "name", "description", "starts_at", "ends_at", "location", "status", "external_calendar_provider", "external_calendar_id", "metadata", "created_at", "updated_at"],
  },
  crm_event_registrations: {
    scope: "business",
    readable: ["id", "event_id", "record_id", "customer_id", "attendee_name", "attendee_email", "status", "checked_in_at", "metadata", "created_at"],
  },
  crm_integration_configs: {
    scope: "business",
    readable: ["id", "provider_key", "provider_type", "display_name", "status", "config", "last_tested_at", "last_test_status", "last_error", "created_at", "updated_at"],
  },
  crm_webhook_events: {
    scope: "business",
    readable: ["id", "provider_key", "event_type", "payload", "status", "error_message", "received_at", "processed_at"],
  },
  crm_roles: {
    scope: "business",
    readable: ["id", "name", "permissions", "is_system", "created_at"],
  },
  crm_user_roles: {
    scope: "business",
    readable: ["id", "user_id", "role_id", "created_at"],
  },
  crm_consent_preferences: {
    scope: "business",
    readable: ["id", "record_id", "customer_id", "channel", "status", "source", "captured_at", "metadata"],
  },
  crm_suppression_list: {
    scope: "business",
    readable: ["id", "channel", "value", "reason", "source", "created_at"],
  },
  crm_usage_events: {
    scope: "business",
    readable: ["id", "user_id", "metric", "quantity", "metadata", "created_at"],
  },
  crm_ai_action_approvals: {
    scope: "business",
    readable: ["id", "user_id", "action_kind", "title", "reasoning", "evidence", "payload", "status", "approved_by", "approved_at", "executed_at", "execution_result", "created_at"],
  },
  crm_donor_research_requests: {
    scope: "business",
    readable: ["id", "user_id", "customer_id", "donor_record_id", "provider_key", "status", "request_payload", "readiness", "result", "error_message", "created_at", "updated_at"],
  },
}

function assertCRMEntity(entity: unknown): CRMEntity {
  if (typeof entity === "string" && Object.hasOwn(CRM_SCHEMA, entity)) return entity as CRMEntity
  throw new Error("Unsupported CRM entity")
}

function scopedQuery(user: UserContext, entity: CRMEntity, query: any) {
  if (CRM_SCHEMA[entity].scope === "business") {
    const businessId = user.business?.id
    if (!businessId) throw new Error("Business scope missing")
    const workspaceQuery = query.eq("business_id", businessId)
    return entity === "crm_ai_action_approvals" ? workspaceQuery.eq("user_id", user.id) : workspaceQuery
  }
  const actorQuery = query.eq("user_id", user.id)
  return entity === "emails" ? actorQuery.eq("explicitly_selected", true) : actorQuery
}

function selectedFields(entity: CRMEntity, fields?: unknown) {
  const readable = CRM_SCHEMA[entity].readable
  if (!Array.isArray(fields) || fields.length === 0) return readable.join(", ")
  const selected = fields.map((field) => String(field)).filter((field) => readable.includes(field))
  return (selected.length ? selected : readable).join(", ")
}

async function queryCRMRecords(user: UserContext, args: Record<string, any>) {
  const entity = assertCRMEntity(args.entity)
  const limit = Math.min(Math.max(Math.trunc(Number(args.limit)) || 25, 1), 100)
  let query: any = supabase.from(entity).select(selectedFields(entity, args.fields))
  query = scopedQuery(user, entity, query)

  const filters = args.filters && typeof args.filters === "object" ? args.filters : {}
  for (const [key, value] of Object.entries(filters)) {
    if (CRM_SCHEMA[entity].readable.includes(key) && ["string", "number", "boolean"].includes(typeof value)) {
      query = query.eq(key, value)
    }
  }

  const search = safeText(args.search)
  if (search) {
    const term = search.replace(/[%(),"\\*]/g, " ").trim()
    if (term) {
      if (entity === "crm_records") query = query.ilike("display_name", `%${term}%`)
      if (entity === "customers") query = query.or(`name.ilike.%${term}%,email.ilike.%${term}%,notes.ilike.%${term}%,location.ilike.%${term}%`)
      if (entity === "emails") query = query.or(`sender_email.ilike.%${term}%,sender_name.ilike.%${term}%,subject.ilike.%${term}%,content_text.ilike.%${term}%`)
      if (entity === "surveys") query = query.or(`title.ilike.%${term}%,description.ilike.%${term}%`)
      if (entity === "survey_responses") query = query.or(`customer_email.ilike.%${term}%,customer_name.ilike.%${term}%`)
      if (entity === "tasks") query = query.or(`title.ilike.%${term}%,description.ilike.%${term}%`)
    }
  }

  const orderBy = CRM_SCHEMA[entity].readable.includes("updated_at") ? "updated_at" : CRM_SCHEMA[entity].readable.includes("submitted_at") ? "submitted_at" : entity === "emails" ? "date" : "created_at"
  const { data, error } = await query.order(orderBy, { ascending: false }).limit(limit)
  if (error) throw error
  return { entity, returnedCount: data?.length || 0, limit, records: data || [] }
}

async function listConnectedTools(user: UserContext) {
  const integrations = await getIntegrationSummary(user)
  return {
    tools: integrations.map((integration) => ({
      key: integration.key,
      name: integration.name,
      type: integration.type,
      connectionMode: integration.connectionMode,
      status: integration.config?.status || integration.status,
      ready: integration.config?.status === "configured" || integration.config?.status === "enabled",
      capabilities: integration.capabilities,
      agentActions: integration.agentActions,
      notes: integration.notes,
      sourceUrl: integration.sourceUrl,
    })),
  }
}

async function findCustomer(user: UserContext, args: Record<string, any>) {
  const businessId = user.business?.id
  if (!businessId) throw new Error("Business scope missing")
  const term = safeText(args.query || args.name || args.email).replace(/[%(),"\\*]/g, " ").trim()
  const id = z.string().uuid().safeParse(args.customerId)
  if (!term && !id.success) throw new Error("A name, email, or relationship ID is required")
  let query = supabase.from("crm_records")
    .select("id, display_name, values, source_table, source_id, crm_object_types!inner(api_name)")
    .eq("business_id", businessId).eq("lifecycle_status", "active").eq("crm_object_types.api_name", "people")
  query = id.success ? query.or(`id.eq.${id.data},and(source_table.eq.customers,source_id.eq.${id.data})`)
    : query.or(`display_name.ilike.%${term}%,values->>email.ilike.%${term}%`)
  const { data, error } = await query.order("updated_at", { ascending: false }).limit(10)
  if (error) throw error
  const matches = (data || []).map((record) => ({
    id: record.id, name: record.display_name, email: record.values?.email, phone: record.values?.phone,
    legacyCustomerId: record.source_table === "customers" ? record.source_id : null,
  }))
  return {
    status: matches.length === 0 ? "no_match" : matches.length === 1 ? "matched" : "ambiguous",
    count: matches.length,
    customer: matches.length === 1 ? matches[0] : null,
    matches,
    message: matches.length === 0 ? "No matching relationship." : matches.length === 1
      ? "One relationship matched." : "Multiple relationships matched. Ask the user to choose one.",
  }
}

function applyTemplateVariables(template: string, variables: Record<string, any>) {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, key) => safeText(variables[key]) || "")
}

async function loadTemplate(user: UserContext, templateId?: string, templateName?: string) {
  const businessId = user.business?.id
  if (!businessId || (!templateId && !templateName)) return null
  let query: any = supabase
    .from("crm_communication_templates")
    .select("id, name, subject, body, variables")
    .eq("business_id", businessId)
    .eq("channel", "email")
    .eq("is_active", true)
  if (templateId) query = query.eq("id", templateId)
  if (templateName) query = query.ilike("name", templateName)
  const { data } = await query.limit(1).maybeSingle()
  return data || null
}

async function prepareEmailToCustomer(user: UserContext, args: Record<string, any>, request?: NextRequest) {
  const customerLookup = await findCustomer(user, { customerId: args.customerId, query: args.customer || args.query || args.email })
  const customer = customerLookup.customer
  if (!customer) return { ok: false, needsResolution: true, lookup: customerLookup }
  if (!safeText(customer.email)) return { ok: false, needsResolution: true, message: "Matched customer has no email address.", customer }

  const template = await loadTemplate(user, safeText(args.templateId), safeText(args.templateName))
  const variables = {
    customer_name: safeText(customer.name) || safeText(customer.email),
    customer_email: safeText(customer.email),
    business_name: safeText(user.business?.name) || "Your team",
    topic: safeText(args.topic),
    ...(args.variables && typeof args.variables === "object" ? args.variables : {}),
  }
  const subject = applyTemplateVariables(safeText(args.subject) || safeText(template?.subject) || `Quick note from ${variables.business_name}`, variables)
  const text = applyTemplateVariables(
    safeText(args.body) ||
      safeText(template?.body) ||
      `Hi ${variables.customer_name},\n\nI wanted to follow up about ${variables.topic || "your experience"}.\n\nThanks,\n${variables.business_name}`,
    variables,
  )
  const readiness = request ? await getEmailProviderReadiness(request) : null
  const proposal: CRMActionProposal = {
    id: `proposal-${hashObject(["email-customer", customer.id, subject, text]).slice(0, 10)}`,
    kind: "send_email",
    title: `Email ${safeText(customer.name) || safeText(customer.email)}`,
    status: "proposed",
    reasoning: "Draft prepared for manual handoff after confirming the recipient.",
    evidence: [makeEvidence("customer", `${safeText(customer.name)} <${safeText(customer.email)}>`, "customer", customer.id)],
    payload: {
      to: [{ name: safeText(customer.name), email: safeText(customer.email) }],
      subject,
      text,
      recordId: customer.id,
      customerId: customer.legacyCustomerId,
      templateId: template?.id || null,
    },
    draft: text,
    createdAt: new Date().toISOString(),
  }
  const [persisted] = await persistActionProposals(user, [proposal])
  return { ok: true, approvalRequired: true, readiness, proposal: persisted }
}

async function donorSearchReadiness(user: UserContext) {
  const integrations = await getIntegrationSummary(user)
  const donorSearch = integrations.find((integration) => integration.key === "donorsearch")
  const ready = donorSearch?.config?.status === "configured" || donorSearch?.config?.status === "enabled"
  return {
    ready,
    providerKey: "donorsearch",
    status: donorSearch?.config?.status || "not_configured",
    message: ready
      ? "DonorSearch is marked configured. Live enrichment still requires server-side API credentials and private API docs."
      : "DonorSearch is not configured. The agent can prepare a research request, but it will not perform live enrichment.",
  }
}

async function prepareDonorResearch(user: UserContext, args: Record<string, any>) {
  const lookup = await findCustomer(user, { customerId: args.customerId, query: args.customer || args.query || args.email })
  const customer = lookup.customer
  if (!customer && lookup && (lookup as any).status !== "no_match") return { ok: false, needsResolution: true, lookup }
  const readiness = await donorSearchReadiness(user)
  const proposal: CRMActionProposal = {
    id: `proposal-${hashObject(["donor-research", customer?.id || args.query || args.email, args.reason]).slice(0, 10)}`,
    kind: "prepare_donor_research",
    title: `Prepare donor research${customer?.name ? ` for ${customer.name}` : ""}`,
    status: "proposed",
    reasoning: safeText(args.reasoning) || "Create a review queue item for donor research. No live enrichment runs without private API docs and credentials.",
    evidence: customer?.id ? [makeEvidence("customer", safeText(customer.name) || customer.id, "customer", customer.id)] : [],
    payload: {
      customerId: customer?.legacyCustomerId || null,
      donorRecordId: customer?.id || null,
      researchGoal: safeText(args.researchGoal || args.reason) || "Assess donor research and connection opportunities.",
      readiness,
    },
    createdAt: new Date().toISOString(),
  }
  const [persisted] = await persistActionProposals(user, [proposal])
  return { ok: true, approvalRequired: true, readiness, proposal: persisted }
}

const relationshipProposalSchema = z.object({
  recordId: z.string().uuid(),
  title: z.string().trim().min(1).max(200),
  notes: z.string().max(6000).optional(),
  description: z.string().max(6000).optional(),
  priority: z.enum(["low", "medium", "high", "urgent"]).default("medium"),
})

async function prepareRelationshipChange(user: UserContext, args: Record<string, any>) {
  const input = relationshipProposalSchema.parse(args)
  const businessId = user.business?.id
  if (!businessId) throw new Error("Business scope missing")

  const { data: target, error } = await supabase.from("crm_records").select("id, display_name, values, updated_at")
    .eq("business_id", businessId).eq("id", input.recordId).eq("lifecycle_status", "active").maybeSingle()
  if (error || !target) throw new Error("Relationship unavailable")
  const kind = input.notes === undefined ? "create_task" : "update_relationship"
  const payload = kind === "create_task"
    ? { recordId: target.id, title: input.title, description: input.description || "", priority: input.priority }
    : { recordId: target.id, notes: input.notes }
  const [proposal] = await persistActionProposals(user, [{
    id: `proposal-${hashObject([kind, target.id, target.updated_at, input]).slice(0, 24)}`,
    kind, title: input.title, status: "proposed", payload,
    reasoning: kind === "create_task" ? "Create a task on the selected relationship." : "Replace the notes on the selected relationship.",
    evidence: [makeEvidence("Relationship", target.display_name, "crm_record", target.id)],
    diff: kind === "create_task"
      ? { relationship: target.display_name, title: input.title, description: input.description || "", priority: input.priority }
      : { relationship: target.display_name, field: "Notes", before: target.values?.notes ?? "", after: input.notes },
    createdAt: new Date().toISOString(),
  }], target)
  return { ok: true, proposal, approvalRequired: true }
}

export const CRM_MCP_TOOLS = [
  {
    name: "crm.describe_schema",
    description: "Describe editable CRM tables, field permissions, and user/business scoping.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "crm.list_connected_tools",
    description: "Connected tools include Gmail and in-platform config tools. Future tools such as accounting, SMS, calendar, survey, donor research, etc. will be listed here.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "crm.find_customer",
    description: "Resolve a customer by name or email with no-match and ambiguity handling.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        name: { type: "string" },
        email: { type: "string" },
      },
    },
  },
  {
    name: "crm.prepare_email_to_customer",
    description: "Resolve a customer, optionally apply an email template, and persist an approval-gated email proposal. Does not send.",
    inputSchema: {
      type: "object",
      properties: {
        customer: { type: "string" },
        customerId: { type: "string" },
        email: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
        topic: { type: "string" },
        templateId: { type: "string" },
        templateName: { type: "string" },
        variables: { type: "object" },
      },
    },
  },
  {
    name: "crm.prepare_donor_research",
    description: "Prepare a DonorSearch-ready donor research request and approval row. No live enrichment runs without credentials/docs.",
    inputSchema: {
      type: "object",
      properties: {
        customer: { type: "string" },
        customerId: { type: "string" },
        email: { type: "string" },
        donorRecordId: { type: "string" },
        researchGoal: { type: "string" },
        reasoning: { type: "string" },
      },
    },
  },
  {
    name: "crm.email_provider_readiness",
    description: "Check whether the shared server email provider is configured for send/fetch.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "crm.query_records",
    description: "Query scoped CRM records. Supports entity, limit, search, exact filters, and selected fields. Use this instead of prompt-loaded raw rows.",
    inputSchema: {
      type: "object",
      properties: {
        entity: { type: "string", enum: Object.keys(CRM_SCHEMA) },
        limit: { type: "number" },
        search: { type: "string" },
        filters: { type: "object" },
        fields: { type: "array", items: { type: "string" } },
      },
      required: ["entity"],
    },
  },
  {
    name: "crm.run_analysis",
    description: "Run or reuse cached CRM data analysis. Results are stored in Supabase crm_data_analyses.",
    inputSchema: {
      type: "object",
      properties: {
        analysisTypes: {
          type: "array",
          items: {
            type: "string",
            enum: ["sentiment", "themes", "pain_points", "trends", "churn_risk", "health_scores", "feature_requests", "opportunities"],
          },
        },
      },
      required: ["analysisTypes"],
    },
  },
  {
    name: "crm.prepare_relationship_change",
    description: "Propose a task or a replacement for relationship notes. Omit notes for a task. The app shows the proposed changes for review.",
    inputSchema: {
      type: "object",
      properties: {
        recordId: { type: "string" },
        title: { type: "string" },
        notes: { type: "string" },
        description: { type: "string" },
        priority: { type: "string", enum: ["low", "medium", "high", "urgent"] },
      },
      required: ["recordId", "title"],
    },
  },
  {
    name: "crm.prepare_import",
    description: "Create an import preview from contact rows supplied by the user. The user can open the preview and commit it in Import data.",
    inputSchema: {
      type: "object",
      properties: { rows: { type: "array", maxItems: 100, items: { type: "object" } } },
      required: ["rows"],
    },
  },
]

export const CRM_OPENAI_TOOLS = CRM_MCP_TOOLS.map((tool) => ({
  type: "function" as const,
  function: {
    name: tool.name.replace(/\./g, "__"),
    description: tool.description,
    parameters: tool.inputSchema,
  },
}))

export function openAIToolNameToCRM(name: string) {
  return name.replace(/__/g, ".")
}

export async function callCRMTool(user: UserContext, name: string, args: Record<string, any>, request?: NextRequest) {
  if (!CRM_MCP_TOOLS.some((tool) => tool.name === name)) throw new Error("CRM tool is unavailable")

  if (name === "crm.describe_schema") {
    return { content: [{ type: "text", text: JSON.stringify(CRM_SCHEMA, null, 2) }] }
  }

  if (name === "crm.query_records") {
    return { content: [{ type: "text", text: JSON.stringify(await queryCRMRecords(user, args), null, 2) }] }
  }

  if (name === "crm.list_connected_tools") {
    return { content: [{ type: "text", text: JSON.stringify(await listConnectedTools(user), null, 2) }] }
  }

  if (name === "crm.find_customer") {
    return { content: [{ type: "text", text: JSON.stringify(await findCustomer(user, args), null, 2) }] }
  }

  if (name === "crm.prepare_email_to_customer") {
    return { content: [{ type: "text", text: JSON.stringify(await prepareEmailToCustomer(user, args, request), null, 2) }] }
  }

  if (name === "crm.prepare_donor_research") {
    return { content: [{ type: "text", text: JSON.stringify(await prepareDonorResearch(user, args), null, 2) }] }
  }

  if (name === "crm.email_provider_readiness" && request) {
    return { content: [{ type: "text", text: JSON.stringify(await getEmailProviderReadiness(request), null, 2) }] }
  }

  if (name === "crm.run_analysis") {
    const requestedTypes = (Array.isArray(args.analysisTypes) ? args.analysisTypes : selectAnalysisTypes(""))
      .filter((type: string): type is AnalysisType =>
        ["sentiment", "themes", "pain_points", "trends", "churn_risk", "health_scores", "feature_requests", "opportunities"].includes(type),
      )
    const { analyses, statuses } = await runCachedAnalyses(user, [...new Set<AnalysisType>(requestedTypes)].slice(0, 3))
    return { content: [{ type: "text", text: JSON.stringify({ analyses, statuses }, null, 2) }] }
  }

  if (name === "crm.prepare_relationship_change") {
    return { content: [{ type: "text", text: JSON.stringify(await prepareRelationshipChange(user, args), null, 2) }] }
  }

  if (name === "crm.prepare_import") {
    const rows = z.array(z.record(z.unknown())).max(100).parse(args.rows)
    const preview = await previewCRMImport(user, rows, true)
    return { content: [{ type: "text", text: JSON.stringify({ id: preview.id, contacts: preview.contacts.length,
      message: "The preview is ready under Import data." }) }] }
  }

  throw new Error(`Unknown CRM MCP tool: ${name}`)
}
