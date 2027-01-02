import { AlertCircle, Check, X } from "lucide-react"
import type { ReactNode } from "react"
import Button from "@/components/ui/Button"
import FileIcon from "@/components/parts/FileIcon"
import { fileKind, removeUpload, retryUpload, type UploadItem } from "@/lib/usePartUploads"
import { fieldErrorClass } from "@/lib/uiClasses"

/** One file on its way up: its name, how far it has got in words, and what can be done about it. */
export default function UploadRow({ item, note, children }: {
    item: UploadItem
    /** Where it's going. */
    note?: string
    children?: ReactNode
}) {
    const name = item.file.name
    const percent = Math.round(item.progress * 100)
    const status = item.state === "queued" ? "Waiting"
        : item.state === "uploading" ? (percent < 100 ? `Uploading, ${percent}%` : "Checking")
        : item.state === "done" ? "Done" : null
    const failed = item.state === "failed"
    return (
        <li aria-label={name} className="py-2 flex flex-col gap-1">
            <div className="flex items-center gap-3 min-h-11">
                <FileIcon kind={fileKind(name)} />
                <div className="flex-1 min-w-0 flex flex-col">
                    <span className="text-sm theme-text-contrast wrap-anywhere">{name}</span>
                    {note && <span className="text-xs theme-subtext-color break-words">{note}</span>}
                </div>
                {status && (
                    <span className="shrink-0 flex items-center gap-1 text-xs theme-subtext-color whitespace-nowrap">
                        {item.state === "done" && <Check size={14} aria-hidden="true" />}{status}
                    </span>
                )}
                {item.state !== "done" && !item.checking && (
                    <Button variant="icon" className="shrink-0 -mx-2" aria-label={failed || item.state === "unmatched" ? `Remove ${name}` : `Cancel upload of ${name}`}
                        onClick={() => removeUpload(item.key)}><X size={16} aria-hidden="true" /></Button>
                )}
            </div>
            {item.state === "uploading" && (
                <div role="progressbar" aria-label={`Uploading ${name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
                    className="h-1.5 rounded-full overflow-hidden bg-[var(--theme-border)]">
                    <div className="h-full bg-[var(--theme-text-contrast)]" style={{ width: `${percent}%` }} />
                </div>
            )}
            {failed && (
                <div className="flex items-center justify-between gap-3">
                    <p role="status" className={`${fieldErrorClass} flex items-center gap-1 min-w-0`}>
                        <AlertCircle size={14} className="shrink-0" aria-hidden="true" />{item.error}
                    </p>
                    {item.retryable && <Button variant="outlined" className="shrink-0" aria-label={`Retry ${name}`} onClick={() => retryUpload(item.key)}>Retry</Button>}
                </div>
            )}
            {children}
        </li>
    )
}
