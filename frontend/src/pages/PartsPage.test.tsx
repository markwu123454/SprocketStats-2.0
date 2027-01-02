// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BootstrapLatestContext, createBootstrapLatest } from "@/contexts/bootstrapContext"
import type { Part } from "@/lib/partsApi"

const mocks = vi.hoisted(() => ({
    perms: {} as Record<string, Record<string, boolean>>, offline: false,
    fetchParts: vi.fn(), fetchPart: vi.fn(), createPart: vi.fn(), updatePart: vi.fn(),
    progressPart: vi.fn(), archivePart: vi.fn(), restorePart: vi.fn(), confirmDialog: vi.fn(),
    fetchPartNotes: vi.fn(), resolvePartNote: vi.fn(),
}))
vi.mock("@/contexts/authContext", () => ({
    useOnboardedUser: () => ({ id: "u1", permissions: mocks.perms }),
    useIsOffline: () => mocks.offline,
}))
vi.mock("@/contexts/pageHeaderContext", () => ({ usePageHeader: () => undefined }))
vi.mock("@/lib/confirmDialog", () => ({ confirmDialog: mocks.confirmDialog }))
vi.mock("@/lib/partsApi", async original => ({
    ...await original<typeof import("@/lib/partsApi")>(),
    fetchParts: mocks.fetchParts, fetchPart: mocks.fetchPart, createPart: mocks.createPart, updatePart: mocks.updatePart,
    progressPart: mocks.progressPart, archivePart: mocks.archivePart, restorePart: mocks.restorePart,
    fetchPartNotes: mocks.fetchPartNotes, resolvePartNote: mocks.resolvePartNote,
}))

import PartFormSheet from "@/components/parts/PartFormSheet"
import type { PartBoard } from "@/lib/usePartBoard"
import PartsPage from "./PartsPage"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const part = (over: Partial<Part> = {}): Part => ({
    id: "p1", part_number: "3473-27-101", name: "Gearbox plate", season: 2027, subsystem: "Drivetrain", material: "6061", process: "mill",
    notes: null, qty_needed: 4, qty_made: 1, stage: "making", source: "manual", designer_id: null, designer_name: null, designer_picture: null, maker_id: null, maker_name: null, maker_picture: null, contributors: [], note_count: 0, created_by: "u1", created_by_name: "Maya", task_count: 0, drawing: null,
    archived_at: null, created_at: "2026-10-03T12:00:00Z", updated_at: "2026-10-03T12:00:00Z", ...over,
})
const plate = part()
const spacer = part({ id: "p2", name: "Spacer", part_number: null, subsystem: "General", process: null, stage: "design", qty_needed: 1, qty_made: 0, created_at: "2026-10-02T12:00:00Z" })

const VIEWER = { parts: { view: true } }
const CAD = { parts: { view: true, edit: true } }
const MAKER = { parts: { view: true, edit: true, make: true } }
const MAKE_ONLY = { parts: { view: true, edit: false, make: true, release: false } }
const CAPTAIN = { parts: { view: true, edit: true, make: true, release: true } }

let root: Root
let host: HTMLElement
let store: ReturnType<typeof createBootstrapLatest>
let search = ""
let go: (to: string) => void
function Probe() {
    search = useLocation().search
    go = useNavigate()
    return null
}
const render = async (el: ReactElement) => { await act(async () => root.render(el)) }
const renderPage = async (url = "/parts") => {
    await render(createElement(BootstrapLatestContext.Provider, { value: store },
        createElement(MemoryRouter, { initialEntries: [url] }, createElement(PartsPage), createElement(Probe))))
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
const row = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("li[data-part-id] button")].find(b => b.textContent?.includes(name))
const openRow = async (name: string) => { await act(async () => row(name)!.click()) }
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value)
        el.dispatchEvent(new Event("input", { bubbles: true }))
    })
}
const labelled = (text: string) => [...document.querySelectorAll("label")].find(l => l.textContent === text)?.control as HTMLInputElement
const dialog = () => document.querySelector("[role=dialog]")
const panel = () => document.querySelector("aside[aria-label='Part details']")
const options = () => [...document.querySelectorAll("[role=option]")].map(o => o.textContent)
const choose = async (label: string) => { await act(async () => [...document.querySelectorAll<HTMLElement>("[role=option] button")].find(o => o.textContent === label)!.click()) }
const width = (px: number) => Object.defineProperty(window, "innerWidth", { value: px, configurable: true })

