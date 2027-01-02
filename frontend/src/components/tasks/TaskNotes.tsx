import { useEffect, useRef, useState, type KeyboardEvent, type Ref } from "react"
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

type Note = Omit<TaskNote, "task_id">

const RETRY_MS = 30000

/** Where a thread's notes live, and what it calls them. */
export interface ThreadKind {
    list: (ownerId: string) => Promise<Note[]>
    add: (ownerId: string, body: string) => Promise<Note>
    remove: (ownerId: string, noteId: string) => Promise<void>
    heading: string
    /** In error messages: "Couldn't load the notes." */
    noun: string
    field: string
    post: string
    /** Said over an empty thread; without it there's only the field. */
    empty?: string
}

const TASK_NOTES: ThreadKind = {
    list: id => fetchNotes(id), add: (id, body) => addNote(id, body), remove: (id, noteId) => deleteNote(id, noteId),
    heading: "Notes", noun: "note", field: "Add a note", post: "Post note", empty: "No notes yet.",
}

export interface NotesThreadProps {
    /** The task or part they're written on. */
    ownerId: string
    /** Task notes unless said; must not change. */
    kind?: ThreadKind
    /** Asks for the notes again, quietly, whenever this changes. */
    version?: string
    inputRef?: Ref<HTMLTextAreaElement>
    currentUserId: string
    currentUserGivenName: string
    currentUserPicture?: string
    canAssign: boolean
    /** Notes can be read but not posted or deleted. */
    readOnly: boolean
    unreadCount: number
    draft: string
    onDraftChange: (value: string) => void
    onNoteCountChange: (ownerId: string, delta: number) => void
}

/** A task's notes, or a part's questions -- fetched when the details open. */
export default function NotesThread({ ownerId, kind = TASK_NOTES, version, inputRef, currentUserId, currentUserGivenName, currentUserPicture, canAssign, readOnly, unreadCount, draft, onDraftChange, onNoteCountChange }: NotesThreadProps) {
    const [notes, setNotes] = useState<Note[] | null>(null)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [attempt, setAttempt] = useState(0)
    const [error, setError] = useState<string | null>(null)
    const [posting, setPosting] = useState(false)

    useEffect(() => {
        let cancelled = false
        setNotes(null)
        setLoadError(null)
        kind.list(ownerId)
            .then(data => { if (!cancelled) setNotes(data) })
            .catch(err => { if (!cancelled) setLoadError(failMessage(err, `Couldn't load the ${kind.noun}s.`)) })
        return () => { cancelled = true }
    }, [ownerId, attempt, kind])

    // Someone else wrote or deleted one. No skeleton, and a failure keeps what's shown.
    const seen = useRef(version)
    // Counts posts and deletes made here: an answer asked for before one is out of date.
    const writes = useRef(0)
    const [retry, setRetry] = useState(0)
    useEffect(() => {
        if (version === seen.current) return
        let cancelled = false
        let again: ReturnType<typeof setTimeout> | undefined
        const asked = writes.current
        kind.list(ownerId).then(data => {
            if (cancelled || asked !== writes.current) return
            // Only once it's in, so a fetch that failed is still owed.
            seen.current = version
            setNotes(data)
            setLoadError(null)
        }, () => { if (!cancelled) again = setTimeout(() => setRetry(n => n + 1), RETRY_MS) })
        return () => { cancelled = true; clearTimeout(again) }
    }, [version, ownerId, kind, retry])

    async function handlePost() {
        const body = draft.trim()
        if (!body || posting) return
        setPosting(true)
        setError(null)
        try {
            const note = await kind.add(ownerId, body)
            writes.current++
            setNotes(prev => [...(prev ?? []), note])
            onDraftChange("")
            onNoteCountChange(ownerId, 1)
        } catch (err) {
            setError(failMessage(err, `Couldn't post the ${kind.noun}.`))
        } finally {
            setPosting(false)
        }
    }

    async function handleDelete(note: Note) {
        if (!await confirmDialog({ title: `Delete this ${kind.noun}?`, body: "This can't be undone.", confirmLabel: "Delete", danger: true })) return
        setError(null)
        try {
            await kind.remove(ownerId, note.id)
            writes.current++
            setNotes(prev => (prev ?? []).filter(n => n.id !== note.id))
            onNoteCountChange(ownerId, -1)
        } catch (err) {
            setError(failMessage(err, `Couldn't delete the ${kind.noun}.`))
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
                <span className={detailLabelClass}>{kind.heading}</span>
                {count > 0 && <span className="text-xs theme-subtext-color">{unreadCount > 0 ? `${count} · ${unreadCount} new` : count}</span>}
            </div>

            {loadError ? (
                <Notice>{loadError} <Button variant="text" onClick={() => setAttempt(n => n + 1)}>Try again</Button></Notice>
            ) : notes === null ? (
                <div role="status" aria-label={`Loading ${kind.noun}s`} className="flex flex-col gap-2">
                    <Skeleton className="h-10 w-full" />
                    <Skeleton className="h-10 w-full" />
                </div>
            ) : notes.length === 0 ? (
                kind.empty && <EmptyState>{kind.empty}</EmptyState>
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
                                    <Button variant="icon" aria-label={`Delete ${kind.noun}`} className="shrink-0 -my-2 -mr-3 hover:text-(--theme-danger)" onClick={() => void handleDelete(note)}>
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
                            ref={inputRef}
                            value={draft}
                            onChange={e => onDraftChange(e.target.value)}
                            onKeyDown={onKeyDown}
                            placeholder={kind.field}
                            rows={2}
                            maxLength={2000}
                            aria-label={kind.field}
                            className={`${inputClass} w-full resize-y`}
                        />
                        <div className="flex items-center justify-end gap-3">
                            {canPost && <span className="hidden pointer-fine:inline text-xs theme-subtext-color">{POST_SHORTCUT} to post</span>}
                            <Button variant="outlined" onClick={() => void handlePost()} disabled={!canPost}>
                                {posting ? "Posting…" : kind.post}
                            </Button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
