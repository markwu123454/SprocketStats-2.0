import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Plus, Unlink, Upload } from "lucide-react"
import Button from "@/components/ui/Button"
import Skeleton from "@/components/ui/Skeleton"
import FileButton from "@/components/parts/FileButton"
import OpenDrawing from "@/components/parts/OpenDrawing"
import { MakerAndCount, ProblemFlag, StageBadge } from "@/components/parts/PartCard"
import { PartSheet } from "@/components/parts/PartDetail"
import PartSearch from "@/components/parts/PartSearch"
import StepButton from "@/components/parts/StepButton"
import UploadRow from "@/components/parts/UploadRow"
import type { OnboardedUser } from "@/contexts/authContext"
import { createPart, fetchTaskParts, isPartDone, linkTaskParts, partLine, progressPart, unlinkTaskPart, type Part } from "@/lib/partsApi"
import { subsystemFrom } from "@/lib/partSubsystem"
import { can } from "@/lib/permissions"
import { confirmReview } from "@/lib/reviewGuard"
import { updateTask, type Task } from "@/lib/tasksApi"
import { Explained, failMessage } from "@/lib/taskFormat"
import { useFileDrop } from "@/lib/useFileDrop"
import { useKeepFocus } from "@/lib/useKeepFocus"
import { usePartBoard } from "@/lib/usePartBoard"
import { useRemovalFocus } from "@/lib/useRemovalFocus"
import { useSettled } from "@/lib/useSettled"
import { UNDO_MS, useStepUndo } from "@/lib/useStepUndo"
import { useTaskDrawings } from "@/lib/useTaskDrawings"
import type { TaskBoard } from "@/lib/useTaskBoard"
import { compactButtonClass, focusRing, typeH2, waitingClass } from "@/lib/uiClasses"

