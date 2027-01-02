import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from "react"
import { useIsOffline, useOnboardedUser } from "@/contexts/authContext"
import { useBootstrapped } from "@/contexts/bootstrapContext"
import { isPartDone, type Part } from "@/lib/partsApi"
import { can, getPerm } from "@/lib/permissions"
import { isTaskBucket, type TaskBucket } from "@/lib/taskBuckets"
import {
    TASKS_CHANGED, claimTask, deleteTask, fetchPeople, fetchTasks,
    type Person, type Task,
} from "@/lib/tasksApi"
import { failMessage, startOfTodayMs } from "@/lib/taskFormat"
import { confirmDialog } from "@/lib/confirmDialog"

// ── Unread notes: count-based, localStorage-backed ──────────────────────
// The backend has no read-tracking and `Task` only carries `note_count` (no
// per-note timestamps), so "unread" is tracked as a delta against the count
// last seen, not against individual notes. Wrapped in try/catch throughout:
// Safari private mode throws on both read and write.
const NOTES_SEEN_KEY = "tasks.notes-seen"

function loadSeenMap(): Record<string, number> {
    try {
        const raw = localStorage.getItem(NOTES_SEEN_KEY)
        if (!raw) return {}
        const parsed: unknown = JSON.parse(raw)
        return parsed && typeof parsed === "object" ? parsed as Record<string, number> : {}
    } catch {
        return {}
    }
}

function saveSeenMap(map: Record<string, number>) {
    try {
        localStorage.setItem(NOTES_SEEN_KEY, JSON.stringify(map))
    } catch {
        // Safari private mode, storage disabled, quota, etc. -- unread state
        // just won't persist across reloads, which is fine.
    }
}

const OFFLINE_ACTION = "Changing tasks needs a connection."

const EMPTY_TASKS: Task[] = []
const EMPTY_PEOPLE: Person[] = []

export interface TaskBoard {
    tasks: Task[]
    people: Person[]
    loading: boolean
    loadError: string | null
    /** Loads tasks and people again after a `loadError`. */
    retryLoad: () => Promise<void>
    actionError: string | null
    setActionError: (message: string | null) => void

    /** Viewer facts, resolved once from `useOnboardedUser()`. */
    canAssign: boolean
    /** The role can see the board but not change it (no `tasks.participate`,
     *  i.e. alumni): pages hide every control that would write. */
    readOnly: boolean
    mySubteam: TaskBucket | null
    canEditTask: (task: Task) => boolean
    /** Edit rights, plus the task's assignee and contributors (status only). */
    canChangeStatus: (task: Task) => boolean
    /** Showing the copy saved on the phone: every change needs a connection, so pages hide "New task". */
    offline: boolean

    /** ms at local midnight today — pass to isOverdue/rowDue/matchesFilter. */
    todayMs: number
    /** Notes on `task` posted since this device last looked at it. */
    unread: (task: Task) => number

    /** Runs a mutation, applies the returned Task, routes failure to actionError. */
    runAction: (fn: () => Promise<Task>) => Promise<void>
    /** claim + the 409 "someone beat you to it" silent-refresh path. */
    handleClaim: (taskId: string) => Promise<void>
    /** Confirm via the shared dialog, then DELETE, then drop the row. */
    handleDelete: (task: Task) => Promise<void>
    applyTask: (task: Task) => void
    bumpNoteCount: (taskId: string, delta: number) => void
    /** Recounts a task from all of its linked parts, as the server just gave them. */
    applyPartCounts: (taskId: string, parts: Pick<Part, "stage">[]) => void

    /** Schedules the 900ms read-stamp when `task` has unread notes. Call when a
     *  row's notes become visible. Cancels any pending stamp first. */
    markNotesRead: (task: Task) => void
    /** Cancels a pending stamp without scheduling one (notes closed). */
    cancelMarkNotesRead: () => void

