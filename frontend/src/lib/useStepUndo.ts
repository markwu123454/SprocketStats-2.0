import { useEffect, useRef, useState } from "react"
import { nextStep } from "@/lib/partRules"
import { handOffPart, type Part, type ProgressChange } from "@/lib/partsApi"
import { failMessage } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"

export const UNDO_MS = 6000

interface State {
    /** `after` is null while a save is on its way. */
    held: Record<string, { before: Part; after: Part | null }>
    /** Where each stepped row stays until no row shows Undo, so none slides under a finger. */
    places: Record<string, Part>
}

/**
 * A row's next step and the Undo that takes its place for a moment. Lives with
 * the list, not the row: while Undo shows, the list keeps its rows where they were.
 */
export function useStepUndo(board: PartBoard, onSaved?: (part: Part) => void) {
    const [{ held, places }, setState] = useState<State>({ held: {}, places: {} })
    const busy = useRef(new Set<string>())
    const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
    useEffect(() => {
        const pending = timers.current
        return () => pending.forEach(clearTimeout)
    }, [])

    const release = (id: string) => setState(prev => {
        const next = { ...prev.held }
        delete next[id]
        return { held: next, places: Object.keys(next).length ? prev.places : {} }
    })
    const start = (id: string, before: Part) => {
        busy.current.add(id)
        clearTimeout(timers.current.get(id))
        setState(prev => ({ held: { ...prev.held, [id]: { before, after: null } }, places: { ...prev.places, [id]: prev.places[id] ?? before } }))
    }
    /** Offers Undo, back to `before`, for a while. */
    const offer = (before: Part, after: Part) => {
        setState(prev => ({ ...prev, held: { ...prev.held, [before.id]: { before, after } } }))
        timers.current.set(before.id, setTimeout(() => release(before.id), UNDO_MS))
    }
    const send = async (part: Part, change: ProgressChange) => {
        const next = await board.progress(part, change)
        if (next) onSaved?.(next)
        return next
    }

    /** The held entry, unless the part has since been changed some other way. */
    function live(part: Part) {
        const h = held[part.id]
        return h && (!h.after || (h.after.stage === part.stage && h.after.qty_made === part.qty_made)) ? h : null
    }

    async function press(part: Part) {
        const step = nextStep(part, board.canEdit, board.canMake)
        if (!step || busy.current.has(part.id)) return
        start(part.id, part)
        const after = await send(part, { stage: step.stage })
        busy.current.delete(part.id)
        if (after) offer(part, after)
        else release(part.id)
    }

    async function undo(part: Part) {
        const before = live(part)?.before
        if (!before || busy.current.has(part.id)) return
        start(part.id, before)
        let now = part
        let failed = false
        // The count too: marking made raises it. Only what differs is sent, as each needs its own permission.
        const change: ProgressChange = {
            ...(now.stage === before.stage ? {} : { stage: before.stage }),
            ...(now.qty_made === before.qty_made ? {} : { qty_made: before.qty_made }),
        }
        const back = await send(now, change)
        if (back) now = back
        else failed = true
        // Going back into "made" raises the count again.
        if (!failed && now.qty_made !== before.qty_made) {
            const counted = await send(now, { qty_made: before.qty_made })
            if (!counted) failed = true
        }
        // Starting a part nobody had also put this person's name on it.
        if (!failed && !before.maker_id && now.maker_id && now.maker_id === part.maker_id) {
            try {
                now = await handOffPart(now.id, "maker", null, now.maker_id)
                board.applyPart(now)
                onSaved?.(now)
            } catch (err) {
                board.setActionError(failMessage(err, "Couldn't take your name off the part."))
            }
        }
        busy.current.delete(part.id)
        // Still there for another go. If someone else moved the part, the refresh takes it away.
        if (failed) offer(before, now)
        else release(part.id)
    }

    return {
        /** What the row's spot holds for this part, or null for nothing. */
        spot(part: Part): { label: string; waiting: boolean; onPress: () => void } | null {
            if (board.offline || part.archived_at) return null
            const h = live(part)
            if (h) return { label: "Undo", waiting: !h.after, onPress: () => void undo(part) }
            const step = nextStep(part, board.canEdit, board.canMake)
            return step && { label: step.label, waiting: false, onPress: () => void press(part) }
        },
        /** The part as the list should sort and filter it. */
        placed: (part: Part) => places[part.id] ?? part,
        /** This part's own step or Undo is on its way. */
        saving: (id: string) => busy.current.has(id),
        /** Whether rows need room for a step at all: false for people who may never take one. */
        any: board.canEdit || board.canMake,
    }
}

export type StepUndo = ReturnType<typeof useStepUndo>
