// @vitest-environment jsdom
// The short way from a task to a ready part: typing to link, the next step on a row, and what follows.
import { act, createElement, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BootstrapLatestContext, createBootstrapLatest } from "@/contexts/bootstrapContext"
import { countChange } from "@/lib/partRules"
import type { Part, PartStage, ProgressChange } from "@/lib/partsApi"
import type { Task } from "@/lib/tasksApi"
import type { TaskBoard } from "@/lib/useTaskBoard"

const mocks = vi.hoisted(() => ({
    perms: {} as Record<string, Record<string, boolean>>, offline: false,
    fetchParts: vi.fn(), fetchPart: vi.fn(), createPart: vi.fn(), progressPart: vi.fn(),
    fetchTaskParts: vi.fn(), linkTaskParts: vi.fn(), unlinkTaskPart: vi.fn(), handOffPart: vi.fn(), fetchPartNotes: vi.fn(async () => []),
    createTask: vi.fn(), updateTask: vi.fn(), fetchNotes: vi.fn(), confirmDialog: vi.fn(),
}))
vi.mock("@/contexts/authContext", () => ({
    useOnboardedUser: () => ({ id: "u1", display_name: "Test", permissions: mocks.perms }),
    useIsOffline: () => mocks.offline,
}))
vi.mock("@/contexts/pageHeaderContext", () => ({ usePageHeader: () => undefined }))
vi.mock("@/lib/confirmDialog", () => ({ confirmDialog: mocks.confirmDialog }))
vi.mock("@/lib/partsApi", async original => ({
    ...await original<typeof import("@/lib/partsApi")>(),
    fetchParts: mocks.fetchParts, fetchPart: mocks.fetchPart, createPart: mocks.createPart, progressPart: mocks.progressPart,
    fetchTaskParts: mocks.fetchTaskParts, linkTaskParts: mocks.linkTaskParts, unlinkTaskPart: mocks.unlinkTaskPart,
    handOffPart: mocks.handOffPart, fetchPartNotes: mocks.fetchPartNotes,
}))
vi.mock("@/lib/tasksApi", async original => ({
    ...await original<typeof import("@/lib/tasksApi")>(),
    createTask: mocks.createTask, updateTask: mocks.updateTask, fetchNotes: mocks.fetchNotes,
}))

import TaskDetail from "@/components/tasks/TaskDetail"
import TaskFormSheet from "@/components/tasks/TaskFormSheet"
import PartsPage from "@/pages/PartsPage"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const task = (over: Partial<Task> = {}): Task => ({
    id: "t1", title: "Build the gearbox", area: "Gearbox", bucket: "cad", priority: "med", status: "doing",
    assignee_id: "u1", assignee_name: "Test", assignee_picture: null, due_date: null, event_key: null,
    created_by: "u2", created_by_name: "Maya", finished_by: null, finished_by_name: null, reviewed_by: null, reviewed_by_name: null,
    created_at: "2026-03-01T00:00:00Z", updated_at: "2026-03-01T00:00:00Z", contributors: [], note_count: 0,
    part_count: 0, parts_made_count: 0, uses_parts: true,
    ...over,
})
const part = (over: Partial<Part> = {}): Part => ({
    id: "p1", part_number: null, name: "Gearbox plate", season: 2027, subsystem: "General", material: null, process: null,
    notes: null, qty_needed: 1, qty_made: 0, stage: "design", source: "manual", created_by: "u1", created_by_name: "Maya", task_count: 1, drawing: null,
    designer_id: null, designer_name: null, designer_picture: null, maker_id: null, maker_name: null, maker_picture: null, contributors: [], note_count: 0,
    archived_at: null, created_at: "2026-03-01T00:00:00+00:00", updated_at: "2026-03-01T00:00:00+00:00",
    ...over,
})

const CAD = { parts: { view: true, edit: true }, tasks: { view: true, participate: true } }
const MAKER = { parts: { view: true, edit: true, make: true }, tasks: { view: true, participate: true } }
const VIEWER = { parts: { view: true }, tasks: { view: true } }

/** What the server holds: every part, and which are on the task. */
let parts: Part[]
let linked: string[]
let clock: number
let root: Root
let host: HTMLElement

const onTask = () => linked.map(id => parts.find(p => p.id === id)!)

const makeBoard = (over: Partial<TaskBoard> = {}): TaskBoard => ({
    tasks: [], people: [], loading: false, loadError: null, retryLoad: vi.fn(async () => undefined), actionError: null, setActionError: vi.fn(),
    canAssign: false, readOnly: false, mySubteam: null, canEditTask: () => false, canChangeStatus: () => true, offline: false,
    todayMs: 0, unread: () => 0, runAction: vi.fn(async fn => { await fn() }), handleClaim: vi.fn(async () => undefined), handleDelete: vi.fn(async () => undefined),
    applyTask: vi.fn(), bumpNoteCount: vi.fn(), applyPartCounts: vi.fn(), markNotesRead: vi.fn(), cancelMarkNotesRead: vi.fn(), refreshTasksSilently: vi.fn(async () => undefined),
    ...over,
})

