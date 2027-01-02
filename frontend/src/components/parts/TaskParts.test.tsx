// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Part } from "@/lib/partsApi"
import type { Task } from "@/lib/tasksApi"
import type { TaskBoard } from "@/lib/useTaskBoard"

const mocks = vi.hoisted(() => ({
    perms: {} as Record<string, Record<string, boolean>>, offline: false,
    fetchParts: vi.fn(), createPart: vi.fn(), progressPart: vi.fn(), archivePart: vi.fn(),
    fetchTaskParts: vi.fn(), linkTaskParts: vi.fn(), unlinkTaskPart: vi.fn(), fetchPartsConfig: vi.fn(),
    createTask: vi.fn(), updateTask: vi.fn(), fetchNotes: vi.fn(), confirmDialog: vi.fn(),
}))
vi.mock("@/contexts/authContext", () => ({
    useOnboardedUser: () => ({ id: "u1", display_name: "Test", permissions: mocks.perms }),
    useIsOffline: () => mocks.offline,
}))
vi.mock("@/lib/confirmDialog", () => ({ confirmDialog: mocks.confirmDialog }))
vi.mock("@/lib/partsApi", async original => ({
    ...await original<typeof import("@/lib/partsApi")>(),
    fetchParts: mocks.fetchParts, createPart: mocks.createPart, progressPart: mocks.progressPart, archivePart: mocks.archivePart,
    fetchTaskParts: mocks.fetchTaskParts, linkTaskParts: mocks.linkTaskParts, unlinkTaskPart: mocks.unlinkTaskPart,
    fetchPartsConfig: mocks.fetchPartsConfig,
}))
vi.mock("@/lib/tasksApi", async original => ({
    ...await original<typeof import("@/lib/tasksApi")>(),
    createTask: mocks.createTask, updateTask: mocks.updateTask, fetchNotes: mocks.fetchNotes,
}))

import TaskCard from "@/components/tasks/TaskCard"
import TaskDetail from "@/components/tasks/TaskDetail"
import TaskFormSheet from "@/components/tasks/TaskFormSheet"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const task = (over: Partial<Task> = {}): Task => ({
    id: "t1", title: "Build the gearbox", area: "", bucket: "general", priority: "med", status: "doing",
    assignee_id: "u1", assignee_name: "Test", assignee_picture: null, due_date: null, event_key: null,
    created_by: "u2", created_by_name: "Maya", finished_by: null, finished_by_name: null, reviewed_by: null, reviewed_by_name: null,
    created_at: "2026-03-01T00:00:00Z", updated_at: "2026-03-01T00:00:00Z", contributors: [], note_count: 0,
    part_count: 0, parts_made_count: 0,
    ...over,
})

const part = (over: Partial<Part> = {}): Part => ({
    id: "p1", part_number: "3473-27-101", name: "Gearbox plate", season: 2027, subsystem: "Drivetrain", material: null, process: "mill",
    notes: null, qty_needed: 1, qty_made: 0, stage: "making", source: "manual", created_by: "u1", created_by_name: "Maya", task_count: 0, drawing: null,
    archived_at: null, created_at: "2026-03-01T00:00:00+00:00", updated_at: "2026-03-01T00:00:00+00:00",
    ...over,
})
const plate = part()
const shaft = part({ id: "p2", name: "Pivot shaft", part_number: null, stage: "made", qty_made: 1 })

const makeBoard = (over: Partial<TaskBoard> = {}): TaskBoard => ({
    tasks: [], people: [], loading: false, loadError: null, retryLoad: vi.fn(async () => undefined), actionError: null, setActionError: vi.fn(),
    canAssign: false, readOnly: false, mySubteam: null, canEditTask: () => false, canChangeStatus: () => true, offline: false,
    todayMs: 0, unread: () => 0, runAction: vi.fn(async fn => { await fn() }), handleClaim: vi.fn(async () => undefined), handleDelete: vi.fn(async () => undefined),
    applyTask: vi.fn(), bumpNoteCount: vi.fn(), applyPartCounts: vi.fn(), markNotesRead: vi.fn(), cancelMarkNotesRead: vi.fn(), refreshTasksSilently: vi.fn(async () => undefined),
    ...over,
})

