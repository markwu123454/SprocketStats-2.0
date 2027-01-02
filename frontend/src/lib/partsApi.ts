// Typed client for the `/parts` router and a task's parts, in the style of `tasksApi.ts`.

import { apiFetch, type TaskStatus } from "@/lib/tasksApi"

export type PartStage = "design" | "ready" | "making" | "made" | "installed"
export type PartProcess = "cnc_router" | "mill" | "lathe" | "laser" | "print_3d" | "manual" | "other"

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
    /** Its spares on the shelf, if there is an item for them. */
    inventory?: { id: string; quantity: number } | null
    /** The main PDF, or null. */
    drawing: { id: string; filename: string; created_at: string } | null
    archived_at: string | null
    created_at: string
    updated_at: string
}

export type FileKind = "pdf" | "dxf" | "step"

export interface PartFile {
    id: string
    kind: FileKind
    filename: string
    size_bytes: number
    /** The one of its kind that counts. */
    main: boolean
    uploaded_by_name: string | null
    created_at: string
}

/** What GET /parts/{id} adds to a part. */
export interface PartWithTasks extends Part {
    tasks: { id: string; title: string; status: TaskStatus }[]
    /** The one made main last comes first. */
    files: PartFile[]
}

export interface PartsConfig {
    uploads_enabled: boolean
    max_file_bytes: number
}

/** Where to send one file's bytes. */
export interface UploadTicket {
    file_id: string
    upload_url: string
    headers: Record<string, string>
    /** Seconds the URL works for. */
    expires_in: number
}

export interface CreatePartInput {
    name: string
    part_number?: string | null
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
}

export const NO_FILTERS: PartFilters = { query: "", stage: "", process: "", subsystem: "" }

export function filterParts(parts: Part[], f: PartFilters): Part[] {
    const q = f.query.trim().toLowerCase()
    return parts.filter(p =>
        (!q || p.name.toLowerCase().includes(q) || (p.part_number ?? "").toLowerCase().includes(q)) &&
        (!f.stage || p.stage === f.stage) &&
        (!f.process || (p.process ?? "none") === f.process) &&
        (!f.subsystem || p.subsystem === f.subsystem))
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

export function fetchPartsConfig(): Promise<PartsConfig> {
    return apiFetch<PartsConfig>("/parts/config")
}

export function createUpload(partId: string, file: { filename: string; size_bytes: number }): Promise<UploadTicket> {
    return post<UploadTicket>(`/parts/${partId}/files`, file)
}

/** Has the server check what arrived and make it the main one. Safe to repeat. */
export function confirmUpload(fileId: string): Promise<PartWithTasks> {
    return post<PartWithTasks>(`/parts/files/${fileId}/confirm`)
}

export function makeMainFile(fileId: string): Promise<PartWithTasks> {
    return post<PartWithTasks>(`/parts/files/${fileId}/main`)
}

export function deletePartFile(fileId: string): Promise<void> {
    return apiFetch<void>(`/parts/files/${fileId}`, { method: "DELETE" })
}

/** A plain link: the server redirects to a short-lived address. */
export function downloadUrl(fileId: string): string {
    return `${import.meta.env.VITE_BACKEND_URL}/parts/files/${fileId}/download`
}

/**
 * Sends a file straight to storage and resolves with the status it answered.
 * XMLHttpRequest because fetch reports no upload progress, and no credentials:
 * the URL is its own permission.
 */
export function putUpload(
    url: string, headers: Record<string, string>, body: Blob, onProgress: (fraction: number) => void, signal: AbortSignal,
): Promise<number> {
    return new Promise((resolve, reject) => {
        const failed = () => reject(new Error("The upload didn't get through."))
        if (signal.aborted) return failed()
        const xhr = new XMLHttpRequest()
        xhr.open("PUT", url)
        for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value)
        xhr.upload.onprogress = e => { if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total) }
        xhr.onload = () => resolve(xhr.status)
        xhr.onerror = failed
        xhr.onabort = failed
        signal.addEventListener("abort", () => xhr.abort(), { once: true })
        xhr.send(body)
    })
}