const render = async (el: ReactElement) => {
    await act(async () => root.render(createElement(BootstrapLatestContext.Provider, { value: store }, createElement(MemoryRouter, null, el))))
}
let store: ReturnType<typeof createBootstrapLatest>
const detail = (t: Task = task({ part_count: linked.length }), board = makeBoard()) => render(createElement(TaskDetail, {
    task: t, board, user: { id: "u1", display_name: "Test", permissions: mocks.perms } as never,
    people: [], noteDraft: "", onNoteDraftChange: vi.fn(), onEdit: vi.fn(),
}))

const nameOf = (b: Element) => b.getAttribute("aria-label") ?? b.textContent?.trim() ?? ""
const buttons = () => [...document.querySelectorAll("button")]
const find = (name: string) => buttons().filter(b => nameOf(b) === name)
const button = (name: string) => {
    const found = find(name).at(-1)
    if (!found) throw new Error(`No button "${name}" among: ${buttons().map(nameOf).join(" | ")}`)
    return found
}
const click = async (name: string) => { await act(async () => button(name).click()) }
const labelled = (text: string) => [...document.querySelectorAll("label")].find(l => l.textContent === text)?.control as HTMLInputElement
const type = async (el: HTMLInputElement, value: string) => {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value)
        el.dispatchEvent(new Event("input", { bubbles: true }))
    })
}
const field = () => labelled("Link part")
const key = async (k: string) => {
    let allowed = true
    await act(async () => { allowed = field().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })) })
    return allowed
}
const choices = () => [...document.querySelectorAll<HTMLElement>('[aria-label="Matching parts"] [role=option]')]
const highlighted = () => choices().find(o => o.getAttribute("aria-selected") === "true")?.textContent
const later = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms) }) }
const open = async () => { await detail(); await click("Link part") }

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    Object.defineProperty(window, "innerWidth", { value: 375, configurable: true })
    window.matchMedia = ((query: string) => ({ matches: /max-width|reduce/.test(query), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
    globalThis.CSS ??= { escape: (s: string) => s } as typeof CSS
    vi.clearAllMocks()
    localStorage.clear()
    mocks.perms = CAD
    mocks.offline = false
    clock = 1
    parts = [part(), part({ id: "p2", name: "Pivot shaft", part_number: "3473-27-102" }), part({ id: "p3", name: "Gearbox plate 2" })]
    linked = []
    mocks.fetchNotes.mockResolvedValue([])
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.fetchParts.mockImplementation(async () => [...parts])
    mocks.fetchTaskParts.mockImplementation(async () => onTask())
    mocks.linkTaskParts.mockImplementation(async (_: string, [id]: string[]) => { linked = [...linked, id]; return onTask() })
    mocks.createPart.mockImplementation(async (input: Partial<Part>) => {
        const made = part({ ...input, id: `new${parts.length}`, task_count: 0 })
        parts = [made, ...parts]
        return made
    })
    // The server's rules: marking made raises the count.
    mocks.progressPart.mockImplementation(async (id: string, expected: PartStage, change: ProgressChange) => {
        const held = parts.find(p => p.id === id)!
        const step = change.qty_delta
        // A step counts on top of whatever is there; anything else must match what was seen.
        if (step === undefined && (held.stage !== expected || (change.expected_qty_made ?? held.qty_made) !== held.qty_made)) {
            throw Object.assign(new Error("This part has already moved on. Refresh and try again"), { status: 409 })
        }
        const qty = step === undefined ? change.qty_made ?? held.qty_made : Math.max(0, held.qty_made + step)
        const stage = (step === undefined ? change.stage : countChange(held, qty).stage) ?? held.stage
        const next = { ...held, stage, qty_made: change.stage === "made" && held.stage !== "made" ? Math.max(qty, held.qty_needed) : qty,
            updated_at: `2026-03-0${++clock}T00:00:00+00:00` }
        parts = parts.map(p => p.id === id ? next : p)
        return next
    })
    store = createBootstrapLatest()
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers() })

describe("linking by typing", () => {
    it("opens one focused field, links on Enter, and stays for the next", async () => {
        await open()
        expect(document.activeElement).toBe(field())
        expect(document.querySelector("[role=dialog]")).toBeNull()
        await type(field(), "pivot")
        expect(field().getAttribute("aria-expanded")).toBe("true")
        expect(field().getAttribute("aria-activedescendant")).toBe(choices()[1].id)
        await type(field(), "27-102")
        await key("ArrowDown")
        await key("Enter")
        expect(mocks.linkTaskParts).toHaveBeenCalledWith("t1", ["p2"])
        expect(field().value).toBe("")
        expect(find("Unlink Pivot shaft")).toHaveLength(1)
    })

    it("takes an exact name first, then Create, and offers Create last", async () => {
        await open()
        await type(field(), "gearbox PLATE")
        expect(highlighted()).toBe("Gearbox plate")
        await type(field(), "gearbox")
        expect(highlighted()).toBe('Create "gearbox"')
        expect(choices().at(-1)!.textContent).toBe('Create "gearbox"')
    })

    it("takes the top match for someone who can't make parts", async () => {
        mocks.perms = { parts: { view: true }, tasks: { view: true, participate: true } }
        await open()
        await type(field(), "gearbox")
        expect(highlighted()).toBe("Gearbox plate")
        expect(choices().some(o => o.textContent?.startsWith("Create"))).toBe(false)
    })

    it("makes a part with the task's area as its subsystem, and links it in one go", async () => {
        await open()
        await type(field(), "Spacer")
        await key("Enter")
        expect(mocks.createPart).toHaveBeenCalledWith({ name: "Spacer", subsystem: "Gearbox" })
        expect(find("Unlink Spacer")).toHaveLength(1)
    })

    it("leaves the subsystem out for a General area", async () => {
        await detail(task({ area: "General" }))
        await click("Link part")
        await type(field(), "Spacer")
        await key("Enter")
        expect(mocks.createPart).toHaveBeenCalledWith({ name: "Spacer" })
    })

    it("links the part it already made when only linking failed", async () => {
        await open()
        mocks.linkTaskParts.mockRejectedValueOnce(new Error("network"))
        await type(field(), "Spacer")
        await key("Enter")
        expect(document.querySelector("[role=alert]")?.textContent).toBe('Made "Spacer", but couldn\'t link it. Choose it again to link it.')
        expect(field().value).toBe("Spacer")
        expect(highlighted()).toContain("Spacer")
        await key("Enter")
        expect(mocks.createPart).toHaveBeenCalledTimes(1)
        expect(find("Unlink Spacer")).toHaveLength(1)
    })

    it("does not make a second part of one already on the task", async () => {
        linked = ["p2"]
        await open()
        await type(field(), "Pivot shaft")
        expect(document.body.textContent).toContain("Already linked.")
        await key("Enter")
        expect(mocks.createPart).not.toHaveBeenCalled()
        expect(mocks.linkTaskParts).not.toHaveBeenCalled()
    })

    it("closes on Esc and on Done without closing what's around it, and gives the button its focus back", async () => {
        await open()
        expect(await key("Escape")).toBe(false)
        expect(field()).toBeUndefined()
        await later(1)
        expect(document.activeElement).toBe(button("Link part"))
        await click("Link part")
        await click("Done")
        expect(field()).toBeUndefined()
    })
})

describe("the next step on a task's row", () => {
    beforeEach(() => { linked = ["p1"] })

    it("is beside the row's button, not in it, and only for people who may take it", async () => {
        await detail()
        expect(button("Mark ready, Gearbox plate").parentElement!.closest("button")).toBeNull()
        mocks.perms = VIEWER
        await detail()
        expect(find("Mark ready, Gearbox plate")).toHaveLength(0)
    })

    it("becomes Undo, ignores a double tap, then offers the step after", async () => {
        mocks.perms = MAKER
        await detail()
        await click("Mark ready, Gearbox plate")
        await click("Undo, Gearbox plate")
        expect(mocks.progressPart).toHaveBeenCalledTimes(1)
        await later(6000)
        expect(find("Undo, Gearbox plate")).toHaveLength(0)
        expect(find("Start making, Gearbox plate")).toHaveLength(1)
    })

    it("undoes the stage, and the count that marking made raised", async () => {
        mocks.perms = MAKER
        parts = [part({ stage: "making", qty_needed: 4, qty_made: 1 })]
        await detail()
        await click("Mark made, Gearbox plate")
        expect(parts[0]).toMatchObject({ stage: "made", qty_made: 4 })
        await later(700)
        await click("Undo, Gearbox plate")
        expect(parts[0]).toMatchObject({ stage: "making", qty_made: 1 })
        // The same tap again must not do it all over.
        await click("Mark made, Gearbox plate")
        expect(parts[0].stage).toBe("making")
    })

    it("takes the name off again when undoing a start put it there", async () => {
        mocks.perms = MAKER
        parts = [part({ stage: "ready" })]
        await detail()
        const save = mocks.progressPart.getMockImplementation()!
        // The server makes whoever starts a part its maker.
        mocks.progressPart.mockImplementationOnce(async (...args) => {
            await save(...args)
            return parts[0] = { ...parts[0], maker_id: "u1", maker_name: "Test" }
        })
        mocks.handOffPart.mockImplementation(async () => parts[0] = { ...parts[0], maker_id: null, maker_name: null })
        await click("Start making, Gearbox plate")
        await later(700)
        await click("Undo, Gearbox plate")
        expect(mocks.handOffPart).toHaveBeenCalledWith("p1", "maker", null, "u1")
        expect(parts[0]).toMatchObject({ stage: "ready", maker_id: null })
    })

    it("leaves the maker alone when undoing a start on a part someone already had", async () => {
        mocks.perms = MAKER
        parts = [part({ stage: "ready", maker_id: "u3", maker_name: "Leo Park" })]
        await detail()
        await click("Start making, Gearbox plate")
        await later(700)
        await click("Undo, Gearbox plate")
        expect(parts[0].stage).toBe("ready")
        expect(mocks.handOffPart).not.toHaveBeenCalled()
    })

    it("undoes a ready part without asking for the count, which CAD may not set", async () => {
        await detail()
        await click("Mark ready, Gearbox plate")
        await later(700)
        await click("Undo, Gearbox plate")
        expect(mocks.progressPart.mock.calls[1][2]).toEqual({ stage: "design" })
    })

    it("holds the spot while saving, and says why when it fails", async () => {
        const board = makeBoard()
        await detail(task({ part_count: 1 }), board)
        let fail!: (e: Error) => void
        mocks.progressPart.mockImplementation(() => new Promise((_, reject) => { fail = reject }))
        await click("Mark ready, Gearbox plate")
        await click("Undo, Gearbox plate")
        expect(mocks.progressPart).toHaveBeenCalledTimes(1)
        await act(async () => fail(new Error("network")))
        expect(board.setActionError).toHaveBeenCalledWith("Couldn't update the part.")
        expect(find("Mark ready, Gearbox plate")).toHaveLength(1)
    })

    it("has none offline", async () => {
        mocks.offline = true
        await detail(task({ part_count: 1 }), makeBoard({ offline: true }))
        expect(find("Mark ready, Gearbox plate")).toHaveLength(0)
        expect(find("Link part")).toHaveLength(0)
    })
})

describe("marking all ready", () => {
    beforeEach(() => { linked = ["p1", "p2"] })

    it("shows for two or more in design, and names the ones that failed", async () => {
        const board = makeBoard()
        await detail(task({ part_count: 2 }), board)
        const progress = mocks.progressPart.getMockImplementation()!
        mocks.progressPart.mockImplementation(async (id: string, ...rest) => {
            if (id === "p2") throw new Error("network")
            return progress(id, ...rest)
        })
        await click("Mark all ready")
        expect(mocks.progressPart).toHaveBeenCalledTimes(2)
        expect(board.setActionError).toHaveBeenLastCalledWith("Couldn't mark Pivot shaft ready.")
        expect(find("Start making, Gearbox plate")).toHaveLength(0)
        expect(find("Mark all ready")).toHaveLength(0)
    })

    it("sends one request at a time for a double press, and needs parts.edit", async () => {
        await detail()
        mocks.progressPart.mockImplementation(() => new Promise(() => {}))
        await click("Mark all ready")
        await click("Mark all ready")
        expect(mocks.progressPart).toHaveBeenCalledTimes(1)
        mocks.perms = VIEWER
        await detail()
        expect(find("Mark all ready")).toHaveLength(0)
    })
})

describe("taking back Mark all ready", () => {
    beforeEach(() => { linked = ["p1", "p2"] })
    const stages = () => Object.fromEntries(parts.map(p => [p.id, p.stage]))

    it("returns only what it moved and is still ready", async () => {
        await detail()
        await click("Mark all ready")
        parts = parts.map(p => p.id === "p2" ? { ...p, stage: "making" } : p)
        await later(1000)
        await click("Undo")
        expect(stages()).toMatchObject({ p1: "design", p2: "making" })
        expect(find("Undo")).toHaveLength(0)
    })

    it("stops offering after a moment", async () => {
        await detail()
        await click("Mark all ready")
        await later(6000)
        expect(find("Undo")).toHaveLength(0)
        expect(stages()).toMatchObject({ p1: "ready", p2: "ready" })
    })
})

describe("typing the count", () => {
    beforeEach(() => {
        linked = ["p1"]
        mocks.perms = MAKER
        mocks.fetchPart.mockImplementation(async () => ({ ...parts[0], tasks: [], files: [], handoffs: [] }))
    })

    it("saves the number with the stage it implies and the count it replaces", async () => {
        parts = [part({ stage: "making", qty_needed: 40, qty_made: 3 })]
        await detail()
        await act(async () => document.querySelector<HTMLButtonElement>("li[data-part-id] button")!.click())
        await click("3 of 40 made")
        const input = document.querySelector<HTMLInputElement>('input[aria-label="How many are made"]')!
        await type(input, "40")
        await click("Save")
        expect(mocks.progressPart.mock.calls[0][2]).toEqual({ stage: "made", qty_made: 40, expected_qty_made: 3 })
        expect(document.body.textContent).toContain("40 of 40 made")
    })
})

describe("all parts made", () => {
    beforeEach(() => {
        linked = ["p1"]
        parts = [part({ stage: "made", qty_made: 1 })]
    })

    it("offers the review, and sends it only when asked", async () => {
        mocks.updateTask.mockResolvedValue(task())
        await detail(task({ part_count: 1, parts_made_count: 1 }))
        expect(document.body.textContent).toContain("All parts made")
        expect(mocks.updateTask).not.toHaveBeenCalled()
        await click("Send to review")
        expect(mocks.updateTask).toHaveBeenCalledWith("t1", { status: "review" })
    })

    it.each([
        ["in review", { status: "review" as const }, {}],
        ["done", { status: "done" as const }, {}],
        ["someone can't change", {}, { canChangeStatus: () => false }],
    ])("offers nothing on a task %s", async (_, over, board) => {
        await detail(task({ part_count: 1, parts_made_count: 1, ...over }), makeBoard(board))
        expect(find("Send to review")).toHaveLength(0)
    })
})

describe("a new task", () => {
    const form = () => render(createElement(TaskFormSheet, { mode: "create", board: makeBoard(), people: [], defaultBucket: "cad", onClose: vi.fn() }))
    const start = async () => {
        await form()
        await type(labelled("Task"), "Build it")
        await act(async () => document.querySelector<HTMLButtonElement>("[role=switch]")!.click())
    }
    const add = async (name: string) => { await type(field(), name); await key("Enter") }

    it("holds new names until the task is saved, so discarding makes no part", async () => {
        await start()
        await add("Spacer")
        expect(find("Unlink Spacer")).toHaveLength(1)
        expect(mocks.createTask).not.toHaveBeenCalled()
        await click("Cancel")
        expect(mocks.confirmDialog).toHaveBeenCalled()
        expect(mocks.createPart).not.toHaveBeenCalled()
    })

    it("keeps the parts it made after a failure halfway, so saving again makes no second", async () => {
        mocks.createTask.mockResolvedValue(task())
        await start()
        await add("Spacer")
        await add("Washer")
        const create = mocks.createPart.getMockImplementation()!
        mocks.createPart.mockImplementationOnce(create).mockRejectedValueOnce(new Error("network"))
        await click("Create task")
        expect(document.querySelector("[role=alert]")?.textContent).toContain('Couldn\'t make "Washer".')
        expect(mocks.createTask).not.toHaveBeenCalled()
        await click("Create task")
        expect(mocks.createPart.mock.calls.map(c => c[0].name)).toEqual(["Spacer", "Washer", "Washer"])
        expect(mocks.createTask.mock.calls[0][0].part_ids).toHaveLength(2)
    })
})

describe("the next step on the Parts page", () => {
    const names = () => [...document.querySelectorAll("li[data-part-id]")].map(li => li.getAttribute("data-part-id"))
    const page = () => render(createElement(PartsPage))

    it("keeps a moved part in its place under a sort until Undo goes", async () => {
        localStorage.setItem("parts-sort", "stage")
        await page()
        const before = names()
        await click(`Mark ready, ${parts.find(p => p.id === before[0])!.name}`)
        expect(names()).toEqual(before)
        await later(6000)
        expect(names()).toEqual([...before.slice(1), before[0]])
    })

    it("keeps it in place under a stage filter that would hide it", async () => {
        Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true })
        await page()
        await click("Stage: All stages")
        await act(async () => [...document.querySelectorAll<HTMLElement>("[role=option] button")].find(o => o.textContent === "In design")!.click())
        await click("Mark ready, Pivot shaft")
        expect(names()).toContain("p2")
        await later(6000)
        expect(names()).not.toContain("p2")
    })

    it("has no step for someone who only views", async () => {
        mocks.perms = VIEWER
        await page()
        expect(buttons().some(b => nameOf(b).startsWith("Mark "))).toBe(false)
    })
})

