import { useCallback, useContext, useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { Plus, Unlink } from "lucide-react"
import Button from "@/components/ui/Button"
import Skeleton from "@/components/ui/Skeleton"
import TaskPicker from "@/components/parts/TaskPicker"
import { useOnboardedUser } from "@/contexts/authContext"
import { BootstrapLatestContext, useBootstrapped, type BootstrapLatest } from "@/contexts/bootstrapContext"
import { fetchPart, isPartDone, linkTaskParts, unlinkTaskPart, type Part, type PartWithTasks } from "@/lib/partsApi"
import { can } from "@/lib/permissions"
import { STATUS_LABEL, TASKS_CHANGED, fetchTasks, type Task } from "@/lib/tasksApi"
import { failMessage, type TasksPageState } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"
import { useRemovalFocus } from "@/lib/useRemovalFocus"
import { compactButtonClass, focusRing, typeH2, waitingClass } from "@/lib/uiClasses"

type LinkedTask = PartWithTasks["tasks"][number]

// Per store: changes made from here, and which of the requests for tasks was last taken in.
const histories = new WeakMap<BootstrapLatest, { changes: number; asked: number; written: number }>()

function historyOf(store: BootstrapLatest) {
    let history = histories.get(store)
    if (!history) histories.set(store, history = { changes: 0, asked: 0, written: 0 })
    return history
}

/**
 * The tasks, shared with the task board through the "tasks" key, without the
 * rest of the board. `patch` writes to the shared store as well, and a change
 * that lands after the details are closed tells a task board already open.
 */
function useTaskList(enabled: boolean) {
    const latest = useContext(BootstrapLatestContext)
    const [tasks, setTasks] = useBootstrapped<Task[] | null>("tasks", null)
    const [failed, setFailed] = useState(false)
    const held = useRef(tasks)
    useEffect(() => { held.current = tasks }, [tasks])
    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])

    const write = useCallback((list: Task[]) => {
        held.current = list
        latest.set("tasks", list)
        setTasks(list)
    }, [latest, setTasks])

    const load = useCallback(async () => {
        setFailed(false)
        const history = historyOf(latest)
        try {
            for (;;) {
                const changes = history.changes
                const request = ++history.asked
                const list = await fetchTasks()
                // A later request has already answered: this one is older than what's held.
                if (!mounted.current || request < history.written) return
                // Asked before a change, it would take the change back.
                if (changes !== history.changes) continue
                history.written = request
                return write(list)
            }
        } catch {
            if (mounted.current) setFailed(true)
        }
    }, [latest, write])

    useEffect(() => { if (enabled) void load() }, [enabled, load])

    const patch = useCallback((taskId: string, change: (task: Task) => Task) => {
        historyOf(latest).changes++
        const base = latest.has("tasks") ? latest.get("tasks") as Task[] | null : held.current
        if (base) write(base.map(t => t.id === taskId ? change(t) : t))
        if (!mounted.current) window.dispatchEvent(new Event(TASKS_CHANGED))
    }, [latest, write])

    return { tasks, failed, load, patch }
}

