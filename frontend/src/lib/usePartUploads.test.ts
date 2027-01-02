// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ createUpload: vi.fn(), putUpload: vi.fn(), confirmUpload: vi.fn(), deletePartFile: vi.fn(), makeMainFile: vi.fn(), fetchPartsConfig: vi.fn(), offline: false }))
vi.mock("@/contexts/authContext", () => ({ useIsOffline: () => mocks.offline }))
vi.mock("@/lib/partsApi", async original => ({ ...await original<typeof import("@/lib/partsApi")>(), ...mocks }))

import {
    addUploads, assignUploads, claimUploads, clearFinishedUploads, fileProblem, onUploaded, removeUpload, resetUploads, retryUpload, usePartsConfig,
    useUploads, type UploadItem,
} from "@/lib/usePartUploads"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const MAX = 50 * 1024 * 1024
const file = (name: string, text = "x") => new File([text], name, { lastModified: 1 })
const http = (status: number, message: string) => Object.assign(new Error(message), { status })
const settle = () => new Promise(r => setTimeout(r, 0))
let items: UploadItem[] = []
let root: Root
function Watch() { items = useUploads(); return null }
const add = async (files: File[], partId: string | null = "p1", batch = false) => {
    await act(async () => { addUploads(files.map(f => ({ file: f, partId, batch })), MAX); await settle() })
}

beforeEach(() => {
    vi.clearAllMocks()
    let n = 0
    mocks.createUpload.mockImplementation(async () => ({ file_id: `f${++n}`, upload_url: "u", headers: {}, expires_in: 900 }))
    mocks.putUpload.mockResolvedValue(200)
    mocks.confirmUpload.mockResolvedValue({ id: "p1" })
    mocks.deletePartFile.mockResolvedValue(undefined)
    root = createRoot(document.createElement("div"))
    act(() => root.render(createElement(Watch)))
})
afterEach(() => { act(() => { resetUploads(); root.unmount() }) })

