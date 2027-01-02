/**
 * Quick presses of - and + add up into one request per item. Kept outside any
 * component, so leaving the view neither loses a count nor sends it twice.
 */

import { countItem, type InventoryItem } from "@/lib/inventoryApi"
import { failMessage } from "@/lib/taskFormat"

/** How long after the last press the total is sent. */
export const COUNT_DELAY_MS = 900

interface Entry {
    name: string
    /** Pressed and not sent yet. */
    pending: number
    /** On its way. */
    sending: number
    timer: ReturnType<typeof setTimeout> | null
    /** Everything sent for this item, one after another. */
    tail: Promise<unknown>
}

const entries = new Map<string, Entry>()
const watchers = new Set<() => void>()
const takers = new Set<(item: InventoryItem) => void>()
let failure: { id: string; message: string } | null = null
let version = 0
let busy = 0
let idle: (() => void)[] = []
let owner: string | null = null

const changed = () => { version++; watchers.forEach(w => w()) }

export function subscribeCounts(watcher: () => void): () => void {
    watchers.add(watcher)
    return () => { watchers.delete(watcher) }
}

/** Changes whenever anything here does; for useSyncExternalStore. */
export const countsVersion = () => version

/** What has been pressed that the server's quantity doesn't show yet. */
export function unsaved(id: string): number {
    const e = entries.get(id)
    return e ? e.pending + e.sending : 0
}

/** Pressed and not sent yet, so it can still be taken back. */
export const pending = (id: string) => entries.get(id)?.pending ?? 0

/** The last count that couldn't be saved, and whose it was. */
export const countError = () => failure
export function clearCountError() {
    if (failure === null) return
    failure = null
    changed()
}

/** Hears every item the server sends back, from a count or from `publishItem`. */
export function onItem(taker: (item: InventoryItem) => void): () => void {
    takers.add(taker)
    return () => { takers.delete(taker) }
}
export const publishItem = (item: InventoryItem) => takers.forEach(t => t(item))

/** True while a count is on its way: a list fetched now may or may not include it. */
export const countsBusy = () => busy > 0
export const countsSettled = () => busy === 0 ? Promise.resolve() : new Promise<void>(done => { idle.push(done) })

function entry(item: Pick<InventoryItem, "id" | "name">): Entry {
    let e = entries.get(item.id)
    if (!e) {
        e = { name: item.name, pending: 0, sending: 0, timer: null, tail: Promise.resolve() }
        entries.set(item.id, e)
    }
    e.name = item.name
    return e
}

/** One press. The caller keeps it from going below none, or above zero on an ordered item. */
export function press(item: Pick<InventoryItem, "id" | "name">, delta: number): void {
    const e = entry(item)
    e.pending += delta
    if (failure?.id === item.id) failure = null
    if (e.timer !== null) clearTimeout(e.timer)
    // Pressed and taken back: there is nothing to send.
    e.timer = e.pending === 0 ? null : setTimeout(() => { void flushCount(item.id) }, COUNT_DELAY_MS)
    changed()
}

/**
 * Sends what's waiting for an item. Resolves once everything sent for it has landed.
 * `now` doesn't wait for what's already out: a closing page never hears that answer,
 * and one amount taken from another can arrive in either order.
 */
export function flushCount(id: string, now = false): Promise<unknown> {
    const e = entries.get(id)
    if (!e) return Promise.resolve()
    if (e.timer !== null) clearTimeout(e.timer)
    e.timer = null
    const delta = e.pending
    if (delta === 0) return e.tail
    e.pending = 0
    e.sending += delta
    busy++
    const who = owner
    const send = async () => {
        try {
            const item = await countItem(id, { delta })
            if (who !== owner) return
            if (failure?.id === id) failure = null
            publishItem(item)
        } catch (err) {
            if (who === owner) failure = { id, message: `${e.name}: ${failMessage(err, "Couldn't save the count.")}` }
        } finally {
            e.sending -= delta
            busy--
            changed()
            if (busy === 0) { idle.forEach(done => done()); idle = [] }
        }
    }
    e.tail = now ? Promise.all([e.tail, send()]) : e.tail.then(send)
    // Sent is not the same as pressed: what can still be taken back has changed.
    changed()
    return e.tail
}

/** Runs another change to an item in its turn: after the presses already made, before any made later. */
export function inTurn<T>(item: Pick<InventoryItem, "id" | "name">, change: () => Promise<T>): Promise<T> {
    void flushCount(item.id)
    const e = entry(item)
    const done = e.tail.then(change)
    e.tail = done.catch(() => {})
    return done
}

export function flushAll(): void {
    for (const id of entries.keys()) void flushCount(id, true)
}

/** Forgets the last member's presses when someone else signs in. */
export function claimCounts(userId: string): void {
    if (owner === userId) return
    for (const e of entries.values()) if (e.timer !== null) clearTimeout(e.timer)
    entries.clear()
    failure = null
    owner = userId
}

if (typeof window !== "undefined") {
    window.addEventListener("pagehide", flushAll)
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushAll() })
}
