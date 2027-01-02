import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useIsOffline, useOnboardedUser } from "@/contexts/authContext"
import { useBootstrapped } from "@/contexts/bootstrapContext"
import { confirmDialog } from "@/lib/confirmDialog"
import {
    MAX_QUANTITY, archiveItem, countItem, fetchInventory, orderItem, restoreItem, updateItem,
    type InventoryItem,
} from "@/lib/inventoryApi"
import {
    claimCounts, clearCountError, countError, countsBusy, countsSettled, countsVersion, inTurn, onItem, pending, press,
    subscribeCounts, unsaved,
} from "@/lib/inventoryCounts"
import { can } from "@/lib/permissions"
import { failMessage } from "@/lib/taskFormat"

const OFFLINE_ACTION = "Changing the inventory needs a connection."
const POLL_MS = 30000
const EMPTY: InventoryItem[] = []

export interface Inventory {
    /** Live items, as the server last had them. */
    items: InventoryItem[]
    archivedItems: InventoryItem[] | null
    loadArchived: () => Promise<void>
    archivedError: string | null
    loading: boolean
    loadError: string | null
    retryLoad: () => Promise<void>
    actionError: string | null
    /** Dismisses the message on screen. */
    clearError: () => void
    /** For moving on to something else: a count that wasn't saved stays said. */
    clearActionError: () => void

    offline: boolean
    /** Add, edit, count and order. False offline. */
    canStock: boolean
    canArchive: boolean

    find: (id: string) => InventoryItem | undefined
    applyItem: (item: InventoryItem) => void
    /** The quantity with presses not saved yet counted in. */
    shown: (item: InventoryItem) => number
    canTake: (item: InventoryItem) => boolean
    /** On an ordered item only a press not yet sent can be taken back: more would read as the delivery. */
    canPut: (item: InventoryItem) => boolean
    step: (item: InventoryItem, delta: 1 | -1) => void
    recount: (item: InventoryItem, quantity: number) => Promise<boolean>
    arrived: (item: InventoryItem, quantity: number) => Promise<boolean>
    place: (item: InventoryItem, location: string) => Promise<boolean>
    order: (item: InventoryItem, ordered: boolean) => Promise<boolean>
    archive: (item: InventoryItem) => Promise<void>
    restore: (item: InventoryItem) => Promise<void>
}