/** What the 30 second poll does. */
const poll = async () => { await act(async () => { document.dispatchEvent(new Event("visibilitychange")) }) }
const alerts = () => [...document.querySelectorAll("[role=alert]")].map(a => a.textContent)
const held = <T,>() => {
    let resolve!: (value: T) => void, reject!: (err: unknown) => void
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
    return { promise, resolve, reject }
}
const press = async (name: string) => { await act(async () => { button(name).focus(); button(name).click() }) }
const newTask = () => render(createElement(TaskFormSheet, { mode: "create", board: makeBoard(), people: [], defaultBucket: "cad", onClose: vi.fn() }))
const startTask = async () => {
    await newTask()
    await type(labelled("Task"), "Build it")
    await act(async () => document.querySelector<HTMLButtonElement>("[role=switch]")!.click())
}

describe("the choice under the field", () => {
    const mouse = async (el: Element, kind: string) => { await act(async () => { el.dispatchEvent(new MouseEvent(kind, { bubbles: true })) }) }

    it("is not taken by a mouse that is only resting there", async () => {
        await open()
        await type(field(), "gearbox")
        await mouse(choices()[0], "mouseover")
        expect(highlighted()).toBe('Create "gearbox"')
        await mouse(choices()[0], "mousemove")
        expect(highlighted()).toBe("Gearbox plate")
    })

    it("stays on the part arrowed to when the list changes under it", async () => {
        await open()
        await type(field(), "gearbox")
        await key("ArrowDown")
        expect(highlighted()).toBe("Gearbox plate")
        parts = [part({ id: "p9", name: "Gearbox new one" }), ...parts]
        await poll()
        expect(choices()[0].textContent).toBe("Gearbox new one")
        expect(highlighted()).toBe("Gearbox plate")
    })

    it("does not offer a part still being made and linked", async () => {
        await open()
        const link = held<Part[]>()
        mocks.linkTaskParts.mockReturnValueOnce(link.promise)
        await type(field(), "Gearbox spacer")
        await key("Enter")
        await type(field(), "gearbox")
        expect(choices().some(o => o.textContent?.startsWith("Gearbox spacer"))).toBe(false)
        await type(field(), "gearbox spacer")
        expect(document.body.textContent).toContain("Already linked.")
        await key("Enter")
        expect(mocks.createPart).toHaveBeenCalledTimes(1)
    })

    it("puts the exact match first, so it is never cut off", async () => {
        parts = [...[1, 2, 3, 4, 5, 6, 7].map(n => part({ id: `b${n}`, name: `Bracket ${n}` })), part({ id: "b0", name: "Bracket" })]
        await open()
        await type(field(), "bracket")
        expect(choices()[0].textContent).toBe("Bracket")
        expect(highlighted()).toBe("Bracket")
    })

    it("neither makes nor takes a near match before the first fetch has answered", async () => {
        store.set("parts", [part()])
        const first = held<Part[]>()
        mocks.fetchParts.mockReturnValue(first.promise)
        await open()
        await type(field(), "gear")
        expect(choices().some(o => o.textContent?.startsWith("Create"))).toBe(false)
        await key("Enter")
        expect(mocks.linkTaskParts).not.toHaveBeenCalled()
        expect(mocks.createPart).not.toHaveBeenCalled()
        await act(async () => first.resolve(parts))
        expect(highlighted()).toBe('Create "gear"')
    })

    it("forgets a part made here once the list has had it", async () => {
        await open()
        await type(field(), "Spacer")
        await key("Enter")
        parts = parts.filter(p => p.name !== "Spacer")
        linked = []
        await poll()
        await detail(task({ part_count: 0, updated_at: "2026-03-02T00:00:00Z" }))
        await click("Unlink Spacer").catch(() => undefined)
        await type(field(), "Spacer")
        expect(choices().map(o => o.textContent)).toEqual(['Create "Spacer"'])
    })
})

