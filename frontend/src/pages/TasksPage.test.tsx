// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Task } from "@/lib/tasksApi"
import type { TaskBoard } from "@/lib/useTaskBoard"

const mocks = vi.hoisted(() => ({
    board: {} as unknown,
    createTask: vi.fn(), updateTask: vi.fn(), fetchNotes: vi.fn(), addNote: vi.fn(),
    confirmDialog: vi.fn(),
}))
vi.mock("@/lib/useTaskBoard", () => ({ useTaskBoard: () => mocks.board }))
vi.mock("@/contexts/authContext", () => ({ useOnboardedUser: () => ({ id: "u1", display_name: "Test" }) }))
vi.mock("@/contexts/pageHeaderContext", () => ({ usePageHeader: () => undefined }))
vi.mock("@/lib/confirmDialog", () => ({ confirmDialog: mocks.confirmDialog }))
vi.mock("@/lib/tasksApi", async original => ({
    ...await original<typeof import("@/lib/tasksApi")>(),
    createTask: mocks.createTask, updateTask: mocks.updateTask, fetchNotes: mocks.fetchNotes, addNote: mocks.addNote,
}))

import TaskFormSheet from "@/components/tasks/TaskFormSheet"
import TasksPage from "./TasksPage"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const task = (over: Partial<Task> = {}): Task => ({
    id: "t1", title: "Order bearings", area: "", bucket: "general", priority: "med", status: "todo",
    assignee_id: "u1", assignee_name: "Test", assignee_picture: null, due_date: "2026-03-10", event_key: null,
    created_by: "u1", created_by_name: "Test", finished_by: null, finished_by_name: null, reviewed_by: null, reviewed_by_name: null,
    created_at: "2026-03-01T00:00:00Z", updated_at: "2026-03-01T00:00:00Z", contributors: [], note_count: 0, part_count: 0, parts_made_count: 0, uses_parts: false,
    ...over,
} as Task)

const makeBoard = (over: Partial<TaskBoard> = {}): TaskBoard => ({
    tasks: [], people: [], loading: false, loadError: null, retryLoad: vi.fn(async () => undefined), actionError: null, setActionError: vi.fn(),
    canAssign: false, readOnly: false, mySubteam: null, canEditTask: () => true, canChangeStatus: () => true, offline: false,
    todayMs: 0, unread: () => 0, runAction: vi.fn(async () => undefined), handleClaim: vi.fn(async () => undefined), handleDelete: vi.fn(async () => undefined),
    applyTask: vi.fn(), bumpNoteCount: vi.fn(), applyPartCounts: vi.fn(), markNotesRead: vi.fn(), cancelMarkNotesRead: vi.fn(), refreshTasksSilently: vi.fn(async () => undefined),
    ...over,
})

let root: Root
let host: HTMLElement
const render = async (el: ReactElement) => { await act(async () => root.render(el)) }
const renderPage = async (board: TaskBoard) => {
    mocks.board = board
    await render(createElement(MemoryRouter, null, createElement(TasksPage)))
}
const buttons = () => [...document.querySelectorAll("button")]
const nameOf = (b: Element) => b.getAttribute("aria-label") ?? b.textContent?.trim() ?? ""
const button = (name: string) => {
    const found = buttons().find(b => nameOf(b) === name)
    if (!found) throw new Error(`No button "${name}" among: ${buttons().map(nameOf).join(" | ")}`)
    return found
}
const click = async (name: string) => { await act(async () => button(name).click()) }
const type = async (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value)
        el.dispatchEvent(new Event("input", { bubbles: true }))
    })
}
const dialog = () => document.querySelector("[role=dialog]")!
/** The control a visible <label> names. */
const labelled = (text: string) => [...document.querySelectorAll("label")].find(l => l.textContent === text)?.control as HTMLInputElement

beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { value: 375, configurable: true })
    window.matchMedia ??= ((query: string) => ({ matches: /max-width/.test(query), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
    vi.clearAllMocks()
    mocks.fetchNotes.mockResolvedValue([])
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(() => { act(() => root.unmount()); host.remove() })

describe("task form", () => {
    const form = (props: Partial<Parameters<typeof TaskFormSheet>[0]> = {}) => render(createElement(TaskFormSheet, {
        mode: "create", board: makeBoard(), people: [], defaultBucket: "general", onClose: vi.fn(), ...props,
    }))

    it("says what's missing when saved without a title, and clears it once there is one", async () => {
        await form()
        expect(button("Create task").disabled).toBe(false)
        await click("Create task")
        const title = labelled("Task")
        expect(title.getAttribute("aria-invalid")).toBe("true")
        expect(document.getElementById(title.getAttribute("aria-describedby")!)?.textContent).toBe("Say what needs doing.")
        expect(document.activeElement).toBe(title)
        expect(mocks.createTask).not.toHaveBeenCalled()
        await type(title, "Order bearings")
        expect(title.getAttribute("aria-invalid")).toBe("false")
    })

    it("shows a failed save in the sheet and keeps what was typed", async () => {
        const onClose = vi.fn(), board = makeBoard()
        mocks.createTask.mockRejectedValue(new Error("network"))
        await form({ onClose, board })
        await type(labelled("Task"), "Order bearings")
        await click("Create task")
        expect(dialog().querySelector("[role=alert]")?.textContent).toContain("Couldn't create the task.")
        expect(labelled("Task").value).toBe("Order bearings")
        expect(onClose).not.toHaveBeenCalled()
        expect(board.setActionError).not.toHaveBeenCalled()
    })

    it("enables saving an edit only once something changed", async () => {
        await form({ mode: "edit", task: task() })
        expect(button("Save changes").disabled).toBe(true)
        await type(labelled("Task"), "Order more bearings")
        expect(button("Save changes").disabled).toBe(false)
    })

    it("closes on Cancel, asking first when there are edits", async () => {
        const onClose = vi.fn()
        await form({ onClose })
        await type(labelled("Task"), "Half a thought")
        mocks.confirmDialog.mockResolvedValueOnce(false)
        await click("Cancel")
        expect(onClose).not.toHaveBeenCalled()
        mocks.confirmDialog.mockResolvedValueOnce(true)
        await click("Cancel")
        expect(onClose).toHaveBeenCalledTimes(1)
    })

    it("picks the due date in the Sprocket calendar and can clear it", async () => {
        mocks.updateTask.mockResolvedValue(task())
        await form({ mode: "edit", task: task() })
        expect(document.querySelector("input[type=date]")).toBeNull()
        await click("Due date: Tuesday, Mar 10, 2026")
        await click("Clear date")
        await click("Save changes")
        expect(mocks.updateTask).toHaveBeenCalledWith("t1", expect.objectContaining({ due_date: null }))
    })

    it("labels Area", async () => {
        await form()
        expect(labelled("Area (optional)")).toBeInstanceOf(HTMLInputElement)
    })
})

describe("tasks page", () => {
    it("shows an action's error inside the open details, and on the page otherwise", async () => {
        const failed = makeBoard({ tasks: [task()], actionError: "Couldn't update the task." })
        await renderPage(failed)
        expect(host.querySelector("[role=alert]")?.textContent).toContain("Couldn't update the task.")
        await click("Open Order bearings")
        expect(dialog().querySelector("[role=alert]")?.textContent).toContain("Couldn't update the task.")
        expect(host.querySelector("[role=alert]")).toBeNull()
    })

    it("retries a failed load, and doesn't claim there are no tasks", async () => {
        const board = makeBoard({ loadError: "Couldn't load tasks" })
        await renderPage(board)
        expect(host.textContent).not.toContain("No tasks yet")
        await click("Try again")
        expect(board.retryLoad).toHaveBeenCalledTimes(1)
    })

    it("clears the filters from an empty result", async () => {
        await renderPage(makeBoard({ tasks: [task()] }))
        await type(document.querySelector<HTMLInputElement>("input[type=search]")!, "zzz")
        expect(host.textContent).toContain("No tasks match")
        await click("Clear filters")
        expect(button("Open Order bearings")).toBeTruthy()
    })

    it("offers every task when a view is empty", async () => {
        await renderPage(makeBoard({ tasks: [task()] }))
        await act(async () => [...document.querySelectorAll<HTMLElement>("[role=radio]")].find(b => b.textContent?.startsWith("Unclaimed"))!.click())
        expect(host.textContent).toContain("Nothing unclaimed")
        await click("Show all tasks")
        expect(button("Open Order bearings")).toBeTruthy()
    })

    it("names the filter button and how many filters are on", async () => {
        await renderPage(makeBoard({ tasks: [task()] }))
        await click("Filter")
        await act(async () => document.querySelector<HTMLInputElement>("input[type=checkbox]")!.click())
        expect(button("Filter, 1 active")).toBeTruthy()
    })

    const wideScreen = () => Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true })
    const noteBox = () => document.querySelector<HTMLTextAreaElement>("textarea[aria-label='Add a note']")!

    it("keeps an unposted note with its own task when another is opened beside it", async () => {
        wideScreen()
        mocks.addNote.mockResolvedValue({ id: "n1", body: "For B", author_id: "u1", author_name: "Test", author_picture: null, created_at: "2026-03-01T00:00:00Z" })
        await renderPage(makeBoard({ tasks: [task(), task({ id: "t2", title: "Cut plates" })] }))
        await click("Open Order bearings")
        await type(noteBox(), "For A")
        await click("Open Cut plates")
        expect(noteBox().value).toBe("")
        await type(noteBox(), "For B")
        await click("Post note")
        expect(mocks.addNote.mock.calls).toEqual([["t2", "For B"]])
        await click("Open Order bearings")
        expect(noteBox().value).toBe("For A")
    })

    it("keeps the details open when claiming empties the view, and brings back New task once closed", async () => {
        wideScreen()
        const unclaimed = task({ assignee_id: null, assignee_name: null })
        await renderPage(makeBoard({ tasks: [unclaimed] }))
        await act(async () => [...document.querySelectorAll<HTMLElement>("[role=radio]")].find(b => b.textContent?.startsWith("Unclaimed"))!.click())
        await click("Open Order bearings")
        await renderPage(makeBoard({ tasks: [task()] }))
        expect(host.textContent).toContain("Nothing unclaimed")
        expect(document.querySelector("aside[aria-label='Task details']")).not.toBeNull()
        await click("Close task details")
        expect(button("New task")).toBeTruthy()
    })

    let go: NavigateFunction
    let search = ""
    const Spy = () => { go = useNavigate(); search = useLocation().search; return null }
    const openAt = async (path: string, board: TaskBoard) => {
        Element.prototype.scrollIntoView ??= () => undefined
        mocks.board = board
        await render(createElement(MemoryRouter, { initialEntries: [path] }, createElement(Spy), createElement(TasksPage)))
    }
    const theirs = task({ id: "t9", title: "Wire the PDH", assignee_id: "u2" })

    it("opens the task a notification links to, each time it is tapped", async () => {
        await openAt("/tasks", makeBoard({ tasks: [task(), theirs] }))
        // The first from a link inside the app, as the dashboard's.
        await act(async () => go("/tasks", { state: { taskId: "t9" } }))
        for (let i = 0; i < 2; i++) {
            expect(dialog().textContent).toContain("Wire the PDH")
            expect(search).toBe("")
            await click("Close")
            // Its closing animation.
            await act(async () => { await new Promise(r => setTimeout(r, 250)) })
            expect(dialog()).toBeNull()
            await act(async () => go("/tasks?task=t9"))
        }
        expect(dialog().textContent).toContain("Wire the PDH")
    })

    it("leaves a linked task closed when the list refreshes", async () => {
        const board = makeBoard({ tasks: [task(), theirs] })
        await openAt("/tasks", board)
        await act(async () => go("/tasks", { state: { taskId: "t9" } }))
        await click("Close")
        await act(async () => { await new Promise(r => setTimeout(r, 250)) })
        await openAt("/tasks", { ...board, tasks: [task(), theirs] })
        expect(dialog()).toBeNull()
    })

    it("asks once for a linked task the list doesn't have yet, then opens it", async () => {
        const board = makeBoard({ tasks: [task()], refreshTasksSilently: vi.fn(() => new Promise<void>(() => undefined)) })
        await openAt("/tasks?task=t9", board)
        await openAt("/tasks?task=t9", { ...board, tasks: [task()] })
        expect(dialog()).toBeNull()
        await openAt("/tasks?task=t9", { ...board, tasks: [task(), theirs] })
        expect(dialog().textContent).toContain("Wire the PDH")
        expect(board.refreshTasksSilently).toHaveBeenCalledTimes(1)
    })

    it("says so when a linked task is gone", async () => {
        const board = makeBoard({ tasks: [task()] })
        await openAt("/tasks?task=t9", board)
        expect(board.setActionError).toHaveBeenLastCalledWith("Couldn't find that task. It may have been deleted.")
        expect(search).toBe("")
    })

    it("lets a failed notes load be retried", async () => {
        mocks.fetchNotes.mockRejectedValueOnce(new Error("network"))
        await renderPage(makeBoard({ tasks: [task()] }))
        await click("Open Order bearings")
        expect(dialog().textContent).toContain("Couldn't load the notes.")
        await click("Try again")
        expect(dialog().textContent).toContain("No notes yet.")
    })
})
