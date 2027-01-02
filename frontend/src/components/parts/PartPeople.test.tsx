// @vitest-environment jsdom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BootstrapLatestContext, createBootstrapLatest } from "@/contexts/bootstrapContext"
import type { Part, PartHandoff, PartNote } from "@/lib/partsApi"
import { clearQuestionDrafts } from "@/lib/questionDrafts"

const mocks = vi.hoisted(() => ({
    perms: {} as Record<string, Record<string, boolean>>, offline: false,
    fetchParts: vi.fn(), fetchPart: vi.fn(), fetchPartPeople: vi.fn(), handOffPart: vi.fn(),
    addPartHelper: vi.fn(), removePartHelper: vi.fn(), fetchPartNotes: vi.fn(), addPartNote: vi.fn(), deletePartNote: vi.fn(),
}))
vi.mock("@/contexts/authContext", () => ({
    useOnboardedUser: () => ({ id: "u1", display_name: "Sam Ortiz", permissions: mocks.perms }),
    useIsOffline: () => mocks.offline,
}))
vi.mock("@/contexts/pageHeaderContext", () => ({ usePageHeader: () => undefined }))
vi.mock("@/lib/confirmDialog", () => ({ confirmDialog: vi.fn(async () => true) }))
vi.mock("@/lib/partsApi", async original => ({
    ...await original<typeof import("@/lib/partsApi")>(),
    fetchParts: mocks.fetchParts, fetchPart: mocks.fetchPart, fetchPartPeople: mocks.fetchPartPeople, handOffPart: mocks.handOffPart,
    addPartHelper: mocks.addPartHelper, removePartHelper: mocks.removePartHelper,
    fetchPartNotes: mocks.fetchPartNotes, addPartNote: mocks.addPartNote, deletePartNote: mocks.deletePartNote,
    fetchPartsConfig: async () => ({ uploads_enabled: false, max_file_bytes: 0 }),
}))
vi.mock("@/lib/tasksApi", async original => ({
    ...await original<typeof import("@/lib/tasksApi")>(),
    fetchTasks: async () => [],
}))

import PartsPage from "@/pages/PartsPage"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const part = (over: Partial<Part> = {}): Part => ({
    id: "p1", part_number: null, name: "Wheel axle", season: 2027, subsystem: "General", material: null, process: null,
    notes: null, qty_needed: 1, qty_made: 0, stage: "making", source: "manual", created_by: "u2", created_by_name: "Maya Chen",
    designer_id: "u2", designer_name: "Maya Chen", designer_picture: null, maker_id: "u3", maker_name: "Leo Park", maker_picture: null,
    contributors: [], note_count: 0, task_count: 0, drawing: null,
    archived_at: null, created_at: "2026-10-03T12:00:00Z", updated_at: "2026-10-03T12:00:00Z", ...over,
})
const PEOPLE = [
    { id: "u4", display_name: "Ana Diaz", subteam: "cad" },
    { id: "u5", display_name: "Ryan Fox", subteam: "manufacturing" },
    { id: "u3", display_name: "Leo Park", subteam: "manufacturing" },
    { id: "u6", display_name: "Bo Kim", subteam: "programming" },
    { id: "u1", display_name: "Sam Ortiz", subteam: "programming" },
]
const MEMBER = { parts: { view: true }, tasks: { participate: true } }
const LEAD = { parts: { view: true, release: true }, tasks: { participate: true } }
const ALUMNI = { parts: { view: true } }

let root: Root
let host: HTMLElement
let current: Part
let handoffs: PartHandoff[]
const detail = () => ({ ...current, tasks: [], files: [], handoffs })

