import { FileText } from "lucide-react"
import { useIsOffline } from "@/contexts/authContext"
import { downloadUrl, type Part } from "@/lib/partsApi"
import { focusRing } from "@/lib/uiClasses"
import { usePartsConfig } from "@/lib/usePartUploads"

// The accent, faintly: light enough that its own colour still reads on it in every theme.
const TINT = { background: "color-mix(in oklab, var(--theme-text-contrast) 12%, transparent)" }

/**
 * One tap to a part's drawing. Nothing when it has none, or it can't be opened:
 * offline, or a server without file storage. `wide` spans a part's details;
 * otherwise it's a small tile to sit beside a row, never inside its button.
 */
export default function OpenDrawing({ part, wide = false, className = "" }: {
    part: Pick<Part, "name" | "drawing">
    wide?: boolean
    className?: string
}) {
    const offline = useIsOffline()
    const config = usePartsConfig()
    if (!part.drawing || offline || !config?.uploads_enabled) return null
    const shape = wide
        ? "w-full min-h-12 px-4 flex items-center justify-center gap-2 text-sm"
        : "shrink-0 w-16 min-h-12 px-1 flex flex-col items-center justify-center gap-0.5 text-[11px]"
    return (
        <a href={downloadUrl(part.drawing.id)} target="_blank" rel="noopener" data-drawing={wide ? undefined : true}
            aria-label={wide ? undefined : `Open drawing for ${part.name}`}
            className={`${shape} rounded-lg border-2 border-[var(--theme-text-contrast)] font-semibold theme-text-contrast hover:opacity-90 active:opacity-70 ${focusRing} ${className}`}
            style={TINT}>
            <FileText size={wide ? 18 : 16} aria-hidden="true" />
            {wide ? "Open drawing" : "Drawing"}
        </a>
    )
}
