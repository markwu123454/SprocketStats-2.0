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
    createUpload: vi.fn(), putUpload: vi.fn(), confirmUpload: vi.fn(),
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
    fetchPartsConfig: mocks.fetchPartsConfig, createUpload: mocks.createUpload, putUpload: mocks.putUpload, confirmUpload: mocks.confirmUpload,
}))
vi.mock("@/lib/tasksApi", async original => ({
    ...await original<typeof import("@/lib/tasksApi")>(),
    createTask: mocks.createTask, updateTask: mocks.updateTask, fetchNotes: mocks.fetchNotes,
}))

import { BootstrapLatestContext } from "@/contexts/bootstrapContext"
import TaskCard from "@/components/tasks/TaskCard"
import TaskDetail from "@/components/tasks/TaskDetail"
import TaskFormSheet from "@/components/tasks/TaskFormSheet"
import { resetUploads } from "@/lib/usePartUploads"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const task = (over: Partial<Task> = {}): Task => ({
    id: "t1", title: "Build the gearbox", area: "", bucket: "general", priority: "med", status: "doing",
    assignee_id: "u1", assignee_name: "Test", assignee_picture: null, due_date: null, event_key: null,
    created_by: "u2", created_by_name: "Maya", finished_by: null, finished_by_name: null, reviewed_by: null, reviewed_by_name: null,
    created_at: "2026-03-01T00:00:00Z", updated_at: "2026-03-01T00:00:00Z", contributors: [], note_count: 0,
    part_count: 0, parts_made_count: 0, uses_parts: true,
    ...over,
})

