import { useRef, type Ref } from "react"
import Button, { type ButtonProps } from "@/components/ui/Button"
import { ACCEPTED_FILES } from "@/lib/usePartUploads"
import { compactButtonClass } from "@/lib/uiClasses"

/** A button that opens the phone's or computer's file picker for drawings. */
export default function FileButton({ onFiles, ref, compact = false, ...button }: Omit<ButtonProps, "ref" | "onClick"> & {
    onFiles: (files: File[]) => void
    ref?: Ref<HTMLButtonElement>
    /** The small button used inside a list or section. */
    compact?: boolean
}) {
    const input = useRef<HTMLInputElement>(null)
    return (
        <>
            <input ref={input} type="file" multiple accept={ACCEPTED_FILES} className="hidden" aria-label="Drawing files"
                onChange={e => {
                    const files = [...e.target.files ?? []]
                    // So the same file can be chosen again.
                    e.target.value = ""
                    if (files.length > 0) onFiles(files)
                }} />
            {compact ? (
                <button ref={ref} type="button" disabled={button.disabled} aria-label={button["aria-label"]} onClick={() => input.current?.click()}
                    className={`${compactButtonClass} border theme-outline theme-text-contrast hover:bg-(--ag-grid-selected-bg) ${button.className ?? ""}`}>{button.children}</button>
            ) : <Button ref={ref} variant="outlined" {...button} onClick={() => input.current?.click()} />}
        </>
    )
}