/** The tasks a part is on, in its details, and linking or unlinking them. */
export default function PartTasks({ part, board }: { part: Part; board: PartBoard }) {
    const user = useOnboardedUser()
    const mayLink = !board.offline && can(user.permissions, "tasks.participate") && can(user.permissions, "parts.view")
    const canAdd = mayLink && !part.archived_at
    const { tasks, failed: tasksFailed, load, patch } = useTaskList(mayLink)

    const [linked, setLinked] = useState<LinkedTask[] | null>(null)
    const [failed, setFailed] = useState(false)
    // Bumped to ask for the linked tasks again: after a change, or a retry.
    const [attempt, setAttempt] = useState(0)
    const count = part.task_count
    useEffect(() => {
        if (!count && !mayLink) return
        let current = true
        setFailed(false)
        fetchPart(part.id).then(
            p => { if (current) setLinked(p.tasks) },
            () => { if (current) setFailed(true) },
        )
        return () => { current = false }
    }, [part.id, count, attempt, mayLink])
    // A part on no task has nothing to wait for. Someone who can't link asks for
    // nothing then, so what was fetched before is out of date.
    const rows = count === 0 && !mayLink ? [] : linked ?? (count === 0 ? [] : null)

    // The part as it is now, for a change that lands after a later render.
    const latestPart = useRef(part)
    useEffect(() => { latestPart.current = part })

    // Non-null while the picker is open: the tasks the part was on already, which it leaves out.
    const [picking, setPicking] = useState<Set<string> | null>(null)
    // One link at a time, so the part's count never goes backwards.
    const queue = useRef<Promise<unknown>>(Promise.resolve())
    // Moves when a picker opens or closes, so a save knows whether its own is still there.
    const opening = useRef(0)
    useEffect(() => () => { opening.current += 1 }, [])
    const busy = useRef(false)
    const [removing, setRemoving] = useState(false)

    const { section, addButton, removing: removingRow } = useRemovalFocus(linked)

    const onPart = new Set(rows?.map(t => t.id))

    function add(task: Task): Promise<string | null> {
        board.setActionError(null)
        const picker = opening.current
        const run = queue.current.then(async () => {
            let problem: string | null = null
            try {
                const parts = await linkTaskParts(task.id, [part.id])
                const updated = parts.find(p => p.id === part.id)
                if (updated) board.applyPart(updated)
                patch(task.id, t => ({ ...t, uses_parts: true, part_count: parts.length, parts_made_count: parts.filter(isPartDone).length }))
                setLinked(prev => [...(prev ?? []).filter(t => t.id !== task.id), { id: task.id, title: task.title, status: task.status }])
            } catch (err) {
                const reason = failMessage(err, "")
                problem = `Couldn't link ${task.title}.${reason && ` ${reason}`}`
                // The picker says so itself, unless it was closed while this was on the way.
                if (opening.current !== picker) board.setActionError(problem)
                void load()
            }
            setAttempt(n => n + 1)
            return problem
        })
        queue.current = run
        return run
    }

    async function remove(task: LinkedTask, index: number, button: HTMLElement) {
        if (busy.current) return
        busy.current = true
        setRemoving(true)
        board.setActionError(null)
        try {
            await unlinkTaskPart(task.id, part.id)
            const now = latestPart.current
            removingRow(index, button)
            setLinked(prev => prev?.filter(t => t.id !== task.id) ?? prev)
            board.applyPart({ ...now, task_count: Math.max(0, now.task_count - 1) })
            // A task's counts leave archived parts out, so theirs don't move.
            patch(task.id, t => now.archived_at ? t : {
                ...t,
                part_count: Math.max(0, t.part_count - 1),
                parts_made_count: Math.max(0, t.parts_made_count - (isPartDone(now) ? 1 : 0)),
            })
        } catch (err) {
            board.setActionError(failMessage(err, `Couldn't unlink ${task.title}.`))
        }
        // Whether or not it worked, show what the server has now.
        setAttempt(n => n + 1)
        void load()
        busy.current = false
        setRemoving(false)
    }

    const shown = canAdd || (rows === null || rows.length > 0)
    return (
        <>
            {shown && (
                <div ref={section} className="border-t theme-border pt-4 flex flex-col gap-1">
                    <h4 className={`${typeH2} theme-subtext-color`}>Tasks</h4>
                    {rows === null ? (failed ? (
                        <div className="flex items-center gap-2 text-sm theme-subtext-color">
                            Couldn't load the tasks.
                            <Button variant="text" onClick={() => setAttempt(n => n + 1)}>Try again</Button>
                        </div>
                    ) : (
                        <div role="status" aria-label="Loading tasks"><Skeleton className="h-10 w-full" /></div>
                    )) : rows.length > 0 && (
                        <ul className="divide-y divide-[var(--theme-border)]">
                            {rows.map((t, i) => (
                                <li key={t.id} className="flex items-center gap-1">
                                    <Link to="/tasks" state={{ taskId: t.id } satisfies TasksPageState}
                                        className={`flex-1 min-w-0 flex items-center justify-between gap-3 min-h-12 py-2 -ml-2 px-2 ${mayLink ? "" : "-mr-2"} rounded-lg hover:bg-(--ag-grid-hover-bg) ${focusRing}`}>
                                        <span className="min-w-0 text-sm theme-text-contrast break-words">{t.title}</span>
                                        <span className="shrink-0 text-xs theme-subtext-color">{STATUS_LABEL[t.status]}</span>
                                    </Link>
                                    {mayLink && (
                                        <Button variant="icon" data-remove aria-label={`Unlink ${t.title}`} aria-disabled={removing}
                                            className={`shrink-0 ${waitingClass}`}
                                            onClick={e => void remove(t, i, e.currentTarget)}>
                                            <Unlink size={16} aria-hidden="true" />
                                        </Button>
                                    )}
                                </li>
                            ))}
                        </ul>
                    )}
                    {/* Not until the list is in: the picker leaves out what the part is already on. */}
                    {canAdd && rows !== null && (
                        <button ref={addButton} type="button"
                            onClick={() => { opening.current += 1; setPicking(onPart); void load() }}
                            className={`${compactButtonClass} self-start mt-2 border theme-outline theme-text-contrast hover:bg-(--ag-grid-selected-bg)`}>
                            <Plus size={14} aria-hidden="true" />Link task
                        </button>
                    )}
                </div>
            )}
            {picking && (
                <TaskPicker tasks={tasks?.filter(t => !picking.has(t.id)) ?? null} linked={onPart} loadError={tasksFailed} onRetry={() => void load()} onLink={add}
                    emptyTitle={tasks?.length ? "No other tasks" : "No tasks yet"}
                    onClose={() => { opening.current += 1; setPicking(null) }} />
            )}
        </>
    )
}
