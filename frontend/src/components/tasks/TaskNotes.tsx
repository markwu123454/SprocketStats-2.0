import { useEffect, useState, type KeyboardEvent } from "react"
import { X } from "lucide-react"
import Avatar from "@/components/Avatar"
import Button from "@/components/ui/Button"
import EmptyState from "@/components/ui/EmptyState"
import Notice from "@/components/ui/Notice"
import Skeleton from "@/components/ui/Skeleton"
import TaskAvatar from "@/components/tasks/TaskAvatar"
import { confirmDialog } from "@/lib/confirmDialog"
import { addNote, deleteNote, fetchNotes, type TaskNote } from "@/lib/tasksApi"
import { failMessage, formatRelativeTime, initialOf } from "@/lib/taskFormat"
import { inputClass, typeH2 } from "@/lib/uiClasses"

// The shortcut is only shown to people with a keyboard, by the name their keyboard gives it.
const POST_SHORTCUT = typeof navigator !== "undefined" && /Mac/.test(navigator.platform) ? "⌘↵" : "Ctrl+Enter"
const detailLabelClass = `${typeH2} theme-subtext-color`

export interface NotesThreadProps {
    taskId: string
    currentUserId: string
    currentUserGivenName: string
    currentUserPicture?: string
    canAssign: boolean
    /** Notes can be read but not posted or deleted. */
    readOnly: boolean
    unreadCount: number
    draft: string
    onDraftChange: (value: string) => void
    onNoteCountChange: (taskId: string, delta: number) => void
}

/** A task's notes -- fetched when the details open (only one task is open at a time). */
export default function NotesThread({ taskId, currentUserId, currentUserGivenName, currentUserPicture, canAssign, readOnly, unreadCount, draft, onDraftChange, onNoteCountChange }: NotesThreadProps) {
    const [notes, setNotes] = useState<TaskNote[] | null>(null)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [attempt, setAttempt] = useState(0)
    const [error, setError] = useState<string | null>(null)
    const [posting, setPosting] = useState(false)

    useEffect(() => {
        let cancelled = false
        setNotes(null)
        setLoadError(null)
        fetchNotes(taskId)
            .then(data => { if (!cancelled) setNotes(data) })
            .catch(err => { if (!cancelled) setLoadError(failMessage(err, "Couldn't load the notes.")) })
        return () => { cancelled = true }
    }, [taskId, attempt])

    async function handlePost() {
        const body = draft.trim()
        if (!body || posting) return
        setPosting(true)
        setError(null)
        try {
            const note = await addNote(taskId, body)
            setNotes(prev => [...(prev ?? []), note])
            onDraftChange("")
            onNoteCountChange(taskId, 1)
        } catch (err) {
            setError(failMessage(err, "Couldn't post the note."))
        } finally {
            setPosting(false)
        }
    }

    async function handleDelete(note: TaskNote) {
        if (!await confirmDialog({ title: "Delete this note?", body: "This can't be undone.", confirmLabel: "Delete", danger: true })) return
        setError(null)
        try {
            await deleteNote(taskId, note.id)
            setNotes(prev => (prev ?? []).filter(n => n.id !== note.id))
            onNoteCountChange(taskId, -1)
        } catch (err) {
            setError(failMessage(err, "Couldn't delete the note."))
        }
    }

    function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); void handlePost() }
    }

    const canPost = draft.trim().length > 0 && !posting
    const count = notes?.length ?? 0
    // Notes come back oldest-first, so the *last* `unreadCount` of them are
    // the unread ones (SPEC "Unread notes").
    const firstUnreadIndex = count - unreadCount

    return (
        <div className="min-w-0 flex flex-col gap-3">
            <div className="flex items-center gap-2">
                <span className={detailLabelClass}>Notes</span>
                {count > 0 && <span className="text-xs theme-subtext-color">{unreadCount > 0 ? `${count} · ${unreadCount} new` : count}</span>}
            </div>

            {loadError ? (
                <Notice>{loadError} <Button variant="text" onClick={() => setAttempt(n => n + 1)}>Try again</Button></Notice>
            ) : notes === null ? (
                <div role="status" aria-label="Loading notes" className="flex flex-col gap-2">
                    <Skeleton className="h-10 w-full" />
                    <Skeleton className="h-10 w-full" />
                </div>
            ) : notes.length === 0 ? (
                <EmptyState>No notes yet.</EmptyState>
            ) : (
                <div className="flex flex-col">
                    {notes.map((note, i) => {
                        const isUnread = i >= firstUnreadIndex
                        const mine = note.author_id === currentUserId
                        const canDelete = !readOnly && (mine || canAssign)
                        return (
                            <div key={note.id} className={`flex gap-2 py-2 ${i === 0 ? "" : "border-t theme-border"}`}>
                                <TaskAvatar name={note.author_name} picture={note.author_picture} />
                                <div className="min-w-0 flex-1 flex flex-col gap-1">
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                        <span className="text-xs font-semibold theme-h1-color">{note.author_name ?? "Someone"}</span>
                                        <span className="text-xs theme-subtext-color">{formatRelativeTime(note.created_at)}</span>
                                        {isUnread && <span className="sr-only">New</span>}
                                        {isUnread && <span aria-hidden="true" className="size-1.5 rounded-full" style={{ background: "var(--theme-text-contrast)" }} />}
                                    </div>
                                    <span className="text-sm leading-normal theme-text wrap-anywhere">{note.body}</span>
                                </div>
                                {canDelete && (
                                    <Button variant="icon" aria-label="Delete note" className="shrink-0 -my-2 -mr-3 hover:text-(--theme-danger)" onClick={() => void handleDelete(note)}>
                                        <X size={16} aria-hidden="true" />
                                    </Button>
                                )}
                            </div>
                        )
                    })}
                </div>
            )}

            {/* Beside the composer, where the button just pressed is, not at the top of a long thread. */}
            {error && <Notice onDismiss={() => setError(null)}>{error}</Notice>}

            {!readOnly && (
                <div className="flex items-start gap-2">
                    <Avatar
                        name={currentUserGivenName}
                        picture={currentUserPicture}
                        size={24}
                        monogram={initialOf(currentUserGivenName)}
                        monogramStyle={{ background: "var(--theme-text-contrast)", color: "var(--theme-bg)", fontSize: 12, fontWeight: 700 }}
                    />
                    <div className="flex-1 min-w-0 flex flex-col gap-2">
                        <textarea
                            value={draft}
                            onChange={e => onDraftChange(e.target.value)}
                            onKeyDown={onKeyDown}
                            placeholder="Add a note"
                            rows={2}
                            maxLength={2000}
                            aria-label="Add a note"
                            className={`${inputClass} w-full resize-y`}
                        />
                        <div className="flex items-center justify-end gap-3">
                            {canPost && <span className="hidden pointer-fine:inline text-xs theme-subtext-color">{POST_SHORTCUT} to post</span>}
                            <Button variant="outlined" onClick={() => void handlePost()} disabled={!canPost}>
                                {posting ? "Posting…" : "Post note"}
                            </Button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