beforeEach(() => {
    width(1440)
    window.matchMedia = ((query: string) => ({ matches: /max-width/.test(query) && window.innerWidth < 768, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
    globalThis.CSS ??= { escape: (s: string) => s } as typeof CSS
    vi.clearAllMocks()
    mocks.perms = CAPTAIN
    mocks.offline = false
    mocks.fetchParts.mockImplementation(async (archived?: boolean) => archived ? [] : [plate, spacer])
    mocks.fetchPart.mockResolvedValue({ ...plate, tasks: [] })
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.fetchPartNotes.mockResolvedValue([])
    store = createBootstrapLatest()
    localStorage.clear()
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

describe("the list", () => {
    it("shows what each part has, and the count only from ready on", async () => {
        await renderPage()
        expect(row("Gearbox plate")!.textContent).toContain("3473-27-101 · Drivetrain · Mill")
        expect(row("Gearbox plate")!.textContent).toContain("1 of 4 made")
        expect(row("Spacer")!.textContent).toBe("SpacerIn design")
    })

    it("searches names and numbers, and clears from an empty result", async () => {
        await renderPage()
        const box = document.querySelector<HTMLInputElement>("input[type=search]")!
        await type(box, "27-101")
        expect(row("Gearbox plate")).toBeTruthy()
        expect(row("Spacer")).toBeUndefined()
        await type(box, "zzz")
        expect(host.textContent).toContain("No parts match")
        await click("Clear filters")
        expect(row("Spacer")).toBeTruthy()
    })

    it("filters by stage and process, counting what's behind the Filter button", async () => {
        await renderPage()
        await click("Stage: All stages")
        await choose("In design")
        expect(row("Gearbox plate")).toBeUndefined()
        expect(button("Filter")).toBeTruthy()
        await click("Filter")
        await click("Process: Any process")
        await choose("Mill")
        expect(host.textContent).toContain("No parts match")
        expect(button("Filter, 1 active")).toBeTruthy()
    })

    it("leaves the web Stage control alone when the filter panel is cleared", async () => {
        await renderPage()
        await click("Stage: All stages")
        await choose("Making")
        await click("Filter")
        await click("Process: Any process")
        await choose("Mill")
        await click("Clear")
        expect(button("Stage: Making")).toBeTruthy()
        expect(button("Process: Any process")).toBeTruthy()
    })

    it("offers a new part when there are none, and retries a failed load without saying so", async () => {
        mocks.fetchParts.mockResolvedValue([])
        await renderPage()
        expect(host.textContent).toContain("No parts yet")
        act(() => root.unmount())
        root = createRoot(host)
        store = createBootstrapLatest()
        mocks.fetchParts.mockRejectedValueOnce(new Error("network"))
        await renderPage()
        expect(host.textContent).toContain("Couldn't load parts.")
        expect(host.textContent).not.toContain("No parts yet")
        await click("Try again")
        expect(host.textContent).toContain("No parts yet")
    })

    it("hides every write from a viewer, and offline", async () => {
        mocks.perms = VIEWER
        await renderPage()
        expect(find("New part")).toBeUndefined()
        await openRow("Gearbox plate")
        for (const name of ["Mark made", "One more made", "Edit", "Archive"]) expect(find(name)).toBeUndefined()
        expect(find("Stage: Making")).toBeUndefined()
        mocks.perms = CAPTAIN
        mocks.offline = true
        await renderPage()
        for (const name of ["New part", "Mark made", "One more made", "Edit", "Archive"]) expect(find(name)).toBeUndefined()
        await click("Filter")
        expect(host.textContent).not.toContain("Show archived")
    })
})

describe("a slow or failed load", () => {
    it("never puts an older list back over a change made meanwhile", async () => {
        store.set("parts", [plate, spacer])
        let land!: (list: Part[]) => void
        mocks.fetchParts.mockImplementationOnce(() => new Promise<Part[]>(r => { land = r }))
        const two = part({ qty_made: 2 })
        mocks.fetchParts.mockResolvedValue([two, spacer])
        mocks.progressPart.mockResolvedValue(two)
        await renderPage("/parts?part=p1")
        await click("One more made")
        await act(async () => land([plate, spacer]))
        expect(panel()!.textContent).toContain("2 of 4 made")
        await click("One more made")
        expect(mocks.progressPart).toHaveBeenLastCalledWith("p1", "making", { qty_delta: 1 })
    })

    it("shows a part created after the first load failed", async () => {
        const hub = part({ id: "p3", name: "Hub" })
        mocks.fetchParts.mockRejectedValueOnce(new Error("network"))
        mocks.fetchParts.mockResolvedValue([hub])
        mocks.createPart.mockResolvedValue(hub)
        await renderPage()
        await click("New part")
        await type(labelled("Name"), "Hub")
        await click("Create part")
        expect(row("Hub")).toBeTruthy()
        expect(host.textContent).not.toContain("Couldn't load parts.")
    })
})

describe("the open part", () => {
    it("opens from the URL, follows it, and writes it back", async () => {
        await renderPage("/parts?part=p1&from=x")
        expect(panel()!.textContent).toContain("Gearbox plate")
        await act(async () => go("/parts?part=p2"))
        expect(panel()!.textContent).toContain("Spacer")
        await click("Close part details")
        expect(search).toBe("")
        // A listed part shows without waiting to be fetched.
        mocks.fetchPart.mockReturnValue(new Promise(() => undefined))
        await openRow("Gearbox plate")
        expect(search).toBe("?part=p1")
        expect(panel()!.textContent).toContain("Gearbox plate")
    })

    it("fetches a part that isn't in the list", async () => {
        mocks.fetchPart.mockResolvedValue({ ...part({ id: "old", name: "Old bracket", archived_at: "2026-11-01T00:00:00Z" }), tasks: [] })
        await renderPage("/parts?part=old")
        expect(panel()!.textContent).toContain("Old bracket")
        expect(panel()!.textContent).toContain("Archived")
        expect(find("Restore")).toBeTruthy()
        expect(find("Edit")).toBeUndefined()
        expect(row("Old bracket")).toBeUndefined()
        expect(store.get("parts")).toEqual([plate, spacer])
    })

    it.each([404, 422])("says when a linked part doesn't exist (%i), and drops it from the URL", async status => {
        mocks.fetchPart.mockRejectedValue(Object.assign(new Error("Part not found"), { status }))
        await renderPage("/parts?part=nope&keep=1")
        expect(host.querySelector("[role=alert]")?.textContent).toContain("That part doesn't exist any more.")
        expect(search).toBe("?keep=1")
        await click("Dismiss")
        expect(host.querySelector("[role=alert]")).toBeNull()
    })

    it("drops a link error once the URL is on a part that exists", async () => {
        mocks.fetchPart.mockRejectedValue(Object.assign(new Error("Part not found"), { status: 404 }))
        await renderPage("/parts?part=nope")
        await act(async () => go("/parts?part=p1"))
        expect(panel()).toBeTruthy()
        expect(host.querySelector("[role=alert]")).toBeNull()
    })

    it("can try a linked part again after a failure that may pass", async () => {
        mocks.fetchPart.mockRejectedValueOnce(new Error("network"))
        mocks.fetchPart.mockResolvedValue({ ...part({ id: "old", name: "Old bracket", archived_at: "2026-11-01T00:00:00Z" }), tasks: [] })
        await renderPage("/parts?part=old")
        expect(host.querySelector("[role=alert]")?.textContent).toContain("Couldn't load that part.")
        await click("Try again")
        expect(panel()!.textContent).toContain("Old bracket")
        expect(host.querySelector("[role=alert]")).toBeNull()
    })

    it("closes an edit form when the URL moves to another part on a narrow screen", async () => {
        width(375)
        await renderPage("/parts?part=p1")
        await click("Edit")
        await type(labelled("Material (optional)"), "7075")
        await act(async () => go("/parts?part=p2"))
        expect(dialog()!.textContent).toContain("Spacer")
        expect(find("Save changes")).toBeUndefined()
    })

    it("is a sheet on a narrow screen", async () => {
        width(375)
        await renderPage()
        await openRow("Gearbox plate")
        expect(dialog()!.textContent).toContain("Gearbox plate")
        expect(panel()).toBeNull()
    })

    it("lists its tasks as links", async () => {
        mocks.fetchParts.mockResolvedValue([part({ task_count: 1 })])
        mocks.fetchPart.mockResolvedValue({ ...part({ task_count: 1 }), tasks: [{ id: "t1", title: "Cut plates", status: "doing" }] })
        await renderPage("/parts?part=p1")
        expect(panel()!.querySelector("a[href='/tasks']")!.textContent).toBe("Cut platesIn progress")
        expect(store.get("parts")).toEqual([part({ task_count: 1 })])
    })
})

describe("stage and count", () => {
    const stageMenu = async (who: typeof CAD | typeof CAPTAIN, stage: Part["stage"]) => {
        mocks.perms = who
        mocks.fetchParts.mockResolvedValue([part({ stage })])
        await renderPage("/parts?part=p1")
    }

    it.each([
        ["someone who only makes, part in design", MAKE_ONLY, "design", null, null],
        ["someone who only makes, part ready", MAKE_ONLY, "ready", "Start making", ["Ready", "Making", "Made", "Installed"]],
        ["a maker, part in design", MAKER, "design", "Mark ready", ["In design", "Ready", "Making", "Made", "Installed"]],
        ["a CAD member, part in design", CAD, "design", "Mark ready", ["In design", "Ready"]],
        ["a CAD member, part ready", CAD, "ready", null, ["In design", "Ready"]],
        ["a captain, part in design", CAPTAIN, "design", "Mark ready", ["In design", "Ready", "Making", "Made", "Installed"]],
        ["a CAD member, part being made", CAD, "making", null, null],
        ["a maker, part installed", MAKER, "installed", null, ["In design", "Ready", "Making", "Made", "Installed"]],
    ] as const)("offers %s the right moves", async (_, who, stage, next, moves) => {
        await stageMenu(who, stage)
        for (const label of ["Mark ready", "Start making", "Mark made", "Mark installed"]) {
            expect(!!find(label)).toBe(label === next)
        }
        const trigger = buttons().find(b => nameOf(b).startsWith("Stage: ") && panel()!.contains(b))
        expect(!!trigger).toBe(!!moves)
        if (moves) {
            await act(async () => trigger!.click())
            expect(options()).toEqual(moves)
        }
    })

    it("takes the next step and one more made", async () => {
        mocks.progressPart.mockResolvedValueOnce(part({ stage: "made", qty_made: 4 }))
        await renderPage("/parts?part=p1")
        await click("Mark made")
        expect(mocks.progressPart).toHaveBeenCalledWith("p1", "making", { stage: "made" })
        expect(panel()!.textContent).toContain("4 of 4 made")
        mocks.progressPart.mockResolvedValueOnce(part({ stage: "made", qty_made: 5 }))
        await click("One more made")
        expect(mocks.progressPart).toHaveBeenLastCalledWith("p1", "made", { qty_delta: 1 })
    })

    it("holds the count buttons while a save is in flight", async () => {
        let finish!: (p: Part) => void
        mocks.progressPart.mockImplementation(() => new Promise<Part>(r => { finish = r }))
        await renderPage("/parts?part=p1")
        button("One more made").focus()
        await click("One more made")
        for (const name of ["One more made", "One fewer made"]) {
            expect(button(name).getAttribute("aria-disabled")).toBe("true")
            // A disabled button would drop keyboard focus.
            expect(button(name).disabled).toBe(false)
        }
        await click("One more made")
        expect(mocks.progressPart).toHaveBeenCalledTimes(1)
        await act(async () => finish(part({ qty_made: 2 })))
        expect(button("One more made").getAttribute("aria-disabled")).toBe("false")
        expect(document.activeElement).toBe(button("One more made"))
    })

    it("moves focus to plus when the count reaches none", async () => {
        mocks.progressPart.mockResolvedValue(part({ qty_made: 0 }))
        await renderPage("/parts?part=p1")
        button("One fewer made").focus()
        await click("One fewer made")
        expect(button("One fewer made").disabled).toBe(true)
        expect(document.activeElement).toBe(button("One more made"))
    })

    it("shows a 409 in the details and refreshes", async () => {
        mocks.progressPart.mockRejectedValue(Object.assign(new Error("This part has already moved on. Refresh and try again"), { status: 409 }))
        await renderPage("/parts?part=p1")
        mocks.fetchParts.mockResolvedValue([part({ stage: "made" })])
        await click("Mark made")
        expect(panel()!.querySelector("[role=alert]")?.textContent).toContain("already moved on")
        expect(find("Mark installed")).toBeTruthy()
    })
})

describe("create, edit, archive", () => {
    it("creates from a name alone, leaving the season to the server", async () => {
        mocks.createPart.mockResolvedValue(part({ id: "p3", name: "Hub" }))
        await renderPage()
        await click("New part")
        await click("Create part")
        expect(labelled("Name").getAttribute("aria-invalid")).toBe("true")
        expect(dialog()!.textContent).toContain("Give the part a name.")
        expect(labelled("Season")).toBeUndefined()
        await type(labelled("Name"), "Hub")
        await click("Create part")
        expect(mocks.createPart).toHaveBeenCalledWith({
            name: "Hub", part_number: null, qty_needed: 1, subsystem: null, process: null, material: null, notes: null,
        })
    })

    it("keeps a duplicate number in the sheet", async () => {
        mocks.createPart.mockRejectedValue(Object.assign(new Error("Another part already has that number"), { status: 409 }))
        await renderPage()
        await click("New part")
        await type(labelled("Name"), "Hub")
        await click("More details")
        await type(labelled("Part number (optional)"), "3473-27-101")
        await click("Create part")
        expect(dialog()!.querySelector("[role=alert]")?.textContent).toContain("already has that number")
        expect(labelled("Name").value).toBe("Hub")
    })

    it("leaves no empty section on a part with only a name", async () => {
        mocks.fetchParts.mockResolvedValue([spacer])
        await renderPage("/parts?part=p2")
        expect(panel()!.textContent).toContain("Spacer")
        expect([...panel()!.querySelectorAll("div.grid")].filter(g => !g.textContent)).toHaveLength(0)
    })

    it("saves only what an edit changed", async () => {
        mocks.updatePart.mockResolvedValue(part({ material: "7075" }))
        await renderPage("/parts?part=p1")
        await click("Edit")
        expect(button("Save changes").disabled).toBe(true)
        await type(labelled("Material (optional)"), "7075")
        await click("Save changes")
        expect(mocks.updatePart).toHaveBeenCalledWith("p1", { material: "7075" })
        expect(panel()!.textContent).toContain("7075")
    })

    it("doesn't save over what someone else changed while the form was open", async () => {
        mocks.updatePart.mockResolvedValue(part({ name: "Plate 2" }))
        await renderPage("/parts?part=p1")
        await click("Edit")
        await type(labelled("Name"), "Plate 2")
        mocks.fetchParts.mockResolvedValue([part({ material: "7075", qty_needed: 8, notes: "Deburr" }), spacer])
        // What coming back to the tab does, like the next poll.
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")) })
        expect(panel()!.textContent).toContain("Deburr")
        await click("Save changes")
        expect(mocks.updatePart).toHaveBeenCalledWith("p1", { name: "Plate 2" })
    })

    it("moves focus to the first invalid field, opening More details again for it", async () => {
        await renderPage()
        await click("New part")
        await click("More details")
        // The season is the server's business: nobody is asked for it or shown it.
        expect(dialog()!.textContent).not.toMatch(/season/i)
        await type(labelled("Quantity needed"), "")
        await click("More details")
        await click("Create part")
        expect(document.activeElement).toBe(labelled("Name"))
        await type(labelled("Name"), "Hub")
        await click("Create part")
        expect(document.activeElement).toBe(labelled("Quantity needed"))
    })

    it("doesn't submit a form it was opened from", async () => {
        const outer = vi.fn()
        mocks.createPart.mockResolvedValue(plate)
        const board = { parts: [], applyPart: vi.fn() } as unknown as PartBoard
        const onCreated = vi.fn()
        await render(createElement("form", { onSubmit: outer },
            createElement(PartFormSheet, { mode: "create", board, onClose: vi.fn(), initialName: "Hub", onCreated })))
        await click("Create part")
        expect(onCreated).toHaveBeenCalledWith(plate)
        expect(outer).not.toHaveBeenCalled()
    })

    it("archives only once confirmed, and restores", async () => {
        const archived = part({ archived_at: "2027-01-01T00:00:00Z" })
        mocks.archivePart.mockResolvedValue(archived)
        mocks.restorePart.mockResolvedValue(plate)
        mocks.confirmDialog.mockResolvedValueOnce(false)
        await renderPage("/parts?part=p1")
        await click("Archive")
        expect(mocks.archivePart).not.toHaveBeenCalled()
        await click("Archive")
        expect(row("Gearbox plate")).toBeUndefined()
        expect(store.get("parts")).toEqual([spacer])
        await click("Restore")
        expect(row("Gearbox plate")).toBeTruthy()
        expect(store.get("parts")).toEqual([plate, spacer])
    })

    it("lists archived parts only when asked, never in the saved list", async () => {
        const old = part({ id: "old", name: "Old bracket", archived_at: "2026-11-01T00:00:00Z" })
        mocks.fetchParts.mockImplementation(async (archived?: boolean) => archived ? [old] : [plate, spacer])
        await renderPage()
        expect(mocks.fetchParts).not.toHaveBeenCalledWith(true)
        await click("Filter")
        await act(async () => document.querySelector<HTMLInputElement>("input[type=checkbox]")!.click())
        expect(row("Old bracket")).toBeTruthy()
        expect(row("Gearbox plate")).toBeUndefined()
        expect(store.get("parts")).toEqual([plate, spacer])
    })
})

describe("sorting", () => {
    const names = () => [...document.querySelectorAll("li[data-part-id]")].map(li => li.querySelector("button span span")!.textContent)
    const headings = () => [...document.querySelectorAll("li h2")].map(h => h.textContent)
    const sortBy = async (label: string) => {
        await act(async () => buttons().find(b => nameOf(b).startsWith("Sort: "))!.click())
        await choose(`Sort: ${label}`)
    }

    it("starts at Newest, and remembers the choice", async () => {
        await renderPage()
        expect(names()).toEqual(["Gearbox plate", "Spacer"])
        expect(button("Sort: Newest")).toBeTruthy()
        await sortBy("Stage")
        expect(names()).toEqual(["Spacer", "Gearbox plate"])
        expect(headings()).toEqual(["In design1", "Making1"])

        act(() => root.unmount())
        root = createRoot(host)
        await renderPage()
        expect(button("Sort: Stage")).toBeTruthy()
        expect(names()).toEqual(["Spacer", "Gearbox plate"])
    })

    it("takes a stored value it doesn't know as Newest", async () => {
        localStorage.setItem("parts-sort", "priority")
        await renderPage()
        expect(button("Sort: Newest")).toBeTruthy()
        expect(headings()).toEqual([])
    })

    it("works with search and never counts as a filter", async () => {
        await renderPage()
        await sortBy("Subsystem")
        expect(headings()).toEqual(["Drivetrain1", "General1"])
        expect(button("Filter")).toBeTruthy()
        await type(document.querySelector<HTMLInputElement>("input[type=search]")!, "spac")
        expect(headings()).toEqual(["General1"])
        expect(names()).toEqual(["Spacer"])
    })

    it("keeps the open part open when it moves to another group", async () => {
        mocks.progressPart.mockResolvedValue({ ...spacer, stage: "ready" })
        await renderPage()
        await sortBy("Stage")
        await openRow("Spacer")
        await click("Mark ready")
        expect(headings()).toEqual(["Ready1", "Making1"])
        expect(panel()?.querySelector("h2")?.textContent).toBe("Spacer")
        expect(search).toContain("part=p2")
    })

    it("sorts the archived list too", async () => {
        const old = (id: string, name: string) => part({ id, name, archived_at: "2026-11-01T00:00:00Z" })
        mocks.fetchParts.mockImplementation(async (archived?: boolean) => archived ? [old("a", "Plate 10"), old("b", "Plate 2")] : [plate])
        localStorage.setItem("parts-sort", "name")
        await renderPage()
        await click("Filter")
        await act(async () => document.querySelector<HTMLInputElement>("input[type=checkbox]")!.click())
        expect(names()).toEqual(["Plate 2", "Plate 10"])
    })

    it("is one button on a phone, named for the sort in use", async () => {
        width(340)
        await renderPage()
        await click("Sort: Newest")
        expect(options()).toEqual(["Newest", "Recently changed", "Due date", "Name", "Part number", "Stage", "Subsystem", "Process"])
        await choose("Name")
        expect(button("Sort: Name")).toBeTruthy()
        expect(localStorage.getItem("parts-sort")).toBe("name")
    })
})

describe("to make", () => {
    const SHOP = { ...MAKER, subteam: "manufacturing" } as unknown as typeof CAPTAIN
    const made = (id: string, name: string, over: Partial<Part>) =>
        part({ id, name, part_number: null, stage: "ready", qty_made: 0, ...over })
    const queue = [
        made("late", "Late", { process: "mill", due_date: "2030-03-09" }),
        made("soon", "Soon", { process: "mill", due_date: "2020-01-13", problem_count: 1 }),
        made("old", "Old", { process: "mill", created_at: "2026-09-01T00:00:00Z" }),
        made("new", "New", { process: "mill", created_at: "2026-11-01T00:00:00Z" }),
        made("none", "Loose", { process: null }),
        made("lathe", "Shaft", { process: "lathe" }),
        made("draft", "Draft", { stage: "design" }),
        made("done", "Done", { stage: "made" }),
    ]
    const headings = () => [...document.querySelectorAll("li h2 span:first-child")].map(h => h.textContent)
    const ids = () => [...document.querySelectorAll("li[data-part-id]")].map(r => r.getAttribute("data-part-id"))
    const picked = () => document.querySelector("[role=radio][aria-checked=true]")!.textContent
    beforeEach(() => { mocks.fetchParts.mockImplementation(async () => queue) })

    it("is where manufacturing opens, grouped by process, soonest and then oldest first", async () => {
        mocks.perms = SHOP
        await renderPage()
        expect(picked()).toBe("To make 6")
        expect(headings()).toEqual(["Lathe", "Mill", "No process"])
        expect(ids()).toEqual(["lathe", "soon", "late", "old", "new", "none"])
        expect(row("Soon")!.textContent).toContain("Due Jan 13")
        expect(row("Soon")!.textContent).toContain("Problem")
        expect(row("Late")!.textContent).not.toContain("Problem")
        // No stage filter or sort of its own.
        expect(find("Stage: All stages")).toBeUndefined()
        expect(find("Sort: Newest")).toBeUndefined()
        await type(document.querySelector<HTMLInputElement>("input[type=search]")!, "so")
        expect(ids()).toEqual(["soon"])
    })

    it("is not where anyone else opens, and an address that names a view wins", async () => {
        await renderPage()
        expect(picked()).toBe("All 8")
        act(() => root.unmount())
        root = createRoot(host)
        mocks.perms = SHOP
        await renderPage("/parts?view=all")
        expect(picked()).toBe("All 8")
        await click("To make 6")
        expect(search).toBe("?view=make")
    })

    it("opens a linked part over the view, whether or not it is in it", async () => {
        mocks.perms = SHOP
        await renderPage("/parts?part=draft")
        expect(picked()).toBe("To make 6")
        expect(panel()!.querySelector("h2")!.textContent).toBe("Draft")
    })

    it("keeps a part in place once made, until its Undo goes", async () => {
        mocks.perms = SHOP
        mocks.progressPart.mockImplementation(async () => ({ ...queue[5], stage: "made", qty_made: 4, updated_at: "2027-01-02T00:00:00Z" }))
        mocks.fetchParts.mockImplementation(async () => [{ ...queue[5], stage: "making" }])
        await renderPage()
        await click("Mark made, Shaft")
        expect(ids()).toEqual(["lathe"])
        expect(find("Undo, Shaft")).toBeTruthy()
    })

    it("says so when there is nothing to make", async () => {
        mocks.perms = SHOP
        mocks.fetchParts.mockImplementation(async () => [queue[6]])
        await renderPage()
        expect(host.textContent).toContain("Nothing to make right now")
    })

    it("counts only live parts while the list shows the archived ones", async () => {
        const gone = made("gone", "Gone", { archived_at: "2026-12-01T00:00:00Z" })
        mocks.fetchParts.mockImplementation(async (archived?: boolean) => archived ? [gone] : queue)
        await renderPage()
        await click("Filter")
        await act(async () => labelled("Show archived")!.click())
        expect(ids()).toEqual(["gone"])
        expect([...document.querySelectorAll("[role=radio]")].map(r => r.textContent)).toContain("To make 6")
    })

    it("sorts by due date with the finished parts last and undated", async () => {
        localStorage.setItem("parts-sort", "due")
        mocks.fetchParts.mockImplementation(async () => [
            made("done", "Done", { stage: "installed", due_date: "2020-01-01" }),
            made("open", "Open", { due_date: "2030-01-13" }),
            made("someday", "Someday", {}),
        ])
        await renderPage()
        expect(ids()).toEqual(["open", "someday", "done"])
        expect(row("Open")!.textContent).toContain("Due Jan 13")
        expect(row("Done")!.textContent).not.toContain("Due")
    })

    it("has the problem line in place before its text, and it goes to the message until fixed", async () => {
        const note = {
            id: "n1", part_id: "soon", author_id: "u2", author_name: "Maya", author_picture: null, body: "Bore is over",
            created_at: "2027-01-01T00:00:00Z", is_problem: true, resolved_at: null as string | null, resolved_by_name: null,
        }
        let loaded!: (notes: unknown[]) => void
        mocks.fetchPartNotes.mockImplementation(() => new Promise(resolve => { loaded = resolve }))
        mocks.resolvePartNote.mockResolvedValue({ ...note, resolved_at: "2027-01-02T00:00:00Z" })
        mocks.perms = { ...SHOP, tasks: { participate: true } } as unknown as typeof CAPTAIN
        await renderPage("/parts?view=make&part=soon")
        const line = () => [...panel()!.querySelectorAll("button")].find(b => /^Problem(:|$)/.test(b.textContent!))
        expect(line()!.textContent).toBe("Problem")
        await act(async () => line()!.click())
        expect(document.activeElement).toBe(panel()!.querySelector("[data-questions]"))
        await act(async () => loaded([note]))
        expect(line()!.textContent).toBe("Problem: Bore is over")
        await act(async () => line()!.click())
        expect(document.activeElement).toBe(panel()!.querySelector("[data-note-id=n1]"))
        await click("Mark fixed")
        expect(line()).toBeUndefined()
    })

    it("shows only its two counts on a phone", async () => {
        width(340)
        await renderPage()
        expect([...document.querySelectorAll("[role=radio]")].map(r => r.textContent)).toEqual(["Mine", "To make 6", "All", "Inventory"])
    })
})
