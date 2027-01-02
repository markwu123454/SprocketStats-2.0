import { useEffect, useRef, type Ref } from "react"
import { useSearchParams } from "react-router-dom"
import NotesThread, { type ThreadKind } from "@/components/tasks/TaskNotes"
import { useOnboardedUser } from "@/contexts/authContext"
import { addPartNote, deletePartNote, fetchPartNotes, type Part } from "@/lib/partsApi"
import { can } from "@/lib/permissions"
import { useQuestionDraft } from "@/lib/questionDrafts"
import type { PartBoard } from "@/lib/usePartBoard"

const QUESTIONS: ThreadKind = {
    list: id => fetchPartNotes(id), add: (id, body) => addPartNote(id, body), remove: (id, noteId) => deletePartNote(id, noteId),
    heading: "Questions", noun: "message", field: "Ask or answer", post: "Post",
}

/** The questions and answers on a part, between its makers and its designer. */
export default function PartQuestions({ part, board, inputRef }: { part: Part; board: PartBoard; inputRef: Ref<HTMLTextAreaElement> }) {
    const user = useOnboardedUser()
    const [draft, setDraft] = useQuestionDraft(`${user.id} ${part.id}`)
    // The part as it is now, for a post that lands after a later render.
    const latest = useRef(part)
    useEffect(() => { latest.current = part })

    // Opened from a question's push. Again shortly after, once what loads above it is in.
    const thread = useRef<HTMLDivElement>(null)
    const linked = useSearchParams()[0].has("questions")
    useEffect(() => {
        if (!linked) return
        const show = () => thread.current?.scrollIntoView?.({ block: "start" })
        const timers = [setTimeout(show, 0), setTimeout(show, 600)]
        return () => timers.forEach(clearTimeout)
    }, [linked, part.id])

    const canWrite = !part.archived_at && can(user.permissions, "tasks.participate") && can(user.permissions, "parts.view")
    if (board.offline || (!canWrite && !part.note_count)) return null
    return (
        <div ref={thread} className="border-t theme-border pt-4">
            <NotesThread
                ownerId={part.id}
                kind={QUESTIONS}
                version={`${part.note_count} ${part.last_note_id}`}
                inputRef={inputRef}
                currentUserId={user.id}
                currentUserGivenName={user.display_name}
                currentUserPicture={user.picture}
                canAssign={can(user.permissions, "parts.release")}
                readOnly={!canWrite}
                unreadCount={0}
                draft={draft}
                onDraftChange={setDraft}
                onNoteCountChange={(_, delta) => {
                    const now = latest.current
                    board.applyPart({ ...now, note_count: (now.note_count ?? 0) + delta })
                }}
            />
        </div>
    )
}
