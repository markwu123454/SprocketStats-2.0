import { afterEach, describe, expect, it, vi } from "vitest"
import { SEND_LIMIT_MS, countItem, createItem } from "@/lib/inventoryApi"

afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
})

describe("requests", () => {
    it("carries the id of the item in the way", async () => {
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail: "Already there", id: "i1" }), { status: 409 })))
        await expect(createItem({ name: "Tape" })).rejects.toMatchObject({ message: "Already there", status: 409, id: "i1" })
    })

    it("outlives the page for a count, and gives up on one that hangs", async () => {
        vi.useFakeTimers()
        const fetch = vi.fn((_: string, init: RequestInit) => new Promise((_, reject) => {
            init.signal!.addEventListener("abort", () => reject(new Error("aborted")))
        }))
        vi.stubGlobal("fetch", fetch)
        const count = expect(countItem("i1", { delta: -1 })).rejects.toThrow("aborted")
        expect(fetch.mock.calls[0][1].keepalive).toBe(true)
        await vi.advanceTimersByTimeAsync(SEND_LIMIT_MS)
        await count
    })
})
