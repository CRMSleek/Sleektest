import { type NextRequest, NextResponse } from "next/server"
import OpenAI from "openai"
import { reviewProposal, ReviewError } from "@/lib/crm-review"
import { getCurrentUser } from "@/lib/supabase/auth"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"
import { INTERACTIVE_PROMPT_SYSTEM_GUIDE } from "@/lib/agent-interactive-prompts"
import {
  CRM_OPENAI_TOOLS,
  DEFAULT_AGENT_SKILLS,
  buildCRMAgentContext,
  callCRMTool,
  formatAgentContext,
  openAIToolNameToCRM,
  type CRMAgentContext,
  type UserContext,
} from "@/lib/crm-agent-tools"

export const runtime = "nodejs"

const client = new OpenAI({
  apiKey: process.env.OPENROUTER_KEY || "",
  baseURL: "https://openrouter.ai/api/v1",
  maxRetries: 0,
})

const MODEL = process.env.OPENROUTER_MODEL || "z-ai/glm-5.3-flash"
const MAX_STORED_MESSAGES = 44
const MAX_CONTEXT_CHARS = 12000
const COMPRESS_BATCH = 12
const MODEL_ROUNDS = 4
const MODEL_DEADLINE_MS = 28_000
const MODEL_OUTPUT_TOKENS = 900
const MODEL_REQUEST_BYTES = 24_000
const MAX_TOOL_CALLS = 6
const MAX_MODEL_COST_USD = 0.12
const MAX_PROVIDER_PRICE = { prompt: 1, completion: 2, request: 0 }

const SYSTEM_PROMPT = `
You are SleekCRM Agent, an approval-gated CRM operator.

Core loop:
1. Investigate Supabase CRM data through MCP tool calls.
2. Summarize only what the tools return. Do not pre-generate insight lists or analysis dumps.
3. Guide the user with short answers and interactive choices (yes/no, single-choice, or multi-choice buttons) for the next step.
4. Recommend concrete CRM tasks, draft messages, draft reports, draft automations, donor follow-ups, event follow-ups, and record updates with reasoning and evidence.
5. Propose changes for review in the app. Email drafts are for manual handoff.
6. After approval, summarize execution result.

Rules:
- Never claim an action was executed unless the API reports completion.
- Never invent customers, quotes, counts, survey answers, emails, or analysis results.
- Query Supabase with CRM MCP tools when record details are needed. Do not ask the user for data that tools can fetch.
- Run analysis tools only when the user's question requires them. Do not volunteer broad insight reports.
- Use the typed tools to find records and prepare proposals.
- Treat native surveys as the primary feedback workflow. Treat forms as generic CRM intake until publishing is complete.
- Fundraising should focus on donor research, connection, and follow-up. Donations are supporting records; do not imply payment processing is active.
- DonorSearch is readiness-gated. Do not claim live enrichment unless credentials and private API docs are configured server-side.
- Do not dump broad record lists into the answer. Query narrowly and summarize.
- The tool interface cannot execute CRM changes or send email.
- Prefer direct, operational writing.
- If cached analysis was used, mention that it came from the recent Supabase analysis cache.
- If evidence is thin, say what data is missing and offer the smallest next step as an interactive choice.
- Any time you ask the user to choose, append one interactive JSON block. Do not ask yes/no or option-list questions as plain text.
- Prefer 2-4 concrete buttons over open-ended follow-up questions. Use open text only when the user needs to supply names, dates, or message wording.
- Do not claim HIPAA or FERPA compliance. Say compliance-readiness unless legal, deployment, policy, and contract controls are verified outside the app.

${INTERACTIVE_PROMPT_SYSTEM_GUIDE}
`.trim()

type DbChat = {
  id: string
  user_id: string
  title: string
  rolling_summary: string
  created_at: string
  updated_at: string
}

type DbMessage = {
  id: string
  user_id: string
  chat_id: string
  role: string
  content: string
  created_at: string
}

