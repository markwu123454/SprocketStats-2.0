import { useCallback, useEffect, useRef } from "react"

/**
 * Keeps focus in a list when a row's remove button goes with its row: on to the
 * next row's, then the add button, then the first button of the panel around it.
 * Remove buttons carry `data-remove`.
 */
export function useRemovalFocus<Add extends HTMLElement = HTMLButtonElement>(rows: unknown) {
    const section = useRef<HTMLDivElement>(null)
    const addButton = useRef<Add>(null)
    const removed = useRef<{ index: number; button: HTMLElement; fallback: HTMLElement | null } | null>(null)
    useEffect(() => {
        const gone = removed.current
        if (!gone || gone.button.isConnected) return
        removed.current = null
        if (document.activeElement !== document.body) return
        const buttons = section.current?.querySelectorAll<HTMLElement>("[data-remove]")
        const next = buttons?.[Math.min(gone.index, buttons.length - 1)]
        const target = next ?? addButton.current ?? gone.fallback
        target?.focus()
    }, [rows])
    /** Call while the row is still there, just before taking it out. */
    const removing = useCallback((index: number, button: HTMLElement) => {
        removed.current = { index, button, fallback: button.closest("[role=dialog], aside")?.querySelector("button") ?? null }
    }, [])
    return { section, addButton, removing }
}
