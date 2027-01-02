// @vitest-environment jsdom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BootstrapLatestContext, createBootstrapLatest } from "@/contexts/bootstrapContext"
import type { Part, PartFile, PartWithTasks } from "@/lib/partsApi"

const mocks = vi.hoisted(() => ({
    perms: {} as Record<string, Record<string, boolean>>, offline: false,
    fetchParts: vi.fn(), fetchPart: vi.fn(), createPart: vi.fn(), fetchPartsConfig: vi.fn(), createUpload: vi.fn(), putUpload: vi.fn(),
    confirmUpload: vi.fn(), makeMainFile: vi.fn(), deletePartFile: vi.fn(), confirmDialog: vi.fn(),
}))
vi.mock("@/contexts/authContext", () => ({
    useOnboardedUser: () => ({ id: "u1", permissions: mocks.perms }),
    useIsOffline: () => mocks.offline,
}))
vi.mock("@/contexts/pageHeaderContext", () => ({ usePageHeader: () => undefined }))
vi.mock("@/lib/confirmDialog", () => ({ confirmDialog: mocks.confirmDialog }))
vi.mock("@/lib/partsApi", async original => ({
    ...await original<typeof import("@/lib/partsApi")>(),
    fetchParts: mocks.fetchParts, fetchPart: mocks.fetchPart, createPart: mocks.createPart, fetchPartsConfig: mocks.fetchPartsConfig,
    createUpload: mocks.createUpload, putUpload: mocks.putUpload, confirmUpload: mocks.confirmUpload, makeMainFile: mocks.makeMainFile,
    deletePartFile: mocks.deletePartFile,
}))

import { resetUploads } from "@/lib/usePartUploads"
import PartsPage from "@/pages/PartsPage"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const file = (id: string, over: Partial<PartFile> = {}): PartFile => ({
    id, kind: "pdf", filename: `${id}.pdf`, size_bytes: 2048, main: false, uploaded_by_name: "Maya", created_at: "2026-10-03T12:00:00Z", ...over,
})
const drawingOf = (f: PartFile) => ({ id: f.id, filename: f.filename, created_at: f.created_at })
let files: PartFile[]
let version: number
let over: Partial<Part>
const part = (): Part => {
    const main = files.find(f => f.kind === "pdf" && f.main)
    return {
        id: "p1", part_number: "3473-27-101", name: "Gearbox plate", season: 2027, subsystem: "General", material: null, process: null,
        notes: null, qty_needed: 1, qty_made: 0, stage: "design", source: "manual", designer_id: null, designer_name: null, designer_picture: null, maker_id: null, maker_name: null, maker_picture: null, contributors: [], note_count: 0, created_by: "u1", created_by_name: "Maya", task_count: 0,
        drawing: main ? drawingOf(main) : null, archived_at: null, created_at: "2026-10-03T12:00:00Z",
        updated_at: `2026-10-03T12:00:${String(version).padStart(2, "0")}Z`, ...over,
    }
}
const detail = (): PartWithTasks => ({ ...part(), tasks: [], files, handoffs: [] })

let root: Root
let host: HTMLElement
const render = async (url = "/parts?part=p1") => {
    await act(async () => root.render(createElement(BootstrapLatestContext.Provider, { value: createBootstrapLatest() },
        createElement(MemoryRouter, { initialEntries: [url] }, createElement(PartsPage)))))
}
const nameOf = (b: Element) => b.getAttribute("aria-label") ?? b.textContent?.trim() ?? ""
const find = (name: string) => [...document.querySelectorAll("button")].find(b => nameOf(b) === name)
const click = async (name: string) => {
    const b = find(name)
    if (!b) throw new Error(`No button "${name}" among: ${[...document.querySelectorAll("button")].map(nameOf).join(" | ")}`)
    await act(async () => b.click())
}
const links = () => [...document.querySelectorAll("a")]
const openLinks = () => links().filter(a => /Open drawing|^Drawing$/.test(a.textContent ?? ""))
const panel = () => document.querySelector<HTMLElement>("aside[aria-label='Part details']")!
const made = (name: string, text = "%PDF-1.4") => new File([text], name, { lastModified: 1 })
/** Chooses files in the picker beside the button with this name. */
const choose = async (button: string, chosen: File[]) => {
    const input = find(button)!.previousElementSibling as HTMLInputElement
    Object.defineProperty(input, "files", { value: chosen, configurable: true })
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })) })
}
const drop = async (target: EventTarget, chosen: File[]) => {
    const event = Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { types: ["Files"], files: chosen } })
    await act(async () => { target.dispatchEvent(event) })
    return event
}

