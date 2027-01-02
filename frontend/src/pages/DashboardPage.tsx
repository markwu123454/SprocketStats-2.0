import {useCallback, useEffect, useState, type ReactNode} from "react"
import SlideLink from "@/components/SlideLink"
import { useIsOffline, useOnboardedUser } from "@/contexts/authContext"
import { useBootstrapped } from "@/contexts/bootstrapContext"
import { usePageHeader } from "@/contexts/pageHeaderContext"
import { Calendar, ChevronRight, ListChecks, LogIn, QrCode, ScanLine, UserX } from "lucide-react"
import Avatar from "@/components/Avatar.tsx"
import DashboardPageList from "@/components/DashboardPageList"
import MyCodeDialog from "@/components/MyCodeDialog"
import ScannerDialog from "@/components/ScannerDialog"
import Skeleton from "@/components/ui/Skeleton"
import Button from "@/components/ui/Button"
import { focusRing } from "@/lib/uiClasses"
import ActiveEventCard from "@/components/events/ActiveEventCard"
import NextMeetingAbsencesCard from "@/components/meetings/NextMeetingAbsences"
import { hubKeyOf, pickActiveEvent, type EventEntry } from "@/lib/events"
import { fetchEvents, type EventInfo } from "@/lib/eventApi"
import { can } from "@/lib/permissions"
import type { TasksPageState } from "@/pages/TasksPageRouter"
import { canViewOthersAbsences, meetingAbsencesFor, useMeetingAbsences } from "@/lib/meetings"
import { fetchTasks, PRIORITY_LABEL, STATUS_LABEL, type Task, type TaskPriority } from "@/lib/tasksApi"

const API = import.meta.env.VITE_BACKEND_URL

interface MeetingHours {
    id: string
    start_time: string
    end_time: string
    meeting_purpose: string | null
}

interface AttendanceEntry {
    id: number
    checkin_time: string
    checkout_time: string | null
}

function formatClockTime(iso: string): string {
    return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
}

function formatMeetingDay(iso: string): string {
    const d = new Date(iso)
    if (d.toDateString() === new Date().toDateString()) return "Today"
    return d.toLocaleDateString("en-US", { weekday: "long" })
}

function formatCheckoutDay(iso: string): string {
    const d = new Date(iso)
    if (d.toDateString() === new Date().toDateString()) return "today"
    return `on ${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`
}

// Parses a "YYYY-MM-DD" date as a LOCAL date (never UTC) so due dates don't
// shift a day depending on the viewer's timezone.
function parseLocalDate(dateStr: string): Date {
    const [y, m, d] = dateStr.split("-").map(Number)
    return new Date(y, m - 1, d)
}

function formatDueDate(dateStr: string): string {
    return parseLocalDate(dateStr).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })
}

function isOverdue(dateStr: string): boolean {
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    return parseLocalDate(dateStr) < today
}

const PRIORITY_RANK: Record<TaskPriority, number> = { critical: 0, high: 1, med: 2, low: 3 }

const cardStyle = { background: "var(--theme-bg)", borderColor: "var(--theme-border)" }

