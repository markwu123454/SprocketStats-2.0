import { useCallback, useEffect, useRef, useState } from "react"
import { useIsOffline, useOnboardedUser } from "@/contexts/authContext"
import { useBootstrapped } from "@/contexts/bootstrapContext"
import { confirmDialog } from "@/lib/confirmDialog"
import {
    archivePart, fetchParts, progressPart, restorePart,
    type Part, type PartWithTasks, type ProgressChange,
} from "@/lib/partsApi"
import { can } from "@/lib/permissions"
import { failMessage } from "@/lib/taskFormat"
import { claimUploads, onUploaded } from "@/lib/usePartUploads"

const OFFLINE_ACTION = "Changing parts needs a connection."
const POLL_MS = 30000
const EMPTY: Part[] = []

export interface PartBoard {
    /** Live parts, newest first. The same list every part board seeds from. */
    parts: Part[]
    /** Archived parts, or null until `loadArchived` has answered. */
    archivedParts: Part[] | null
    loadArchived: () => Promise<void>
    archivedError: string | null
    loading: boolean
    /** The first fetch has come back, so the list is more than an old copy. */
    answered: boolean
    loadError: string | null
    retryLoad: () => Promise<void>
    actionError: string | null
    setActionError: (message: string | null) => void

    offline: boolean
    /** Each is false while offline: nothing can be fetched or changed then. */
    canView: boolean
    canEdit: boolean
    canMake: boolean

    /** A part by id, live or archived. */
    find: (id: string) => Part | undefined
    /** Takes in a part the server returned: created, changed, archived or fetched on its own. */
    applyPart: (part: Part | PartWithTasks) => void
    /** Runs a mutation, applies the returned part, routes failure to actionError. True when it worked. */
    runAction: (fn: () => Promise<Part>) => Promise<boolean>
    /** Moves the stage and/or sets the made count; the part as it is then, or null if it failed. A 409 also refreshes the list. */
    progress: (part: Part, change: ProgressChange) => Promise<Part | null>
    /** Confirms through the shared dialog first. */
    archive: (part: Part) => Promise<void>
    restore: (part: Part) => Promise<void>
    refreshSilently: () => Promise<void>
}

/**
 * Parts and every change to them, for the Parts page and for tasks. Cheap to
 * mount twice: each seeds from the newest list any of them has had.
 */
