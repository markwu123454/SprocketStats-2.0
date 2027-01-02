import { useEffect, useRef, useState } from "react"
import { Search } from "lucide-react"
import Button from "@/components/ui/Button"
import Checkbox from "@/components/ui/Checkbox"
import EmptyState from "@/components/ui/EmptyState"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Sheet from "@/components/ui/Sheet"
import Skeleton from "@/components/ui/Skeleton"
import { bucketLabel } from "@/lib/taskBuckets"
import { STATUS_LABEL, type Task } from "@/lib/tasksApi"
import { inputClass, waitingClass } from "@/lib/uiClasses"

/** Choose several tasks to put a part on. Unfinished ones come first. */
export default function TaskPicker({ tasks, emptyTitle, loadError, onRetry, onConfirm, onClose }: {
    /** The tasks that may be chosen, or null while they're loading. */
    tasks: Task[] | null
    /** What to say when there are none. */
    emptyTitle: string
    loadError: boolean
    onRetry: () => void
    /** Resolves to what went wrong, which keeps the picker open, or null. */
    onConfirm: (tasks: Task[]) => Promise<string | null>
    onClose: () => void
}) {
    const [query, setQuery] = useState("")
    const [selected, setSelected] = useState<string[]>([])
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const offered = [...(tasks ?? [])].sort((a, b) => Number(a.status === "done") - Number(b.status === "done"))
    const needle = query.trim().toLowerCase()
    const visible = offered.filter(t => t.title.toLowerCase().includes(needle))
    // From what's offered, so a task that has been added drops out of the selection.
    const chosen = offered.filter(t => selected.includes(t.id))

    const toggle = (id: string) => setSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])

    const sending = useRef(false)
    // `onClose` closes whichever picker is open, so one that has gone mustn't call it.
    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])

    async function confirm() {
        if (sending.current) return
        sending.current = true
        setSaving(true)
        setError(null)
        const problem = await onConfirm(chosen)
        sending.current = false
        if (!mounted.current) return
        if (problem === null) return onClose()
        setError(problem)
        setSaving(false)
    }

    return (
        <Sheet title="Add to task" onClose={onClose}
            footer={
                <>
                    {error && <div className="border-t theme-border px-4 md:px-6 py-3"><Notice onDismiss={() => setError(null)}>{error}</Notice></div>}
                    <FormFooter safeArea>
                        <Button variant="text" size="footer" className={`md:ml-auto ${waitingClass}`} aria-disabled={saving}
                            onClick={() => { if (!sending.current) onClose() }}>Cancel</Button>
                        <Button size="footer" className={`flex-1 md:flex-none ${waitingClass}`} aria-disabled={saving}
                            disabled={!saving && chosen.length === 0} onClick={() => void confirm()}>
                            {saving ? "Adding…" : chosen.length === 0 ? "Add to task" : `Add to ${chosen.length} ${chosen.length === 1 ? "task" : "tasks"}`}
                        </Button>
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
                        {visible.map(t => (
                            <li key={t.id} className="[&_input]:scroll-mt-20">
                                <label className="flex items-center gap-3 min-h-12 py-2 cursor-pointer">
                                    <Checkbox checked={selected.includes(t.id)} onChange={() => toggle(t.id)} />
                                    <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                                        <span className="text-sm font-semibold leading-snug break-words theme-h1-color">{t.title}</span>
                                        <span className="text-xs theme-subtext-color">{bucketLabel(t.bucket)} · {STATUS_LABEL[t.status]}</span>
                                    </span>
                                </label>
                            </li>
                        ))}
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