describe("a link that fails while the next name is typed", () => {
    it("stays until that name works, with a way to try it again", async () => {
        await open()
        const link = held<Part[]>()
        mocks.linkTaskParts.mockReturnValueOnce(link.promise)
        await type(field(), "Spacer")
        await key("Enter")
        await type(field(), "Wa")
        await act(async () => link.reject(new TypeError("Failed to fetch")))
        await type(field(), "Washer")
        expect(alerts()).toEqual(['Made "Spacer", but couldn\'t link it. Choose it again to link it.'])
        await key("Enter")
        expect(alerts()).toHaveLength(1)
        await type(field(), "Bol")
        await click("Try again, Spacer")
        expect(alerts()).toEqual([])
        expect(field().value).toBe("Bol")
        expect(mocks.createPart.mock.calls.map(c => c[0].name)).toEqual(["Spacer", "Washer"])
        expect(find("Unlink Spacer")).toHaveLength(1)
    })

    it("names each one, and can be dismissed", async () => {
        await open()
        mocks.createPart.mockRejectedValue(new TypeError("Failed to fetch"))
        await type(field(), "Spacer")
        await key("Enter")
        await type(field(), "Washer")
        await key("Enter")
        expect(alerts()).toEqual(['Couldn\'t make "Spacer".', 'Couldn\'t make "Washer".'])
        await click("Dismiss, Spacer")
        expect(alerts()).toEqual(['Couldn\'t make "Washer".'])
    })

    it("says it in our words when the network drops on an existing part", async () => {
        await open()
        mocks.linkTaskParts.mockRejectedValueOnce(new TypeError("Failed to fetch"))
        await type(field(), "Pivot shaft")
        await key("Enter")
        expect(alerts()).toEqual(["Couldn't link Pivot shaft."])
    })
})