const part = (over: Partial<Part> = {}): Part => ({
    id: "p1", part_number: "3473-27-101", name: "Gearbox plate", season: 2027, subsystem: "Drivetrain", material: null, process: "mill",
    notes: null, qty_needed: 1, qty_made: 0, stage: "making", source: "manual", designer_id: null, designer_name: null, designer_picture: null, maker_id: null, maker_name: null, maker_picture: null, contributors: [], note_count: 0, created_by: "u1", created_by_name: "Maya", task_count: 0, drawing: null,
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
// Each test starts with nothing remembered from the one before.
let store: Map<string, unknown>
const render = async (el: ReactElement) => { await act(async () => root.render(createElement(BootstrapLatestContext.Provider, { value: store }, createElement(MemoryRouter, null, el)))) }
const user = () => ({ id: "u1", display_name: "Test", permissions: mocks.perms }) as never
const detail = (t: Task, board: TaskBoard) => render(createElement(TaskDetail, {
    task: t, board, user: user(), people: [], noteDraft: "", onNoteDraftChange: vi.fn(), onEdit: vi.fn(),
}))
const form = (board: TaskBoard, onClose = vi.fn()) => render(createElement(TaskFormSheet, { mode: "create", board, people: [], defaultBucket: "general", onClose }))
const editForm = (t: Task, board = makeBoard()) => render(createElement(TaskFormSheet, { mode: "edit", task: t, board, people: [], defaultBucket: "general", onClose: vi.fn() }))
const partsSwitch = () => [...document.querySelectorAll<HTMLButtonElement>("[role=switch]")]
    .find(s => document.getElementById(s.getAttribute("aria-labelledby")!)?.textContent === "Parts")
const flipParts = async () => { await act(async () => partsSwitch()!.click()) }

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
/** The field that links parts. */
const field = () => labelled("Link part")
const choices = () => [...document.querySelectorAll<HTMLElement>('[aria-label="Matching parts"] [role=option]')]
const choose = async (typed: string, choice = typed) => {
    await type(field(), typed)
    await act(async () => choices().find(o => o.textContent?.startsWith(choice))!.click())
}

const ALL = { parts: { view: true, edit: true, make: true, release: true }, tasks: { view: true, participate: true } }

beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { value: 375, configurable: true })
    window.matchMedia ??= ((query: string) => ({ matches: /max-width|reduce/.test(query), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
    vi.clearAllMocks()
    store = new Map()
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
    it("sends chosen parts as part_ids, making a new name only when the task is saved", async () => {
        mocks.createPart.mockResolvedValue(part({ id: "p3", name: "Spacer", stage: "design" }))
        mocks.createTask.mockResolvedValue(task())
        await form(makeBoard())
        await type(labelled("Task"), "Build it")
        await flipParts()
        await choose("Gearbox", "Gearbox plate")
        await choose("Pivot", "Pivot shaft")
        await choose("Spacer", 'Create "Spacer"')
        expect(mocks.createPart).not.toHaveBeenCalled()
        expect(mocks.createTask).not.toHaveBeenCalled()
        await click("Create task")
        expect(mocks.createPart.mock.calls).toEqual([[{ name: "Spacer" }]])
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
        await flipParts()
        await type(field(), "Spacer")
        expect(choices()).toHaveLength(0)
        act(() => root.unmount())
        root = createRoot(host)
        mocks.perms = {}
        await form(makeBoard())
        expect(partsSwitch()).toBeUndefined()
        expect(field()).toBeUndefined()
    })

    it("keeps focus in the form when a chosen part is unlinked", async () => {
        await form(makeBoard())
        await flipParts()
        await choose("Gearbox", "Gearbox plate")
        await choose("Pivot", "Pivot shaft")
        button("Unlink Gearbox plate").focus()
        await click("Unlink Gearbox plate")
        expect(document.activeElement).toBe(button("Unlink Pivot shaft"))
        await click("Unlink Pivot shaft")
        expect(document.activeElement).toBe(field())
    })

    it("lets Tab pass the area suggestions", async () => {
        await form(makeBoard({ tasks: [task({ area: "Gearbox" })] }))
        await act(async () => document.querySelector<HTMLInputElement>("[role=combobox]")!.focus())
        expect(document.querySelector<HTMLButtonElement>("[role=listbox] [role=option]")!.tabIndex).toBe(-1)
    })

    it("has parts off to start with, and sends them only when switched on", async () => {
        mocks.createTask.mockResolvedValue(task())
        await form(makeBoard())
        await type(labelled("Task"), "Build it")
        expect(partsSwitch()!.getAttribute("aria-checked")).toBe("false")
        expect(field()).toBeUndefined()
        await click("Create task")
        expect(mocks.createTask.mock.calls[0][0]).not.toHaveProperty("uses_parts")

        await flipParts()
        expect(field()).toBeDefined()
        await click("Create task")
        expect(mocks.createTask.mock.calls[1][0].uses_parts).toBe(true)
        expect(mocks.createTask.mock.calls[1][0]).not.toHaveProperty("part_ids")
    })

    it("drops the chosen parts when switched off, and counts the switch as a change", async () => {
        mocks.createTask.mockResolvedValue(task())
        const onClose = vi.fn()
        await form(makeBoard(), onClose)
        await flipParts()
        mocks.confirmDialog.mockResolvedValueOnce(false)
        await click("Cancel")
        expect(mocks.confirmDialog).toHaveBeenCalledTimes(1)
        expect(onClose).not.toHaveBeenCalled()

        await choose("Gearbox", "Gearbox plate")
        expect(find("Unlink Gearbox plate")).toHaveLength(1)
        await flipParts()
        await flipParts()
        expect(find("Unlink Gearbox plate")).toHaveLength(0)
        await flipParts()
        await type(labelled("Task"), "Build it")
        await click("Create task")
        expect(mocks.createTask.mock.calls[0][0]).not.toHaveProperty("part_ids")
        expect(mocks.createTask.mock.calls[0][0]).not.toHaveProperty("uses_parts")
    })
})

describe("parts on an existing task", () => {
    it("can be switched on later", async () => {
        mocks.updateTask.mockResolvedValue(task())
        await editForm(task({ uses_parts: false }))
        expect(find("Link part")).toHaveLength(0)
        await flipParts()
        await click("Save changes")
        expect(mocks.updateTask.mock.calls[0][1].uses_parts).toBe(true)
    })

    it("leaves the switch out of a save that didn't touch it", async () => {
        mocks.updateTask.mockResolvedValue(task())
        await editForm(task({ uses_parts: false }))
        await type(labelled("Task"), "Renamed")
        await click("Save changes")
        expect(mocks.updateTask.mock.calls[0][1]).not.toHaveProperty("uses_parts")
    })

    it("starts on for a task with parts on and nothing linked, and can be switched off", async () => {
        mocks.updateTask.mockResolvedValue(task())
        await editForm(task())
        expect(partsSwitch()!.getAttribute("aria-checked")).toBe("true")
        expect(partsSwitch()!.disabled).toBe(false)
        await type(labelled("Task"), "Renamed")
        await click("Save changes")
        expect(mocks.updateTask.mock.calls[0][1]).not.toHaveProperty("uses_parts")
        await flipParts()
        await click("Save changes")
        expect(mocks.updateTask.mock.calls[1][1].uses_parts).toBe(false)
    })

    it("can't be switched off while parts are linked, and says why", async () => {
        const linked = task({ part_count: 1 })
        // Linked after the form opened: the board's copy says so.
        await editForm(task(), makeBoard({ tasks: [linked] }))
        expect(partsSwitch()!.disabled).toBe(true)
        expect(partsSwitch()!.getAttribute("aria-checked")).toBe("true")
        expect(document.getElementById(partsSwitch()!.getAttribute("aria-describedby")!)?.textContent).toBe("Unlink its parts to turn this off.")
    })

    it("offers only Link part on a task that doesn't use parts, which opens the section", async () => {
        const plain = task({ uses_parts: false })
        await detail(plain, makeBoard())
        expect(find("Link part")).toHaveLength(1)
        expect(find("Upload drawings")).toHaveLength(0)
        expect(mocks.fetchParts).not.toHaveBeenCalled()
        await click("Link part")
        expect(document.activeElement).toBe(field())
        await detail(task({ uses_parts: false, status: "done" }), makeBoard())
        expect(find("Link part")).toHaveLength(0)
    })

    it("shows the Parts section when the switch was on", async () => {
        await detail(task(), makeBoard())
        expect(document.body.textContent).toContain("Parts")
        expect(find("Link part")).toHaveLength(1)
    })
})

describe("a task's parts", () => {
    const linked = { part_count: 2, parts_made_count: 1 }

    it("links parts, without offering the ones already there, and recounts the task", async () => {
        mocks.fetchTaskParts.mockResolvedValue([shaft])
        mocks.linkTaskParts.mockResolvedValue([shaft, plate])
        const board = makeBoard()
        await detail(task({ part_count: 1, parts_made_count: 1 }), board)
        await click("Link part")
        await type(field(), "Pivot")
        expect(choices().map(o => o.textContent)).toEqual(['Create "Pivot"'])
        await choose("Gearbox", "Gearbox plate")
        expect(mocks.linkTaskParts).toHaveBeenCalledWith("t1", ["p1"])
        expect(board.applyPartCounts).toHaveBeenLastCalledWith("t1", [shaft, plate])
        expect(document.body.textContent).toContain("1 of 2 made")
    })

    it("says why parts weren't added, in the field or on the task if it was closed", async () => {
        const failure = () => Object.assign(new Error("That part is archived"), { status: 409 })
        mocks.linkTaskParts.mockRejectedValueOnce(failure())
        const board = makeBoard()
        await detail(task(), board)
        await click("Link part")
        await choose("Gearbox", "Gearbox plate")
        expect(document.querySelector("[role=alert]")?.textContent).toContain("That part is archived")
        expect(field().value).toBe("Gearbox")
        expect(board.setActionError).not.toHaveBeenCalled()

        let fail!: (e: Error) => void
        mocks.linkTaskParts.mockImplementation(() => new Promise((_, reject) => { fail = reject }))
        await choose("Gearbox", "Gearbox plate")
        await click("Done")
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
        expect(find("Link part")).toHaveLength(1)
        expect(find("Unlink Gearbox plate")).toHaveLength(1)
    })

    it("has no controls for someone who only views, and nothing at all when it has no parts", async () => {
        mocks.perms = { parts: { view: true }, tasks: { view: true } }
        mocks.fetchTaskParts.mockResolvedValue([plate, shaft])
        await detail(task(linked), makeBoard({ canChangeStatus: () => false, readOnly: true }))
        expect(document.body.textContent).toContain("Gearbox plate")
        expect(find("Link part")).toHaveLength(0)
        expect(find("Unlink Gearbox plate")).toHaveLength(0)
        await detail(task(), makeBoard({ canChangeStatus: () => false, readOnly: true }))
        expect(document.body.textContent).not.toContain("Parts")
    })

    it("shows only the count offline", async () => {
        mocks.offline = true
        await detail(task(linked), makeBoard({ offline: true, canChangeStatus: () => false }))
        expect(document.body.textContent).toContain("1 of 2 made")
        expect(mocks.fetchTaskParts).not.toHaveBeenCalled()
        expect(find("Link part")).toHaveLength(0)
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
    const upload = async (...names: string[]) => {
        const input = document.querySelector<HTMLInputElement>("input[type=file]")!
        Object.defineProperty(input, "files", { value: names.map(n => new File(["%PDF-1.4"], n)), configurable: true })
        await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })) })
        await act(async () => { await new Promise(r => setTimeout(r, 20)) })
    }
    beforeEach(() => {
        resetUploads()
        mocks.fetchPartsConfig.mockResolvedValue({ uploads_enabled: true, max_file_bytes: 1000 })
        mocks.createUpload.mockResolvedValue({ file_id: "f1", upload_url: "http://store/f1", headers: {}, expires_in: 900 })
        mocks.putUpload.mockResolvedValue(200)
        mocks.confirmUpload.mockResolvedValue({ ...plate, files: [], tasks: [] })
    })

    it("uploads to the part a file names, and makes and links one for a new name", async () => {
        const spacer = part({ id: "p3", name: "Spacer", stage: "design" })
        mocks.fetchTaskParts.mockResolvedValue([plate])
        mocks.createPart.mockResolvedValue(spacer)
        mocks.linkTaskParts.mockResolvedValue([plate, spacer])
        await detail(task({ part_count: 1, area: "Drivetrain" }), makeBoard())
        await upload("Gearbox plate.pdf", "Spacer.pdf", "Spacer.step")
        expect(mocks.createPart).toHaveBeenCalledTimes(1)
        expect(mocks.createPart).toHaveBeenCalledWith(expect.objectContaining({ name: "Spacer", part_number: null, subsystem: "Drivetrain" }))
        expect(mocks.linkTaskParts.mock.calls).toEqual([["t1", ["p3"]]])
        expect(mocks.createUpload.mock.calls.map(c => [c[0], c[1].filename]).sort()).toEqual([
            ["p1", "Gearbox plate.pdf"], ["p3", "Spacer.pdf"], ["p3", "Spacer.step"],
        ])
    })

    it("makes one part when the same new name is added twice in a row", async () => {
        const spacer = part({ id: "p3", name: "Spacer", stage: "design" })
        mocks.createPart.mockResolvedValue(spacer)
        mocks.linkTaskParts.mockResolvedValue([spacer])
        await detail(task(), makeBoard())
        const input = document.querySelector<HTMLInputElement>("input[type=file]")!
        await act(async () => {
            for (const name of ["Spacer.pdf", "Spacer.step"]) {
                Object.defineProperty(input, "files", { value: [new File(["%PDF-1.4"], name)], configurable: true })
                input.dispatchEvent(new Event("change", { bubbles: true }))
            }
            await new Promise(r => setTimeout(r, 20))
        })
        expect(mocks.createPart).toHaveBeenCalledTimes(1)
        expect(mocks.createUpload).toHaveBeenCalledTimes(2)
    })

    it("makes no part for a file it can't send, and says why", async () => {
        const board = makeBoard()
        await detail(task(), board)
        await upload("Spacer.sldprt")
        expect(mocks.createPart).not.toHaveBeenCalled()
        expect(board.setActionError).toHaveBeenLastCalledWith("Spacer.sldprt: Not a PDF, DXF or STEP file.")
    })

    it.each([
        ["parts.edit", () => { mocks.perms = { ...ALL, parts: { view: true, edit: false, make: true, release: false } } }],
        ["tasks.participate", () => { mocks.perms = { ...ALL, tasks: { view: true, participate: false } } }],
        // Then a name can't be known to be new.
        ["the parts list", () => mocks.fetchParts.mockRejectedValue(new Error("down"))],
    ])("offers no upload without %s", async (_, lose) => {
        lose()
        await detail(task(), makeBoard())
        expect(document.querySelector("input[type=file]")).toBeNull()
    })

    it("links a part that was made elsewhere, without making another", async () => {
        mocks.linkTaskParts.mockResolvedValue([plate])
        await detail(task(), makeBoard())
        await upload("Gearbox plate_B.pdf")
        expect(mocks.createPart).not.toHaveBeenCalled()
        expect(mocks.linkTaskParts.mock.calls).toEqual([["t1", ["p1"]]])
    })

    it("keeps a part's failed upload in view when it couldn't be linked either", async () => {
        mocks.linkTaskParts.mockRejectedValue(new Error(""))
        mocks.createUpload.mockRejectedValue(new Error(""))
        const board = makeBoard()
        await detail(task(), board)
        await upload("Gearbox plate.pdf")
        expect(button("Retry Gearbox plate.pdf")).toBeTruthy()
        expect(board.setActionError).toHaveBeenLastCalledWith(expect.stringContaining("Gearbox plate"))
    })

    it("keeps one lot's problem when another follows it", async () => {
        const board = makeBoard()
        await detail(task(), board)
        const input = document.querySelector<HTMLInputElement>("input[type=file]")!
        await act(async () => {
            for (const name of ["one.txt", "two.txt"]) {
                Object.defineProperty(input, "files", { value: [new File(["x"], name)], configurable: true })
                input.dispatchEvent(new Event("change", { bubbles: true }))
            }
            await new Promise(r => setTimeout(r, 20))
        })
        expect(board.setActionError).toHaveBeenLastCalledWith("one.txt: Not a PDF, DXF or STEP file. two.txt: Not a PDF, DXF or STEP file.")
    })

    it("takes files dropped anywhere on the page", async () => {
        mocks.linkTaskParts.mockResolvedValue([plate])
        await detail(task(), makeBoard())
        const event = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), {
            dataTransfer: { types: ["Files"], files: [new File(["%PDF-1.4"], "Gearbox plate.pdf")] },
        })
        await act(async () => { document.body.dispatchEvent(event); await new Promise(r => setTimeout(r, 20)) })
        expect(event.defaultPrevented).toBe(true)
        expect(mocks.createUpload).toHaveBeenCalledTimes(1)
    })

    it("opens a part's drawing from its row", async () => {
        const drawn = part({ drawing: { id: "d1", filename: "plate.pdf", created_at: "2026-03-01T00:00:00+00:00" } })
        mocks.fetchParts.mockResolvedValue([drawn, shaft])
        mocks.fetchTaskParts.mockResolvedValue([drawn, shaft])
        await detail(task({ part_count: 2 }), makeBoard())
        const open = [...document.querySelectorAll("a")].filter(a => a.getAttribute("href")?.endsWith("/download"))
        expect(open.map(a => [a.getAttribute("aria-label"), a.target, a.closest("button")])).toEqual([["Open drawing for Gearbox plate", "_blank", null]])
    })
})