const CAD = { parts: { view: true, edit: true } }

beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true })
    window.matchMedia = ((query: string) => ({ matches: /max-width/.test(query) && window.innerWidth < 768, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia
    globalThis.CSS ??= { escape: (s: string) => s } as typeof CSS
    vi.clearAllMocks()
    mocks.perms = CAD
    mocks.offline = false
    version = 0
    over = {}
    files = []
    mocks.fetchParts.mockImplementation(async () => [part()])
    mocks.fetchPart.mockImplementation(async () => detail())
    mocks.fetchPartsConfig.mockResolvedValue({ uploads_enabled: true, max_file_bytes: 50 * 1024 * 1024 })
    let n = 0
    const sent = new Map<string, string>()
    mocks.createUpload.mockImplementation(async (_part: string, f: { filename: string }) => {
        sent.set(`new${++n}`, f.filename)
        return { file_id: `new${n}`, upload_url: "u", headers: {}, expires_in: 900 }
    })
    mocks.putUpload.mockResolvedValue(200)
    mocks.confirmUpload.mockImplementation(async (id: string) => {
        version++
        files = [file(id, { filename: sent.get(id)!, main: true }), ...files.map(f => ({ ...f, main: false }))]
        return detail()
    })
    mocks.confirmDialog.mockResolvedValue(true)
    host = document.body.appendChild(document.createElement("div"))
    root = createRoot(host)
})
afterEach(() => { act(() => { resetUploads(); root.unmount() }); host.remove() })

describe("opening a drawing", () => {
    it("is one link from the row and the details, never inside the row's button", async () => {
        files = [file("d1", { main: true })]
        await render()
        const [row, full] = openLinks()
        expect(row.getAttribute("aria-label")).toBe("Open drawing for Gearbox plate")
        expect(row.closest("button")).toBeNull()
        expect(full.textContent).toBe("Open drawing")
        for (const a of [row, full]) {
            expect(a.getAttribute("href")).toMatch(/\/parts\/files\/d1\/download$/)
            expect([a.target, a.rel]).toEqual(["_blank", "noopener"])
        }
        expect(panel().textContent).toContain("Added Oct 3, 2026")
    })

    it("is there for someone who only views, with no way to change anything", async () => {
        mocks.perms = { parts: { view: true } }
        files = [file("d1", { main: true }), file("cad", { kind: "step", filename: "plate.step", main: true }), file("d0")]
        await render()
        expect(openLinks()).toHaveLength(2)
        // Downloads leave this tab alone too.
        expect(links().find(a => a.textContent?.includes("plate.step"))!.target).toBe("_blank")
        await click("Older drawings (1)")
        expect(panel().textContent).toContain("Maya")
        for (const name of ["Replace drawing", "Remove d1.pdf", "Remove plate.step", "Upload drawings"]) expect(find(name)).toBeUndefined()
        expect(panel().textContent).not.toContain("Make main")
    })

    it.each([
        ["offline", () => { mocks.offline = true }],
        ["storage is off", () => mocks.fetchPartsConfig.mockResolvedValue({ uploads_enabled: false, max_file_bytes: 1 })],
    ])("isn't offered when %s", async (_why, set) => {
        files = [file("d1", { main: true })]
        set()
        await render()
        expect(openLinks()).toHaveLength(0)
        expect(find("Replace drawing")).toBeUndefined()
        expect(find("Upload drawings")).toBeUndefined()
    })

    it("shows no button and no placeholder without a drawing", async () => {
        mocks.perms = { parts: { view: true } }
        await render()
        expect(openLinks()).toHaveLength(0)
        expect(panel().textContent).not.toMatch(/drawing/i)
    })

    it("offers no changes on an archived part", async () => {
        over = { archived_at: "2026-11-01T00:00:00Z" }
        files = [file("d1", { main: true })]
        await render()
        expect(openLinks().length).toBeGreaterThan(0)
        expect(find("Replace drawing")).toBeUndefined()
        expect(find("Remove d1.pdf")).toBeUndefined()
    })
})

describe("adding and replacing", () => {
    it("sends the chosen file at once, then offers to replace it, keeping the old one under Older drawings", async () => {
        await render()
        await choose("Add drawing", [made("one.pdf")])
        expect(mocks.createUpload).toHaveBeenCalledWith("p1", { filename: "one.pdf", size_bytes: 8 })
        expect(openLinks()).toHaveLength(2)
        await choose("Replace drawing", [made("two.pdf")])
        expect(openLinks()[1].getAttribute("href")).toContain("new2")
        await click("Older drawings (1)")
        expect(panel().textContent).toContain("one.pdf")
        expect(mocks.confirmDialog).not.toHaveBeenCalled()
    })

    it("says why a file failed and retries it", async () => {
        mocks.putUpload.mockResolvedValueOnce(500)
        await render()
        await choose("Add drawing", [made("one.pdf")])
        expect(panel().textContent).toContain("Upload failed. Check your connection and try again.")
        await click("Retry one.pdf")
        expect(openLinks()).toHaveLength(2)
        expect(panel().textContent).not.toContain("Upload failed")
    })

    it("takes a drop on the details for that part, and one on the list by file name", async () => {
        await render()
        await drop(panel(), [made("anything.pdf")])
        expect(mocks.createUpload).toHaveBeenCalledWith("p1", expect.objectContaining({ filename: "anything.pdf" }))
        expect(document.querySelector("section[aria-label=Uploads]")).toBeNull()
        const event = await drop(document.querySelector("li[data-part-id]")!, [made("mystery.pdf")])
        expect(event.defaultPrevented).toBe(true)
        expect(mocks.createUpload).toHaveBeenCalledTimes(1)
        expect(document.querySelector("section[aria-label=Uploads]")!.textContent).toContain("mystery.pdf")
    })

    it("makes an older file the main one", async () => {
        files = [file("d2", { main: true }), file("d1")]
        mocks.makeMainFile.mockImplementation(async () => {
            version++
            files = [file("d1", { main: true }), file("d2")]
            return detail()
        })
        await render()
        await click("Older drawings (1)")
        await click("Make d1.pdf from Oct 3, 2026 main")
        expect(openLinks().map(a => a.getAttribute("href")!.split("/").at(-2))).toEqual(["d1", "d1"])
    })

    it("asks before removing, and the one before takes its place", async () => {
        files = [file("d2", { main: true }), file("d1")]
        mocks.deletePartFile.mockImplementation(async () => { version++; files = [file("d1", { main: true })] })
        await render()
        mocks.confirmDialog.mockResolvedValueOnce(false)
        await click("Remove d2.pdf")
        expect(mocks.deletePartFile).not.toHaveBeenCalled()
        await click("Remove d2.pdf")
        expect(mocks.confirmDialog.mock.calls[1][0].body).toBe("d2.pdf will be deleted. d1.pdf takes its place.")
        expect(mocks.deletePartFile).toHaveBeenCalledWith("d2")
        expect(openLinks()[1].getAttribute("href")).toContain("d1")
    })

    it("shows the server's reason when a removal is refused", async () => {
        files = [file("d1", { main: true })]
        mocks.deletePartFile.mockRejectedValue(Object.assign(new Error("That part is archived"), { status: 409 }))
        await render()
        await click("Remove d1.pdf")
        expect(panel().textContent).toContain("That part is archived")
    })
})

describe("many drawings at once", () => {
    const tray = () => document.querySelector("section[aria-label=Uploads]")

    it("sends what matches a part at once and asks only about the rest", async () => {
        await render("/parts")
        await choose("Upload drawings", [made("3473-27-101_B.pdf"), made("Intake roller.pdf"), made("Intake roller.step")])
        expect(mocks.createUpload).toHaveBeenCalledTimes(1)
        expect(tray()!.textContent).toContain("Gearbox plate · 3473-27-101")
        expect(tray()!.textContent).toContain("Done")
        expect(document.querySelectorAll("section[aria-label=Uploads] [aria-haspopup]")).toHaveLength(2)
    })

    it("creates one part for files of one name, keeping them when creating fails", async () => {
        mocks.createPart.mockRejectedValueOnce(new Error("network"))
        mocks.createPart.mockImplementation(async (input: { name: string }) => ({ ...part(), id: "p9", name: input.name, drawing: null }))
        await render("/parts")
        await drop(window, [made("Intake roller.pdf"), made("Intake roller.step")])
        const pick = async () => {
            await act(async () => tray()!.querySelector<HTMLButtonElement>("[aria-haspopup]")!.click())
            await act(async () => [...document.querySelectorAll<HTMLButtonElement>("[role=option] button")].find(o => o.textContent === "Create part Intake roller")!.click())
        }
        await pick()
        expect(tray()!.textContent).toContain("Couldn't create the part.")
        await pick()
        expect(mocks.createPart).toHaveBeenLastCalledWith({ name: "Intake roller", part_number: null })
        expect(mocks.createUpload.mock.calls.map(c => c[0])).toEqual(["p9", "p9"])
        await click("Clear finished")
        expect(tray()).toBeNull()
    })
})

describe("a new part with a drawing", () => {
    it("creates the part first, then uploads, and a failure can be retried on it", async () => {
        mocks.createPart.mockImplementation(async () => { over = {}; return part() })
        mocks.putUpload.mockResolvedValueOnce(500)
        await render("/parts")
        await click("New part")
        await choose("Add drawing (optional)", [made("one.pdf")])
        const name = document.querySelector<HTMLInputElement>("[role=dialog] input:not([type=file])")!
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Gearbox plate")
            name.dispatchEvent(new Event("input", { bubbles: true }))
        })
        expect(mocks.createUpload).not.toHaveBeenCalled()
        await click("Create part")
        await act(async () => new Promise(r => setTimeout(r, 250)))
        expect(mocks.createPart).toHaveBeenCalledTimes(1)
        expect(mocks.createUpload).toHaveBeenCalledWith("p1", { filename: "one.pdf", size_bytes: 8 })
        await click("Retry one.pdf")
        expect(openLinks().length).toBeGreaterThan(0)
    })
})