describe("when Undo goes", () => {
    beforeEach(() => { linked = ["p1"]; mocks.perms = MAKER })

    it("ignores a press meant for it, just after it runs out", async () => {
        await detail()
        await click("Mark ready, Gearbox plate")
        await later(6000)
        await later(300)
        await click("Start making, Gearbox plate")
        expect(mocks.progressPart).toHaveBeenCalledTimes(1)
        await later(300)
        await click("Start making, Gearbox plate")
        expect(mocks.progressPart).toHaveBeenCalledTimes(2)
    })

    it("goes when someone else changes the part, and waits before offering their next step", async () => {
        await detail()
        await click("Mark ready, Gearbox plate")
        await later(700)
        parts = [{ ...parts[0], stage: "making", updated_at: "2026-04-01T00:00:00+00:00" }, ...parts.slice(1)]
        await poll()
        expect(find("Undo, Gearbox plate")).toHaveLength(0)
        await click("Mark made, Gearbox plate")
        expect(mocks.progressPart).toHaveBeenCalledTimes(1)
    })

    it("stays for another go when it fails", async () => {
        await detail()
        await click("Mark ready, Gearbox plate")
        await later(700)
        mocks.progressPart.mockRejectedValueOnce(new TypeError("Failed to fetch"))
        await click("Undo, Gearbox plate")
        await later(700)
        await click("Undo, Gearbox plate")
        expect(parts[0].stage).toBe("design")
    })

    it("puts the count back after installed, even if that second request fails first", async () => {
        parts = [part({ stage: "made", qty_needed: 4, qty_made: 2 })]
        await detail()
        await click("Mark installed, Gearbox plate")
        await later(700)
        const progress = mocks.progressPart.getMockImplementation()!
        mocks.progressPart.mockImplementationOnce(progress).mockRejectedValueOnce(new TypeError("Failed to fetch"))
        await click("Undo, Gearbox plate")
        expect(parts[0]).toMatchObject({ stage: "made", qty_made: 4 })
        await later(700)
        await click("Undo, Gearbox plate")
        expect(mocks.progressPart.mock.calls.at(-1)![2]).toEqual({ expected_qty_made: 4, qty_made: 2 })
        expect(parts[0]).toMatchObject({ stage: "made", qty_made: 2 })
        expect(find("Undo, Gearbox plate")).toHaveLength(0)
    })

    it("leaves no timer behind when the task is closed", async () => {
        await detail()
        await click("Mark ready, Gearbox plate")
        const clear = vi.spyOn(globalThis, "clearTimeout")
        await act(async () => root.unmount())
        expect(clear).toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
        clear.mockRestore()
        root = createRoot(host)
    })

    it("tells the task board about a step that lands after the task is closed", async () => {
        const board = makeBoard()
        parts = [part({ stage: "making" })]
        await detail(task({ part_count: 1 }), board)
        const save = held<Part>()
        mocks.progressPart.mockReturnValueOnce(save.promise)
        await click("Mark made, Gearbox plate")
        await act(async () => root.unmount())
        await act(async () => save.resolve({ ...parts[0], stage: "made", qty_made: 1 }))
        expect(vi.mocked(board.applyPartCounts).mock.calls.at(-1)![1].map(p => p.stage)).toEqual(["made"])
        expect(board.refreshTasksSilently).toHaveBeenCalled()
        root = createRoot(host)
    })

    it("keeps a step taken since when an older link answer arrives", async () => {
        await detail()
        await click("Link part")
        const link = held<Part[]>()
        mocks.linkTaskParts.mockReturnValueOnce(link.promise)
        const old = parts[0]
        await type(field(), "Pivot shaft")
        await key("Enter")
        await click("Mark ready, Gearbox plate")
        await act(async () => link.resolve([old, parts.find(p => p.id === "p2")!]))
        expect(find("Undo, Gearbox plate")).toHaveLength(1)
    })
})