    refreshTasksSilently: () => Promise<void>
}

export function useTaskBoard(): TaskBoard {
    const user = useOnboardedUser()
    const offline = useIsOffline()
    const canAssign = can(user.permissions, "tasks.assign")
    const readOnly = !can(user.permissions, "tasks.participate")

    const rawSubteam = getPerm(user.permissions, "subteam")
    const mySubteam = typeof rawSubteam === "string" && isTaskBucket(rawSubteam) ? rawSubteam : null

    // Seeded from /bootstrap (null = not available); load() below still runs
    // and silently refreshes. Seeded data skips the loading skeleton.
    const [seededTasks, setSeededTasks] = useBootstrapped<Task[] | null>("tasks", null)
    const [seededPeople, setSeededPeople] = useBootstrapped<Person[] | null>("task_people", null)
    const tasks = seededTasks ?? EMPTY_TASKS
    const setTasks = useCallback<Dispatch<SetStateAction<Task[]>>>(
        value => setSeededTasks(prev => typeof value === "function" ? value(prev ?? EMPTY_TASKS) : value),
        [setSeededTasks],
    )
    const setPeople = setSeededPeople
    const people = seededPeople ?? EMPTY_PEOPLE
    // Tasks and people load and fail independently: the board only waits on
    // tasks (people just feed the assignee picker), and a failure on one never
    // throws away the other.
    const [loading, setLoading] = useState(seededTasks === null)
    // Mirror "data on screen" for load(), which must not flip `loading` on or
    // raise an error over data that's already shown.
    const hasTasksRef = useRef(seededTasks !== null)
    const hasPeopleRef = useRef(seededPeople !== null)
    useEffect(() => { if (seededTasks !== null) hasTasksRef.current = true }, [seededTasks])
    useEffect(() => { if (seededPeople !== null) hasPeopleRef.current = true }, [seededPeople])
    const [loadError, setLoadError] = useState<string | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)

    const [seen, setSeen] = useState<Record<string, number>>(() => loadSeenMap())
    const markReadTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
    // Mirrors `tasks` for the mark-read timer below, which fires 900ms after
    // it's scheduled and needs the *current* note_count at that moment, not
    // whatever it was when the timer was set -- see the timer's own comment.
    const tasksRef = useRef<Task[]>(tasks)
    useEffect(() => { tasksRef.current = tasks }, [tasks])

    // Guards against a background poll's response landing after the page has
    // been navigated away from -- fetchTasks() is in flight across an
    // unmount, resolves late, and would otherwise still call setTasks.
    const mountedRef = useRef(true)
    useEffect(() => () => { mountedRef.current = false }, [])

    useEffect(() => () => { if (markReadTimer.current) clearTimeout(markReadTimer.current) }, [])

    // A task with no `seen` entry has never been looked at on this device --
    // treat that as "caught up" rather than "everything is unread", or a
    // fresh browser (or the first load after this feature ships) would
    // render every task with notes as fully unread. Only stamps tasks with
    // NO existing entry; an entry that's already there reflects a real prior
    // visit and is left alone, so notes that land after that visit still
    // count. Shared by the initial load and the silent poll below, since a
    // newly-visible task can arrive via either path.
    const stampSeenForNewTasks = useCallback((newTasks: Task[]) => {
        setSeen(prev => {
            let changed = false
            const next = { ...prev }
            for (const task of newTasks) {
                if (next[task.id] === undefined) {
                    next[task.id] = task.note_count
                    changed = true
                }
            }
            if (!changed) return prev
            saveSeenMap(next)
            return next
        })
    }, [])

    const load = useCallback(async () => {
        if (!hasTasksRef.current) setLoading(true)
        setLoadError(null)
        const errors: string[] = []
        // A failed refresh keeps data already on screen rather than replacing it with an error.
        const tasksLoad = fetchTasks().then(t => {
            setTasks(t)
            hasTasksRef.current = true
            stampSeenForNewTasks(t)
        }, () => { if (!hasTasksRef.current) errors.push("Couldn't load tasks") })
        const peopleLoad = fetchPeople().then(p => {
            setPeople(p)
            hasPeopleRef.current = true
        }, () => { if (!hasPeopleRef.current) errors.push("Couldn't load the people list") })
        // The board renders as soon as tasks land; people can arrive later.
        await tasksLoad
        setLoading(false)
        if (errors.length) setLoadError(errors.join(". "))
        await peopleLoad
        if (errors.length) setLoadError(errors.join(". "))
    }, [stampSeenForNewTasks, setTasks, setPeople])

    useEffect(() => { void load() }, [load])

    // Seeded tasks render before load() resolves, so stamp them now too -- else
    // every task with notes would flash as unread until the refresh lands.
    const stampedSeed = useRef(false)
    useEffect(() => {
        if (stampedSeed.current || !seededTasks) return
        stampedSeed.current = true
        stampSeenForNewTasks(seededTasks)
    }, [seededTasks, stampSeenForNewTasks])

    // Guards `refreshTasksSilently` against overlapping requests (a poll
    // tick firing while the previous one is still in flight, or racing the
    // immediate refresh on tab-visible / claim-collision paths). A ref, not
    // state, since it's a pure in-flight flag with no rendering implication.
    const pollInFlight = useRef<Promise<void> | null>(null)
    const pollAgain = useRef(false)

    // Counts the *applied* mutation results (claim, status change,
    // reassignment, delete, ...) -- bumped by `applyTask`/`removeTask` below,
    // so every mutation path gets it for free. A count, not a time: a mutation
    // and a fetch can share a millisecond. A poll response asked for before the
    // latest one is stale relative to what's already on screen: without checking it, a slow poll landing just
    // after a mutation would overwrite the board with pre-mutation data,
    // silently reverting the user's own action for up to a full interval.
    const mutations = useRef(0)

    /** Background refresh: re-fetches tasks only (never people -- the
     *  roster changes far too rarely to poll) and never touches `loading`,
     *  `loadError` or `actionError`. Used by the 30s poll below, the
     *  tab-visible resume, and after a claim collision so the board catches
     *  up with whoever actually got the task. Failures are swallowed
     *  entirely: a transient blip on a background refresh shouldn't replace
     *  a working board with an error, or stomp on an error message the user
     *  hasn't read yet -- the next tick just tries again. */
    const refreshTasksSilently = useCallback(() => {
        // One at a time; a request made meanwhile runs after, so it isn't lost.
        if (pollInFlight.current) { pollAgain.current = true; return pollInFlight.current }
        const run = async () => {
            try {
                do {
                    pollAgain.current = false
                    const asked = mutations.current
                    const t = await fetchTasks()
                    if (!mountedRef.current) return
                    // A mutation was applied after this fetch was issued, so this
                    // response would revert it: ask again.
                    if (asked !== mutations.current) { pollAgain.current = true; continue }
                    setTasks(t)
                    stampSeenForNewTasks(t)
                } while (pollAgain.current)
            } catch {
                // Swallowed by design -- see doc comment above.
            }
        }
        return pollInFlight.current = run().finally(() => { pollInFlight.current = null })
    }, [stampSeenForNewTasks, setTasks])

    // Poll every 30s while the tab is visible, so two people are less likely
    // to both go for the same unclaimed task. Pauses entirely while hidden
    // (no point burning requests on a backgrounded tab) and does one
    // immediate refresh on becoming visible again, so a tab left open for an
    // hour doesn't sit on an hour-old board until the next tick.
    useEffect(() => {
        const POLL_MS = 30000
        let intervalId: ReturnType<typeof setInterval> | null = null

        function start() {
            if (intervalId !== null) return
            intervalId = setInterval(() => { void refreshTasksSilently() }, POLL_MS)
        }
        function stop() {
            if (intervalId !== null) { clearInterval(intervalId); intervalId = null }
        }
        function onVisibilityChange() {
            if (document.visibilityState === "hidden") {
                stop()
            } else {
                void refreshTasksSilently()
                start()
            }
        }

        if (document.visibilityState === "visible") start()
        document.addEventListener("visibilitychange", onVisibilityChange)
        return () => {
            stop()
            document.removeEventListener("visibilitychange", onVisibilityChange)
        }
    }, [refreshTasksSilently])

    // A change made elsewhere that landed after its own screen had closed.
    useEffect(() => {
        const changed = () => {
            mutations.current++
            void refreshTasksSilently()
        }
        window.addEventListener(TASKS_CHANGED, changed)
        return () => window.removeEventListener(TASKS_CHANGED, changed)
    }, [refreshTasksSilently])

    const applyTask = useCallback((updated: Task) => {
        mutations.current++
        setTasks(prev => {
            const idx = prev.findIndex(t => t.id === updated.id)
            if (idx === -1) return [...prev, updated]
            const next = [...prev]
            next[idx] = updated
            return next
        })
    }, [setTasks])

    const removeTask = useCallback((id: string) => {
        mutations.current++
        setTasks(prev => prev.filter(t => t.id !== id))
    }, [setTasks])

    // Notes live in their own thread endpoint (see TaskNotes), so their count
    // is nudged locally rather than re-fetching the whole task on every post/delete.
    const bumpNoteCount = useCallback((taskId: string, delta: number) => {
        // Stamped like `applyTask`/`removeTask`: this runs only after `addNote`
        // /`deleteNote` already succeeded server-side, so it's a real mutation
        // and an older in-flight poll must not revert the count behind it.
        mutations.current++
        setTasks(prev => prev.map(t => t.id === taskId ? { ...t, note_count: t.note_count + delta } : t))
        // Keep our own "seen" baseline in step with an edit *we* just made
        // locally (posting or deleting a note in the open thread), so it
        // doesn't register as unread to the very person who made it --
        // without this, posting your own note pushes note_count above the
        // stamped baseline and the chip/header immediately read "unread".
        // Only nudges an existing baseline: a task with no entry yet hasn't
        // been looked at, so there's nothing to keep in step with (the
        // initial-load stamp in `load()` handles that case). A note someone
        // *else* posts only ever reaches this client through a fresh
        // `fetchTasks()`, which doesn't go through this path, so it's
        // unaffected and still correctly reads as unread.
        setSeen(prev => {
            if (prev[taskId] === undefined) return prev
            const next = { ...prev, [taskId]: Math.max(0, prev[taskId] + delta) }
            saveSeenMap(next)
            return next
        })
    }, [setTasks])

    // Counted here rather than re-fetched: a background refresh can be dropped.
    const applyPartCounts = useCallback((taskId: string, parts: Pick<Part, "stage">[]) => {
        mutations.current++
        const made = parts.filter(isPartDone).length
        // A task that has had parts keeps its Parts section once they're gone.
        setTasks(prev => prev.map(t => t.id === taskId
            ? { ...t, uses_parts: t.uses_parts || parts.length > 0, part_count: parts.length, parts_made_count: made } : t))
    }, [setTasks])

    // Offline the board is read-only: edit and status menus hide, and any other
    // action says it needs a connection instead of failing on the network. A
    // read-only role never gets edit or status rights.
    function canEditTask(task: Task): boolean {
        return !offline && !readOnly && (canAssign || task.created_by === user.id)
    }

    function canChangeStatus(task: Task): boolean {
        return !offline && !readOnly && (canEditTask(task) || task.assignee_id === user.id || task.contributors.some(c => c.id === user.id))
    }

    function blockedOffline(): boolean {
        if (offline) setActionError(OFFLINE_ACTION)
        return offline
    }

    function unread(task: Task): number {
        return Math.max(0, task.note_count - (seen[task.id] ?? 0))
    }

    async function runAction(fn: () => Promise<Task>) {
        if (blockedOffline()) return
        setActionError(null)
        try {
            applyTask(await fn())
        } catch (err) {
            setActionError(failMessage(err, "Couldn't update the task."))
        }
    }

    async function handleDelete(task: Task) {
        if (blockedOffline()) return
        const confirmed = await confirmDialog({
            title: "Delete task?",
            body: `"${task.title}" will be deleted. This can't be undone.`,
            confirmLabel: "Delete",
            danger: true,
        })
        if (!confirmed) return
        setActionError(null)
        try {
            await deleteTask(task.id)
            removeTask(task.id)
        } catch (err) {
            setActionError(failMessage(err, "Couldn't delete the task."))
        }
    }

    /** Claim is a special case of `runAction`: polling narrows the window
     *  where two people go for the same unclaimed task, but can't close it,
     *  so `claimTask` still 409s ("Task is already assigned") when someone
     *  beats you to it. On that failure, silently refresh alongside the
     *  error banner so the row immediately shows who actually got it,
     *  instead of leaving the board looking like the claim should have
     *  worked. Only claim does this -- other actions keep going through the
     *  plain `runAction` with no extra refetch. */
    async function handleClaim(taskId: string) {
        if (blockedOffline()) return
        setActionError(null)
        try {
            applyTask(await claimTask(taskId))
        } catch (err) {
            setActionError(failMessage(err, "Couldn't claim the task."))
            void refreshTasksSilently()
        }
    }

    /** Schedules the 900ms read-stamp from SPEC "Unread notes" when `task`
     *  has unread notes. Clears any pending timer first, so a fast
     *  open/close (or opening a different row) can't strand it. */
    function markNotesRead(task: Task) {
        if (markReadTimer.current) { clearTimeout(markReadTimer.current); markReadTimer.current = null }
        if (unread(task) > 0) {
            const taskId = task.id
            markReadTimer.current = setTimeout(() => {
                // Read `note_count` fresh off `tasksRef` at fire-time, not a
                // snapshot captured when the timer was scheduled: if the
                // viewer posts (or deletes) a note of their own during the
                // 900ms window, `bumpNoteCount` already nudged `seen` to
                // account for that edit, and stamping a stale snapshot here
                // would clobber it -- e.g. 3 unread out of 10, viewer posts
                // one during the window (seen 7 -> 8, count 10 -> 11, still
                // correctly 3 unread), then this timer firing with a
                // captured "10" would set seen back to 10, making the
                // viewer's own just-posted 11th note read as unread. Using
                // the live count and never moving the baseline backward
                // (`Math.max`) keeps both edits' effects: everything visible
                // at open time is marked read, *and* whatever the viewer
                // added in the meantime is too.
                const current = tasksRef.current.find(t => t.id === taskId)
                const latestCount = current ? current.note_count : task.note_count
                setSeen(prev => {
                    const next = { ...prev, [taskId]: Math.max(prev[taskId] ?? 0, latestCount) }
                    saveSeenMap(next)
                    return next
                })
                markReadTimer.current = null
            }, 900)
        }
    }

    /** Cancels a pending read-stamp without scheduling one (notes closed). */
    function cancelMarkNotesRead() {
        if (markReadTimer.current) { clearTimeout(markReadTimer.current); markReadTimer.current = null }
    }

    const todayMs = startOfTodayMs()

    return {
        tasks, people, loading, loadError, retryLoad: load, actionError, setActionError,
        canAssign, readOnly, mySubteam, canEditTask, canChangeStatus, offline,
        todayMs, unread,
        runAction, handleClaim, handleDelete, applyTask, bumpNoteCount, applyPartCounts,
        markNotesRead, cancelMarkNotesRead,
        refreshTasksSilently,
    }
}
