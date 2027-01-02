import { useEffect, useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { fetchPart, type Part, type PartHandoff } from "@/lib/partsApi"
import { MONTHS } from "@/lib/taskFormat"
import { focusRing } from "@/lib/uiClasses"

const first = (name: string | null) => name?.split(" ")[0] ?? "Someone"

function sentence(h: PartHandoff): string {
    const what = h.role === "maker" ? "making" : "design"
    const by = first(h.by_name)
    // The server says which it was: a name may be hidden, and two people may share one.
    switch (h.kind) {
        case "free": return `${by} set the ${what} free`
        case "claimed": return `${by} took on the ${what}`
        case "took": return `${by} took over the ${what}`
        case "handed": return `${by} handed the ${what} to ${h.to_name === null ? "someone" : first(h.to_name)}`
    }
}

/** Who had the part before, folded away. Nothing when it has never changed hands. */
export default function PartHistory({ part, offline }: { part: Part; offline: boolean }) {
    const [rows, setRows] = useState<PartHandoff[]>([])
    const [open, setOpen] = useState(false)
    // Every change of hands moves `updated_at`. A failure keeps what's shown.
    useEffect(() => {
        if (offline) return
        let current = true
        fetchPart(part.id).then(p => { if (current) setRows(p.handoffs ?? []) }, () => undefined)
        return () => { current = false }
    }, [part.id, part.updated_at, offline])

    if (offline || rows.length === 0) return null
    const Chevron = open ? ChevronDown : ChevronRight
    return (
        <div className="flex flex-col -my-2">
            <button type="button" aria-expanded={open} onClick={() => setOpen(v => !v)}
                className={`self-start flex items-center gap-1 min-h-11 rounded-lg text-sm font-semibold theme-subtext-color cursor-pointer ${focusRing}`}>
                <Chevron size={14} aria-hidden="true" />
                History ({rows.length})
            </button>
            {open && (
                <ul aria-label="History" className="divide-y divide-[var(--theme-border)] mb-2">
                    {rows.map(h => {
                        const at = new Date(h.created_at)
                        return (
                            <li key={h.id} className="py-2 flex flex-col gap-0.5">
                                <span className="text-sm theme-text break-words">{sentence(h)}</span>
                                {h.note && <span className="text-sm theme-text whitespace-pre-wrap wrap-anywhere">{h.note}</span>}
                                <span className="text-xs theme-subtext-color">{MONTHS[at.getMonth()]} {at.getDate()}</span>
                            </li>
                        )
                    })}
                </ul>
            )}
        </div>
    )
}
