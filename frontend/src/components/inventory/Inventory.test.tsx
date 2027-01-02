// @vitest-environment jsdom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, useLocation } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BootstrapLatestContext, createBootstrapLatest } from "@/contexts/bootstrapContext"
import { groupInventory, searchInventory, type InventoryItem } from "@/lib/inventoryApi"
import { COUNT_DELAY_MS } from "@/lib/inventoryCounts"
import { UNDO_AFTER_MS } from "@/components/inventory/ItemRow"
import { HOLD_MS } from "@/lib/useHeldOrder"
import type { Part } from "@/lib/partsApi"

const mocks = vi.hoisted(() => ({
    user: "u1", perms: {} as Record<string, Record<string, boolean>>, offline: false,
    fetchInventory: vi.fn(), fetchItem: vi.fn(), createItem: vi.fn(), updateItem: vi.fn(), countItem: vi.fn(),
    orderItem: vi.fn(), archiveItem: vi.fn(), restoreItem: vi.fn(), addSpares: vi.fn(),
    fetchParts: vi.fn(), confirmDialog: vi.fn(),
}))
vi.mock("@/contexts/authContext", () => ({
    useOnboardedUser: () => ({ id: mocks.user, permissions: mocks.perms }),
    useIsOffline: () => mocks.offline,
}))
vi.mock("@/contexts/pageHeaderContext", () => ({ usePageHeader: () => undefined }))
vi.mock("@/lib/confirmDialog", () => ({ confirmDialog: mocks.confirmDialog }))
vi.mock("@/lib/inventoryApi", async original => ({
    ...await original<typeof import("@/lib/inventoryApi")>(),
    fetchInventory: mocks.fetchInventory, fetchItem: mocks.fetchItem, createItem: mocks.createItem, updateItem: mocks.updateItem,
    countItem: mocks.countItem, orderItem: mocks.orderItem, archiveItem: mocks.archiveItem, restoreItem: mocks.restoreItem, addSpares: mocks.addSpares,
}))
vi.mock("@/lib/partsApi", async original => ({
    ...await original<typeof import("@/lib/partsApi")>(),
    fetchParts: mocks.fetchParts, fetchPartNotes: async () => [],
    fetchPart: async (id: string) => ({ ...(await mocks.fetchParts() as Part[]).find(p => p.id === id)!, tasks: [], files: [], handoffs: [] }),
}))

import PartsPage from "@/pages/PartsPage"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const item = (over: Partial<InventoryItem> = {}): InventoryItem => ({
    id: "i1", name: "608 bearing", quantity: 10, location: "Bin A1", low_at: 2, link: null, note: null,
    part_id: null, part_name: null, part_number: null, ordered_at: null, ordered_by: null, ordered_by_name: null,
    created_by: "u1", created_by_name: "Maya", archived_at: null, created_at: "2026-10-03T12:00:00Z", updated_at: "2026-10-03T12:00:00Z", ...over,
})
const bearing = item()
const belt = item({ id: "i2", name: "Belt", quantity: 1, location: "Drawer 3", low_at: 2 })
const motor = item({ id: "i3", name: "Motor", quantity: 0, location: null, low_at: null, ordered_at: "2026-10-04T12:00:00Z", ordered_by_name: "Sam" })

const MEMBER = { parts: { view: true }, tasks: { view: true, participate: true } }
const EDITOR = { parts: { view: true, edit: true }, tasks: { view: true, participate: true } }
const ALUMNI = { parts: { view: true }, tasks: { view: true, participate: false } }