describe("marking all ready when some have moved on", () => {
    beforeEach(() => { linked = ["p1", "p2"] })

    it("does not name one that turns out to be ready", async () => {
        const board = makeBoard()
        await detail(task({ part_count: 2 }), board)
        parts = parts.map(p => p.id === "p2" ? { ...p, stage: "ready", updated_at: "2026-04-01T00:00:00+00:00" } : p)
        await click("Mark all ready")
        expect(vi.mocked(board.setActionError).mock.calls.filter(c => c[0])).toEqual([])
    })

    it("leaves out a row still saving its own step", async () => {
        await detail()
        mocks.progressPart.mockReturnValueOnce(new Promise(() => {}))
        await click("Mark ready, Gearbox plate")
        await click("Mark all ready")
        expect(mocks.progressPart.mock.calls.map(c => c[0])).toEqual(["p1", "p2"])
    })
})

describe("keyboard focus when a pressed button goes", () => {
    it("moves to the row's own button", async () => {
        linked = ["p1"]
        await detail()
        await press("Mark ready, Gearbox plate")
        await later(6000)
        expect(document.activeElement?.closest("[data-part-id]")?.getAttribute("data-part-id")).toBe("p1")
    })

    it("stays on Undo after Mark all ready, then moves to Link part", async () => {
        linked = ["p1", "p2"]
        await detail()
        await press("Mark all ready")
        expect(document.activeElement).toBe(button("Undo"))
        await later(6000)
        expect(document.activeElement).toBe(button("Link part"))
    })

    it("moves to the next row when a row leaves a filtered list", async () => {
        Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true })
        await render(createElement(PartsPage))
        await click("Stage: All stages")
        await act(async () => [...document.querySelectorAll<HTMLElement>("[role=option] button")].find(o => o.textContent === "In design")!.click())
        await press("Mark ready, Pivot shaft")
        await later(6000)
        expect(document.activeElement?.closest("[data-part-id]")?.getAttribute("data-part-id")).toBe("p3")
    })
})

