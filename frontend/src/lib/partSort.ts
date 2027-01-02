// The orders the Parts list can be in, and the headings some of them group it under.

import { PROCESS_LABEL, STAGES, STAGE_LABEL, type Part } from "@/lib/partsApi"

export type PartSort = "newest" | "updated" | "name" | "number" | "stage" | "subsystem" | "process"

export const PART_SORTS: { value: PartSort; label: string }[] = [
    { value: "newest", label: "Newest" },
    { value: "updated", label: "Recently changed" },
    { value: "name", label: "Name" },
    { value: "number", label: "Part number" },
    { value: "stage", label: "Stage" },
    { value: "subsystem", label: "Subsystem" },
    { value: "process", label: "Process" },
]

/** A stored choice, or Newest for anything this version doesn't know. */
export function asPartSort(value: unknown): PartSort {
    return PART_SORTS.find(s => s.value === value)?.value ?? "newest"
}

// The way people read: case doesn't count, and "Plate 2" comes before "Plate 10".
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
const text = (a: string, b: string) => collator.compare(a, b)

/** Text order, with parts that have no value last. */
const optional = (a: string | null, b: string | null) =>
    a === null || b === null ? Number(a === null) - Number(b === null) : text(a, b)

// "General" is what a part gets when no subsystem was given.
const subsystemOf = (p: Part) => p.subsystem === "General" ? null : p.subsystem
// "Arm 1" and "Arm 01" read the same but are two headings, so each must stay together.
const exact = (a: string, b: string) => Number(a > b) - Number(a < b)
const processOf = (p: Part) => p.process ? PROCESS_LABEL[p.process] : null

const ORDER: Record<PartSort, (a: Part, b: Part) => number> = {
    newest: (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
    updated: (a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at),
    name: () => 0,
    number: (a, b) => optional(a.part_number, b.part_number),
    stage: (a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage),
    subsystem: (a, b) => optional(subsystemOf(a), subsystemOf(b)) || exact(a.subsystem, b.subsystem),
    process: (a, b) => optional(processOf(a), processOf(b)),
}

/** A sorted copy. Ties go by name, then id, so rows never swap on a refresh. */
export function sortParts(parts: Part[], sort: PartSort): Part[] {
    return [...parts].sort((a, b) => ORDER[sort](a, b) || text(a.name, b.name) || a.id.localeCompare(b.id))
}

export interface PartGroup {
    key: string
    /** Null for the sorts that are one plain list. */
    heading: string | null
    parts: Part[]
}

const HEADING: Partial<Record<PartSort, (p: Part) => string>> = {
    stage: p => STAGE_LABEL[p.stage],
    subsystem: p => p.subsystem,
    process: p => processOf(p) ?? "No process",
}

/** The list as it's shown: sorted, and split under headings where the sort has them. */
export function groupParts(parts: Part[], sort: PartSort): PartGroup[] {
    const heading = HEADING[sort]
    const groups: PartGroup[] = []
    for (const part of sortParts(parts, sort)) {
        const name = heading?.(part) ?? null
        const last = groups[groups.length - 1]
        if (last && last.heading === name) last.parts.push(part)
        else groups.push({ key: name ?? "all", heading: name, parts: [part] })
    }
    return groups
}