/** The Parts section of a task's details. Only for people who may view parts. */
export default function TaskParts({ task, board, user, startLinking = false }: {
    task: Task
    board: TaskBoard
    user: OnboardedUser
    /** Open with the Link part field ready to type in. */
    startLinking?: boolean
}) {
    const partBoard = usePartBoard()
    const [rows, setRows] = useState<Part[] | null>(null)
    const [failed, setFailed] = useState(false)
    const [attempt, setAttempt] = useState(0)
    const [openId, setOpenId] = useState<string | null>(null)
    const [adding, setAdding] = useState(startLinking)
    // Parts made here, which the part board may not list yet.
    const [madeHere, setMadeHere] = useState<Part[]>([])
    const [marking, setMarking] = useState(false)
    const markingNow = useRef(false)
    // What the last "Mark all ready" moved, while it can still be taken back.
    const [marked, setMarked] = useState<string[]>([])
    useEffect(() => {
        if (!marked.length || marking) return
        const timer = setTimeout(() => setMarked([]), UNDO_MS)
        return () => clearTimeout(timer)
    }, [marked, marking])
    // So a double tap on one label doesn't press the other.
    const settled = useSettled(`${marked.length > 0}|${marking}`)
    const [busy, setBusy] = useState(false)
    // One link at a time: two answers out of order could drop a part.
    const queue = useRef<Promise<unknown>>(Promise.resolve())
    const unlinking = useRef(false)
    const { section, addButton, removing } = useRemovalFocus(rows)
    const keepFocus = useKeepFocus(section, () => addButton.current)
    // The part board as it is now, for an answer that lands after a later render.
    const boardNow = useRef(partBoard)
    useEffect(() => { boardNow.current = partBoard })
    // Counts this device's own links and unlinks: an answer asked for before one is out of date.
    const version = useRef(0)

    // The newer of the two copies: the part board has what was just changed here.
    const newest = (row: Part) => {
        const held = partBoard.find(row.id)
        return held && held.updated_at >= row.updated_at ? held : row
    }
    const shown = rows?.map(newest).filter(p => !p.archived_at) ?? null
    const openRow = openId ? rows?.find(p => p.id === openId) : undefined
    // Once the part board lists one made here, its list decides from then on.
    useEffect(() => {
        setMadeHere(prev => {
            const rest = prev.filter(p => !partBoard.parts.some(x => x.id === p.id))
            return rest.length === prev.length ? prev : rest
        })
    }, [partBoard.parts, madeHere])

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
    // A step on a row: these details may be closed before it lands, so the effect below can't be relied on.
    const steps = useStepUndo(partBoard, after => {
        listed.current = listed.current?.map(p => p.id === after.id ? after : p) ?? null
        if (listed.current) recount(listed.current)
    })

    // The task's own counts follow the list, so its card and the review warning are right at once.
    const total = shown?.length
    const made = shown?.filter(isPartDone).length
    useEffect(() => {
        if (!shown || (total === (task.part_count ?? 0) && made === (task.parts_made_count ?? 0))) return
        recount(shown)
    // Only when the list changes: a task refreshed ahead of the list mustn't be counted back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [total, made])

    // A step on a row that failed says so where the task's other errors do.
    const partError = partBoard.actionError
    useEffect(() => {
        if (!partError || openPart) return
        board.setActionError(partError)
        partBoard.setActionError(null)
    }, [partError, openPart, board, partBoard])

    // Any task, whoever made it or is on it.
    const canLink = !offline && can(user.permissions, "tasks.participate") && can(user.permissions, "parts.view")
    const drawings = useTaskDrawings({
        board: partBoard, taskTitle: task.title, onTask: canLink ? shown : null, link, onError: board.setActionError,
        make: async (name, part_number) => {
            const part = await createPart({ name, part_number, ...subsystemFrom(task.area) })
            boardNow.current.applyPart(part)
            setMadeHere(prev => [...prev, part])
            return part
        },
    })
    // Anywhere on the page while these details are beside it, or on their sheet where they cover it.
    const overPage = useFileDrop(drawings.take)
    const overSheet = useFileDrop(drawings.take, section)
    const dragging = overPage || overSheet
    const summary = offline
        ? (count > 0 ? `${task.parts_made_count} of ${count} made` : null)
        : (total ? `${made} of ${total} made` : null)
    const pending = !offline && count > 0 && !total && (rows === null || rows.length === 0)
    if (!canLink && !summary && !pending && !openPart) return null

    function link(part: Part): Promise<void> {
        const run = queue.current.then(async () => {
            const list = await linkTaskParts(task.id, [part.id])
            version.current++
            // A late answer must not put an older copy over a step taken since.
            list.forEach(p => {
                const held = boardNow.current.find(p.id)
                if (!held || held.updated_at <= p.updated_at) boardNow.current.applyPart(p)
            })
            setRows(list)
            recount(list)
        })
        queue.current = run.catch(() => undefined)
        return run
    }

    async function create(name: string) {
        const part = await createPart({ name, ...subsystemFrom(task.area) }).catch((err: unknown) => {
            throw new Explained(failMessage(err, `Couldn't make "${name}".`))
        })
        partBoard.applyPart(part)
        setMadeHere(prev => [...prev, part])
        // It's in the list now, so choosing it again links this one and makes no other.
        await link(part).catch(() => { throw new Explained(`Made "${name}", but couldn't link it. Choose it again to link it.`) })
    }

    async function markAllReady(parts: Part[]) {
        if (markingNow.current) return
        markingNow.current = true
        setMarking(true)
        board.setActionError(null)
        const missed: string[] = []
        const movedOn: Part[] = []
        const moved: string[] = []
        for (const part of parts) {
            // Its own button is already on the way.
            if (steps.saving(part.id)) continue
            try {
                partBoard.applyPart(await progressPart(part.id, "design", { stage: "ready" }))
                moved.push(part.id)
            } catch (err) {
                if ((err as { status?: number }).status === 409) movedOn.push(part)
                else missed.push(part.name)
            }
        }
        if (movedOn.length) {
            // Someone got there first: only a part still in design has failed.
            const now = await fetchTaskParts(task.id).catch(() => null)
            missed.push(...movedOn.filter(p => (now?.find(x => x.id === p.id)?.stage ?? "design") === "design").map(p => p.name))
        }
        if (missed.length) board.setActionError(`Couldn't mark ${missed.join(", ")} ready.`)
        if (missed.length || movedOn.length) {
            reload()
        }
        setMarked(moved)
        markingNow.current = false
        setMarking(false)
    }

    const reload = () => {
        void partBoard.refreshSilently()
        version.current++
        setAttempt(n => n + 1)
    }

    /** Back to design, only what this moved and what is still ready. */
    async function undoMarked(parts: Part[]) {
        if (markingNow.current) return
        markingNow.current = true
        setMarking(true)
        board.setActionError(null)
        const missed: string[] = []
        let movedOn = false
        for (const part of parts) {
            try {
                partBoard.applyPart(await progressPart(part.id, "ready", { stage: "design" }))
            } catch (err) {
                if ((err as { status?: number }).status === 409) movedOn = true
                else missed.push(part.name)
            }
        }
        if (missed.length) board.setActionError(`Couldn't move ${missed.join(", ")} back to design.`)
        if (missed.length || movedOn) reload()
        setMarked([])
        markingNow.current = false
        setMarking(false)
    }

    const closeSearch = () => {
        setAdding(false)
        // Once the button is back.
        setTimeout(() => addButton.current?.focus(), 0)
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

    const inDesign = partBoard.canEdit ? shown?.filter(p => p.stage === "design") ?? [] : []
    const takeBack = partBoard.canEdit && !marking ? shown?.filter(p => p.stage === "ready" && marked.includes(p.id)) ?? [] : []
    // One button throughout, so it keeps the focus as its label changes.
    const markAll = partBoard.canEdit && (marking || takeBack.length > 0 || inDesign.length > 1)
    const allMade = !offline && !!total && made === total && (task.status === "todo" || task.status === "doing")
        && !board.readOnly && board.canChangeStatus(task)

    return (
        <div ref={section} {...keepFocus} className="border-t theme-border pt-4 flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-3">
                <span className={`${typeH2} theme-subtext-color`}>Parts</span>
                {summary && <span className="text-xs theme-subtext-color whitespace-nowrap">{summary}</span>}
            </div>
            {shown && shown.length > 0 && !offline ? (
                <ul className="divide-y divide-[var(--theme-border)]">
                    {shown.map((p, i) => {
                        const line = partLine(p)
                        return (
                            <li key={p.id} data-part-id={p.id} className="relative flex items-start gap-1">
                                <button type="button" onClick={() => setOpenId(p.id)}
                                    className={`flex-1 min-w-0 min-h-12 py-2 -ml-2 px-2 ${canLink ? "" : "-mr-2"} flex flex-col items-start gap-1 rounded-lg text-left cursor-pointer hover:bg-(--ag-grid-hover-bg) ${focusRing}`}>
                                    {/* Tall enough to keep the step clear of the buttons beside it. */}
                                    <span className={`max-w-full flex flex-col gap-1 ${steps.any ? "min-h-9" : ""}`}>
                                        <span className="text-sm font-semibold leading-snug break-words theme-h1-color">{p.name}</span>
                                        {line && <span className="text-xs theme-subtext-color break-words">{line}</span>}
                                    </span>
                                    {/* The count beside the badge, under it where the step leaves no room. */}
                                    <span className={`flex flex-wrap items-center gap-x-2 ${steps.any ? `content-center gap-y-1 min-h-[3.125rem] ${canLink ? "pr-24" : "pr-32"}` : "gap-y-1"}`}>
                                        <StageBadge stage={p.stage} />
                                        <ProblemFlag part={p} />
                                        <MakerAndCount part={p} />
                                    </span>
                                </button>
                                <OpenDrawing part={p} />
                                {canLink && (
                                    <Button variant="icon" data-remove aria-label={`Unlink ${p.name}`} className={`shrink-0 ${waitingClass}`} aria-disabled={busy}
                                        onClick={e => void unlink(p, i, e.currentTarget)}>
                                        <Unlink size={16} aria-hidden="true" />
                                    </Button>
                                )}
                                {/* Over the row, beside the stage; never inside the row's button. */}
                                <div className="absolute right-0 bottom-2 h-11 flex items-center"><StepButton part={p} steps={steps} /></div>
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
            {drawings.uploads.length > 0 && (
                <ul aria-label="Uploads" className="divide-y divide-[var(--theme-border)]">
                    {drawings.uploads.map(u => <UploadRow key={u.key} item={u} note={partBoard.find(u.partId!)?.name} />)}
                </ul>
            )}
            {drawings.working && <p role="status" className="text-xs theme-subtext-color">Adding drawings</p>}
            {dragging && createPortal(
                <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/50 pointer-events-none">
                    <p className="rounded-2xl border-2 border-dashed theme-outline theme-bg theme-h1-color px-8 py-10 text-lg font-semibold text-center">
                        Drop drawings to add them to this task
                    </p>
                </div>,
                document.body,
            )}
            {allMade && (
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                    <span className="text-sm font-semibold theme-text-contrast">All parts made</span>
                    <Button onClick={async () => { if (await confirmReview({ part_count: total!, parts_made_count: made! })) void board.runAction(() => updateTask(task.id, { status: "review" })) }}>
                        Send to review
                    </Button>
                </div>
            )}
            {/* Not until the list is in: the field leaves out what's already on the task. */}
            {canLink && !pending && (adding ? (
                <PartSearch board={partBoard} chosen={shown ?? []} extra={madeHere} onPick={link}
                    onCreate={partBoard.canEdit ? create : undefined} onDone={closeSearch} onFailed={board.setActionError} />
            ) : null)}
            {!pending && ((canLink && !adding) || markAll) && (
                <div className="flex flex-wrap gap-x-2 gap-y-3 mt-1">
                    {canLink && !adding && (
                        <button ref={addButton} type="button" onClick={() => setAdding(true)}
                            className={`${compactButtonClass} border theme-outline theme-text-contrast hover:bg-(--ag-grid-selected-bg)`}>
                            <Plus size={14} aria-hidden="true" />Link part
                        </button>
                    )}
                    {drawings.take && (
                        <FileButton compact onFiles={drawings.take}><Upload size={14} aria-hidden="true" />Upload drawings</FileButton>
                    )}
                    {markAll && (
                        <button type="button" aria-disabled={marking}
                            onClick={() => { if (settled()) void (takeBack.length ? undoMarked(takeBack) : markAllReady(inDesign)) }}
                            className={`${compactButtonClass} ${waitingClass} border theme-outline theme-text-contrast hover:bg-(--ag-grid-selected-bg)`}>
                            {takeBack.length ? "Undo" : "Mark all ready"}
                        </button>
                    )}
                </div>
            )}
            {openPart && <PartSheet part={openPart} board={partBoard} hideTasks onClose={() => setOpenId(null)} />}
        </div>
    )
}