describe("rows under a sort or filter", () => {
    const names = () => [...document.querySelectorAll("li[data-part-id]")].map(li => li.getAttribute("data-part-id"))

    it("all move together once no row shows Undo", async () => {
        mocks.perms = MAKER
        localStorage.setItem("parts-sort", "stage")
        await render(createElement(PartsPage))
        await click("Mark ready, Gearbox plate")
        await later(2000)
        await click("Mark ready, Pivot shaft")
        const before = names()
        await later(4000)
        expect(find("Start making, Gearbox plate")).toHaveLength(1)
        expect(names()).toEqual(before)
        await later(2000)
        expect(names()).toEqual(["p3", "p1", "p2"])
    })
})

describe("a part's details", () => {
    beforeEach(async () => {
        linked = ["p1"]
        mocks.perms = MAKER
        mocks.fetchPart.mockImplementation(async () => ({ ...parts[0], tasks: [], files: [], handoffs: [] }))
    })
    const openPart = async () => { await detail(); await act(async () => document.querySelector<HTMLButtonElement>("li[data-part-id] button")!.click()) }

    it("sends a step, not a total, from + and -", async () => {
        parts = [part({ stage: "ready", qty_needed: 2 })]
        await openPart()
        await click("One more made")
        await click("One more made")
        await click("One fewer made")
        // Steps, not totals: the server adds them to what it has.
        expect(mocks.progressPart.mock.calls.map(c => c[2])).toEqual([{ qty_delta: 1 }, { qty_delta: 1 }, { qty_delta: -1 }])
    })

    it("takes one step for a double tap", async () => {
        parts = [part({ stage: "ready" })]
        await openPart()
        const next = () => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")]
            .find(b => /^(Start making|Mark made)$/.test(b.textContent ?? ""))!
        await act(async () => next().click())
        await later(250)
        await act(async () => next().click())
        expect(mocks.progressPart).toHaveBeenCalledTimes(1)
        await later(400)
        await act(async () => next().click())
        expect(mocks.progressPart).toHaveBeenCalledTimes(2)
    })
})