export default function DashboardPage() {
    const user = useOnboardedUser()
    usePageHeader("Dashboard")
    const [meetings, setMeetings]   = useBootstrapped<MeetingHours[] | null>("meetings", null)
    const [rawEvents, setRawEvents] = useBootstrapped<EventEntry[]>("events", [])
    const [currentEvent]            = useBootstrapped<EventInfo | null>("current_event", null)
    const [showCode, setShowCode] = useState(false)
    const [showScanner, setShowScanner] = useState(false)
    const [tasks, setTasks] = useBootstrapped<Task[] | null>("tasks", null)
    const [attendance, setAttendance] = useBootstrapped<AttendanceEntry[] | null>("attendance_me", null)
    const offline = useIsOffline()
    const [checkingOut, setCheckingOut] = useState(false)
    const [checkoutError, setCheckoutError] = useState(false)

    const canViewTasks = can(user.permissions, "tasks.view")
    // Visitors get event names and meeting times only: no event hub, check-in, or absences.
    const canViewEventDetails = can(user.permissions, "events.details")
    const canViewMeetingDetails = can(user.permissions, "meetings.details")
    const canScan = can(user.permissions, "kiosk.authorize")

    // The bootstrap schedule is a snapshot from app load -- refetch so a
    // check-in time an editor set since then is picked up.
    useEffect(() => {
        let cancelled = false
        fetchEvents()
            .then(data => { if (!cancelled) setRawEvents(data) })
            .catch(() => {})
        return () => { cancelled = true }
    }, [setRawEvents])

    // Re-picks the active event each minute, so the card appears on its own
    // when an event starts or its check-in opens while the page is open.
    const [nowMs, setNowMs] = useState(() => Date.now())
    useEffect(() => {
        const id = setInterval(() => setNowMs(Date.now()), 60_000)
        return () => clearInterval(id)
    }, [])

    // The one event the active-event card can show. `current_event` from
    // bootstrap is only ever used as a seed (passed down to ActiveEventCard)
    // for this event's matches/check-in state -- which event to show is
    // decided purely by schedule.
    const active  = pickActiveEvent(rawEvents, new Date(nowMs))
    const key     = active ? hubKeyOf(active) : undefined
    // Every scheduled event has a hub, including one added since the app loaded.
    const hasHub  = !!key
    const seeded  = currentEvent?.event_key === key ? currentEvent : null

    // Both refresh the bootstrap copy. A failed refresh keeps what's on screen
    // (offline that's the copy saved on the phone) and only fills in an empty
    // state when there was nothing to show.
    useEffect(() => {
        let cancelled = false
        fetch(`${API}/attendance/meetings`, { credentials: "include" })
            .then(res => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
            .then((data: MeetingHours[]) => { if (!cancelled) setMeetings(data) })
            .catch(() => { if (!cancelled) setMeetings(prev => prev ?? []) })
        return () => { cancelled = true }
    }, [setMeetings])

    // The backend already drops abandoned open entries, so an open one here
    // means the member is checked in right now.
    const loadAttendance = useCallback(() => {
        fetch(`${API}/attendance/me`, { credentials: "include" })
            .then(res => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
            .then((data: AttendanceEntry[]) => setAttendance(data))
            .catch(() => setAttendance(prev => prev ?? []))
    }, [setAttendance])

    // A kiosk scan happens elsewhere, so look again whenever the member comes back.
    useEffect(() => {
        loadAttendance()
        const onVisible = () => { if (document.visibilityState === "visible") loadAttendance() }
        document.addEventListener("visibilitychange", onVisible)
        return () => document.removeEventListener("visibilitychange", onVisible)
    }, [loadAttendance])

    useEffect(() => {
        if (!canViewTasks) return
        let cancelled = false
        fetchTasks()
            .then(data => { if (!cancelled) setTasks(data) })
            .catch(() => { if (!cancelled) setTasks(prev => prev ?? []) })
        return () => { cancelled = true }
    }, [canViewTasks, setTasks])

    const openEntry = attendance?.find(a => a.checkout_time === null)

    // Only checking out is offered here; checking in still happens at a kiosk.
    // A 409 means the session was already closed elsewhere, so refetch either way.
    function checkOut() {
        setCheckingOut(true)
        setCheckoutError(false)
        fetch(`${API}/attendance/checkout`, { method: "POST", credentials: "include" })
            .then(res => {
                if (!res.ok && res.status !== 409) throw new Error(String(res.status))
                return fetch(`${API}/attendance/me`, { credentials: "include" })
            })
            .then(res => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
            .then((data: AttendanceEntry[]) => setAttendance(data))
            .catch(() => setCheckoutError(true))
            .finally(() => setCheckingOut(false))
    }
    const lastCheckout = (attendance ?? [])
        .map(a => a.checkout_time)
        .filter((t): t is string => t !== null)
        .sort((a, b) => Date.parse(a) - Date.parse(b))
        .at(-1)

    const now = new Date()
    const sorted = (meetings ?? [])
        .slice()
        .sort((a, b) => new Date(a.start_time).getTime() - new Date(b.start_time).getTime())
    const current = sorted.find(m => new Date(m.start_time) <= now && now <= new Date(m.end_time))
    const next = sorted.find(m => new Date(m.start_time) > now)

    // Absences for the meeting the card above is about: the one in progress
    // until it ends, then the next. Visibility is filtered server-side.
    const { absences, loading: absencesLoading } = useMeetingAbsences(0, canViewMeetingDetails)
    const target = current ?? next
    const { mine: myAbsence, others: othersAbsent } = target && !absencesLoading
        ? meetingAbsencesFor(absences, target.id, user.id)
        : { mine: undefined, others: [] }
    const showOthersAbsent = canViewOthersAbsences(user.permissions) && othersAbsent.length > 0

    const myTasks = (tasks ?? [])
        .filter(t => (t.assignee_id === user.id || t.contributors.some(c => c.id === user.id)) && (t.status === "todo" || t.status === "doing"))
        .slice()
        .sort((a, b) =>
            PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
            || (a.due_date === b.due_date ? 0 : a.due_date === null ? 1 : b.due_date === null ? -1 : a.due_date.localeCompare(b.due_date))
            || a.title.localeCompare(b.title)
        )

    return (
        <div className="px-4 md:px-6 py-6 flex flex-col gap-6">
            {/* Header */}
            <div className="flex items-center gap-4">
                <Avatar name={user.name} picture={user.picture} size={48} className="ring-2 max-md:hidden" />
                {/* The greeting, not the page title: that's "Dashboard" in the top bar. */}
                <p className="flex-1 min-w-0 text-2xl font-bold theme-text">
                    Welcome back, {user.display_name}
                </p>
                <div className="shrink-0 flex items-center gap-2">
                    {canScan && (
                        <button
                            type="button"
                            onClick={() => setShowScanner(true)}
                            aria-label="Open check-in scanner"
                            className={`shrink-0 size-11 flex items-center justify-center rounded-xl border theme-border theme-button-bg theme-text-contrast ${focusRing}`}
                        >
                            <ScanLine size={22} aria-hidden="true" />
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={() => setShowCode(true)}
                        aria-label="Show my code"
                        className={`shrink-0 size-11 flex items-center justify-center rounded-xl border theme-border theme-button-bg theme-text-contrast ${focusRing}`}
                    >
                        <QrCode size={22} aria-hidden="true" />
                    </button>
                </div>
            </div>
            {showCode && <MyCodeDialog onClose={() => { setShowCode(false); loadAttendance() }} />}
            {showScanner && <ScannerDialog onClose={() => setShowScanner(false)} />}

            {/* As many 20rem-or-wider columns as fit, so wide screens get more cards per row.
                An open check-in form is tall, so the cards beside it keep their own height. */}
            <div className="grid has-[[data-checkin-form]]:items-start grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] gap-4">
                {/* Active event card -- only rendered when an event is currently happening,
                    or its check-in has opened ahead of it. There is no separate
                    "upcoming event" card by design. */}
                {active && canViewEventDetails && (
                    <ActiveEventCard active={active} hasHub={hasHub} eventKey={key} seed={seeded} userId={user.id} />
                )}

                {/* This week's meeting */}
                <SlideLink to="/meetings" className={`rounded-xl border p-5 flex flex-col gap-3 backdrop-blur-sm transition-opacity hover:opacity-90 ${focusRing}`} style={cardStyle}>
                    <div className="flex items-center justify-between">
                        <span className="text-sm font-medium theme-text opacity-70">This week</span>
                        <Calendar size={18} className="theme-text-contrast opacity-80" />
                    </div>

                    {meetings === null ? (
                        <>
                            <Skeleton className="h-6 w-2/3" />
                            <Skeleton className="h-4 w-1/2" />
                        </>
                    ) : current ? (
                        <div className="flex flex-col gap-1">
                            <p className="text-lg font-semibold theme-text">Meeting in progress</p>
                            <p className="text-sm theme-subtext-color">Ends at {formatClockTime(current.end_time)}</p>
                            {current.meeting_purpose && (
                                <p className="text-sm theme-text opacity-80">{current.meeting_purpose}</p>
                            )}
                        </div>
                    ) : next ? (
                        <div className="flex flex-col gap-1">
                            <p className="text-lg font-semibold theme-text">{formatMeetingDay(next.start_time)}, {formatClockTime(next.start_time)} – {formatClockTime(next.end_time)}</p>
                            <p className="text-sm theme-subtext-color">
                                {next.meeting_purpose}
                            </p>
                        </div>
                    ) : (
                        <div className="flex flex-col gap-1">
                            <p className="text-lg font-semibold theme-text">No meetings left</p>
                            <p className="text-sm theme-subtext-color">Nothing else scheduled this week.</p>
                        </div>
                    )}
                    {myAbsence && (
                        <p className="flex items-center gap-1.5 text-sm font-semibold theme-text-contrast">
                            <UserX size={16} aria-hidden="true" />You're marked absent
                        </p>
                    )}
                    <span className="mt-auto flex items-center gap-1 text-sm font-semibold theme-text-contrast">{myAbsence ? "Change on Meetings" : "View meetings"}<ChevronRight size={16} aria-hidden="true" /></span>
                </SlideLink>

                {/* Kiosk check-in status */}
                <div className="rounded-xl border p-5 flex flex-col gap-3 backdrop-blur-sm" style={cardStyle}>
                    <div className="flex items-center justify-between">
                        <span className="text-sm font-medium theme-text opacity-70">Attendance</span>
                        <LogIn size={18} className="theme-text-contrast opacity-80" />
                    </div>

                    {attendance === null ? (
                        <>
                            <Skeleton className="h-6 w-2/3" />
                            <Skeleton className="h-4 w-1/2" />
                        </>
                    ) : (
                        <>
                            <div className="flex flex-col gap-1">
                                <p className="flex items-center gap-2 text-lg font-semibold theme-text">
                                    <span className="inline-block size-2.5 rounded-full" aria-hidden="true"
                                        style={{ background: openEntry ? "#22c55e" : "#9ca3af" }} />
                                    {openEntry ? "Checked in" : "Checked out"}
                                </p>
                                <p className="text-sm theme-subtext-color">
                                    {openEntry
                                        // Open entries are at most 12 hours old, so the time alone is enough.
                                        ? `Since ${formatClockTime(openEntry.checkin_time)}`
                                        : lastCheckout
                                            ? `Last checked out ${formatCheckoutDay(lastCheckout)} at ${formatClockTime(lastCheckout)}`
                                            : "Check in at a kiosk when you arrive."}
                                </p>
                            </div>
                            {openEntry && (
                                <>
                                    <Button variant="outlined" className="mt-auto self-start" onClick={checkOut} disabled={checkingOut || offline}>
                                        {checkingOut ? "Checking out…" : "Check out"}
                                    </Button>
                                    {/* Mirrors core.attendance_rules: only a kiosk/scanner check-out proves when you left. */}
                                    <p className="text-xs theme-subtext-color">
                                        {offline
                                            ? "Checking out here needs a connection. You can still scan out at a kiosk with My code."
                                            : "Scan out at a kiosk for full hours. Checking out here, or not checking out, counts half."}
                                    </p>
                                </>
                            )}
                            {checkoutError && (
                                <p role="alert" className="text-sm" style={{ color: "var(--theme-danger)" }}>Couldn't check out. Try again.</p>
                            )}
                        </>
                    )}
                </div>

                {/* Phones: the pages the bottom bar has no room for */}
                <DashboardPageList />

                {/* Who's out -- leads/captains/mentors only, and only when someone is */}
                {target && showOthersAbsent && (
                    <NextMeetingAbsencesCard
                        absences={othersAbsent}
                        meetingLabel={`${target.meeting_purpose || "Team meeting"} · ${current ? "In progress" : formatMeetingDay(target.start_time)}`}
                    />
                )}

                {/* Your tasks -- only for roles with tasks.view permission */}
                {canViewTasks && (
                    <div className="rounded-xl border p-5 flex flex-col gap-3 backdrop-blur-sm" style={cardStyle}>
                        <div className="flex items-center justify-between">
                            <span className="text-sm font-medium theme-text opacity-70">Your tasks</span>
                            <ListChecks size={18} className="theme-text-contrast opacity-80" />
                        </div>

                        {tasks === null ? (
                            <div className="flex flex-col gap-2.5">
                                <Skeleton className="h-9 w-full" />
                                <Skeleton className="h-9 w-full" />
                                <Skeleton className="h-9 w-full" />
                            </div>
                        ) : myTasks.length === 0 ? (
                            <div className="flex flex-col gap-1">
                                <p className="text-lg font-semibold theme-text">No tasks assigned</p>
                                <p className="text-sm theme-subtext-color">You're all caught up.</p>
                            </div>
                        ) : (
                            <>
                                <div className="flex flex-col gap-2.5">
                                    {myTasks.slice(0, 5).map(task => {
                                        const overdue = task.due_date != null && isOverdue(task.due_date)
                                        const metaParts: ReactNode[] = [STATUS_LABEL[task.status]]
                                        if (task.assignee_id !== user.id && task.contributors.some(c => c.id === user.id)) {
                                            metaParts.push(<span key="contributing">Contributing</span>)
                                        }
                                        if (task.priority === "critical") {
                                            metaParts.push(<span key="priority" className="font-extrabold uppercase" style={{ color: "var(--theme-danger)" }}>☠ {PRIORITY_LABEL.critical}</span>)
                                        } else if (task.priority === "high") {
                                            metaParts.push(<span key="priority" style={{ color: "var(--theme-danger)" }}>{PRIORITY_LABEL.high}</span>)
                                        }
                                        if (task.due_date) {
                                            metaParts.push(
                                                overdue
                                                    ? <span key="due" style={{ color: "var(--theme-danger)" }}>Overdue</span>
                                                    : <span key="due">Due {formatDueDate(task.due_date)}</span>
                                            )
                                        }
                                        return (
                                            <SlideLink
                                                key={task.id}
                                                to="/tasks"
                                                state={{ bucket: "all", who: "me", taskId: task.id } satisfies TasksPageState}
                                                className="min-w-0 block rounded-lg -mx-1.5 px-1.5 py-0.5 hover:bg-(--ag-grid-hover-bg)"
                                            >
                                                <p className="text-sm font-medium theme-text truncate">{task.title}</p>
                                                <p className="text-xs theme-subtext-color flex items-center gap-1 flex-wrap">
                                                    {metaParts.map((part, i) => (
                                                        <span key={i} className="flex items-center gap-1">
                                                            {i > 0 && <span aria-hidden="true">·</span>}
                                                            {part}
                                                        </span>
                                                    ))}
                                                </p>
                                            </SlideLink>
                                        )
                                    })}
                                </div>
                                <SlideLink
                                    to="/tasks"
                                    state={{ bucket: "all", who: "me" } satisfies TasksPageState}
                                    className={`mt-auto self-start flex items-center gap-1 rounded-lg text-sm font-semibold theme-text-contrast hover:underline ${focusRing}`}
                                >
                                    {myTasks.length > 5 ? `View all (${myTasks.length})` : "Open tasks"}
                                    <ChevronRight size={16} aria-hidden="true" />
                                </SlideLink>
                            </>
                        )}
                    </div>
                )}

            </div>
        </div>
    )
}
