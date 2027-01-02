import { useCallback, useEffect, useRef, useState } from "react"
import { ChevronDown, ChevronRight, Download, Trash2, Upload } from "lucide-react"
import Button from "@/components/ui/Button"
import FileButton from "@/components/parts/FileButton"
import FileIcon from "@/components/parts/FileIcon"
import OpenDrawing from "@/components/parts/OpenDrawing"
import UploadRow from "@/components/parts/UploadRow"
import { confirmDialog } from "@/lib/confirmDialog"
import { deletePartFile, downloadUrl, fetchPart, makeMainFile, type Part, type PartFile, type PartWithTasks } from "@/lib/partsApi"
import { MONTHS, failMessage } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"
import { useFileDrop } from "@/lib/useFileDrop"
import { addUploads, formatSize, onUploaded, usePartsConfig, useUploads } from "@/lib/usePartUploads"
import { useRemovalFocus } from "@/lib/useRemovalFocus"
import { compactButtonClass, focusRing, waitingClass } from "@/lib/uiClasses"

function day(iso: string): string {
    const date = new Date(iso)
    const year = date.getFullYear() === new Date().getFullYear() ? "" : `, ${date.getFullYear()}`
    return `${MONTHS[date.getMonth()]} ${date.getDate()}${year}`
}

/** A part's files, asked for again whenever the part has changed since. */
function useFiles(part: Part, enabled: boolean) {
    const [detail, setDetail] = useState<PartWithTasks | null>(null)
    const [failed, setFailed] = useState(false)
    const [attempt, setAttempt] = useState(0)
    const held = useRef<PartWithTasks | null>(null)
    // Answers can land out of order: never go back to an older one.
    const take = useCallback((next: PartWithTasks) => {
        setFailed(false)
        if (held.current && held.current.updated_at > next.updated_at) return
        held.current = next
        setDetail(next)
    }, [])

    useEffect(() => onUploaded(next => { if (next.id === part.id) take(next) }), [part.id, take])
    useEffect(() => {
        if (!enabled) return
        setFailed(false)
        if (held.current?.updated_at === part.updated_at) return
        let current = true
        fetchPart(part.id).then(
            next => { if (current) take(next) },
            () => { if (current) setFailed(true) },
        )
        return () => { current = false }
    }, [part.id, part.updated_at, enabled, attempt, take])

    /** Takes a deleted file out without waiting to hear back, and returns the part as it now is. */
    const drop = useCallback((fileId: string) => {
        const have = held.current!
        const gone = have.files.find(f => f.id === fileId)
        let files = have.files.filter(f => f.id !== fileId)
        if (gone?.main) {
            // Newest main first, so the first of its kind that's left takes over.
            const heir = files.find(f => f.kind === gone.kind)
            files = files.map(f => f === heir ? { ...f, main: true } : f)
        }
        const pdf = files.find(f => f.kind === "pdf" && f.main)
        const next = { ...have, files, drawing: pdf ? { id: pdf.id, filename: pdf.filename, created_at: pdf.created_at } : null }
        take(next)
        return next
    }, [take])

    return { files: detail?.files ?? null, failed, take, drop, retry: () => setAttempt(n => n + 1) }
}

/**
 * The drawing, the other files, and adding to them. Goes at the top of a part's
 * details, and takes files dropped anywhere on them.
 */
