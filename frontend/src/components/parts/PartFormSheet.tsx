import { useId, useRef, useState, type FormEvent, type ReactNode } from "react"
import { flushSync } from "react-dom"
import { AlertCircle, ChevronDown, ChevronRight, Upload, X } from "lucide-react"
import Button from "@/components/ui/Button"
import Dropdown from "@/components/ui/Dropdown"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Sheet from "@/components/ui/Sheet"
import AreaInput from "@/components/tasks/AreaInput"
import FileButton from "@/components/parts/FileButton"
import FileIcon from "@/components/parts/FileIcon"
import { UploadDrawingsButton } from "@/components/parts/PartBatch"
import { PROCESS_LABEL, createPart, updatePart, type CreatePartInput, type Part, type PartProcess, type UpdatePartInput } from "@/lib/partsApi"
import { failMessage } from "@/lib/taskFormat"
import { useDiscardGuard, useIsDirty } from "@/lib/useDiscardGuard"
import type { PartBoard } from "@/lib/usePartBoard"
import { useFileDrop } from "@/lib/useFileDrop"
import { addUploads, fileKind, fileProblem, usePartsConfig } from "@/lib/usePartUploads"
import { fieldErrorClass, fieldLabelClass, focusRing, inputClass } from "@/lib/uiClasses"

const PROCESS_OPTIONS = [
    { value: "", label: "Not decided" },
    ...Object.entries(PROCESS_LABEL).map(([value, label]) => ({ value, label })),
]

const wholeIn = (text: string, min: number, max: number) => {
    const n = Number(text)
    return text.trim() !== "" && Number.isInteger(n) && n >= min && n <= max
}

export interface PartFormSheetProps {
    mode: "create" | "edit"
    /** The part being edited. */
    part?: Part
    board: PartBoard
    onClose: () => void
    /** Starts the name, e.g. with what was searched for. */
    initialName?: string
    onCreated?: (part: Part) => void
    /** Offers adding many parts' drawings from files instead. */
    onUploadDrawings?: (files: File[]) => void
}

