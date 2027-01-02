import { useCallback, useLayoutEffect, useRef } from "react"

// A second tap this soon after a button changed was meant for the one before.
const QUIET_MS = 600

/** For a button whose meaning changes in place: false just after `key` changes. */
export function useSettled(key: string) {
    const last = useRef(key)
    const changed = useRef(0)
    useLayoutEffect(() => {
        if (last.current === key) return
        last.current = key
        changed.current = Date.now()
    }, [key])
    return useCallback(() => Date.now() - changed.current >= QUIET_MS, [])
}