const tray = () => document.querySelector("section[aria-label=Uploads]")
const typeName = async (value: string) => {
    const name = document.querySelector<HTMLInputElement>("[role=dialog] input:not([type=file])")!
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value)
        name.dispatchEvent(new Event("input", { bubbles: true }))
    })
}
const pickers = () => [...tray()!.querySelectorAll<HTMLButtonElement>("[aria-haspopup]")]
const offered = async (at: number) => {
    await act(async () => pickers()[at].click())
    return [...document.querySelectorAll<HTMLButtonElement>("[role=option] button")]
}

describe("files that look alike", () => {
    it("are only treated as one part when their whole names match", async () => {
        await render("/parts")
        await drop(window, [made("Bracket_L.pdf"), made("Bracket_R.pdf")])
        const options = await offered(0)
        expect(options[0].textContent).toBe("Create part Bracket_L")
        await act(async () => options.find(o => o.textContent === "Gearbox plate · 3473-27-101")!.click())
        expect(mocks.createUpload.mock.calls.map(c => c[1].filename)).toEqual(["Bracket_L.pdf"])
        expect(pickers()).toHaveLength(1)
        expect((await offered(0))[0].textContent).toBe("Create part Bracket_R")
    })

    it.each([["plate2.pdf", "plate2", null], ["3473-27-140.pdf", "3473-27-140", "3473-27-140"]])(
        "saves a part number from %s only if it looks like one", async (filename, name, part_number) => {
            mocks.createPart.mockImplementation(async () => ({ ...part(), id: "p9", name, drawing: null }))
            await render("/parts")
            await drop(window, [made(filename)])
            const options = await offered(0)
            await act(async () => options[0].click())
            expect(mocks.createPart).toHaveBeenCalledWith({ name, part_number })
        })

    it("shows an open part's upload in its details only", async () => {
        mocks.putUpload.mockReturnValue(new Promise(() => undefined))
        await render()
        await choose("Upload drawings", [made("3473-27-101.pdf")])
        expect(tray()).toBeNull()
        expect(panel().querySelector("[role=progressbar]")).not.toBeNull()
    })
})

