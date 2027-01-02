// Typed client for the `/inventory` router.

import { apiFetch } from "@/lib/tasksApi"

export interface InventoryItem {
    id: string
    name: string
    quantity: number
    location: string | null
    /** Running low at this many or fewer; null = only once it has run out. */
    low_at: number | null
    link: string | null
    note: string | null
    /** The part these are spares of. */
    part_id: string | null
    part_name: string | null
    part_number: string | null
    ordered_at: string | null
    ordered_by: string | null
    ordered_by_name: string | null
    created_by: string | null
    created_by_name: string | null
    archived_at: string | null
    created_at: string
    updated_at: string
}

export interface InventoryChange {
    id: number
    delta: number
    quantity_after: number
    by_user: string | null
    by_name: string | null
    created_at: string
}

export interface InventoryItemDetail extends InventoryItem {
    /** Newest first. */
    changes: InventoryChange[]
}

export interface ItemFields {
    name: string
    location?: string | null
    low_at?: number | null
    link?: string | null
    note?: string | null
}

export const MAX_QUANTITY = 100000

/** The server's rule, and the only copy of it here. */
export function needsOrder(item: Pick<InventoryItem, "quantity" | "low_at" | "ordered_at">): boolean {
    return !item.ordered_at && item.quantity <= (item.low_at ?? 0)
}

export interface InventoryGroup {
    key: "order" | "coming" | "rest"
    /** Null when it's the only group and needs no telling apart. */
    heading: string | null
    items: InventoryItem[]
}

/**
 * What needs ordering, then what's on the way, then everything else; each by name.
 * `uncounted` is an item whose first quantity is still being typed: its 0 asks for nothing.
 */
export function groupInventory(items: InventoryItem[], uncounted: string | null = null): InventoryGroup[] {
    const sorted = [...items].sort((a, b) => a.name.localeCompare(b.name))
    const low = (i: InventoryItem) => i.id !== uncounted && needsOrder(i)
    const groups: InventoryGroup[] = [
        { key: "order", heading: "Needs ordering", items: sorted.filter(low) },
        { key: "coming", heading: "On the way", items: sorted.filter(i => i.ordered_at) },
        { key: "rest", heading: "In stock", items: sorted.filter(i => !i.ordered_at && !low(i)) },
    ]
    const used = groups.filter(g => g.items.length > 0)
    return used.length === 1 && used[0].key === "rest" ? [{ ...used[0], heading: null }] : used
}

export function searchInventory(items: InventoryItem[], query: string): InventoryItem[] {
    const q = query.trim().toLowerCase()
    return q ? items.filter(i => i.name.toLowerCase().includes(q) || (i.location ?? "").toLowerCase().includes(q)) : items
}

const post = <T>(path: string, body?: unknown, init?: RequestInit) =>
    apiFetch<T>(path, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...init })

/** Shop wifi can leave a request hanging, and everything after it waits. */
export const SEND_LIMIT_MS = 15000

async function timed<T>(send: (init: RequestInit) => Promise<T>): Promise<T> {
    const limit = new AbortController()
    const timer = setTimeout(() => limit.abort(), SEND_LIMIT_MS)
    try {
        return await send({ signal: limit.signal })
    } finally {
        clearTimeout(timer)
    }
}

export function fetchInventory(archived = false): Promise<InventoryItem[]> {
    return apiFetch<InventoryItem[]>(archived ? "/inventory?archived=true" : "/inventory")
}

export function fetchItem(id: string): Promise<InventoryItemDetail> {
    return apiFetch<InventoryItemDetail>(`/inventory/${encodeURIComponent(id)}`)
}

/** A 409 for a name already there carries that item's id on the error. */
export function createItem(input: ItemFields & { quantity?: number }): Promise<InventoryItem> {
    return post<InventoryItem>("/inventory", input)
}

export function updateItem(id: string, patch: Partial<ItemFields>): Promise<InventoryItem> {
    return apiFetch<InventoryItem>(`/inventory/${id}`, { method: "PATCH", body: JSON.stringify(patch) })
}

/** `delta` takes or adds; `quantity` is a recount. Kept alive so a count survives the page closing. */
export function countItem(id: string, change: { delta: number } | { quantity: number }): Promise<InventoryItem> {
    return timed(init => post<InventoryItem>(`/inventory/${id}/count`, change, { keepalive: true, ...init }))
}

export function orderItem(id: string, ordered: boolean): Promise<InventoryItem> {
    return timed(init => post<InventoryItem>(`/inventory/${id}/order`, { ordered }, init))
}

export function archiveItem(id: string): Promise<InventoryItem> {
    return timed(init => post<InventoryItem>(`/inventory/${id}/archive`, undefined, init))
}

export function restoreItem(id: string): Promise<InventoryItem> {
    return post<InventoryItem>(`/inventory/${id}/restore`)
}

export function addSpares(partId: string, quantity: number): Promise<InventoryItem> {
    return post<InventoryItem>(`/parts/${partId}/spares`, { quantity })
}