let root: Root
let host: HTMLElement
const render = async (el: ReactElement) => { await act(async () => root.render(createElement(MemoryRouter, null, el))) }
const user = () => ({ id: "u1", display_name: "Test", permissions: mocks.perms }) as never
const detail = (t: Task, board: TaskBoard) => render(createElement(TaskDetail, {
    task: t, board, user: user(), people: [], noteDraft: "", onNoteDraftChange: vi.fn(), onEdit: vi.fn(),
}))
const form = (board: TaskBoard, onClose = vi.fn()) => render(createElement(TaskFormSheet, { mode: "create", board, people: [], defaultBucket: "general", onClose }))

const nameOf = (b: Element) => b.getAttribute("aria-label") ?? b.textContent?.trim() ?? ""
const buttons = () => [...document.querySelectorAll("button")]
const find = (name: string) => buttons().filter(b => nameOf(b) === name)
const button = (name: string) => {
    const found = find(name).at(-1)
    if (!found) throw new Error(`No button "${name}" among: ${buttons().map(nameOf).join(" | ")}`)
    return found
}
const click = async (name: string) => { await act(async () => button(name).click()) }
const type = async (el: HTMLInputElement, value: string) => {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value)
        el.dispatchEvent(new Event("input", { bubbles: true }))
    })
}
const labelled = (text: string) => [...document.querySelectorAll("label")].find(l => l.textContent === text)?.control as HTMLInputElement
const tick = async (name: string) => {
    const row = [...document.querySelectorAll("label")].find(l => l.textContent?.startsWith(name))!
    await act(async () => row.querySelector("input")!.click())
}
/** Sheets close after their exit animation. */
const settle = async () => { await act(async () => new Promise(r => setTimeout(r, 250))) }

const ALL = { parts: { view: true, edit: true, make: true, release: true }, tasks: { view: true, participate: true } }

beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { value: 375, configurable: true })
    window.matchMedia ??= ((query: string) => ({ matches: /max-width|reduce/.test(query), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
    vi.clearAllMocks()
    mocks.perms = ALL
    mocks.offline = false
    mocks.fetchNotes.mockResolvedValue([])
    mocks.fetchParts.mockResolvedValue([plate, shaft])
    mocks.fetchTaskParts.mockResolvedValue([])
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.fetchPartsConfig.mockResolvedValue({ uploads_enabled: true, max_file_bytes: 1 })
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

describe("parts on a new task", () => {
    it("sends several chosen parts as part_ids, and makes no task when a part is created on the way", async () => {
        const made = part({ id: "p3", name: "Spacer", stage: "design" })
        mocks.createPart.mockResolvedValue(made)
        mocks.createTask.mockResolvedValue(task())
        await form(makeBoard())
        await type(labelled("Task"), "Build it")
        await click("Add parts")
        await tick("Gearbox plate")
        await tick("Pivot shaft")
        await type(document.querySelector<HTMLInputElement>('[aria-label="Search parts"]')!, "Spacer")
        await click("Create part")
        expect(labelled("Name").value).toBe("Spacer")
        await click("Create part")
        await settle()
        expect(mocks.createPart).toHaveBeenCalledTimes(1)
        // The new part's form must not submit the task it was opened from.
        expect(mocks.createTask).not.toHaveBeenCalled()
        await click("Add 3 parts")
        await settle()
        await click("Create task")
        expect(mocks.createTask.mock.calls[0][0].part_ids).toEqual(["p1", "p2", "p3"])
    })

    it("leaves part_ids out when none are chosen", async () => {
        mocks.createTask.mockResolvedValue(task())
        await form(makeBoard())
        await type(labelled("Task"), "Build it")
        await click("Create task")
        expect(mocks.createTask.mock.calls[0][0]).not.toHaveProperty("part_ids")
    })

    it("offers no new part without parts.edit, and no parts at all without parts.view", async () => {
        mocks.perms = { parts: { view: true } }
        await form(makeBoard())
        await click("Add parts")
        expect(find("Create part")).toHaveLength(0)
        act(() => root.unmount())
        root = createRoot(host)
        mocks.perms = {}
        await form(makeBoard())
        expect(find("Add parts")).toHaveLength(0)
    })
})

describe("a task's parts", () => {
    const linked = { part_count: 2, parts_made_count: 1 }

    it("links parts, without offering the ones already there, and recounts the task", async () => {
        mocks.fetchTaskParts.mockResolvedValue([shaft])
        mocks.linkTaskParts.mockResolvedValue([shaft, plate])
        const board = makeBoard()
        await detail(task({ part_count: 1, parts_made_count: 1 }), board)
        await click("Add parts")
        expect([...document.querySelectorAll("label")].some(l => l.textContent?.startsWith("Pivot shaft"))).toBe(false)
        await tick("Gearbox plate")
        await click("Add 1 part")
        await settle()
        expect(mocks.linkTaskParts).toHaveBeenCalledWith("t1", ["p1"])
        expect(board.applyPartCounts).toHaveBeenLastCalledWith("t1", [shaft, plate])
        expect(document.body.textContent).toContain("1 of 2 made")
    })

    it("says why parts weren't added, in the picker or on the task if it was closed", async () => {
        const failure = () => Object.assign(new Error("That part is archived"), { status: 409 })
        mocks.linkTaskParts.mockRejectedValueOnce(failure())
        const board = makeBoard()
        await detail(task(), board)
        await click("Add parts")
        await tick("Gearbox plate")
        await click("Add 1 part")
        expect(document.querySelector("[role=alert]")?.textContent).toContain("That part is archived")
        expect(board.setActionError).not.toHaveBeenCalled()

        let fail!: (e: Error) => void
        mocks.linkTaskParts.mockImplementation(() => new Promise((_, reject) => { fail = reject }))
        await click("Add 1 part")
        await click("Close")
        await settle()
        await act(async () => fail(failure()))
        expect(board.setActionError).toHaveBeenCalledWith("That part is archived")
    })

    it("keeps a part listed when unlinking it fails, and says so", async () => {
        mocks.fetchTaskParts.mockResolvedValue([plate, shaft])
        mocks.unlinkTaskPart.mockRejectedValue(new Error("network"))
        const board = makeBoard()
        await detail(task(linked), board)
        await click("Unlink Gearbox plate")
        expect(board.setActionError).toHaveBeenLastCalledWith("Couldn't unlink the part.")
        expect(find("Unlink Gearbox plate")).toHaveLength(1)
        expect(board.applyPartCounts).not.toHaveBeenCalled()
    })

    it("unlinks without asking", async () => {
        mocks.fetchTaskParts.mockResolvedValue([plate, shaft])
        mocks.unlinkTaskPart.mockResolvedValue(undefined)
        const board = makeBoard()
        await detail(task(linked), board)
        await click("Unlink Gearbox plate")
        expect(mocks.unlinkTaskPart).toHaveBeenCalledWith("t1", "p1")
        expect(mocks.confirmDialog).not.toHaveBeenCalled()
        expect(board.applyPartCounts).toHaveBeenLastCalledWith("t1", [shaft])
        expect(find("Unlink Gearbox plate")).toHaveLength(0)
    })

    it("opens a part over the task, and progressing it recounts the task", async () => {
        mocks.fetchTaskParts.mockResolvedValue([plate, shaft])
        const done = { ...plate, stage: "made" as const, qty_made: 1, updated_at: "2026-03-02T00:00:00+00:00" }
        mocks.progressPart.mockResolvedValue(done)
        const board = makeBoard()
        await detail(task(linked), board)
        expect(board.applyPartCounts).not.toHaveBeenCalled()
        await act(async () => buttons().find(b => b.textContent?.startsWith("Gearbox plate"))!.click())
        await click("Mark made")
        expect(board.applyPartCounts).toHaveBeenLastCalledWith("t1", [done, shaft])
        expect(document.body.textContent).toContain("2 of 2 made")
    })

    it("keeps an archived part's details open, off the list, with Restore", async () => {
        mocks.fetchTaskParts.mockResolvedValueOnce([plate, shaft]).mockResolvedValue([shaft])
        mocks.archivePart.mockResolvedValue({ ...plate, archived_at: "2026-03-02T00:00:00+00:00", updated_at: "2026-03-02T00:00:00+00:00" })
        const board = makeBoard()
        await detail(task(linked), board)
        await act(async () => buttons().find(b => b.textContent?.startsWith("Gearbox plate"))!.click())
        await click("Archive")
        expect(board.applyPartCounts).toHaveBeenLastCalledWith("t1", [shaft])
        // The task's new count arrives, and the list is fetched again without the part.
        await detail(task({ part_count: 1, parts_made_count: 1 }), board)
        expect(find("Unlink Gearbox plate")).toHaveLength(0)
        expect(find("Restore")).toHaveLength(1)
    })

    it("lets a member with no connection to the task add and unlink", async () => {
        mocks.fetchTaskParts.mockResolvedValue([plate, shaft])
        await detail(task({ ...linked, assignee_id: "u2" }), makeBoard({ canChangeStatus: () => false }))
        expect(find("Add parts")).toHaveLength(1)
        expect(find("Unlink Gearbox plate")).toHaveLength(1)
    })

    it("has no controls for someone who only views, and nothing at all when it has no parts", async () => {
        mocks.perms = { parts: { view: true }, tasks: { view: true } }
        mocks.fetchTaskParts.mockResolvedValue([plate, shaft])
        await detail(task(linked), makeBoard({ canChangeStatus: () => false, readOnly: true }))
        expect(document.body.textContent).toContain("Gearbox plate")
        expect(find("Add parts")).toHaveLength(0)
        expect(find("Unlink Gearbox plate")).toHaveLength(0)
        await detail(task(), makeBoard({ canChangeStatus: () => false, readOnly: true }))
        expect(document.body.textContent).not.toContain("Parts")
    })

    it("shows only the count offline", async () => {
        mocks.offline = true
        await detail(task(linked), makeBoard({ offline: true, canChangeStatus: () => false }))
        expect(document.body.textContent).toContain("1 of 2 made")
        expect(mocks.fetchTaskParts).not.toHaveBeenCalled()
        expect(find("Add parts")).toHaveLength(0)
    })

    it("asks before a review with unfinished parts, and can be cancelled or confirmed", async () => {
        mocks.fetchTaskParts.mockResolvedValue([plate, shaft])
        mocks.updateTask.mockResolvedValue(task())
        await detail(task(linked), makeBoard())
        mocks.confirmDialog.mockResolvedValueOnce(false)
        await click("Needs review")
        expect(mocks.confirmDialog).toHaveBeenCalledWith({
            title: "Send to review with unfinished parts?", body: "1 of 2 parts aren't made yet.", confirmLabel: "Send to review",
        })
        expect(mocks.updateTask).not.toHaveBeenCalled()
        await click("Needs review")
        expect(mocks.updateTask).toHaveBeenCalledWith("t1", { status: "review" })
    })

    it("sends a task with everything made straight to review", async () => {
        mocks.updateTask.mockResolvedValue(task())
        await detail(task(), makeBoard())
        await click("Needs review")
        expect(mocks.confirmDialog).not.toHaveBeenCalled()
        expect(mocks.updateTask).toHaveBeenCalled()
    })
})

describe("task card", () => {
    const card = (t: Task) => render(createElement(TaskCard, {
        task: t, board: makeBoard(), currentUserId: "u1", selected: false, highlighted: false, onOpen: vi.fn(),
    }))

    it("counts made parts, and says nothing when there are none", async () => {
        await card(task({ part_count: 5, parts_made_count: 3 }))
        expect(host.textContent).toContain("3 of 5 parts")
        await card(task())
        expect(host.textContent).not.toMatch(/of \d+ part/)
    })
})

describe("drawings on a task", () => {
    it("opens a part's drawing from its row", async () => {
        const drawn = part({ drawing: { id: "d1", filename: "plate.pdf", created_at: "2026-03-01T00:00:00+00:00" } })
        mocks.fetchParts.mockResolvedValue([drawn, shaft])
        mocks.fetchTaskParts.mockResolvedValue([drawn, shaft])
        await detail(task({ part_count: 2 }), makeBoard())
        const open = [...document.querySelectorAll("a")].filter(a => a.getAttribute("href")?.endsWith("/download"))
        expect(open.map(a => [a.getAttribute("aria-label"), a.target, a.closest("button")])).toEqual([["Open drawing for Gearbox plate", "_blank", null]])
    })
})
