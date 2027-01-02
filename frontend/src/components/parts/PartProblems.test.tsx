// @vitest-environment jsdom
import { act, createElement, createRef } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Part, PartNote } from "@/lib/partsApi"
import type { PartBoard } from "@/lib/usePartBoard"

const mocks = vi.hoisted(() => ({
    perms: {} as Record<string, Record<string, boolean>>,
    fetchPartNotes: vi.fn(), addPartNote: vi.fn(), resolvePartNote: vi.fn(),
}))
vi.mock("@/contexts/authContext", () => ({
    useOnboardedUser: () => ({ id: "u1", display_name: "Sam", permissions: mocks.perms }),
}))
vi.mock("@/lib/partsApi", async original => ({
    ...await original<typeof import("@/lib/partsApi")>(),
    fetchPartNotes: mocks.fetchPartNotes, addPartNote: mocks.addPartNote, resolvePartNote: mocks.resolvePartNote,
}))

import PartQuestions from "./PartQuestions"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const note = (over: Partial<PartNote> = {}): PartNote => ({
    id: "n1", part_id: "p1", author_id: "u2", author_name: "Maya", author_picture: null, body: "Bore is over",
    created_at: "2027-01-01T00:00:00Z", is_problem: true, resolved_at: null, resolved_by_name: null, ...over,
})
const WRITER = { parts: { view: true }, tasks: { participate: true } }

let root: Root
let host: HTMLElement
let part: Part
const applied = vi.fn()
const board = { offline: false, applyPart: (p: Part) => { applied(p); part = p } } as unknown as PartBoard
const render = async () => {
    await act(async () => root.render(createElement(MemoryRouter, null,
        createElement(PartQuestions, { part, board, inputRef: createRef<HTMLTextAreaElement>() }))))
}
const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent === name)
const click = async (name: string) => { await act(async () => button(name)!.click()) }
const write = async (text: string) => {
    const box = host.querySelector("textarea")!
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text)
        box.dispatchEvent(new Event("input", { bubbles: true }))
    })
}

beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.perms = WRITER
    mocks.fetchPartNotes.mockResolvedValue([])
    part = { id: "p1", note_count: 0, problem_count: 0, archived_at: null } as unknown as Part
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

describe("problems in a part's questions", () => {
    it("reports what's typed, and counts the note and the problem together", async () => {
        mocks.addPartNote.mockResolvedValue(note({ author_id: "u1" }))
        await render()
        // Never greyed out: with nothing typed it goes to the field and sends nothing.
        await click("Report a problem")
        expect(document.activeElement).toBe(host.querySelector("textarea"))
        expect(mocks.addPartNote).not.toHaveBeenCalled()
        await write("Bore is over")
        await click("Report a problem")
        expect(mocks.addPartNote).toHaveBeenCalledWith("p1", "Bore is over", true)
        expect(applied.mock.lastCall![0]).toMatchObject({ note_count: 1, problem_count: 1 })
        expect(host.textContent).toContain("Problem")
    })

    it("marks one fixed and opens it again", async () => {
        part = { ...part, note_count: 1, problem_count: 1 }
        mocks.fetchPartNotes.mockResolvedValue([note()])
        mocks.resolvePartNote.mockResolvedValueOnce(note({ resolved_at: "2027-01-02T00:00:00Z", resolved_by_name: "Priya" }))
        mocks.resolvePartNote.mockResolvedValueOnce(note())
        await render()
        await click("Mark fixed")
        expect(mocks.resolvePartNote).toHaveBeenLastCalledWith("p1", "n1", true)
        expect(host.textContent).toContain("Fixed by Priya")
        expect(applied.mock.lastCall![0].problem_count).toBe(0)
        await click("Reopen")
        expect(applied.mock.lastCall![0].problem_count).toBe(1)
        expect(button("Mark fixed")).toBeTruthy()
    })

    it("keeps the focus in the message when one button replaces the other", async () => {
        part = { ...part, note_count: 1, problem_count: 1 }
        mocks.fetchPartNotes.mockResolvedValue([note()])
        mocks.resolvePartNote.mockResolvedValueOnce(note({ resolved_at: "2027-01-02T00:00:00Z", resolved_by_name: "Priya" }))
        mocks.resolvePartNote.mockResolvedValueOnce(note())
        await render()
        for (const [press, lands] of [["Mark fixed", "Reopen"], ["Reopen", "Mark fixed"]]) {
            button(press)!.focus()
            await click(press)
            expect(document.activeElement).toBe(button(lands))
        }
    })

    it("offers a reader neither", async () => {
        mocks.perms = { parts: { view: true } }
        part = { ...part, note_count: 1, problem_count: 1 }
        mocks.fetchPartNotes.mockResolvedValue([note()])
        await render()
        expect(host.textContent).toContain("Bore is over")
        expect(button("Mark fixed")).toBeUndefined()
        expect(button("Report a problem")).toBeUndefined()
    })
})
