import { useEffect, useId, useImperativeHandle, useRef, useState, type KeyboardEvent, type Ref } from "react"
import { Plus, X } from "lucide-react"
import Button from "@/components/ui/Button"
import { NO_FILTERS, filterParts, partLine, type Part } from "@/lib/partsApi"
import { failMessage } from "@/lib/taskFormat"
import type { PartBoard } from "@/lib/usePartBoard"
import { fieldLabelClass, inputClass } from "@/lib/uiClasses"

/** The most one task can be given at once. */
export const MAX_PARTS = 50
const SHOWN = 6
const CREATE = "create"

/** What is typed and not yet taken, for a form saving around the field. */
export type Pending = { part: Part } | { name: string } | { problem: string } | null

type Item = { id: string; name: string }
type Failure = { name: string; message: string; part?: Part }

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * Type a part's name or number and choose it, or make a new one, without leaving
 * the field. Each choice is taken at once and the field is ready for the next.
 */
export default function PartSearch({ board, chosen, extra = [], full = false, onPick, onCreate, onDone, onFailed, commitRef, inputRef }: {
    board: PartBoard
    /** Already linked or chosen: ids aren't offered again, names aren't made again. */
    chosen: { id: string; name: string }[]
    /** Parts made here that the board may not list yet. */
    extra?: Part[]
    /** No more can be taken. */
    full?: boolean
    /** A rejection is shown, and the text comes back for another go. */
    onPick: (part: Part) => void | Promise<void>
    /** Left out for people who may not make parts. */
    onCreate?: (name: string) => void | Promise<void>
    /** Closes the field: a Done button and Esc. Without it the field stays. */
    onDone?: () => void
    /** Told when the field has gone before a failure came back. */
    onFailed?: (message: string) => void
    /** Takes that text as Enter would, for a form's own save. */
    commitRef?: Ref<() => Pending>
    inputRef?: Ref<HTMLInputElement>
}) {
    const id = useId()
    const listId = `${id}-list`
    const wrapper = useRef<HTMLDivElement>(null)
    const [query, setQuery] = useState("")
    // The choice arrowed to, by part: the list can change under it.
    const [moved, setMoved] = useState<string | null>(null)
    // Chosen and still on its way, so a second Enter can't take it again.
    const [sending, setSending] = useState<Item[]>([])
    // Kept until that name is linked or dismissed: the next one is often being typed already.
    const [failures, setFailures] = useState<Failure[]>([])
    const [said, setSaid] = useState("")
    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])

    const needle = query.trim()
    const listed = new Set(board.parts.map(p => p.id))
    const all = [...extra.filter(p => !listed.has(p.id)), ...board.parts]
    const taken = [...chosen, ...sending]
    // A part this field has just made is listed before it is linked.
    const making = (p: Part) => sending.some(s => s.id.startsWith("new ") && same(s.name, p.name))
    const offered = all.filter(p => !taken.some(t => t.id === p.id) && !making(p))
    const isExact = (p: Part) => same(p.name, needle) || same(p.part_number ?? "", needle)
    const found = filterParts(offered, { ...NO_FILTERS, query })
    // The exact one first, so it's never cut off the end.
    const matches = needle && !full ? [...found.filter(isExact), ...found.filter(p => !isExact(p))].slice(0, SHOWN) : []
    const held = needle !== "" && (taken.some(t => same(t.name, needle)) || all.some(p => isExact(p) && taken.some(t => t.id === p.id)))
    // Without the list, "new" can't be told from "already there".
    const waiting = !board.answered
    const canCreate = !!onCreate && needle !== "" && !full && !waiting
    const count = matches.length + (canCreate ? 1 : 0)
    const preferred = matches[0] && isExact(matches[0]) ? 0
        : held ? -1
        : canCreate && !board.loadError ? matches.length
        // Not a near match either: it may turn out to be a new one.
        : waiting && onCreate ? -1
        : matches.length ? 0 : -1
    const keys = [...matches.map(p => p.id), ...(canCreate ? [CREATE] : [])]
    const active = moved !== null && keys.includes(moved) ? keys.indexOf(moved) : preferred
    const open = needle !== ""

    // Room for the choices above a phone keyboard, which leaves only the top half.
    const reveal = useRef(() => {
        const el = wrapper.current
        // Only the sheet's own scroller: scrollIntoView would also slide the sheet's header out of it.
        const scroller = el?.closest("[data-sheet-scroller]")
        if (!el || !scroller) el?.scrollIntoView?.({ block: "nearest" })
        else if (window.innerWidth < 768) scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8
    })
    useEffect(() => { if (open) reveal.current() }, [open, count])
    useEffect(() => {
        const view = window.visualViewport
        const resized = () => { if (wrapper.current?.contains(document.activeElement)) reveal.current() }
        view?.addEventListener("resize", resized)
        return () => view?.removeEventListener("resize", resized)
    }, [])

    async function take(item: Item, run: () => void | Promise<void>, part?: Part, typed = "") {
        setSaid("")
        setSending(prev => [...prev, item])
        try {
            await run()
            if (mounted.current) {
                setFailures(prev => prev.filter(f => !same(f.name, item.name)))
                setSaid(`Linked ${item.name}.`)
            }
        } catch (err) {
            const message = failMessage(err, `Couldn't link ${item.name}.`)
            if (!mounted.current) return onFailed?.(message)
            setFailures(prev => [...prev.filter(f => !same(f.name, item.name)), { name: item.name, message, part }])
            setQuery(now => now || typed)
        }
        if (mounted.current) setSending(prev => prev.filter(x => x !== item))
    }

    const pick = (part: Part, typed?: string) => take({ id: part.id, name: part.name }, () => onPick(part), part, typed)
    const make = (name: string, typed?: string) => take({ id: `new ${name}`, name }, () => onCreate?.(name), undefined, typed)

    function choose(index: number) {
        const part = matches[index]
        if (!part && !(canCreate && index === matches.length)) return
        setQuery("")
        setMoved(null)
        if (part) void pick(part, query)
        else void make(needle, query)
    }

    function retry(failure: Failure) {
        if (sending.some(x => same(x.name, failure.name))) return
        // One that was made and not linked is in the list now, and is not made again.
        const part = failure.part ?? all.find(p => same(p.name, failure.name))
        if (!part && !onCreate) return
        setQuery(now => same(now, failure.name) ? "" : now)
        if (part) void pick(part)
        else void make(failure.name)
    }

    function commit(): Pending {
        if (!needle || (held && moved === null)) return null
        const part = matches[active]
        // A near match is taken only if it was arrowed to.
        const chosen = part && (isExact(part) || moved !== null) ? { part } : canCreate && active === matches.length ? { name: needle } : null
        if (!chosen) return { problem: full ? `${MAX_PARTS} parts is the most at once. Clear the Link part field.` : "Choose a part for what you typed, or clear the Link part field." }
        setQuery("")
        setMoved(null)
        return chosen
    }
    useImperativeHandle(commitRef, () => commit)

    function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
        if (e.key === "Enter") {
            // Never submits a form around the field.
            e.preventDefault()
            if (!e.nativeEvent.isComposing && active >= 0) choose(active)
        } else if (e.key === "Escape") {
            // Handled here only while there is something to close, so Esc still leaves the sheet around.
            if (!onDone && !query) return
            e.preventDefault()
            e.stopPropagation()
            if (onDone) onDone()
            else setQuery("")
        } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && count) {
            e.preventDefault()
            const step = e.key === "ArrowDown" ? 1 : -1
            setMoved(keys[active < 0 ? (step > 0 ? 0 : count - 1) : (active + step + count) % count])
        }
    }

    const option = (index: number) => ({
        id: `${id}-${index}`,
        role: "option",
        "aria-selected": index === active,
        // Choosing must not take focus, or the phone keyboard would drop.
        onMouseDown: (e: { preventDefault: () => void }) => e.preventDefault(),
        onClick: () => choose(index),
        // Not on enter: that also fires when the list opens under a resting pointer.
        onMouseMove: () => setMoved(keys[index]),
        className: "min-h-12 md:min-h-10 px-3 py-1.5 rounded-lg flex flex-col justify-center cursor-pointer",
        style: { background: index === active ? "var(--ag-grid-hover-bg)" : undefined },
    })

    return (
        <div ref={wrapper} className="flex flex-col gap-2 scroll-mt-2">
            <label htmlFor={id} className={fieldLabelClass}>Link part</label>
            <div className="flex items-center gap-2">
                <input ref={inputRef} id={id} value={query} autoFocus maxLength={200} autoComplete="off" enterKeyHint="done"
                    placeholder="Part name or number" role="combobox" aria-expanded={open && count > 0} aria-controls={listId}
                    aria-autocomplete="list" aria-activedescendant={open && active >= 0 ? `${id}-${active}` : undefined}
                    onChange={e => { setQuery(e.target.value); setMoved(null) }} onKeyDown={onKeyDown}
                    className={`${inputClass} flex-1 min-w-0`} />
                {onDone && <Button variant="text" className="shrink-0 px-2" onClick={onDone}>Done</Button>}
            </div>
            <div id={listId} role="listbox" aria-label="Matching parts" hidden={!open || count === 0}
                className="flex flex-col rounded-xl border theme-border p-1">
                {open && matches.map((p, i) => (
                    <div key={p.id} {...option(i)}>
                        <span className="text-sm font-semibold leading-snug break-words theme-h1-color">{p.name}</span>
                        {partLine(p) && <span className="text-xs theme-subtext-color break-words">{partLine(p)}</span>}
                    </div>
                ))}
                {open && canCreate && (
                    <div {...option(matches.length)}>
                        <span className="flex items-center gap-2 text-sm font-semibold break-all theme-text-contrast">
                            <Plus size={14} className="shrink-0" aria-hidden="true" />Create "{needle}"
                        </span>
                    </div>
                )}
            </div>
            {open && (held ? <p className="text-xs theme-subtext-color">Already linked.</p>
                : waiting && preferred < 0 ? <p role="status" className="text-xs theme-subtext-color">Loading parts…</p>
                : count === 0 && <p className="text-xs theme-subtext-color">{full ? `${MAX_PARTS} parts is the most at once.`
                    : onCreate ? "No parts match." : "No parts match. Ask CAD or manufacturing to add it."}</p>)}
            {board.loadError && <p className="text-xs theme-subtext-color">{board.loadError} <Button variant="text" onClick={() => void board.retryLoad()}>Try again</Button></p>}
            {failures.map(f => (
                <div key={f.name} className="flex items-center gap-2">
                    <p role="alert" className="flex-1 min-w-0 text-xs theme-danger break-words">
                        {failures.length > 1 && !f.message.includes(f.name) ? `${f.name}: ` : ""}{f.message}
                    </p>
                    <Button variant="text" className="shrink-0 px-2" aria-label={`Try again, ${f.name}`} aria-disabled={sending.some(x => same(x.name, f.name))}
                        onMouseDown={e => e.preventDefault()} onClick={() => retry(f)}>Try again</Button>
                    <Button variant="icon" className="shrink-0" aria-label={`Dismiss, ${f.name}`} onMouseDown={e => e.preventDefault()}
                        onClick={() => setFailures(prev => prev.filter(x => x !== f))}><X size={14} aria-hidden="true" /></Button>
                </div>
            ))}
            <span role="status" className="sr-only">{said}</span>
        </div>
    )
}
