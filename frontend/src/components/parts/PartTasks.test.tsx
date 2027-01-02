// @vitest-environment jsdom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BootstrapLatestContext, createBootstrapLatest } from "@/contexts/bootstrapContext"
import type { Part } from "@/lib/partsApi"
import { TASKS_CHANGED, type Task, type TaskStatus } from "@/lib/tasksApi"

const mocks = vi.hoisted(() => ({
    perms: {} as Record<string, Record<string, boolean>>, offline: false,
    fetchParts: vi.fn(), fetchPart: vi.fn(), fetchTasks: vi.fn(), fetchPeople: vi.fn(), fetchNotes: vi.fn(),
    fetchTaskParts: vi.fn(), linkTaskParts: vi.fn(), unlinkTaskPart: vi.fn(),
}))
vi.mock("@/contexts/authContext", () => ({
    useOnboardedUser: () => ({ id: "u1", display_name: "Test", permissions: mocks.perms }),
    useIsOffline: () => mocks.offline,
}))
vi.mock("@/contexts/pageHeaderContext", () => ({ usePageHeader: () => undefined }))
vi.mock("@/lib/partsApi", async original => ({
    ...await original<typeof import("@/lib/partsApi")>(),
    fetchParts: mocks.fetchParts, fetchPart: mocks.fetchPart,
    fetchTaskParts: mocks.fetchTaskParts, linkTaskParts: mocks.linkTaskParts, unlinkTaskPart: mocks.unlinkTaskPart,
    fetchPartNotes: async () => [],
}))
vi.mock("@/lib/tasksApi", async original => ({
    ...await original<typeof import("@/lib/tasksApi")>(),
    fetchTasks: mocks.fetchTasks, fetchPeople: mocks.fetchPeople, fetchNotes: mocks.fetchNotes,
}))

import TaskDetail from "@/components/tasks/TaskDetail"
import { useTaskBoard } from "@/lib/useTaskBoard"
import PartsPage from "@/pages/PartsPage"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const task = (over: Partial<Task> = {}): Task => ({
    id: "t1", title: "Build the gearbox", area: "", bucket: "cad", priority: "med", status: "doing",
    assignee_id: "u1", assignee_name: "Test", assignee_picture: null, due_date: null, event_key: null,
    created_by: "u2", created_by_name: "Maya", finished_by: null, finished_by_name: null, reviewed_by: null, reviewed_by_name: null,
    created_at: "2026-03-01T00:00:00Z", updated_at: "2026-03-01T00:00:00Z", contributors: [], note_count: 0,
    part_count: 0, parts_made_count: 0, uses_parts: true,
    ...over,
})
const part = (over: Partial<Part> = {}): Part => ({
    id: "p1", part_number: null, name: "Gearbox plate", season: 2027, subsystem: "General", material: null, process: null,
    notes: null, qty_needed: 1, qty_made: 1, stage: "made", source: "manual", designer_id: null, designer_name: null, designer_picture: null, maker_id: null, maker_name: null, maker_picture: null, contributors: [], note_count: 0, created_by: "u1", created_by_name: "Maya", task_count: 0, drawing: null,
    archived_at: null, created_at: "2026-03-01T00:00:00+00:00", updated_at: "2026-03-01T00:00:00+00:00",
    ...over,
})

const gearbox = task({ id: "t1", title: "Build the gearbox", part_count: 1, parts_made_count: 1 })
const finished = task({ id: "t2", title: "Old bumper", status: "done", assignee_id: null, created_by: "u1" })
const helping = task({ id: "t3", title: "Wire the arm", status: "todo", assignee_id: "u2", contributors: [{ id: "u1", display_name: "Test" }] })
const theirs = task({ id: "t4", title: "Paint the cart", assignee_id: "u2", part_count: 1, parts_made_count: 1 })

const MEMBER = { parts: { view: true }, tasks: { view: true, participate: true } }

let root: Root
let host: HTMLElement
let store: ReturnType<typeof createBootstrapLatest>
let server: Task[]
/** The task ids the part is on. */
let on: string[]
let archived: string | null

const current = () => part({ task_count: on.length, archived_at: archived })
const inStore = (id: string) => (store.get("tasks") as Task[]).find(t => t.id === id)!

