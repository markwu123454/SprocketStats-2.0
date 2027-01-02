import { useRef, useState, type ReactNode } from "react"
import { Minus, Pencil, Plus } from "lucide-react"
import Button from "@/components/ui/Button"
import Dropdown from "@/components/ui/Dropdown"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Sheet from "@/components/ui/Sheet"
import NumberEntry from "@/components/inventory/NumberEntry"
import PartSpares from "@/components/inventory/PartSpares"
import PartDrawings from "@/components/parts/PartDrawings"
import PartFormSheet from "@/components/parts/PartFormSheet"
import PartPeople from "@/components/parts/PartPeople"
import PartQuestions from "@/components/parts/PartQuestions"
import PartTasks from "@/components/parts/PartTasks"
import { countChange, nextStep, stageChoices } from "@/lib/partRules"
import { PROCESS_LABEL, STAGE_LABEL, type Part, type ProgressChange, type PartStage } from "@/lib/partsApi"
import { scrollWithin } from "@/lib/scrollWithin"
import { DANGER_RED, MONTHS } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"
import { useRefocus } from "@/lib/useRefocus"
import { useSettled } from "@/lib/useSettled"
import { focusRing, typeH2, typeTitle } from "@/lib/uiClasses"

const labelClass = `${typeH2} theme-subtext-color`
// A disabled button loses focus, so one waiting on a save only says it is.
const WAITING = "aria-disabled:opacity-40 aria-disabled:hover:opacity-40 aria-disabled:cursor-not-allowed"
const DROPDOWN_TRIGGER = "rounded-lg border theme-outline theme-bg theme-text px-3 min-h-11 md:min-h-10 text-sm w-full"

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
    const next = nextStep(part, board.canEdit, board.canMake)
    const choices = live ? stageChoices(part.stage, board.canEdit, board.canMake) : []
    const canCount = live && board.canMake && part.stage !== "design"
    // Only the next step: fast presses on + and - are meant.
    const settled = useSettled(`${next?.label}|${saving}`)

    // The ref refuses a second press before the first has rendered.
    const busy = useRef(false)
    const plus = useRef<HTMLButtonElement>(null)
    // The count as it was when typing began, so one made meanwhile isn't written over.
    const [typedOver, setTypedOver] = useState<number | null>(null)
    const [countRow, refocus] = useRefocus<HTMLDivElement>()
    const closeCount = () => {
        refocus("[data-recount]")
        setTypedOver(null)
    }
    async function save(change: ProgressChange) {
        if (busy.current) return
        busy.current = true
        setSaving(true)
        const pressed = document.activeElement
        const saved = await board.progress(part, change)
        busy.current = false
        setSaving(false)
        // Minus is disabled at none, which would drop the focus that was on it.
        if (saved?.qty_made === 0 && pressed?.getAttribute("aria-label") === "One fewer made") plus.current?.focus()
    }

    const facts: [string, ReactNode][] = [
        ["Part number", part.part_number],
        ["Subsystem", part.subsystem === "General" ? null : part.subsystem],
        ["Process", part.process && PROCESS_LABEL[part.process]],
        ["Material", part.material],
    ]
    const added = new Date(part.created_at)
    const count = `${part.qty_made} of ${part.qty_needed} made`
    const stageText = <span className="text-sm font-semibold theme-text-contrast">{STAGE_LABEL[part.stage]}</span>
    // With nothing to press, stage and count are two more facts and line up with the rest.
    const readOnly = choices.length === 0
    const question = useRef<HTMLTextAreaElement>(null)
    // Focused in the tap itself, or a phone won't raise its keyboard.
    const ask = () => {
        scrollWithin(question.current, "center")
        question.current?.focus({ preventScroll: true })
    }
    // The newest open problem's text, once the thread has loaded. The line is there before it,
    // from the part's own count, so nothing below moves under a finger.
    const [problem, setProblem] = useState<{ id: string; body: string } | null>(null)
    const body = useRef<HTMLDivElement>(null)
    // Focus goes along, so the next Tab carries on from the message.
    const showProblem = () => {
        const target = (problem && body.current?.querySelector<HTMLElement>(`[data-note-id="${problem.id}"]`))
            || body.current?.querySelector<HTMLElement>("[data-questions]")
        scrollWithin(target, "center")
        target?.focus({ preventScroll: true })
    }
    const people = <PartPeople part={part} board={board} onAsk={ask} />
    const rows: [string, ReactNode][] = [
        ...(readOnly ? [["Stage", stageText], ["Quantity", count]] as [string, ReactNode][] : []),
        ...facts.filter(([, value]) => value),
    ]

    return (
        <div ref={body} className="flex flex-col gap-5">
            {!!part.problem_count && !board.offline && (
                <button type="button" onClick={showProblem} className={`min-h-11 text-left text-sm cursor-pointer rounded-lg ${focusRing}`} style={{ color: DANGER_RED }}>
                    {/* Two lines fit in the height it already has. */}
                    <span className="line-clamp-2 break-words">
                        <span className="font-semibold">{problem ? "Problem:" : "Problem"}</span>{problem && ` ${problem.body}`}
                    </span>
                </button>
            )}

            <PartDrawings part={part} board={board} />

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
                    {next && (
                        <Button className={WAITING} aria-disabled={saving} onClick={() => { if (settled()) void save({ stage: next.stage }) }}>
                            {next.label}
                        </Button>
                    )}
                    <div ref={countRow} className={`flex items-center gap-2 ${canCount ? "min-h-11" : ""}`}>
                        {!canCount ? <span className="flex-1 text-sm theme-text">{count}</span> : typedOver !== null ? (
                            <NumberEntry className="flex-1 min-w-0" label="How many are made" initial={typedOver ? String(typedOver) : ""}
                                onCancel={closeCount} onSave={n => {
                                    closeCount()
                                    if (n !== typedOver) void save({ ...countChange(part, n), expected_qty_made: typedOver })
                                }} />
                        ) : (
                            <>
                                <div className="flex-1 min-w-0">
                                    <button type="button" data-recount onClick={() => setTypedOver(part.qty_made)}
                                        className={`min-h-11 -ml-2 px-2 rounded-lg text-left text-sm theme-text underline decoration-dotted underline-offset-4 cursor-pointer ${focusRing}`}>
                                        {count}
                                    </button>
                                </div>
                                <Button variant="icon" aria-label="One fewer made" className={`border theme-outline ${WAITING}`} disabled={part.qty_made <= 0} aria-disabled={saving}
                                    onClick={() => void save({ qty_delta: -1 })}><Minus size={16} aria-hidden="true" /></Button>
                                <Button ref={plus} variant="icon" aria-label="One more made" className={`border theme-outline ${WAITING}`} aria-disabled={saving}
                                    onClick={() => void save({ qty_delta: 1 })}><Plus size={16} aria-hidden="true" /></Button>
                            </>
                        )}
                    </div>
                </div>
            )}

            <PartSpares part={part} board={board} />

            {/* Under the stage, which is among the facts when there's nothing to press. */}
            {!readOnly && people}

            {rows.length > 0 && (
                <div className={`grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 items-baseline ${readOnly ? "" : "border-t theme-border pt-4"}`}>
                    {rows.map(([label, value]) => (
                        <div key={label} className="contents">
                            <span className={labelClass}>{label}</span>
                            <span className="min-w-0 text-sm theme-text break-words">{value}</span>
                        </div>
                    ))}
                </div>
            )}

            {readOnly && people}

            {part.notes && (
                <div className="border-t theme-border pt-4 flex flex-col gap-2">
                    <h4 className={labelClass}>Notes</h4>
                    <p className="text-sm theme-text whitespace-pre-wrap break-words">{part.notes}</p>
                </div>
            )}

            {!hideTasks && !board.offline && <PartTasks part={part} board={board} />}

            <PartQuestions part={part} board={board} inputRef={question}
                onNotes={notes => setProblem(notes.filter(n => n.is_problem && !n.resolved_at).pop() ?? null)} />

            <div className="border-t theme-border pt-3 flex flex-col gap-2">
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs theme-subtext-color">
                    <span>Added {MONTHS[added.getMonth()]} {added.getDate()}{part.created_by_name ? ` by ${part.created_by_name}` : ""}</span>
                    {archived && <span>Archived</span>}
                </div>
                {archived ? (
                    board.canEdit && <Button variant="outlined" className="self-end" onClick={() => void board.restore(part)}>Restore</Button>
                ) : board.canEdit && (
                    <div className="flex items-center justify-between gap-2">
                        <Button variant="danger" className="-ml-4" onClick={() => void board.archive(part)}>Archive</Button>
                        {board.canEdit && <Button variant="outlined" className="ml-auto" onClick={onEdit}><Pencil size={16} aria-hidden="true" />Edit</Button>}
                    </div>
                )}
            </div>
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
