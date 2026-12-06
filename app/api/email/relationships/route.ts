import { type NextRequest, NextResponse } from "next/server"
import { supabaseAdmin as supabase } from "@/lib/supabase/server"
import { getCurrentUser } from "@/lib/supabase/auth"
import { z } from "zod"
import { linkRelationshipForUser } from "@/lib/crm-platform"
import { nanoid } from "nanoid"

// GET: Fetch all relationships for the current user or get relationship for specific email
export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser(request)
    if (!user || !user.business?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const emailId = searchParams.get('emailId')

    if (user.business.follow_up_pilot_enabled) {
      if (emailId) {
        const { data: email, error } = await supabase.from("emails").select("id")
          .eq("user_id", user.id).eq("gmail_message_id", emailId).eq("explicitly_selected", true).maybeSingle()
        if (error) throw error
        if (!email) return NextResponse.json({ relationship: null })
        const { data: activity, error: activityError } = await supabase.from("activities")
          .select("crm_records(id, display_name, values)").eq("business_id", user.business.id)
          .eq("actor_user_id", user.id).eq("source_type", "selected_email").eq("source_id", email.id).maybeSingle()
        if (activityError) throw activityError
        const record = activity?.crm_records as unknown as { id: string; display_name: string; values: Record<string, string> } | null
        return NextResponse.json({ relationship: record && { ...record.values, id: record.id, name: record.display_name } })
      }

      const sender = searchParams.get("forSender")?.trim().toLowerCase()
      const base = () => supabase.from("crm_records")
        .select("id, display_name, values, crm_object_types!inner(api_name)").eq("business_id", user.business.id)
        .eq("crm_object_types.api_name", "people").eq("lifecycle_status", "active").order("display_name")
      const { data, error } = await base().limit(200)
      if (sender && data) {
        const { data: exact, error: exactError } = await base().ilike("values->>email", sender.replace(/[%_\\]/g, "\\$&")).limit(200)
        if (exactError) throw exactError
        const known = new Set(exact?.map((person) => person.id))
        data.splice(0, data.length, ...(exact || []), ...data.filter((person) => !known.has(person.id)))
      }
      if (error) throw error
      return NextResponse.json({ relationships: (data || []).map((record) => ({
        ...record.values, id: record.id, name: record.display_name,
      })) })
    }

    // If emailId provided, fetch relationship for that email
    if (emailId) {
      const { data: mapping } = await supabase
        .from('email_relationship_mappings')
        .select('relationship_id, customers!inner(id, name, email, relationship_type)')
        .eq('user_id', user.id)
        .eq('email_id', emailId)
        .single()

      if (mapping) {
        return NextResponse.json({ relationship: mapping.customers }, { status: 200 })
      } else {
        return NextResponse.json({ relationship: null }, { status: 200 })
      }
    }

    // Otherwise, fetch all relationships
    const { data: relationships, error } = await supabase
      .from('customers')
      .select('id, name, email, relationship_type')
      .eq('business_id', user.business.id)
      .order('name', { ascending: true })

    if (error) {
      console.error("Error fetching relationships:", error)
      return NextResponse.json({ error: "Failed to fetch relationships" }, { status: 500 })
    }

    return NextResponse.json({ relationships: relationships || [] }, { status: 200 })
  } catch (err: any) {
    console.error("Error in GET /api/email/relationships:", err)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}

