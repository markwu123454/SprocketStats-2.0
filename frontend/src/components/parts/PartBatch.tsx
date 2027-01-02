import { useRef, useState } from "react"
import { createPortal } from "react-dom"
import { AlertCircle, Upload } from "lucide-react"
import Button from "@/components/ui/Button"
import Dropdown from "@/components/ui/Dropdown"
import FileButton from "@/components/parts/FileButton"
import UploadRow from "@/components/parts/UploadRow"
import { stemOf } from "@/lib/drawingNames"
import { createPart, type Part } from "@/lib/partsApi"
import { failMessage } from "@/lib/taskFormat"
import { useFileDrop } from "@/lib/useFileDrop"
import type { PartBoard } from "@/lib/usePartBoard"
import { assignUploads, clearFinishedUploads, isFinished, useUploads, type UploadItem } from "@/lib/usePartUploads"
import { fieldErrorClass, inputClass, typeH2 } from "@/lib/uiClasses"

// What needs a person first, then what's on its way, then what's finished.
const ORDER = { unmatched: 0, failed: 0, uploading: 1, queued: 1, done: 2 }

/** A row's choice to make a part for the file. */
const CREATE = "create"

// A part number as the team writes them: groups of digits joined by dashes.
const NUMBER = /^\d+(-\d+)+$/

const stem = (item: UploadItem) => stemOf(item.file.name).toLowerCase()

export function UploadDrawingsButton({ onFiles, className, quiet = false }: {
    onFiles: (files: File[]) => void
    className?: string
    /** A text button that says what it's for, beside a form about something else. */
    quiet?: boolean
}) {
    return (
        <FileButton onFiles={onFiles} className={className} variant={quiet ? "text" : "outlined"}>
            <Upload size={16} aria-hidden="true" />{quiet ? "Upload drawings for existing parts" : "Upload drawings"}
        </FileButton>
    )
}

/**
 * Drops anywhere on the page, and the list of what is uploading. `openId` is the
 * part whose details are open: they show its uploads themselves.
 */
export default function PartBatch({ board, upload, openId }: {
    board: PartBoard
    upload: ((files: File[]) => void) | null
    openId: string | null
}) {
    const dragging = useFileDrop(upload)
    const everything = useUploads()
    const uploads = everything.filter(u => !openId || board.offline || u.partId !== openId).sort((a, b) => ORDER[a.state] - ORDER[b.state])
    const [creating, setCreating] = useState<string[]>([])
    const [errors, setErrors] = useState<Record<string, string>>({})
    // Refuses a second pick of a name before the first has rendered.
    const busy = useRef(new Set<string>())

    const sameName = (item: UploadItem) => uploads.filter(u => u.state === "unmatched" && stem(u) === stem(item)).map(u => u.key)

    // "Bracket_L" and "Bracket_R" are two parts: then each keeps its whole name.
    const newName = (item: UploadItem) =>
        everything.some(u => u.batch && u.guess.toLowerCase() === item.guess.toLowerCase() && stem(u) !== stem(item))
            ? stemOf(item.file.name) : item.guess

    /** Files that differ only in type are one part, so a choice made on one covers the rest. */
    async function pick(item: UploadItem, choice: string) {
        if (choice !== CREATE) return assignUploads(sameName(item), choice)
        const name = newName(item)
        const group = stem(item)
        if (busy.current.has(group)) return
        busy.current.add(group)
        setCreating(list => [...list, group])
        setErrors(all => ({ ...all, [group]: "" }))
        const keys = sameName(item)
        try {
            // A name that is a number is saved as one too, so the next file finds it.
            const part = await createPart({ name, part_number: NUMBER.test(name) ? name : null })
            board.applyPart(part)
            assignUploads(keys, part.id)
        } catch (err) {
            setErrors(all => ({ ...all, [group]: failMessage(err, "Couldn't create the part.") }))
            // Most likely someone else just made it: then it can be picked.
            if ((err as { status?: number }).status === 409) void board.refreshSilently()
        }
        busy.current.delete(group)
        setCreating(list => list.filter(g => g !== group))
    }

    const byName = [...board.parts].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    const label = (p: Part) => [p.name, p.part_number].filter(Boolean).join(" · ")
    // What asks for a person stays in full; the rest scrolls, so a big drop doesn't push the parts away.
    const asking = uploads.filter(u => ORDER[u.state] === 0)
    const moving = uploads.filter(u => ORDER[u.state] > 0)

    const row = (item: UploadItem) => {
        const part = item.partId ? board.find(item.partId) : undefined
        const group = stem(item)
        return (
            <UploadRow key={item.key} item={item} note={part && label(part)}>
                {item.state === "unmatched" && board.canEdit && (creating.includes(group) ? (
                    <p role="status" className="text-xs theme-subtext-color">Creating the part</p>
                ) : (
                    <>
                        <div className="md:max-w-sm">
                            <Dropdown value="" label={`Part for ${item.file.name}`} placeholder="Pick a part" searchable searchPlaceholder="Search parts"
                                triggerClassName={`${inputClass} w-full`} onChange={v => void pick(item, v)}
                                options={[{ value: CREATE, label: `Create part ${newName(item)}` }, ...byName.map(p => ({ value: p.id, label: label(p) }))]} />
                        </div>
                        {errors[group] && (
                            <p role="status" className={`${fieldErrorClass} flex items-center gap-1`}>
                                <AlertCircle size={14} className="shrink-0" aria-hidden="true" />{errors[group]}
                            </p>
                        )}
                    </>
                ))}
            </UploadRow>
        )
    }

    return (
        <>
            {uploads.length > 0 && (
                <section aria-label="Uploads" className="rounded-xl border theme-border theme-bg px-4 py-1">
                    <div className="flex items-center justify-between gap-3 min-h-11 border-b theme-border">
                        <h2 className={`${typeH2} theme-subtext-color`}>Uploads</h2>
                        {uploads.some(isFinished) && <Button variant="text" className="-mr-4" onClick={clearFinishedUploads}>Clear finished</Button>}
                    </div>
                    {asking.length > 0 && <ul className="divide-y divide-[var(--theme-border)]">{asking.map(row)}</ul>}
                    {moving.length > 0 && (
                        <ul aria-label="Sent files" tabIndex={0}
                            className={`divide-y divide-[var(--theme-border)] max-h-48 overflow-y-auto theme-scrollbar ${asking.length > 0 ? "border-t theme-border" : ""}`}>
                            {moving.map(row)}
                        </ul>
                    )}
                </section>
            )}
            {dragging && createPortal(
                <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/50 pointer-events-none">
                    <p className="rounded-2xl border-2 border-dashed theme-outline theme-bg theme-h1-color px-8 py-10 text-lg font-semibold text-center">
                        Drop drawings to add them
                    </p>
                </div>,
                document.body,
            )}
        </>
    )
}
