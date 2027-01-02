import type { Part } from "@/lib/partsApi"

// A revision on the end of a file name: "_B", "-b", " C", " rev 2", "_RevA".
// A lone digit is left alone: "-1" is more often part of a number.
const ENDING = /(?:[ _-]+rev(?:[ ._-]+[a-z0-9]{1,3}|[a-z0-9])|[ _-]+[a-z])$/i

export interface DrawingMatch {
    part: Part | null
    /** The file name without its extension and ending: what a new part would be called. */
    name: string
}

export function stemOf(filename: string): string {
    const dot = filename.lastIndexOf(".")
    return (dot > 0 ? filename.slice(0, dot) : filename).trim()
}

/** The live part a file is for, going by its name: a part number first, then a part's name. */
export function matchDrawing(filename: string, parts: Part[]): DrawingMatch {
    const stem = stemOf(filename)
    const name = stem.replace(ENDING, "").trim() || stem
    const tries = [stem, name].map(t => t.toLowerCase())
    for (const field of ["part_number", "name"] as const) {
        for (const wanted of tries) {
            const among = parts.filter(p => p[field]?.trim().toLowerCase() === wanted)
            if (among.length === 0) continue
            // The newest season's; two in that one is a question for a person.
            const newest = Math.max(...among.map(p => p.season))
            const current = among.filter(p => p.season === newest)
            return { part: current.length === 1 ? current[0] : null, name }
        }
    }
    return { part: null, name }
}
