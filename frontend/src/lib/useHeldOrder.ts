import { useEffect, useState } from "react"
import type { InventoryGroup } from "@/lib/inventoryApi"

/** How long the list is left alone before it sorts itself again. */
export const HOLD_MS = 6000

/**
 * Keeps every row where it is while the list is being used, so that a press that
 * changes a row's group can't slide another row under the finger. Call `touch`
 * before anything in the list acts. A different `view` sorts at once.
 */
export function useHeldOrder(groups: InventoryGroup[], view: string, paused: boolean) {
    const [held, setHeld] = useState<{ view: string; groups: InventoryGroup[] } | null>(null)
    if (held && held.view !== view) setHeld(null)

    useEffect(() => {
        if (!held || paused) return
        const timer = setTimeout(() => setHeld(null), HOLD_MS)
        return () => clearTimeout(timer)
    }, [held, paused])

    // A new object each time, which starts the wait again.
    const touch = () => setHeld(h => ({ view, groups: h?.view === view ? h.groups : groups }))
    if (!held || held.view !== view) return { groups, touch }

    const live = new Map(groups.flatMap(g => g.items.map(i => [i.id, i] as const)))
    const kept = held.groups.map(g => ({ ...g, items: g.items.flatMap(i => live.get(i.id) ?? []) }))
    const placed = new Set(kept.flatMap(g => g.items.map(i => i.id)))
    // Added since: into the group they belong in.
    for (const g of groups) {
        const added = g.items.filter(i => !placed.has(i.id))
        if (added.length === 0) continue
        const into = kept.find(k => k.key === g.key)
        if (into) into.items.push(...added)
        else kept.push({ ...g, items: added })
    }
    return { groups: kept.filter(g => g.items.length > 0), touch }
}
