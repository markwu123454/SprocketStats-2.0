import { useEffect, useId, useRef, useState, type CSSProperties, type FormEvent, type ReactNode, type RefObject } from "react"
import { AlertCircle, X } from "lucide-react"
import Dropdown from "@/components/ui/Dropdown"
import Button from "@/components/ui/Button"
import DatePicker from "@/components/ui/DatePicker"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Sheet from "@/components/ui/Sheet"
import Toggle from "@/components/ui/Toggle"
import AreaInput from "@/components/tasks/AreaInput"
import PartSearch, { MAX_PARTS, type Pending } from "@/components/parts/PartSearch"
import { useOnboardedUser } from "@/contexts/authContext"
import { createPart, partLine, type Part } from "@/lib/partsApi"
import { subsystemFrom } from "@/lib/partSubsystem"
import { can } from "@/lib/permissions"
import { usePartBoard, type PartBoard } from "@/lib/usePartBoard"
import { useDiscardGuard, useIsDirty } from "@/lib/useDiscardGuard"
import { useRemovalFocus } from "@/lib/useRemovalFocus"
import { BUCKET_OPTIONS } from "@/lib/taskBuckets"
import {
    createTask, updateTask, PRIORITY_LABEL,
    type CreateTaskInput, type Person, type Task, type TaskPriority, type UpdateTaskInput,
} from "@/lib/tasksApi"
import {
    DANGER_RED, Explained, failMessage, priorityChoices, tint, assigneeOptions, areaSuggestions,
} from "@/lib/taskFormat"
import type { TaskBoard } from "@/lib/useTaskBoard"
import { fieldErrorClass, fieldLabelClass, focusRing, inputClass } from "@/lib/uiClasses"

// ── New / Edit task sheet ────────────────────────────────────────────────

/** A part chosen for a new task: one that exists, or a name to make when the task is saved. */
type Chosen = Part | { id: string; name: string; toMake: true }

export interface TaskFormSheetProps {
    mode: "create" | "edit"
    task?: Task
    board: TaskBoard
    people: Person[]
    defaultBucket: string
    onClose: () => void
    /** A new task that uses parts, once saved: adding them is what comes next. */
    onCreatedWithParts?: (task: Task) => void
}