export function usePartBoard(): PartBoard {
    const user = useOnboardedUser()
    const offline = useIsOffline()

    // Only ever GET /parts' shape: the other pages and the offline copy share this key.
    const [seeded, setSeeded] = useBootstrapped<Part[] | null>("parts", null)
    const parts = seeded ?? EMPTY
    const [archivedParts, setArchived] = useState<Part[] | null>(null)
    const [archivedError, setArchivedError] = useState<string | null>(null)
    // Parts that belong in neither list yet: an archived one opened by a link.
    const [extras, setExtras] = useState<Record<string, Part>>({})
    const [loading, setLoading] = useState(seeded === null)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [answered, setAnswered] = useState(false)
    const [actionError, setActionError] = useState<string | null>(null)

    const hasParts = useRef(seeded !== null)
    useEffect(() => { if (seeded !== null) hasParts.current = true }, [seeded])
    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])
    // Counts the changes taken in. A count, not a time: a change and a fetch can share a millisecond.
    const changes = useRef(0)
    const inFlight = useRef(false)
    const again = useRef(false)

    // Asked again for as long as a change lands while it's on the way, so an
    // older answer never replaces it. Null once unmounted.
    const fetchCurrent = useCallback(async () => {
        for (;;) {
            const asked = changes.current
            const list = await fetchParts()
            if (!mounted.current) return null
            if (asked === changes.current) return list
        }
    }, [])

    const load = useCallback(async () => {
        if (!hasParts.current) setLoading(true)
        setLoadError(null)
        try {
            const list = await fetchCurrent()
            if (!list) return
            setSeeded(list)
            hasParts.current = true
        } catch {
            // A failed refresh keeps what's already shown.
            if (!hasParts.current) setLoadError("Couldn't load parts.")
        }
        setAnswered(true)
        setLoading(false)
    }, [setSeeded, fetchCurrent])

    useEffect(() => { void load() }, [load])

    const refreshSilently = useCallback(async () => {
        // One at a time; a request made meanwhile runs after, so it isn't lost.
        if (inFlight.current) { again.current = true; return }
        inFlight.current = true
        try {
            do {
                again.current = false
                const list = await fetchCurrent()
                if (!list) return
                setSeeded(list)
                hasParts.current = true
                setLoadError(null)
            } while (again.current)
        } catch {
            // The next tick tries again.
        } finally {
            inFlight.current = false
        }
    }, [setSeeded, fetchCurrent])

    useEffect(() => {
        let timer: ReturnType<typeof setInterval> | null = null
        const start = () => { timer ??= setInterval(() => { void refreshSilently() }, POLL_MS) }
        const stop = () => { if (timer !== null) clearInterval(timer); timer = null }
        function onVisibility() {
            if (document.visibilityState === "hidden") stop()
            else { void refreshSilently(); start() }
        }
        if (document.visibilityState === "visible") start()
        document.addEventListener("visibilitychange", onVisibility)
        return () => { stop(); document.removeEventListener("visibilitychange", onVisibility) }
    }, [refreshSilently])

    const loadArchived = useCallback(async () => {
        setArchivedError(null)
        try {
            const list = await fetchParts(true)
            if (mounted.current) setArchived(list)
        } catch {
            if (mounted.current) setArchivedError("Couldn't load archived parts.")
        }
    }, [])

    const applyPart = useCallback((updated: Part | PartWithTasks) => {
        changes.current++
        // GET /parts/{id} adds the tasks and files; the list doesn't hold them.
        const part: Part & { tasks?: unknown; files?: unknown; handoffs?: unknown } = { ...updated }
        delete part.tasks
        delete part.files
        delete part.handoffs
        const archived = part.archived_at !== null
        const without = (list: Part[]) => list.filter(p => p.id !== part.id)
        const upsert = (list: Part[]) => list.some(p => p.id === part.id)
            ? list.map(p => p.id === part.id ? part : p)
            // Newest first, so a restored part goes back where it was.
            : [...list, part].sort((a, b) => b.created_at.localeCompare(a.created_at))
        // Never start the list from one part: it would pass for the whole of it.
        if (hasParts.current) setSeeded(prev => prev === null ? prev : archived ? without(prev) : upsert(prev))
        else void refreshSilently()
        setArchived(prev => prev === null ? prev : archived ? upsert(prev) : without(prev))
        setExtras(prev => {
            if (archived || !hasParts.current) return { ...prev, [part.id]: part }
            if (!(part.id in prev)) return prev
            const next = { ...prev }
            delete next[part.id]
            return next
        })
    }, [setSeeded, refreshSilently])

    const find = useCallback(
        (id: string) => seeded?.find(p => p.id === id) ?? extras[id] ?? archivedParts?.find(p => p.id === id),
        [seeded, extras, archivedParts],
    )

    useEffect(() => claimUploads(user.id), [user.id])
    // A finished upload changes the part's drawing. Two can answer out of order.
    const held = useRef(find)
    useEffect(() => { held.current = find })
    useEffect(() => onUploaded(part => {
        const have = held.current(part.id)
        if (!have || have.updated_at <= part.updated_at) applyPart(part)
    }), [applyPart])

    function blockedOffline(): boolean {
        if (offline) setActionError(OFFLINE_ACTION)
        return offline
    }

    async function attempt(fn: () => Promise<Part>, fallback: string): Promise<Part | null> {
        if (blockedOffline()) return null
        setActionError(null)
        try {
            const part = await fn()
            applyPart(part)
            return part
        } catch (err) {
            setActionError(failMessage(err, fallback))
            // Someone else got there first: show what they did.
            if ((err as { status?: number }).status === 409) void refreshSilently()
            return null
        }
    }

    const runAction = async (fn: () => Promise<Part>) => await attempt(fn, "Couldn't update the part.") !== null

    const progress = (part: Part, change: ProgressChange) => {
        const sent = change.qty_made === undefined ? change : { expected_qty_made: part.qty_made, ...change }
        return attempt(() => progressPart(part.id, part.stage, sent), "Couldn't update the part.")
    }

    async function archive(part: Part) {
        if (blockedOffline()) return
        const confirmed = await confirmDialog({
            title: "Archive this part?",
            body: part.task_count > 0 ? "Tasks keep their link, and you can restore it." : "You can restore it later.",
            confirmLabel: "Archive",
            danger: true,
        })
        if (confirmed) await attempt(() => archivePart(part.id), "Couldn't archive the part.")
    }

    async function restore(part: Part) {
        await attempt(() => restorePart(part.id), "Couldn't restore the part.")
    }

    const allowed = (path: string) => !offline && can(user.permissions, path)

    return {
        parts, archivedParts, loadArchived, archivedError,
        loading, answered, loadError, retryLoad: load, actionError, setActionError,
        offline,
        canView: allowed("parts.view"), canEdit: allowed("parts.edit"), canMake: allowed("parts.make"),
        find, applyPart, runAction, progress, archive, restore, refreshSilently,
    }
}
