import { useEffect, useRef } from "react"
import { hasOverlay } from "./modalStack"

/** Whether focus got where it is by keyboard. */
function byKeyboard(el: Element) {
    try { return el.matches(":focus-visible") } catch { return false }
}

/**
 * The keyboard's way in and out of a list's side panel. Opening a row by keyboard
 * moves focus to the panel, which otherwise comes after every row in tab order;
 * Esc closes it and goes back to the row. Put the ref on the panel, with
 * `tabIndex={-1}`.
 *
 * @param openId what the panel shows, or null while it is closed.
 * @param row the open row's own button.
 */
export function useSidePanelKeys(openId: string | null, row: (id: string) => HTMLElement | null | undefined, onClose: () => void) {
    const panel = useRef<HTMLElement>(null)
    const latest = useRef({ openId, row, onClose })
    useEffect(() => { latest.current = { openId, row, onClose } })

    useEffect(() => {
        const from = document.activeElement
        if (!openId || !from || !byKeyboard(from) || from !== latest.current.row(openId)) return
        panel.current?.focus({ preventScroll: true })
    }, [openId])

    useEffect(() => {
        function onKeyDown(e: KeyboardEvent) {
            const { openId, row, onClose } = latest.current
            // Something inside took it, or a sheet or dialog is over the panel.
            if (e.key !== "Escape" || e.defaultPrevented || !openId || !panel.current || hasOverlay()) return
            const target = e.target as HTMLElement
            // A field outside the panel keeps its own Esc, as a search box clearing.
            if (!panel.current.contains(target) && target.closest("input, textarea, select")) return
            const back = row(openId)
            onClose()
            back?.focus({ preventScroll: false })
        }
        document.addEventListener("keydown", onKeyDown)
        return () => document.removeEventListener("keydown", onKeyDown)
    }, [])

    return panel
}
