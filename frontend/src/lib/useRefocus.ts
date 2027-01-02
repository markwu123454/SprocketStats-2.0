import { useEffect, useRef } from "react"

/**
 * Puts focus back once what had it has gone: after the next render, on the first
 * of `selectors` found inside the element the ref is on.
 */
export function useRefocus<T extends HTMLElement>() {
    const root = useRef<T>(null)
    const wanted = useRef<string[] | null>(null)
    useEffect(() => {
        const selectors = wanted.current
        if (!selectors) return
        wanted.current = null
        for (const selector of selectors) {
            const found = root.current?.querySelector<HTMLElement>(selector)
            if (found) {
                found.focus()
                return
            }
        }
    })
    const refocus = (...selectors: string[]) => { wanted.current = selectors }
    return [root, refocus] as const
}