let root: Root
let host: HTMLElement
let store: ReturnType<typeof createBootstrapLatest>
let search = ""
let users = 0
let server: InventoryItem[]
// Answers a test never gives. Counts are kept outside React, so each is ended afterwards.
const hung: (() => void)[] = []
const hang = () => new Promise<never>((_, reject) => { hung.push(() => reject(new Error("gave up"))) })
function Probe() {
    search = useLocation().search
    return null
}
const renderPage = async (url = "/parts?view=inventory") => {
    await act(async () => root.render(createElement(BootstrapLatestContext.Provider, { value: store },
        createElement(MemoryRouter, { initialEntries: [url] }, createElement(PartsPage), createElement(Probe)))))
}
const buttons = () => [...document.querySelectorAll("button")]
const nameOf = (b: Element) => b.getAttribute("aria-label") ?? b.textContent?.trim() ?? ""
const find = (name: string) => buttons().find(b => nameOf(b) === name)
const button = (name: string) => {
    const found = find(name)
    if (!found) throw new Error(`No button "${name}" among: ${buttons().map(nameOf).join(" | ")}`)
    return found
}
const click = async (name: string) => { await act(async () => button(name).click()) }
const wait = async (ms = COUNT_DELAY_MS) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
const row = (id: string) => document.querySelector<HTMLElement>(`li[data-item-id='${id}']`)!
const openRow = async (id: string) => { await act(async () => row(id).querySelector("button")!.click()) }
/** Headings and names, top to bottom. */
const listed = () => [...document.querySelectorAll("ul > li")].map(li => li.querySelector("h2 span")?.textContent ?? li.querySelector("button span")?.textContent)
const input = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label='${label}']`)!
const labelled = (text: string) => [...document.querySelectorAll("label")].find(l => l.textContent === text)?.control as HTMLInputElement
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value)
        el.dispatchEvent(new Event("input", { bubbles: true }))
    })
}
const enter = async (el: HTMLInputElement) => { await act(async () => el.form!.requestSubmit()) }
const conflict = (message: string, id?: string) => Object.assign(new Error(message), { status: 409, id })
const width = (px: number) => Object.defineProperty(window, "innerWidth", { value: px, configurable: true })

beforeEach(() => {
    vi.useFakeTimers()
    width(1440)
    window.matchMedia = ((query: string) => ({ matches: /max-width/.test(query) && window.innerWidth < 768, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
    globalThis.CSS ??= { escape: (s: string) => s } as typeof CSS
    vi.resetAllMocks()
    // Unsent presses belong to a member, so a new one starts with none.
    mocks.user = `u${++users}`
    mocks.perms = EDITOR
    mocks.offline = false
    server = [bearing, belt, motor]
    mocks.fetchInventory.mockImplementation(async (archived?: boolean) => server.filter(i => !!i.archived_at === !!archived))
    mocks.fetchParts.mockResolvedValue([])
    mocks.fetchItem.mockImplementation(async (id: string) => ({ ...server.find(i => i.id === id)!, changes: [] }))
    mocks.countItem.mockImplementation(async (id: string, change: { delta?: number; quantity?: number }) => {
        const before = server.find(i => i.id === id)!
        const now = {
            ...before, quantity: change.quantity ?? before.quantity + change.delta!,
            ordered_at: (change.delta ?? 0) > 0 ? null : before.ordered_at,
        }
        server = server.map(i => i.id === id ? now : i)
        return now
    })
    mocks.confirmDialog.mockResolvedValue(true)
    store = createBootstrapLatest()
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(async () => {
    act(() => root.unmount())
    host.remove()
    hung.splice(0).forEach(end => end())
    await vi.advanceTimersByTimeAsync(COUNT_DELAY_MS)
    vi.useRealTimers()
})

describe("grouping and search", () => {
    it("puts what needs ordering first, then what's on the way, then the rest by name", () => {
        const out = item({ id: "o", name: "Zip ties", quantity: 0, low_at: null })
        const groups = groupInventory([motor, bearing, out, belt])
        expect(groups.map(g => [g.heading, g.items.map(i => i.name)])).toEqual([
            ["Needs ordering", ["Belt", "Zip ties"]], ["On the way", ["Motor"]], ["In stock", ["608 bearing"]],
        ])
    })

    it("has no heading for an empty group, or for the rest on its own", () => {
        expect(groupInventory([bearing]).map(g => g.heading)).toEqual([null])
        expect(groupInventory([motor]).map(g => g.heading)).toEqual(["On the way"])
    })

    it("searches names and locations", () => {
        expect(searchInventory([bearing, belt], "drawer")).toEqual([belt])
        expect(searchInventory([bearing, belt], "608")).toEqual([bearing])
    })
})

describe("the list", () => {
    it("is the other half of the Parts page, with a count of what needs ordering", async () => {
        await renderPage("/parts")
        await click("Inventory, 1 to order")
        expect(search).toBe("?view=inventory")
        expect(listed()).toEqual(["Needs ordering", "Belt", "On the way", "Motor", "In stock", "608 bearing"])
        await click("All parts 0")
        expect(search).toBe("")
        expect(document.querySelector("input[aria-label='Search parts']")).toBeTruthy()
    })

    it("keeps Mine in the link, and the inventory drops what was open", async () => {
        await renderPage("/parts?view=mine&part=gone")
        expect(document.querySelector("[role=radio][aria-checked=true]")?.textContent).toBe("Mine 0")
        await click("Inventory, 1 to order")
        expect(search).toBe("?view=inventory")
        await click("Mine 0")
        expect(search).toBe("?view=mine")
    })

    it("has one empty state, only when there's nothing at all", async () => {
        server = []
        await renderPage()
        expect(host.textContent).toContain("Nothing in the inventory yet")
        expect(find("Inventory")).toBeTruthy()
        expect(find("New item")).toBeTruthy()
    })
})

describe("counting", () => {
    it("adds quick presses up into one request", async () => {
        await renderPage()
        for (let i = 0; i < 3; i++) await click("Take one 608 bearing")
        expect(row("i1").textContent).toContain("Quantity 7")
        expect(mocks.countItem).not.toHaveBeenCalled()
        await wait()
        expect(mocks.countItem.mock.calls).toEqual([["i1", { delta: -3 }]])
        expect(row("i1").textContent).toContain("Quantity 7")
    })

    it("sends nothing when a press is taken back in time", async () => {
        await renderPage()
        await click("Take one 608 bearing")
        await click("Add one 608 bearing")
        await wait()
        expect(mocks.countItem).not.toHaveBeenCalled()
    })

    it("keeps presses made while one request is out, and a list fetched meanwhile", async () => {
        await renderPage()
        let land!: () => void
        const answer = mocks.countItem.getMockImplementation()!
        mocks.countItem.mockImplementationOnce((...args) => new Promise(resolve => { land = () => resolve(answer(...args)) }))
        await click("Take one 608 bearing")
        await wait()
        await click("Take one 608 bearing")
        await act(async () => land())
        await wait()
        expect(mocks.countItem.mock.calls.map(c => c[1])).toEqual([{ delta: -1 }, { delta: -1 }])
        expect(row("i1").textContent).toContain("Quantity 8")
    })

    it("leaves a pressed row where it is until the list is left alone", async () => {
        await renderPage()
        const before = listed()
        for (let i = 0; i < 8; i++) await click("Take one 608 bearing")
        await wait()
        // Saved and low: it offers to order where it is, and the count says so.
        expect(listed()).toEqual(before)
        expect(find("Mark 608 bearing ordered")).toBeTruthy()
        expect(find("Inventory, 2 to order")).toBeTruthy()
        // Another press keeps it held.
        await wait(HOLD_MS - 2000)
        await click("Take one 608 bearing")
        await wait(HOLD_MS - 100)
        expect(listed()).toEqual(before)
        await wait(200)
        expect(listed().indexOf("608 bearing")).toBeLessThan(listed().indexOf("On the way"))
    })

    it("sorts again at once when the search changes", async () => {
        await renderPage()
        for (let i = 0; i < 8; i++) await click("Take one 608 bearing")
        await wait()
        await type(input("Search inventory"), "bearing")
        expect(listed()).toEqual(["Needs ordering", "608 bearing"])
    })

    it("doesn't count a press twice when a poll already includes it", async () => {
        await renderPage()
        const answer = mocks.countItem.getMockImplementation()!
        let land!: () => void
        // The server has it at once; the answer is what's slow.
        mocks.countItem.mockImplementationOnce(async (...args) => {
            const now = await answer(...args)
            await new Promise<void>(done => { land = done })
            return now
        })
        await click("Take one 608 bearing")
        await wait()
        await click("Take one 608 bearing")
        await wait(30000)
        expect(row("i1").textContent).toContain("Quantity 8")
        await act(async () => land())
        await wait()
        expect(row("i1").textContent).toContain("Quantity 8")
    })

    it("asks again when a list asked for before a change answers after it", async () => {
        await renderPage()
        const old = [...server]
        let land!: () => void
        mocks.fetchInventory.mockImplementationOnce(() => new Promise(done => { land = () => done(old) }))
        await wait(30000)
        await click("Take one 608 bearing")
        await wait()
        await act(async () => land())
        expect(row("i1").textContent).toContain("Quantity 9")
    })

    it("looks for other people's counts now and then", async () => {
        await renderPage()
        server = [{ ...bearing, quantity: 3 }, belt, motor]
        await wait(30000)
        expect(row("i1").textContent).toContain("Quantity 3")
    })

    it("sends at once when the page closes, even behind a count already out", async () => {
        await renderPage()
        await click("Take one 608 bearing")
        await act(async () => { window.dispatchEvent(new Event("pagehide")) })
        expect(mocks.countItem.mock.calls).toEqual([["i1", { delta: -1 }]])

        mocks.countItem.mockImplementationOnce(hang)
        await click("Take one 608 bearing")
        await wait()
        await click("Take one 608 bearing")
        await act(async () => { window.dispatchEvent(new Event("pagehide")) })
        expect(mocks.countItem).toHaveBeenCalledTimes(3)
    })

    it("counts what was pressed before a recount first, and after it last", async () => {
        await renderPage()
        await openRow("i1")
        for (let i = 0; i < 3; i++) await click("Take one 608 bearing")
        const answer = mocks.countItem.getMockImplementation()!
        let land!: () => void
        mocks.countItem.mockImplementationOnce(answer).mockImplementationOnce((...args) => new Promise(done => { land = () => done(answer(...args)) }))
        await click("Recount, 7 now")
        const box = input("How many there are")
        // What's on screen, so saving it as it stands undoes nothing.
        expect(box.value).toBe("7")
        await type(box, "20")
        await enter(box)
        await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("aside button[aria-label='Take one 608 bearing']")][0].click() })
        await wait()
        expect(mocks.countItem.mock.calls.map(c => c[1])).toEqual([{ delta: -3 }, { quantity: 20 }])
        await act(async () => land())
        expect(mocks.countItem.mock.calls.map(c => c[1])).toEqual([{ delta: -3 }, { quantity: 20 }, { delta: -1 }])
        expect(row("i1").textContent).toContain("Quantity 19")
    })

    it("keeps a failed count said until that item is counted again", async () => {
        await renderPage()
        mocks.countItem.mockRejectedValueOnce(conflict("Only 0 left"))
        await click("Take one Belt")
        await wait()
        await click("Take one 608 bearing")
        await wait()
        await openRow("i1")
        const alert = () => document.querySelector("[role=alert]")?.textContent ?? ""
        expect(alert()).toContain("Belt: Only 0 left")
        await click("Close item details")
        await click("All parts")
        expect(alert()).toContain("Belt: Only 0 left")
        await click("Inventory, 1 to order")
        await click("Take one Belt")
        expect(alert()).toBe("")
    })

    it("asks for the list again after a refused count", async () => {
        await renderPage()
        mocks.countItem.mockRejectedValueOnce(conflict("Only 0 left"))
        server = [bearing, { ...belt, quantity: 0 }, motor]
        const asked = mocks.fetchInventory.mock.calls.length
        await click("Take one Belt")
        await wait()
        expect(mocks.fetchInventory.mock.calls.length).toBeGreaterThan(asked)
    })

    it("doesn't send one member's unsent presses as the next", async () => {
        await renderPage()
        await click("Take one 608 bearing")
        act(() => root.unmount())
        root = createRoot(host)
        mocks.user = "someone-else"
        await renderPage()
        await wait()
        expect(mocks.countItem).not.toHaveBeenCalled()
    })

    it("still sends after the view is left", async () => {
        await renderPage()
        await click("Take one 608 bearing")
        await click("All parts")
        await wait()
        expect(mocks.countItem).toHaveBeenCalledWith("i1", { delta: -1 })
    })

    it("never goes below none, and says what the server says", async () => {
        await renderPage()
        await click("Take one Belt")
        expect(button("Take one Belt").getAttribute("aria-disabled")).toBe("true")
        await click("Take one Belt")
        mocks.countItem.mockRejectedValueOnce(conflict("Only 0 left"))
        server = [bearing, { ...belt, quantity: 0 }, motor]
        await wait()
        expect(mocks.countItem.mock.calls).toEqual([["i2", { delta: -1 }]])
        expect(document.querySelector("[role=alert]")!.textContent).toContain("Belt: Only 0 left")
        expect(row("i2").textContent).toContain("Quantity 0")
    })
})

describe("ordering", () => {
    it("marks one ordered in one tap", async () => {
        mocks.orderItem.mockImplementation(async () => ({ ...belt, ordered_at: "2027-01-02T12:00:00Z" }))
        await renderPage()
        await click("Mark Belt ordered")
        expect(mocks.orderItem).toHaveBeenCalledWith("i2", true)
        await wait(HOLD_MS)
        expect(listed()).toEqual(["On the way", "Belt", "Motor", "In stock", "608 bearing"])
    })

    it("keeps the row just ordered in place, where the same button undoes it", async () => {
        mocks.orderItem.mockImplementation(async (_: string, ordered: boolean) => ({ ...belt, ordered_at: ordered ? "2027-01-02T12:00:00Z" : null }))
        await renderPage()
        const before = listed()
        await click("Mark Belt ordered")
        expect(listed()).toEqual(before)
        // The second half of a double tap does nothing.
        await click("Undo ordering Belt")
        expect(mocks.orderItem).toHaveBeenCalledTimes(1)
        await wait(UNDO_AFTER_MS)
        await click("Undo ordering Belt")
        expect(mocks.orderItem).toHaveBeenLastCalledWith("i2", false)
        expect(find("Mark Belt ordered")).toBeTruthy()
    })

    it("has no + on one that's on the way, and Arrived asks how many", async () => {
        await renderPage()
        expect(find("Add one Motor")).toBeUndefined()
        await click("Motor arrived")
        const box = input("How many arrived")
        expect(box.value).toBe("")
        expect(document.activeElement).toBe(box)
        expect(find("Take one Motor")).toBeUndefined()
        await type(box, "4")
        await enter(box)
        expect(mocks.countItem).toHaveBeenCalledWith("i3", { delta: 4 })
        expect(document.activeElement).toBe(row("i3").querySelector("button"))
        await wait(HOLD_MS)
        expect(listed()).toEqual(["Needs ordering", "Belt", "In stock", "608 bearing", "Motor"])
    })

    it("gives focus back to Arrived when the number is left unsaid", async () => {
        await renderPage()
        await click("Motor arrived")
        await act(async () => { input("How many arrived").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })) })
        expect(document.activeElement).toBe(button("Motor arrived"))
        await openRow("i3")
        await click("Arrived")
        await click("Cancel")
        expect(document.activeElement).toBe(button("Arrived"))
        await click("Recount, 0 now")
        await enter(input("How many there are"))
        expect(document.activeElement).toBe(button("Recount, 0 now"))
    })

    it("has no + while a take is on its way, which would read as the delivery", async () => {
        server = [{ ...motor, quantity: 5 }]
        await renderPage()
        mocks.countItem.mockImplementationOnce(hang)
        await click("Take one Motor")
        await wait()
        expect(find("Add one Motor")).toBeUndefined()
    })

    it("lets a press not yet sent be taken back on one that's on the way", async () => {
        server = [{ ...motor, quantity: 2 }]
        await renderPage()
        await click("Take one Motor")
        await click("Add one Motor")
        expect(find("Add one Motor")).toBeUndefined()
        await wait()
        expect(mocks.countItem).not.toHaveBeenCalled()
    })
})

describe("adding", () => {
    it("makes what was searched for, asks how many and where, then clears the search", async () => {
        const hub = item({ id: "i9", name: "Hex hub", quantity: 0, location: null, low_at: null })
        mocks.createItem.mockImplementation(async () => { server = [...server, hub]; return hub })
        mocks.updateItem.mockImplementation(async () => ({ ...hub, quantity: 6, location: "Bin C" }))
        await renderPage()
        await type(input("Search inventory"), "  Hex hub ")
        await click('Add "Hex hub"')
        expect(mocks.createItem).toHaveBeenCalledWith({ name: "Hex hub" })
        const box = input("How many there are")
        expect(document.activeElement).toBe(box)
        // Its 0 isn't something to order yet, and the entry is the only way to set it.
        expect(listed()).toEqual(["Hex hub"])
        expect(find("Inventory, 1 to order")).toBeTruthy()
        expect(find("Take one Hex hub")).toBeUndefined()
        await type(box, "6")
        await enter(box)
        expect(mocks.countItem).toHaveBeenCalledWith("i9", { quantity: 6 })
        expect(row("i9").textContent).toContain("Quantity 6")
        const place = row("i9").querySelector("input")!
        expect(document.activeElement).toBe(place)
        await type(place, "Bin C")
        await enter(place)
        expect(mocks.updateItem).toHaveBeenCalledWith("i9", { location: "Bin C" })
        expect(input("Search inventory").value).toBe("")
        expect(document.activeElement).toBe(row("i9").querySelector("button"))
    })

    it("adds on Enter, and lets the place go unsaid", async () => {
        const hub = item({ id: "i9", name: "Hex hub", quantity: 0, location: null, low_at: null })
        mocks.createItem.mockImplementation(async () => { server = [...server, hub]; return hub })
        await renderPage()
        await type(input("Search inventory"), "Hex hub")
        await act(async () => { input("Search inventory").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
        expect(mocks.createItem).toHaveBeenCalledWith({ name: "Hex hub" })
        await type(input("How many there are"), "2")
        await enter(input("How many there are"))
        await enter(row("i9").querySelector("input")!)
        expect(mocks.updateItem).not.toHaveBeenCalled()
        expect(input("Search inventory").value).toBe("")
    })

    it("offers the item in the way from the form", async () => {
        await renderPage()
        mocks.createItem.mockRejectedValueOnce(conflict("That's already in the inventory", "i1"))
        await click("New item")
        await type(labelled("Name"), "608 Bearing")
        await click("Add item")
        await click("Open it")
        expect(search).toContain("item=i1")
    })

    it("opens the one already there rather than make a twin", async () => {
        await renderPage()
        mocks.createItem.mockRejectedValueOnce(conflict("That's already in the inventory", "i1"))
        await type(input("Search inventory"), "nothing like it")
        await click('Add "nothing like it"')
        expect(search).toContain("item=i1")
    })

    it("adds from the form, needing only a name and a link that is one", async () => {
        mocks.createItem.mockResolvedValue(item({ id: "i9", name: "Tape" }))
        await renderPage()
        await click("New item")
        await click("Add item")
        expect(document.body.textContent).toContain("Give it a name.")
        await type(labelled("Name"), "Tape")
        await click("More details")
        await type(labelled("Where to buy (optional)"), "javascript:alert(1)")
        await click("Add item")
        expect(document.body.textContent).toContain("The link must start with http://")
        expect(mocks.createItem).not.toHaveBeenCalled()
        await type(labelled("Where to buy (optional)"), "https://example.com/tape")
        await click("Add item")
        expect(mocks.createItem).toHaveBeenCalledWith({ name: "Tape", location: null, low_at: null, link: "https://example.com/tape", note: null, quantity: 0 })
    })
})

describe("details", () => {
    it("recounts, shows where to buy, what it's a spare of and the history", async () => {
        server = [{ ...bearing, link: "https://example.com/608", part_id: "p1", part_name: "Idler", part_number: "3473-27-7" }]
        mocks.fetchItem.mockResolvedValue({ ...server[0], changes: [{ id: 1, delta: -4, quantity_after: 10, by_user: "u2", by_name: "Sam", created_at: "2026-10-03T12:00:00Z" }] })
        await renderPage()
        await openRow("i1")
        expect(search).toContain("item=i1")
        const panel = document.querySelector("aside[aria-label='Item details']")!
        expect(panel.querySelector("a[href='https://example.com/608']")!.textContent).toBe("Buy")
        expect(panel.querySelector("a[href='/parts?part=p1']")!.textContent).toBe("Idler (3473-27-7)")
        await click("History")
        expect(panel.textContent).toContain("−4")
        await click("Recount, 10 now")
        const box = input("How many there are")
        expect(box.value).toBe("10")
        await type(box, "9")
        await enter(box)
        expect(mocks.countItem).toHaveBeenCalledWith("i1", { quantity: 9 })
    })

    it("edits only what changed", async () => {
        mocks.updateItem.mockResolvedValue({ ...bearing, location: "Bin B" })
        await renderPage()
        await openRow("i1")
        await click("Edit")
        await type(labelled("Location (optional)"), "Bin B")
        await click("Save changes")
        expect(mocks.updateItem).toHaveBeenCalledWith("i1", { location: "Bin B" })
    })

    it("opens a linked item in a sheet on a phone, and says when there's none", async () => {
        width(340)
        await renderPage("/parts?view=inventory&item=i2")
        expect(document.querySelector("[role=dialog]")!.textContent).toContain("Belt")
        act(() => root.unmount())
        root = createRoot(host)
        mocks.fetchItem.mockRejectedValueOnce(Object.assign(new Error("Item not found"), { status: 404 }))
        await renderPage("/parts?view=inventory&item=nope")
        expect(host.textContent).toContain("That item doesn't exist any more.")
        expect(search).toBe("?view=inventory")
    })

    it("archives, and restores from the archived list", async () => {
        mocks.archiveItem.mockImplementation(async () => {
            server = [{ ...bearing, archived_at: "2027-01-02T12:00:00Z" }]
            return server[0]
        })
        mocks.restoreItem.mockImplementation(async () => { server = [bearing]; return bearing })
        server = [bearing]
        await renderPage()
        await openRow("i1")
        await click("Archive")
        expect(host.textContent).toContain("Nothing in the inventory yet")
        expect(find("Take one 608 bearing")).toBeUndefined()
        await click("Restore")
        expect(row("i1")).toBeTruthy()
    })
})

describe("where to buy", () => {
    it("is a link only when it's a web address", async () => {
        server = [{ ...bearing, link: "javascript:alert(1)" }]
        await renderPage()
        await openRow("i1")
        expect(document.querySelector("aside")!.textContent).not.toContain("Buy")
    })
})

describe("who can change things", () => {
    it("lets a member count and add but not archive", async () => {
        mocks.perms = MEMBER
        await renderPage()
        expect(find("Take one 608 bearing")).toBeTruthy()
        expect(host.textContent).not.toContain("Show archived")
        await openRow("i1")
        expect(find("Edit")).toBeTruthy()
        expect(find("Archive")).toBeUndefined()
    })

    it("shows alumni, and anyone offline, the numbers and nothing to press", async () => {
        for (const offline of [false, true]) {
            mocks.perms = offline ? EDITOR : ALUMNI
            mocks.offline = offline
            await renderPage()
            expect(row("i1").textContent).toContain("Quantity 10")
            for (const name of ["Take one 608 bearing", "Add one 608 bearing", "Mark Belt ordered", "Motor arrived", "New item"]) expect(find(name)).toBeUndefined()
            await openRow("i3")
            for (const name of ["Arrived", "Not ordered", "Edit", "Archive", "Recount, 0 now"]) expect(find(name)).toBeUndefined()
            await type(input("Search inventory"), "zzz")
            expect(host.textContent).toContain("No items match")
            act(() => root.unmount())
            root = createRoot(host)
            store = createBootstrapLatest()
        }
    })
})

describe("spares of a part", () => {
    const spare = (over: Partial<Part> = {}): Part => ({
        id: "p1", part_number: null, name: "Idler", season: 2027, subsystem: "General", material: null, process: null,
        notes: null, qty_needed: 4, qty_made: 6, stage: "made", source: "manual", created_by: "u1", created_by_name: "Maya", task_count: 0,
        drawing: null, inventory: null, designer_id: null, designer_name: null, designer_picture: null,
        maker_id: null, maker_name: null, maker_picture: null, contributors: [], note_count: 0, archived_at: null, created_at: "2026-10-03T12:00:00Z", updated_at: "2026-10-03T12:00:00Z", ...over,
    })

    it("puts the extra ones in with one tap, then links to them", async () => {
        const shelf = item({ id: "s1", name: "Idler", quantity: 2, part_id: "p1" })
        mocks.fetchParts.mockResolvedValue([spare()])
        mocks.addSpares.mockImplementation(async () => {
            mocks.fetchParts.mockResolvedValue([spare({ inventory: { id: "s1", quantity: 2 } })])
            return shelf
        })
        await renderPage("/parts?part=p1")
        await click("Put 2 spares in inventory")
        expect(mocks.addSpares).toHaveBeenCalledWith("p1", 2)
        expect(find("Put 2 spares in inventory")).toBeUndefined()
        const link = [...document.querySelectorAll("a")].find(a => a.getAttribute("href") === "/parts?view=inventory&item=s1")!
        expect(link.textContent).toBe("2 in inventory")
        server = [shelf]
        await act(async () => link.click())
        expect(document.querySelector("aside[aria-label='Item details']")!.textContent).toContain("Idler")
    })

    it("points at the archived item its spares would go to", async () => {
        mocks.fetchParts.mockResolvedValue([spare()])
        mocks.addSpares.mockRejectedValueOnce(conflict("That item is archived", "s1"))
        await renderPage("/parts?part=p1")
        await click("Put 2 spares in inventory")
        const panel = document.querySelector("aside")!
        expect(panel.textContent).toContain("Its inventory item is archived.")
        const link = [...panel.querySelectorAll("a")].find(a => a.textContent === "Open it")!
        expect(link.getAttribute("href")).toBe("/parts?view=inventory&item=s1")
        expect(find("Put 2 spares in inventory")).toBeUndefined()
    })

    it("shows the inventory's number when the part's is behind", async () => {
        server = [item({ id: "s1", name: "Idler", quantity: 1, part_id: "p1" })]
        mocks.fetchParts.mockResolvedValue([spare({ inventory: { id: "s1", quantity: 2 } })])
        await renderPage("/parts?part=p1")
        expect(document.querySelector("aside")!.textContent).toContain("1 in inventory")
    })

    it("offers nothing without extras, before it's made, or to alumni", async () => {
        for (const [part, perms] of [[spare({ qty_made: 4 }), EDITOR], [spare({ stage: "making" }), EDITOR], [spare(), ALUMNI]] as const) {
            mocks.perms = perms
            mocks.fetchParts.mockResolvedValue([part])
            await renderPage("/parts?part=p1")
            expect(document.querySelector("aside")!.textContent).toContain("Idler")
            expect(buttons().some(b => nameOf(b).startsWith("Put "))).toBe(false)
            act(() => root.unmount())
            root = createRoot(host)
            store = createBootstrapLatest()
        }
    })
})