/** The inventory and every change to it. Seeds, polls and guards against stale answers as usePartBoard does. */
export function useInventory(): Inventory {
    const user = useOnboardedUser()
    const offline = useIsOffline()
    claimCounts(user.id)
    useSyncExternalStore(subscribeCounts, countsVersion)

    // Only ever GET /inventory's shape: the offline copy shares this key.
    const [seeded, setSeeded] = useBootstrapped<InventoryItem[] | null>("inventory", null)
    const items = seeded ?? EMPTY
    const [archivedItems, setArchived] = useState<InventoryItem[] | null>(null)
    const [archivedError, setArchivedError] = useState<string | null>(null)
    // Items in neither list yet: an archived one opened by a link.
    const [extras, setExtras] = useState<Record<string, InventoryItem>>({})
    const [loading, setLoading] = useState(seeded === null)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)

    const hasItems = useRef(seeded !== null)
    useEffect(() => { if (seeded !== null) hasItems.current = true }, [seeded])
    const mounted = useRef(true)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])
    const changes = useRef(0)

    // Asked again if a change lands, or a count is out, while it's on the way.
    const fetchCurrent = useCallback(async () => {
        for (;;) {
            const asked = changes.current
            const list = await fetchInventory()
            if (!mounted.current) return null
            if (asked === changes.current && !countsBusy()) return list
            await countsSettled()
        }
    }, [])

    const load = useCallback(async () => {
        if (!hasItems.current) setLoading(true)
        setLoadError(null)
        try {
            const list = await fetchCurrent()
            if (!list) return
            setSeeded(list)
            hasItems.current = true
        } catch {
            // A failed refresh keeps what's already shown.
            if (!hasItems.current) setLoadError("Couldn't load the inventory.")
        }
        setLoading(false)
    }, [setSeeded, fetchCurrent])

    useEffect(() => { void load() }, [load])

    const refresh = useCallback(async () => {
        try {
            const list = await fetchCurrent()
            if (!list) return
            setSeeded(list)
            hasItems.current = true
            setLoadError(null)
        } catch {
            // The next tick tries again.
        }
    }, [setSeeded, fetchCurrent])

    useEffect(() => {
        let timer: ReturnType<typeof setInterval> | null = null
        const start = () => { timer ??= setInterval(() => { void refresh() }, POLL_MS) }
        const stop = () => { if (timer !== null) clearInterval(timer); timer = null }
        function onVisibility() {
            if (document.visibilityState === "hidden") stop()
            else { void refresh(); start() }
        }
        if (document.visibilityState === "visible") start()
        document.addEventListener("visibilitychange", onVisibility)
        return () => { stop(); document.removeEventListener("visibilitychange", onVisibility) }
    }, [refresh])

    const loadArchived = useCallback(async () => {
        setArchivedError(null)
        try {
            const list = await fetchInventory(true)
            if (mounted.current) setArchived(list)
        } catch {
            if (mounted.current) setArchivedError("Couldn't load archived items.")
        }
    }, [])

    const applyItem = useCallback((updated: InventoryItem) => {
        changes.current++
        // GET /inventory/{id} adds the history; the list doesn't hold it.
        const item: InventoryItem & { changes?: unknown } = { ...updated }
        delete item.changes
        const archived = item.archived_at !== null
        const without = (list: InventoryItem[]) => list.filter(i => i.id !== item.id)
        const upsert = (list: InventoryItem[]) => [...without(list), item]
        // Never start the list from one item: it would pass for the whole of it.
        if (hasItems.current) setSeeded(prev => prev === null ? prev : archived ? without(prev) : upsert(prev))
        else void refresh()
        setArchived(prev => prev === null ? prev : archived ? upsert(prev) : without(prev))
        setExtras(prev => {
            if (archived || !hasItems.current) return { ...prev, [item.id]: item }
            if (!(item.id in prev)) return prev
            const next = { ...prev }
            delete next[item.id]
            return next
        })
    }, [setSeeded, refresh])

    useEffect(() => onItem(applyItem), [applyItem])

    // A count the server refused means the list here is out of date.
    const refused = countError()
    useEffect(() => { if (refused) void refresh() }, [refused, refresh])

    const find = useCallback(
        (id: string) => seeded?.find(i => i.id === id) ?? extras[id] ?? archivedItems?.find(i => i.id === id),
        [seeded, extras, archivedItems],
    )

    const clearActionError = useCallback(() => setActionError(null), [])
    const clearError = useCallback(() => { setActionError(null); clearCountError() }, [])

    async function attempt(fn: () => Promise<InventoryItem>, fallback: string): Promise<boolean> {
        if (offline) { setActionError(OFFLINE_ACTION); return false }
        setActionError(null)
        try {
            const item = await fn()
            applyItem(item)
            return true
        } catch (err) {
            setActionError(failMessage(err, fallback))
            if ((err as { status?: number }).status === 409) void refresh()
            return false
        }
    }

    const after = (item: InventoryItem, fn: () => Promise<InventoryItem>, fallback: string) =>
        attempt(() => inTurn(item, fn), fallback)

    const shown = (item: InventoryItem) => Math.max(0, item.quantity + unsaved(item.id))
    const allowed = (path: string) => !offline && can(user.permissions, path)
    const canStock = allowed("tasks.participate") && allowed("parts.view")
    const canTake = (item: InventoryItem) => canStock && item.archived_at === null && shown(item) > 0
    const canPut = (item: InventoryItem) => canStock && item.archived_at === null
        && shown(item) < MAX_QUANTITY && (!item.ordered_at || pending(item.id) < 0)

    return {
        items, archivedItems, loadArchived, archivedError,
        loading, loadError, retryLoad: load, actionError: actionError ?? refused?.message ?? null, clearError, clearActionError,
        offline, canStock, canArchive: allowed("parts.edit"),
        find, applyItem, shown, canTake, canPut,
        step: (item, delta) => {
            if (!(delta < 0 ? canTake(item) : canPut(item))) return
            setActionError(null)
            press(item, delta)
        },
        recount: (item, quantity) => after(item, () => countItem(item.id, { quantity }), "Couldn't save the count."),
        // A delivery of none is nothing to send.
        arrived: (item, quantity) => quantity === 0 ? Promise.resolve(true)
            : after(item, () => countItem(item.id, { delta: quantity }), "Couldn't save the count."),
        place: (item, location) => after(item, () => updateItem(item.id, { location }), "Couldn't save the location."),
        order: (item, ordered) => after(item, () => orderItem(item.id, ordered), "Couldn't update the order."),
        archive: async item => {
            const confirmed = await confirmDialog({
                title: "Archive this item?", body: "You can restore it later.", confirmLabel: "Archive", danger: true,
            })
            if (confirmed) await after(item, () => archiveItem(item.id), "Couldn't archive the item.")
        },
        restore: async item => { await attempt(() => restoreItem(item.id), "Couldn't restore the item.") },
    }
}