const render = async (el: Parameters<Root["render"]>[0]) => {
    await act(async () => root.render(createElement(BootstrapLatestContext.Provider, { value: store }, createElement(MemoryRouter, { initialEntries: ["/parts?part=p1"] }, el))))
}
const page = () => render(createElement(PartsPage))
const buttons = () => [...document.querySelectorAll("button")]
const nameOf = (b: Element) => b.getAttribute("aria-label") ?? b.textContent?.trim() ?? ""
const find = (name: string) => buttons().filter(b => nameOf(b) === name)
const button = (name: string) => {
    const found = find(name).at(-1)
    if (!found) throw new Error(`No button "${name}" among: ${buttons().map(nameOf).join(" | ")}`)
    return found
}
const click = async (name: string) => { await act(async () => button(name).click()) }
const taskRows = () => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] li button")]
const rows = () => taskRows().map(b => b.textContent ?? "")
const row = (name: string) => taskRows().find(b => b.textContent?.startsWith(name))!
const tap = async (name: string) => { await act(async () => row(name).click()) }
const type = async (el: HTMLInputElement, value: string) => {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value)
        el.dispatchEvent(new Event("input", { bubbles: true }))
    })
}
const field = () => [...document.querySelectorAll("label")].find(l => l.textContent === "Link part")?.control as HTMLInputElement
const choose = async (name: string) => {
    await type(field(), name)
    await act(async () => [...document.querySelectorAll<HTMLElement>('[aria-label="Matching parts"] [role=option]')].find(o => o.textContent?.startsWith(name))!.click())
}
const settle = async () => { await act(async () => new Promise(r => setTimeout(r, 250))) }

beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true })
    window.matchMedia = ((query: string) => ({ matches: /reduce/.test(query), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
    globalThis.CSS ??= { escape: (s: string) => s } as typeof CSS
    vi.clearAllMocks()
    mocks.perms = MEMBER
    mocks.offline = false
    server = [gearbox, finished, helping, theirs]
    on = ["t1", "t4"]
    archived = null
    mocks.fetchPeople.mockResolvedValue([])
    mocks.fetchNotes.mockResolvedValue([])
    mocks.fetchTasks.mockImplementation(async () => server)
    mocks.fetchParts.mockImplementation(async () => archived ? [] : [current()])
    mocks.fetchPart.mockImplementation(async () => ({ ...current(), tasks: server.filter(t => on.includes(t.id)).map(({ id, title, status }) => ({ id, title, status })) }))
    mocks.linkTaskParts.mockImplementation(async (taskId: string) => {
        on = [...on, taskId]
        server = server.map(t => t.id === taskId ? { ...t, part_count: 1, parts_made_count: 1 } : t)
        return [current()]
    })
    mocks.unlinkTaskPart.mockImplementation(async (taskId: string) => {
        on = on.filter(id => id !== taskId)
        server = server.map(t => t.id === taskId ? { ...t, part_count: 0, parts_made_count: 0 } : t)
    })
    store = createBootstrapLatest()
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

describe("a part's tasks on the Parts page", () => {
    it("links on tap, offering every task, finished ones last", async () => {
        on = []
        await page()
        await click("Link task")
        expect(rows()).toEqual(["Build the gearboxCAD · In progress", "Wire the armCAD · To do", "Paint the cartCAD · In progress", "Old bumperCAD · Done"])
        await tap("Wire the arm")
        await tap("Old bumper")
        expect(mocks.linkTaskParts.mock.calls).toEqual([["t3", ["p1"]], ["t2", ["p1"]]])
        expect(row("Wire the arm").textContent).toContain("Linked")
        await tap("Wire the arm")
        expect(mocks.linkTaskParts).toHaveBeenCalledTimes(2)
        expect(find("Unlink Wire the arm")).toHaveLength(1)
        expect(find("Unlink Old bumper")).toHaveLength(1)
        expect(inStore("t2")).toMatchObject({ part_count: 1, parts_made_count: 1 })
        expect((store.get("parts") as Part[])[0].task_count).toBe(2)
        await click("Done")
        await settle()
        expect(document.querySelector("[role=dialog]")).toBeNull()
    })

    it("turns the Parts section on for the task it links to", async () => {
        server = server.map(t => t.id === "t3" ? { ...t, uses_parts: false } : t)
        // The server's list is slow to catch up, so this is what was written here.
        await page()
        mocks.fetchTasks.mockImplementation(() => new Promise(() => {}))
        await click("Link task")
        await tap("Wire the arm")
        expect(inStore("t3")).toMatchObject({ uses_parts: true, part_count: 1 })
    })

    it("removes from a task, counting at once, and moves focus on", async () => {
        on = ["t1", "t2"]
        await page()
        // The counts must be right even if asking again fails.
        mocks.fetchTasks.mockRejectedValue(new Error("network"))
        button("Unlink Build the gearbox").focus()
        await click("Unlink Build the gearbox")
        expect(mocks.unlinkTaskPart).toHaveBeenCalledWith("t1", "p1")
        expect(find("Unlink Build the gearbox")).toHaveLength(0)
        expect(inStore("t1")).toMatchObject({ part_count: 0, parts_made_count: 0 })
        expect((store.get("parts") as Part[])[0].task_count).toBe(1)
        expect(document.activeElement).toBe(button("Unlink Old bumper"))
        await click("Unlink Old bumper")
        expect(document.activeElement).toBe(button("Link task"))
    })

    it("adds to and removes from someone else's task", async () => {
        on = ["t1"]
        await page()
        await click("Link task")
        await tap("Paint the cart")
        await click("Done")
        await settle()
        expect(mocks.linkTaskParts).toHaveBeenCalledWith("t4", ["p1"])
        await click("Unlink Paint the cart")
        expect(mocks.unlinkTaskPart).toHaveBeenCalledWith("t4", "p1")
        expect(find("Unlink Paint the cart")).toHaveLength(0)
    })

    it("says so when there's no task to offer", async () => {
        server = []
        on = []
        await page()
        await click("Link task")
        expect(document.querySelector("[role=dialog]")!.textContent).toContain("No tasks yet")
    })

    it("lets an archived part be removed, not added", async () => {
        archived = "2026-03-02T00:00:00+00:00"
        server = server.map(t => t.id === "t1" ? { ...t, part_count: 0, parts_made_count: 0 } : t)
        await page()
        expect(find("Link task")).toHaveLength(0)
        await click("Unlink Build the gearbox")
        expect(find("Unlink Build the gearbox")).toHaveLength(0)
        expect(inStore("t1")).toMatchObject({ part_count: 0, parts_made_count: 0 })
    })

    it("has no controls offline, or for someone who only views", async () => {
        mocks.perms = { parts: { view: true }, tasks: { view: true } }
        await page()
        expect(document.body.textContent).toContain("Build the gearbox")
        expect(find("Link task")).toHaveLength(0)
        expect(find("Unlink Build the gearbox")).toHaveLength(0)
        expect(mocks.fetchTasks).not.toHaveBeenCalled()
        on = []
        act(() => root.unmount())
        root = createRoot(host)
        store = createBootstrapLatest()
        await page()
        expect(document.querySelector("aside")!.textContent).not.toContain("Tasks")
        act(() => root.unmount())
        root = createRoot(host)
        on = ["t1"]
        mocks.perms = MEMBER
        mocks.offline = true
        await page()
        expect(find("Link task")).toHaveLength(0)
        expect(find("Unlink Build the gearbox")).toHaveLength(0)
    })

    it("keeps what worked when a task fails, and lets it be tapped again", async () => {
        on = []
        await page()
        await click("Link task")
        const link = mocks.linkTaskParts.getMockImplementation()!
        mocks.linkTaskParts.mockImplementation(async (taskId: string, ids: string[]) => {
            if (taskId === "t2") throw Object.assign(new Error("Not allowed"), { status: 403 })
            return link(taskId, ids)
        })
        await tap("Wire the arm")
        await tap("Old bumper")
        expect(document.querySelector("[role=dialog] [role=alert]")?.textContent).toContain("Couldn't link Old bumper. Not allowed")
        expect(row("Wire the arm").textContent).toContain("Linked")
        expect(row("Old bumper").getAttribute("aria-disabled")).toBe("false")
        expect(find("Unlink Wire the arm")).toHaveLength(1)
    })

    it("still reports a failure after the picker was closed", async () => {
        on = []
        await page()
        await click("Link task")
        let fail!: (e: Error) => void
        mocks.linkTaskParts.mockImplementation(() => new Promise((_, reject) => { fail = reject }))
        await tap("Wire the arm")
        await click("Close")
        await settle()
        await act(async () => fail(new Error("network")))
        expect(document.querySelector("aside [role=alert]")?.textContent).toContain("Couldn't link Wire the arm.")
    })

    it("never puts an older list of tasks back over a change", async () => {
        await page()
        const before = server
        let land!: (list: Task[]) => void
        mocks.fetchTasks.mockImplementationOnce(() => new Promise<Task[]>(r => { land = r }))
        await click("Link task")
        await tap("Wire the arm")
        await act(async () => land(before))
        expect(inStore("t3").part_count).toBe(1)
    })

    it("drops the row from someone who only views once the last link goes away", async () => {
        mocks.perms = { parts: { view: true }, tasks: { view: true } }
        on = ["t1"]
        await page()
        expect(document.querySelector("aside")!.textContent).toContain("Build the gearbox")
        on = []
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")) })
        expect((store.get("parts") as Part[])[0].task_count).toBe(0)
        expect(document.querySelector("aside")!.textContent).not.toContain("Build the gearbox")
    })

    it.each(["fails", "works"])("leaves a reopened picker open when the first link %s", async outcome => {
        on = []
        await page()
        await click("Link task")
        const link = mocks.linkTaskParts.getMockImplementation()!
        let land!: () => void
        mocks.linkTaskParts.mockImplementation((taskId: string, ids: string[]) => new Promise((resolve, reject) => {
            land = () => outcome === "works" ? resolve(link(taskId, ids)) : reject(new Error("network"))
        }))
        await tap("Wire the arm")
        await click("Close")
        await settle()
        await click("Link task")
        await act(async () => land())
        await settle()
        expect(document.querySelector("[role=dialog]")).not.toBeNull()
        expect(document.querySelector("aside [role=alert]")?.textContent?.includes("Couldn't link Wire the arm.") ?? false).toBe(outcome === "fails")
    })

    it("only says a row is waiting, so it keeps focus, and ignores a second tap", async () => {
        on = []
        await page()
        await click("Link task")
        mocks.linkTaskParts.mockImplementation(() => new Promise(() => {}))
        await tap("Wire the arm")
        expect(row("Wire the arm").disabled).toBe(false)
        expect(row("Wire the arm").getAttribute("aria-disabled")).toBe("true")
        await tap("Wire the arm")
        expect(mocks.linkTaskParts).toHaveBeenCalledTimes(1)
    })

    it("leaves a task's counts alone when an archived part is removed", async () => {
        archived = "2026-03-02T00:00:00+00:00"
        on = ["t1"]
        await page()
        // Its one counted part is another one.
        mocks.fetchTasks.mockRejectedValue(new Error("network"))
        await click("Unlink Build the gearbox")
        expect(inStore("t1")).toMatchObject({ part_count: 1, parts_made_count: 1 })
        expect(document.activeElement).toBe(document.querySelector("aside button"))
    })

    it("never puts an older answer over a newer one", async () => {
        let land!: (list: Task[]) => void
        mocks.fetchTasks.mockImplementationOnce(() => new Promise<Task[]>(r => { land = r }))
        await page()
        const before = server
        server = server.map(t => t.id === "t1" ? { ...t, title: "Renamed since" } : t)
        await click("Link task")
        await act(async () => land(before))
        expect(inStore("t1").title).toBe("Renamed since")
    })

    it("keeps the row and says why when removing fails", async () => {
        on = ["t1"]
        await page()
        mocks.unlinkTaskPart.mockRejectedValue(new Error("network"))
        await click("Unlink Build the gearbox")
        expect(find("Unlink Build the gearbox")).toHaveLength(1)
        expect(document.querySelector("aside [role=alert]")?.textContent).toContain("Couldn't unlink Build the gearbox.")
    })

    it("records a removal that lands after the details have gone, and says tasks changed", async () => {
        on = ["t1"]
        await page()
        let land!: () => void
        mocks.unlinkTaskPart.mockImplementation(() => new Promise<void>(r => { land = r }))
        await click("Unlink Build the gearbox")
        const heard = vi.fn()
        window.addEventListener(TASKS_CHANGED, heard)
        act(() => root.unmount())
        root = createRoot(host)
        await act(async () => land())
        window.removeEventListener(TASKS_CHANGED, heard)
        expect(inStore("t1")).toMatchObject({ part_count: 0, parts_made_count: 0 })
        expect(heard).toHaveBeenCalled()
    })
})

describe("a task's parts, whatever its status", () => {
    let seen: Task | undefined
    let failure: string | null
    function Harness({ id, closed = false }: { id: string; closed?: boolean }) {
        const board = useTaskBoard()
        const found = board.tasks.find(t => t.id === id)
        seen = found
        failure = board.actionError
        return found && !closed ? createElement(TaskDetail, {
            task: found, board, user: { id: "u1", display_name: "Test", permissions: mocks.perms } as never,
            people: [], noteDraft: "", onNoteDraftChange: vi.fn(), onEdit: vi.fn(),
        }) : null
    }
    const people: [string, Partial<Task>, Record<string, boolean>][] = [
        ["unconnected member", { assignee_id: "u2" }, {}],
        ["creator", { created_by: "u1", assignee_id: "u2" }, {}],
        ["assignee", { assignee_id: "u1" }, {}],
        ["contributor", { assignee_id: "u2", contributors: [{ id: "u1", display_name: "Test" }] }, {}],
        ["lead", { assignee_id: "u2" }, { assign: true }],
    ]
    const statuses: TaskStatus[] = ["todo", "doing", "review", "done"]
    const stages = ["design", "ready", "making", "made", "installed"] as const

    it.each(people.flatMap(([who, over, extra]) => statuses.map(status => [status, who, over, extra] as const)))(
        "can be added and unlinked on a %s task by its %s", async (status, _who, over, extra) => {
            mocks.perms = { parts: { view: true }, tasks: { view: true, participate: true, ...extra } }
            server = [task({ ...over, status, part_count: stages.length, parts_made_count: 2 })]
            mocks.fetchTaskParts.mockResolvedValue(stages.map(stage => part({ id: stage, name: stage, stage })))
            await render(createElement(Harness, { id: "t1" }))
            expect(find("Link part")).toHaveLength(1)
            for (const stage of stages) expect(find(`Unlink ${stage}`)).toHaveLength(1)
        })

    const loose = part({ id: "p2", name: "Pivot shaft", task_count: 1 })
    const oneTask = (count: number) => {
        server = [task({ part_count: count, parts_made_count: count })]
        mocks.fetchTaskParts.mockResolvedValue([part({ task_count: 1 }), loose].slice(0, count))
        return render(createElement(Harness, { id: "t1" }))
    }

    it("recounts the task when an unlink lands after its details have closed", async () => {
        await oneTask(1)
        let land!: () => void
        mocks.unlinkTaskPart.mockImplementation(() => new Promise<void>(r => { land = r }))
        await click("Unlink Gearbox plate")
        await render(createElement(Harness, { id: "t1", closed: true }))
        mocks.fetchTasks.mockRejectedValue(new Error("network"))
        await act(async () => land())
        expect(seen).toMatchObject({ part_count: 0, parts_made_count: 0 })
    })

    it("recounts the task when a link lands after its details have closed", async () => {
        await oneTask(0)
        let land!: (parts: Part[]) => void
        mocks.linkTaskParts.mockImplementation(() => new Promise<Part[]>(r => { land = r }))
        await click("Link part")
        await choose("Gearbox plate")
        await render(createElement(Harness, { id: "t1", closed: true }))
        mocks.fetchTasks.mockRejectedValue(new Error("network"))
        await act(async () => land([part({ task_count: 1 })]))
        expect(seen).toMatchObject({ part_count: 1, parts_made_count: 1 })
    })

    it("lowers the part's task count at once", async () => {
        on = ["t1"]
        await oneTask(1)
        mocks.fetchParts.mockRejectedValue(new Error("network"))
        await click("Unlink Gearbox plate")
        expect((store.get("parts") as Part[])[0].task_count).toBe(0)
    })

    it("moves focus to the next unlink button, then to Link part", async () => {
        await oneTask(2)
        let held = [part({ task_count: 1 }), loose]
        mocks.fetchTaskParts.mockImplementation(async () => held)
        mocks.unlinkTaskPart.mockImplementation(async (_: string, id: string) => { held = held.filter(p => p.id !== id) })
        mocks.fetchTasks.mockImplementation(async () => [task({ part_count: held.length, parts_made_count: held.length })])
        button("Unlink Gearbox plate").focus()
        await click("Unlink Gearbox plate")
        expect(document.activeElement).toBe(button("Unlink Pivot shaft"))
        await click("Unlink Pivot shaft")
        expect(document.activeElement).toBe(button("Link part"))
    })

    it("queues a second part behind the first, so neither is lost", async () => {
        mocks.fetchParts.mockResolvedValue([part(), loose])
        await oneTask(0)
        const land: ((parts: Part[]) => void)[] = []
        mocks.linkTaskParts.mockImplementation(() => new Promise<Part[]>(r => { land.push(r) }))
        mocks.fetchTaskParts.mockImplementation(() => new Promise(() => {}))
        mocks.fetchTasks.mockImplementation(() => new Promise(() => {}))
        await click("Link part")
        await choose("Gearbox plate")
        await choose("Pivot shaft")
        expect(mocks.linkTaskParts).toHaveBeenCalledTimes(1)
        await act(async () => land[0]([part({ task_count: 1 })]))
        await act(async () => land[1]([part({ task_count: 1 }), loose]))
        expect(find("Unlink Gearbox plate")).toHaveLength(1)
        expect(find("Unlink Pivot shaft")).toHaveLength(1)
        expect(failure).toBeNull()
    })

    it("shows a task board already open a change made after its screen had gone", async () => {
        await oneTask(1)
        server = [task()]
        await act(async () => { window.dispatchEvent(new Event(TASKS_CHANGED)) })
        expect(seen).toMatchObject({ part_count: 0 })
    })
})