const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)) })
let store: ReturnType<typeof createBootstrapLatest>
const open = async (over: Partial<Part> = {}, link = "") => {
    current = part(over)
    store = createBootstrapLatest()
    await act(async () => root.render(createElement(BootstrapLatestContext.Provider, { value: store },
        createElement(MemoryRouter, { initialEntries: [`/parts?part=p1${link}`] }, createElement(PartsPage)))))
    await settle()
}
const panel = () => document.querySelector<HTMLElement>("aside[aria-label='Part details']")!
const nameOf = (b: Element) => b.getAttribute("aria-label") ?? b.textContent?.trim() ?? ""
const find = (name: string) => [...document.querySelectorAll("button")].find(b => nameOf(b) === name)
const click = async (name: string) => {
    const b = find(name)
    if (!b) throw new Error(`No button "${name}" among: ${[...document.querySelectorAll("button")].map(nameOf).join(" | ")}`)
    await act(async () => b.click())
    await settle()
}
const menu = () => [...document.querySelectorAll("[role=option]")].map(o => o.textContent)
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value)
        el.dispatchEvent(new Event("input", { bubbles: true }))
    })
}
// What the 30s poll does, without the wait.
const poll = async (change: Partial<Part> = {}) => {
    current = { ...current, ...change }
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")) })
    await settle()
}
const remount = async (over: Partial<Part> = {}) => {
    act(() => root.unmount())
    root = createRoot(host)
    await open(over)
}
const RYAN = { maker_id: "u5", maker_name: "Ryan Fox", updated_at: "2026-10-04T12:00:00Z" }
const noteField = () => document.querySelector<HTMLInputElement>("input[aria-label='Note (optional)']")
const sheetText = () => document.querySelector("[role=dialog]")?.textContent ?? ""
const conflict = () => Object.assign(new Error("Someone else has this part now"), { status: 409 })
const field = () => document.querySelector<HTMLTextAreaElement>("textarea[aria-label='Ask or answer']")

beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true })
    window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
    globalThis.CSS ??= { escape: (s: string) => s } as typeof CSS
    vi.clearAllMocks()
    mocks.perms = MEMBER
    mocks.offline = false
    handoffs = []
    mocks.fetchParts.mockImplementation(async () => [current])
    mocks.fetchPart.mockImplementation(async () => detail())
    mocks.fetchPartPeople.mockResolvedValue(PEOPLE)
    mocks.handOffPart.mockImplementation(async (_id, role: "maker" | "designer", to: string | null) => {
        const name = PEOPLE.find(p => p.id === to)?.display_name ?? null
        current = { ...current, [`${role}_id`]: to, [`${role}_name`]: name, updated_at: "2026-10-04T12:00:00Z" }
        return current
    })
    mocks.fetchPartNotes.mockResolvedValue([])
    localStorage.clear()
    clearQuestionDrafts()
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