describe("when something goes wrong around a change", () => {
    it("counts a removal as done even if the look afterwards fails", async () => {
        files = [file("d2", { main: true }), file("d1")]
        await render()
        mocks.deletePartFile.mockImplementation(async () => { mocks.fetchPart.mockRejectedValue(new Error("network")) })
        await click("Remove d2.pdf")
        expect(panel().textContent).not.toContain("Couldn't remove")
        expect(openLinks().map(a => a.getAttribute("href")!.split("/").at(-2))).toEqual(["d1", "d1"])
    })

    it("drops the load error once the files arrive another way", async () => {
        mocks.fetchPart.mockRejectedValue(new Error("network"))
        await render()
        expect(panel().textContent).toContain("Couldn't load the files.")
        await choose("Add drawing", [made("one.pdf")])
        expect(panel().textContent).not.toContain("Couldn't load the files.")
    })

    it("keeps the newer answer when two arrive out of order", async () => {
        const answers: (() => void)[] = []
        const step = file("s", { kind: "step", filename: "one.step", main: true })
        const pdf = file("d", { filename: "one.pdf", main: true })
        mocks.confirmUpload.mockImplementation(() => new Promise(resolve => {
            // The pdf is confirmed first on the server, so its answer lacks the step.
            const first = answers.length === 0
            version++
            files = first ? [pdf] : [step, pdf]
            const answer = detail()
            answers.push(() => resolve(answer))
        }))
        await render()
        await choose("Add drawing", [made("one.pdf"), made("one.step", "ISO-10303-21;")])
        await act(async () => { answers[1]() })
        await act(async () => { answers[0]() })
        expect(panel().textContent).toContain("one.step")
    })

    it("moves focus to Older drawings after Make main", async () => {
        files = [file("d2", { main: true }), file("d1")]
        mocks.makeMainFile.mockImplementation(async () => {
            version++
            files = [file("d1", { main: true }), file("d2")]
            return detail()
        })
        await render()
        await click("Older drawings (1)")
        find("Make d1.pdf from Oct 3, 2026 main")!.focus()
        await click("Make d1.pdf from Oct 3, 2026 main")
        expect(document.activeElement).toBe(find("Older drawings (1)"))
    })

    it("ignores a drop on the page while a dialog is open", async () => {
        await render("/parts")
        await click("New part")
        await drop(document.body, [made("3473-27-101.pdf")])
        expect(mocks.createUpload).not.toHaveBeenCalled()
    })
})

describe("the new part form", () => {
    it("offers no drawing when storage is off", async () => {
        mocks.fetchPartsConfig.mockResolvedValue({ uploads_enabled: false, max_file_bytes: 1 })
        await render("/parts")
        await click("New part")
        expect(find("Add drawing (optional)")).toBeUndefined()
    })

    it("leaves behind the files it marked as unusable", async () => {
        mocks.createPart.mockImplementation(async () => part())
        await render("/parts")
        await click("New part")
        await choose("Add drawing (optional)", [made("one.pdf"), made("photo.png")])
        await typeName("Gearbox plate")
        await click("Create part")
        await act(async () => new Promise(r => setTimeout(r, 250)))
        expect(mocks.createUpload).toHaveBeenCalledTimes(1)
        expect(document.body.textContent).not.toContain("Not a PDF, DXF or STEP file.")
    })

    it("offers the many-file upload on a phone only until something is typed", async () => {
        Object.defineProperty(window, "innerWidth", { value: 375, configurable: true })
        await render("/parts")
        await click("New part")
        expect(find("Upload drawings for existing parts")).toBeDefined()
        await typeName("Arm")
        expect(find("Upload drawings for existing parts")).toBeUndefined()
    })
})
