// Uploading drawings. There is one queue for the whole app, so closing what the
// files were chosen in doesn't stop them. A file goes up in three steps
// (reserve, PUT to storage, confirm), and a retry picks up at the step that failed.

import { useEffect, useSyncExternalStore } from "react"
import { useIsOffline } from "@/contexts/authContext"
import { stemOf } from "@/lib/drawingNames"
import {
    confirmUpload, createUpload, deletePartFile, fetchPartsConfig, makeMainFile, putUpload,
    type FileKind, type PartWithTasks, type PartsConfig, type UploadTicket,
} from "@/lib/partsApi"
import { failMessage } from "@/lib/taskFormat"

export const ACCEPTED_FILES = ".pdf,.dxf,.step,.stp"
const AT_ONCE = 3
const FAILED = "Upload failed. Check your connection and try again."
const KINDS: Record<string, FileKind> = { pdf: "pdf", dxf: "dxf", step: "step", stp: "step" }

export function fileKind(name: string): FileKind | null {
    const dot = name.lastIndexOf(".")
    return dot < 0 ? null : KINDS[name.slice(dot + 1).toLowerCase()] ?? null
}

/** Why a chosen file can't be sent, or null when it can. */
export function fileProblem(file: { name: string; size: number }, maxBytes: number): string | null {
    if (!fileKind(file.name)) return "Not a PDF, DXF or STEP file."
    if (file.size === 0) return "The file is empty."
    if (file.size > maxBytes) return `Over the ${formatSize(maxBytes)} limit.`
    return null
}