describe("what stays hidden", () => {
    it("offers no review with a part unfinished", async () => {
        linked = ["p1", "p2"]
        parts = [part({ stage: "made", qty_made: 1 }), part({ id: "p2", name: "Pivot shaft" })]
        await detail(task({ part_count: 2, parts_made_count: 1 }))
        expect(find("Send to review")).toHaveLength(0)
    })

    it("has no Helping heading over nothing", async () => {
        await detail(task({ status: "done" }))
        expect(document.body.textContent).not.toContain("Helping")
    })
})

describe("a name left in the new task form", () => {
    beforeEach(() => { mocks.createTask.mockResolvedValue(task()) })

    it("is made and sent with the task, with the task's area", async () => {
        await startTask()
        await type(labelled("Area (optional)"), "Intake")
        await type(field(), "Spacer")
        await click("Create task")
        expect(mocks.createPart).toHaveBeenCalledWith({ name: "Spacer", subsystem: "Intake" })
        expect(mocks.createTask.mock.calls[0][0].part_ids).toHaveLength(1)
    })

    it("links the exact match and makes no other", async () => {
        await startTask()
        await type(field(), "pivot shaft")
        await click("Create task")
        expect(mocks.createPart).not.toHaveBeenCalled()
        expect(mocks.createTask.mock.calls[0][0].part_ids).toEqual(["p2"])
    })

    it("stops the save for someone who can only choose, rather than guess", async () => {
        mocks.perms = { parts: { view: true }, tasks: { view: true, participate: true } }
        await startTask()
        await type(field(), "gear")
        await click("Create task")
        expect(mocks.createTask).not.toHaveBeenCalled()
        expect(alerts()).toEqual(["Choose a part for what you typed, or clear the Link part field."])
    })

    it("is asked about on Cancel, and Esc clears only it", async () => {
        const onClose = vi.fn()
        mocks.confirmDialog.mockResolvedValue(false)
        await render(createElement(TaskFormSheet, { mode: "create", board: makeBoard(), people: [], defaultBucket: "cad", onClose }))
        await act(async () => document.querySelector<HTMLButtonElement>("[role=switch]")!.click())
        await type(field(), "Spacer")
        await click("Cancel")
        expect(mocks.confirmDialog).toHaveBeenCalled()
        mocks.confirmDialog.mockClear()
        await key("Escape")
        expect(field().value).toBe("")
        expect(mocks.confirmDialog).not.toHaveBeenCalled()
        expect(onClose).not.toHaveBeenCalled()
        // Empty, so the next Esc is the sheet's, which asks first.
        await key("Escape")
        expect(mocks.confirmDialog).toHaveBeenCalled()
    })

    it("takes no more than 50 parts", async () => {
        await startTask()
        for (let n = 1; n <= 50; n++) { await type(field(), `Part number ${n}`); await key("Enter") }
        await type(field(), "One too many")
        expect(choices()).toHaveLength(0)
        expect(document.body.textContent).toContain("50 parts is the most at once.")
    })
})
