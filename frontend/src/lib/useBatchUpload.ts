import { matchDrawing } from "@/lib/drawingNames"
import type { PartBoard } from "@/lib/usePartBoard"
import { addUploads, usePartsConfig } from "@/lib/usePartUploads"

/** Sends each file to the part its name says, or null when this person can't add drawings now. */
export function useBatchUpload(board: PartBoard): ((files: File[]) => void) | null {
    const config = usePartsConfig()
    // Names can't be matched until the parts are in.
    if (!config?.uploads_enabled || !board.canEdit || board.loading || board.loadError) return null
    return files => addUploads(files.map(file => {
        const { part, name } = matchDrawing(file.name, board.parts)
        return { file, partId: part?.id ?? null, batch: true, guess: name }
    }), config.max_file_bytes)
}
