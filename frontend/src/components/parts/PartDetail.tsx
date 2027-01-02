import { useEffect, useRef, useState, type ReactNode } from "react"
import { Link } from "react-router-dom"
import { Minus, Pencil, Plus } from "lucide-react"
import Button from "@/components/ui/Button"
import Dropdown from "@/components/ui/Dropdown"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Sheet from "@/components/ui/Sheet"
import Skeleton from "@/components/ui/Skeleton"
import PartFormSheet from "@/components/parts/PartFormSheet"
import { PROCESS_LABEL, STAGES, STAGE_LABEL, fetchPart, type Part, type PartStage, type PartWithTasks } from "@/lib/partsApi"
import { STATUS_LABEL } from "@/lib/tasksApi"
import { MONTHS, type TasksPageState } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"
import { focusRing, typeH2, typeTitle } from "@/lib/uiClasses"

const labelClass = `${typeH2} theme-subtext-color`
// A disabled button loses focus, so one waiting on a save only says it is.
const WAITING = "aria-disabled:opacity-40 aria-disabled:hover:opacity-40 aria-disabled:cursor-not-allowed"
const DROPDOWN_TRIGGER = "rounded-lg border theme-outline theme-bg theme-text px-3 min-h-11 md:min-h-10 text-sm w-full"

/** The next step from each stage, and which permission takes it. Leaving design is the release. */
const NEXT: Partial<Record<PartStage, { stage: PartStage; label: string; release?: boolean }>> = {
    design: { stage: "ready", label: "Mark ready to make", release: true },
    ready: { stage: "making", label: "Start making" },
    making: { stage: "made", label: "Mark made" },
    made: { stage: "installed", label: "Mark installed" },
}

/** The stages this person may put the part in, its own included; none when they can't move it. */
function stageChoices(stage: PartStage, canRelease: boolean, canMake: boolean): PartStage[] {
    if (canRelease) return STAGES
    if (canMake && stage !== "design") return STAGES.filter(s => s !== "design")
    return []
}

/**
 * Everything about one part and every change you can make to it. Only the
 * contents: the surface around it shows the name and `board.actionError`.
 */
export default function PartDetail({ part, board, onEdit, hideTasks = false }: {
    part: Part
    board: PartBoard
    onEdit: () => void
    /** Leave out the linked tasks: set when opened from a task. */
    hideTasks?: boolean
}) {
    const [saving, setSaving] = useState(false)
    const archived = part.archived_at !== null
    const live = !archived
    const next = NEXT[part.stage]
    const canNext = live && next && (next.release ? board.canRelease : board.canMake)
    const choices = live ? stageChoices(part.stage, board.canRelease, board.canMake) : []
    const canCount = live && board.canMake && part.stage !== "design"

    // The ref refuses a second press before the first has rendered.
    const busy = useRef(false)
    const plus = useRef<HTMLButtonElement>(null)
    async function save(change: { stage?: PartStage; qty_made?: number }) {
        if (busy.current) return
        busy.current = true
        setSaving(true)
        const pressed = document.activeElement
        await board.progress(part, change)
        busy.current = false
        setSaving(false)
        // Minus is disabled at none, which would drop the focus that was on it.
        if (change.qty_made === 0 && pressed?.getAttribute("aria-label") === "One fewer made") plus.current?.focus()
    }

    const facts: [string, ReactNode][] = [
        ["Part number", part.part_number],
        ["Subsystem", part.subsystem === "General" ? null : part.subsystem],
        ["Process", part.process && PROCESS_LABEL[part.process]],
        ["Material", part.material],
        ["Season", part.season],
    ]
    const added = new Date(part.created_at)
    const count = `${part.qty_made} of ${part.qty_needed} made`
    const stageText = <span className="text-sm font-semibold theme-text-contrast">{STAGE_LABEL[part.stage]}</span>
    // With nothing to press, stage and count are two more facts and line up with the rest.
    const readOnly = choices.length === 0
    const rows: [string, ReactNode][] = [
        ...(readOnly ? [["Stage", stageText], ["Quantity", count]] as [string, ReactNode][] : []),
        ...facts.filter(([, value]) => value),
    ]

    return (
        <div className="flex flex-col gap-5">
            {!readOnly && (
                <div className="flex flex-col gap-3">
                    <div className="flex items-center gap-4">
                        <span className={labelClass}>Stage</span>
                        <div className="flex-1 min-w-0">
                            <Dropdown value={part.stage} label="Stage" disabled={saving} triggerClassName={DROPDOWN_TRIGGER}
                                options={choices.map(s => ({ value: s, label: STAGE_LABEL[s] }))}
                                onChange={v => { if (v !== part.stage) void save({ stage: v as PartStage }) }} />
                        </div>
                    </div>
                    {canNext && <Button className={WAITING} aria-disabled={saving} onClick={() => void save({ stage: next.stage })}>{next.label}</Button>}
                    <div className={`flex items-center gap-2 ${canCount ? "min-h-11" : ""}`}>
                        <span className="flex-1 text-sm theme-text">{count}</span>
                        {canCount && (
                            <>
                                <Button variant="icon" aria-label="One fewer made" className={`border theme-outline ${WAITING}`} disabled={part.qty_made <= 0} aria-disabled={saving}
                                    onClick={() => void save({ qty_made: part.qty_made - 1 })}><Minus size={16} aria-hidden="true" /></Button>
                                <Button ref={plus} variant="icon" aria-label="One more made" className={`border theme-outline ${WAITING}`} aria-disabled={saving}
                                    onClick={() => void save({ qty_made: part.qty_made + 1 })}><Plus size={16} aria-hidden="true" /></Button>
                            </>
                        )}
                    </div>
                </div>
            )}

            <div className={`grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 items-baseline ${readOnly ? "" : "border-t theme-border pt-4"}`}>
                {rows.map(([label, value]) => (
                    <div key={label} className="contents">
                        <span className={labelClass}>{label}</span>
                        <span className="min-w-0 text-sm theme-text break-words">{value}</span>
                    </div>
                ))}
            </div>

            {part.notes && (
                <div className="border-t theme-border pt-4 flex flex-col gap-2">
                    <h4 className={labelClass}>Notes</h4>
                    <p className="text-sm theme-text whitespace-pre-wrap break-words">{part.notes}</p>
                </div>
            )}

            {!hideTasks && !board.offline && part.task_count > 0 && <LinkedTasks partId={part.id} count={part.task_count} />}

            <div className="border-t theme-border pt-3 flex flex-col gap-2">
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs theme-subtext-color">
                    <span>Added {MONTHS[added.getMonth()]} {added.getDate()}{part.created_by_name ? ` by ${part.created_by_name}` : ""}</span>
                    {archived && <span>Archived</span>}
                </div>
                {archived ? (
                    board.canRelease && <Button variant="outlined" className="self-end" onClick={() => void board.restore(part)}>Restore</Button>
                ) : (board.canRelease || board.canEdit) && (
                    <div className="flex items-center justify-between gap-2">
                        {board.canRelease && <Button variant="danger" className="-ml-4" onClick={() => void board.archive(part)}>Archive</Button>}
                        {board.canEdit && <Button variant="outlined" className="ml-auto" onClick={onEdit}><Pencil size={16} aria-hidden="true" />Edit</Button>}
                    </div>
                )}
            </div>
        </div>
    )
}