// POST: Attach email to relationship
export async function POST(request: NextRequest) {
  try {
    const user = await getCurrentUser(request)
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { emailId, relationshipId, createPerson } = await request.json()

    if (!emailId || (!relationshipId && createPerson !== true)) {
      return NextResponse.json({ error: "Email ID and relationship ID are required" }, { status: 400 })
    }

    if (user.business?.follow_up_pilot_enabled) {
      if (typeof emailId !== "string" || (createPerson !== true && !z.string().uuid().safeParse(relationshipId).success)) {
        return NextResponse.json({ error: "Select a valid email and relationship" }, { status: 400 })
      }
      const { data: email, error } = await supabase.from("emails").select("id, subject, sender_name, sender_email")
        .eq("user_id", user.id).eq("gmail_message_id", emailId).eq("explicitly_selected", true).maybeSingle()
      if (error) throw error
      if (!email) return NextResponse.json({ error: "Save this message before linking it" }, { status: 409 })

      let personId = relationshipId
      if (createPerson === true) {
        const sender = z.string().email().safeParse(email.sender_email?.trim().toLowerCase())
        if (!sender.success) return NextResponse.json({ error: "This message has no valid sender address" }, { status: 400 })
        const { data: person, error: createError } = await supabase.rpc("create_follow_up_person", {
          p_business: user.business.id, p_actor: user.id, p_source: email.id,
        })
        if (createError) throw createError
        if (!person) return NextResponse.json({ error: "Choose an existing person or refresh the queue" }, { status: 409 })
        personId = person
      }

      const { data: person, error: personError } = await supabase.from("crm_records")
        .select("id, crm_object_types!inner(api_name)").eq("business_id", user.business.id).eq("id", personId)
        .eq("lifecycle_status", "active").eq("crm_object_types.api_name", "people").maybeSingle()
      if (personError) throw personError
      if (!person) return NextResponse.json({ error: "Person not found" }, { status: 404 })
      await linkRelationshipForUser(user, {
        explicitRecordId: person.id, sourceType: "selected_email", sourceId: email.id, subject: email.subject,
      })
      return NextResponse.json({ success: true })
    }
    if (createPerson === true) return NextResponse.json({ error: "Follow-up is disabled" }, { status: 403 })

    // Verify relationship belongs to user's business
    const { data: relationship } = await supabase
      .from('customers')
      .select('id, business_id')
      .eq('id', relationshipId)
      .single()

    if (!relationship || relationship.business_id !== user.business?.id) {
      return NextResponse.json({ error: "Relationship not found" }, { status: 404 })
    }

    // Check if mapping already exists
    const { data: existing } = await supabase
      .from('email_relationship_mappings')
      .select('id')
      .eq('user_id', user.id)
      .eq('email_id', emailId)
      .single()

    if (existing) {
      // Update existing mapping
      const { error: updateError } = await supabase
        .from('email_relationship_mappings')
        .update({ relationship_id: relationshipId })
        .eq('id', existing.id)

      if (updateError) {
        console.error("Error updating email-relationship mapping:", updateError)
        return NextResponse.json({ error: "Failed to update mapping" }, { status: 500 })
      }
    } else {
      // Create new mapping
      const { error: insertError } = await supabase
        .from('email_relationship_mappings')
        .insert({
          id: nanoid(),
          user_id: user.id,
          email_id: emailId,
          relationship_id: relationshipId,
        })

      if (insertError) {
        console.error("Error creating email-relationship mapping:", insertError)
        return NextResponse.json({ error: "Failed to create mapping" }, { status: 500 })
      }
    }

    return NextResponse.json({ success: true }, { status: 200 })
  } catch (err: any) {
    console.error("Error in POST /api/email/relationships:", err)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}

// DELETE: Remove email from relationship
export async function DELETE(request: NextRequest) {
  try {
    const user = await getCurrentUser(request)
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const { searchParams } = new URL(request.url)
    const emailId = searchParams.get('emailId')

    if (!emailId) {
      return NextResponse.json({ error: "Email ID is required" }, { status: 400 })
    }

    const { error } = await supabase
      .from('email_relationship_mappings')
      .delete()
      .eq('user_id', user.id)
      .eq('email_id', emailId)

    if (error) {
      console.error("Error deleting email-relationship mapping:", error)
      return NextResponse.json({ error: "Failed to remove mapping" }, { status: 500 })
    }

    return NextResponse.json({ success: true }, { status: 200 })
  } catch (err: any) {
    console.error("Error in DELETE /api/email/relationships:", err)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}