export default function PartFormSheet({ mode, part, board, onClose, initialName = "", onCreated, onUploadDrawings }: PartFormSheetProps) {
    const formId = useId()
    const id = useId()
    const nameRef = useRef<HTMLInputElement>(null)
    const qtyRef = useRef<HTMLInputElement>(null)
    const [name, setName] = useState(part?.name ?? initialName)
    const [number, setNumber] = useState(part?.part_number ?? "")
    const [qty, setQty] = useState(String(part?.qty_needed ?? 1))
    const [subsystem, setSubsystem] = useState(part && part.subsystem !== "General" ? part.subsystem : "")
    const [process, setProcess] = useState<string>(part?.process ?? "")
    const [material, setMaterial] = useState(part?.material ?? "")
    const [notes, setNotes] = useState(part?.notes ?? "")
    // A new part needs only a name; the rest is behind a disclosure.
    const [more, setMore] = useState(mode === "edit")
    const [submitting, setSubmitting] = useState(false)
    const [checked, setChecked] = useState(false)
    const [saveError, setSaveError] = useState<string | null>(null)
    // Drawings for a new part, sent once there's a part to hold them.
    const [files, setFiles] = useState<File[]>([])
    const config = usePartsConfig()
    const takesFiles = mode === "create" && !board.offline && !!config?.uploads_enabled
    const addFiles = (chosen: File[]) => setFiles(have => [...have, ...chosen])
    const fields = useRef<HTMLFormElement>(null)
    const dragging = useFileDrop(takesFiles ? addFiles : null, fields)
    const dirty = useIsDirty({ name, number, qty, subsystem, process, material, notes, files: files.length })
    const confirmDiscard = useDiscardGuard(dirty)

    const nameError = checked && !name.trim() ? "Give the part a name." : null
    const qtyError = checked && !wholeIn(qty, 1, 100000) ? "Enter a whole number, 1 or more." : null
    const subsystems = [...new Set(board.parts.map(p => p.subsystem).filter(s => s !== "General"))].sort((a, b) => a.localeCompare(b))

    const values = () => ({
        name: name.trim(),
        part_number: number.trim() || null,
        qty_needed: Number(qty),
        subsystem: subsystem.trim() || null,
        process: (process || null) as PartProcess | null,
        material: material.trim() || null,
        notes: notes.trim() || null,
    })
    // What the form opened with: `part` moves on under it as other people make changes.
    const [opened] = useState(values)

    async function handleSubmit(e: FormEvent) {
        e.preventDefault()
        // Events bubble through portals in React's tree: a form this sheet was opened from must not submit too.
        e.stopPropagation()
        if (submitting) return
        const badQty = !wholeIn(qty, 1, 100000)
        if (!name.trim() || badQty) {
            // Rendered at once, so a field behind "More details" is there to take focus.
            flushSync(() => {
                setChecked(true)
                if (badQty) setMore(true)
            })
            const first = !name.trim() ? nameRef : qtyRef
            first.current?.focus()
            return
        }
        setSubmitting(true)
        setSaveError(null)
        try {
            if (mode === "create") {
                const input: CreatePartInput = values()
                const created = await createPart(input)
                board.applyPart(created)
                // The ones the form marked as unusable stay behind.
                const usable = config ? files.filter(file => !fileProblem(file, config.max_file_bytes)) : []
                if (usable.length > 0) addUploads(usable.map(file => ({ file, partId: created.id })), config!.max_file_bytes)
                onCreated?.(created)
            } else if (part) {
                // Only what changed, so an edit doesn't undo someone else's to another field.
                const now = values()
                const patch = Object.fromEntries(Object.entries(now).filter(([k, v]) => v !== opened[k as keyof typeof now])) as UpdatePartInput
                board.applyPart(await updatePart(part.id, patch))
            }
            onClose()
        } catch (err) {
            setSaveError(failMessage(err, `Couldn't ${mode === "create" ? "add" : "save"} the part.`))
        } finally {
            setSubmitting(false)
        }
    }

    const error = (message: string | null, errorId: string) => message && (
        <p id={errorId} className={`${fieldErrorClass} flex items-center gap-1`}>
            <AlertCircle size={14} className="shrink-0" aria-hidden="true" />{message}
        </p>
    )
    const invalid = (message: string | null, errorId: string) => ({ "aria-invalid": !!message, "aria-describedby": message ? errorId : undefined })

    return (
        <Sheet
            title={mode === "create" ? "New part" : "Edit part"}
            onClose={onClose}
            dirty={dirty}
            footer={
                <>
                    {saveError && <div className="border-t theme-border px-4 md:px-6 py-3"><Notice>{saveError}</Notice></div>}
                    <FormFooter safeArea>
                        <Button variant="text" size="footer" className="md:ml-auto" disabled={submitting} onClick={() => void confirmDiscard().then(ok => { if (ok) onClose() })}>Cancel</Button>
                        <Button type="submit" form={formId} size="footer" className="flex-1 md:flex-none" disabled={submitting || (mode === "edit" && !dirty)}>
                            {submitting ? "Saving…" : mode === "create" ? "Create part" : "Save changes"}
                        </Button>
                    </FormFooter>
                </>
            }
        >
            <form ref={fields} id={formId} noValidate onSubmit={e => void handleSubmit(e)} className="flex flex-col gap-4">
                <Field label="Name" htmlFor={`${id}-name`}>
                    <input id={`${id}-name`} ref={nameRef} value={name} onChange={e => setName(e.target.value)} maxLength={200}
                        autoFocus={mode === "create"} {...invalid(nameError, `${id}-name-error`)} className={`${inputClass} w-full`} />
                    {error(nameError, `${id}-name-error`)}
                </Field>

                {takesFiles && (
                    <div className={`flex flex-col gap-1 ${dragging ? "rounded-lg outline-2 outline-dashed outline-offset-4 outline-[var(--theme-text-contrast)]" : ""}`}>
                        {files.length > 0 && (
                            <ul aria-label="Drawings" className="divide-y divide-[var(--theme-border)]">
                                {files.map((file, i) => (
                                    <li key={i} className="flex items-center gap-3 min-h-12">
                                        <FileIcon kind={fileKind(file.name)} />
                                        <span className="flex-1 min-w-0 flex flex-col">
                                            <span className="text-sm theme-text-contrast wrap-anywhere">{file.name}</span>
                                            {error(fileProblem(file, config!.max_file_bytes), `${id}-file-${i}-error`)}
                                        </span>
                                        <Button variant="icon" aria-label={`Remove ${file.name}`} className="shrink-0 -mr-2" onClick={() => setFiles(have => have.filter((_, at) => at !== i))}>
                                            <X size={16} aria-hidden="true" />
                                        </Button>
                                    </li>
                                ))}
                            </ul>
                        )}
                        <FileButton onFiles={addFiles} className="w-full">
                            <Upload size={16} aria-hidden="true" />Add drawing <span className="font-normal theme-subtext-color">(optional)</span>
                        </FileButton>
                    </div>
                )}

                {mode === "create" && (
                    <button type="button" aria-expanded={more} onClick={() => setMore(v => !v)}
                        className={`self-start flex items-center gap-1 min-h-11 -my-1 rounded-lg text-sm font-semibold theme-text-contrast cursor-pointer ${focusRing}`}>
                        {more ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                        More details
                    </button>
                )}

                {more && (
                    <>
                        {/* items-end keeps the two boxes level if one label wraps on a narrow phone. */}
                        <div className="grid grid-cols-2 items-end gap-4">
                            <Field label="Part number (optional)" htmlFor={`${id}-number`}>
                                <input id={`${id}-number`} value={number} onChange={e => setNumber(e.target.value)} maxLength={100} className={`${inputClass} w-full`} />
                            </Field>
                            <Field label="Quantity needed" htmlFor={`${id}-qty`}>
                                <input id={`${id}-qty`} ref={qtyRef} type="number" inputMode="numeric" min={1} value={qty} onChange={e => setQty(e.target.value)}
                                    {...invalid(qtyError, `${id}-qty-error`)} className={`${inputClass} w-full`} />
                            </Field>
                            {qtyError && <div className="col-start-2 -mt-2">{error(qtyError, `${id}-qty-error`)}</div>}
                        </div>
                        <Field label="Subsystem (optional)" htmlFor={`${id}-subsystem`}>
                            <AreaInput id={`${id}-subsystem`} value={subsystem} onChange={setSubsystem} suggestions={subsystems} placeholder="General" className={`${inputClass} w-full`} />
                        </Field>
                        <Field label="Process (optional)">
                            <Dropdown value={process} onChange={setProcess} options={PROCESS_OPTIONS} triggerClassName={inputClass} label="Process" />
                        </Field>
                        <Field label="Material (optional)" htmlFor={`${id}-material`}>
                            <input id={`${id}-material`} value={material} onChange={e => setMaterial(e.target.value)} maxLength={100} className={`${inputClass} w-full`} />
                        </Field>
                        <Field label="Notes (optional)" htmlFor={`${id}-notes`}>
                            <textarea id={`${id}-notes`} value={notes} onChange={e => setNotes(e.target.value)} maxLength={5000} rows={4} className={`${inputClass} w-full`} />
                        </Field>
                    </>
                )}

                {/* Only while nothing is typed: it leaves this form. */}
                {onUploadDrawings && !dirty && (
                    <UploadDrawingsButton quiet className="self-center" onFiles={chosen => {
                        onClose()
                        onUploadDrawings(chosen)
                    }} />
                )}
            </form>
        </Sheet>
    )
}

/** `htmlFor` for a native input; the Dropdown names its own button. */
function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
    return (
        <div className="flex flex-col gap-2 min-w-0">
            {htmlFor ? <label htmlFor={htmlFor} className={fieldLabelClass}>{label}</label> : <span className={fieldLabelClass}>{label}</span>}
            {children}
        </div>
    )
}