describe("designed by and made by", () => {
    it("offers hand off, take over and set free for each role", async () => {
        await open()
        await click("Made by: Leo Park")
        expect(menu()).toEqual(["Hand off", "Take over", "Set free"])
        await click("Take over")
        expect(mocks.handOffPart).toHaveBeenCalledWith("p1", "maker", "u1", "u3", undefined)
        await click("Made by: Sam Ortiz")
        expect(menu()).toEqual(["Hand off", "Set free"])
        await click("Set free")
        expect(mocks.handOffPart).toHaveBeenLastCalledWith("p1", "maker", null, "u1", undefined)
        expect(document.activeElement?.textContent).toBe("I'm making this")
        await click("I'm making this")
        expect(mocks.handOffPart).toHaveBeenLastCalledWith("p1", "maker", "u1", null, undefined)
    })

    it("lists the likely people first and hands on with a note", async () => {
        await open()
        await click("Made by: Leo Park")
        await click("Hand off")
        const names = () => [...document.querySelectorAll("[role=dialog] li button")].map(b => b.textContent)
        // With the subteam, which tells two people of one name apart.
        expect(names()).toEqual(["Ryan FoxManufacturing", "Ana DiazCAD", "Bo KimProgramming"])
        await click("Ryan FoxManufacturing")
        await type(noteField()!, "  Stock is cut. ")
        await click("Hand off to Ryan")
        expect(mocks.handOffPart).toHaveBeenCalledWith("p1", "maker", "u5", "u3", "Stock is cut.")
        expect(find("Made by: Ryan Fox")).toBeTruthy()
    })

    it("assigns a part nobody is making, without taking it first", async () => {
        await open({ maker_id: null, maker_name: null })
        await click("Assign")
        expect(sheetText()).toContain("Who's making it?")
        await click("Ryan FoxManufacturing")
        await click("Assign to Ryan")
        expect(mocks.handOffPart).toHaveBeenCalledTimes(1)
        expect(mocks.handOffPart).toHaveBeenCalledWith("p1", "maker", "u5", null, "")
        expect(find("Made by: Ryan Fox")).toBeTruthy()
        expect(find("Assign")).toBeUndefined()
    })

    it("scrolls to the questions from a question's push, and not otherwise", async () => {
        const scrolled = vi.fn()
        // The sheet's own scroller, not scrollIntoView, which would move what's behind it too.
        Object.defineProperty(Element.prototype, "scrollTop", {
            configurable: true, get: () => 0,
            set(this: Element) { if (this.querySelector("textarea[aria-label='Ask or answer']")) scrolled() },
        })
        try {
            await open()
            expect(scrolled).not.toHaveBeenCalled()
            act(() => root.unmount())
            root = createRoot(host)
            await open({}, "&questions=1")
            expect(scrolled).toHaveBeenCalled()
        } finally {
            delete (Element.prototype as Partial<Element>).scrollTop
        }
    })

    it("puts CAD first for the design", async () => {
        await open({ designer_id: null, designer_name: null })
        expect(find("I designed this")).toBeTruthy()
        await click("I designed this")
        expect(mocks.handOffPart).toHaveBeenCalledWith("p1", "designer", "u1", null, undefined)
        await click("Designed by: Sam Ortiz")
        await click("Hand off")
        expect(document.querySelector("[role=dialog] li button")?.textContent).toBe("Ana DiazCAD")
    })

    it("says who has it when someone else got there first", async () => {
        await open()
        mocks.handOffPart.mockImplementationOnce(async () => {
            current = { ...current, maker_id: "u5", maker_name: "Ryan Fox", updated_at: "2026-10-04T12:00:00Z" }
            throw Object.assign(new Error("Someone else has this part now"), { status: 409 })
        })
        await click("Made by: Leo Park")
        await click("Take over")
        expect(panel().querySelector("[role=alert]")?.textContent).toContain("Ryan Fox has the making now.")
        await click("Made by: Ryan Fox")
        await click("Take over")
        expect(mocks.handOffPart).toHaveBeenLastCalledWith("p1", "maker", "u1", "u5", undefined)
    })

    it.each([
        ["Hand off", "Hand off to Ana", "u4"],
        ["Take over", null, "u1"],
        ["Set free", null, null],
    ])("sends who was shown when it was opened, not who a refresh says now: %s", async (choice, confirm, to) => {
        await open()
        await click("Made by: Leo Park")
        if (confirm) {
            await click("Hand off")
            await click("Ana DiazCAD")
            await poll(RYAN)
            await click(confirm)
        } else {
            await poll(RYAN)
            await click(choice)
        }
        expect(mocks.handOffPart).toHaveBeenCalledWith("p1", "maker", to, "u3", confirm ? "" : undefined)
    })

    it("still offers the press when the person picked gets it meanwhile, and then says they have it", async () => {
        await open()
        await click("Made by: Leo Park")
        await click("Hand off")
        await click("Ryan FoxManufacturing")
        await poll(RYAN)
        mocks.handOffPart.mockRejectedValueOnce(conflict())
        await click("Hand off to Ryan")
        expect(mocks.handOffPart).toHaveBeenCalledWith("p1", "maker", "u5", "u3", "")
        expect(sheetText()).toContain("Ryan Fox has the making now.")
        expect(find("Hand off to Ryan")).toBeUndefined()
    })

    it("keeps the sheet, the person and the note when a hand-off fails", async () => {
        await open()
        await click("Made by: Leo Park")
        await click("Hand off")
        await click("Ana DiazCAD")
        await type(noteField()!, "Stock is cut.")
        mocks.handOffPart.mockRejectedValueOnce(new Error(""))
        await click("Hand off to Ana")
        expect(sheetText()).toContain("Couldn't change the making.")
        expect(noteField()!.value).toBe("Stock is cut.")
        mocks.handOffPart.mockImplementationOnce(async () => { current = { ...current, ...RYAN }; throw conflict() })
        await click("Hand off to Ana")
        expect(sheetText()).toContain("Ryan Fox has the making now.")
        expect(noteField()!.value).toBe("Stock is cut.")
        // Pressed again knowing who has it.
        await click("Hand off to Ana")
        expect(mocks.handOffPart).toHaveBeenLastCalledWith("p1", "maker", "u4", "u5", "Stock is cut.")
        expect(document.querySelector("[role=dialog]")).toBeNull()
        expect(document.activeElement?.getAttribute("aria-label")).toBe("Made by: Ana Diaz")
    })

    it("says why, not who has it, when the part was archived meanwhile", async () => {
        await open()
        await click("Made by: Leo Park")
        await click("Hand off")
        await click("Ana DiazCAD")
        mocks.handOffPart.mockImplementationOnce(async () => {
            current = { ...current, archived_at: "2026-11-01T00:00:00Z", updated_at: "2026-10-04T12:00:00Z" }
            throw Object.assign(new Error("This part is archived"), { status: 409 })
        })
        await click("Hand off to Ana")
        expect(document.querySelector("[role=dialog]")).toBeNull()
        expect(panel().querySelector("[role=alert]")?.textContent).toContain("This part is archived")
    })

    it("keeps focus on the role after a 409 from the menu", async () => {
        await open()
        mocks.handOffPart.mockImplementationOnce(async () => { current = { ...current, ...RYAN }; throw conflict() })
        await click("Made by: Leo Park")
        await click("Take over")
        expect(document.activeElement?.getAttribute("aria-label")).toBe("Made by: Ryan Fox")
    })

    it("makes one call for two presses at once", async () => {
        await open({ maker_id: null, maker_name: null })
        await act(async () => { find("I'm making this")!.click(); find("I'm making this")!.click() })
        await settle()
        expect(mocks.handOffPart).toHaveBeenCalledTimes(1)
    })

    it("lets the authority set change an installed part, with nobody joining it", async () => {
        mocks.perms = LEAD
        await open({ stage: "installed" })
        expect(find("Made by: Leo Park")).toBeTruthy()
        expect(find("Join")).toBeUndefined()
        expect(find("Add")).toBeUndefined()
    })

    it("offers no Join to the maker, or to anyone on an installed part", async () => {
        await open({ maker_id: "u1", maker_name: "Sam Ortiz" })
        expect(find("Join")).toBeUndefined()
        expect(panel().textContent).not.toContain("Helping")
        await remount({ stage: "installed" })
        expect(find("Join")).toBeUndefined()
    })

    it("loads people for a lead to add, and offers to try again", async () => {
        mocks.perms = LEAD
        mocks.fetchPartPeople.mockRejectedValueOnce(new Error("no"))
        await open()
        expect(find("Add")).toBeUndefined()
        expect(panel().textContent).toContain("Couldn't load people.")
        await click("Try again")
        expect(find("Add")).toBeTruthy()
    })

    it.each([
        ["alumni", ALUMNI, false, {}],
        ["offline", MEMBER, true, {}],
        ["an archived part", LEAD, false, { archived_at: "2026-11-01T00:00:00Z" }],
        ["an installed part", MEMBER, false, { stage: "installed" as const }],
    ])("shows names and no controls for %s", async (_, perms, offline, over) => {
        mocks.perms = perms
        mocks.offline = offline
        await open(over)
        expect(panel().textContent).toContain("Designed by")
        expect(panel().textContent).toContain("Leo Park")
        expect(find("Made by: Leo Park")).toBeUndefined()
        expect(find("Join")).toBeUndefined()
    })

    it("leaves out an empty role nobody here can fill", async () => {
        mocks.perms = ALUMNI
        await open({ maker_id: null, maker_name: null })
        expect(panel().textContent).not.toContain("Made by")
        expect(find("I'm making this")).toBeUndefined()
    })

    it("joins and leaves the helpers, only while someone is making it", async () => {
        await open()
        mocks.addPartHelper.mockImplementation(async () => (current = { ...current, contributors: [{ id: "u1", display_name: "Sam Ortiz" }], updated_at: "2026-10-04T12:00:00Z" }))
        await click("Join")
        expect(mocks.addPartHelper).toHaveBeenCalledWith("p1")
        mocks.removePartHelper.mockImplementation(async () => (current = { ...current, contributors: [], updated_at: "2026-10-05T12:00:00Z" }))
        await click("Remove Sam Ortiz")
        expect(mocks.removePartHelper).toHaveBeenCalledWith("p1", "me")
        await click("Made by: Leo Park")
        await click("Set free")
        expect(panel().textContent).not.toContain("Helping")
    })

    it("folds the history away with a count, and has none when there is none", async () => {
        await open()
        expect(panel().textContent).not.toContain("History")
        act(() => root.unmount())
        root = createRoot(host)
        const row = (over: Partial<PartHandoff>): PartHandoff => ({
            id: "h", role: "maker", kind: "handed", from_name: "Leo Park", to_name: "Ryan Fox", by_name: "Leo Park", note: null, created_at: "2027-01-02T12:00:00Z", ...over,
        })
        handoffs = [
            row({ id: "1", note: "Stock is cut." }),
            row({ id: "2", kind: "took", to_name: "Ryan Fox", by_name: "Ryan Fox" }),
            row({ id: "3", kind: "free", role: "designer", from_name: "Maya Chen", to_name: null, by_name: "Maya Chen" }),
            // Two people of one name, and a recipient whose name is hidden.
            row({ id: "4", from_name: "Ryan Fox", to_name: "Ryan Cole", by_name: "Ryan Fox" }),
            row({ id: "5", to_name: null }),
            row({ id: "6", kind: "claimed", from_name: null, to_name: "Ana Diaz", by_name: "Ana Diaz" }),
        ]
        await open()
        expect(panel().textContent).not.toContain("Stock is cut.")
        await click("History (6)")
        for (const line of [
            "Leo handed the making to Ryan", "Ryan took over the making", "Maya set the design free", "Stock is cut.", "Jan 2",
            "Ryan handed the making to Ryan", "Leo handed the making to someone", "Ana took on the making",
        ]) {
            expect(panel().textContent).toContain(line)
        }
    })
})

