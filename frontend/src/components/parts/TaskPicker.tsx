import { useRef, useState } from "react"
import { Check, Search } from "lucide-react"
import Button from "@/components/ui/Button"
import EmptyState from "@/components/ui/EmptyState"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Sheet from "@/components/ui/Sheet"
import Skeleton from "@/components/ui/Skeleton"
import { bucketLabel } from "@/lib/taskBuckets"
import { STATUS_LABEL, type Task } from "@/lib/tasksApi"
import { focusRing, inputClass } from "@/lib/uiClasses"

/** Tap a task to link a part to it. Unfinished ones come first. */
export default function TaskPicker({ tasks, linked, emptyTitle, loadError, onRetry, onLink, onClose }: {
    /** The tasks to show, or null while they're loading. */
    tasks: Task[] | null
    /** Ids linked since it opened; their rows say so. */
    linked: Set<string>
    /** What to say when there are none. */
    emptyTitle: string
    loadError: boolean
    onRetry: () => void
    /** Resolves to what went wrong, or null. */
    onLink: (task: Task) => Promise<string | null>
    onClose: () => void
}) {
    const [query, setQuery] = useState("")
    const [saving, setSaving] = useState<string[]>([])
    const [error, setError] = useState<string | null>(null)
    // The ref refuses a second tap before the first has rendered.
    const sending = useRef(new Set<string>())

    const offered = [...(tasks ?? [])].sort((a, b) => Number(a.status === "done") - Number(b.status === "done"))
    const needle = query.trim().toLowerCase()
    const visible = offered.filter(t => t.title.toLowerCase().includes(needle))

    async function link(task: Task) {
        if (linked.has(task.id) || sending.current.has(task.id)) return
        sending.current.add(task.id)
        setSaving(prev => [...prev, task.id])
        setError(null)
        const problem = await onLink(task)
        sending.current.delete(task.id)
        setSaving(prev => prev.filter(id => id !== task.id))
        if (problem !== null) setError(problem)
    }

    return (
        <Sheet title="Link task" onClose={onClose}
            footer={
                <>
                    {error && <div className="border-t theme-border px-4 md:px-6 py-3"><Notice onDismiss={() => setError(null)}>{error}</Notice></div>}
                    <FormFooter safeArea>
                        <Button size="footer" className="flex-1 md:flex-none md:ml-auto" onClick={onClose}>Done</Button>
                    </FormFooter>
                </>
            }>
            <div className="flex flex-col gap-3">
                {/* Stays put over a long list. Pulled over the scroller's top padding so no row shows above it. */}
                <div className="sticky -top-2 z-10 -mt-2 py-2 theme-bg">
                    <label className={`${inputClass} flex items-center gap-2 focus-within:ring-2 focus-within:ring-[var(--theme-text-contrast)]`}>
                        <Search size={16} className="shrink-0 theme-subtext-color" aria-hidden="true" />
                        <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search tasks" aria-label="Search tasks"
                            className="flex-1 min-w-0 bg-transparent outline-none placeholder:text-[var(--theme-subtext-color)]" />
                    </label>
                </div>
                {tasks === null ? (
                    loadError ? <Notice>Couldn't load tasks. <Button variant="text" onClick={onRetry}>Try again</Button></Notice> : (
                        <div role="status" aria-label="Loading tasks" className="flex flex-col gap-2">
                            {[0, 1, 2].map(i => <Skeleton key={i} className="h-12 w-full" />)}
                        </div>
                    )
                ) : visible.length > 0 ? (
                    <ul className="divide-y divide-[var(--theme-border)]">
                        {visible.map(t => {
                            const done = linked.has(t.id)
                            const busy = saving.includes(t.id)
                            return (
                                <li key={t.id}>
                                    <button type="button" onClick={() => void link(t)} aria-disabled={done || busy}
                                        className={`w-full flex items-center gap-3 min-h-12 py-2 rounded-lg text-left cursor-pointer aria-disabled:cursor-default hover:bg-(--ag-grid-hover-bg) focus-visible:ring-inset ${focusRing}`}>
                                        <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                                            <span className="text-sm font-semibold leading-snug break-words theme-h1-color">{t.title}</span>
                                            <span className="text-xs theme-subtext-color">{bucketLabel(t.bucket)} · {STATUS_LABEL[t.status]}</span>
                                        </span>
                                        <span role="status" className="shrink-0 flex items-center gap-1 text-xs font-semibold theme-text-contrast">
                                            {done ? <><Check size={14} aria-hidden="true" />Linked</> : busy ? "Linking…" : ""}
                                        </span>
                                    </button>
                                </li>
                            )
                        })}
                    </ul>
                ) : offered.length > 0 ? (
                    <EmptyState variant="screen" title="No tasks match" />
                ) : (
                    <EmptyState variant="screen" title={emptyTitle} />
                )}
            </div>
        </Sheet>
    )
}