function LinkedTasks({ partId, count }: { partId: string; count: number }) {
    const [tasks, setTasks] = useState<PartWithTasks["tasks"] | null>(null)
    const [failed, setFailed] = useState(false)
    const [attempt, setAttempt] = useState(0)

    useEffect(() => {
        let current = true
        setFailed(false)
        fetchPart(partId).then(
            p => { if (current) setTasks(p.tasks) },
            () => { if (current) setFailed(true) },
        )
        return () => { current = false }
    }, [partId, count, attempt])

    if (tasks?.length === 0) return null
    return (
        <div className="border-t theme-border pt-4 flex flex-col gap-1">
            <h4 className={labelClass}>Tasks</h4>
            {tasks ? (
                <ul className="divide-y divide-[var(--theme-border)]">
                    {tasks.map(t => (
                        <li key={t.id}>
                            <Link to="/tasks" state={{ taskId: t.id } satisfies TasksPageState}
                                className={`flex items-center justify-between gap-3 min-h-12 py-2 -mx-2 px-2 rounded-lg hover:bg-(--ag-grid-hover-bg) ${focusRing}`}>
                                <span className="min-w-0 text-sm theme-text-contrast break-words">{t.title}</span>
                                <span className="shrink-0 text-xs theme-subtext-color">{STATUS_LABEL[t.status]}</span>
                            </Link>
                        </li>
                    ))}
                </ul>
            ) : failed ? (
                <div className="flex items-center gap-2 text-sm theme-subtext-color">
                    Couldn't load the tasks.
                    <Button variant="text" onClick={() => setAttempt(n => n + 1)}>Try again</Button>
                </div>
            ) : (
                <div role="status" aria-label="Loading tasks"><Skeleton className="h-10 w-full" /></div>
            )}
        </div>
    )
}

/** A part's details in a sheet, with its errors and its edit form. For narrow screens and for tasks. */
export function PartSheet({ part, board, onClose, hideTasks }: {
    part: Part
    board: PartBoard
    onClose: () => void
    hideTasks?: boolean
}) {
    const [editing, setEditing] = useState(false)
    // An error belongs to the details it came from; don't carry it further.
    const close = () => { board.setActionError(null); onClose() }
    return (
        <>
            <Sheet title="Part" onClose={close}
                footer={board.actionError && (
                    <FormFooter safeArea><Notice className="flex-1 min-w-0" onDismiss={() => board.setActionError(null)}>{board.actionError}</Notice></FormFooter>
                )}>
                <h3 className={`mb-4 leading-snug theme-h1-color break-words ${typeTitle}`}>{part.name}</h3>
                <PartDetail key={part.id} part={part} board={board} hideTasks={hideTasks} onEdit={() => setEditing(true)} />
            </Sheet>
            {editing && <PartFormSheet mode="edit" part={part} board={board} onClose={() => setEditing(false)} />}
        </>
    )
}