describe("what's fetched with a part", () => {
    const row: PartHandoff = {
        id: "h", role: "maker", kind: "took", from_name: "Leo Park", to_name: "Sam Ortiz", by_name: "Sam Ortiz", note: null, created_at: "2027-01-02T12:00:00Z",
    }

    it("reads the history again after a change of hands, and keeps it out of the list", async () => {
        await open()
        expect(panel().textContent).not.toContain("History")
        handoffs = [row]
        await click("Made by: Leo Park")
        await click("Take over")
        expect(panel().textContent).toContain("History (1)")
        // The list is shared and saved offline: only GET /parts' shape goes in it.
        const saved = store.get("parts") as Part[]
        expect(Object.keys(saved[0])).not.toContain("handoffs")
    })

    it("shows neither history nor questions offline", async () => {
        mocks.offline = true
        handoffs = [row]
        await open({ note_count: 1 })
        expect(panel().textContent).not.toContain("History")
        expect(panel().textContent).not.toContain("Questions")
    })
})

describe("questions", () => {
    const note = (over: Partial<PartNote> = {}): PartNote => ({
        id: "n1", part_id: "p1", author_id: "u3", author_name: "Leo Park", author_picture: null, body: "Which bore?", created_at: "2027-01-02T12:00:00Z", ...over,
    })

    it("asks the designer by first name and only puts the cursor in the field", async () => {
        await open()
        await click("Ask Maya")
        expect(document.activeElement).toBe(field())
        expect(mocks.addPartNote).not.toHaveBeenCalled()
        expect(panel().textContent).not.toContain("No notes yet")
    })

    it.each([
        ["the designer", { designer_id: "u1", designer_name: "Sam Ortiz" }],
        ["a part with no designer", { designer_id: null, designer_name: null }],
    ])("has no Ask button for %s", async (_, over) => {
        await open(over)
        expect([...document.querySelectorAll("button")].filter(b => nameOf(b).startsWith("Ask "))).toEqual([])
        expect(field()).toBeTruthy()
    })

    it("posts, and asks again when the count moves", async () => {
        await open()
        mocks.addPartNote.mockImplementation(async (_id, body: string) => note({ id: "n2", author_id: "u1", author_name: "Sam Ortiz", body }))
        await type(field()!, "8 mm?")
        mocks.fetchPartNotes.mockResolvedValue([note({ id: "n2", body: "8 mm?" }), note({ id: "n3", body: "Yes, 8." })])
        await click("Post")
        expect(mocks.addPartNote).toHaveBeenCalledWith("p1", "8 mm?")
        expect(panel().textContent).toContain("Yes, 8.")
    })

    it("brings in someone else's answer on a refresh, trying again if that fails", async () => {
        mocks.fetchPartNotes.mockResolvedValue([note()])
        await open({ note_count: 1, last_note_id: "n1" })
        // One deleted and one posted: the count is the same.
        mocks.fetchPartNotes.mockRejectedValueOnce(new Error("no")).mockResolvedValue([note({ id: "n2", body: "Yes, 8." })])
        vi.useFakeTimers()
        try {
            current = { ...current, last_note_id: "n2", updated_at: "2026-10-04T12:00:00Z" }
            await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await vi.advanceTimersByTimeAsync(0) })
            expect(panel().textContent).not.toContain("Yes, 8.")
            await act(async () => { await vi.advanceTimersByTimeAsync(30000) })
            expect(panel().textContent).toContain("Yes, 8.")
        } finally {
            vi.useRealTimers()
        }
    })

    it("keeps what was half written through closing the details", async () => {
        await open()
        await type(field()!, "Which bore do you want")
        await click("Close part details")
        expect(field()).toBeNull()
        await remount()
        expect(field()!.value).toBe("Which bore do you want")
    })

    it("has no Ask button or field for someone who can't write", async () => {
        mocks.perms = ALUMNI
        mocks.fetchPartNotes.mockResolvedValue([note()])
        await open({ note_count: 1 })
        expect(find("Ask Maya")).toBeUndefined()
        expect(field()).toBeNull()
        expect(find("Delete message")).toBeUndefined()
    })

    it("lets a lead delete another person's message, and not a member", async () => {
        mocks.fetchPartNotes.mockResolvedValue([note()])
        await open({ note_count: 1 })
        expect(find("Delete message")).toBeUndefined()
        mocks.perms = LEAD
        await remount({ note_count: 1 })
        await click("Delete message")
        expect(mocks.deletePartNote).toHaveBeenCalledWith("p1", "n1")
    })

    it("is read only on an archived part, and absent when there's nothing to read", async () => {
        const archived = { archived_at: "2026-11-01T00:00:00Z" }
        await open(archived)
        expect(panel().textContent).not.toContain("Questions")
        act(() => root.unmount())
        root = createRoot(host)
        mocks.fetchPartNotes.mockResolvedValue([note()])
        await open({ ...archived, note_count: 1 })
        expect(panel().textContent).toContain("Which bore?")
        expect(field()).toBeNull()
        expect(find("Delete message")).toBeUndefined()
    })
})

describe("the list", () => {
    it("names the maker on the row, and narrows to Mine", async () => {
        const mine = part({ id: "p2", name: "Spacer", maker_id: null, maker_name: null, contributors: [{ id: "u1", display_name: "Sam Ortiz" }] })
        mocks.fetchParts.mockImplementation(async () => [current, mine])
        await open()
        const rows = () => [...document.querySelectorAll("li[data-part-id]")]
        const text = (id: string) => document.querySelector(`li[data-part-id="${id}"]`)!.textContent
        expect(text("p1")).toContain("Made by Leo Park")
        expect(text("p2")).not.toContain("Made by")
        expect(document.querySelector("[role=radio][aria-checked=true]")?.textContent).toBe("All 2")
        await act(async () => [...document.querySelectorAll<HTMLElement>("[role=radio]")][0].click())
        expect(rows().map(r => r.getAttribute("data-part-id"))).toEqual(["p2"])
        // Clearing a search that found nothing leaves Mine on, as on the Tasks page.
        await type(document.querySelector<HTMLInputElement>("input[aria-label='Search parts']")!, "zzz")
        await click("Clear filters")
        expect(rows().map(r => r.getAttribute("data-part-id"))).toEqual(["p2"])
    })
})