type AssistantChat = {
  id: string
  title: string
  created_at: string
  updated_at: string
}

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam

async function listChats(userId: string): Promise<AssistantChat[]> {
  const { data, error } = await supabase
    .from("analytics_assistant_chats")
    .select("id, title, created_at, updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })

  if (error) {
    console.error("listChats:", error)
    return []
  }
  return (data as AssistantChat[]) || []
}

async function cleanupEmptyChats(userId: string, excludeChatId?: string) {
  const { data } = await supabase
    .from("analytics_assistant_chats")
    .select("id, created_at, updated_at")
    .eq("user_id", userId)

  const idsToDelete = (data || [])
    .filter((chat: any) => chat.created_at === chat.updated_at && chat.id !== excludeChatId)
    .map((chat: any) => chat.id)

  if (idsToDelete.length > 0) {
    await supabase.from("analytics_assistant_chats").delete().in("id", idsToDelete)
  }
}

async function getChat(userId: string, chatId: string): Promise<DbChat | null> {
  const { data, error } = await supabase
    .from("analytics_assistant_chats")
    .select("id, user_id, title, rolling_summary, created_at, updated_at")
    .eq("user_id", userId)
    .eq("id", chatId)
    .maybeSingle()

  if (error) {
    console.error("getChat:", error)
    return null
  }
  return (data as DbChat) || null
}

async function getLatestChat(userId: string): Promise<DbChat | null> {
  const { data, error } = await supabase
    .from("analytics_assistant_chats")
    .select("id, user_id, title, rolling_summary, created_at, updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) {
    console.error("getLatestChat:", error)
    return null
  }
  return (data as DbChat) || null
}

async function createChat(userId: string, title = "CRM agent session"): Promise<DbChat | null> {
  const now = new Date().toISOString()
  const { data, error } = await supabase
    .from("analytics_assistant_chats")
    .insert({ user_id: userId, title: title.slice(0, 72), rolling_summary: "", created_at: now, updated_at: now })
    .select("id, user_id, title, rolling_summary, created_at, updated_at")
    .single()

  if (error) {
    console.error("createChat:", error)
    return null
  }
  return data as DbChat
}

async function resolveChat(userId: string, chatId?: string, title?: string): Promise<DbChat | null> {
  if (chatId) {
    const chat = await getChat(userId, chatId)
    if (chat) return chat
  }
  const latest = await getLatestChat(userId)
  return latest || createChat(userId, title)
}

async function touchChat(chatId: string, title?: string) {
  const updates: Record<string, any> = { updated_at: new Date().toISOString() }
  if (title) updates.title = title.slice(0, 72)
  await supabase.from("analytics_assistant_chats").update(updates).eq("id", chatId)
}

async function getRollingSummary(chatId: string): Promise<string> {
  const { data } = await supabase.from("analytics_assistant_chats").select("rolling_summary").eq("id", chatId).maybeSingle()
  return (data?.rolling_summary as string) || ""
}

async function setRollingSummary(chatId: string, summary: string) {
  await supabase
    .from("analytics_assistant_chats")
    .update({ rolling_summary: summary, updated_at: new Date().toISOString() })
    .eq("id", chatId)
}

async function listMessages(chatId: string): Promise<DbMessage[]> {
  const { data, error } = await supabase
    .from("analytics_assistant_messages")
    .select("id, user_id, chat_id, role, content, created_at")
    .eq("chat_id", chatId)
    .order("created_at", { ascending: true })
    .limit(500)

  if (error) {
    console.error("listMessages:", error)
    return []
  }
  return (data as DbMessage[]) || []
}

function totalChars(messages: DbMessage[]) {
  return messages.reduce((sum, message) => sum + (message.content?.length || 0), 0)
}

function shouldCompress(messages: DbMessage[]) {
  return messages.length > MAX_STORED_MESSAGES || totalChars(messages) > MAX_CONTEXT_CHARS
}

async function ensureWithinLimits(chatId: string) {
  for (let round = 0; round < 20; round += 1) {
    const messages = await listMessages(chatId)
    if (!shouldCompress(messages)) break
    const batch = messages.slice(0, Math.min(COMPRESS_BATCH, messages.length))
    const transcript = batch.map((message) => `${message.role}: ${message.content}`).join("\n")
    const prior = await getRollingSummary(chatId)
    const merged = [prior, transcript].filter(Boolean).join("\n---\n").slice(-8000)
    await setRollingSummary(chatId, merged)
    await supabase.from("analytics_assistant_messages").delete().in("id", batch.map((message) => message.id))
  }
}

function enabledSkillPrompt(enabledSkillIds?: string[]) {
  const enabled = DEFAULT_AGENT_SKILLS.filter((skill) => enabledSkillIds?.includes(skill.id))
  if (enabled.length === 0) return "No custom skills enabled."
  return enabled.map((skill) => `Skill: ${skill.name}\nDescription: ${skill.description}\nInstructions: ${skill.instructions}`).join("\n\n")
}

function buildChatMessages(params: {
  rollingSummary: string
  messages: DbMessage[]
  userName?: string | null
  context: CRMAgentContext | null
  enabledSkillIds?: string[]
}): ChatMessage[] {
  const summaryBlock = params.rollingSummary ? `\nEarlier conversation summary:\n${params.rollingSummary}` : ""
  const userBlock = params.userName ? `\nUser display name: ${params.userName}` : ""
  return [
    {
      role: "system",
      content: `${SYSTEM_PROMPT}\n\nEnabled lightweight skills:\n${enabledSkillPrompt(params.enabledSkillIds)}\n\nCRM tool context:\n${formatAgentContext(params.context)}${summaryBlock}${userBlock}`,
    },
    ...params.messages.map((message): ChatMessage => ({
      role: message.role === "assistant" ? "assistant" : "user",
      content: message.content,
    })),
  ]
}

function parseToolArguments(value: string | null | undefined) {
  if (!value) return {}
  try {
    return JSON.parse(value)
  } catch {
    return {}
  }
}

function toolResultText(result: unknown) {
  const text = typeof result === "string" ? result : JSON.stringify(result, null, 2)
  return text.length > 3000 ? `${text.slice(0, 3000)}\n...[truncated]` : text
}

async function runAgentCompletion(params: {
  user: UserContext
  request: NextRequest
  messages: ChatMessage[]
  onProgress?: (message: string) => void
}) {
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [...params.messages]
  const signal = AbortSignal.any([params.request.signal, AbortSignal.timeout(MODEL_DEADLINE_MS)])
  const traceId = crypto.randomUUID()
  const startedAt = Date.now()
  let totalCost = 0
  let calls = 0
  let outcome = "budget"
  let costReported = true

  try {
    for (let round = 0; round < MODEL_ROUNDS; round += 1) {
      const tools = CRM_OPENAI_TOOLS
      const requestBytes = Buffer.byteLength(JSON.stringify({ messages, tools }))
      const estimatedCost = (requestBytes * MAX_PROVIDER_PRICE.prompt + MODEL_OUTPUT_TOKENS * MAX_PROVIDER_PRICE.completion) / 1_000_000
      if (signal.aborted || requestBytes > MODEL_REQUEST_BYTES || totalCost + estimatedCost > MAX_MODEL_COST_USD) break
      params.onProgress?.(round === 0 ? "Reading CRM context" : "Reviewing tool results")
      const response = await client.chat.completions.create({
        model: MODEL,
        messages,
        temperature: 0.35,
        max_tokens: MODEL_OUTPUT_TOKENS,
        tools,
        tool_choice: "auto",
        provider: { max_price: MAX_PROVIDER_PRICE, require_parameters: true },
      } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming, { signal })

      const usage = response.usage as (typeof response.usage & { cost?: number })
      const hasCost = typeof usage?.cost === "number" && Number.isFinite(usage.cost)
      costReported = costReported && hasCost
      totalCost += hasCost ? usage!.cost! : estimatedCost
      const message = response.choices[0]?.message
      const toolCalls = message?.tool_calls || []
      if (!toolCalls.length) {
        outcome = "finished"
        return message?.content?.trim() || ""
      }
      if (calls + toolCalls.length > MAX_TOOL_CALLS || round === MODEL_ROUNDS - 1) break

      messages.push({ role: "assistant", content: message?.content || "", tool_calls: toolCalls })
      for (const toolCall of toolCalls) {
        if (signal.aborted) break
        if (toolCall.type !== "function") continue
        calls += 1
        const toolName = openAIToolNameToCRM(toolCall.function.name)
        const allowedTool = CRM_OPENAI_TOOLS.some((tool) => tool.function.name === toolCall.function.name)
        const toolStartedAt = Date.now()
        const args = parseToolArguments(toolCall.function.arguments)
        let result: unknown
        let status = "complete"
        try {
          params.onProgress?.("Checking CRM records")
          result = await callCRMTool(params.user, toolName, args, params.request)
        } catch {
          status = "failed"
          result = { error: "CRM tool could not complete. Check its inputs or try a narrower request." }
        }
        console.info(JSON.stringify({ event: "crm_agent.tool", traceId, tool: allowedTool ? toolName : "unknown",
          status, elapsedMs: Date.now() - toolStartedAt }))
        messages.push({ role: "tool", tool_call_id: toolCall.id, content: toolResultText(result) })
      }
    }
    return "I reached the CRM request budget. Try a narrower question."
  } catch (error) {
    outcome = signal.aborted ? "timeout" : "failed"
    throw error
  } finally {
    console.info(JSON.stringify({ event: "crm_agent.run", traceId, outcome, toolCalls: calls,
      elapsedMs: Date.now() - startedAt, costUsd: totalCost, measuredCost: costReported }))
  }
}

function extractNamedTarget(prompt: string, verbs: string[]) {
  const escaped = verbs.map((verb) => verb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
  const match = prompt.match(new RegExp(`\\b(?:${escaped})\\b\\s+(?:to\\s+|for\\s+)?([A-Za-z0-9@._' -]{2,80})`, "i"))
  return (match?.[1] || "").replace(/\b(and|about|regarding|with|please|then|also)\b.*$/i, "").replace(/\s+/g, " ").trim()
}

function parseToolPayload(result: any) {
  const text = result?.content?.[0]?.text
  if (typeof text !== "string") return result
  try {
    return JSON.parse(text)
  } catch {
    return { message: text }
  }
}

type DirectWorkflowResult = {
  kind: string
  ok: boolean
  message: string
}

function interactiveBlock(prompt: {
  type: "yes_no" | "single_choice" | "multi_choice"
  title: string
  options: Array<{ label: string; value: string }>
}) {
  return `\n\n\`\`\`json\n${JSON.stringify({ interactive: prompt })}\n\`\`\``
}

function directWorkflowReply(results: DirectWorkflowResult[]) {
  const lines = ["Handled direct CRM task(s):"]
  for (const result of results) {
    lines.push(`- ${result.ok ? "Done" : "Failed"}: ${result.kind}. ${result.message}`)
  }

  const hasFailure = results.some((result) => !result.ok)
  const hasSuccess = results.some((result) => result.ok)

  if (hasFailure && !hasSuccess) {
    return (
      lines.join("\n") +
      interactiveBlock({
        type: "single_choice",
        title: "How should I continue?",
        options: [
          { label: "Find customer", value: "Find the right customer record for this task and show the closest matches." },
          { label: "Change task", value: "Show the next CRM tasks I can run from the current workspace." },
          { label: "Try again", value: "Ask me only for the missing field needed to retry this task." },
        ],
      })
    )
  }

  return (
    lines.join("\n") +
    interactiveBlock({
      type: "single_choice",
      title: "What next?",
      options: [
        { label: "Review approvals", value: "Show pending approval actions and ask which one I should approve, edit, or reject." },
        { label: "Adjust draft", value: "Help me adjust the draft or action you just prepared." },
        { label: "Next CRM task", value: "Show the next concrete CRM task I should run from current data." },
      ],
    })
  )
}

function modelFailureReply(error: unknown) {
  if (error instanceof Error && (error.name === "AbortError" || error.name === "APIUserAbortError")) {
    return "The agent reached its time limit. Try a narrower CRM question."
  }
  return "The agent model is unavailable. You can still review proposals, import contacts, and work from the follow-up queue."
}

async function runDirectWorkflows(user: any, prompt: string, request: NextRequest): Promise<DirectWorkflowResult[]> {
  const results: DirectWorkflowResult[] = []
  const wantsEmail = /^(?:please\s+)?(?:email|send (?:an? )?email to|draft (?:an? )?email (?:to|for)|write (?:an? )?email (?:to|for))\s+/i.test(prompt)
  const wantsDonorResearch = /\b(donor research|research donor|research this donor|donorsearch|wealth screen|wealth screening)\b/i.test(prompt)

  if (wantsEmail) {
    const target = extractNamedTarget(prompt, ["email", "send email", "draft email", "write email"])
    if (!target) {
      results.push({ kind: "email", ok: false, message: "Recipient name or email missing." })
    } else {
      try {
        const payload = parseToolPayload(
          await callCRMTool(user, "crm.prepare_email_to_customer", { customer: target, topic: prompt }, request),
        )
        results.push({
          kind: "email",
          ok: Boolean(payload.ok),
          message: payload.proposal
            ? `Prepared "${payload.proposal.title}" for approval.`
            : payload.message || payload.lookup?.message || payload.error || "Email workflow did not prepare a sendable proposal.",
        })
      } catch (error: any) {
        results.push({ kind: "email", ok: false, message: error?.message || "Email preparation failed." })
      }
    }
  }

  if (wantsDonorResearch) {
    try {
      const target = extractNamedTarget(prompt, ["research", "donor research", "research donor"]) || prompt
      const payload = parseToolPayload(
        await callCRMTool(user, "crm.prepare_donor_research", { customer: target, researchGoal: prompt }, request),
      )
      results.push({
        kind: "donor research",
        ok: Boolean(payload.ok),
        message: payload.proposal
          ? `Prepared "${payload.proposal.title}" for approval.`
          : payload.message || payload.readiness?.message || payload.error || "Donor research workflow completed.",
      })
    } catch (error: any) {
      results.push({ kind: "donor research", ok: false, message: error?.message || "Donor research preparation failed." })
    }
  }

  return results
}

async function serializeChats(userId: string) {
  return listChats(userId)
}

export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser(request)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const chatId = request.nextUrl.searchParams.get("chatId") || undefined
    const context = await buildCRMAgentContext(user, "current CRM overview", request)
    const chat = chatId ? await getChat(user.id, chatId) : await getLatestChat(user.id)

    await cleanupEmptyChats(user.id, chat?.id)

    const [chats, messages] = await Promise.all([serializeChats(user.id), chat ? listMessages(chat.id) : Promise.resolve([])])

    return NextResponse.json({
      chats,
      activeChatId: chat?.id || null,
      messages: messages.map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        created_at: message.created_at,
      })),
      context,
      workspace: context,
      toolStatuses: context.statuses,
      proposals: context.proposals,
      skills: DEFAULT_AGENT_SKILLS,
    })
  } catch (error) {
    console.error("Assistant GET error:", error)
    return NextResponse.json({ error: "Failed to load CRM agent" }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser(request)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const body = (await request.json().catch(() => ({}))) as {
      content?: string
      mode?: "chat" | "execute_action" | "reject_action" | "save_action" | "undo_action" | "record_delivery" | "record_unsent" | "refresh" | "new_chat"
      chatId?: string
      proposalId?: string
      revision?: number
      edits?: unknown
      enabledSkills?: string[]
      stream?: boolean
    }

    const mode = body.mode || (body.content ? "chat" : "refresh")

    if (mode === "new_chat" || mode === "refresh") {
      const context = await buildCRMAgentContext(user, "current CRM overview", request)
      const chat = mode === "new_chat" ? await createChat(user.id, "CRM agent session") : await resolveChat(user.id, body.chatId, "CRM agent session")
      await cleanupEmptyChats(user.id, chat?.id)
      const chats = await serializeChats(user.id)
      const messages = chat ? await listMessages(chat.id) : []

      return NextResponse.json({
        chat,
        activeChatId: chat?.id || null,
        chats,
        messages: messages.map((message) => ({ id: message.id, role: message.role, content: message.content, created_at: message.created_at })),
        context,
        workspace: context,
        toolStatuses: context.statuses,
        proposals: context.proposals,
        skills: DEFAULT_AGENT_SKILLS,
      })
    }

    if (mode === "execute_action" || mode === "reject_action" || mode === "save_action" || mode === "undo_action" || mode === "record_delivery" || mode === "record_unsent") {
      try {
        const proposal = await reviewProposal(user, mode, body.proposalId, body.revision, body.edits)
        return NextResponse.json({ proposal })
      } catch (error) {
        if (error instanceof ReviewError) return NextResponse.json({ error: error.message }, { status: error.status })
        throw error
      }
    }

    const content = typeof body.content === "string" ? body.content.trim() : ""
    if (!content || content.length > 4000) {
      return NextResponse.json({ error: "Enter a message between 1 and 4000 characters" }, { status: 400 })
    }

    const directResults = await runDirectWorkflows(user, content, request)
    const firstTitle = content.length > 8 ? content : "CRM agent session"
    const chat = await resolveChat(user.id, body.chatId, firstTitle)
    if (!chat) return NextResponse.json({ error: "Failed to create chat" }, { status: 500 })

    await ensureWithinLimits(chat.id)

    await supabase.from("analytics_assistant_messages").insert({
      user_id: user.id,
      chat_id: chat.id,
      role: "user",
      content,
      created_at: new Date().toISOString(),
    })
    await touchChat(chat.id, chat.title === "CRM agent session" ? firstTitle : undefined)

    if (directResults.length > 0) {
      const reply = directWorkflowReply(directResults)
      await supabase.from("analytics_assistant_messages").insert({
        user_id: user.id,
        chat_id: chat.id,
        role: "assistant",
        content: reply,
        created_at: new Date().toISOString(),
      })
      await touchChat(chat.id)

      const [updatedMessages, chats, updatedChat, updatedContext] = await Promise.all([
        listMessages(chat.id),
        serializeChats(user.id),
        getChat(user.id, chat.id),
        buildCRMAgentContext(user, content, request),
      ])

      return NextResponse.json({
        reply,
        messages: updatedMessages.map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          created_at: message.created_at,
        })),
        chats,
        activeChatId: chat.id,
        chat: updatedChat,
        context: updatedContext,
        workspace: updatedContext,
        toolStatuses: updatedContext.statuses,
        proposals: updatedContext.proposals,
        skills: DEFAULT_AGENT_SKILLS,
      })
    }

    const context = await buildCRMAgentContext(user, content, request)
    const rollingSummary = await getRollingSummary(chat.id)
    const messages = await listMessages(chat.id)
    const inputMessages = buildChatMessages({
      rollingSummary,
      messages,
      userName: user.name,
      context,
      enabledSkillIds: body.enabledSkills,
    })

    if (body.stream) {
      const encoder = new TextEncoder()

      return new Response(
        new ReadableStream({
          async start(controller) {
            const send = (event: string, payload: Record<string, unknown>) => {
              controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`))
            }

            let reply = ""

            send("context", {
              context,
              workspace: context,
              toolStatuses: context.statuses,
              proposals: context.proposals,
              activeChatId: chat.id,
              skills: DEFAULT_AGENT_SKILLS,
            })

            let modelError: unknown = null
            try {
              if (!process.env.OPENROUTER_KEY) throw new Error("OPENROUTER_KEY is missing")
              reply = await runAgentCompletion({ user, request, messages: inputMessages, onProgress: (message) => send("progress", { message }) })
              if (reply) send("delta", { delta: reply })
            } catch (error) {
              modelError = error
              console.warn("Assistant stream model unavailable")
            }

            if (!reply) {
              reply = modelFailureReply(modelError)
              send("delta", { delta: reply })
            }

            await supabase.from("analytics_assistant_messages").insert({
              user_id: user.id,
              chat_id: chat.id,
              role: "assistant",
              content: reply,
              created_at: new Date().toISOString(),
            })

            await touchChat(chat.id)
            await ensureWithinLimits(chat.id)

            const [updatedMessages, chats, updatedChat, updatedContext] = await Promise.all([
              listMessages(chat.id), serializeChats(user.id), getChat(user.id, chat.id), buildCRMAgentContext(user, content),
            ])

            send("done", {
              reply,
              messages: updatedMessages.map((message) => ({
                id: message.id,
                role: message.role,
                content: message.content,
                created_at: message.created_at,
              })),
              chats,
              activeChatId: chat.id,
              chat: updatedChat,
              context: updatedContext,
              workspace: updatedContext,
              toolStatuses: updatedContext.statuses,
              proposals: updatedContext.proposals,
              skills: DEFAULT_AGENT_SKILLS,
            })
            controller.close()
          },
        }),
        {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
          },
        },
      )
    }

    let reply = ""
    let modelError: unknown = null
    try {
      if (!process.env.OPENROUTER_KEY) throw new Error("OPENROUTER_KEY is missing")
      reply = await runAgentCompletion({ user, request, messages: inputMessages })
    } catch (error) {
      modelError = error
      console.warn("Assistant model unavailable")
    }

    if (!reply) reply = modelFailureReply(modelError)

    await supabase.from("analytics_assistant_messages").insert({
      user_id: user.id,
      chat_id: chat.id,
      role: "assistant",
      content: reply,
      created_at: new Date().toISOString(),
    })

    await touchChat(chat.id)
    await ensureWithinLimits(chat.id)

    const [updatedMessages, chats, updatedChat, updatedContext] = await Promise.all([
      listMessages(chat.id), serializeChats(user.id), getChat(user.id, chat.id), buildCRMAgentContext(user, content),
    ])

    return NextResponse.json({
      reply,
      messages: updatedMessages.map((message) => ({
        id: message.id,
        role: message.role,
        content: message.content,
        created_at: message.created_at,
      })),
      chats,
      activeChatId: chat.id,
      chat: updatedChat,
      context: updatedContext,
      workspace: updatedContext,
      toolStatuses: updatedContext.statuses,
      proposals: updatedContext.proposals,
      skills: DEFAULT_AGENT_SKILLS,
    })
  } catch (error) {
    console.error("SleekCRM agent error:", error)
    return NextResponse.json({ error: "SleekCRM agent failed to respond" }, { status: 500 })
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const user = await getCurrentUser(request)
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })

    const chatId = request.nextUrl.searchParams.get("chatId")
    if (!chatId) return NextResponse.json({ error: "chatId required" }, { status: 400 })

    await supabase.from("analytics_assistant_chats").delete().eq("user_id", user.id).eq("id", chatId)
    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Assistant DELETE error:", error)
    return NextResponse.json({ error: "Failed to delete chat" }, { status: 500 })
  }
}
