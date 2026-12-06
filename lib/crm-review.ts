import { z } from "zod"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"
import type { CRMActionProposal, UserContext } from "@/lib/crm-agent-tools"

const operations = {
  execute_action: "approve",
  reject_action: "reject",
  save_action: "edit",
  undo_action: "undo",
  record_delivery: "record_delivery",
  record_unsent: "record_unsent",
} as const

const requestSchema = z.object({
  proposalId: z.string().uuid(),
  revision: z.number().int().positive().max(2147483647),
  edits: z.record(z.string()).optional(),
})

export class ReviewError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export function serializeProposal(row: any): CRMActionProposal {
  return {
    id: row.id,
    kind: row.action_kind,
    title: row.title,
    status: row.status === "pending" ? "proposed" : row.status,
    reasoning: row.reasoning || "",
    evidence: row.evidence || [],
    payload: row.payload || {},
    revision: row.revision,
    diff: row.proposed_diff || {},
    managed: row.managed_review,
    receipt: row.execution_result || {},
    draft: row.payload?.text ?? row.payload?.draft,
    createdAt: row.created_at,
  }
}

export async function reviewProposal(user: UserContext, mode: keyof typeof operations, proposalId: unknown, revision: unknown, edits: unknown) {
  const parsed = requestSchema.safeParse({ proposalId, revision, edits })
  if (!parsed.success) throw new ReviewError("A valid proposal ID and revision are required", 400)
  if (!user.business?.id) throw new ReviewError("Proposal not found", 404)

  const { data, error } = await supabase.rpc("review_crm_proposal", {
    p_business: user.business.id,
    p_actor: user.id,
    p_proposal: parsed.data.proposalId,
    p_revision: parsed.data.revision,
    p_operation: operations[mode],
    p_edits: parsed.data.edits || {},
  })
  if (error) throw error
  if (data.error) throw new ReviewError(data.error, data.http)
  return serializeProposal(data.proposal)
}
