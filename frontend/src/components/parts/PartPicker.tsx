import { useEffect, useRef, useState } from "react"
import { Plus, Search } from "lucide-react"
import Button from "@/components/ui/Button"
import Checkbox from "@/components/ui/Checkbox"
import EmptyState from "@/components/ui/EmptyState"
import FormFooter from "@/components/ui/FormFooter"
import Notice from "@/components/ui/Notice"
import Sheet from "@/components/ui/Sheet"
import Skeleton from "@/components/ui/Skeleton"
import PartFormSheet from "@/components/parts/PartFormSheet"
import { NO_FILTERS, filterParts, partLine, type Part } from "@/lib/partsApi"
import { failMessage } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"
import { inputClass } from "@/lib/uiClasses"

/** The most one request to link parts may carry. */
export const MAX_PARTS = 50

/**
 * Choose several parts, or make one on the spot. Render it outside any <form>:
 * the sheet for a new part has a form of its own.
 */
export default function PartPicker({ board, exclude = [], max = MAX_PARTS, onConfirm, onClose }: {
    board: PartBoard
    /** Parts already chosen or linked, which aren't offered again. */
    exclude?: string[]
    /** How many more may be chosen. */
    max?: number
    /** A rejection keeps the picker open and shows why. */
    onConfirm: (parts: Part[]) => void | Promise<void>
    onClose: () => void
}) {
    const [query, setQuery] = useState("")
    const [selected, setSelected] = useState<string[]>([])
    // Parts made here: listed even before the board has a list of its own.
    const [created, setCreated] = useState<Part[]>([])
    const [creating, setCreating] = useState(false)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const listed = new Set(board.parts.map(p => p.id))
    const all = [...created.filter(p => !listed.has(p.id)), ...board.parts]
    const offered = all.filter(p => !exclude.includes(p.id))
    const visible = filterParts(offered, { ...NO_FILTERS, query })
    const chosen = selected.flatMap(id => all.find(p => p.id === id) ?? [])
    const full = chosen.length >= max

    const toggle = (id: string) => setSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id])

    // `onClose` closes whichever picker is open, so one that has gone mustn't call it.
    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])

    async function confirm() {
        setSaving(true)
        setError(null)
        try {
            await onConfirm(chosen)
            if (mounted.current) onClose()
        } catch (err) {
            setError(failMessage(err, "Couldn't link the parts."))
            setSaving(false)
        }
    }

    return (
        <>
            <Sheet title="Link part" onClose={onClose}
                footer={
                    <>
                        {error && <div className="border-t theme-border px-4 md:px-6 py-3"><Notice onDismiss={() => setError(null)}>{error}</Notice></div>}
                        <FormFooter safeArea>
                            <Button variant="text" size="footer" className="md:ml-auto" disabled={saving} onClick={onClose}>Cancel</Button>
                            <Button size="footer" className="flex-1 md:flex-none" disabled={saving || chosen.length === 0} onClick={() => void confirm()}>
                                {saving ? "Linking…" : chosen.length === 0 ? "Link part" : `Link ${chosen.length} ${chosen.length === 1 ? "part" : "parts"}`}
                            </Button>
                        </FormFooter>
                    </>
                }>
                <div className="flex flex-col gap-3">
                    {/* Stays put over a long list. Pulled over the scroller's top padding so no row shows above it. */}
                    <div className="sticky -top-2 z-10 -mt-2 py-2 flex flex-col gap-3 theme-bg">
                        <label className={`${inputClass} flex items-center gap-2 focus-within:ring-2 focus-within:ring-[var(--theme-text-contrast)]`}>
                            <Search size={16} className="shrink-0 theme-subtext-color" aria-hidden="true" />
                            <input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search parts" aria-label="Search parts"
                                className="flex-1 min-w-0 bg-transparent outline-none placeholder:text-[var(--theme-subtext-color)]" />
                        </label>
                        {board.canEdit && (
                            <Button variant="outlined" className="self-start" disabled={full} onClick={() => setCreating(true)}>
                                <Plus size={16} aria-hidden="true" />Create part
                            </Button>
                        )}
                    </div>
                    {board.loadError && <Notice>{board.loadError} <Button variant="text" onClick={() => void board.retryLoad()}>Try again</Button></Notice>}
                    {board.loading && all.length === 0 ? (
                        <div role="status" aria-label="Loading parts" className="flex flex-col gap-2">
                            {[0, 1, 2].map(i => <Skeleton key={i} className="h-12 w-full" />)}
                        </div>
                    ) : visible.length > 0 ? (
                        <ul className="divide-y divide-[var(--theme-border)]">
                            {visible.map(p => {
                                const checked = selected.includes(p.id)
                                const line = partLine(p)
                                return (
                                    <li key={p.id} className="[&_input]:scroll-mt-32">
                                        <label className="flex items-center gap-3 min-h-12 py-2 cursor-pointer">
                                            <Checkbox checked={checked} onChange={() => { if (checked || !full) toggle(p.id) }} />
                                            <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                                                <span className="text-sm font-semibold leading-snug break-words theme-h1-color">{p.name}</span>
                                                {line && <span className="text-xs theme-subtext-color break-words">{line}</span>}
                                            </span>
                                        </label>
                                    </li>
                                )
                            })}
                        </ul>
                    ) : !board.loadError && (
                        <EmptyState variant="screen" title={offered.length > 0 ? "No parts match" : all.length > 0 ? "No other parts" : "No parts yet"} />
                    )}
                </div>
            </Sheet>
            {creating && (
                <PartFormSheet mode="create" board={board} initialName={query.trim()} onClose={() => setCreating(false)}
                    onCreated={part => {
                        setCreated(prev => [part, ...prev])
                        setSelected(prev => [...prev, part.id])
                        // What was typed may no longer match the name it was given.
                        setQuery("")
                    }} />
            )}
        </>
    )
}