describe("the upload queue", () => {
    it("sends at once, hands on the part, and keeps only a batch's receipt", async () => {
        const heard = vi.fn()
        const stop = onUploaded(heard)
        await add([file("a.pdf")])
        expect(items).toEqual([])
        await add([file("b.pdf")], "p1", true)
        expect(items.map(i => i.state)).toEqual(["done"])
        expect(heard).toHaveBeenCalledTimes(2)
        stop()
    })

    it("treats a 412 as already uploaded", async () => {
        mocks.putUpload.mockResolvedValue(412)
        await add([file("a.pdf")])
        expect(mocks.confirmUpload).toHaveBeenCalledWith("f1")
        expect(items).toEqual([])
    })

    it("retries from the step that failed", async () => {
        mocks.confirmUpload.mockRejectedValueOnce(new Error("network"))
        await add([file("a.pdf")])
        expect(items[0]).toMatchObject({ state: "failed", retryable: true })
        await act(async () => { retryUpload(items[0].key); await settle() })
        expect(mocks.createUpload).toHaveBeenCalledTimes(1)
        expect(mocks.putUpload).toHaveBeenCalledTimes(1)
        expect(items).toEqual([])
    })

    it("says why a refused file failed and offers no retry", async () => {
        mocks.confirmUpload.mockRejectedValue(http(400, "That doesn't look like a PDF file"))
        await add([file("a.pdf"), file("photo.png"), file("empty.pdf", "")])
        expect(items.map(i => [i.file.name, i.error, i.retryable])).toEqual([
            ["a.pdf", "That doesn't look like a PDF file", false],
            ["empty.pdf", "The file is empty.", false],
            ["photo.png", "Not a PDF, DXF or STEP file.", false],
        ])
        expect(mocks.createUpload).toHaveBeenCalledTimes(1)
        expect(fileProblem({ name: "a.pdf", size: MAX + 1 }, MAX)).toBe("Over the 50 MB limit.")
    })

    it("sends one part's files of a kind in name order, one after another, and other kinds beside them", async () => {
        const done: string[] = []
        const waiting: (() => void)[] = []
        mocks.putUpload.mockImplementation((_u, _h, body: File) => new Promise(r => waiting.push(() => { done.push(body.name); r(200) })))
        await add([file("plate_B.pdf"), file("plate_A.pdf"), file("plate.step")])
        expect(mocks.putUpload.mock.calls.map(c => c[2].name)).toEqual(["plate.step", "plate_A.pdf"])
        await act(async () => { waiting.splice(0).forEach(w => w()); await settle() })
        expect(mocks.putUpload.mock.calls.map(c => c[2].name)).toEqual(["plate.step", "plate_A.pdf", "plate_B.pdf"])
    })

    it.each(["plate_B.pdf", "plate-B.pdf", "plate B.pdf", "plate rev B.pdf", "plate rev 2.pdf"])(
        "sends a plain name before %s, so the later drawing ends up the main one", async later => {
            await add([file(later), file("plate.pdf")])
            expect(mocks.createUpload.mock.calls.map(c => c[1].filename)).toEqual(["plate.pdf", later])
        })

    it("keeps the newer drawing as main when an older one is retried", async () => {
        mocks.putUpload.mockResolvedValueOnce(500)
        mocks.makeMainFile.mockResolvedValue({ id: "p1", kept: true })
        const heard = vi.fn()
        const stop = onUploaded(heard)
        await add([file("a.pdf"), file("b.pdf")])
        await act(async () => { retryUpload(items[0].key); await settle() })
        expect(mocks.confirmUpload.mock.calls.map(c => c[0])).toEqual(["f2", "f1"])
        expect(mocks.makeMainFile.mock.calls).toEqual([["f2"]])
        expect(heard).toHaveBeenLastCalledWith({ id: "p1", kept: true })
        stop()
    })

    it("can't be cancelled once the server is checking it", async () => {
        let answer!: (part: unknown) => void
        mocks.confirmUpload.mockReturnValue(new Promise(r => { answer = r }))
        const heard = vi.fn()
        const stop = onUploaded(heard)
        await add([file("a.pdf")])
        expect(items[0].checking).toBe(true)
        act(() => removeUpload(items[0].key))
        expect(items).toHaveLength(1)
        await act(async () => { answer({ id: "p1" }); await settle() })
        expect(heard).toHaveBeenCalled()
        stop()
    })

    it("gets a new URL after storage refuses one", async () => {
        mocks.putUpload.mockResolvedValueOnce(403)
        await add([file("a.pdf")])
        expect(mocks.deletePartFile).toHaveBeenCalledWith("f1")
        await act(async () => { retryUpload(items[0].key); await settle() })
        expect(mocks.createUpload).toHaveBeenCalledTimes(2)
        expect(mocks.confirmUpload).toHaveBeenCalledWith("f2")
    })

    it("sends the bytes again when the server says they haven't all arrived", async () => {
        mocks.confirmUpload.mockRejectedValueOnce(http(409, "The upload hasn't finished. Try again."))
        await add([file("a.pdf")])
        await act(async () => { retryUpload(items[0].key); await settle() })
        expect(mocks.createUpload).toHaveBeenCalledTimes(1)
        expect(mocks.putUpload).toHaveBeenCalledTimes(2)
        expect(items).toEqual([])
    })

    it("sends three at a time", async () => {
        mocks.putUpload.mockReturnValue(new Promise(() => undefined))
        await add([1, 2, 3, 4, 5].map(n => file(`${n}.pdf`)), "p1", true)
        await add([file("x.step"), file("y.dxf")], "p2")
        expect(mocks.putUpload).toHaveBeenCalledTimes(3)
    })

    it("clears what's finished, refused files too, and keeps what can be retried", async () => {
        mocks.putUpload.mockResolvedValueOnce(500)
        await add([file("a.pdf"), file("b.step"), file("photo.png")], "p1", true)
        act(() => clearFinishedUploads())
        expect(items.map(i => i.file.name)).toEqual(["a.pdf"])
    })

    it("holds unmatched files until a part is named", async () => {
        await add([file("x.pdf")], null, true)
        expect(mocks.createUpload).not.toHaveBeenCalled()
        await act(async () => { assignUploads([items[0].key], "p2"); await settle() })
        expect(mocks.createUpload).toHaveBeenCalledWith("p2", { filename: "x.pdf", size_bytes: 1 })
        expect(items[0].state).toBe("done")
    })

    it("cancels: stops the send and frees the file's place", async () => {
        let signal: AbortSignal | undefined
        mocks.putUpload.mockImplementation((_u, _h, _b, _p, s: AbortSignal) => { signal = s; return new Promise(() => undefined) })
        await add([file("a.pdf")])
        // Chosen again while on its way: not sent twice.
        await add([file("a.pdf")])
        expect(items).toHaveLength(1)
        act(() => removeUpload(items[0].key))
        expect(signal!.aborted).toBe(true)
        expect(mocks.deletePartFile).toHaveBeenCalledWith("f1")
        expect(items).toEqual([])
    })

    it("starts empty for someone else", async () => {
        claimUploads("u1")
        await add([file("x.pdf")], null, true)
        act(() => claimUploads("u1"))
        expect(items).toHaveLength(1)
        act(() => claimUploads("u2"))
        expect(items).toEqual([])
    })
})

describe("asking whether the server takes uploads", () => {
    const seen: (boolean | undefined)[] = []
    function Ask({ at }: { at: number }) { seen[at] = usePartsConfig()?.uploads_enabled; return null }
    const show = async () => {
        await act(async () => { root.render([0, 1].map(at => createElement(Ask, { key: at, at }))); await settle() })
    }
    const yes = { uploads_enabled: true, max_file_bytes: MAX }
    afterEach(() => { mocks.offline = false })

    it("asks again when the network returns, and tells everything on screen", async () => {
        mocks.fetchPartsConfig.mockRejectedValueOnce(new Error("network")).mockResolvedValue(yes)
        await show()
        expect(seen).toEqual([undefined, undefined])
        await act(async () => { window.dispatchEvent(new Event("online")); await settle() })
        expect(seen).toEqual([true, true])
        expect(mocks.fetchPartsConfig).toHaveBeenCalledTimes(2)
    })

    it("waits while offline and asks once back", async () => {
        mocks.fetchPartsConfig.mockResolvedValue(yes)
        mocks.offline = true
        await show()
        expect(mocks.fetchPartsConfig).not.toHaveBeenCalled()
        mocks.offline = false
        await show()
        expect(seen).toEqual([true, true])
    })
})
