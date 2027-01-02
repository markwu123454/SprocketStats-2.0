import { useEffect, useRef, useState } from "react"
import { Plus, Unlink } from "lucide-react"
import Button from "@/components/ui/Button"
import Skeleton from "@/components/ui/Skeleton"
import OpenDrawing from "@/components/parts/OpenDrawing"
import { StageBadge } from "@/components/parts/PartCard"
import { PartSheet } from "@/components/parts/PartDetail"
import PartPicker from "@/components/parts/PartPicker"
import type { OnboardedUser } from "@/contexts/authContext"
import { fetchTaskParts, isPartDone, linkTaskParts, madeCount, partLine, unlinkTaskPart, type Part } from "@/lib/partsApi"
import { can } from "@/lib/permissions"
import type { Task } from "@/lib/tasksApi"
import { failMessage } from "@/lib/taskFormat"
import { usePartBoard } from "@/lib/usePartBoard"
import { useRemovalFocus } from "@/lib/useRemovalFocus"
import type { TaskBoard } from "@/lib/useTaskBoard"
import { compactButtonClass, focusRing, typeH2, waitingClass } from "@/lib/uiClasses"

/** The Parts section of a task's details. Only for people who may view parts. */
export default function TaskParts({ task, board, user }: { task: Task; board: TaskBoard; user: OnboardedUser }) {
    const partBoard = usePartBoard()
    const [rows, setRows] = useState<Part[] | null>(null)
    const [failed, setFailed] = useState(false)
    const [attempt, setAttempt] = useState(0)
    const [openId, setOpenId] = useState<string | null>(null)
    const [picking, setPicking] = useState(false)
    const [busy, setBusy] = useState(false)
    // Moves when a picker opens or closes, so a save knows whether its own is still there.
    const opening = useRef(0)
    useEffect(() => () => { opening.current += 1 }, [])
    const unlinking = useRef(false)
    const { section, addButton, removing } = useRemovalFocus(rows)
    // Counts this device's own links and unlinks: an answer asked for before one is out of date.
    const version = useRef(0)

    // The newer of the two copies: the part board has what was just changed here.
    const newest = (row: Part) => {
        const held = partBoard.find(row.id)
        return held && held.updated_at >= row.updated_at ? held : row
    }
    const shown = rows?.map(newest).filter(p => !p.archived_at) ?? null
    const openRow = openId ? rows?.find(p => p.id === openId) : undefined
    // Archiving takes it off the list, but its details stay open so it can be restored.
    const openPart = openRow ? newest(openRow) : (openId && partBoard.find(openId)) || null
    const openArchived = openPart ? !!openPart.archived_at : null

    const offline = board.offline
    const count = task.part_count
    useEffect(() => {
        if (offline) return
        setFailed(false)
        if (!count && openArchived === null && attempt === 0) { setRows([]); return }
        let current = true
        const asked = version.current
        fetchTaskParts(task.id).then(
            list => { if (current && asked === version.current) setRows(list) },
            () => { if (current) setFailed(true) },
        )
        return () => { current = false }
    // Again when the task's counts move (someone else's change) or the open part is archived or restored.
    }, [task.id, count, task.parts_made_count, openArchived, attempt, offline])

    // The list as it is now, for a save that lands after a later render.
    const listed = useRef(shown)
    useEffect(() => { listed.current = shown })
    // Told straight to the page's board: these details may be closed before a save lands.
    const recount = (list: Part[]) => {
        board.applyPartCounts(task.id, list)
        // The same part may be on other tasks.
        void board.refreshTasksSilently()
    }

    // The task's own counts follow the list, so its card and the review warning are right at once.
    const total = shown?.length
    const made = shown?.filter(isPartDone).length
    useEffect(() => {
        if (!shown || (total === (task.part_count ?? 0) && made === (task.parts_made_count ?? 0))) return
        recount(shown)
    // Only when the list changes: a task refreshed ahead of the list mustn't be counted back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [total, made])

    // Any task, whoever made it or is on it.
    const canLink = !offline && can(user.permissions, "tasks.participate") && can(user.permissions, "parts.view")
    const summary = offline
        ? (count > 0 ? `${task.parts_made_count} of ${count} made` : null)
        : (total ? `${made} of ${total} made` : null)
    const pending = !offline && count > 0 && !total && (rows === null || rows.length === 0)
    if (!canLink && !summary && !pending && !openPart) return null

    async function link(parts: Part[]) {
        const picker = opening.current
        const list = await linkTaskParts(task.id, parts.map(p => p.id)).catch((err: unknown) => {
            // The picker says so itself, unless it was closed while this was on the way.
            if (opening.current !== picker) board.setActionError(failMessage(err, "Couldn't link the parts."))
            throw err
        })
        version.current++
        list.forEach(partBoard.applyPart)
        setRows(list)
        recount(list)
    }

    async function unlink(part: Part, index: number, button: HTMLElement) {
        if (unlinking.current) return
        unlinking.current = true
        setBusy(true)
        board.setActionError(null)
        try {
            await unlinkTaskPart(task.id, part.id)
            version.current++
            removing(index, button)
            setRows(prev => prev?.filter(p => p.id !== part.id) ?? prev)
            recount(listed.current?.filter(p => p.id !== part.id) ?? [])
            // Counted here too, so it's right even if asking again fails.
            const now = newest(part)
            partBoard.applyPart({ ...now, task_count: Math.max(0, now.task_count - 1) })
            void partBoard.refreshSilently()
        } catch (err) {
            board.setActionError(failMessage(err, "Couldn't unlink the part."))
        }
        unlinking.current = false
        setBusy(false)
    }

    return (
        <div ref={section} className="border-t theme-border pt-4 flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-3">
                <span className={`${typeH2} theme-subtext-color`}>Parts</span>
                {summary && <span className="text-xs theme-subtext-color whitespace-nowrap">{summary}</span>}
            </div>
            {shown && shown.length > 0 && !offline ? (
                <ul className="divide-y divide-[var(--theme-border)]">
                    {shown.map((p, i) => {
                        const line = partLine(p)
                        const progress = madeCount(p)
                        return (
                            <li key={p.id} className="flex items-center gap-1">
                                <button type="button" onClick={() => setOpenId(p.id)}
                                    className={`flex-1 min-w-0 min-h-12 py-2 -ml-2 px-2 ${canLink ? "" : "-mr-2"} flex flex-col items-start gap-1 rounded-lg text-left cursor-pointer hover:bg-(--ag-grid-hover-bg) ${focusRing}`}>
                                    <span className="max-w-full text-sm font-semibold leading-snug break-words theme-h1-color">{p.name}</span>
                                    {line && <span className="max-w-full text-xs theme-subtext-color break-words">{line}</span>}
                                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                        <StageBadge stage={p.stage} />
                                        {progress && <span className="text-xs theme-subtext-color whitespace-nowrap">{progress}</span>}
                                    </span>
                                </button>
                                <OpenDrawing part={p} />
                                {canLink && (
                                    <Button variant="icon" data-remove aria-label={`Unlink ${p.name}`} className={`shrink-0 ${waitingClass}`} aria-disabled={busy}
                                        onClick={e => void unlink(p, i, e.currentTarget)}>
                                        <Unlink size={16} aria-hidden="true" />
                                    </Button>
                                )}
                            </li>
                        )
                    })}
                </ul>
            ) : pending && (failed ? (
                <div className="flex items-center gap-2 text-sm theme-subtext-color">
                    Couldn't load the parts.
                    <Button variant="text" onClick={() => setAttempt(n => n + 1)}>Try again</Button>
                </div>
            ) : (
                <div role="status" aria-label="Loading parts"><Skeleton className="h-12 w-full" /></div>
            ))}
            {/* Not until the list is in: the picker leaves out what's already on the task. */}
            {canLink && !pending && (
                <button ref={addButton} type="button" onClick={() => { opening.current += 1; setPicking(true) }}
                    className={`${compactButtonClass} self-start mt-1 border theme-outline theme-text-contrast hover:bg-(--ag-grid-selected-bg)`}>
                    <Plus size={14} aria-hidden="true" />Link part
                </button>
            )}
            {picking && <PartPicker board={partBoard} exclude={shown?.map(p => p.id)} onConfirm={link} onClose={() => { opening.current += 1; setPicking(false) }} />}
            {openPart && <PartSheet part={openPart} board={partBoard} hideTasks onClose={() => setOpenId(null)} />}
        </div>
    )
}
