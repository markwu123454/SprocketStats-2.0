import { useEffect, useRef, type Ref } from "react"
import { useSearchParams } from "react-router-dom"
import NotesThread, { type Note, type ThreadKind } from "@/components/tasks/TaskNotes"
import { useOnboardedUser } from "@/contexts/authContext"
import { addPartNote, deletePartNote, fetchPartNotes, resolvePartNote, type Part } from "@/lib/partsApi"
import { can } from "@/lib/permissions"
import { useQuestionDraft } from "@/lib/questionDrafts"
import { scrollWithin } from "@/lib/scrollWithin"
import type { PartBoard } from "@/lib/usePartBoard"

const QUESTIONS: ThreadKind = {
    list: id => fetchPartNotes(id), add: (id, body) => addPartNote(id, body), remove: (id, noteId) => deletePartNote(id, noteId),
    heading: "Questions", noun: "message", field: "Ask or answer", post: "Post",
    problems: { add: (id, body) => addPartNote(id, body, true), resolve: resolvePartNote },
}

/** The questions and answers on a part, between its makers and its designer. */
export default function PartQuestions({ part, board, inputRef, onNotes }: {
    part: Part
    board: PartBoard
    inputRef: Ref<HTMLTextAreaElement>
    onNotes?: (notes: Note[]) => void
}) {
    const user = useOnboardedUser()
    const [draft, setDraft] = useQuestionDraft(`${user.id} ${part.id}`)
    // The part as it is now, for a post that lands after a later render.
    const latest = useRef(part)
    useEffect(() => { latest.current = part })
    // Kept at once: a post can move two counts before the next render.
    const count = (key: "note_count" | "problem_count", delta: number) => {
        latest.current = { ...latest.current, [key]: Math.max(0, (latest.current[key] ?? 0) + delta) }
        board.applyPart(latest.current)
    }

    // Opened from a question's push. Again shortly after, once what loads above it is in.
    const thread = useRef<HTMLDivElement>(null)
    const linked = useSearchParams()[0].has("questions")
    useEffect(() => {
        if (!linked) return
        const show = () => scrollWithin(thread.current, "start")
        const timers = [setTimeout(show, 0), setTimeout(show, 600)]
        return () => timers.forEach(clearTimeout)
    }, [linked, part.id])

    const canWrite = !part.archived_at && can(user.permissions, "tasks.participate") && can(user.permissions, "parts.view")
    if (board.offline || (!canWrite && !part.note_count)) return null
    return (
        <div ref={thread} data-questions tabIndex={-1} className="border-t theme-border pt-4">
            <NotesThread
                ownerId={part.id}
                kind={QUESTIONS}
                version={`${part.note_count} ${part.last_note_id} ${part.problem_count ?? 0}`}
                inputRef={inputRef}
                currentUserId={user.id}
                currentUserGivenName={user.display_name}
                currentUserPicture={user.picture}
                canAssign={can(user.permissions, "parts.release")}
                readOnly={!canWrite}
                unreadCount={0}
                draft={draft}
                onDraftChange={setDraft}
                onNoteCountChange={(_, delta) => count("note_count", delta)}
                onProblemCountChange={delta => count("problem_count", delta)}
                onNotes={onNotes}
            />
        </div>
    )
}
