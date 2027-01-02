// Typed client for the `/parts` router and a task's parts, in the style of `tasksApi.ts`.

import { apiFetch, type TaskStatus } from "@/lib/tasksApi"

export type PartStage = "design" | "ready" | "making" | "made" | "installed"
export type PartProcess = "cnc_router" | "mill" | "lathe" | "laser" | "print_3d" | "sheet_metal" | "manual" | "other"

/** The order a part moves through. */
export const STAGES: PartStage[] = ["design", "ready", "making", "made", "installed"]
export const STAGE_LABEL: Record<PartStage, string> = {
    design: "In design",
    ready: "Ready to make",
    making: "Making",
    made: "Made",
    installed: "Installed",
}
export const PROCESS_LABEL: Record<PartProcess, string> = {
    cnc_router: "CNC router",
    mill: "Mill",
    lathe: "Lathe",
    laser: "Laser",
    print_3d: "3D print",
    sheet_metal: "Sheet metal",
    manual: "Hand tools",
    other: "Other",
}

export interface Part {
    id: string
    part_number: string | null
    name: string
    season: number
    subsystem: string // "General" when none was given
    material: string | null
    process: PartProcess | null
    notes: string | null
    qty_needed: number
    qty_made: number
    stage: PartStage
    source: "manual" | "solidworks"
    created_by: string | null
    created_by_name: string | null
    task_count: number
    archived_at: string | null
    created_at: string
    updated_at: string
}

export interface PartWithTasks extends Part {
    tasks: { id: string; title: string; status: TaskStatus }[]
}

export interface CreatePartInput {
    name: string
    part_number?: string | null
    season?: number
    subsystem?: string | null
    material?: string | null
    process?: PartProcess | null
    notes?: string | null
    qty_needed?: number
}

/** Only the fields sent are changed. */
export type UpdatePartInput = Partial<CreatePartInput>

export interface ProgressChange {
    stage?: PartStage
    qty_made?: number
}

export interface PartFilters {
    query: string
    stage: PartStage | ""
    /** "none" = parts with no process. */
    process: PartProcess | "none" | ""
    subsystem: string
    season: string
}

export const NO_FILTERS: PartFilters = { query: "", stage: "", process: "", subsystem: "", season: "" }

export function filterParts(parts: Part[], f: PartFilters): Part[] {
    const q = f.query.trim().toLowerCase()
    return parts.filter(p =>
        (!q || p.name.toLowerCase().includes(q) || (p.part_number ?? "").toLowerCase().includes(q)) &&
        (!f.stage || p.stage === f.stage) &&
        (!f.process || (p.process ?? "none") === f.process) &&
        (!f.subsystem || p.subsystem === f.subsystem) &&
        (!f.season || String(p.season) === f.season))
}

export function isPartDone(part: Pick<Part, "stage">): boolean {
    return part.stage === "made" || part.stage === "installed"
}

/** "3473-27-101 · Drivetrain · Mill": what a row says under the name. Only what the part has. */
export function partLine(part: Part): string {
    return [
        part.part_number,
        part.subsystem === "General" ? null : part.subsystem,
        part.process ? PROCESS_LABEL[part.process] : null,
    ].filter(Boolean).join(" · ")
}

/** "1 of 4 made", or null when the count says nothing: still in design, or a single part not yet made. */
export function madeCount(part: Part): string | null {
    if (part.stage === "design" || (part.qty_needed <= 1 && part.qty_made === 0)) return null
    return `${part.qty_made} of ${part.qty_needed} made`
}

const post = <T>(path: string, body?: unknown) =>
    apiFetch<T>(path, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) })

/** Live parts, newest first; `archived` lists the archived ones instead. */
export function fetchParts(archived = false): Promise<Part[]> {
    return apiFetch<Part[]>(archived ? "/parts?archived=true" : "/parts")
}

/** One part, archived or not, with the tasks it's linked to. */
export function fetchPart(id: string): Promise<PartWithTasks> {
    return apiFetch<PartWithTasks>(`/parts/${encodeURIComponent(id)}`)
}

export function createPart(input: CreatePartInput): Promise<Part> {
    return post<Part>("/parts", input)
}

export function updatePart(id: string, patch: UpdatePartInput): Promise<Part> {
    return apiFetch<Part>(`/parts/${id}`, { method: "PATCH", body: JSON.stringify(patch) })
}

/** 409 when the part is no longer at `expectedStage`. */
export function progressPart(id: string, expectedStage: PartStage, change: ProgressChange): Promise<Part> {
    return post<Part>(`/parts/${id}/progress`, { expected_stage: expectedStage, ...change })
}

export function archivePart(id: string): Promise<Part> {
    return post<Part>(`/parts/${id}/archive`)
}

export function restorePart(id: string): Promise<Part> {
    return post<Part>(`/parts/${id}/restore`)
}

/** A task's parts, oldest link first. */
export function fetchTaskParts(taskId: string): Promise<Part[]> {
    return apiFetch<Part[]>(`/tasks/${taskId}/parts`)
}

/** Links up to 50 parts, all or none, and returns all the task's parts. */
export function linkTaskParts(taskId: string, partIds: string[]): Promise<Part[]> {
    return post<Part[]>(`/tasks/${taskId}/parts`, { part_ids: partIds })
}

export function unlinkTaskPart(taskId: string, partId: string): Promise<void> {
    return apiFetch<void>(`/tasks/${taskId}/parts/${partId}`, { method: "DELETE" })
}