export default function TaskFormSheet({ mode, task, board, people, defaultBucket, onClose, onCreatedWithParts }: TaskFormSheetProps) {
    const formId = useId()
    const titleId = useId()
    const titleErrorId = useId()
    const areaId = useId()
    const claimLabelId = useId()
    const partsLabelId = useId()
    const partsHintId = useId()
    const titleRef = useRef<HTMLInputElement>(null)
    const [title, setTitle] = useState(task?.title ?? "")
    const [bucket, setBucket] = useState(task?.bucket ?? defaultBucket)
    const [area, setArea] = useState(task?.area ?? "")
    const [dueDate, setDueDate] = useState(task?.due_date ?? "")
    const [priority, setPriority] = useState<TaskPriority>(task?.priority ?? "med")
    const [assigneeId, setAssigneeId] = useState(task?.assignee_id ?? "")
    // "Claim it for myself" defaults on (mock's own default) -- a
    // non-privileged member creating a task is almost always creating it for
    // themselves; leaving it in the unclaimed pool is the exception.
    const [claimSelf, setClaimSelf] = useState(true)
    const user = useOnboardedUser()
    const showParts = can(user.permissions, "parts.view")
    // The board's copy is the live one: a part may be linked while this form is open.
    const current = task && (board.tasks.find(t => t.id === task.id) ?? task)
    // A task with parts linked keeps its section.
    const hasLinks = (current?.part_count ?? 0) > 0
    const startedWithParts = !!task && (task.uses_parts || task.part_count > 0)
    const [wantsParts, setWantsParts] = useState(startedWithParts)
    const usesParts = hasLinks || wantsParts
    const [parts, setParts] = useState<Chosen[]>([])
    const partBoard = useRef<PartBoard | null>(null)
    const typed = useRef(0)
    // Takes a name typed and not yet entered, on save.
    const commitTyped = useRef<() => Pending>(null)
    const { section, addButton: partField, removing } = useRemovalFocus<HTMLInputElement>(parts)
    const [submitting, setSubmitting] = useState(false)
    // Checked on Save and on leaving an edited field, never per keystroke; gone as soon as there's a title.
    const [titleChecked, setTitleChecked] = useState(false)
    const titleMissing = title.trim().length === 0
    const titleError = titleChecked && titleMissing
    const [saveError, setSaveError] = useState<string | null>(null)
    // Dirty = any field differs from what the sheet opened with (blank for a new task, the task for an edit).
    const dirty = useIsDirty({ title, bucket, area, dueDate, priority, assigneeId, claimSelf, wantsParts, parts: parts.map(x => x.id) })
    const confirmDiscard = useDiscardGuard(dirty)

    async function handleSubmit(e: FormEvent) {
        e.preventDefault()
        if (submitting) return
        if (titleMissing) {
            setTitleChecked(true)
            titleRef.current?.focus()
            return
        }
        let picked = parts
        const pending = mode === "create" ? commitTyped.current?.() : null
        if (pending && "problem" in pending) {
            setSaveError(pending.problem)
            partField.current?.focus()
            return
        }
        if (pending) {
            picked = [...parts, "part" in pending ? pending.part : newName(pending.name)]
            setParts(picked)
        }
        setSubmitting(true)
        setSaveError(null)
        try {
            if (mode === "create") {
                const input: CreateTaskInput = {
                    title: title.trim(), bucket, area: area.trim() || undefined, priority, due_date: dueDate || null,
                }
                if (board.canAssign && assigneeId) input.assignee_id = assigneeId
                if (wantsParts) input.uses_parts = true
                if (picked.length) {
                    // Only now, so a discarded form leaves no parts behind. One that's made stays chosen, so saving again makes no second.
                    const chosen = [...picked]
                    for (const [i, item] of chosen.entries()) {
                        if (!("toMake" in item)) continue
                        const made = await createPart({ name: item.name, ...subsystemFrom(area) }).catch((err: unknown) => {
                            throw new Explained(`Couldn't make "${item.name}". ${failMessage(err, "Try again.")}`)
                        })
                        partBoard.current?.applyPart(made)
                        chosen[i] = made
                        setParts([...chosen])
                    }
                    input.part_ids = chosen.map(x => x.id)
                }
                const created = await createTask(input)
                board.applyTask(created)
                onClose()
                if (created.uses_parts) onCreatedWithParts?.(created)
                // handleClaim (rather than a bare claimTask call) so a claim
                // collision on a just-created task still gets the same 409
                // handling + silent refresh every other claim path gets.
                if (!board.canAssign && claimSelf) void board.handleClaim(created.id)
            } else if (task) {
                const patch: UpdateTaskInput = {
                    title: title.trim(), area: area.trim() || undefined, bucket, priority, due_date: dueDate || null,
                }
                // Mirrors EditTaskModal: only a privileged editor may move
                // the assignment through this form.
                if (board.canAssign) patch.assignee_id = assigneeId || null
                // Only when switched here, so a save never undoes someone else's change.
                if (!hasLinks && wantsParts !== startedWithParts) patch.uses_parts = wantsParts
                board.applyTask(await updateTask(task.id, patch))
                onClose()
            }
        } catch (err) {
            setSaveError(failMessage(err, `Couldn't ${mode === "create" ? "create" : "save"} the task.`))
        } finally {
            setSubmitting(false)
        }
    }

    function newName(name: string): Chosen {
        return { id: `new-${++typed.current}`, name, toMake: true }
    }

    return (
        <>
            <Sheet
                title={mode === "create" ? "New task" : "Edit task"}
                onClose={onClose}
                dirty={dirty}
                footer={
                    <>
                        {saveError && <div className="border-t theme-border px-4 md:px-6 py-3"><Notice>{saveError}</Notice></div>}
                        <FormFooter safeArea>
                            <Button variant="text" size="footer" className="md:ml-auto" disabled={submitting} onClick={() => void confirmDiscard().then(ok => { if (ok) onClose() })}>Cancel</Button>
                            <Button type="submit" form={formId} size="footer" className="flex-1 md:flex-none" disabled={submitting || (mode === "edit" && !dirty)}>
                                {submitting ? "Saving…" : mode === "create" ? "Create task" : "Save changes"}
                            </Button>
                        </FormFooter>
                    </>
                }
            >
                <form id={formId} noValidate onSubmit={e => void handleSubmit(e)} className="flex flex-col gap-4">
                    <Field label="Task" htmlFor={titleId}>
                        <input id={titleId} ref={titleRef} value={title} onChange={e => setTitle(e.target.value)}
                            onBlur={() => { if (title !== (task?.title ?? "")) setTitleChecked(true) }}
                            placeholder="What needs doing?" autoFocus aria-invalid={titleError} aria-describedby={titleError ? titleErrorId : undefined}
                            className={`${inputClass} w-full`} />
                        {titleError && (
                            <p id={titleErrorId} className={`${fieldErrorClass} flex items-center gap-1`}>
                                <AlertCircle size={14} className="shrink-0" aria-hidden="true" />Say what needs doing.
                            </p>
                        )}
                    </Field>

                    <div className="flex gap-4">
                        <div className="flex-1 min-w-0">
                            <Field label="Subteam">
                                <Dropdown value={bucket} onChange={setBucket} options={BUCKET_OPTIONS} triggerClassName={inputClass} label="Subteam" />
                            </Field>
                        </div>
                        <div className="flex-1 min-w-0">
                            <Field label="Area (optional)" htmlFor={areaId}>
                                <AreaInput id={areaId} value={area} onChange={setArea} suggestions={areaSuggestions(board.tasks, bucket)} placeholder="General" className={`${inputClass} w-full`} />
                            </Field>
                        </div>
                    </div>

                    <Field label="Due date (optional)">
                        <DatePicker label="Due date" value={dueDate} onChange={setDueDate} clearable />
                    </Field>

                    <Field label="Priority">
                        {/* "Perish if not done" gets its own full-width row above the
                            three regular segments -- four labels don't fit across a phone. */}
                        {priorityChoices(board.canAssign, task?.priority).includes("critical") && (
                            <button type="button" aria-pressed={priority === "critical"} onClick={() => setPriority("critical")} className={`${prioritySegClass} w-full uppercase tracking-wider`} style={prioritySegStyle(priority === "critical", true)}>
                                ☠ {PRIORITY_LABEL.critical}
                            </button>
                        )}
                        <div className="flex gap-2">
                            {priorityChoices(board.canAssign, task?.priority).filter(p => p !== "critical").map(p => (
                                <button key={p} type="button" aria-pressed={p === priority} onClick={() => setPriority(p)} className={`${prioritySegClass} flex-1`} style={prioritySegStyle(p === priority)}>
                                    {PRIORITY_LABEL[p]}
                                </button>
                            ))}
                        </div>
                    </Field>

                    {board.canAssign && (
                        <Field label="Assign to">
                            <Dropdown value={assigneeId} onChange={setAssigneeId} options={assigneeOptions(people)} triggerClassName={inputClass} searchable label="Assign to" />
                        </Field>
                    )}

                    {showParts && (
                        <div ref={section} className="flex flex-col gap-2 border-t theme-border pt-4">
                            <div className="flex items-center justify-between gap-3">
                                <div className="flex flex-col gap-0.5">
                                    <span id={partsLabelId} className="text-sm font-semibold theme-h1-color">Parts</span>
                                    {hasLinks && <span id={partsHintId} className="text-xs theme-subtext-color">Unlink its parts to turn this off.</span>}
                                </div>
                                <Toggle checked={usesParts} disabled={hasLinks} aria-labelledby={partsLabelId} aria-describedby={hasLinks ? partsHintId : undefined}
                                    onChange={on => { setWantsParts(on); if (!on) setParts([]) }} />
                            </div>
                            {mode === "create" && usesParts && (
                                <>
                                    {parts.length > 0 && (
                                        <ul className="divide-y divide-[var(--theme-border)]">
                                            {parts.map((part, i) => {
                                                const line = "toMake" in part ? "New part" : partLine(part)
                                                return (
                                                    <li key={part.id} className="flex items-center gap-2 py-1">
                                                        <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                                                            <span className="text-sm font-semibold leading-snug break-words theme-h1-color">{part.name}</span>
                                                            {line && <span className="text-xs theme-subtext-color break-words">{line}</span>}
                                                        </span>
                                                        <Button variant="icon" data-remove aria-label={`Unlink ${part.name}`} className="shrink-0"
                                                            onClick={e => { removing(i, e.currentTarget); setParts(prev => prev.filter(x => x.id !== part.id)) }}>
                                                            <X size={16} aria-hidden="true" />
                                                        </Button>
                                                    </li>
                                                )
                                            })}
                                        </ul>
                                    )}
                                    <NewTaskParts boardRef={partBoard} inputRef={partField} chosen={parts}
                                        onPick={part => setParts(prev => [...prev, part])}
                                        onName={name => setParts(prev => [...prev, newName(name)])} commitRef={commitTyped} />
                                </>
                            )}
                        </div>
                    )}

                    {mode === "create" && !board.canAssign && (
                        <div className="flex items-center justify-between gap-3 border-t theme-border pt-4">
                            <div id={claimLabelId} className="text-sm font-semibold theme-h1-color">Claim it for myself</div>
                            <Toggle checked={claimSelf} onChange={setClaimSelf} aria-labelledby={claimLabelId} />
                        </div>
                    )}
                </form>
            </Sheet>
        </>
    )
}

