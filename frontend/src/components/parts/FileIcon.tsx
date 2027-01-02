import { Box, DraftingCompass, File, FileText } from "lucide-react"
import type { FileKind } from "@/lib/partsApi"

const ICONS = { pdf: FileText, dxf: DraftingCompass, step: Box }

/** What kind of drawing a file row holds; a plain page for anything else. */
export default function FileIcon({ kind }: { kind: FileKind | null }) {
    const Icon = kind ? ICONS[kind] : File
    return <Icon size={16} className="shrink-0 theme-subtext-color" aria-hidden="true" />
}
