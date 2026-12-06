"use client"

import { useState, useEffect, useCallback } from "react"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Checkbox } from "@/components/ui/checkbox"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import EmailSend from "@/components/ui/email-send"
import EmailView from "@/components/ui/email-view"
import { MoreHorizontal, Plus, Search, Link as LinkIcon } from "lucide-react"
import { useToast } from "@/components/ui/use-toast"
import { motion, easeOut } from "framer-motion"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

export default function EmailPage() {
  const [OAuth, setOAuth] = useState(true)
  const [emails, setEmails] = useState<any[]>([])
  const [allEmails, setAllEmails] = useState<any[]>([]) // Store all emails for search filtering
  const [search, setSearch] = useState("")
  const [showEmailComponent, setShowEmailComponent] = useState(false)
  const [showEmailViewComponent, setShowEmailViewComponent] = useState<any>(null)
  const [emailSendMode, setEmailSendMode] = useState<'compose' | 'reply' | 'forward'>('compose')
  const [originalEmail, setOriginalEmail] = useState<any>(null)
  const [placeholderText, setPlaceholderText] = useState("No emails found.")
  const [nextPageToken, setNextPageToken] = useState<string | null>(null)
  const [currentPageToken, setCurrentPageToken] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(false)
  const [savedEmailIds, setSavedEmailIds] = useState<Set<string>>(new Set())
  const [checkedEmails, setCheckedEmails] = useState<Set<string>>(new Set())
  const [isSaving, setIsSaving] = useState(false)
  const [inboxError, setInboxError] = useState("")
  const [saveSummary, setSaveSummary] = useState("")
  const [failedMessages, setFailedMessages] = useState<{ selection: string; error: string }[]>([])
  const [emailRelationships, setEmailRelationships] = useState<Map<string, any>>(new Map())
  const [relationships, setRelationships] = useState<any[]>([])
  const [selectedEmailForAttachment, setSelectedEmailForAttachment] = useState<any>(null)
  const [selectedRelationshipId, setSelectedRelationshipId] = useState<string>("")
  const [isAttachingEmail, setIsAttachingEmail] = useState(false)
  const { toast } = useToast()

  const fadeUp = {
    hidden: { opacity: 0, y: 30 },
    visible: { opacity: 1, y: 0, transition: { duration: 1, ease: easeOut, when: "beforeChildren", staggerChildren: 0.15 } },
  }
  const fade = {
    hidden: { opacity: 0, y: 20 },
    visible: { opacity: 1, y: 0, transition: { duration: 0.8, ease: easeOut } },
  }

  const getOauth = async () => {
    try {
      const response = await fetch("/api/email")
      const data = await response.json()
      if (response.ok) setOAuth(data.OAuth)
    } catch (err) {
      console.error("Fetch OAuth error:", err)
    }
  }

  const fetchEmails = async (pageToken?: string | null, append: boolean = false) => {
    setIsLoading(true)
    setInboxError("")
    try {
      const response = await fetch("/api/email", { 
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ 
          pageToken: pageToken || undefined,
          maxResults: 10
        }),
      })
      const data = await response.json()
      if (response.ok) {
        const newEmails = data.emails || []
        if (append) {
          setAllEmails(prev => [...prev, ...newEmails])
          setEmails(prev => [...prev, ...newEmails])
        } else {
          setAllEmails(newEmails)
          setEmails(newEmails)
        }
        setNextPageToken(data.nextPageToken || null)
        setCurrentPageToken(pageToken || null)
      } else {
        setInboxError(data.error || "Could not list inbox headers")
      }
    } catch (err) {
      setInboxError("Could not list inbox headers")
    } finally {
      setIsLoading(false)
    }
  }

  const loadNextPage = () => {
    if (nextPageToken && !isLoading) {
      fetchEmails(nextPageToken, true)
    }
  }

  const loadPreviousPage = () => {
    if (!isLoading) {
      setAllEmails([])
      setEmails([])
      setNextPageToken(null)
      setCurrentPageToken(null)
      fetchEmails(null, false)
    }
  }

  const fetchSavedEmailIds = useCallback(async () => {
    try {
      const response = await fetch("/api/email/saved")
      if (response.ok) {
        const data = await response.json()
        setSavedEmailIds(new Set<string>(data.savedEmailIds || []))
      }
    } catch (err) {
      console.error("Failed to fetch saved email IDs:", err)
    }
  }, [])

  useEffect(() => {
    const visibleSaved = allEmails.filter((email) => savedEmailIds.has(email.id))
    const controller = new AbortController()
    void Promise.all(visibleSaved.map(async (email) => {
      try {
        const response = await fetch(`/api/email/relationships?emailId=${encodeURIComponent(email.id)}`, { signal: controller.signal })
        if (response.ok) {
          const data = await response.json()
          return [email.id, data.relationship] as const
        }
      } catch {
        // A missing relationship does not prevent reading the saved message.
      }
      return [email.id, null] as const
    })).then((entries) => {
      if (!controller.signal.aborted) setEmailRelationships(new Map(entries))
    })
    return () => controller.abort()
  }, [savedEmailIds, allEmails])

  // Fetch all relationships for dropdown
  const fetchRelationships = async () => {
    try {
      const response = await fetch("/api/email/relationships")
      if (response.ok) {
        const data = await response.json()
        setRelationships(data.relationships || [])
      }
    } catch (err) {
      console.error("Failed to fetch relationships:", err)
    }
  }

  const toggleSelection = (emailId: string, checked: boolean) => {
    setFailedMessages((previous) => previous.filter((item) => item.selection !== emailId))
    setCheckedEmails((previous) => {
      const next = new Set(previous)
      if (checked && next.size < 25) next.add(emailId)
      if (!checked) next.delete(emailId)
      return next
    })
  }

  const saveSelection = async (selections = [...checkedEmails]) => {
    if (!selections.length || isSaving) return
    setIsSaving(true)
    setSaveSummary("")
    try {
      const response = await fetch("/api/email/saved", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selections }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || "Could not save selected messages")
      const saved: string[] = data.saved || []
      const failed = data.items.filter((item: { saved: boolean }) => !item.saved)
      setSavedEmailIds((previous) => new Set([...previous, ...saved]))
      setCheckedEmails((previous) => new Set([...previous].filter((id) => !saved.includes(id))))
      setFailedMessages(failed)
      const count = data.checked === 1 ? "1 selected message" : `${data.checked} selected messages`
      setSaveSummary(`${count} checked. ${data.queueUpdated === false
        ? "Refresh Needs follow-up to check relationships." : `${data.needsRelationship} ${data.needsRelationship === 1 ? "needs" : "need"} a relationship.`}`)
    } catch (error) {
      toast({ title: error instanceof Error ? error.message : "Could not save messages", variant: "destructive" })
    } finally {
      setIsSaving(false)
    }
  }

  const removeSavedMessage = async (emailId: string) => {
    try {
      const response = await fetch("/api/email/saved", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emailIdsToDelete: [emailId] }),
      })
      if (!response.ok) throw new Error()
      setSavedEmailIds((previous) => new Set([...previous].filter((id) => id !== emailId)))
      setEmailRelationships((previous) => new Map([...previous].filter(([id]) => id !== emailId)))
      toast({ title: "Message removed from CRM analysis" })
    } catch {
      toast({ title: "Could not remove message", variant: "destructive" })
    }
  }

  const openMessage = useCallback(async (id: string, source = false, signal?: AbortSignal) => {
    try {
      const response = await fetch(`/api/email/saved?${source ? "source" : "selection"}=${encodeURIComponent(id)}`, { signal })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || "Source message unavailable")
      const message = data.message
      setShowEmailViewComponent({
        id: message.gmail_message_id, messageId: message.rfc_message_id, fromEmail: message.sender_email,
        from: message.sender_name || message.sender_email, subject: message.subject, to: message.recipient_to,
        date: new Date(message.date).toLocaleDateString(), html: message.content_html, content: message.content_text,
        savedSource: source,
      })
    } catch (error) {
      if (!signal?.aborted) toast({ title: error instanceof Error ? error.message : "Source message unavailable", variant: "destructive" })
    }
  }, [toast])

  useEffect(() => {
    getOauth()
    fetchEmails()
    fetchSavedEmailIds()
    fetchRelationships()
  }, [fetchSavedEmailIds])

  useEffect(() => {
    const source = new URLSearchParams(window.location.search).get("source")
    if (!source) return
    const controller = new AbortController()
    void openMessage(source, true, controller.signal)
    return () => controller.abort()
  }, [openMessage])

  // Handle manual email attachment to relationship
  const handleAttachEmailToRelationship = async () => {
    if (!selectedEmailForAttachment || !selectedRelationshipId) return

    setIsAttachingEmail(true)
    try {
      const response = await fetch("/api/email/relationships", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          emailId: selectedEmailForAttachment.id,
          relationshipId: selectedRelationshipId,
        }),
      })

      if (response.ok) {
        const relationship = relationships.find((r) => r.id === selectedRelationshipId)
        const newMap = new Map(emailRelationships)
        newMap.set(selectedEmailForAttachment.id, relationship)
        setEmailRelationships(newMap)

        toast({
          title: "Email attached",
          description: `Email attached to ${relationship?.name || "relationship"}`,
        })
        setSelectedEmailForAttachment(null)
        setSelectedRelationshipId("")
      } else {
        const data = await response.json().catch(() => ({}))
        throw new Error(data.error || "Failed to attach email")
      }
    } catch (err) {
      toast({
        title: "Error",
        description: err instanceof Error ? err.message : "Failed to attach email to relationship",
        variant: "destructive",
      })
    } finally {
      setIsAttachingEmail(false)
    }
  }

  useEffect(() => {
    if (!OAuth) {
      setPlaceholderText("Please configure email (SMTP/IMAP with app password) in Settings to use the email feature")
    } else {
      setPlaceholderText("No emails found.")
    }
  }, [OAuth])

  // Filter emails based on search query
  useEffect(() => {
    if (!search.trim()) {
      // If search is empty, show current page emails
      setEmails(allEmails)
    } else {
      // Filter emails based on search query (search in sender, subject, and content)
      const searchLower = search.toLowerCase()
      const filtered = allEmails.filter((email) => {
        const fromMatch = email.from?.toLowerCase().includes(searchLower)
        const subjectMatch = email.subject?.toLowerCase().includes(searchLower)
        const contentMatch = email.content?.toLowerCase().includes(searchLower) || 
                           email.html?.toLowerCase().includes(searchLower)
        return fromMatch || subjectMatch || contentMatch
      })
      setEmails(filtered)
    }
  }, [search, allEmails])

  return (
    <motion.div className="space-y-6 p-6" initial="hidden" animate="visible" variants={fadeUp}>
      <motion.div className="flex items-center justify-between" variants={fade}>
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Email</h1>
          <p className="text-muted-foreground">Send, receive, and track emails</p>
        </div>
        <Button className="gap-2" variant="default" disabled={!OAuth} onClick={() => {
          setEmailSendMode('compose')
          setOriginalEmail(null)
          setShowEmailComponent(true)
        }}>
          <Plus className="w-4 h-4" /> Compose
        </Button>
        {showEmailComponent && (
          <EmailSend 
            isOpen={showEmailComponent} 
            onClose={() => {
              setShowEmailComponent(false)
              setOriginalEmail(null)
              setEmailSendMode('compose')
            }}
            mode={emailSendMode}
            originalEmail={originalEmail}
          />
        )}
        {showEmailViewComponent && (
          <EmailView 
            isOpen={!!showEmailViewComponent} 
            onClose={() => setShowEmailViewComponent(null)} 
            emailId={showEmailViewComponent}
            onReply={(email) => {
              setEmailSendMode('reply')
              setOriginalEmail(email)
              setShowEmailComponent(true)
            }}
            onForward={(email) => {
              setEmailSendMode('forward')
              setOriginalEmail(email)
              setShowEmailComponent(true)
            }}
          />
        )}
      </motion.div>

      <motion.div className="flex items-center gap-4" variants={fade}>
        <div className="relative w-full max-w-md">
          <Input placeholder="Search emails..." value={search} onChange={(e) => setSearch(e.target.value)} className="pl-10" />
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
        </div>
      </motion.div>

      <div className="flex flex-wrap items-center gap-3">
        <Button className="min-h-11" disabled={!checkedEmails.size || isSaving} onClick={() => void saveSelection()}>
          Save selected messages
        </Button>
        <span>{checkedEmails.size} of 25 selected</span>
        {checkedEmails.size > 0 && <Button variant="outline" disabled={isSaving} onClick={() => {
          setCheckedEmails(new Set())
          setFailedMessages([])
        }}>Clear selection</Button>}
        {failedMessages.length > 0 && (
          <Button variant="outline" disabled={isSaving} onClick={() => void saveSelection(failedMessages.map((item) => item.selection))}>
            Retry failed messages ({failedMessages.length})
          </Button>
        )}
      </div>
      {saveSummary && <p role="status">{saveSummary} <Link href="/dashboard" className="underline">Needs follow-up</Link></p>}
      {failedMessages.length > 0 && <ul role="alert" className="list-inside list-disc text-destructive">
        {failedMessages.map((item) => <li key={item.selection}>{allEmails.find((email) => email.id === item.selection)?.subject || "Selected message"} · {item.error}</li>)}
      </ul>}
      {inboxError && <p role="alert" className="text-destructive">{inboxError}</p>}

      <motion.div className="overflow-x-auto rounded-lg border bg-background shadow-sm" variants={fade}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-24">Select to save</TableHead>
              <TableHead>Sender</TableHead>
              <TableHead>Subject</TableHead>
              <TableHead>Date</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center text-muted-foreground">
                  Loading emails...
                </TableCell>
              </TableRow>
            ) : emails.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center text-muted-foreground">
                  {search ? "No emails match your search." : placeholderText}
                </TableCell>
              </TableRow>
            ) : (
              emails.map((email) => {
                const attachedRelationship = emailRelationships.get(email.id)
                return (
                  <TableRow key={email.id}>
                    <TableCell>
                      {savedEmailIds.has(email.id) ? <span className="text-sm">Saved</span> : (
                        <Checkbox
                          aria-label={`Select ${email.subject || "message"}`}
                          checked={checkedEmails.has(email.id)}
                          onCheckedChange={(checked) => toggleSelection(email.id, checked === true)}
                          disabled={isSaving || (checkedEmails.size >= 25 && !checkedEmails.has(email.id))}
                        />
                      )}
                    </TableCell>
                    <TableCell>{email.from}</TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        <span>{email.subject}</span>
                        {attachedRelationship && (
                          <Badge variant="secondary" className="text-xs">
                            {attachedRelationship.name}
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>{email.date}</TableCell>
                    <TableCell className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon">
                            <MoreHorizontal className="w-4 h-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem disabled={!savedEmailIds.has(email.id)} onSelect={() => void openMessage(email.id)}>
                            View saved message
                          </DropdownMenuItem>
                          <DropdownMenuItem disabled={!savedEmailIds.has(email.id)} onSelect={() => void removeSavedMessage(email.id)}>
                            Remove from analysis
                          </DropdownMenuItem>
                          <Dialog>
                            <DialogTrigger asChild>
                              <DropdownMenuItem disabled={!savedEmailIds.has(email.id)} onSelect={(e) => {
                                e.preventDefault()
                                setSelectedEmailForAttachment(email)
                                setSelectedRelationshipId(attachedRelationship?.id || "")
                              }}>
                                <LinkIcon className="mr-2 h-4 w-4" />
                                {attachedRelationship ? "Change Relationship" : "Attach to Relationship"}
                              </DropdownMenuItem>
                            </DialogTrigger>
                            <DialogContent>
                              <DialogHeader>
                                <DialogTitle>Attach Email to Relationship</DialogTitle>
                                <DialogDescription>
                                  Select a relationship to attach this email to. The email will be associated with the selected relationship.
                                </DialogDescription>
                              </DialogHeader>
                              <div className="space-y-4 py-4">
                                <div className="space-y-2">
                                  <label className="text-sm font-medium">Email</label>
                                  <div className="text-sm text-muted-foreground">
                                    From: {email.from} <br />
                                    Subject: {email.subject}
                                  </div>
                                </div>
                                <div className="space-y-2">
                                  <label className="text-sm font-medium">Relationship</label>
                                  <Select value={selectedRelationshipId} onValueChange={setSelectedRelationshipId}>
                                    <SelectTrigger>
                                      <SelectValue placeholder="Select a relationship" />
                                    </SelectTrigger>
                                    <SelectContent>
                                      {relationships.map((rel) => (
                                        <SelectItem key={rel.id} value={rel.id}>
                                          {rel.name} ({rel.email}) - {rel.relationship_type || "customer"}
                                        </SelectItem>
                                      ))}
                                    </SelectContent>
                                  </Select>
                                </div>
                              </div>
                              <DialogFooter>
                                <Button
                                  variant="outline"
                                  onClick={() => {
                                    setSelectedEmailForAttachment(null)
                                    setSelectedRelationshipId("")
                                  }}
                                >
                                  Cancel
                                </Button>
                                <Button onClick={handleAttachEmailToRelationship} disabled={!selectedRelationshipId || isAttachingEmail}>
                                  {isAttachingEmail ? "Attaching..." : "Attach"}
                                </Button>
                              </DialogFooter>
                            </DialogContent>
                          </Dialog>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  </TableRow>
                )
              })
            )}
          </TableBody>
        </Table>
        
        {!search && OAuth && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t p-4">
            <Button
              variant="outline"
              onClick={loadPreviousPage}
              disabled={isLoading || (!currentPageToken && !inboxError)}
              className="flex items-center gap-2"
            >
              Reset to First Page
            </Button>
            <span className="text-sm text-muted-foreground">
              {allEmails.length} email{allEmails.length !== 1 ? 's' : ''} loaded
              {nextPageToken && ' • More available'}
            </span>
            <Button
              variant="outline"
              onClick={loadNextPage}
              disabled={isLoading || !nextPageToken}
              className="flex items-center gap-2"
            >
              Load More
            </Button>
          </div>
        )}
      </motion.div>
    </motion.div>
  )
}
