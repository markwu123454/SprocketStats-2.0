// @vitest-environment jsdom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Task } from "./tasksApi"
import { useTaskBoard, type TaskBoard } from "./useTaskBoard"

const mocks = vi.hoisted(() => ({ fetchTasks: vi.fn() }))
vi.mock("@/contexts/authContext", () => ({
    useOnboardedUser: () => ({ id: "u1", permissions: {} }),
    useIsOffline: () => false,
}))
vi.mock("@/lib/tasksApi", async original => ({
    ...await original<typeof import("./tasksApi")>(),
    fetchTasks: mocks.fetchTasks, fetchPeople: async () => [],
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const task = (id: string, made: number) => ({ id, note_count: 0, part_count: 1, parts_made_count: made }) as Task

let root: Root
let board: TaskBoard
function Probe() {
    board = useTaskBoard()
    return null
}
const counts = () => board.tasks.map(t => t.parts_made_count)

beforeEach(async () => {
    vi.clearAllMocks()
    mocks.fetchTasks.mockResolvedValue([task("a", 0), task("b", 0)])
    root = createRoot(document.createElement("div"))
    await act(async () => root.render(createElement(Probe)))
})
afterEach(() => { act(() => root.unmount()) })

it("keeps a refresh asked for in the same moment as a part recount", async () => {
    mocks.fetchTasks.mockResolvedValue([task("a", 1), task("b", 1)])
    vi.spyOn(Date, "now").mockReturnValue(1000)
    await act(async () => {
        board.applyPartCounts("a", [{ stage: "made" }])
        await board.refreshTasksSilently()
    })
    expect(counts()).toEqual([1, 1])
    vi.restoreAllMocks()
})

it("asks again when a change lands during a refresh, and runs one asked for meanwhile", async () => {
    let land!: (tasks: Task[]) => void
    mocks.fetchTasks.mockImplementationOnce(() => new Promise<Task[]>(r => { land = r }))
    mocks.fetchTasks.mockResolvedValue([task("a", 1), task("b", 1)])
    await act(async () => { void board.refreshTasksSilently() })
    await act(async () => {
        board.applyPartCounts("a", [{ stage: "made" }])
        void board.refreshTasksSilently()
    })
    await act(async () => land([task("a", 0), task("b", 0)]))
    expect(counts()).toEqual([1, 1])
})
