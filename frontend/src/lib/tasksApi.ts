// Typed client for the `/tasks` router. Mirrors the fetch idiom in
// `@/lib/eventApi.ts` (VITE_BACKEND_URL base, `credentials: "include"`), but
// adds write methods and readable-error surfacing (see TASKS_CONTRACT.md): a
// failed request throws an `Error` whose `message` is the backend's `detail`
// string when present (e.g. the 403 from marking your own task reviewed) and
// carries the HTTP status as `.status` for callers that want to branch on it.

const API = import.meta.env.VITE_BACKEND_URL

/** "critical" ("Perish if not done") ranks above high; only the authority
 *  set (`tasks.assign`) may set or clear it -- the backend 403s otherwise. */
export type TaskPriority = "critical" | "high" | "med" | "low"
export type TaskStatus = "todo" | "doing" | "review" | "done"

export const PRIORITY_LABEL: Record<TaskPriority, string> = { critical: "Perish if not done", high: "High", med: "Medium", low: "Low" }
export const STATUS_LABEL: Record<TaskStatus, string> = {
    todo: "To do",
    doing: "In progress",
    review: "Needs review",
    done: "Done",
}

export interface Task {
    id: string
    title: string
    area: string
    bucket: string
    priority: TaskPriority
    status: TaskStatus
    assignee_id: string | null
    assignee_name: string | null
    assignee_picture: string | null
    due_date: string | null // "YYYY-MM-DD"
    event_key: string | null // linked event hub, e.g. "2026cass"
    created_by: string
    created_by_name: string | null
    finished_by: string | null
    finished_by_name: string | null
    reviewed_by: string | null
    reviewed_by_name: string | null
    created_at: string
    updated_at: string
    contributors: Person[]
    note_count: number
    /** Linked parts, archived ones left out, and how many of them are made or installed. */
    part_count: number
    parts_made_count: number
    /** Whether the task shows a Parts section. Always true while parts are linked. */
    uses_parts: boolean
}

export interface Person {
    id: string
    display_name: string
    /** Profile picture. Task contributors carry it; the `/tasks/people` picker list doesn't. */
    picture?: string | null
}

export interface TaskNote {
    id: string
    task_id: string
    author_id: string | null
    author_name: string | null
    author_picture: string | null
    body: string
    created_at: string
}

export interface CreateTaskInput {
    title: string
    bucket: string
    area?: string
    priority?: TaskPriority
    due_date?: string | null
    assignee_id?: string | null
    event_key?: string | null
    /** Parts to link from the start. The task isn't created if one is gone or archived. */
    part_ids?: string[]
    uses_parts?: boolean
}

/** PATCH body — a subset of the editable fields. `status` excludes "done":
 *  the backend only reaches it through the review endpoint. */
export interface UpdateTaskInput {
    title?: string
    area?: string
    bucket?: string
    priority?: TaskPriority
    status?: Exclude<TaskStatus, "done">
    assignee_id?: string | null
    due_date?: string | null
    /** Link to (or, with null, unlink from) an event hub. Creator or authority set. */
    event_key?: string | null
    /** Refused (409) when turned off while parts are linked. */
    uses_parts?: boolean
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${API}${path}`, {
        credentials: "include",
        headers: init?.body ? { "Content-Type": "application/json" } : undefined,
        ...init,
    })
    if (!res.ok) {
        const data = await res.json().catch(() => null) as { detail?: unknown; id?: unknown } | null
        // A validation 422 sends a list, which is not something to show a person.
        const detail = typeof data?.detail === "string" ? data.detail : `HTTP ${res.status}`
        // Some conflicts name the record that's in the way.
        throw Object.assign(new Error(detail), { status: res.status, id: typeof data?.id === "string" ? data.id : undefined })
    }
    if (res.status === 204) return undefined as T
    return res.json() as Promise<T>
}

/** Window event: tasks changed by something that can no longer tell the open task board itself. */
export const TASKS_CHANGED = "tasks-changed"

/** Every task, or only those linked to `eventKey`. */
export function fetchTasks(eventKey?: string): Promise<Task[]> {
    return apiFetch<Task[]>(eventKey ? `/tasks?event_key=${encodeURIComponent(eventKey)}` : "/tasks")
}

/** Names + ids only (never emails) — any authed user, unlike leads-only `/members`. */
export function fetchPeople(): Promise<Person[]> {
    return apiFetch<Person[]>("/tasks/people")
}

export function createTask(input: CreateTaskInput): Promise<Task> {
    return apiFetch<Task>("/tasks", { method: "POST", body: JSON.stringify(input) })
}

export function updateTask(id: string, patch: UpdateTaskInput): Promise<Task> {
    return apiFetch<Task>(`/tasks/${id}`, { method: "PATCH", body: JSON.stringify(patch) })
}

/** Any authed user may claim any unassigned task; 409 if it's already taken. */
export function claimTask(id: string): Promise<Task> {
    return apiFetch<Task>(`/tasks/${id}/claim`, { method: "POST" })
}

/** Adds a contributor; 400 if unassigned or done, 409 if that person is the assignee.
 *  Omit `userId` to add the caller; adding someone else requires the authority set. */
export function addContributor(id: string, userId?: string): Promise<Task> {
    return apiFetch<Task>(`/tasks/${id}/contributors`, {
        method: "POST",
        ...(userId ? { body: JSON.stringify({ user_id: userId }) } : {}),
    })
}

/** Removes a contributor. Removing someone other than the caller requires the authority set. */
export function removeContributor(id: string, userId: string): Promise<Task> {
    return apiFetch<Task>(`/tasks/${id}/contributors/${userId}`, { method: "DELETE" })
}

/** The caller leaves the task's contributor list. */
export function leaveTask(id: string): Promise<Task> {
    return removeContributor(id, "me")
}

/** Anyone except `finished_by` may mark a `review` task `done`. */
export function reviewTask(id: string): Promise<Task> {
    return apiFetch<Task>(`/tasks/${id}/review`, { method: "POST" })
}

/** Authority set or creator only — sends a `done` task back to `review`. */
export function unreviewTask(id: string): Promise<Task> {
    return apiFetch<Task>(`/tasks/${id}/unreview`, { method: "POST" })
}

export function deleteTask(id: string): Promise<void> {
    return apiFetch<void>(`/tasks/${id}`, { method: "DELETE" })
}

/** Oldest first. */
export function fetchNotes(taskId: string): Promise<TaskNote[]> {
    return apiFetch<TaskNote[]>(`/tasks/${taskId}/notes`)
}

/** 400 if `body` is blank or over 2000 characters. */
export function addNote(taskId: string, body: string): Promise<TaskNote> {
    return apiFetch<TaskNote>(`/tasks/${taskId}/notes`, { method: "POST", body: JSON.stringify({ body }) })
}

/** Allowed for the note's author or the authority set; 403 otherwise. */
export function deleteNote(taskId: string, noteId: string): Promise<void> {
    return apiFetch<void>(`/tasks/${taskId}/notes/${noteId}`, { method: "DELETE" })
}
