import { useCallback, useSyncExternalStore } from "react"

// Half-written questions and answers, by person and part. Outside the details, which unmount
// when they close, when another part is opened and when the side panel becomes a sheet.
const drafts = new Map<string, string>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
}

function write(key: string, value: string) {
    if (value) drafts.set(key, value)
    else drafts.delete(key)
    listeners.forEach(listener => listener())
}

export function useQuestionDraft(key: string): [string, (value: string) => void] {
    const draft = useSyncExternalStore(subscribe, () => drafts.get(key) ?? "")
    return [draft, useCallback((value: string) => write(key, value), [key])]
}

export function clearQuestionDrafts() {
    drafts.clear()
}
