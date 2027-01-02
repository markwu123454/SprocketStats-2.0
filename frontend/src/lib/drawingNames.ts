import type { Part } from "@/lib/partsApi"

// A revision on the end of a file name: "_B", "-b", " C", " rev 2", "_RevA".
// A lone digit is left alone: "-1" is more often part of a number. So are L and R:
// a left and a right are two parts.
const ENDING = /(?:[ _-]+rev(?:[ ._-]+[a-z0-9]{1,3}|[a-z0-9])|[ _-]+[a-kmnopqs-z])$/i

export interface DrawingMatch {
    part: Part | null
    /** The file name without its extension and ending: what a new part would be called. */
    name: string
}

export function stemOf(filename: string): string {
    const dot = filename.lastIndexOf(".")
    return (dot > 0 ? filename.slice(0, dot) : filename).trim()
}

/** A part number as the team writes them: groups of digits joined by dashes. */
const NUMBER = /^\d+(-\d+)+$/
/** The number to save a part named after a file under, so the next file finds it. */
export const numberFrom = (name: string) => NUMBER.test(name) ? name : null

/** Some part goes by this file's name, even if which one isn't clear. */
export function isNamed(filename: string, parts: Part[]): boolean {
    const stem = stemOf(filename)
    const tries = [stem, stem.replace(ENDING, "").trim()].map(t => t.toLowerCase()).filter(Boolean)
    return parts.some(p => [p.part_number, p.name].some(v => !!v && tries.includes(v.trim().toLowerCase())))
}

/** The live part a file is for, going by its name: a part number first, then a part's name. */
export function matchDrawing(filename: string, parts: Part[], wholeNameOnly = false): DrawingMatch {
    const stem = stemOf(filename)
    const name = stem.replace(ENDING, "").trim() || stem
    const tries = (wholeNameOnly ? [stem] : [stem, name]).map(t => t.toLowerCase())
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
