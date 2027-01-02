import { useEffect, useRef, type FocusEvent, type RefObject } from "react"

/**
 * Keeps the keyboard's place when the focused button goes away: to its row's own
 * button, else the row now in that place, else `fallback`. Rows carry
 * `data-part-id` and their own button comes first. Put the handlers on `section`.
 */
export function useKeepFocus(section: RefObject<HTMLElement | null>, fallback: () => HTMLElement | null | undefined) {
    const last = useRef<{ el: HTMLElement; row: string | undefined; index: number } | null>(null)
    const rows = () => [...section.current?.querySelectorAll<HTMLElement>("[data-part-id]") ?? []]
    const indexOf = (id: string | undefined) => rows().findIndex(r => r.dataset.partId === id)

    useEffect(() => {
        const was = last.current
        if (!was) return
        if (was.el.isConnected) { was.index = indexOf(was.row); return }
        last.current = null
        if (document.activeElement !== document.body) return
        const list = rows()
        const row = list[indexOf(was.row)] ?? (was.index >= 0 ? list[Math.min(was.index, list.length - 1)] : undefined)
        const target = row?.querySelector("button") ?? fallback() ?? list[0]?.querySelector("button")
        target?.focus({ preventScroll: true })
    })

    return {
        onFocus(e: FocusEvent<HTMLElement>) {
            const el = e.target as HTMLElement
            // A sheet opened from here sends its events through too.
            if (!e.currentTarget.contains(el)) return
            const row = el.closest<HTMLElement>("[data-part-id]")?.dataset.partId
            last.current = { el, row, index: indexOf(row) }
        },
        onBlur(e: FocusEvent<HTMLElement>) {
            const el = e.target
            // Left for nowhere by choice, not because it was taken away.
            if (!e.relatedTarget) queueMicrotask(() => { if (last.current?.el === el && el.isConnected) last.current = null })
        },
    }
}