export default function PartDrawings({ part, board }: { part: Part; board: PartBoard }) {
    const config = usePartsConfig()
    const enabled = !board.offline && !!config?.uploads_enabled
    const canChange = enabled && board.canEdit && !part.archived_at
    const { files, failed, take, drop, retry } = useFiles(part, enabled)
    const olderToggle = useRef<HTMLButtonElement>(null)
    const uploads = useUploads().filter(u => u.partId === part.id && u.state !== "done")
    const [older, setOlder] = useState(false)
    const [saving, setSaving] = useState(false)
    const busy = useRef(false)
    const { section, addButton, removing } = useRemovalFocus(files)

    const add = (chosen: File[]) => addUploads(chosen.map(file => ({ file, partId: part.id })), config!.max_file_bytes)
    const dragging = useFileDrop(canChange ? add : null, section)

    async function change(action: () => Promise<PartWithTasks>, fallback: string) {
        if (busy.current) return false
        busy.current = true
        let worked = false
        setSaving(true)
        board.setActionError(null)
        try {
            const next = await action()
            take(next)
            board.applyPart(next)
            worked = true
        } catch (err) {
            board.setActionError(failMessage(err, fallback))
        }
        busy.current = false
        setSaving(false)
        return worked
    }

    async function makeMain(file: PartFile, button: HTMLElement) {
        const worked = await change(() => makeMainFile(file.id), "Couldn't change the main drawing.")
        // The button leaves with its row.
        if (worked && (document.activeElement === button || document.activeElement === document.body)) olderToggle.current?.focus()
    }

    async function remove(file: PartFile, button: HTMLElement) {
        const next = file.main && files?.find(f => f.kind === file.kind && f.id !== file.id)
        const confirmed = await confirmDialog({
            title: file.kind === "pdf" ? "Remove this drawing?" : "Remove this file?",
            body: `${file.filename} will be deleted.${next ? ` ${next.filename} takes its place.` : ""}`,
            confirmLabel: "Remove",
            danger: true,
        })
        if (!confirmed) return
        const buttons = [...section.current?.querySelectorAll("[data-remove]") ?? []]
        removing(buttons.indexOf(button), button)
        await change(async () => {
            await deletePartFile(file.id).catch((err: { status?: number }) => {
                // Already gone is as good as removed.
                if (err.status !== 404) throw err
            })
            const left = drop(file.id)
            board.applyPart(left)
            // The removal worked, whatever happens to the look afterwards.
            return fetchPart(part.id).catch(() => {
                void board.refreshSilently()
                return left
            })
        }, "Couldn't remove the file.")
    }

    // From the part itself until the files are in, so the button is there at once.
    const drawing = files ? files.find(f => f.kind === "pdf" && f.main) ?? null : part.drawing
    const main = files?.filter(f => f.main && f.kind !== "pdf") ?? []
    const rest = files?.filter(f => !f.main) ?? []

    if (!enabled) return null
    const empty = !drawing && main.length === 0 && rest.length === 0 && uploads.length === 0 && !failed
    if (empty && !canChange) return null

    const removeButton = (file: PartFile) => canChange && (
        <Button variant="icon" data-remove aria-label={`Remove ${file.filename}`} aria-disabled={saving} className={`shrink-0 ${waitingClass}`}
            onClick={e => void remove(file, e.currentTarget)}>
            <Trash2 size={16} aria-hidden="true" />
        </Button>
    )
    const link = (file: PartFile, detail: string) => (
        // A new tab even for a download: in this one, a refusal would replace the app,
        // and leaving mid-upload brings up the browser's warning.
        <a href={downloadUrl(file.id)} target="_blank" rel="noopener"
            className={`flex-1 min-w-0 min-h-12 py-2 -ml-2 px-2 flex items-center gap-3 rounded-lg hover:bg-(--ag-grid-hover-bg) ${focusRing}`}>
            <FileIcon kind={file.kind} />
            <span className="flex-1 min-w-0 flex flex-col">
                <span className="text-sm theme-text-contrast wrap-anywhere">{file.filename}</span>
                <span className="text-xs theme-subtext-color">{detail}</span>
            </span>
            {file.kind !== "pdf" && <Download size={16} className="shrink-0 theme-subtext-color" aria-hidden="true" />}
        </a>
    )
    const mainPdf = files?.find(f => f.kind === "pdf" && f.main)

    return (
        <div ref={section} className={`flex flex-col gap-2 border-b theme-border pb-4 ${dragging ? "rounded-lg outline-2 outline-dashed outline-offset-4 outline-[var(--theme-text-contrast)]" : ""}`}>
            {drawing && (
                <div className="flex flex-col">
                    <OpenDrawing part={{ name: part.name, drawing }} wide />
                    <div className="flex items-center justify-between gap-3 min-h-8">
                        <span className="text-xs theme-subtext-color">Added {day(drawing.created_at)}</span>
                        {canChange && mainPdf && (
                            <button type="button" data-remove aria-label={`Remove ${mainPdf.filename}`} aria-disabled={saving}
                                className={`${compactButtonClass} -mr-3 theme-subtext-color ${waitingClass}`}
                                onClick={e => void remove(mainPdf, e.currentTarget)}>
                                Remove
                            </button>
                        )}
                    </div>
                </div>
            )}

            {main.length > 0 && (
                <ul aria-label="Files" className="divide-y divide-[var(--theme-border)]">
                    {main.map(file => (
                        <li key={file.id} className="flex items-center gap-1">
                            {link(file, `${file.kind.toUpperCase()}, ${formatSize(file.size_bytes)}`)}
                            {removeButton(file)}
                        </li>
                    ))}
                </ul>
            )}

            {failed && (
                <div className="flex flex-wrap items-center gap-2 text-sm theme-subtext-color">
                    Couldn't load the files.
                    <Button variant="text" onClick={retry}>Try again</Button>
                </div>
            )}

            {uploads.length > 0 && (
                <ul aria-label="Uploads" className="divide-y divide-[var(--theme-border)]">
                    {uploads.map(item => <UploadRow key={item.key} item={item} />)}
                </ul>
            )}

            {canChange && (
                <FileButton ref={addButton} onFiles={add} className="w-full">
                    <Upload size={16} aria-hidden="true" />{drawing ? "Replace drawing" : "Add drawing"}
                </FileButton>
            )}

            {rest.length > 0 && (
                <div className="flex flex-col">
                    <button ref={olderToggle} type="button" aria-expanded={older} onClick={() => setOlder(v => !v)}
                        className={`self-start flex items-center gap-1 min-h-11 -mb-2 rounded-lg text-sm font-semibold theme-subtext-color cursor-pointer ${focusRing}`}>
                        {older ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                        Older drawings ({rest.length})
                    </button>
                    {older && (
                        <ul aria-label="Older drawings" className="divide-y divide-[var(--theme-border)] mt-2">
                            {rest.map(file => (
                                // The actions go underneath, so a long name has the row's width.
                                <li key={file.id} className="flex flex-col">
                                    {link(file, [day(file.created_at), file.uploaded_by_name].filter(Boolean).join(" · "))}
                                    {canChange && (
                                        <div className="flex items-center justify-between gap-2 pb-1">
                                            <button type="button" aria-label={`Make ${file.filename} from ${day(file.created_at)} main`} aria-disabled={saving}
                                                className={`${compactButtonClass} border theme-outline theme-text-contrast ${waitingClass}`}
                                                onClick={e => void makeMain(file, e.currentTarget)}>
                                                Make main
                                            </button>
                                            {removeButton(file)}
                                        </div>
                                    )}
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
        </div>
    )
}