/** Its own component so parts are only loaded for a task that uses them. */
function NewTaskParts({ boardRef, inputRef, chosen, onPick, onName, commitRef }: {
    /** Filled in for the save, which hands the board the parts it makes. */
    boardRef: RefObject<PartBoard | null>
    inputRef: RefObject<HTMLInputElement | null>
    chosen: Chosen[]
    onPick: (part: Part) => void
    onName: (name: string) => void
    commitRef: RefObject<(() => Pending) | null>
}) {
    const board = usePartBoard()
    useEffect(() => { boardRef.current = board })
    return <PartSearch board={board} inputRef={inputRef} chosen={chosen} full={chosen.length >= MAX_PARTS} onPick={onPick}
        onCreate={board.canEdit ? onName : undefined} commitRef={commitRef} />
}

/** `htmlFor` for a native input; the pickers name their own button. */
function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
    return (
        <div className="flex flex-col gap-2">
            {htmlFor ? <label htmlFor={htmlFor} className={fieldLabelClass}>{label}</label> : <span className={fieldLabelClass}>{label}</span>}
            {children}
        </div>
    )
}

const prioritySegClass = `min-h-11 rounded-lg border text-sm font-bold cursor-pointer ${focusRing}`
function prioritySegStyle(selected: boolean, critical = false): CSSProperties {
    const accent = critical ? DANGER_RED : "var(--theme-text-contrast)"
    return {
        borderColor: selected ? accent : critical ? DANGER_RED : "var(--theme-outline)",
        background: selected ? (critical ? DANGER_RED : tint("--theme-text-contrast", 16)) : "var(--theme-button-bg)",
        color: selected ? (critical ? "var(--theme-bg)" : accent) : (critical ? DANGER_RED : "var(--theme-text)"),
    }
}