export function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
    return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`
}

// ── Whether the server takes uploads ─────────────────────────────

let config: PartsConfig | null = null
let asking: Promise<PartsConfig> | null = null
let later: ReturnType<typeof setTimeout> | undefined
const waiting = new Set<() => void>()
const RETRY_CONFIG_MS = 30_000

function ask() {
    if (config || asking) return
    clearTimeout(later)
    const mine = asking = fetchPartsConfig()
    mine.then(
        c => {
            if (asking !== mine) return
            config = c
            waiting.forEach(l => l())
        },
        () => {
            if (asking !== mine) return
            asking = null
            if (waiting.size > 0) later = setTimeout(ask, RETRY_CONFIG_MS)
        },
    )
}

// Shared, so one answer reaches every button already on screen.
function watchConfig(listener: () => void) {
    waiting.add(listener)
    window.addEventListener("online", ask)
    document.addEventListener("visibilitychange", ask)
    return () => {
        waiting.delete(listener)
        if (waiting.size > 0) return
        clearTimeout(later)
        window.removeEventListener("online", ask)
        document.removeEventListener("visibilitychange", ask)
    }
}

/**
 * Asked until it answers: on mounting, when the connection returns, and a while
 * after a failure. Null until then: treat that as no uploads.
 */
export function usePartsConfig(): PartsConfig | null {
    const offline = useIsOffline()
    useEffect(() => { if (!offline) ask() }, [offline])
    return useSyncExternalStore(watchConfig, () => config)
}

// ── The queue ────────────────────────────────────────────────────

/** "unmatched" waits for someone to say which part it belongs to. */
export type UploadState = "unmatched" | "queued" | "uploading" | "done" | "failed"

export interface UploadItem {
    key: string
    file: File
    partId: string | null
    /** Added by file name, many at once: it stays listed when done. */
    batch: boolean
    /** For an unmatched file, what the part looks to be called. */
    guess: string
    state: UploadState
    /** Bytes sent, from 0 to 1. */
    progress: number
    /** The server is checking it: too late to cancel. */
    checking: boolean
    /** Words for the row, when failed. */
    error: string | null
    /** False when sending the same file again can't work. */
    retryable: boolean
}

export interface NewUpload {
    file: File
    partId: string | null
    batch?: boolean
    guess?: string
}

interface Job {
    item: UploadItem
    /** The order it was added in. */
    seq: number
    ticket: (UploadTicket & { expires: number }) | null
    /** The bytes are in storage; only the check is left. */
    sent: boolean
    stop: AbortController
}

let jobs: Job[] = []
let snapshot: UploadItem[] = []
let made = 0
// The last added file of each lane to have gone up.
const latest = new Map<string, { seq: number; fileId: string }>()
let owner: string | null = null
const listeners = new Set<() => void>()
const finished = new Set<(part: PartWithTasks) => void>()

const statusOf = (err: unknown) => (err as { status?: number }).status
/** Frees the place a file that never arrived holds on its part. */
const release = (fileId: string) => { void deletePartFile(fileId)?.catch(() => undefined) }
const busy = (item: UploadItem) => item.state === "queued" || item.state === "uploading"
// Closing the tab would stop the uploads, so the browser asks.
const hold = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = "" }

function emit() {
    snapshot = jobs.map(j => j.item)
    if (snapshot.some(busy)) window.addEventListener("beforeunload", hold)
    else window.removeEventListener("beforeunload", hold)
    listeners.forEach(l => l())
}

function change(job: Job, patch: Partial<UploadItem>) {
    job.item = { ...job.item, ...patch }
    emit()
}

async function run(job: Job) {
    const { signal } = job.stop
    const { file } = job.item
    const partId = job.item.partId!
    let confirming = false
    try {
        if (job.ticket && !job.sent && job.ticket.expires < Date.now() + 30_000) {
            release(job.ticket.file_id)
            job.ticket = null
        }
        if (!job.ticket) {
            const ticket = await createUpload(partId, { filename: file.name, size_bytes: file.size })
            if (signal.aborted) return release(ticket.file_id)
            job.ticket = { ...ticket, expires: Date.now() + ticket.expires_in * 1000 }
        }
        if (!job.sent) {
            const status = await putUpload(job.ticket.upload_url, job.ticket.headers, file,
                progress => { if (!signal.aborted) change(job, { progress }) }, signal)
            // 412: it's there already, from a try whose answer was lost.
            if (status !== 412 && (status < 200 || status >= 300)) {
                // Refused outright, most likely an expired URL: get a new one next time.
                if (status === 403) { release(job.ticket.file_id); job.ticket = null }
                throw new Error(FAILED)
            }
            job.sent = true
        }
        if (signal.aborted) return
        change(job, { progress: 1, checking: true })
        confirming = true
        const fileId = job.ticket.file_id
        let part = await confirmUpload(fileId)
        if (signal.aborted) return
        confirming = false
        const newer = latest.get(lane(job.item))
        if (newer && newer.seq > job.seq) {
            // A retry: confirming made it the main one over a file added after it.
            part = await makeMainFile(newer.fileId).catch(err => {
                // The newer one has been removed since.
                if (statusOf(err) !== 404) throw err
                return part
            })
            if (signal.aborted) return
        } else {
            latest.set(lane(job.item), { seq: job.seq, fileId })
        }
        finished.forEach(l => l(part))
        // A file added on a part shows there; only a batch keeps its receipt.
        if (job.item.batch) change(job, { state: "done" })
        else { jobs = jobs.filter(j => j !== job); emit() }
    } catch (err) {
        if (signal.aborted) return
        const status = statusOf(err)
        if (confirming) {
            // 409: it hasn't all arrived. 400 and 404: the server has dropped the file.
            if (status === 409) job.sent = false
            if (status === 400 || status === 404) { job.sent = false; job.ticket = null }
        }
        change(job, { state: "failed", checking: false, error: failMessage(err, FAILED), retryable: status !== 400 })
    }
}

// Two files of one kind for one part go one after the other, so the later one
// ends up the main one.
const lane = (item: UploadItem) => `${item.partId} ${fileKind(item.file.name)}`

function pump() {
    const running = new Set(jobs.filter(j => j.item.state === "uploading").map(j => lane(j.item)))
    let count = jobs.filter(j => j.item.state === "uploading").length
    for (const job of jobs) {
        if (count >= AT_ONCE) break
        if (job.item.state !== "queued" || running.has(lane(job.item))) continue
        running.add(lane(job.item))
        count++
        job.stop = new AbortController()
        change(job, { state: "uploading" })
        void run(job).then(pump)
    }
}

const sameFile = (a: File, b: File) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified

/** Starts sending at once. A file that can't be sent is listed with the reason. */
export function addUploads(uploads: NewUpload[], maxBytes: number) {
    // By name without the extension, so "plate" goes before "plate_B" and the
    // later letter is sent last and counts.
    const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true })
    const ordered = [...uploads].sort((a, b) =>
        byName(stemOf(a.file.name), stemOf(b.file.name)) || byName(a.file.name, b.file.name))
    for (const { file, partId, batch = false, guess = "" } of ordered) {
        const again = jobs.find(j => j.item.partId === partId && sameFile(j.item.file, file))
        // Chosen twice while the first is still on its way.
        if (again && (busy(again.item) || again.item.state === "unmatched")) continue
        if (again) removeUpload(again.item.key)
        const problem = fileProblem(file, maxBytes)
        const seq = ++made
        jobs = [...jobs, {
            seq,
            item: {
                key: `upload-${seq}`, file, partId, batch, guess, checking: false,
                state: problem ? "failed" : partId ? "queued" : "unmatched",
                progress: 0, error: problem, retryable: !problem,
            },
            ticket: null, sent: false, stop: new AbortController(),
        }]
    }
    emit()
    pump()
}

/** Says which part unmatched files belong to, and sends them. */
export function assignUploads(keys: string[], partId: string) {
    for (const job of jobs) {
        if (keys.includes(job.item.key) && job.item.state === "unmatched") job.item = { ...job.item, partId, state: "queued" }
    }
    emit()
    pump()
}

export function retryUpload(key: string) {
    const job = jobs.find(j => j.item.key === key)
    if (job?.item.state !== "failed" || !job.item.retryable) return
    change(job, { state: "queued", progress: 0, error: null })
    pump()
}

/** Cancels an upload, or clears it off the list. A finished file stays on its part. */
export function removeUpload(key: string) {
    const job = jobs.find(j => j.item.key === key)
    if (!job || job.item.checking) return
    if (job.item.state !== "done") {
        job.stop.abort()
        if (job.ticket && !job.sent) release(job.ticket.file_id)
    }
    jobs = jobs.filter(j => j !== job)
    emit()
    pump()
}

/** Nothing more will happen to it. */
export const isFinished = (item: UploadItem) => item.state === "done" || (item.state === "failed" && !item.retryable)

export function clearFinishedUploads() {
    jobs = jobs.filter(j => !isFinished(j.item))
    emit()
}

function emptyQueue() {
    jobs.forEach(j => j.stop.abort())
    jobs = []
    latest.clear()
    owner = null
    emit()
}

/** Forgets everything, the server's settings too. */
export function resetUploads() {
    emptyQueue()
    clearTimeout(later)
    config = null
    asking = null
}

/** The list belongs to one person: someone else signing in starts empty. */
export function claimUploads(userId: string) {
    if (owner !== null && owner !== userId) emptyQueue()
    owner = userId
}

/** Hears each part as the server returns it after an upload. */
export function onUploaded(listener: (part: PartWithTasks) => void): () => void {
    finished.add(listener)
    return () => { finished.delete(listener) }
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export function useUploads(): UploadItem[] {
    return useSyncExternalStore(subscribe, () => snapshot)
}
